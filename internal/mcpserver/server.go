// Package mcpserver 将 DevDeck 的 SQLite 工作流运行记录、Git 快照与
// 脱敏报错聚类暴露为严格只读的模型上下文协议（MCP）工具。
package mcpserver

import (
	"context"
	"fmt"
	"net/http"
	"strings"

	"devdeck/internal/buildinfo"
	"devdeck/internal/db"
	"devdeck/internal/logclean"
	"devdeck/internal/workflow"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const (
	maxSampleRunes = 800
	maxOutputRunes = 600
)

// ToolInfo 描述已注册的只读 MCP 工具，供设置页展示。
type ToolInfo struct {
	Name        string `json:"name"`
	Description string `json:"description"`
}

// ToolCatalog 返回 DevDeck 暴露的只读 MCP 工具完整列表。
func ToolCatalog() []ToolInfo {
	return []ToolInfo{
		{Name: "list_workflows", Description: "列出已保存的工作流模板及最近执行状态"},
		{Name: "list_runs", Description: "查看指定工作流的最近执行记录"},
		{Name: "get_run_summary", Description: "读取单次运行的步骤状态、Git 快照与重点报错聚类"},
		{Name: "get_error_clusters", Description: "读取某次运行（或工作流最新一次运行）的报错聚类，支持仅筛选激增项"},
		{Name: "search_error_clusters", Description: "跨历史运行检索报错模板、Logger、Trace ID 或脱敏样本"},
		{Name: "list_git_snapshots", Description: "查看最近的只读 Git 变更快照"},
	}
}

func boolPtr(b bool) *bool { return &b }

func readOnlyAnnotations(title string) *mcp.ToolAnnotations {
	return &mcp.ToolAnnotations{
		Title:           title,
		ReadOnlyHint:    true,
		DestructiveHint: boolPtr(false),
		OpenWorldHint:   boolPtr(false),
	}
}

func sanitizeCluster(c workflow.ClusterRecord) workflow.ClusterRecord {
	c.Template = logclean.Redact(c.Template)
	c.Logger = logclean.Redact(c.Logger)
	c.TraceID = logclean.Redact(c.TraceID)
	c.SampleRedacted = logclean.TruncateRunes(logclean.Redact(c.SampleRedacted), maxSampleRunes)
	return c
}

func sanitizeRun(r workflow.WorkflowRun) workflow.WorkflowRun {
	r.Error = logclean.TruncateRunes(logclean.Redact(r.Error), maxOutputRunes)
	return r
}

func sanitizeSnapshot(sn workflow.SnapshotRecord) workflow.SnapshotRecord {
	sn.Branch = logclean.Redact(sn.Branch)
	sn.DiffStat = logclean.TruncateRunes(logclean.Redact(sn.DiffStat), 1200)
	for i := range sn.Commits {
		sn.Commits[i].Author = logclean.Redact(sn.Commits[i].Author)
		sn.Commits[i].Subject = logclean.Redact(sn.Commits[i].Subject)
	}
	sn.Meta.TargetRef = logclean.Redact(sn.Meta.TargetRef)
	sn.Meta.LocalBranch = logclean.Redact(sn.Meta.LocalBranch)
	sn.Meta.ContainerImage = logclean.Redact(sn.Meta.ContainerImage)
	sn.Meta.ContainerEnv = logclean.Redact(sn.Meta.ContainerEnv)
	for i := range sn.Meta.Warnings {
		sn.Meta.Warnings[i] = logclean.Redact(sn.Meta.Warnings[i])
	}
	return sn
}

type listWorkflowsArgs struct{}

type listWorkflowsResult struct {
	Workflows []workflowSummary `json:"workflows"`
}

type workflowSummary struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	ProjectKind   string `json:"projectKind"`
	RepoPath      string `json:"repoPath,omitempty"`
	ContainerName string `json:"containerName,omitempty"`
	HasWriteSteps bool   `json:"hasWriteSteps"`
	LastRunStatus string `json:"lastRunStatus,omitempty"`
	LastRunAt     string `json:"lastRunAt,omitempty"`
}

type listRunsArgs struct {
	WorkflowID string `json:"workflow_id" jsonschema:"工作流 ID"`
	Limit      int    `json:"limit,omitempty" jsonschema:"返回条数（默认 10，最大 30）"`
}

type listRunsResult struct {
	Runs []workflow.WorkflowRun `json:"runs"`
}

type getRunSummaryArgs struct {
	RunID string `json:"run_id" jsonschema:"运行记录 ID"`
}

type getRunSummaryResult struct {
	Run      workflow.WorkflowRun     `json:"run"`
	Steps    []workflow.StepRun       `json:"steps"`
	Snapshot *workflow.SnapshotRecord `json:"snapshot,omitempty"`
	Clusters []workflow.ClusterRecord `json:"clusters"`
}

