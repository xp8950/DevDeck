package ai

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"devdeck/internal/docker"
	"devdeck/internal/gitops"
	"devdeck/internal/logclean"
	"devdeck/internal/workflow"

	"github.com/cloudwego/eino/components/tool"
	"github.com/cloudwego/eino/components/tool/utils"
)

const (
	perToolTimeout         = 12 * time.Second
	maxToolJSONRunes       = 9000
	maxToolLogsLines       = 180
	defaultToolTail        = 100
	maxToolRawLogLineBytes = 4096
)

var (
	sensitiveEnvKeyRE       = regexp.MustCompile(`(?i)(pass|pwd|secret|token|key|auth|credential|dsn|jdbc|uri|url|endpoint|cookie|cert|private|webhook|conn|salt|mnemonic|seed|sig|(?:^|[_-])(?:ak|sk)(?:$|[_-]))`)
	sensitiveJSONFieldKeyRE = regexp.MustCompile(`(?i)^(?:set[_-]?cookie|cookie|authorization|(?:[a-z0-9_]*[_-])?(?:[a-z0-9]*(?:password|passwd|pwd|passphrase|secret|credentials?|session[_-]?id))|(?:[a-z0-9_]*[_-])?(?:api|auth|access|refresh|client|jwt|csrf|session|bearer|oauth|private|secret|webhook|hmac|app|bot|github|gitlab|slack|npm|personal|user|admin|service|id|signing|encryption|master|ssh|lbs|verify|reset|invite)[_-]?token|token|(?:[a-z0-9_]*[_-])?(?:api|access|private|secret|signing|encryption|master|app|ssh|lbs)[_-]?key|(?:db|redis|mysql|pg)[_-]?pass|(?:rediscli|db|api|client)[_-]?auth)$`)
	validSinceArgRE         = regexp.MustCompile(`^\d+[smhd]$`)
	daysSinceArgRE          = regexp.MustCompile(`^(\d+)d$`)
)

// HostHealthSnapshot 汇总供 AI 只读诊断的宿主机资源、Top 进程与监听端口脱敏快照。
type HostHealthSnapshot struct {
	CPUPercent float64                    `json:"cpuPercent"`
	Load1      float64                    `json:"load1"`
	Load5      float64                    `json:"load5"`
	MemPercent float64                    `json:"memPercent"`
	MemUsedMB  uint64                     `json:"memUsedMB"`
	MemTotalMB uint64                     `json:"memTotalMB"`
	SwapUsedMB uint64                     `json:"swapUsedMB"`
	Disks      []docker.DiskMetric        `json:"disks,omitempty"`
	TopCPU     []docker.HostProcess       `json:"topCpu,omitempty"`
	TopMem     []docker.HostProcess       `json:"topMem,omitempty"`
	Ports      []docker.HostListeningPort `json:"ports,omitempty"`
}

// DiagnosticSource 定义绑定到当前主机/工作流上下文的严格只读诊断数据源。
type DiagnosticSource interface {
	ListContainers(ctx context.Context) ([]docker.ContainerSummary, error)
	InspectContainer(ctx context.Context, containerRef string) (docker.ContainerDetail, error)
	ContainerStats(ctx context.Context, containerRef string) (docker.ContainerStats, error)
	FetchContainerLogs(ctx context.Context, containerRef string, tail int, since string, keyword string) ([]string, error)
	InspectHostHealth(ctx context.Context) (*HostHealthSnapshot, error)
	GetRunClusters(ctx context.Context, severity string) ([]workflow.ClusterRecord, error)
	SearchHistoryClusters(ctx context.Context, query string, severity string, limit int) ([]workflow.ClusterRecord, error)
	ListRecentRunsAndSnapshots(ctx context.Context, limit int) ([]workflow.WorkflowRun, []workflow.SnapshotRecord, error)
	SearchRepoCode(ctx context.Context, query string, pathPrefix string) (*gitops.CodeSearchResult, error)
	ReadRepoFile(ctx context.Context, pathOrHint string, startLine int, endLine int) (*gitops.SourceExcerpt, error)
}

type liveDiagnosticSource struct {
	mgr        *docker.Manager
	wfSvc      *workflow.Service
	serverID   string
	workflowID string
	runID      string
	repoPath   string
	repoRef    string
}

// LiveSourceCapabilities 标记当前诊断上下文可启用的只读工具域。
type LiveSourceCapabilities struct {
	HasDocker     bool
	HasRemoteHost bool
	HasRun        bool
	HasWorkflow   bool
	HasHistory    bool
	HasRepo       bool
}

// NewLiveDiagnosticSource 创建通过闭包锁定 serverID/workflowID/runID 的生产环境只读取证源（绝不开放跨主机或任何写接口）。
func NewLiveDiagnosticSource(
	mgr *docker.Manager,
	wfSvc *workflow.Service,
	serverID string,
	workflowID string,
	runID string,
) (DiagnosticSource, LiveSourceCapabilities) {
	return NewLiveDiagnosticSourceWithRepo(mgr, wfSvc, serverID, workflowID, runID, "", "")
}

