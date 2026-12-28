package gitops

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"devdeck/internal/capped"
	"devdeck/internal/logclean"
	"devdeck/internal/procutil"
)

const (
	maxTreeOutputBytes = 4 << 20
	maxBlobBytes       = 512 << 10
	maxExcerptLines    = 160
)

var (
	javaStackFrameRE = regexp.MustCompile(`([a-zA-Z_$][a-zA-Z0-9_$]*(?:\.[a-zA-Z_$][a-zA-Z0-9_$]*)+)\(([^():\s]+\.(?:java|kt|groovy|scala)):(\d+)\)`)
	trailingLineRE   = regexp.MustCompile(`^(.+?):(\d+)(?::\d+)?$`)
	pythonFileLineRE = regexp.MustCompile(`File "([^"]+)", line (\d+)`)
	codeSourceExts   = []string{".java", ".kt", ".go", ".ts", ".tsx", ".js", ".jsx", ".vue", ".py", ".rs", ".cs", ".php", ".rb", ".groovy", ".scala"}
)

// SourceLine 表示带 1 基行号的脱敏只读源代码行。
type SourceLine struct {
	Number int    `json:"number"`
	Text   string `json:"text"`
}

// SourceExcerpt 表示从指定 Git Commit 对象只读提取的源代码片段及本地工作区一致性状态。
type SourceExcerpt struct {
	RepoPath        string       `json:"repoPath"`
	Ref             string       `json:"ref"`
	ShortRef        string       `json:"shortRef"`
	Path            string       `json:"path"`
	Candidates      []string     `json:"candidates,omitempty"`
	TotalLines      int          `json:"totalLines"`
	StartLine       int          `json:"startLine"`
	EndLine         int          `json:"endLine"`
	FocusLine       int          `json:"focusLine,omitempty"`
	LocalExists     bool         `json:"localExists"`
	LocalMatchesRef bool         `json:"localMatchesRef"`
	Lines           []SourceLine `json:"lines"`
}

// CodeSearchHit 表示指定 Git Commit 中的单行代码检索命中。
type CodeSearchHit struct {
	Path    string `json:"path"`
	Line    int    `json:"line"`
	Preview string `json:"preview"`
}

// CodeSearchResult 汇总指定 Git Commit 下的代码文本命中与类名/路径匹配结果。
type CodeSearchResult struct {
	Ref          string          `json:"ref"`
	ShortRef     string          `json:"shortRef"`
	Query        string          `json:"query"`
	MatchedFiles []string        `json:"matchedFiles,omitempty"`
	Hits         []CodeSearchHit `json:"hits"`
}

func sanitizeRelRepoPath(rel string) (string, error) {
	s := strings.TrimSpace(strings.ReplaceAll(rel, "\\", "/"))
	s = strings.TrimPrefix(s, "./")
	s = strings.TrimPrefix(s, "/")
	if s == "" {
		return "", errors.New("文件路径不能为空")
	}
	if strings.HasPrefix(s, "-") || strings.ContainsAny(s, "\x00\r\n") {
		return "", fmt.Errorf("非法的文件路径: %s", rel)
	}
	cleaned := path.Clean(s)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.Contains(cleaned, "/../") {
		return "", fmt.Errorf("文件路径禁止越界: %s", rel)
	}
	return cleaned, nil
}

