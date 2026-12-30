package workflow

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"sync"
	"time"
	"unicode"

	"devdeck/internal/db"
	"devdeck/internal/docker"
	"devdeck/internal/gitops"
	"devdeck/internal/logclean"
)

const (
	keepRunsPerWF = 100
	utcNanoLayout = "2006-01-02T15:04:05.000000000Z"
)

func nowUTC() string { return time.Now().UTC().Format(utcNanoLayout) }

// Service 管理工作流、执行记录、Git 快照及报错聚类。
type Service struct {
	db  *db.DB
	mgr *docker.Manager

	mu              sync.Mutex
	wg              sync.WaitGroup
	closed          bool
	running         map[string]activeRun // 按 workflowID 索引
	deleting        map[string]struct{}  // 正在删除中的 workflowID，防止 StartRun 并发插入
	byRunID         map[string]string    // 按 runID 反查所属 workflowID
	lastAutoAttempt map[string]time.Time // workflowID -> 最近一次自动巡检调度尝试时间
	schedCancel     context.CancelFunc
	schedDone       chan struct{}
	onScheduleAlert func(ScheduleAlert)
}

type activeRun struct {
	runID  string
	cancel context.CancelFunc
}

// SetScheduleAlertHandler 注册后台定时巡检发现新增报错、激增或执行失败时的通知回调。
func (s *Service) SetScheduleAlertHandler(fn func(ScheduleAlert)) {
	s.mu.Lock()
	s.onScheduleAlert = fn
	s.mu.Unlock()
}

// NewService 使用 database 和 Docker 管理器创建工作流服务。
func NewService(database *db.DB, mgr *docker.Manager) *Service {
	return &Service{
		db:              database,
		mgr:             mgr,
		running:         make(map[string]activeRun),
		deleting:        make(map[string]struct{}),
		byRunID:         make(map[string]string),
		lastAutoAttempt: make(map[string]time.Time),
	}
}

func newID(prefix string) string {
	var buf [8]byte
	_, _ = rand.Read(buf[:])
	return prefix + "-" + hex.EncodeToString(buf[:])
}

func hasWriteSteps(def Definition) bool {
	for _, s := range def.Steps {
		if s.Type == StepLocalCmd || s.Type == StepSSHCmd {
			return true
		}
	}
	return false
}

func boolPtr(b bool) *bool { return &b }

// ValidateDefinition 校验步骤 ID、步骤类型，并验证连线构成合法的 DAG。
func ValidateDefinition(def Definition) ([]StepDef, error) {
	if len(def.Steps) == 0 {
		return nil, errors.New("工作流至少需要一个步骤")
	}
	if def.AutoIntervalMin < 0 || (def.AutoIntervalMin > 0 && def.AutoIntervalMin < 5) || def.AutoIntervalMin > 1440 {
		return nil, errors.New("自动巡检间隔需为关闭（0）或 5~1440 分钟")
	}
	if def.AutoIntervalMin > 0 && hasWriteSteps(def) {
		return nil, errors.New("包含写操作步骤的工作流禁止开启自动巡检")
	}
	if tr := strings.TrimSpace(def.TargetRef); tr != "" {
		if strings.HasPrefix(tr, "-") || strings.ContainsAny(tr, "\r\n\x00") || len([]rune(tr)) > 200 {
			return nil, errors.New("目标代码分支/Tag 格式不合法")
		}
	}
	byID := make(map[string]StepDef, len(def.Steps))
	inDeg := make(map[string]int, len(def.Steps))
	adj := make(map[string][]string, len(def.Steps))
	orderIdx := make(map[string]int, len(def.Steps))

	for i, s := range def.Steps {
		id := strings.TrimSpace(s.ID)
		if id == "" {
			return nil, errors.New("步骤 ID 不能为空")
		}
		if _, dup := byID[id]; dup {
			return nil, fmt.Errorf("重复的步骤 ID: %s", id)
		}
		switch s.Type {
		case StepGitSnapshot, StepDockerLogCollect, StepLogCleanCluster, StepLocalCmd, StepSSHCmd:
		default:
			return nil, fmt.Errorf("不支持的步骤类型: %s", s.Type)
		}
		if s.Type == StepLocalCmd && strings.TrimSpace(s.Program) == "" {
			return nil, fmt.Errorf("步骤 %s 缺少 program", id)
		}
		if s.Type == StepSSHCmd && strings.TrimSpace(s.Command) == "" {
			return nil, fmt.Errorf("步骤 %s 缺少 command", id)
		}
		s.ID = id
		byID[id] = s
		inDeg[id] = 0
		orderIdx[id] = i
	}

	seenEdge := make(map[string]struct{}, len(def.Edges))
	for _, e := range def.Edges {
		from := strings.TrimSpace(e.From)
		to := strings.TrimSpace(e.To)
		if _, ok := byID[from]; !ok {
			return nil, fmt.Errorf("连线起点步骤不存在: %s", from)
		}
		if _, ok := byID[to]; !ok {
			return nil, fmt.Errorf("连线终点步骤不存在: %s", to)
		}
		if from == to {
			return nil, fmt.Errorf("步骤 %s 不能连接到自身", from)
		}
		key := from + "\x00" + to
		if _, dup := seenEdge[key]; dup {
			continue
		}
		seenEdge[key] = struct{}{}
		adj[from] = append(adj[from], to)
		inDeg[to]++
	}

	// 确定性 Kahn 拓扑排序，入度相同时保留声明顺序。
	var queue []string
	for id := range byID {
		if inDeg[id] == 0 {
			queue = append(queue, id)
		}
	}
	ordered := make([]StepDef, 0, len(def.Steps))
	for len(queue) > 0 {
		// 在零入度节点中选择声明序号最小的一项，以保证顺序确定。
		best := 0
		for i := 1; i < len(queue); i++ {
			if orderIdx[queue[i]] < orderIdx[queue[best]] {
				best = i
			}
		}
		cur := queue[best]
		queue = append(queue[:best], queue[best+1:]...)
		ordered = append(ordered, byID[cur])
		for _, nxt := range adj[cur] {
			inDeg[nxt]--
			if inDeg[nxt] == 0 {
				queue = append(queue, nxt)
			}
		}
	}
	if len(ordered) != len(def.Steps) {
		return nil, errors.New("工作流存在循环依赖，无法执行")
	}
	return ordered, nil
}