// NewLiveDiagnosticSourceWithRepo 创建同时锁定指定只读 Git 仓库与快照 Commit 引用的诊断数据源。
func NewLiveDiagnosticSourceWithRepo(
	mgr *docker.Manager,
	wfSvc *workflow.Service,
	serverID string,
	workflowID string,
	runID string,
	repoPath string,
	repoRef string,
) (DiagnosticSource, LiveSourceCapabilities) {
	srv := strings.TrimSpace(serverID)
	wf := strings.TrimSpace(workflowID)
	rn := strings.TrimSpace(runID)
	rp := strings.TrimSpace(repoPath)
	rf := strings.TrimSpace(repoRef)
	hasRepo := false
	if rp != "" {
		if info, err := os.Stat(rp); err == nil && info.IsDir() {
			hasRepo = true
			if rf == "" {
				rf = "HEAD"
			}
		}
	}
	caps := LiveSourceCapabilities{
		HasDocker:     mgr != nil && srv != "",
		HasRemoteHost: mgr != nil && srv != "" && srv != docker.LocalServerID,
		HasRun:        wfSvc != nil && rn != "",
		HasWorkflow:   wfSvc != nil && wf != "",
		HasHistory:    wfSvc != nil && wf != "",
		HasRepo:       hasRepo,
	}
	return &liveDiagnosticSource{
		mgr:        mgr,
		wfSvc:      wfSvc,
		serverID:   srv,
		workflowID: wf,
		runID:      rn,
		repoPath:   rp,
		repoRef:    rf,
	}, caps
}

func (s *liveDiagnosticSource) getDockerClient(ctx context.Context) (*docker.Client, error) {
	if s.mgr == nil || s.serverID == "" {
		return nil, errors.New("当前会话未关联 Docker 主机")
	}
	return s.mgr.GetClient(ctx, s.serverID)
}

func (s *liveDiagnosticSource) ListContainers(ctx context.Context) ([]docker.ContainerSummary, error) {
	c, err := s.getDockerClient(ctx)
	if err != nil {
		return nil, err
	}
	list, err := c.ListContainers(ctx, true)
	if err != nil {
		s.mgr.InvalidateClientIfBroken(s.serverID, c, err)
		return nil, err
	}
	return list, nil
}

func (s *liveDiagnosticSource) InspectContainer(ctx context.Context, containerRef string) (docker.ContainerDetail, error) {
	c, err := s.getDockerClient(ctx)
	if err != nil {
		return docker.ContainerDetail{}, err
	}
	d, err := c.InspectContainer(ctx, strings.TrimSpace(containerRef))
	if err != nil {
		s.mgr.InvalidateClientIfBroken(s.serverID, c, err)
		return docker.ContainerDetail{}, err
	}
	return d, nil
}

func (s *liveDiagnosticSource) ContainerStats(ctx context.Context, containerRef string) (docker.ContainerStats, error) {
	c, err := s.getDockerClient(ctx)
	if err != nil {
		return docker.ContainerStats{}, err
	}
	st, err := c.ContainerStats(ctx, strings.TrimSpace(containerRef))
	if err != nil {
		s.mgr.InvalidateClientIfBroken(s.serverID, c, err)
		return docker.ContainerStats{}, err
	}
	return st, nil
}

func (s *liveDiagnosticSource) FetchContainerLogs(
	ctx context.Context,
	containerRef string,
	tail int,
	since string,
	keyword string,
) ([]string, error) {
	c, err := s.getDockerClient(ctx)
	if err != nil {
		return nil, err
	}
	ref := strings.TrimSpace(containerRef)
	detail, err := c.InspectContainer(ctx, ref)
	if err != nil {
		s.mgr.InvalidateClientIfBroken(s.serverID, c, err)
		return nil, err
	}
	if tail <= 0 {
		tail = defaultToolTail
	}
	if tail < 20 {
		tail = 20
	}
	if tail > maxToolLogsLines {
		tail = maxToolLogsLines
	}
	cleanSince := strings.TrimSpace(since)
	if m := daysSinceArgRE.FindStringSubmatch(cleanSince); len(m) == 2 {
		if days, convErr := strconv.Atoi(m[1]); convErr == nil && days > 0 {
			cleanSince = strconv.Itoa(days*24) + "h"
		}
	} else if cleanSince != "" && !validSinceArgRE.MatchString(cleanSince) {
		if _, pErr := time.Parse(time.RFC3339, cleanSince); pErr != nil {
			cleanSince = ""
		}
	}

	fetchTail := tail
	kwLower := strings.ToLower(strings.TrimSpace(keyword))
	if kwLower != "" && fetchTail < 400 {
		fetchTail = 400
	}
	rc, err := c.OpenLogsSince(ctx, detail.ID, false, fetchTail, true, cleanSince)
	if err != nil {
		s.mgr.InvalidateClientIfBroken(s.serverID, c, err)
		return nil, err
	}
	defer rc.Close()

	return collectAndRedactContainerLogs(ctx, rc, detail.Tty, tail, kwLower)
}