type getErrorClustersArgs struct {
	RunID      string `json:"run_id,omitempty" jsonschema:"指定运行记录 ID（与 workflow_id 二选一）"`
	WorkflowID string `json:"workflow_id,omitempty" jsonschema:"工作流 ID（未传 run_id 时自动取最近一次运行）"`
	Severity   string `json:"severity,omitempty" jsonschema:"级别筛选：ALL / ERR / WARN / INFO"`
	OnlySpikes bool   `json:"only_spikes,omitempty" jsonschema:"仅返回相比历史基线激增的报错聚类"`
	Limit      int    `json:"limit,omitempty" jsonschema:"返回条数（默认 30，最大 100）"`
}

type clustersResult struct {
	RunID    string                   `json:"runId,omitempty"`
	Clusters []workflow.ClusterRecord `json:"clusters"`
}

type searchClustersArgs struct {
	Query      string `json:"query" jsonschema:"搜索关键词（支持报错模板、Logger、Trace ID 或中文子串）"`
	Severity   string `json:"severity,omitempty" jsonschema:"级别筛选：ALL / ERR / WARN / INFO"`
	WorkflowID string `json:"workflow_id,omitempty" jsonschema:"可选：限定某个工作流 ID"`
	Limit      int    `json:"limit,omitempty" jsonschema:"返回条数（默认 20，最大 100）"`
}

type listSnapshotsArgs struct {
	WorkflowID string `json:"workflow_id,omitempty" jsonschema:"可选：限定某个工作流 ID"`
	Limit      int    `json:"limit,omitempty" jsonschema:"返回条数（默认 10，最大 30）"`
}

type listSnapshotsResult struct {
	Snapshots []workflow.SnapshotRecord `json:"snapshots"`
}