func parseSourceHint(raw string) (pathHint, classHint, fileBase string, line int) {
	s := strings.TrimSpace(raw)
	s = strings.Trim(s, "`'\"[]<>")
	s = strings.TrimSpace(s)
	if strings.HasPrefix(s, "(") && strings.HasSuffix(s, ")") && !strings.Contains(s[1:len(s)-1], "(") {
		s = strings.TrimSpace(s[1 : len(s)-1])
	}
	s = strings.TrimPrefix(s, "at ")
	s = strings.TrimSpace(s)
	if s == "" {
		return "", "", "", 0
	}

	if m := pythonFileLineRE.FindStringSubmatch(s); len(m) == 3 {
		s = m[1]
		line, _ = strconv.Atoi(m[2])
	} else if m := javaStackFrameRE.FindStringSubmatch(s); len(m) == 4 {
		fqcn := m[1]
		if lastDot := strings.LastIndexByte(fqcn, '.'); lastDot > 0 {
			// 剥离方法名，保留包名 + 类名
			classHint = fqcn[:lastDot]
		}
		fileBase = m[2]
		line, _ = strconv.Atoi(m[3])
		return "", stripInnerClass(classHint), fileBase, line
	} else if m := trailingLineRE.FindStringSubmatch(s); len(m) == 3 && !strings.HasSuffix(strings.ToLower(m[1]), "http") {
		// 兼容 Windows 盘符如 D:/repo/a.go:12（m[1] 含盘符，长度 > 1）
		if len(m[1]) > 1 {
			s = m[1]
			line, _ = strconv.Atoi(m[2])
		}
	}

	slash := strings.ReplaceAll(s, "\\", "/")
	for _, prefix := range []string{"/app/", "/workspace/", "/src/", "/opt/app/", "BOOT-INF/classes/", "WEB-INF/classes/"} {
		if idx := strings.Index(slash, prefix); idx >= 0 {
			slash = slash[idx+len(prefix):]
		}
	}
	slash = strings.TrimPrefix(slash, "./")
	slash = strings.TrimPrefix(slash, "/")

	if strings.Contains(slash, "/") {
		return slash, "", path.Base(slash), line
	}
	for _, ext := range codeSourceExts {
		if strings.HasSuffix(strings.ToLower(slash), ext) {
			return slash, "", slash, line
		}
	}
	return "", stripInnerClass(slash), "", line
}

func stripInnerClass(cls string) string {
	cls = strings.TrimSpace(cls)
	if idx := strings.Index(cls, "$$"); idx > 0 {
		cls = cls[:idx]
	}
	if idx := strings.IndexByte(cls, '$'); idx > 0 {
		cls = cls[:idx]
	}
	return cls
}

func listTrackedFilesAtRef(ctx context.Context, cleanRepo, sha string) ([]string, error) {
	out, err := runGitWithLimit(ctx, cleanRepo, true, maxTreeOutputBytes, "ls-tree", "-r", "--name-only", sha)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(out) == "" {
		return nil, nil
	}
	lines := strings.Split(out, "\n")
	files := make([]string, 0, len(lines))
	for _, line := range lines {
		f := strings.TrimSpace(line)
		if f != "" {
			files = append(files, f)
		}
	}
	return files, nil
}

func matchAbbrevPackage(dirParts, pkgParts []string) bool {
	if len(pkgParts) == 0 {
		return true
	}
	if len(dirParts) < len(pkgParts) {
		return false
	}
	tail := dirParts[len(dirParts)-len(pkgParts):]
	for i, seg := range pkgParts {
		segLow := strings.ToLower(seg)
		dirLow := strings.ToLower(tail[i])
		if segLow == "" {
			continue
		}
		if len(segLow) == 1 {
			if !strings.HasPrefix(dirLow, segLow) {
				return false
			}
		} else if dirLow != segLow && !strings.HasPrefix(dirLow, segLow) {
			return false
		}
	}
	return true
}

