// Package gitops 封装本地 git CLI 操作，用于生成环境对齐的只读快照、按版本读取源码和管理隔离 Worktree。
package gitops

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"devdeck/internal/capped"
	"devdeck/internal/logclean"
	"devdeck/internal/procutil"
)

// 快照与运行容器的版本锚定方式常量。
const (
	MatchExactSHA     = "exact_sha"     // 容器/镜像构建 SHA 精确命中本地 Git 对象库
	MatchTimeAnchored = "time_anchored" // 按绑定分支与镜像构建时间自动回溯锚定
	MatchTargetRef    = "target_ref"    // 按工作流绑定的目标分支或 Tag 锚定
	MatchLocalHead    = "local_head"    // 回退至本地当前检出 HEAD
)

// CommitInfo 概括快照之间的一条提交记录。
type CommitInfo struct {
	SHA     string `json:"sha"`
	Author  string `json:"author"`
	Date    string `json:"date"`
	Subject string `json:"subject"`
}

// RuntimeHint 携带从目标容器与镜像提取的只读运行态版本线索。
type RuntimeHint struct {
	ContainerName  string
	Image          string
	CandidateSHAs  []string // 按可信度排序的候选 Git Commit SHA（标签/环境变量优先，镜像 Tag 次之）
	RuntimeEnv     string   // 原始运行环境标识（如 prod / uat / dev）
	RuntimeEnvTier string   // 归一化环境层级：prod | staging | test | dev | ""
	EnvSource      string   // 环境识别来源描述（如 SPRING_PROFILES_ACTIVE=prod 或容器名 widto-server-prod）
	CreatedAt      string   // 镜像构建时间（优先）或容器创建时间（RFC3339）
}

// SnapshotMeta 记录快照与线上容器的环境对齐详情及本地工作区状态。
type SnapshotMeta struct {
	MatchKind       string   `json:"matchKind,omitempty"`
	TargetRef       string   `json:"targetRef,omitempty"`
	LocalBranch     string   `json:"localBranch,omitempty"`
	LocalHeadSHA    string   `json:"localHeadSha,omitempty"`
	ContainerSHA    string   `json:"containerSha,omitempty"`
	ContainerImage  string   `json:"containerImage,omitempty"`
	ContainerEnv    string   `json:"containerEnv,omitempty"`
	ImageCreatedAt  string   `json:"imageCreatedAt,omitempty"`
	CommitCreatedAt string   `json:"commitCreatedAt,omitempty"`
	BehindCount     int      `json:"behindCount,omitempty"`
	Mismatch        bool     `json:"mismatch,omitempty"`
	Warnings        []string `json:"warnings,omitempty"`
}

// SnapshotOptions 配置一次环境感知的只读 Git 快照采集。
type SnapshotOptions struct {
	RepoPath  string
	PrevSHA   string
	TargetRef string
	Runtime   RuntimeHint
}

// Snapshot 在不修改工作区的前提下捕获只读仓库版本状态。
type Snapshot struct {
	RepoPath   string       `json:"repoPath"`
	Branch     string       `json:"branch"`
	HeadSHA    string       `json:"headSha"`
	PrevSHA    string       `json:"prevSha"`
	DirtyCount int          `json:"dirtyCount"`
	DiffStat   string       `json:"diffStat"`
	Commits    []CommitInfo `json:"commits"`
	Meta       SnapshotMeta `json:"meta,omitempty"`
}

// RefItem 描述仓库中的一个本地分支、远程跟踪分支或 Tag。
type RefItem struct {
	Name      string `json:"name"`
	Kind      string `json:"kind"` // 引用类型：local | remote | tag
	ShortSHA  string `json:"shortSha"`
	UpdatedAt string `json:"updatedAt,omitempty"`
}

// RepoRefsResult 返回本地仓库当前工作区状态及可选分支/Tag 列表。
type RepoRefsResult struct {
	RepoPath      string    `json:"repoPath"`
	CurrentBranch string    `json:"currentBranch"`
	HeadSHA       string    `json:"headSha"`
	DirtyCount    int       `json:"dirtyCount"`
	SuggestedRef  string    `json:"suggestedRef,omitempty"`
	Branches      []RefItem `json:"branches"`
	Tags          []RefItem `json:"tags"`
}

// Worktree 描述一个 git worktree 条目。
type Worktree struct {
	Path    string `json:"path"`
	Branch  string `json:"branch"`
	HeadSHA string `json:"headSha"`
	Dirty   bool   `json:"dirty"`
}

const (
	maxGitOutputBytes = 256 << 10
	clockSkewGrace    = 2 * time.Minute
)

var (
	slugBadRE = regexp.MustCompile(`[^a-zA-Z0-9_-]+`)
	hexSHARE  = regexp.MustCompile(`^[0-9a-fA-F]{7,40}$`)

	sharedHooksMu sync.Mutex
)

func isEmptyDir(dir string) bool {
	info, err := os.Stat(dir)
	if err != nil || !info.IsDir() {
		return false
	}
	f, err := os.Open(dir)
	if err != nil {
		return false
	}
	defer f.Close()
	_, err = f.Readdirnames(1)
	return errors.Is(err, io.EOF)
}

