// Package gitops 封装本地 git CLI 操作，用于生成只读快照和管理隔离 Worktree。
package gitops

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"devdeck/internal/capped"
	"devdeck/internal/logclean"
	"devdeck/internal/procutil"
)

// CommitInfo 概括快照之间的一条提交记录。
type CommitInfo struct {
	SHA     string `json:"sha"`
	Author  string `json:"author"`
	Date    string `json:"date"`
	Subject string `json:"subject"`
}

// Snapshot 在不修改工作区的前提下捕获只读仓库状态。
type Snapshot struct {
	RepoPath   string       `json:"repoPath"`
	Branch     string       `json:"branch"`
	HeadSHA    string       `json:"headSha"`
	PrevSHA    string       `json:"prevSha"`
	DirtyCount int          `json:"dirtyCount"`
	DiffStat   string       `json:"diffStat"`
	Commits    []CommitInfo `json:"commits"`
}

// Worktree 描述一个 git worktree 条目。
type Worktree struct {
	Path    string `json:"path"`
	Branch  string `json:"branch"`
	HeadSHA string `json:"headSha"`
	Dirty   bool   `json:"dirty"`
}

const maxGitOutputBytes = 256 << 10

var (
	slugBadRE = regexp.MustCompile(`[^a-zA-Z0-9_-]+`)
	hexSHARE  = regexp.MustCompile(`^[0-9a-fA-F]{7,40}$`)
)

func slugWithHash(raw, fallback string) string {
	base := strings.Trim(slugBadRE.ReplaceAllString(raw, "-"), "-_")
	if base == "" {
		base = fallback
	}
	sum := sha256.Sum256([]byte(raw))
	return base + "-" + hex.EncodeToString(sum[:3])
}

func runGit(ctx context.Context, repoPath string, readOnly bool, args ...string) (string, error) {
	cmdCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()

	// Git 将空 core.hooksPath 视为回退 .git/hooks，必须指向 guaranteed-empty 临时目录才能真正禁用钩子。
	emptyHooksDir, hookErr := os.MkdirTemp("", "devdeck-nohooks-*")
	if hookErr == nil {
		defer func() { _ = os.RemoveAll(emptyHooksDir) }()
	}
	fullArgs := make([]string, 0, len(args)+8)
	fullArgs = append(fullArgs, "-c", "core.fsmonitor=false", "-c", "core.quotepath=false")
	if hookErr == nil {
		fullArgs = append(fullArgs, "-c", "core.hooksPath="+emptyHooksDir)
	}
	fullArgs = append(fullArgs, "-C", repoPath)
	fullArgs = append(fullArgs, args...)
	cmd := exec.CommandContext(cmdCtx, "git", fullArgs...)
	procutil.HideConsole(cmd)
	cmd.WaitDelay = 2 * time.Second
	env := append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "LC_ALL=C")
	if readOnly {
		env = append(env, "GIT_OPTIONAL_LOCKS=0")
	}
	cmd.Env = env

	stdout := capped.New(maxGitOutputBytes)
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

func countDirty(ctx context.Context, repoPath string) (int, error) {
	cmdCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	emptyHooksDir, hookErr := os.MkdirTemp("", "devdeck-nohooks-*")
	if hookErr == nil {
		defer func() { _ = os.RemoveAll(emptyHooksDir) }()
	}
	args := []string{"-c", "core.fsmonitor=false", "-c", "core.quotepath=false"}
	if hookErr == nil {
		args = append(args, "-c", "core.hooksPath="+emptyHooksDir)
	}
	args = append(args, "-C", repoPath, "status", "--porcelain=v1", "-z")
	cmd := exec.CommandContext(cmdCtx, "git", args...)
	procutil.HideConsole(cmd)
	cmd.WaitDelay = 2 * time.Second
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "LC_ALL=C", "GIT_OPTIONAL_LOCKS=0")
	stderr := capped.New(64 << 10)
	cmd.Stderr = stderr
	raw, err := cmd.Output()
	if err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return 0, fmt.Errorf("git status: %s", logclean.Redact(msg))
	}
	count := 0
	for i := 0; i < len(raw); {
		end := strings.IndexByte(string(raw[i:]), 0)
		if end < 0 {
			break
		}
		entry := raw[i : i+end]
		i += end + 1
		if len(entry) >= 3 {
			count++
			// R/C 记录在 -z 模式下紧跟原路径字段，跳过避免双倍计数。
			if entry[0] == 'R' || entry[0] == 'C' || entry[1] == 'R' || entry[1] == 'C' {
				if next := strings.IndexByte(string(raw[i:]), 0); next >= 0 {
					i += next + 1
				}
			}
		}
	}
	return count, nil
}