// ResolveSourceCandidates 在指定 Git Commit 的文件树中将路径、堆栈帧或缩写 Logger（如 c.e.w.OrderService）解析为候选相对路径。
func ResolveSourceCandidates(ctx context.Context, repoPath, ref, hint string) ([]string, int, error) {
	cleanRepo, err := ensureWorkTreeRepo(ctx, repoPath)
	if err != nil {
		return nil, 0, err
	}
	if strings.TrimSpace(ref) == "" {
		ref = "HEAD"
	}
	sha, err := resolveCommitSHA(ctx, cleanRepo, ref)
	if err != nil {
		return nil, 0, fmt.Errorf("无法解析源码快照版本 %s: %w", ref, err)
	}

	pathHint, classHint, fileBase, extractedLine := parseSourceHint(hint)
	if pathHint == "" && classHint == "" && fileBase == "" {
		return nil, 0, errors.New("源码定位线索不能为空")
	}

	files, err := listTrackedFilesAtRef(ctx, cleanRepo, sha)
	if err != nil {
		return nil, 0, err
	}

	var pkgParts []string
	var classSimple string
	if classHint != "" {
		segs := strings.Split(classHint, ".")
		classSimple = segs[len(segs)-1]
		if len(segs) > 1 {
			pkgParts = segs[:len(segs)-1]
		}
	}

	type scoredFile struct {
		path  string
		score int
	}
	scored := make([]scoredFile, 0, 8)
	pathHintClean := strings.TrimPrefix(strings.ToLower(pathHint), "/")
	fileBaseLow := strings.ToLower(fileBase)
	classSimpleLow := strings.ToLower(classSimple)

	for _, f := range files {
		fLow := strings.ToLower(f)
		baseLow := strings.ToLower(path.Base(f))
		extLow := strings.ToLower(path.Ext(baseLow))
		stemLow := strings.TrimSuffix(baseLow, extLow)
		sc := 0

		if pathHintClean != "" {
			if fLow == pathHintClean {
				sc = 100
			} else if strings.HasSuffix(fLow, "/"+pathHintClean) {
				sc = 95
			}
		}

		if sc < 92 && classSimpleLow != "" && stemLow == classSimpleLow {
			dir := path.Dir(f)
			var dirParts []string
			if dir != "." && dir != "" {
				dirParts = strings.Split(dir, "/")
			}
			if len(pkgParts) > 0 && matchAbbrevPackage(dirParts, pkgParts) {
				sc = 92
				if fileBaseLow != "" && baseLow == fileBaseLow {
					sc = 96
				}
			} else if len(pkgParts) == 0 {
				sc = max(sc, 82)
			} else {
				sc = max(sc, 70)
			}
		}

		if sc < 85 && fileBaseLow != "" && baseLow == fileBaseLow {
			sc = 85
		}

		if sc > 0 {
			// 同分优先业务源码目录（非 test）
			if strings.Contains(fLow, "/test/") || strings.HasSuffix(stemLow, "test") || strings.HasSuffix(stemLow, "_test") {
				sc -= 2
			}
			scored = append(scored, scoredFile{path: f, score: sc})
		}
	}

	slices.SortStableFunc(scored, func(a, b scoredFile) int {
		if a.score != b.score {
			return b.score - a.score
		}
		return len(a.path) - len(b.path)
	})
	if len(scored) > 8 {
		scored = scored[:8]
	}
	out := make([]string, 0, len(scored))
	for _, item := range scored {
		out = append(out, item.path)
	}
	return out, extractedLine, nil
}

func checkLocalMatchesBlob(cleanRepo, relPath string, gitBlob []byte) (exists bool, matches bool) {
	target := filepath.Join(cleanRepo, filepath.FromSlash(relPath))
	relCheck, err := filepath.Rel(cleanRepo, target)
	if err != nil || relCheck == ".." || strings.HasPrefix(relCheck, ".."+string(filepath.Separator)) || filepath.IsAbs(relCheck) {
		return false, false
	}
	info, err := os.Stat(target)
	if err != nil || !info.Mode().IsRegular() {
		return false, false
	}
	if canonTarget, cErr := canonicalPath(target); cErr == nil {
		if relCanon, rErr := filepath.Rel(cleanRepo, canonTarget); rErr != nil || relCanon == ".." || strings.HasPrefix(relCanon, ".."+string(filepath.Separator)) {
			return false, false
		}
	}
	if info.Size() > maxBlobBytes*2 {
		return true, false
	}
	localBytes, err := os.ReadFile(target)
	if err != nil {
		return true, false
	}
	normLocal := bytes.ReplaceAll(localBytes, []byte("\r\n"), []byte("\n"))
	normGit := bytes.ReplaceAll(gitBlob, []byte("\r\n"), []byte("\n"))
	return true, bytes.Equal(bytes.TrimRight(normLocal, "\n"), bytes.TrimRight(normGit, "\n"))
}

