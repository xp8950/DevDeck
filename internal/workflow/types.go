// Package workflow 存储参数化工作流模板，按拓扑顺序执行并支持
// 有界重试、超时与取消，同时将 Git 快照及 Drain3 报错聚类持久化到 SQLite。
package workflow

import (
	"errors"

	"devdeck/internal/gitops"
)

// ErrNotFound 表示工作流或运行 ID 不存在。
var ErrNotFound = errors.New("not found")

// ErrAlreadyRunning 表示启动的工作流已有活跃运行实例。
var ErrAlreadyRunning = errors.New("workflow already running")

// ErrWriteNotConfirmed 表示包含写操作步骤的工作流未携带 confirmWrite。
var ErrWriteNotConfirmed = errors.New("write step requires confirmation")

// ErrInvalidInput 表示工作流定义或输入参数校验失败。
var ErrInvalidInput = errors.New("invalid input")

// ErrInvalidQuery 表示搜索查询参数不合法（用于区分 HTTP 400 与 500）。
var ErrInvalidQuery = errors.New("invalid query")

// StepType 枚举支持的原子工作流步骤类型。
type StepType string

// 支持的原子工作流步骤类型常量。
const (
	StepGitSnapshot      StepType = "git_snapshot"
	StepDockerLogCollect StepType = "docker_log_collect"
	StepLogCleanCluster  StepType = "log_clean_cluster"
	StepLocalCmd         StepType = "local_cmd"
	StepSSHCmd           StepType = "ssh_cmd"
)

// StepDef 定义可组成 DAG 的工作流模板中的单个节点。
type StepDef struct {
	ID              string   `json:"id"`
	Name            string   `json:"name"`
	Type            StepType `json:"type"`
	TimeoutSec      int      `json:"timeoutSec,omitempty"`
	MaxRetries      int      `json:"maxRetries,omitempty"`
	ContinueOnError bool     `json:"continueOnError,omitempty"`
	AllowWrite      bool     `json:"allowWrite,omitempty"`

	// 步骤专用参数
	Tail          int      `json:"tail,omitempty"`
	Since         string   `json:"since,omitempty"`
	DropDebug     *bool    `json:"dropDebug,omitempty"`
	NoisePatterns []string `json:"noisePatterns,omitempty"`
	MaxClusters   int      `json:"maxClusters,omitempty"`

	// local_cmd（严格使用 argv，禁止拼接 Shell 命令）
	Program string   `json:"program,omitempty"`
	Args    []string `json:"args,omitempty"`
	Cwd     string   `json:"cwd,omitempty"`

	// ssh_cmd（在绑定的 SSH 主机上执行）
	Command string `json:"command,omitempty"`
}

// EdgeDef 按执行顺序连接两个步骤。
type EdgeDef struct {
	From string `json:"from"`
	To   string `json:"to"`
}

// Definition 是存储在 workflows.definition_json 中的 DAG JSON 结构。
type Definition struct {
	AutoIntervalMin int       `json:"autoIntervalMin,omitempty"`
	TargetRef       string    `json:"targetRef,omitempty"`
	Steps           []StepDef `json:"steps"`
	Edges           []EdgeDef `json:"edges"`
}

// Workflow 表示已保存的项目工作流模板。
type Workflow struct {
	ID                  string     `json:"id"`
	Name                string     `json:"name"`
	ProjectKind         string     `json:"projectKind"`
	RepoPath            string     `json:"repoPath"`
	TargetRef           string     `json:"targetRef,omitempty"`
	ServerID            string     `json:"serverId"`
	ContainerName       string     `json:"containerName"`
	AutoIntervalMin     int        `json:"autoIntervalMin"`
	Definition          Definition `json:"definition"`
	CreatedAt           string     `json:"createdAt"`
	UpdatedAt           string     `json:"updatedAt"`
	HasWriteSteps       bool       `json:"hasWriteSteps"`
	LastRunStatus       string     `json:"lastRunStatus,omitempty"`
	LastRunAt           string     `json:"lastRunAt,omitempty"`
	LastRunClusterCount int        `json:"lastRunClusterCount,omitempty"`
	LastRunErrCount     int        `json:"lastRunErrCount,omitempty"`
	LastRunWarnCount    int        `json:"lastRunWarnCount,omitempty"`
}

// WorkflowInput 是创建或更新工作流模板的请求载荷。
type WorkflowInput struct {
	Name            string     `json:"name"`
	ProjectKind     string     `json:"projectKind"`
	RepoPath        string     `json:"repoPath"`
	TargetRef       *string    `json:"targetRef,omitempty"`
	ServerID        string     `json:"serverId"`
	ContainerName   string     `json:"containerName"`
	AutoIntervalMin *int       `json:"autoIntervalMin,omitempty"`
	Definition      Definition `json:"definition"`
}