func prepareReadOnlyEmptyHooksDir(dir string) (string, error) {
	if info, err := os.Stat(dir); err == nil && !info.IsDir() {
		_ = os.Chmod(dir, 0o700)
		_ = os.Remove(dir)
	}
	_ = os.Chmod(dir, 0o700)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	if entries, rErr := os.ReadDir(dir); rErr == nil {
		for _, entry := range entries {
			p := filepath.Join(dir, entry.Name())
			_ = os.Chmod(p, 0o700)
			_ = os.RemoveAll(p)
		}
	}
	if !isEmptyDir(dir) {
		return "", fmt.Errorf("共享空 hooks 目录非空: %s", dir)
	}
	_ = os.Chmod(dir, 0o500)
	return dir, nil
}

// ensureEmptyHooksDir 返回固定路径的只读空目录以彻底禁用 Git Hooks；若目录缺失或被意外写入文件则自动清理重建。
func ensureEmptyHooksDir() (string, error) {
	targetDir := filepath.Join(os.TempDir(), "devdeck-empty-git-hooks")
	sharedHooksMu.Lock()
	defer sharedHooksMu.Unlock()
	if isEmptyDir(targetDir) {
		return targetDir, nil
	}
	return prepareReadOnlyEmptyHooksDir(targetDir)
}

func baseGitArgs(repoPath string, args ...string) []string {
	fullArgs := make([]string, 0, len(args)+8)
	fullArgs = append(fullArgs, "-c", "core.fsmonitor=false", "-c", "core.quotepath=false")
	// Git 会把空 core.hooksPath 视为回退 .git/hooks，必须指向确定为空的目录才能禁用钩子。
	if emptyHooksDir, hookErr := ensureEmptyHooksDir(); hookErr == nil && emptyHooksDir != "" {
		fullArgs = append(fullArgs, "-c", "core.hooksPath="+emptyHooksDir)
	}
	fullArgs = append(fullArgs, "-C", repoPath)
	fullArgs = append(fullArgs, args...)
	return fullArgs
}

func slugWithHash(raw, fallback string) string {
	base := strings.Trim(slugBadRE.ReplaceAllString(raw, "-"), "-_")
	if base == "" {
		base = fallback
	}
	sum := sha256.Sum256([]byte(raw))
	return base + "-" + hex.EncodeToString(sum[:3])
}

func runGitWithLimit(ctx context.Context, repoPath string, readOnly bool, maxBytes int, args ...string) (string, error) {
	cmdCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()

	fullArgs := baseGitArgs(repoPath, args...)
	cmd := exec.CommandContext(cmdCtx, "git", fullArgs...)
	procutil.PrepareCommand(cmd)
	env := append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "LC_ALL=C")
	if readOnly {
		env = append(env, "GIT_OPTIONAL_LOCKS=0")
	}
	cmd.Env = env

	if maxBytes <= 0 {
		maxBytes = maxGitOutputBytes
	}
	stdout := capped.New(maxBytes)
	stderr := capped.New(64 << 10)
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return "", fmt.Errorf("git %s: %s", strings.Join(args, " "), logclean.Redact(msg))
	}
	return strings.TrimRight(stdout.String(), "\r\n"), nil
}

func runGit(ctx context.Context, repoPath string, readOnly bool, args ...string) (string, error) {
	return runGitWithLimit(ctx, repoPath, readOnly, maxGitOutputBytes, args...)
}

func canonicalPath(p string) (string, error) {
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", err
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err == nil {
		abs = resolved
	}
	return filepath.Clean(abs), nil
}