// SeedDefaults 按 seed key 幂等写入初始只读模板。
func (s *Service) SeedDefaults(ctx context.Context) error {
	seeds := []struct {
		key string
		in  WorkflowInput
	}{
		{
			key: "seed:generic-docker-troubleshoot",
			in: WorkflowInput{
				Name:        "通用容器日志排查",
				ProjectKind: "generic",
				Definition: Definition{
					Steps: []StepDef{
						{ID: "collect", Name: "采集容器日志", Type: StepDockerLogCollect, Tail: 10000, TimeoutSec: 30},
						{ID: "clean", Name: "清洗脱敏与聚类", Type: StepLogCleanCluster, DropDebug: boolPtr(true), MaxClusters: 200, TimeoutSec: 20},
					},
					Edges: []EdgeDef{{From: "collect", To: "clean"}},
				},
			},
		},
	}

	for _, sd := range seeds {
		done, err := s.db.HasSeed(ctx, sd.key)
		if err != nil {
			return err
		}
		if done {
			continue
		}
		if _, err := s.CreateWorkflow(ctx, sd.in); err != nil {
			return err
		}
		if err := s.db.MarkSeed(ctx, sd.key); err != nil {
			return err
		}
	}
	return nil
}

func prepareWorkflowInput(in *WorkflowInput) (name, kind, repo, serverID, containerName string, defBytes []byte, err error) {
	name = strings.TrimSpace(in.Name)
	if name == "" {
		return "", "", "", "", "", nil, errors.New("工作流名称不能为空")
	}
	if in.AutoIntervalMin != nil {
		in.Definition.AutoIntervalMin = *in.AutoIntervalMin
	}
	if in.TargetRef != nil {
		in.Definition.TargetRef = strings.TrimSpace(*in.TargetRef)
	} else {
		in.Definition.TargetRef = strings.TrimSpace(in.Definition.TargetRef)
	}
	if _, err = ValidateDefinition(in.Definition); err != nil {
		return "", "", "", "", "", nil, err
	}
	// 与 ValidateDefinition 保持一致，落盘前统一裁剪步骤 ID 与连线端点空白。
	steps := make([]StepDef, len(in.Definition.Steps))
	for i, st := range in.Definition.Steps {
		st.ID = strings.TrimSpace(st.ID)
		steps[i] = st
	}
	edges := make([]EdgeDef, len(in.Definition.Edges))
	for i, ed := range in.Definition.Edges {
		ed.From = strings.TrimSpace(ed.From)
		ed.To = strings.TrimSpace(ed.To)
		edges[i] = ed
	}
	in.Definition = Definition{
		AutoIntervalMin: in.Definition.AutoIntervalMin,
		TargetRef:       in.Definition.TargetRef,
		Steps:           steps,
		Edges:           edges,
	}
	kind = strings.TrimSpace(in.ProjectKind)
	if kind == "" {
		kind = "generic"
	}
	defBytes, err = json.Marshal(in.Definition)
	if err != nil {
		return "", "", "", "", "", nil, err
	}
	return name, kind, strings.TrimSpace(in.RepoPath), strings.TrimSpace(in.ServerID), strings.TrimSpace(in.ContainerName), defBytes, nil
}