// RunParams 携带触发工作流时可选的单次运行覆盖参数。
type RunParams struct {
	Tail         int    `json:"tail,omitempty"`
	Since        string `json:"since,omitempty"`
	ConfirmWrite bool   `json:"confirmWrite,omitempty"`
	Trigger      string `json:"trigger,omitempty"`
}

// StepRun 记录某次工作流运行中的单次步骤执行尝试。
type StepRun struct {
	ID             string `json:"id"`
	RunID          string `json:"runId"`
	StepID         string `json:"stepId"`
	StepName       string `json:"stepName,omitempty"`
	StepType       string `json:"stepType"`
	Attempt        int    `json:"attempt"`
	Status         string `json:"status"`
	OutputRedacted string `json:"outputRedacted"`
	Error          string `json:"error"`
	StartedAt      string `json:"startedAt"`
	FinishedAt     string `json:"finishedAt"`
}

// WorkflowRun 表示单次工作流执行记录。
type WorkflowRun struct {
	ID           string `json:"id"`
	WorkflowID   string `json:"workflowId"`
	Trigger      string `json:"trigger"`
	Status       string `json:"status"`
	ParamsJSON   string `json:"paramsJson"`
	SnapshotID   string `json:"snapshotId"`
	Error        string `json:"error"`
	StartedAt    string `json:"startedAt"`
	FinishedAt   string `json:"finishedAt"`
	ClusterCount int    `json:"clusterCount,omitempty"`
	ErrCount     int    `json:"errCount,omitempty"`
	WarnCount    int    `json:"warnCount,omitempty"`
	InfoCount    int    `json:"infoCount,omitempty"`
}

// SnapshotRecord 是关联到某次运行的持久化 Git 变更快照。
type SnapshotRecord struct {
	ID         string              `json:"id"`
	WorkflowID string              `json:"workflowId"`
	RunID      string              `json:"runId"`
	RepoPath   string              `json:"repoPath"`
	Branch     string              `json:"branch"`
	HeadSHA    string              `json:"headSha"`
	PrevSHA    string              `json:"prevSha"`
	DirtyCount int                 `json:"dirtyCount"`
	DiffStat   string              `json:"diffStat"`
	Commits    []gitops.CommitInfo `json:"commits"`
	Meta       gitops.SnapshotMeta `json:"meta,omitempty"`
	CreatedAt  string              `json:"createdAt"`
}

// ClusterRecord 是持久化的 Drain3 报错聚类，包含可选的相对上次运行对比状态。
type ClusterRecord struct {
	ID             string  `json:"id"`
	WorkflowID     string  `json:"workflowId"`
	RunID          string  `json:"runId"`
	SnapshotID     string  `json:"snapshotId"`
	ServerID       string  `json:"serverId"`
	ContainerName  string  `json:"containerName"`
	Fingerprint    string  `json:"fingerprint"`
	Template       string  `json:"template"`
	Severity       string  `json:"severity"`
	Count          int     `json:"count"`
	SampleRedacted string  `json:"sampleRedacted"`
	TraceID        string  `json:"traceId"`
	Logger         string  `json:"logger"`
	FirstSeen      string  `json:"firstSeen"`
	LastSeen       string  `json:"lastSeen"`
	DiffStatus     string  `json:"diffStatus,omitempty"` // new（新增） | continuing（持续） | resolved（已消退）
	PrevCount      int     `json:"prevCount,omitempty"`
	BaselineCount  float64 `json:"baselineCount,omitempty"`
	SpikeRatio     float64 `json:"spikeRatio,omitempty"`
	IsSpike        bool    `json:"isSpike,omitempty"`
}

// RunDetail 汇总某次工作流运行及其步骤记录、Git 快照与日志聚类。
type RunDetail struct {
	Run         WorkflowRun     `json:"run"`
	Steps       []StepRun       `json:"steps"`
	Snapshot    *SnapshotRecord `json:"snapshot,omitempty"`
	Clusters    []ClusterRecord `json:"clusters"`
	HasBaseline bool            `json:"hasBaseline,omitempty"`
}

// ScheduleAlert 描述后台定时自动巡检发现运行失败、新增 ERR 或报错激增时的告警摘要。
type ScheduleAlert struct {
	WorkflowID   string
	WorkflowName string
	Container    string
	RunID        string
	Failed       bool
	ErrorText    string
	NewErrCount  int
	SpikeCount   int
	TopTemplate  string
}