func clampUTF8Clone(s string, maxBytes int) string {
	if maxBytes <= 0 || s == "" {
		return ""
	}
	if len(s) > maxBytes {
		limit := maxBytes
		for limit > 0 && !utf8.RuneStart(s[limit]) {
			limit--
		}
		s = s[:limit]
	}
	return strings.Clone(s)
}

func collectAndRedactContainerLogs(
	ctx context.Context,
	rc io.Reader,
	tty bool,
	tail int,
	kwLower string,
) ([]string, error) {
	var rawLines []string
	_ = docker.StreamLogs(rc, tty, func(entry docker.LogEntry) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		sLine := strings.TrimSpace(strings.TrimRight(entry.Line, "\r\n"))
		if sLine == "" {
			return nil
		}
		sLine = clampUTF8Clone(sLine, maxToolRawLogLineBytes)
		if entry.Timestamp != "" && !leadingBracketTimeRE.MatchString(sLine) {
			sLine = clampUTF8Clone(entry.Timestamp+" "+sLine, maxToolRawLogLineBytes)
		}
		rawLines = append(rawLines, sLine)
		return nil
	})
	redacted := redactMultilineLogSlice(rawLines)
	if kwLower != "" {
		filtered := make([]string, 0, len(redacted))
		for _, line := range redacted {
			if strings.Contains(strings.ToLower(line), kwLower) {
				filtered = append(filtered, line)
			}
		}
		redacted = filtered
	}
	if tail > 0 && len(redacted) > tail {
		redacted = redacted[len(redacted)-tail:]
	}
	return redacted, nil
}

func (s *liveDiagnosticSource) InspectHostHealth(ctx context.Context) (*HostHealthSnapshot, error) {
	if s.serverID == "" || s.serverID == docker.LocalServerID {
		return nil, errors.New("仅远程 Linux SSH 主机支持采集宿主机进程与磁盘指标")
	}
	c, err := s.getDockerClient(ctx)
	if err != nil {
		return nil, err
	}
	metrics, mErr := c.HostMetrics(ctx)
	insp, iErr := c.HostInspect(ctx)
	if mErr != nil && iErr != nil {
		s.mgr.InvalidateClientIfBroken(s.serverID, c, mErr)
		return nil, mErr
	}
	out := &HostHealthSnapshot{}
	if mErr == nil {
		out.CPUPercent = metrics.CPUPercent
		out.Load1 = metrics.Load1
		out.Load5 = metrics.Load5
		out.MemPercent = metrics.MemPercent
		out.MemUsedMB = metrics.MemUsedBytes >> 20
		out.MemTotalMB = metrics.MemTotalBytes >> 20
		out.SwapUsedMB = metrics.SwapUsedBytes >> 20
		out.Disks = metrics.Disks
	}
	if iErr == nil {
		if len(insp.TopCPU) > 8 {
			out.TopCPU = insp.TopCPU[:8]
		} else {
			out.TopCPU = insp.TopCPU
		}
		if len(insp.TopMem) > 8 {
			out.TopMem = insp.TopMem[:8]
		} else {
			out.TopMem = insp.TopMem
		}
		if len(insp.Ports) > 25 {
			out.Ports = insp.Ports[:25]
		} else {
			out.Ports = insp.Ports
		}
	}
	return out, nil
}

func (s *liveDiagnosticSource) GetRunClusters(ctx context.Context, severity string) ([]workflow.ClusterRecord, error) {
	if s.wfSvc == nil || s.runID == "" {
		return nil, errors.New("当前会话未关联工作流运行记录")
	}
	detail, err := s.wfSvc.GetRunDetail(ctx, s.runID)
	if err != nil {
		return nil, err
	}
	sev := strings.ToUpper(strings.TrimSpace(severity))
	out := make([]workflow.ClusterRecord, 0, len(detail.Clusters))
	for _, c := range detail.Clusters {
		if sev != "" && sev != "ALL" && !strings.EqualFold(c.Severity, sev) {
			continue
		}
		out = append(out, sanitizeClusterForTool(c))
		if len(out) >= 35 {
			break
		}
	}
	return out, nil
}

func (s *liveDiagnosticSource) SearchHistoryClusters(
	ctx context.Context,
	query string,
	severity string,
	limit int,
) ([]workflow.ClusterRecord, error) {
	if s.wfSvc == nil || s.workflowID == "" {
		return nil, errors.New("当前会话未绑定工作流")
	}
	if limit <= 0 || limit > 20 {
		limit = 12
	}
	list, err := s.wfSvc.SearchErrorClusters(ctx, strings.TrimSpace(query), strings.TrimSpace(severity), s.workflowID, "", limit)
	if err != nil {
		return nil, err
	}
	for i := range list {
		list[i] = sanitizeClusterForTool(list[i])
	}
	return list, nil
}