func samePath(a, b string) bool {
	if runtime.GOOS == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

func validateRefArg(val, label string) error {
	trimmed := strings.TrimSpace(val)
	if trimmed == "" {
		return fmt.Errorf("%s不能为空", label)
	}
	if strings.HasPrefix(trimmed, "-") || strings.ContainsAny(trimmed, "\r\n\x00") {
		return fmt.Errorf("非法的%s: %s", label, trimmed)
	}
	return nil
}

func validateRepo(repoPath string) (string, error) {
	clean := strings.TrimSpace(repoPath)
	if clean == "" {
		return "", errors.New("仓库路径不能为空")
	}
	info, err := os.Stat(clean)
	if err != nil || !info.IsDir() {
		return "", fmt.Errorf("仓库目录不存在: %s", clean)
	}
	return canonicalPath(clean)
}

func ensureWorkTreeRepo(ctx context.Context, repoPath string) (string, error) {
	clean, err := validateRepo(repoPath)
	if err != nil {
		return "", err
	}
	inside, err := runGit(ctx, clean, true, "rev-parse", "--is-inside-work-tree")
	if err != nil || strings.TrimSpace(inside) != "true" {
		if err != nil {
			return "", fmt.Errorf("不是有效的 Git 仓库: %w", err)
		}
		return "", errors.New("不是有效的 Git 工作树（不支持 bare 仓库）")
	}
	return clean, nil
}

// porcelainDirtyCounter 以零拷贝流式状态机解析 `git status --porcelain=v1 -z` 的 NUL 分隔输出。
type porcelainDirtyCounter struct {
	count    int
	skipNext bool
	fieldLen int
	b0       byte
	b1       byte
}

func (c *porcelainDirtyCounter) Write(p []byte) (int, error) {
	data := p
	for len(data) > 0 {
		if c.skipNext {
			idx := bytes.IndexByte(data, 0)
			if idx < 0 {
				return len(p), nil
			}
			c.skipNext = false
			c.fieldLen = 0
			c.b0, c.b1 = 0, 0
			data = data[idx+1:]
			continue
		}
		idx := bytes.IndexByte(data, 0)
		if idx < 0 {
			if c.fieldLen == 0 {
				c.b0 = data[0]
				if len(data) >= 2 {
					c.b1 = data[1]
				}
			} else if c.fieldLen == 1 {
				c.b1 = data[0]
			}
			c.fieldLen += len(data)
			return len(p), nil
		}
		seg := data[:idx]
		if c.fieldLen == 0 {
			if len(seg) >= 1 {
				c.b0 = seg[0]
			}
			if len(seg) >= 2 {
				c.b1 = seg[1]
			}
		} else if c.fieldLen == 1 && len(seg) >= 1 {
			c.b1 = seg[0]
		}
		if c.fieldLen+len(seg) >= 3 {
			c.count++
			// R/C 记录在 -z 模式下紧跟原路径字段，跳过下一个 NUL 字段避免双倍计数。
			if c.b0 == 'R' || c.b0 == 'C' || c.b1 == 'R' || c.b1 == 'C' {
				c.skipNext = true
			}
		}
		c.fieldLen = 0
		c.b0, c.b1 = 0, 0
		data = data[idx+1:]
	}
	return len(p), nil
}

func countDirty(ctx context.Context, repoPath string) (int, error) {
	cmdCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	args := baseGitArgs(repoPath, "status", "--porcelain=v1", "-z")
	cmd := exec.CommandContext(cmdCtx, "git", args...)
	procutil.PrepareCommand(cmd)
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "LC_ALL=C", "GIT_OPTIONAL_LOCKS=0")
	var counter porcelainDirtyCounter
	stderr := capped.New(64 << 10)
	cmd.Stdout = &counter
	cmd.Stderr = stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return 0, fmt.Errorf("git status: %s", logclean.Redact(msg))
	}
	return counter.count, nil
}

// ClassifyEnvTier 将环境名称或分支令牌归一化为 prod / staging / test / dev。
func ClassifyEnvTier(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	if s == "" {
		return ""
	}
	for _, tok := range strings.FieldsFunc(s, func(r rune) bool {
		return r == '-' || r == '_' || r == '.' || r == '/' || r == ':' || r == ',' || r == ' '
	}) {
		switch tok {
		case "prod", "production", "online", "live", "prd":
			return "prod"
		case "uat", "staging", "stage", "pre", "preprod", "gray":
			return "staging"
		case "test", "testing", "qa", "sit", "fat":
			return "test"
		case "dev", "develop", "development", "local":
			return "dev"
		}
	}
	return ""
}

func classifyBranchTier(branch string) string {
	b := strings.ToLower(strings.TrimSpace(branch))
	b = strings.TrimPrefix(b, "refs/heads/")
	b = strings.TrimPrefix(b, "refs/remotes/")
	if idx := strings.IndexByte(b, '/'); idx > 0 && (b[:idx] == "origin" || b[:idx] == "upstream") {
		b = b[idx+1:]
	}
	switch {
	case b == "main" || b == "master" || b == "prod" || b == "production" || b == "online" || b == "live" || b == "prd" ||
		strings.HasPrefix(b, "release/") || strings.HasPrefix(b, "release-") ||
		strings.HasPrefix(b, "hotfix/") || strings.HasPrefix(b, "hotfix-") ||
		strings.HasPrefix(b, "prod/"):
		return "prod"
	case b == "uat" || b == "staging" || b == "stage" || b == "pre" || b == "preprod" ||
		strings.HasPrefix(b, "uat/") || strings.HasPrefix(b, "staging/") || strings.HasPrefix(b, "pre/"):
		return "staging"
	case b == "test" || b == "testing" || b == "qa" || b == "sit" || b == "fat" ||
		strings.HasPrefix(b, "test/") || strings.HasPrefix(b, "qa/"):
		return "test"
	case b == "dev" || b == "develop" || b == "development" ||
		strings.HasPrefix(b, "dev/") || strings.HasPrefix(b, "feat/") || strings.HasPrefix(b, "feature/") ||
		strings.HasPrefix(b, "fix/") || strings.HasPrefix(b, "bugfix/") || strings.HasPrefix(b, "chore/") ||
		strings.HasPrefix(b, "refactor/") || strings.HasPrefix(b, "wt/"):
		return "dev"
	default:
		return ""
	}
}