// CreateWorkflow 校验并保存新的工作流模板。
func (s *Service) CreateWorkflow(ctx context.Context, in WorkflowInput) (Workflow, error) {
	name, kind, repo, serverID, containerName, defBytes, err := prepareWorkflowInput(&in)
	if err != nil {
		return Workflow{}, err
	}
	now := nowUTC()
	wf := Workflow{
		ID:              newID("wf"),
		Name:            name,
		ProjectKind:     kind,
		RepoPath:        repo,
		TargetRef:       in.Definition.TargetRef,
		ServerID:        serverID,
		ContainerName:   containerName,
		AutoIntervalMin: in.Definition.AutoIntervalMin,
		Definition:      in.Definition,
		CreatedAt:       now,
		UpdatedAt:       now,
		HasWriteSteps:   hasWriteSteps(in.Definition),
	}
	if _, err := s.db.WriteDB().ExecContext(ctx, `
		INSERT INTO workflows(id, name, project_kind, repo_path, server_id, container_name, definition_json, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, wf.ID, wf.Name, wf.ProjectKind, wf.RepoPath, wf.ServerID, wf.ContainerName, string(defBytes), now, now); err != nil {
		return Workflow{}, err
	}
	return wf, nil
}

// UpdateWorkflow 更新已有工作流定义。
func (s *Service) UpdateWorkflow(ctx context.Context, id string, in WorkflowInput) (Workflow, error) {
	name, kind, repo, serverID, containerName, defBytes, err := prepareWorkflowInput(&in)
	if err != nil {
		return Workflow{}, err
	}
	now := nowUTC()
	res, err := s.db.WriteDB().ExecContext(ctx, `
		UPDATE workflows
		SET name = ?, project_kind = ?, repo_path = ?, server_id = ?, container_name = ?, definition_json = ?, updated_at = ?
		WHERE id = ?
	`, name, kind, repo, serverID, containerName, string(defBytes), now, id)
	if err != nil {
		return Workflow{}, err
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return Workflow{}, err
	}
	if affected == 0 {
		return Workflow{}, ErrNotFound
	}
	s.mu.Lock()
	delete(s.lastAutoAttempt, id)
	s.mu.Unlock()
	return s.GetWorkflow(ctx, id)
}

// DeleteWorkflow 删除工作流及其级联的运行记录、快照、聚类（FTS5 由触发器自动同步）。
func (s *Service) DeleteWorkflow(ctx context.Context, id string) error {
	s.mu.Lock()
	if _, busy := s.running[id]; busy {
		s.mu.Unlock()
		return ErrAlreadyRunning
	}
	if _, del := s.deleting[id]; del {
		s.mu.Unlock()
		return ErrNotFound
	}
	s.deleting[id] = struct{}{}
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.deleting, id)
		delete(s.lastAutoAttempt, id)
		s.mu.Unlock()
	}()

	res, err := s.db.WriteDB().ExecContext(ctx, `DELETE FROM workflows WHERE id = ?`, id)
	if err != nil {
		return err
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if affected == 0 {
		return ErrNotFound
	}
	return nil
}

const workflowListSQL = `
	WITH target_wf AS (
		SELECT w.rowid AS w_rowid, w.id, w.name, w.project_kind, w.repo_path, w.server_id, w.container_name,
		       w.definition_json, w.created_at, w.updated_at,
		       lr.id AS last_run_id, COALESCE(lr.status, '') AS last_run_status, COALESCE(lr.started_at, '') AS last_run_at
		FROM workflows w
		LEFT JOIN workflow_runs lr ON lr.rowid = (
			SELECT r.rowid FROM workflow_runs r WHERE r.workflow_id = w.id ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1
		)
	)
	SELECT tw.id, tw.name, tw.project_kind, tw.repo_path, tw.server_id, tw.container_name,
	       tw.definition_json, tw.created_at, tw.updated_at, tw.last_run_status, tw.last_run_at,
	       COALESCE(ec.cluster_cnt, 0), COALESCE(ec.err_cnt, 0), COALESCE(ec.warn_cnt, 0)
	FROM target_wf tw
	LEFT JOIN (
		SELECT run_id,
		       COUNT(*) AS cluster_cnt,
		       SUM(CASE WHEN severity = 'ERR' THEN 1 ELSE 0 END) AS err_cnt,
		       SUM(CASE WHEN severity = 'WARN' THEN 1 ELSE 0 END) AS warn_cnt
		FROM error_clusters
		WHERE run_id IN (SELECT last_run_id FROM target_wf WHERE last_run_id IS NOT NULL)
		GROUP BY run_id
	) ec ON ec.run_id = tw.last_run_id
	ORDER BY tw.updated_at DESC, tw.w_rowid DESC`

const workflowSelectByIDSQL = `
	WITH target_wf AS (
		SELECT w.id, w.name, w.project_kind, w.repo_path, w.server_id, w.container_name,
		       w.definition_json, w.created_at, w.updated_at,
		       lr.id AS last_run_id, COALESCE(lr.status, '') AS last_run_status, COALESCE(lr.started_at, '') AS last_run_at
		FROM workflows w
		LEFT JOIN workflow_runs lr ON lr.rowid = (
			SELECT r.rowid FROM workflow_runs r WHERE r.workflow_id = w.id ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1
		)
		WHERE w.id = ?
	)
	SELECT tw.id, tw.name, tw.project_kind, tw.repo_path, tw.server_id, tw.container_name,
	       tw.definition_json, tw.created_at, tw.updated_at, tw.last_run_status, tw.last_run_at,
	       COALESCE(ec.cluster_cnt, 0), COALESCE(ec.err_cnt, 0), COALESCE(ec.warn_cnt, 0)
	FROM target_wf tw
	LEFT JOIN (
		SELECT run_id,
		       COUNT(*) AS cluster_cnt,
		       SUM(CASE WHEN severity = 'ERR' THEN 1 ELSE 0 END) AS err_cnt,
		       SUM(CASE WHEN severity = 'WARN' THEN 1 ELSE 0 END) AS warn_cnt
		FROM error_clusters
		WHERE run_id IN (SELECT last_run_id FROM target_wf WHERE last_run_id IS NOT NULL)
		GROUP BY run_id
	) ec ON ec.run_id = tw.last_run_id`

const workflowScheduleSQL = `
	SELECT w.id, w.name, w.project_kind, w.repo_path, w.server_id, w.container_name,
	       w.definition_json, w.created_at, w.updated_at,
	       COALESCE(lr.status, ''), COALESCE(lr.started_at, ''), 0, 0, 0
	FROM workflows w
	LEFT JOIN workflow_runs lr ON lr.rowid = (
		SELECT r.rowid FROM workflow_runs r WHERE r.workflow_id = w.id ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1
	)
	ORDER BY w.updated_at DESC, w.rowid DESC`

const listRunsSQL = `
	WITH recent_runs AS (
		SELECT r.rowid AS r_rowid, r.id, r.workflow_id, r.trigger, r.status, r.params_json,
		       COALESCE(r.snapshot_id, '') AS snapshot_id, r.error, r.started_at, COALESCE(r.finished_at, '') AS finished_at
		FROM workflow_runs r
		WHERE r.workflow_id = ?
		ORDER BY r.started_at DESC, r.rowid DESC
		LIMIT ?
	)
	SELECT rr.id, rr.workflow_id, rr.trigger, rr.status, rr.params_json, rr.snapshot_id, rr.error, rr.started_at, rr.finished_at,
	       COALESCE(ec.cluster_cnt, 0), COALESCE(ec.err_cnt, 0), COALESCE(ec.warn_cnt, 0), COALESCE(ec.info_cnt, 0)
	FROM recent_runs rr
	LEFT JOIN (
		SELECT run_id,
		       COUNT(*) AS cluster_cnt,
		       SUM(CASE WHEN severity = 'ERR' THEN 1 ELSE 0 END) AS err_cnt,
		       SUM(CASE WHEN severity = 'WARN' THEN 1 ELSE 0 END) AS warn_cnt,
		       SUM(CASE WHEN severity = 'INFO' THEN 1 ELSE 0 END) AS info_cnt
		FROM error_clusters
		WHERE run_id IN (SELECT id FROM recent_runs)
		GROUP BY run_id
	) ec ON ec.run_id = rr.id
	ORDER BY rr.started_at DESC, rr.r_rowid DESC`

func scanWorkflow(sc rowScanner) (Workflow, error) {
	var wf Workflow
	var defRaw string
	if err := sc.Scan(
		&wf.ID, &wf.Name, &wf.ProjectKind, &wf.RepoPath, &wf.ServerID, &wf.ContainerName,
		&defRaw, &wf.CreatedAt, &wf.UpdatedAt, &wf.LastRunStatus, &wf.LastRunAt,
		&wf.LastRunClusterCount, &wf.LastRunErrCount, &wf.LastRunWarnCount,
	); err != nil {
		return Workflow{}, err
	}
	if err := json.Unmarshal([]byte(defRaw), &wf.Definition); err != nil {
		return Workflow{}, err
	}
	if wf.Definition.Steps == nil {
		wf.Definition.Steps = []StepDef{}
	}
	if wf.Definition.Edges == nil {
		wf.Definition.Edges = []EdgeDef{}
	}
	wf.TargetRef = strings.TrimSpace(wf.Definition.TargetRef)
	wf.HasWriteSteps = hasWriteSteps(wf.Definition)
	if !wf.HasWriteSteps && wf.Definition.AutoIntervalMin > 0 {
		wf.AutoIntervalMin = wf.Definition.AutoIntervalMin
	}
	return wf, nil
}

// GetWorkflow 按 ID 加载单个工作流模板。
func (s *Service) GetWorkflow(ctx context.Context, id string) (Workflow, error) {
	wf, err := scanWorkflow(s.db.ReadDB().QueryRowContext(ctx, workflowSelectByIDSQL, id))
	if errors.Is(err, sql.ErrNoRows) {
		return Workflow{}, ErrNotFound
	}
	if err != nil {
		return Workflow{}, err
	}
	return wf, nil
}

// ListWorkflows 返回所有主机下的全部工作流。
func (s *Service) ListWorkflows(ctx context.Context) ([]Workflow, error) {
	return s.queryWorkflows(ctx, workflowListSQL)
}

// listScheduleWorkflows 仅供后台定时调度使用，跳过 error_clusters 聚合统计以降低周期性查询开销。
func (s *Service) listScheduleWorkflows(ctx context.Context) ([]Workflow, error) {
	return s.queryWorkflows(ctx, workflowScheduleSQL)
}

func (s *Service) queryWorkflows(ctx context.Context, querySQL string) ([]Workflow, error) {
	rows, err := s.db.ReadDB().QueryContext(ctx, querySQL)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]Workflow, 0)
	for rows.Next() {
		wf, err := scanWorkflow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, wf)
	}
	return out, rows.Err()
}

// ListRuns 返回指定工作流的最近执行记录。
func (s *Service) ListRuns(ctx context.Context, workflowID string, limit int) ([]WorkflowRun, error) {
	if limit <= 0 || limit > 100 {
		limit = 30
	}
	rows, err := s.db.ReadDB().QueryContext(ctx, listRunsSQL, workflowID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]WorkflowRun, 0)
	for rows.Next() {
		var r WorkflowRun
		if err := rows.Scan(
			&r.ID, &r.WorkflowID, &r.Trigger, &r.Status, &r.ParamsJSON, &r.SnapshotID, &r.Error, &r.StartedAt, &r.FinishedAt,
			&r.ClusterCount, &r.ErrCount, &r.WarnCount, &r.InfoCount,
		); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// ListSnapshots 返回指定工作流的最近 Git 快照（workflowID 为空时返回全局快照）。
func (s *Service) ListSnapshots(ctx context.Context, workflowID string, limit int) ([]SnapshotRecord, error) {
	if limit <= 0 || limit > 100 {
		limit = 30
	}
	var rows *sql.Rows
	var err error
	if wfID := strings.TrimSpace(workflowID); wfID != "" {
		rows, err = s.db.ReadDB().QueryContext(ctx, `
			SELECT id, workflow_id, run_id, repo_path, branch, head_sha, prev_sha, dirty_count, diff_stat, commits_json, meta_json, created_at
			FROM release_snapshots WHERE workflow_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
		`, wfID, limit)
	} else {
		rows, err = s.db.ReadDB().QueryContext(ctx, `
			SELECT id, workflow_id, run_id, repo_path, branch, head_sha, prev_sha, dirty_count, diff_stat, commits_json, meta_json, created_at
			FROM release_snapshots ORDER BY created_at DESC, rowid DESC LIMIT ?
		`, limit)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]SnapshotRecord, 0)
	for rows.Next() {
		rec, err := scanSnapshot(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanSnapshot(sc rowScanner) (SnapshotRecord, error) {
	var rec SnapshotRecord
	var commitsRaw string
	var metaRaw string
	if err := sc.Scan(&rec.ID, &rec.WorkflowID, &rec.RunID, &rec.RepoPath, &rec.Branch, &rec.HeadSHA, &rec.PrevSHA, &rec.DirtyCount, &rec.DiffStat, &commitsRaw, &metaRaw, &rec.CreatedAt); err != nil {
		return SnapshotRecord{}, err
	}
	_ = json.Unmarshal([]byte(commitsRaw), &rec.Commits)
	if rec.Commits == nil {
		rec.Commits = []gitops.CommitInfo{}
	}
	if metaRaw != "" {
		_ = json.Unmarshal([]byte(metaRaw), &rec.Meta)
	}
	return rec, nil
}

const severityRankSQL = `CASE %s WHEN 'ERR' THEN 3 WHEN 'WARN' THEN 2 WHEN 'INFO' THEN 1 ELSE 0 END`

// GetRunDetail 在单一只读事务内返回执行时间线、关联 Git 快照及带对比标记的报错聚类。
func (s *Service) GetRunDetail(ctx context.Context, runID string) (RunDetail, error) {
	tx, err := s.db.ReadDB().BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return RunDetail{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var r WorkflowRun
	var curRowID int64
	err = tx.QueryRowContext(ctx, `
		SELECT r.rowid, r.id, r.workflow_id, r.trigger, r.status, r.params_json, COALESCE(r.snapshot_id, ''), r.error, r.started_at, COALESCE(r.finished_at, '')
		FROM workflow_runs r
		WHERE r.id = ?
	`, runID).Scan(
		&curRowID, &r.ID, &r.WorkflowID, &r.Trigger, &r.Status, &r.ParamsJSON, &r.SnapshotID, &r.Error, &r.StartedAt, &r.FinishedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return RunDetail{}, ErrNotFound
	}
	if err != nil {
		return RunDetail{}, err
	}

	stepNames := make(map[string]string)
	var defRaw string
	if wErr := tx.QueryRowContext(ctx, `SELECT definition_json FROM workflows WHERE id = ?`, r.WorkflowID).Scan(&defRaw); wErr == nil {
		var def Definition
		if json.Unmarshal([]byte(defRaw), &def) == nil {
			for _, sd := range def.Steps {
				stepNames[sd.ID] = sd.Name
			}
		}
	}

	stepRows, err := tx.QueryContext(ctx, `
		SELECT id, run_id, step_id, step_type, attempt, status, output_redacted, error, started_at, COALESCE(finished_at, '')
		FROM step_runs WHERE run_id = ? ORDER BY started_at ASC, rowid ASC
	`, runID)
	if err != nil {
		return RunDetail{}, err
	}
	defer stepRows.Close()

	steps := make([]StepRun, 0)
	for stepRows.Next() {
		var st StepRun
		if err := stepRows.Scan(&st.ID, &st.RunID, &st.StepID, &st.StepType, &st.Attempt, &st.Status, &st.OutputRedacted, &st.Error, &st.StartedAt, &st.FinishedAt); err != nil {
			return RunDetail{}, err
		}
		if nm, ok := stepNames[st.StepID]; ok {
			st.StepName = nm
		}
		steps = append(steps, st)
	}
	if err := stepRows.Err(); err != nil {
		return RunDetail{}, err
	}

	var snap *SnapshotRecord
	if r.SnapshotID != "" {
		rec, sErr := scanSnapshot(tx.QueryRowContext(ctx, `
			SELECT id, workflow_id, run_id, repo_path, branch, head_sha, prev_sha, dirty_count, diff_stat, commits_json, meta_json, created_at
			FROM release_snapshots WHERE id = ?
		`, r.SnapshotID))
		if sErr == nil {
			snap = &rec
		} else if !errors.Is(sErr, sql.ErrNoRows) {
			return RunDetail{}, sErr
		}
	}

	clusters, hasBaseline, err := getRunClustersWithDiffTx(ctx, tx, r.WorkflowID, r.ID, r.StartedAt, curRowID)
	if err != nil {
		return RunDetail{}, err
	}
	for _, c := range clusters {
		if c.DiffStatus == "resolved" {
			continue
		}
		r.ClusterCount++
		switch c.Severity {
		case "ERR":
			r.ErrCount++
		case "WARN":
			r.WarnCount++
		case "INFO":
			r.InfoCount++
		}
	}

	return RunDetail{Run: r, Steps: steps, Snapshot: snap, Clusters: clusters, HasBaseline: hasBaseline}, nil
}

func getRunClustersWithDiffTx(ctx context.Context, tx *sql.Tx, workflowID, runID, curStarted string, curRowID int64) ([]ClusterRecord, bool, error) {
	cur, err := queryClustersByRunTx(ctx, tx, runID)
	if err != nil {
		return nil, false, err
	}

	var prevRunID string
	if curRowID > 0 {
		// 对比基准取最近一次成功完成日志采集/清洗的运行（不跳过 0 报错的健康静默窗口，防止历史已恢复告警在后续运行中反复回显）。
		err = tx.QueryRowContext(ctx, `
			SELECT r.id FROM workflow_runs r
			WHERE r.workflow_id = ? AND r.status = 'succeeded' AND (r.started_at, r.rowid) < (?, ?)
			  AND (
				EXISTS (SELECT 1 FROM step_runs sr WHERE sr.run_id = r.id AND sr.step_type = 'log_clean_cluster' AND sr.status = 'succeeded')
				OR (
				  EXISTS (SELECT 1 FROM step_runs sr WHERE sr.run_id = r.id AND sr.step_type = 'docker_log_collect' AND sr.status = 'succeeded')
				  AND NOT EXISTS (SELECT 1 FROM step_runs sr WHERE sr.run_id = r.id AND sr.step_type = 'log_clean_cluster' AND sr.status != 'succeeded')
				)
				OR (
				  NOT EXISTS (SELECT 1 FROM step_runs sr WHERE sr.run_id = r.id)
				  AND EXISTS (SELECT 1 FROM error_clusters ec WHERE ec.run_id = r.id)
				)
			  )
			ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1
		`, workflowID, curStarted, curRowID).Scan(&prevRunID)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return nil, false, err
		}
	}
	if prevRunID == "" {
		for i := range cur {
			cur[i].DiffStatus = "new"
		}
		return cur, false, nil
	}

	prev, err := queryClustersByRunTx(ctx, tx, prevRunID)
	if err != nil {
		return nil, false, err
	}
	prevMap := make(map[string]int, len(prev))
	curSet := make(map[string]struct{}, len(cur))
	for _, p := range prev {
		prevMap[p.Fingerprint] = p.Count
	}

	baselineMap, err := queryClusterBaselinesTx(ctx, tx, workflowID, curStarted, curRowID, 5)
	if err != nil {
		return nil, false, err
	}

	for i := range cur {
		fp := cur[i].Fingerprint
		curSet[fp] = struct{}{}
		if prevCount, ok := prevMap[fp]; ok {
			cur[i].DiffStatus = "continuing"
			cur[i].PrevCount = prevCount
			if base, ok := baselineMap[fp]; ok && base > 0 {
				cur[i].BaselineCount = math.Round(base*10) / 10
				ratio := float64(cur[i].Count) / base
				cur[i].SpikeRatio = math.Round(ratio*10) / 10
				if (cur[i].Severity == "ERR" || cur[i].Severity == "WARN") &&
					cur[i].Count >= 4 && cur[i].Count-prevCount >= 3 && float64(cur[i].Count) >= base*2.0 {
					cur[i].IsSpike = true
				}
			}
		} else {
			cur[i].DiffStatus = "new"
		}
	}
	for _, p := range prev {
		if p.Severity != "ERR" && p.Severity != "WARN" {
			continue
		}
		if _, still := curSet[p.Fingerprint]; !still {
			p.DiffStatus = "resolved"
			p.PrevCount = p.Count
			cur = append(cur, p)
		}
	}
	return cur, true, nil
}

// queryClusterBaselinesTx 对最多 maxRuns 次更早且至少包含一条聚类的工作流运行
// 计算各指纹出现次数的平均值（忽略空运行或失败运行）。
func queryClusterBaselinesTx(ctx context.Context, tx *sql.Tx, workflowID, curStarted string, curRowID int64, maxRuns int) (map[string]float64, error) {
	rows, err := tx.QueryContext(ctx, `
		WITH prior_runs AS (
			SELECT r.id
			FROM workflow_runs r
			WHERE r.workflow_id = ?
			  AND r.status != 'failed'
			  AND (r.started_at, r.rowid) < (?, ?)
			  AND EXISTS (SELECT 1 FROM error_clusters ec WHERE ec.run_id = r.id)
			ORDER BY r.started_at DESC, r.rowid DESC
			LIMIT ?
		)
		SELECT ec.fingerprint, AVG(ec.count)
		FROM error_clusters ec
		JOIN prior_runs pr ON pr.id = ec.run_id
		GROUP BY ec.fingerprint
	`, workflowID, curStarted, curRowID, maxRuns)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make(map[string]float64)
	for rows.Next() {
		var fp string
		var avg float64
		if err := rows.Scan(&fp, &avg); err != nil {
			return nil, err
		}
		out[fp] = avg
	}
	return out, rows.Err()
}

func scanClusterRows(rows *sql.Rows) ([]ClusterRecord, error) {
	out := make([]ClusterRecord, 0)
	for rows.Next() {
		var c ClusterRecord
		if err := rows.Scan(&c.ID, &c.WorkflowID, &c.RunID, &c.SnapshotID, &c.ServerID, &c.ContainerName, &c.Fingerprint, &c.Template, &c.Severity, &c.Count, &c.SampleRedacted, &c.TraceID, &c.Logger, &c.FirstSeen, &c.LastSeen); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func queryClustersByRunTx(ctx context.Context, tx *sql.Tx, runID string) ([]ClusterRecord, error) {
	q := fmt.Sprintf(`
		SELECT id, workflow_id, run_id, snapshot_id, server_id, container_name, fingerprint, template, severity, count, sample_redacted, trace_id, logger, first_seen, last_seen
		FROM error_clusters WHERE run_id = ?
		ORDER BY %s DESC, count DESC, fingerprint ASC
	`, fmt.Sprintf(severityRankSQL, "severity"))
	rows, err := tx.QueryContext(ctx, q, runID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanClusterRows(rows)
}

func hasNonASCII(s string) bool {
	for _, r := range s {
		if r > unicode.MaxASCII {
			return true
		}
	}
	return false
}

var likeEscaper = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)

func stripControlChars(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if r == 0 || (r < 0x20 && r != ' ' && r != '\t') || r == 0x7f {
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

func hasLetterOrDigit(s string) bool {
	for _, r := range s {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			return true
		}
	}
	return false
}

const maxSearchTerms = 16

func buildFTSQuery(raw string) string {
	fields := strings.Fields(stripControlChars(raw))
	if len(fields) == 0 {
		return ""
	}
	if len(fields) > maxSearchTerms {
		fields = fields[:maxSearchTerms]
	}
	parts := make([]string, 0, len(fields))
	for _, f := range fields {
		if !hasLetterOrDigit(f) {
			continue
		}
		parts = append(parts, `"`+strings.ReplaceAll(f, `"`, `""`)+`"*`)
	}
	return strings.Join(parts, " ")
}