// ReadSourceAtRef 以 focusLine 为中心只读读取指定 Git Commit 中的源代码上下文片段。
func ReadSourceAtRef(ctx context.Context, repoPath, ref, pathOrHint string, focusLine, contextLines int) (SourceExcerpt, error) {
	if contextLines <= 0 {
		contextLines = 28
	}
	if contextLines > 75 {
		contextLines = 75
	}
	cands, hintLine, err := ResolveSourceCandidates(ctx, repoPath, ref, pathOrHint)
	if err != nil {
		return SourceExcerpt{}, err
	}
	if len(cands) == 0 {
		return SourceExcerpt{}, fmt.Errorf("未在快照版本中找到匹配「%s」的源码文件", strings.TrimSpace(pathOrHint))
	}
	if focusLine <= 0 && hintLine > 0 {
		focusLine = hintLine
	}
	startLine := 1
	endLine := maxExcerptLines
	if focusLine > 0 {
		startLine = max(1, focusLine-contextLines)
		endLine = focusLine + contextLines
	} else {
		endLine = contextLines*2 + 10
	}
	ex, err := readExactRelPathAtRef(ctx, repoPath, ref, cands[0], startLine, endLine, focusLine)
	if err != nil {
		return SourceExcerpt{}, err
	}
	if len(cands) > 1 {
		ex.Candidates = cands
	}
	return ex, nil
}

// ReadSourceRangeAtRef 按显式起止行号区间只读读取指定 Git Commit 中的源代码片段（供 AI 工具使用）。
func ReadSourceRangeAtRef(ctx context.Context, repoPath, ref, pathOrHint string, startLine, endLine int) (SourceExcerpt, error) {
	cands, hintLine, err := ResolveSourceCandidates(ctx, repoPath, ref, pathOrHint)
	if err != nil {
		return SourceExcerpt{}, err
	}
	if len(cands) == 0 {
		return SourceExcerpt{}, fmt.Errorf("未在快照版本中找到匹配「%s」的源码文件", strings.TrimSpace(pathOrHint))
	}
	focus := 0
	if startLine <= 0 && endLine <= 0 && hintLine > 0 {
		focus = hintLine
		startLine = max(1, hintLine-28)
		endLine = hintLine + 28
	} else {
		if startLine <= 0 {
			startLine = 1
		}
		if endLine < startLine {
			endLine = startLine + 80
		}
		if endLine-startLine+1 > maxExcerptLines {
			endLine = startLine + maxExcerptLines - 1
		}
	}
	ex, err := readExactRelPathAtRef(ctx, repoPath, ref, cands[0], startLine, endLine, focus)
	if err != nil {
		return SourceExcerpt{}, err
	}
	if len(cands) > 1 {
		ex.Candidates = cands
	}
	return ex, nil
}