func parseAnyTime(raw string) (time.Time, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
		if t, err := time.Parse(layout, s); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

func resolveCommitSHA(ctx context.Context, repoPath, ref string) (string, error) {
	if err := validateRefArg(ref, "Git 引用"); err != nil {
		return "", err
	}
	sha, err := runGit(ctx, repoPath, true, "rev-parse", "--verify", strings.TrimSpace(ref)+"^{commit}")
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(sha), nil
}

func commitTimestampISO(ctx context.Context, repoPath, sha string) string {
	out, err := runGit(ctx, repoPath, true, "show", "-s", "--format=%cI", sha)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(out)
}

func describeCommitRef(ctx context.Context, repoPath, sha, preferredRef, localBranch, localSHA string) string {
	if preferredRef != "" {
		if pSHA, err := resolveCommitSHA(ctx, repoPath, preferredRef); err == nil && pSHA == sha {
			return preferredRef
		}
	}
	if localBranch != "" && localBranch != "HEAD" && localSHA == sha {
		return localBranch
	}
	if out, err := runGit(ctx, repoPath, true, "for-each-ref", "--points-at", sha, "--format=%(refname:short)", "refs/remotes/origin", "refs/heads", "refs/tags"); err == nil {
		for _, line := range strings.Split(out, "\n") {
			name := strings.TrimSpace(line)
			if name != "" && !strings.HasSuffix(name, "/HEAD") {
				return name
			}
		}
	}
	short := sha
	if len(short) > 7 {
		short = short[:7]
	}
	return "commit/" + short
}

func envTierCN(tier string) string {
	switch tier {
	case "prod":
		return "生产环境"
	case "staging":
		return "预发/UAT 环境"
	case "test":
		return "测试环境"
	case "dev":
		return "开发环境"
	default:
		return "目标环境"
	}
}

func checkEnvConflict(runtime RuntimeHint, branchLabel string) (bool, string) {
	cTier := runtime.RuntimeEnvTier
	if cTier == "" {
		cTier = ClassifyEnvTier(runtime.RuntimeEnv)
	}
	if cTier == "" {
		cTier = ClassifyEnvTier(runtime.ContainerName)
	}
	bTier := classifyBranchTier(branchLabel)
	if cTier == "" || bTier == "" || cTier == bTier {
		return false, ""
	}
	srcDesc := strings.TrimSpace(runtime.EnvSource)
	if srcDesc == "" {
		srcDesc = runtime.ContainerName
	}
	switch {
	case cTier == "prod" && (bTier == "dev" || bTier == "test" || bTier == "staging"):
		return true, fmt.Sprintf("环境疑似错位：目标容器属于%s（%s），但代码分支为「%s」（%s）；建议在工作流编辑中绑定线上生产分支（如 origin/master 或 origin/main）",
			envTierCN(cTier), srcDesc, branchLabel, envTierCN(bTier))
	case cTier == "staging" && (bTier == "dev" || bTier == "test"):
		return true, fmt.Sprintf("环境疑似错位：目标容器属于%s（%s），但代码分支为「%s」（%s）；建议在工作流编辑中绑定对应预发分支",
			envTierCN(cTier), srcDesc, branchLabel, envTierCN(bTier))
	case (cTier == "dev" || cTier == "test") && (strings.EqualFold(branchLabel, "prod") || strings.EqualFold(branchLabel, "production") || strings.EqualFold(branchLabel, "origin/prod")):
		return true, fmt.Sprintf("环境疑似错位：目标容器属于%s（%s），但代码分支绑定为生产分支「%s」",
			envTierCN(cTier), srcDesc, branchLabel)
	default:
		return false, ""
	}
}

// CaptureSnapshot 以默认本地模式采集只读仓库快照（保持向后兼容）。
func CaptureSnapshot(ctx context.Context, repoPath, prevSHA string) (Snapshot, error) {
	return CaptureTargetedSnapshot(ctx, SnapshotOptions{
		RepoPath: repoPath,
		PrevSHA:  prevSHA,
	})
}

// CaptureTargetedSnapshot 结合线上容器运行线索与可选目标分支采集环境对齐的只读代码快照。
func CaptureTargetedSnapshot(ctx context.Context, opts SnapshotOptions) (Snapshot, error) {
	clean, err := ensureWorkTreeRepo(ctx, opts.RepoPath)
	if err != nil {
		return Snapshot{}, err
	}

	dirty, err := countDirty(ctx, clean)
	if err != nil {
		return Snapshot{}, err
	}

	trimmedPrev := strings.TrimSpace(opts.PrevSHA)
	if trimmedPrev != "" && !hexSHARE.MatchString(trimmedPrev) {
		return Snapshot{}, fmt.Errorf("无效的 prevSHA: %s", trimmedPrev)
	}

	localHeadSHA, headErr := runGit(ctx, clean, true, "rev-parse", "--verify", "HEAD")
	if headErr != nil {
		// 新初始化尚无任何提交（unborn HEAD）时返回空快照信息而非报错。
		branch, bErr := runGit(ctx, clean, true, "symbolic-ref", "--short", "HEAD")
		if bErr != nil {
			branch = ""
		}
		diffStat, _ := runGit(ctx, clean, true, "diff", "--no-ext-diff", "--no-textconv", "--cached", "--stat")
		return Snapshot{
			RepoPath:   clean,
			Branch:     branch,
			HeadSHA:    "",
			PrevSHA:    trimmedPrev,
			DirtyCount: dirty,
			DiffStat:   logclean.TruncateUTF8(logclean.Redact(diffStat), 16<<10),
			Commits:    []CommitInfo{},
			Meta: SnapshotMeta{
				MatchKind:   MatchLocalHead,
				LocalBranch: branch,
			},
		}, nil
	}
	localHeadSHA = strings.TrimSpace(localHeadSHA)

	localBranch, err := runGit(ctx, clean, true, "rev-parse", "--abbrev-ref", "HEAD")
	if err != nil {
		return Snapshot{}, err
	}
	localBranch = strings.TrimSpace(localBranch)

	targetRef := strings.TrimSpace(opts.TargetRef)
	meta := SnapshotMeta{
		TargetRef:      targetRef,
		LocalBranch:    localBranch,
		LocalHeadSHA:   localHeadSHA,
		ContainerImage: strings.TrimSpace(opts.Runtime.Image),
		ContainerEnv:   strings.TrimSpace(opts.Runtime.RuntimeEnv),
		ImageCreatedAt: strings.TrimSpace(opts.Runtime.CreatedAt),
	}

	var resolvedSHA string
	var resolvedBranch string

	// 第 1 优先级：容器/镜像标签、环境变量或镜像 Tag 中携带的精确 Commit SHA。
	for _, cand := range opts.Runtime.CandidateSHAs {
		cand = strings.TrimSpace(cand)
		if !hexSHARE.MatchString(cand) || strings.Trim(cand, "0") == "" {
			continue
		}
		if fullSHA, cErr := resolveCommitSHA(ctx, clean, cand); cErr == nil {
			resolvedSHA = fullSHA
			resolvedBranch = describeCommitRef(ctx, clean, fullSHA, targetRef, localBranch, localHeadSHA)
			meta.MatchKind = MatchExactSHA
			meta.ContainerSHA = fullSHA
			break
		}
	}
	if resolvedSHA == "" && len(opts.Runtime.CandidateSHAs) > 0 {
		first := strings.TrimSpace(opts.Runtime.CandidateSHAs[0])
		if hexSHARE.MatchString(first) && strings.Trim(first, "0") != "" {
			meta.ContainerSHA = first
			meta.Mismatch = true
			meta.Warnings = append(meta.Warnings, fmt.Sprintf("线上容器标记的 Commit (%s) 在本地仓库中不存在，请先执行 git fetch 同步远端提交", first))
		}
	}

	// 第 2 优先级：工作流显式绑定的目标分支或 Tag（支持按镜像构建时间自动回溯已部署提交）。
	if resolvedSHA == "" && targetRef != "" {
		tipSHA, refErr := resolveCommitSHA(ctx, clean, targetRef)
		if refErr != nil {
			return Snapshot{}, fmt.Errorf("无法解析工作流配置的目标分支/Tag「%s」: %w", targetRef, refErr)
		}
		resolvedSHA = tipSHA
		resolvedBranch = targetRef
		meta.MatchKind = MatchTargetRef

		if imgTime, ok := parseAnyTime(opts.Runtime.CreatedAt); ok {
			tipISO := commitTimestampISO(ctx, clean, tipSHA)
			if tipTime, okTip := parseAnyTime(tipISO); okTip && tipTime.After(imgTime.Add(clockSkewGrace)) {
				cutoff := imgTime.Add(clockSkewGrace).UTC().Format(time.RFC3339)
				anchored, aErr := runGit(ctx, clean, true, "rev-list", "-n", "1", "--before="+cutoff, tipSHA)
				anchored = strings.TrimSpace(anchored)
				if aErr == nil && anchored != "" && hexSHARE.MatchString(anchored) {
					cntStr, _ := runGit(ctx, clean, true, "rev-list", "--count", anchored+".."+tipSHA)
					behind, _ := strconv.Atoi(strings.TrimSpace(cntStr))
					resolvedSHA = anchored
					meta.MatchKind = MatchTimeAnchored
					meta.BehindCount = behind
					shortAnc := anchored
					if len(shortAnc) > 7 {
						shortAnc = shortAnc[:7]
					}
					meta.Warnings = append(meta.Warnings, fmt.Sprintf("目标分支「%s」在镜像构建后新增了 %d 个未发布提交，已按镜像构建时间自动回溯锚定至线上版本 @ %s",
						targetRef, behind, shortAnc))
				} else {
					meta.Mismatch = true
					meta.Warnings = append(meta.Warnings, fmt.Sprintf("目标分支「%s」的提交时间（%s）晚于容器镜像构建时间，线上可能运行的是更早版本或其他分支",
						targetRef, tipTime.Local().Format("2006-01-02 15:04")))
				}
			}
		}
		if conflict, warn := checkEnvConflict(opts.Runtime, targetRef); conflict {
			meta.Mismatch = true
			meta.Warnings = append(meta.Warnings, warn)
		}
	}

	// 第 3 优先级：回退至本地检出 HEAD，并执行环境命名与构建时间倒挂双重校验。
	if resolvedSHA == "" {
		resolvedSHA = localHeadSHA
		resolvedBranch = localBranch
		meta.MatchKind = MatchLocalHead

		if conflict, warn := checkEnvConflict(opts.Runtime, localBranch); conflict {
			meta.Mismatch = true
			meta.Warnings = append(meta.Warnings, warn)
		}
		if imgTime, ok := parseAnyTime(opts.Runtime.CreatedAt); ok {
			headISO := commitTimestampISO(ctx, clean, localHeadSHA)
			if headTime, okHead := parseAnyTime(headISO); okHead && headTime.After(imgTime.Add(clockSkewGrace)) {
				cutoff := imgTime.Add(clockSkewGrace).UTC().Format(time.RFC3339)
				cntStr, _ := runGit(ctx, clean, true, "rev-list", "--count", "--since="+cutoff, localHeadSHA)
				ahead, _ := strconv.Atoi(strings.TrimSpace(cntStr))
				if ahead <= 0 {
					ahead = 1
				}
				meta.BehindCount = ahead
				meta.Mismatch = true
				meta.Warnings = append(meta.Warnings, fmt.Sprintf("版本超前预警：本地分支「%s」最新提交晚于线上容器/镜像构建时间（超前 %d 个提交尚未部署）",
					localBranch, ahead))
			}
		}
	}

	meta.CommitCreatedAt = commitTimestampISO(ctx, clean, resolvedSHA)
	if dirty > 0 {
		shortResolved := resolvedSHA
		if len(shortResolved) > 7 {
			shortResolved = shortResolved[:7]
		}
		if localBranch != resolvedBranch || localHeadSHA != resolvedSHA {
			meta.Warnings = append(meta.Warnings, fmt.Sprintf("本地工作区当前位于「%s」且有 %d 处未提交改动，已与线上快照版本（%s @ %s）安全隔离",
				localBranch, dirty, resolvedBranch, shortResolved))
		} else {
			meta.Warnings = append(meta.Warnings, fmt.Sprintf("本地工作区存在 %d 处未提交改动（尚未打包部署；源码查阅与 AI 诊断已严格锁定至已提交对象 @ %s）",
				dirty, shortResolved))
		}
	}

	diffStat, commits, err := computeCommitDelta(ctx, clean, trimmedPrev, resolvedSHA)
	if err != nil {
		return Snapshot{}, err
	}

	return Snapshot{
		RepoPath:   clean,
		Branch:     resolvedBranch,
		HeadSHA:    resolvedSHA,
		PrevSHA:    trimmedPrev,
		DirtyCount: dirty,
		DiffStat:   diffStat,
		Commits:    commits,
		Meta:       meta,
	}, nil
}

func computeCommitDelta(ctx context.Context, cleanRepo, prevSHA, resolvedSHA string) (string, []CommitInfo, error) {
	logArgs := []string{"log", "-n", "15", "--pretty=format:%H%x1f%an%x1f%aI%x1f%s"}
	hasValidPrev := false
	if prevSHA != "" && prevSHA != resolvedSHA {
		if _, checkErr := runGit(ctx, cleanRepo, true, "cat-file", "-e", prevSHA+"^{commit}"); checkErr == nil {
			hasValidPrev = true
			logArgs = append(logArgs, prevSHA+".."+resolvedSHA)
		}
	}
	if !hasValidPrev {
		logArgs = append(logArgs, resolvedSHA)
	}
	rawLog, logErr := runGit(ctx, cleanRepo, true, logArgs...)
	if logErr != nil {
		return "", nil, fmt.Errorf("读取提交记录失败: %w", logErr)
	}
	commits := parseCommits(rawLog)

	var diffStat string
	if hasValidPrev {
		ds, err := runGit(ctx, cleanRepo, true, "diff", "--no-ext-diff", "--no-textconv", "--stat", prevSHA+".."+resolvedSHA)
		if err == nil {
			diffStat = ds
		}
	} else {
		ds, err := runGit(ctx, cleanRepo, true, "show", "--no-ext-diff", "--no-textconv", "--stat", "--format=", resolvedSHA)
		if err == nil {
			diffStat = ds
		}
	}
	diffStat = logclean.TruncateUTF8(logclean.Redact(strings.TrimSpace(diffStat)), 16<<10)
	return diffStat, commits, nil
}

func parseCommits(raw string) []CommitInfo {
	if strings.TrimSpace(raw) == "" {
		return []CommitInfo{}
	}
	lines := strings.Split(raw, "\n")
	out := make([]CommitInfo, 0, len(lines))
	for _, line := range lines {
		parts := strings.SplitN(line, "\x1f", 4)
		if len(parts) < 4 {
			continue
		}
		out = append(out, CommitInfo{
			SHA:     parts[0],
			Author:  parts[1],
			Date:    parts[2],
			Subject: logclean.Redact(parts[3]),
		})
	}
	return out
}

func refPriority(name string) int {
	low := strings.ToLower(name)
	switch low {
	case "origin/main", "origin/master", "origin/prod", "origin/production":
		return 0
	case "main", "master", "prod", "production":
		return 1
	case "origin/uat", "origin/staging", "origin/release", "uat", "staging":
		return 2
	case "origin/develop", "origin/dev", "develop", "dev":
		return 4
	}
	if strings.HasPrefix(low, "origin/release") || strings.HasPrefix(low, "release/") {
		return 2
	}
	if strings.HasPrefix(low, "origin/") {
		return 3
	}
	return 5
}

// ListRefs 列出本地仓库当前检出状态、本地/远端分支与近期 Tag，供工作流绑定目标环境分支。
func ListRefs(ctx context.Context, repoPath string) (RepoRefsResult, error) {
	clean, err := ensureWorkTreeRepo(ctx, repoPath)
	if err != nil {
		return RepoRefsResult{}, err
	}
	dirty, err := countDirty(ctx, clean)
	if err != nil {
		return RepoRefsResult{}, err
	}
	curBranch, _ := runGit(ctx, clean, true, "rev-parse", "--abbrev-ref", "HEAD")
	headSHA, _ := runGit(ctx, clean, true, "rev-parse", "--verify", "HEAD")

	raw, err := runGit(ctx, clean, true, "for-each-ref", "--sort=-committerdate",
		"--format=%(refname:short)\x1f%(refname)\x1f%(objectname:short)\x1f%(committerdate:iso-strict)",
		"refs/heads", "refs/remotes", "refs/tags")
	if err != nil {
		return RepoRefsResult{}, err
	}

	branches := make([]RefItem, 0, 32)
	tags := make([]RefItem, 0, 16)
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, "\x1f", 4)
		if len(parts) < 3 {
			continue
		}
		shortName := strings.TrimSpace(parts[0])
		fullRef := strings.TrimSpace(parts[1])
		shortSHA := strings.TrimSpace(parts[2])
		updated := ""
		if len(parts) == 4 {
			updated = strings.TrimSpace(parts[3])
		}
		if shortName == "" || shortName == "origin" || strings.HasSuffix(fullRef, "/HEAD") {
			continue
		}
		switch {
		case strings.HasPrefix(fullRef, "refs/heads/"):
			branches = append(branches, RefItem{Name: shortName, Kind: "local", ShortSHA: shortSHA, UpdatedAt: updated})
		case strings.HasPrefix(fullRef, "refs/remotes/"):
			branches = append(branches, RefItem{Name: shortName, Kind: "remote", ShortSHA: shortSHA, UpdatedAt: updated})
		case strings.HasPrefix(fullRef, "refs/tags/"):
			if len(tags) < 25 {
				tags = append(tags, RefItem{Name: shortName, Kind: "tag", ShortSHA: shortSHA, UpdatedAt: updated})
			}
		}
	}

	slices.SortStableFunc(branches, func(a, b RefItem) int {
		pa, pb := refPriority(a.Name), refPriority(b.Name)
		if pa != pb {
			return pa - pb
		}
		return 0
	})
	if len(branches) > 80 {
		branches = branches[:80]
	}

	suggested := ""
	preferred := []string{"origin/master", "origin/main", "origin/prod", "origin/production", "master", "main", "prod"}
	for _, cand := range preferred {
		for _, br := range branches {
			if strings.EqualFold(br.Name, cand) {
				suggested = br.Name
				break
			}
		}
		if suggested != "" {
			break
		}
	}

	return RepoRefsResult{
		RepoPath:      clean,
		CurrentBranch: strings.TrimSpace(curBranch),
		HeadSHA:       strings.TrimSpace(headSHA),
		DirtyCount:    dirty,
		SuggestedRef:  suggested,
		Branches:      branches,
		Tags:          tags,
	}, nil
}