// CaptureSnapshot 读取分支、HEAD SHA、未提交文件数、diff stat 及近期提交。
func CaptureSnapshot(ctx context.Context, repoPath, prevSHA string) (Snapshot, error) {
	clean, err := validateRepo(repoPath)
	if err != nil {
		return Snapshot{}, err
	}
	inside, err := runGit(ctx, clean, true, "rev-parse", "--is-inside-work-tree")
	if err != nil || strings.TrimSpace(inside) != "true" {
		if err != nil {
			return Snapshot{}, fmt.Errorf("不是有效的 Git 仓库: %w", err)
		}
		return Snapshot{}, errors.New("不是有效的 Git 工作树（不支持 bare 仓库）")
	}

	dirty, err := countDirty(ctx, clean)
	if err != nil {
		return Snapshot{}, err
	}

	headSHA, headErr := runGit(ctx, clean, true, "rev-parse", "--verify", "HEAD")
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
			PrevSHA:    strings.TrimSpace(prevSHA),
			DirtyCount: dirty,
			DiffStat:   logclean.TruncateUTF8(logclean.Redact(diffStat), 16<<10),
			Commits:    []CommitInfo{},
		}, nil
	}

	branch, err := runGit(ctx, clean, true, "rev-parse", "--abbrev-ref", "HEAD")
	if err != nil {
		return Snapshot{}, err
	}
	diffStat, diffErr := runGit(ctx, clean, true, "diff", "--no-ext-diff", "--no-textconv", "--stat", "HEAD")
	if diffErr != nil {
		return Snapshot{}, fmt.Errorf("读取 diff 统计失败: %w", diffErr)
	}
	diffStat = logclean.TruncateUTF8(logclean.Redact(diffStat), 16<<10)

	logRange := []string{"log", "-n", "15", "--pretty=format:%H%x1f%an%x1f%aI%x1f%s"}
	trimmedPrev := strings.TrimSpace(prevSHA)
	if trimmedPrev != "" {
		if !hexSHARE.MatchString(trimmedPrev) {
			return Snapshot{}, fmt.Errorf("无效的 prevSHA: %s", trimmedPrev)
		}
		if trimmedPrev != headSHA {
			if _, checkErr := runGit(ctx, clean, true, "cat-file", "-e", trimmedPrev+"^{commit}"); checkErr == nil {
				logRange = append(logRange, trimmedPrev+"..HEAD")
			}
		}
	}
	rawLog, logErr := runGit(ctx, clean, true, logRange...)
	if logErr != nil {
		return Snapshot{}, fmt.Errorf("读取提交记录失败: %w", logErr)
	}
	commits := parseCommits(rawLog)

	return Snapshot{
		RepoPath:   clean,
		Branch:     branch,
		HeadSHA:    headSHA,
		PrevSHA:    trimmedPrev,
		DirtyCount: dirty,
		DiffStat:   diffStat,
		Commits:    commits,
	}, nil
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
			ref := strings.TrimPrefix(line, "branch ")
			cur.Branch = strings.TrimPrefix(ref, "refs/heads/")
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