// SearchErrorClusters 通过外部内容 FTS5 检索聚类（中文及混合关键词使用转义 LIKE 多词 AND）。
func (s *Service) SearchErrorClusters(ctx context.Context, query, severity, workflowID, runID string, limit int) ([]ClusterRecord, error) {
	if limit <= 0 {
		limit = 100
	} else if limit > 300 {
		limit = 300
	}
	q := strings.TrimSpace(stripControlChars(query))
	if len([]rune(q)) > 512 {
		return nil, fmt.Errorf("%w: 搜索关键词不能超过 512 个字符", ErrInvalidQuery)
	}
	args := make([]any, 0, 12)
	var where []string
	join := ""

	if q != "" {
		if hasNonASCII(q) {
			terms := strings.Fields(q)
			if len(terms) > maxSearchTerms {
				terms = terms[:maxSearchTerms]
			}
			for _, term := range terms {
				like := "%" + likeEscaper.Replace(term) + "%"
				where = append(where, `(c.container_name LIKE ? ESCAPE '\' OR c.logger LIKE ? ESCAPE '\' OR c.trace_id LIKE ? ESCAPE '\' OR c.template LIKE ? ESCAPE '\' OR c.sample_redacted LIKE ? ESCAPE '\')`)
				args = append(args, like, like, like, like, like)
			}
		} else if ftsQ := buildFTSQuery(q); ftsQ != "" {
			join = " JOIN error_clusters_fts f ON f.rowid = c.rowid "
			where = append(where, "error_clusters_fts MATCH ?")
			args = append(args, ftsQ)
		} else {
			return []ClusterRecord{}, nil
		}
	}
	if sev := strings.ToUpper(strings.TrimSpace(severity)); sev != "" && sev != "ALL" {
		where = append(where, "c.severity = ?")
		args = append(args, sev)
	}
	if wf := strings.TrimSpace(workflowID); wf != "" {
		where = append(where, "c.workflow_id = ?")
		args = append(args, wf)
	}
	if rid := strings.TrimSpace(runID); rid != "" {
		where = append(where, "c.run_id = ?")
		args = append(args, rid)
	}

	sqlStr := `SELECT c.id, c.workflow_id, c.run_id, c.snapshot_id, c.server_id, c.container_name, c.fingerprint, c.template, c.severity, c.count, c.sample_redacted, c.trace_id, c.logger, c.first_seen, c.last_seen FROM error_clusters c` + join
	if len(where) > 0 {
		sqlStr += " WHERE " + strings.Join(where, " AND ")
	}
	sqlStr += fmt.Sprintf(` ORDER BY %s DESC, c.count DESC, c.fingerprint ASC LIMIT ?`, fmt.Sprintf(severityRankSQL, "c.severity"))
	args = append(args, limit)

	rows, err := s.db.ReadDB().QueryContext(ctx, sqlStr, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanClusterRows(rows)
}

// DeleteRun 安全删除单条历史运行记录（级联清理步骤、聚类与 AI 对话，同时迁移仍被其他运行共享引用的 Git 快照）。
func (s *Service) DeleteRun(ctx context.Context, runID string) error {
	runID = strings.TrimSpace(runID)
	if runID == "" {
		return ErrNotFound
	}
	s.mu.Lock()
	if _, busy := s.byRunID[runID]; busy {
		s.mu.Unlock()
		return ErrAlreadyRunning
	}
	s.mu.Unlock()

	tx, err := s.db.WriteDB().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	var status string
	if err := tx.QueryRowContext(ctx, `SELECT status FROM workflow_runs WHERE id = ?`, runID).Scan(&status); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		return err
	}
	if status == "running" {
		return ErrAlreadyRunning
	}

	if _, err := tx.ExecContext(ctx, `
		UPDATE release_snapshots
		SET run_id = (
			SELECT r.id FROM workflow_runs r
			WHERE r.workflow_id = release_snapshots.workflow_id AND r.snapshot_id = release_snapshots.id AND r.id != ?
			ORDER BY r.started_at DESC, r.rowid DESC
			LIMIT 1
		)
		WHERE run_id = ?
		  AND EXISTS (
			SELECT 1 FROM workflow_runs r
			WHERE r.workflow_id = release_snapshots.workflow_id AND r.snapshot_id = release_snapshots.id AND r.id != ?
		  )
	`, runID, runID, runID); err != nil {
		return err
	}

	res, err := tx.ExecContext(ctx, `DELETE FROM workflow_runs WHERE id = ?`, runID)
	if err != nil {
		return err
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if affected == 0 {
		return ErrNotFound
	}
	return tx.Commit()
}

// PruneOldRuns 仅为 workflowID 保留最新的 keepRunsPerWF 次非运行中记录（迁移被保留运行复用的快照，FTS5 由触发器同步清理）。
func (s *Service) PruneOldRuns(ctx context.Context, workflowID string) error {
	tx, err := s.db.WriteDB().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `
		WITH doomed AS (
			SELECT id FROM workflow_runs
			WHERE workflow_id = ? AND status != 'running'
			ORDER BY started_at DESC, rowid DESC
			LIMIT -1 OFFSET ?
		)
		UPDATE release_snapshots
		SET run_id = (
			SELECT r.id FROM workflow_runs r
			WHERE r.workflow_id = release_snapshots.workflow_id AND r.snapshot_id = release_snapshots.id AND r.id NOT IN (SELECT id FROM doomed)
			ORDER BY r.started_at DESC, r.rowid DESC
			LIMIT 1
		)
		WHERE workflow_id = ?
		  AND run_id IN (SELECT id FROM doomed)
		  AND EXISTS (
			SELECT 1 FROM workflow_runs r
			WHERE r.workflow_id = release_snapshots.workflow_id AND r.snapshot_id = release_snapshots.id AND r.id NOT IN (SELECT id FROM doomed)
		  )
	`, workflowID, keepRunsPerWF, workflowID); err != nil {
		return err
	}

	if _, err := tx.ExecContext(ctx, `
		DELETE FROM workflow_runs
		WHERE id IN (
			SELECT id FROM workflow_runs
			WHERE workflow_id = ? AND status != 'running'
			ORDER BY started_at DESC, rowid DESC
			LIMIT -1 OFFSET ?
		)
	`, workflowID, keepRunsPerWF); err != nil {
		return err
	}
	return tx.Commit()
}