// ListWorktrees 解析 `git worktree list --porcelain` 输出并检查各 Worktree 的脏状态。
func ListWorktrees(ctx context.Context, repoPath string) ([]Worktree, error) {
	clean, err := validateRepo(repoPath)
	if err != nil {
		return nil, err
	}
	out, err := runGit(ctx, clean, true, "worktree", "list", "--porcelain")
	if err != nil {
		return nil, err
	}

	var list []Worktree
	var cur *Worktree
	var flushErr error
	flush := func() {
		if cur == nil || flushErr != nil {
			cur = nil
			return
		}
		if d, dErr := countDirty(ctx, cur.Path); dErr != nil {
			flushErr = fmt.Errorf("检查 worktree 状态失败 (%s): %w", cur.Path, dErr)
			cur = nil
			return
		} else {
			cur.Dirty = d > 0
		}
		list = append(list, *cur)
		cur = nil
	}

	for _, rawLine := range strings.Split(out, "\n") {
		line := strings.TrimRight(rawLine, "\r")
		if line == "" {
			flush()
			continue
		}
		switch {
		case strings.HasPrefix(line, "worktree "):
			wtPath := strings.TrimPrefix(line, "worktree ")
			if canon, cErr := canonicalPath(wtPath); cErr == nil {
				wtPath = canon
			} else {
				wtPath = filepath.Clean(wtPath)
			}
			cur = &Worktree{Path: wtPath}
		case cur != nil && strings.HasPrefix(line, "HEAD "):
			cur.HeadSHA = strings.TrimPrefix(line, "HEAD ")
		case cur != nil && strings.HasPrefix(line, "branch "):
			ref := strings.TrimPrefix(refTrim(line, "branch "), "refs/heads/")
			cur.Branch = ref
		}
	}
	flush()
	if flushErr != nil {
		return nil, flushErr
	}
	if list == nil {
		return []Worktree{}, nil
	}
	return list, nil
}