func (s *liveDiagnosticSource) ListRecentRunsAndSnapshots(
	ctx context.Context,
	limit int,
) ([]workflow.WorkflowRun, []workflow.SnapshotRecord, error) {
	if s.wfSvc == nil || s.workflowID == "" {
		return nil, nil, errors.New("当前会话未绑定工作流")
	}
	if limit <= 0 || limit > 10 {
		limit = 5
	}
	runs, rErr := s.wfSvc.ListRuns(ctx, s.workflowID, limit)
	snaps, sErr := s.wfSvc.ListSnapshots(ctx, s.workflowID, limit)
	if rErr != nil && sErr != nil {
		return nil, nil, rErr
	}
	for i := range runs {
		runs[i].Error = logclean.TruncateRunes(logclean.Redact(runs[i].Error), 300)
	}
	for i := range snaps {
		snaps[i].Branch = logclean.Redact(snaps[i].Branch)
		snaps[i].DiffStat = logclean.TruncateRunes(logclean.Redact(snaps[i].DiffStat), 800)
		for j := range snaps[i].Commits {
			snaps[i].Commits[j].Author = logclean.Redact(snaps[i].Commits[j].Author)
			snaps[i].Commits[j].Subject = logclean.Redact(snaps[i].Commits[j].Subject)
		}
	}
	return runs, snaps, nil
}

func (s *liveDiagnosticSource) SearchRepoCode(
	ctx context.Context,
	query string,
	pathPrefix string,
) (*gitops.CodeSearchResult, error) {
	if s.repoPath == "" {
		return nil, errors.New("当前工作流未绑定本地 Git 代码仓库")
	}
	res, err := gitops.SearchCodeAtRef(ctx, s.repoPath, s.repoRef, query, pathPrefix, 25)
	if err != nil {
		return nil, err
	}
	return &res, nil
}

func (s *liveDiagnosticSource) ReadRepoFile(
	ctx context.Context,
	pathOrHint string,
	startLine int,
	endLine int,
) (*gitops.SourceExcerpt, error) {
	if s.repoPath == "" {
		return nil, errors.New("当前工作流未绑定本地 Git 代码仓库")
	}
	ex, err := gitops.ReadSourceRangeAtRef(ctx, s.repoPath, s.repoRef, pathOrHint, startLine, endLine)
	if err != nil {
		return nil, err
	}
	// 隐去宿主机磁盘绝对路径，仅向模型暴露仓库内相对路径。
	ex.RepoPath = ""
	return &ex, nil
}

func sanitizeClusterForTool(c workflow.ClusterRecord) workflow.ClusterRecord {
	c.Template = logclean.Redact(c.Template)
	c.Logger = logclean.Redact(c.Logger)
	c.TraceID = logclean.Redact(c.TraceID)
	c.SampleRedacted = logclean.TruncateRunes(logclean.Redact(c.SampleRedacted), 600)
	return c
}

func redactContainerEnv(envs []string) []string {
	if len(envs) == 0 {
		return nil
	}
	out := make([]string, 0, len(envs))
	for _, raw := range envs {
		k, v, hasEq := strings.Cut(raw, "=")
		if !hasEq {
			out = append(out, logclean.Redact(raw))
			continue
		}
		if sensitiveEnvKeyRE.MatchString(k) {
			out = append(out, k+"=***")
			continue
		}
		out = append(out, k+"="+logclean.TruncateRunes(logclean.Redact(v), 180))
	}
	return out
}

func redactMultilineLogSlice(lines []string) []string {
	if len(lines) == 0 {
		return nil
	}
	stripped := make([]string, 0, len(lines))
	for _, raw := range lines {
		cleaned := strings.TrimRight(logclean.StripANSI(raw), "\r\n")
		if strings.TrimSpace(cleaned) == "" {
			continue
		}
		stripped = append(stripped, cleaned)
	}
	if len(stripped) == 0 {
		return nil
	}
	withoutPEM := logclean.StripPEMBlocks(strings.Join(stripped, "\n"))
	parts := strings.Split(withoutPEM, "\n")
	out := make([]string, 0, len(parts))
	for _, line := range parts {
		if strings.TrimSpace(line) == "" {
			continue
		}
		out = append(out, logclean.TruncateRunes(logclean.Redact(line), 420))
	}
	return out
}

type toolJSONBudget struct {
	maxStrRunes int
	maxSliceLen int
	maxMapKeys  int
}

func redactToolText(s, trimmedKey string, maxRunes int) string {
	if s == "" {
		return ""
	}
	if trimmedKey != "" {
		s = strings.ReplaceAll(s, trimmedKey, "[已脱敏]")
	}
	s = logclean.Redact(s)
	if maxRunes > 0 {
		s = logclean.TruncateRunes(s, maxRunes)
	}
	return s
}