// NewReadOnlyServer 构建注册了 DevDeck 6 个严格只读工具的 MCP 服务。
func NewReadOnlyServer(wfSvc *workflow.Service) *mcp.Server {
	srv := mcp.NewServer(
		&mcp.Implementation{
			Name:    "devdeck",
			Version: buildinfo.Version,
		},
		nil,
	)

	mcp.AddTool(srv, &mcp.Tool{
		Name:        "list_workflows",
		Description: "列出 DevDeck 中已保存的工作流模板及最近运行状态（只读）。",
		Annotations: readOnlyAnnotations("列出工作流"),
	}, func(ctx context.Context, _ *mcp.CallToolRequest, _ listWorkflowsArgs) (*mcp.CallToolResult, listWorkflowsResult, error) {
		list, err := wfSvc.ListWorkflows(ctx)
		if err != nil {
			return nil, listWorkflowsResult{}, err
		}
		out := make([]workflowSummary, 0, len(list))
		for _, w := range list {
			out = append(out, workflowSummary{
				ID:            w.ID,
				Name:          w.Name,
				ProjectKind:   w.ProjectKind,
				RepoPath:      w.RepoPath,
				ContainerName: w.ContainerName,
				HasWriteSteps: w.HasWriteSteps,
				LastRunStatus: w.LastRunStatus,
				LastRunAt:     w.LastRunAt,
			})
		}
		return nil, listWorkflowsResult{Workflows: out}, nil
	})

	mcp.AddTool(srv, &mcp.Tool{
		Name:        "list_runs",
		Description: "列出指定工作流的最近执行记录（只读）。",
		Annotations: readOnlyAnnotations("列出运行记录"),
	}, func(ctx context.Context, _ *mcp.CallToolRequest, args listRunsArgs) (*mcp.CallToolResult, listRunsResult, error) {
		wfID := strings.TrimSpace(args.WorkflowID)
		if wfID == "" {
			return nil, listRunsResult{}, fmt.Errorf("workflow_id 不能为空")
		}
		limit := args.Limit
		if limit <= 0 {
			limit = 10
		}
		limit = min(limit, 30)
		runs, err := wfSvc.ListRuns(ctx, wfID, limit)
		if err != nil {
			return nil, listRunsResult{}, err
		}
		for i := range runs {
			runs[i] = sanitizeRun(runs[i])
		}
		return nil, listRunsResult{Runs: runs}, nil
	})

	mcp.AddTool(srv, &mcp.Tool{
		Name:        "get_run_summary",
		Description: "获取单次工作流运行的步骤明细、关联 Git 变更快照及脱敏后的重点报错聚类（含新增/持续/已消退与激增标记）。",
		Annotations: readOnlyAnnotations("读取运行摘要"),
	}, func(ctx context.Context, _ *mcp.CallToolRequest, args getRunSummaryArgs) (*mcp.CallToolResult, getRunSummaryResult, error) {
		runID := strings.TrimSpace(args.RunID)
		if runID == "" {
			return nil, getRunSummaryResult{}, fmt.Errorf("run_id 不能为空")
		}
		detail, err := wfSvc.GetRunDetail(ctx, runID)
		if err != nil {
			return nil, getRunSummaryResult{}, err
		}
		steps := make([]workflow.StepRun, 0, len(detail.Steps))
		for _, st := range detail.Steps {
			st.OutputRedacted = logclean.TruncateRunes(logclean.Redact(st.OutputRedacted), maxOutputRunes)
			st.Error = logclean.Redact(st.Error)
			steps = append(steps, st)
		}
		clusters := make([]workflow.ClusterRecord, 0, min(len(detail.Clusters), 30))
		for _, c := range detail.Clusters {
			clusters = append(clusters, sanitizeCluster(c))
			if len(clusters) >= 30 {
				break
			}
		}
		var snap *workflow.SnapshotRecord
		if detail.Snapshot != nil {
			cleaned := sanitizeSnapshot(*detail.Snapshot)
			snap = &cleaned
		}
		return nil, getRunSummaryResult{
			Run:      sanitizeRun(detail.Run),
			Steps:    steps,
			Snapshot: snap,
			Clusters: clusters,
		}, nil
	})

	mcp.AddTool(srv, &mcp.Tool{
		Name:        "get_error_clusters",
		Description: "读取指定运行（或工作流最近一次运行）的报错聚类，支持按级别过滤或仅查看激增报错。",
		Annotations: readOnlyAnnotations("读取报错聚类"),
	}, func(ctx context.Context, _ *mcp.CallToolRequest, args getErrorClustersArgs) (*mcp.CallToolResult, clustersResult, error) {
		runID := strings.TrimSpace(args.RunID)
		wfID := strings.TrimSpace(args.WorkflowID)
		if runID == "" {
			if wfID == "" {
				return nil, clustersResult{}, fmt.Errorf("run_id 和 workflow_id 至少传一个")
			}
			runs, err := wfSvc.ListRuns(ctx, wfID, 1)
			if err != nil {
				return nil, clustersResult{}, err
			}
			if len(runs) == 0 {
				return nil, clustersResult{Clusters: []workflow.ClusterRecord{}}, nil
			}
			runID = runs[0].ID
		}
		detail, err := wfSvc.GetRunDetail(ctx, runID)
		if err != nil {
			return nil, clustersResult{}, err
		}
		sev := strings.ToUpper(strings.TrimSpace(args.Severity))
		limit := args.Limit
		if limit <= 0 {
			limit = 30
		}
		limit = min(limit, 100)
		out := make([]workflow.ClusterRecord, 0)
		for _, c := range detail.Clusters {
			if sev != "" && sev != "ALL" && c.Severity != sev {
				continue
			}
			if args.OnlySpikes && !c.IsSpike {
				continue
			}
			out = append(out, sanitizeCluster(c))
			if len(out) >= limit {
				break
			}
		}
		return nil, clustersResult{RunID: runID, Clusters: out}, nil
	})

	mcp.AddTool(srv, &mcp.Tool{
		Name:        "search_error_clusters",
		Description: "跨历史运行检索脱敏后的报错模板、Logger、Trace ID 或样本内容（英文走 FTS5，中文走子串匹配）。",
		Annotations: readOnlyAnnotations("检索历史报错"),
	}, func(ctx context.Context, _ *mcp.CallToolRequest, args searchClustersArgs) (*mcp.CallToolResult, clustersResult, error) {
		limit := args.Limit
		if limit <= 0 {
			limit = 20
		}
		limit = min(limit, 100)
		list, err := wfSvc.SearchErrorClusters(ctx, args.Query, args.Severity, args.WorkflowID, "", limit)
		if err != nil {
			return nil, clustersResult{}, err
		}
		out := make([]workflow.ClusterRecord, 0, len(list))
		for _, c := range list {
			out = append(out, sanitizeCluster(c))
		}
		return nil, clustersResult{Clusters: out}, nil
	})

	mcp.AddTool(srv, &mcp.Tool{
		Name:        "list_git_snapshots",
		Description: "查看 DevDeck 记录的只读 Git 分支、提交历史与改动统计快照。",
		Annotations: readOnlyAnnotations("列出 Git 快照"),
	}, func(ctx context.Context, _ *mcp.CallToolRequest, args listSnapshotsArgs) (*mcp.CallToolResult, listSnapshotsResult, error) {
		limit := args.Limit
		if limit <= 0 {
			limit = 10
		}
		limit = min(limit, 30)
		list, err := wfSvc.ListSnapshots(ctx, args.WorkflowID, limit)
		if err != nil {
			return nil, listSnapshotsResult{}, err
		}
		for i := range list {
			list[i] = sanitizeSnapshot(list[i])
		}
		return nil, listSnapshotsResult{Snapshots: list}, nil
	})

	return srv
}

// NewHTTPHandler 将只读 MCP 服务挂载为无状态的 Streamable HTTP 处理器。
func NewHTTPHandler(wfSvc *workflow.Service) http.Handler {
	srv := NewReadOnlyServer(wfSvc)
	return mcp.NewStreamableHTTPHandler(
		func(_ *http.Request) *mcp.Server {
			return srv
		},
		&mcp.StreamableHTTPOptions{
			Stateless:                    true,
			JSONResponse:                 true,
			PropagateRequestCancellation: true,
		},
	)
}

// RunStdio 通过 Stdio 运行只读 MCP 服务，底层使用只读 SQLite WAL 连接。
func RunStdio(ctx context.Context, dataDir string) error {
	database, err := db.OpenReadOnly(dataDir)
	if err != nil {
		return err
	}
	defer func() { _ = database.Close() }()

	wfSvc := workflow.NewService(database, nil)
	srv := NewReadOnlyServer(wfSvc)
	return srv.Run(ctx, &mcp.StdioTransport{})
}