func refTrim(s, prefix string) string {
	return strings.TrimPrefix(s, prefix)
}

func nextDefaultBranch(ctx context.Context, repoPath string) string {
	prefix := "wt/" + time.Now().Format("0102") + "-"
	existing := make(map[string]struct{})
	if out, err := runGit(ctx, repoPath, true, "for-each-ref", "--format=%(refname:short)", "refs/heads/"+prefix+"*"); err == nil {
		for _, line := range strings.Split(out, "\n") {
			if name := strings.TrimSpace(line); name != "" {
				existing[name] = struct{}{}
			}
		}
	}
	for n := 1; n <= 999; n++ {
		candidate := fmt.Sprintf("%s%d", prefix, n)
		if _, exists := existing[candidate]; !exists {
			return candidate
		}
	}
	return fmt.Sprintf("%s%d", prefix, time.Now().Unix()%10000)
}

// AddWorktree 在 baseDir/<repo>/<slug> 下创建隔离 Worktree，不改动主工作区文件。
func AddWorktree(ctx context.Context, repoPath, baseDir, ref, branchName string) (Worktree, error) {
	cleanRepo, err := validateRepo(repoPath)
	if err != nil {
		return Worktree{}, err
	}
	ref = strings.TrimSpace(ref)
	if ref == "" {
		ref = "HEAD"
	}
	if err := validateRefArg(ref, "基准引用"); err != nil {
		return Worktree{}, err
	}
	repoSlug := slugWithHash(filepath.Base(cleanRepo), "repo")
	branchName = strings.TrimSpace(branchName)
	if branchName == "" {
		branchName = nextDefaultBranch(ctx, cleanRepo)
	}
	if err := validateRefArg(branchName, "分支名称"); err != nil {
		return Worktree{}, err
	}
	if branchName == "." || strings.Contains(branchName, "..") {
		return Worktree{}, errors.New("无效的分支名称")
	}
	if _, err := runGit(ctx, cleanRepo, true, "check-ref-format", "--branch", branchName); err != nil {
		return Worktree{}, fmt.Errorf("无效的分支名称: %s", branchName)
	}
	branchSlug := slugWithHash(branchName, "wt")

	baseAbs, err := canonicalPath(baseDir)
	if err != nil {
		return Worktree{}, err
	}
	target := filepath.Join(baseAbs, repoSlug, branchSlug)
	rel, err := filepath.Rel(baseAbs, target)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return Worktree{}, errors.New("worktree 目标路径越界")
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return Worktree{}, err
	}
	if _, err := os.Stat(target); err == nil {
		return Worktree{}, fmt.Errorf("worktree 目录已存在: %s", target)
	}

	if _, err := runGit(ctx, cleanRepo, false, "worktree", "add", "-b", branchName, "--", target, ref); err != nil {
		return Worktree{}, err
	}
	headSHA, _ := runGit(ctx, target, true, "rev-parse", "HEAD")
	return Worktree{Path: target, Branch: branchName, HeadSHA: headSHA, Dirty: false}, nil
}