func sanitizeToolJSONNode(parentKey string, node any, trimmedKey string, b toolJSONBudget) any {
	switch val := node.(type) {
	case nil, bool, json.Number:
		return val
	case string:
		if parentKey != "" && sensitiveJSONFieldKeyRE.MatchString(parentKey) {
			return "[REDACTED]"
		}
		return redactToolText(val, trimmedKey, b.maxStrRunes)
	case []any:
		src := val
		if b.maxSliceLen > 0 && len(src) > b.maxSliceLen {
			if strings.EqualFold(parentKey, "lines") {
				src = src[len(src)-b.maxSliceLen:]
			} else {
				src = src[:b.maxSliceLen]
			}
		}
		out := make([]any, len(src))
		for i, item := range src {
			out[i] = sanitizeToolJSONNode("", item, trimmedKey, b)
		}
		return out
	case map[string]any:
		keys := make([]string, 0, len(val))
		for k := range val {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		if b.maxMapKeys > 0 && len(keys) > b.maxMapKeys {
			keys = keys[:b.maxMapKeys]
		}
		out := make(map[string]any, len(keys))
		for _, k := range keys {
			cleanKey := redactToolText(k, trimmedKey, 128)
			if sensitiveJSONFieldKeyRE.MatchString(k) {
				out[cleanKey] = "[REDACTED]"
				continue
			}
			out[cleanKey] = sanitizeToolJSONNode(k, val[k], trimmedKey, b)
		}
		return out
	default:
		return val
	}
}

func encodeRedactedToolJSON(v any, apiKey string) string {
	raw, err := json.Marshal(v)
	if err != nil {
		return `{"error":"序列化工具结果失败"}`
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var tree any
	if err := dec.Decode(&tree); err != nil {
		return `{"error":"解析工具结果失败"}`
	}

	trimmedKey := strings.TrimSpace(apiKey)
	tiers := []toolJSONBudget{
		{maxStrRunes: 1800, maxSliceLen: 180, maxMapKeys: 0},
		{maxStrRunes: 600, maxSliceLen: 45, maxMapKeys: 80},
		{maxStrRunes: 220, maxSliceLen: 16, maxMapKeys: 40},
		{maxStrRunes: 96, maxSliceLen: 6, maxMapKeys: 16},
	}
	var lastEncoded []byte
	for _, tier := range tiers {
		sanitized := sanitizeToolJSONNode("", tree, trimmedKey, tier)
		encoded, mErr := json.Marshal(sanitized)
		if mErr != nil {
			continue
		}
		lastEncoded = encoded
		if utf8.RuneCount(encoded) <= maxToolJSONRunes {
			return string(encoded)
		}
	}
	preview := ""
	if len(lastEncoded) > 0 {
		preview = logclean.TruncateRunes(string(lastEncoded), maxToolJSONRunes-120)
	}
	fallback, err := json.Marshal(map[string]any{
		"truncated": true,
		"preview":   preview,
	})
	if err != nil {
		return `{"truncated":true}`
	}
	return string(fallback)
}

type toolTracker struct {
	mu           sync.Mutex
	seq          int
	started      bool
	defaultCtr   string
	apiKey       string
	onToolCall   func(ToolStep)
	onToolResult func(ToolStep)
	steps        []ToolStep
}

func (tr *toolTracker) markStarted() {
	tr.mu.Lock()
	tr.started = true
	tr.mu.Unlock()
}

func (tr *toolTracker) hasStarted() bool {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	return tr.started
}

func (tr *toolTracker) stepsSnapshot() []ToolStep {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	return slices.Clone(tr.steps)
}

func (tr *toolTracker) runTool(
	parentCtx context.Context,
	toolName string,
	label string,
	fn func(ctx context.Context) (result any, summary string, err error),
) string {
	tr.mu.Lock()
	tr.seq++
	tr.started = true
	callID := fmt.Sprintf("step_%d", tr.seq)
	tr.mu.Unlock()

	startStep := ToolStep{
		CallID: callID,
		Tool:   toolName,
		Label:  label,
		OK:     true,
	}
	if tr.onToolCall != nil {
		tr.onToolCall(startStep)
	}

	tCtx, cancel := context.WithTimeout(parentCtx, perToolTimeout)
	started := time.Now()
	res, summary, err := fn(tCtx)
	cancel()
	dur := time.Since(started).Milliseconds()

	doneStep := ToolStep{
		CallID:     callID,
		Tool:       toolName,
		Label:      label,
		DurationMs: dur,
	}
	var payload string
	if err != nil {
		errText := redactErrText(err.Error(), tr.apiKey, 160)
		doneStep.OK = false
		doneStep.Summary = errText
		payload = encodeRedactedToolJSON(map[string]any{"ok": false, "error": errText}, tr.apiKey)
	} else {
		doneStep.OK = true
		doneStep.Summary = logclean.TruncateRunes(logclean.Redact(summary), 120)
		payload = encodeRedactedToolJSON(res, tr.apiKey)
	}
	tr.mu.Lock()
	tr.steps = append(tr.steps, doneStep)
	tr.mu.Unlock()
	if tr.onToolResult != nil {
		tr.onToolResult(doneStep)
	}
	return payload
}

type emptyToolArgs struct{}

type containerRefArgs struct {
	Container string `json:"container,omitempty" jsonschema:"description=目标容器名称或 ID（留空则默认当前正在诊断的容器）"`
}

type fetchLogsArgs struct {
	Container string `json:"container,omitempty" jsonschema:"description=目标容器名称或 ID（留空则默认当前容器，也可传入同主机依赖容器名如 redis/mysql）"`
	Tail      int    `json:"tail,omitempty" jsonschema:"description=拉取末尾日志行数，范围 20-180，默认 100"`
	Since     string `json:"since,omitempty" jsonschema:"description=可选时间窗口，如 15m、1h、2h"`
	Keyword   string `json:"keyword,omitempty" jsonschema:"description=可选过滤关键词或 TraceID（不区分大小写）"`
}

type runClustersArgs struct {
	Severity string `json:"severity,omitempty" jsonschema:"description=按日志级别筛选：ALL / ERR / WARN / INFO，默认 ALL"`
}

type searchHistoryArgs struct {
	Query    string `json:"query" jsonschema:"description=要跨历史运行检索的报错关键词、异常类名、Logger 或 TraceID"`
	Severity string `json:"severity,omitempty" jsonschema:"description=可选级别筛选：ALL / ERR / WARN / INFO"`
	Limit    int    `json:"limit,omitempty" jsonschema:"description=最大返回条数（1-20，默认 12）"`
}

type recentRunsArgs struct {
	Limit int `json:"limit,omitempty" jsonschema:"description=返回最近运行与 Git 快照条数（1-10，默认 5）"`
}

type searchRepoCodeArgs struct {
	Query      string `json:"query" jsonschema:"description=要检索的类名、方法名、报错关键词、缩写 Logger（如 c.e.w.OrderService）或配置键"`
	PathPrefix string `json:"pathPrefix,omitempty" jsonschema:"description=可选仓库内相对目录或文件前缀过滤（如 src/main/java 或 internal/order）"`
}

type readRepoFileArgs struct {
	Path      string `json:"path" jsonschema:"description=仓库内相对路径、堆栈文件名（如 OrderService.java:153）或完整/缩写 Logger 类名"`
	StartLine int    `json:"startLine,omitempty" jsonschema:"description=起始行号（1 基，留空或 0 则围绕堆栈行号或从文件顶部读取）"`
	EndLine   int    `json:"endLine,omitempty" jsonschema:"description=结束行号（单次最多返回 160 行）"`
}

func buildDiagnosticEinoTools(
	src DiagnosticSource,
	caps LiveSourceCapabilities,
	tr *toolTracker,
) ([]tool.BaseTool, error) {
	if src == nil {
		return nil, nil
	}
	// 自定义 DiagnosticSource 实现未经过 NewLiveDiagnosticSource 构造时默认开启全部工具能力。
	if _, isLive := src.(*liveDiagnosticSource); !isLive {
		caps = LiveSourceCapabilities{
			HasDocker:     true,
			HasRemoteHost: true,
			HasRun:        true,
			HasWorkflow:   true,
			HasHistory:    true,
			HasRepo:       true,
		}
	}

	var tools []tool.BaseTool
	resolveCtr := func(c string) string {
		c = strings.TrimSpace(c)
		if c == "" {
			return tr.defaultCtr
		}
		return c
	}

	if caps.HasDocker {
		tList, err := utils.InferTool(
			"list_containers",
			"列出当前主机上的全部 Docker 容器及运行/异常状态，用于检查上下游依赖容器（如数据库、缓存、网关）是否健康",
			func(ctx context.Context, _ emptyToolArgs) (string, error) {
				out := tr.runTool(ctx, "list_containers", "查看同主机容器运行状态", func(cCtx context.Context) (any, string, error) {
					list, err := src.ListContainers(cCtx)
					if err != nil {
						return nil, "", err
					}
					abn := 0
					for _, item := range list {
						if item.Abnormal {
							abn++
						}
					}
					return list, fmt.Sprintf("共 %d 个容器，异常 %d 个", len(list), abn), nil
				})
				return out, nil
			},
		)
		if err != nil {
			return nil, err
		}
		tools = append(tools, tList)

		tInspect, err := utils.InferTool(
			"inspect_container",
			"读取指定容器的详细配置与退出诊断信息（含 OOMKilled、ExitCode、RestartCount、镜像、端口映射、挂载卷、网络及已脱敏环境变量）",
			func(ctx context.Context, in containerRefArgs) (string, error) {
				target := resolveCtr(in.Container)
				if target == "" {
					tr.markStarted()
					return `{"ok":false,"error":"请提供容器名称或 ID"}`, nil
				}
				label := fmt.Sprintf("核查容器状态与配置 (%s)", logclean.TruncateRunes(target, 28))
				out := tr.runTool(ctx, "inspect_container", label, func(cCtx context.Context) (any, string, error) {
					d, err := src.InspectContainer(cCtx, target)
					if err != nil {
						return nil, "", err
					}
					d.Env = redactContainerEnv(d.Env)
					for i := range d.Cmd {
						d.Cmd[i] = logclean.Redact(d.Cmd[i])
					}
					sum := fmt.Sprintf("%s · OOM=%v · Exit=%d · 重启 %d 次", d.State, d.OOMKilled, d.ExitCode, d.RestartCount)
					return d, sum, nil
				})
				return out, nil
			},
		)
		if err != nil {
			return nil, err
		}
		tools = append(tools, tInspect)

		tStats, err := utils.InferTool(
			"get_container_stats",
			"采样指定容器当前的实时 CPU 使用率、内存占用/上限、网络流量与进程数，用于排查内存逼近上限或 CPU 飙高",
			func(ctx context.Context, in containerRefArgs) (string, error) {
				target := resolveCtr(in.Container)
				if target == "" {
					tr.markStarted()
					return `{"ok":false,"error":"请提供容器名称或 ID"}`, nil
				}
				label := fmt.Sprintf("采样容器实时资源 (%s)", logclean.TruncateRunes(target, 28))
				out := tr.runTool(ctx, "get_container_stats", label, func(cCtx context.Context) (any, string, error) {
					st, err := src.ContainerStats(cCtx, target)
					if err != nil {
						return nil, "", err
					}
					sum := fmt.Sprintf("CPU %.1f%% · 内存 %.1f%% (%dMB/%dMB) · PID %d",
						st.CPUPercent, st.MemoryPercent, st.MemoryUsage>>20, st.MemoryLimit>>20, st.PIDs)
					return st, sum, nil
				})
				return out, nil
			},
		)
		if err != nil {
			return nil, err
		}
		tools = append(tools, tStats)

		tLogs, err := utils.InferTool(
			"fetch_container_logs",
			"只读拉取当前主机上指定容器的脱敏日志片段，支持指定时间窗（如 30m、2h）和关键词/TraceID 过滤，可用于补查配对请求日志或关联容器报错",
			func(ctx context.Context, in fetchLogsArgs) (string, error) {
				target := resolveCtr(in.Container)
				if target == "" {
					tr.markStarted()
					return `{"ok":false,"error":"请提供容器名称或 ID"}`, nil
				}
				label := fmt.Sprintf("检索容器脱敏日志 (%s)", logclean.TruncateRunes(target, 26))
				if strings.TrimSpace(in.Keyword) != "" {
					label = fmt.Sprintf("按关键词检索日志 (%s · %s)", logclean.TruncateRunes(target, 18), logclean.TruncateRunes(in.Keyword, 16))
				}
				out := tr.runTool(ctx, "fetch_container_logs", label, func(cCtx context.Context) (any, string, error) {
					lines, err := src.FetchContainerLogs(cCtx, target, in.Tail, in.Since, in.Keyword)
					if err != nil {
						return nil, "", err
					}
					return map[string]any{
						"container": target,
						"matched":   len(lines),
						"lines":     lines,
					}, fmt.Sprintf("命中 %d 行脱敏日志", len(lines)), nil
				})
				return out, nil
			},
		)
		if err != nil {
			return nil, err
		}
		tools = append(tools, tLogs)
	}

	if caps.HasRemoteHost {
		tHost, err := utils.InferTool(
			"inspect_host_health",
			"采集远端 Linux 宿主机的实时 CPU/Load/内存/Swap/磁盘分区使用率，以及高占进程 Top 榜和监听端口表，用于排查磁盘满、宿主机内存不足或端口冲突",
			func(ctx context.Context, _ emptyToolArgs) (string, error) {
				out := tr.runTool(ctx, "inspect_host_health", "核查宿主机磁盘、负载与监听端口", func(cCtx context.Context) (any, string, error) {
					snap, err := src.InspectHostHealth(cCtx)
					if err != nil {
						return nil, "", err
					}
					sum := fmt.Sprintf("CPU %.1f%% · 内存 %.1f%% · 监听端口 %d 个", snap.CPUPercent, snap.MemPercent, len(snap.Ports))
					return snap, sum, nil
				})
				return out, nil
			},
		)
		if err != nil {
			return nil, err
		}
		tools = append(tools, tHost)
	}

	if caps.HasRun {
		tClusters, err := utils.InferTool(
			"get_run_clusters",
			"读取本次工作流运行的完整日志模板聚类列表（含未在摘要中展开的其余 INFO/WARN/ERR 聚类模板、频次、变化状态与脱敏样本）",
			func(ctx context.Context, in runClustersArgs) (string, error) {
				out := tr.runTool(ctx, "get_run_clusters", "读取本次运行全量日志聚类明细", func(cCtx context.Context) (any, string, error) {
					list, err := src.GetRunClusters(cCtx, in.Severity)
					if err != nil {
						return nil, "", err
					}
					return list, fmt.Sprintf("返回 %d 条日志聚类模板", len(list)), nil
				})
				return out, nil
			},
		)
		if err != nil {
			return nil, err
		}
		tools = append(tools, tClusters)
	}

	if caps.HasHistory {
		tSearch, err := utils.InferTool(
			"search_history_clusters",
			"跨历史运行记录检索报错模板、异常类名、Logger 或 TraceID，判断某类报错是首次出现还是历史旧疾",
			func(ctx context.Context, in searchHistoryArgs) (string, error) {
				q := strings.TrimSpace(in.Query)
				label := fmt.Sprintf("检索历史聚类 (%s)", logclean.TruncateRunes(q, 24))
				out := tr.runTool(ctx, "search_history_clusters", label, func(cCtx context.Context) (any, string, error) {
					list, err := src.SearchHistoryClusters(cCtx, q, in.Severity, in.Limit)
					if err != nil {
						return nil, "", err
					}
					return list, fmt.Sprintf("匹配 %d 条历史聚类记录", len(list)), nil
				})
				return out, nil
			},
		)
		if err != nil {
			return nil, err
		}
		tools = append(tools, tSearch)
	}

	if caps.HasWorkflow {
		tRuns, err := utils.InferTool(
			"list_recent_runs_and_snapshots",
			"查看当前工作流最近几次运行统计与关联的只读 Git 代码提交快照（分支、Commit 列表、DiffStat），用于判断报错与哪次代码变更有关",
			func(ctx context.Context, in recentRunsArgs) (string, error) {
				out := tr.runTool(ctx, "list_recent_runs_and_snapshots", "对比近期运行趋势与 Git 提交快照", func(cCtx context.Context) (any, string, error) {
					runs, snaps, err := src.ListRecentRunsAndSnapshots(cCtx, in.Limit)
					if err != nil {
						return nil, "", err
					}
					return map[string]any{
						"runs":      runs,
						"snapshots": snaps,
					}, fmt.Sprintf("读取 %d 次运行与 %d 份 Git 快照", len(runs), len(snaps)), nil
				})
				return out, nil
			},
		)
		if err != nil {
			return nil, err
		}
		tools = append(tools, tRuns)
	}

	if caps.HasRepo {
		tCodeSearch, err := utils.InferTool(
			"search_repo_code",
			"在本次运行锚定的只读 Git 代码快照版本（精确锁定快照 Commit 对象，不受本地未提交脏文件干扰）中检索类名、方法名、异常文案或缩写 Logger，快速定位业务源文件",
			func(ctx context.Context, in searchRepoCodeArgs) (string, error) {
				q := strings.TrimSpace(in.Query)
				if q == "" {
					tr.markStarted()
					return `{"ok":false,"error":"query 不能为空"}`, nil
				}
				label := fmt.Sprintf("检索快照源码 (%s)", logclean.TruncateRunes(q, 24))
				out := tr.runTool(ctx, "search_repo_code", label, func(cCtx context.Context) (any, string, error) {
					res, err := src.SearchRepoCode(cCtx, q, in.PathPrefix)
					if err != nil {
						return nil, "", err
					}
					return res, fmt.Sprintf("命中 %d 处代码 · 匹配文件 %d 个 (@%s)", len(res.Hits), len(res.MatchedFiles), res.ShortRef), nil
				})
				return out, nil
			},
		)
		if err != nil {
			return nil, err
		}
		tools = append(tools, tCodeSearch)

		tCodeRead, err := utils.InferTool(
			"read_repo_file",
			"按相对路径、堆栈 Class.java:行号 或完整/缩写 Logger 类名，只读读取本次快照锚定 Git Commit 中的精确源代码片段（用于核实堆栈行号现场与真实业务逻辑）",
			func(ctx context.Context, in readRepoFileArgs) (string, error) {
				p := strings.TrimSpace(in.Path)
				if p == "" {
					tr.markStarted()
					return `{"ok":false,"error":"path 不能为空"}`, nil
				}
				label := fmt.Sprintf("读取快照源码 (%s)", logclean.TruncateRunes(p, 28))
				out := tr.runTool(ctx, "read_repo_file", label, func(cCtx context.Context) (any, string, error) {
					ex, err := src.ReadRepoFile(cCtx, p, in.StartLine, in.EndLine)
					if err != nil {
						return nil, "", err
					}
					return ex, fmt.Sprintf("%s:%d-%d (@%s)", path.Base(ex.Path), ex.StartLine, ex.EndLine, ex.ShortRef), nil
				})
				return out, nil
			},
		)
		if err != nil {
			return nil, err
		}
		tools = append(tools, tCodeRead)
	}

	return tools, nil
}