// persistClusters 在单个事务中原子地写入或更新聚类（FTS5 由数据库触发器自动同步）。
func (s *Service) persistClusters(ctx context.Context, wf Workflow, runID, snapshotID string, clusters []logclean.Cluster) error {
	if len(clusters) == 0 {
		return nil
	}
	tx, err := s.db.WriteDB().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	upsertSQL := fmt.Sprintf(`
		INSERT INTO error_clusters(id, workflow_id, run_id, snapshot_id, server_id, container_name, fingerprint, template, severity, count, sample_redacted, trace_id, logger, first_seen, last_seen)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(run_id, fingerprint) DO UPDATE SET
			snapshot_id = excluded.snapshot_id,
			template = excluded.template,
			severity = CASE WHEN %s > %s THEN excluded.severity ELSE error_clusters.severity END,
			count = excluded.count,
			sample_redacted = excluded.sample_redacted,
			trace_id = CASE WHEN excluded.trace_id != '' THEN excluded.trace_id ELSE error_clusters.trace_id END,
			logger = CASE WHEN excluded.logger != '' THEN excluded.logger ELSE error_clusters.logger END,
			first_seen = CASE WHEN error_clusters.first_seen = '' OR (excluded.first_seen != '' AND excluded.first_seen < error_clusters.first_seen) THEN excluded.first_seen ELSE error_clusters.first_seen END,
			last_seen = CASE WHEN excluded.last_seen != '' AND excluded.last_seen > error_clusters.last_seen THEN excluded.last_seen ELSE error_clusters.last_seen END
	`, fmt.Sprintf(severityRankSQL, "excluded.severity"), fmt.Sprintf(severityRankSQL, "error_clusters.severity"))

	upsertCluster, err := tx.PrepareContext(ctx, upsertSQL)
	if err != nil {
		return err
	}
	defer upsertCluster.Close()

	for _, c := range clusters {
		firstSeen := logclean.NormalizeTimestamp(c.FirstSeen)
		lastSeen := logclean.NormalizeTimestamp(c.LastSeen)
		if _, err := upsertCluster.ExecContext(ctx, newID("cl"), wf.ID, runID, snapshotID, wf.ServerID, wf.ContainerName, c.Fingerprint, c.Template, c.Severity, c.Count, c.SampleRedacted, c.TraceID, c.Logger, firstSeen, lastSeen); err != nil {
			return err
		}
	}
	return tx.Commit()
}