// RemoveWorktree 安全移除干净的关联 Worktree，拒绝删除主工作区或存在未提交改动的目录。
func RemoveWorktree(ctx context.Context, repoPath, worktreePath string) error {
	cleanRepo, err := validateRepo(repoPath)
	if err != nil {
		return err
	}
	cleanTarget, err := validateRepo(worktreePath)
	if err != nil {
		return err
	}
	if samePath(cleanRepo, cleanTarget) {
		return errors.New("禁止删除主仓库工作目录")
	}
	list, err := ListWorktrees(ctx, cleanRepo)
	if err != nil {
		return err
	}
	linked := false
	for i, wt := range list {
		if i == 0 && samePath(wt.Path, cleanTarget) {
			return errors.New("禁止删除主仓库工作目录")
		}
		if i > 0 && samePath(wt.Path, cleanTarget) {
			linked = true
			break
		}
	}
	if !linked {
		return errors.New("目标目录不是该仓库关联的隔离 worktree")
	}
	dirty, err := countDirty(ctx, cleanTarget)
	if err != nil {
		return err
	}
	if dirty > 0 {
		return fmt.Errorf("worktree 存在 %d 处未提交改动，已拒绝删除", dirty)
	}
	_, err = runGit(ctx, cleanRepo, false, "worktree", "remove", "--", cleanTarget)
	return err
}