func readExactRelPathAtRef(ctx context.Context, repoPath, ref, relPath string, startLine, endLine, focusLine int) (SourceExcerpt, error) {
	cleanRepo, err := ensureWorkTreeRepo(ctx, repoPath)
	if err != nil {
		return SourceExcerpt{}, err
	}
	cleanRel, err := sanitizeRelRepoPath(relPath)
	if err != nil {
		return SourceExcerpt{}, err
	}
	if strings.TrimSpace(ref) == "" {
		ref = "HEAD"
	}
	sha, err := resolveCommitSHA(ctx, cleanRepo, ref)
	if err != nil {
		return SourceExcerpt{}, err
	}

	blobBytes, err := readGitBlobBytes(ctx, cleanRepo, sha, cleanRel)
	if err != nil {
		return SourceExcerpt{}, err
	}
	probeLen := min(len(blobBytes), 8192)
	if bytes.IndexByte(blobBytes[:probeLen], 0) >= 0 {
		return SourceExcerpt{}, fmt.Errorf("文件 %s 为二进制格式，不支持源码预览", cleanRel)
	}

	localExists, localMatches := checkLocalMatchesBlob(cleanRepo, cleanRel, blobBytes)

	normalized := strings.ReplaceAll(string(blobBytes), "\r\n", "\n")
	normalized = strings.TrimSuffix(normalized, "\n")
	var rawLines []string
	if normalized != "" {
		rawLines = strings.Split(normalized, "\n")
	}
	total := len(rawLines)
	if total == 0 {
		shortSHA := sha
		if len(shortSHA) > 7 {
			shortSHA = shortSHA[:7]
		}
		return SourceExcerpt{
			RepoPath:        cleanRepo,
			Ref:             sha,
			ShortRef:        shortSHA,
			Path:            cleanRel,
			TotalLines:      0,
			StartLine:       0,
			EndLine:         0,
			LocalExists:     localExists,
			LocalMatchesRef: localMatches,
			Lines:           []SourceLine{},
		}, nil
	}

	if focusLine > total {
		focusLine = total
	}
	if startLine < 1 {
		startLine = 1
	}
	if startLine > total {
		startLine = max(1, total-40)
	}
	if endLine > total {
		endLine = total
	}
	if endLine < startLine {
		endLine = startLine
	}
	if endLine-startLine+1 > maxExcerptLines {
		endLine = startLine + maxExcerptLines - 1
	}

	lines := make([]SourceLine, 0, endLine-startLine+1)
	for i := startLine; i <= endLine; i++ {
		text := logclean.TruncateRunes(logclean.Redact(rawLines[i-1]), 500)
		lines = append(lines, SourceLine{
			Number: i,
			Text:   text,
		})
	}
	shortSHA := sha
	if len(shortSHA) > 7 {
		shortSHA = shortSHA[:7]
	}
	return SourceExcerpt{
		RepoPath:        cleanRepo,
		Ref:             sha,
		ShortRef:        shortSHA,
		Path:            cleanRel,
		TotalLines:      total,
		StartLine:       startLine,
		EndLine:         endLine,
		FocusLine:       focusLine,
		LocalExists:     localExists,
		LocalMatchesRef: localMatches,
		Lines:           lines,
	}, nil
}

func readGitBlobBytes(ctx context.Context, cleanRepo, sha, cleanRel string) ([]byte, error) {
	cmdCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	emptyHooksDir, hookErr := os.MkdirTemp("", "devdeck-nohooks-*")
	if hookErr == nil {
		defer func() { _ = os.RemoveAll(emptyHooksDir) }()
	}
	args := []string{"-c", "core.fsmonitor=false", "-c", "core.quotepath=false"}
	if hookErr == nil {
		args = append(args, "-c", "core.hooksPath="+emptyHooksDir)
	}
	args = append(args, "-C", cleanRepo, "show", sha+":"+cleanRel)
	cmd := exec.CommandContext(cmdCtx, "git", args...)
	procutil.HideConsole(cmd)
	cmd.WaitDelay = 2 * time.Second
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "LC_ALL=C", "GIT_OPTIONAL_LOCKS=0")

	stdout := capped.New(maxBlobBytes)
	stderr := capped.New(32 << 10)
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return nil, fmt.Errorf("读取快照文件 %s 失败: %s", cleanRel, logclean.Redact(msg))
	}
	return []byte(stdout.String()), nil
}

// SearchCodeAtRef 在锁定的 Git Commit 对象树中执行只读代码全文检索（不读取本地未提交脏文件）。
func SearchCodeAtRef(ctx context.Context, repoPath, ref, query, pathPrefix string, limit int) (CodeSearchResult, error) {
	cleanRepo, err := ensureWorkTreeRepo(ctx, repoPath)
	if err != nil {
		return CodeSearchResult{}, err
	}
	q := strings.TrimSpace(query)
	if q == "" {
		return CodeSearchResult{}, errors.New("检索关键词不能为空")
	}
	if strings.ContainsAny(q, "\x00\r\n") || len([]rune(q)) > 200 {
		return CodeSearchResult{}, errors.New("检索关键词不合法或过长（上限 200 字符）")
	}
	if strings.TrimSpace(ref) == "" {
		ref = "HEAD"
	}
	sha, err := resolveCommitSHA(ctx, cleanRepo, ref)
	if err != nil {
		return CodeSearchResult{}, err
	}
	if limit <= 0 || limit > 40 {
		limit = 25
	}

	var cleanPrefix string
	if strings.TrimSpace(pathPrefix) != "" {
		cleanPrefix, err = sanitizeRelRepoPath(pathPrefix)
		if err != nil {
			return CodeSearchResult{}, err
		}
	}

	hits, err := runGitGrepAtSHA(ctx, cleanRepo, sha, q, cleanPrefix, false, limit)
	if err != nil {
		return CodeSearchResult{}, err
	}
	if len(hits) == 0 {
		hits, err = runGitGrepAtSHA(ctx, cleanRepo, sha, q, cleanPrefix, true, limit)
		if err != nil {
			return CodeSearchResult{}, err
		}
	}

	matchedFiles, _, _ := ResolveSourceCandidates(ctx, cleanRepo, sha, q)
	shortSHA := sha
	if len(shortSHA) > 7 {
		shortSHA = shortSHA[:7]
	}
	return CodeSearchResult{
		Ref:          sha,
		ShortRef:     shortSHA,
		Query:        q,
		MatchedFiles: matchedFiles,
		Hits:         hits,
	}, nil
}

func runGitGrepAtSHA(ctx context.Context, cleanRepo, sha, query, cleanPrefix string, ignoreCase bool, limit int) ([]CodeSearchHit, error) {
	cmdCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	emptyHooksDir, hookErr := os.MkdirTemp("", "devdeck-nohooks-*")
	if hookErr == nil {
		defer func() { _ = os.RemoveAll(emptyHooksDir) }()
	}
	args := []string{"-c", "core.fsmonitor=false", "-c", "core.quotepath=false"}
	if hookErr == nil {
		args = append(args, "-c", "core.hooksPath="+emptyHooksDir)
	}
	args = append(args, "-C", cleanRepo, "grep", "-n", "-I", "-F", "--max-count=12")
	if ignoreCase {
		args = append(args, "-i")
	}
	args = append(args, "-e", query, sha)
	if cleanPrefix != "" {
		args = append(args, "--", cleanPrefix)
	}

	cmd := exec.CommandContext(cmdCtx, "git", args...)
	procutil.HideConsole(cmd)
	cmd.WaitDelay = 2 * time.Second
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "LC_ALL=C", "GIT_OPTIONAL_LOCKS=0")

	stdout := capped.New(maxGitOutputBytes)
	stderr := capped.New(32 << 10)
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	err := cmd.Run()
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 && strings.TrimSpace(stderr.String()) == "" {
			return []CodeSearchHit{}, nil
		}
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return nil, fmt.Errorf("git grep 检索失败: %s", logclean.Redact(msg))
	}

	prefix := sha + ":"
	hits := make([]CodeSearchHit, 0, min(limit, 32))
	for _, rawLine := range strings.Split(strings.TrimRight(stdout.String(), "\r\n"), "\n") {
		line := strings.TrimRight(rawLine, "\r")
		if !strings.HasPrefix(line, prefix) {
			continue
		}
		rest := line[len(prefix):]
		firstColon := strings.IndexByte(rest, ':')
		if firstColon <= 0 {
			continue
		}
		filePath := rest[:firstColon]
		afterFile := rest[firstColon+1:]
		secondColon := strings.IndexByte(afterFile, ':')
		if secondColon <= 0 {
			continue
		}
		lineNum, convErr := strconv.Atoi(afterFile[:secondColon])
		if convErr != nil {
			continue
		}
		snippet := strings.TrimSpace(afterFile[secondColon+1:])
		hits = append(hits, CodeSearchHit{
			Path:    filePath,
			Line:    lineNum,
			Preview: logclean.TruncateRunes(logclean.Redact(snippet), 240),
		})
		if len(hits) >= limit {
			break
		}
	}
	return hits, nil
}
