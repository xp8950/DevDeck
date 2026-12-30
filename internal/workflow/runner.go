package workflow

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os/exec"
	"strings"
	"time"
	"unicode/utf8"

	"devdeck/internal/capped"
	"devdeck/internal/docker"
	"devdeck/internal/gitops"
	"devdeck/internal/logclean"
	"devdeck/internal/procutil"
)

const (
	defaultTailLines        = 10000
	maxTailLines            = 50000
	maxRawStreamLines       = 100000
	maxRetainedRawLines     = 30000
	maxRetainedRawLineBytes = 16 << 10
	maxLastRunLookback      = 7 * 24 * time.Hour
	maxCmdOutputBytes       = 128 << 10
	maxStepOutputBytes      = 64 << 10
)

var errStopStream = errors.New("stop stream limit reached")

type runState struct {
	wf              Workflow
	runID           string
	params          RunParams
	snapshotID      string
	rawLogs         []logclean.RawLine
	rawScanned      int
	preSkippedDebug int
	preSkippedBlank int

	containerProbed bool
	containerErr    error
	containerDetail *docker.ContainerDetail
	imageMeta       *docker.ImageInspectMeta
}

type resolvedLogWindow struct {
	dockerTail  int
	dockerSince string
	label       string
}

// StartRun 校验写操作确认、保证同一工作流单实例运行，并启动异步执行。
func (s *Service) StartRun(ctx context.Context, workflowID string, params RunParams) (WorkflowRun, error) {
	wf, err := s.GetWorkflow(ctx, workflowID)
	if err != nil {
		return WorkflowRun{}, err
	}
	orderedSteps, err := ValidateDefinition(wf.Definition)
	if err != nil {
		return WorkflowRun{}, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	if hasWriteSteps(wf.Definition) {
		for _, st := range orderedSteps {
			if (st.Type == StepLocalCmd || st.Type == StepSSHCmd) && !st.AllowWrite {
				return WorkflowRun{}, fmt.Errorf("%w: 步骤「%s」包含写操作，需先在步骤配置中启用 allowWrite", ErrInvalidInput, st.Name)
			}
		}
		if !params.ConfirmWrite {
			return WorkflowRun{}, ErrWriteNotConfirmed
		}
	}

	if params.Trigger == "" {
		params.Trigger = "manual"
	}
	paramsBytes, _ := json.Marshal(params)
	runID := newID("run")
	now := nowUTC()

	runCtx, cancel := context.WithCancel(context.Background())

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		cancel()
		return WorkflowRun{}, errors.New("服务正在关闭")
	}
	if _, del := s.deleting[workflowID]; del {
		s.mu.Unlock()
		cancel()
		return WorkflowRun{}, ErrNotFound
	}
	if _, busy := s.running[workflowID]; busy {
		s.mu.Unlock()
		cancel()
		return WorkflowRun{}, ErrAlreadyRunning
	}
	s.running[workflowID] = activeRun{runID: runID, cancel: cancel}
	s.byRunID[runID] = workflowID
	s.wg.Add(1)
	s.mu.Unlock()

	insCtx, insCancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	_, err = s.db.WriteDB().ExecContext(insCtx, `
		INSERT INTO workflow_runs(id, workflow_id, trigger, status, params_json, started_at)
		VALUES (?, ?, ?, 'running', ?, ?)
	`, runID, workflowID, params.Trigger, string(paramsBytes), now)
	insCancel()
	if err != nil {
		s.releaseRun(workflowID, runID, cancel)
		s.wg.Done()
		return WorkflowRun{}, err
	}

	go func() {
		defer s.wg.Done()
		s.execute(runCtx, cancel, wf, orderedSteps, runID, params)
	}()

	return WorkflowRun{
		ID:         runID,
		WorkflowID: workflowID,
		Trigger:    params.Trigger,
		Status:     "running",
		ParamsJSON: string(paramsBytes),
		StartedAt:  now,
	}, nil
}

// CancelRun 取消仍在执行中的工作流运行。
func (s *Service) CancelRun(runID string) bool {
	s.mu.Lock()
	wfID, ok := s.byRunID[runID]
	if !ok {
		s.mu.Unlock()
		return false
	}
	ar := s.running[wfID]
	s.mu.Unlock()
	if ar.runID != runID {
		return false
	}
	ar.cancel()
	return true
}

// CancelAll 取消所有正在执行的工作流。
func (s *Service) CancelAll() {
	s.mu.Lock()
	cancels := make([]context.CancelFunc, 0, len(s.running))
	for _, ar := range s.running {
		cancels = append(cancels, ar.cancel)
	}
	s.mu.Unlock()
	for _, c := range cancels {
		c()
	}
}

// Shutdown 停止自动巡检调度器、取消所有活跃的工作流运行，并最多等待 timeout 让其完成持久化。
func (s *Service) Shutdown(timeout time.Duration) {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	s.stopScheduler()
	s.CancelAll()
	done := make(chan struct{})
	go func() {
		s.wg.Wait()
		close(done)
	}()
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	select {
	case <-done:
	case <-time.After(timeout):
	}
}

func (s *Service) releaseRun(workflowID, runID string, cancel context.CancelFunc) {
	cancel()
	s.mu.Lock()
	if cur, ok := s.running[workflowID]; ok && cur.runID == runID {
		delete(s.running, workflowID)
	}
	delete(s.byRunID, runID)
	s.mu.Unlock()
}

func (s *Service) execute(ctx context.Context, cancel context.CancelFunc, wf Workflow, steps []StepDef, runID string, params RunParams) {
	defer s.releaseRun(wf.ID, runID, cancel)

	state := &runState{wf: wf, runID: runID, params: params}
	finalStatus := "succeeded"
	finalErr := ""
	var ignoredErrs []string
	logUnavailable := make(map[string]bool)
	deps := make(map[string][]string, len(steps))
	for _, ed := range wf.Definition.Edges {
		from := strings.TrimSpace(ed.From)
		to := strings.TrimSpace(ed.To)
		deps[to] = append(deps[to], from)
	}

	for _, step := range steps {
		if ctx.Err() != nil {
			finalStatus = "canceled"
			finalErr = "执行已取消"
			break
		}
		parentLogFailed := false
		for _, parentID := range deps[step.ID] {
			if logUnavailable[parentID] {
				parentLogFailed = true
				break
			}
		}
		if parentLogFailed {
			logUnavailable[step.ID] = true
			if step.Type == StepLogCleanCluster {
				srID := newID("sr")
				now := nowUTC()
				if _, insErr := s.db.WriteDB().ExecContext(context.Background(), `
					INSERT INTO step_runs(id, run_id, step_id, step_type, attempt, status, output_redacted, error, started_at, finished_at)
					VALUES (?, ?, ?, ?, 1, 'skipped', '', '前置日志采集步骤失败，已跳过', ?, ?)
				`, srID, state.runID, step.ID, string(step.Type), now, now); insErr != nil {
					log.Printf("写入跳过步骤记录失败 (run=%s, step=%s): %v", state.runID, step.ID, insErr)
				}
				ignoredErrs = append(ignoredErrs, fmt.Sprintf("%s: 前置日志采集失败已跳过", step.Name))
				continue
			}
		}
		err := s.executeStepWithRetry(ctx, state, step)
		if err != nil {
			if ctx.Err() != nil {
				finalStatus = "canceled"
				finalErr = "执行已取消"
				break
			}
			if step.Type == StepDockerLogCollect {
				logUnavailable[step.ID] = true
			}
			if !step.ContinueOnError {
				finalStatus = "failed"
				finalErr = logclean.Redact(err.Error())
				break
			}
			ignoredErrs = append(ignoredErrs, fmt.Sprintf("%s: %s", step.Name, logclean.Redact(err.Error())))
		}
	}
	if finalStatus == "succeeded" && ctx.Err() != nil {
		finalStatus = "canceled"
		finalErr = "执行已取消"
	} else if finalStatus == "succeeded" && len(ignoredErrs) > 0 {
		finalErr = "部分可忽略步骤失败：" + strings.Join(ignoredErrs, "；")
	}

	finished := nowUTC()
	snapRef := sql.NullString{String: state.snapshotID, Valid: state.snapshotID != ""}
	for attempt := 0; attempt < 3; attempt++ {
		if _, err := s.db.WriteDB().ExecContext(context.Background(), `
			UPDATE workflow_runs SET status = ?, snapshot_id = ?, error = ?, finished_at = ? WHERE id = ?
		`, finalStatus, snapRef, finalErr, finished, runID); err == nil {
			break
		} else {
			log.Printf("更新工作流最终状态失败 (run=%s, attempt=%d): %v", runID, attempt+1, err)
			time.Sleep(100 * time.Millisecond)
		}
	}
	if err := s.PruneOldRuns(context.Background(), wf.ID); err != nil {
		log.Printf("清理历史工作流运行记录失败 (wf=%s): %v", wf.ID, err)
	}
	if s.db != nil {
		s.db.TrimMemory(context.Background())
	}
	s.maybeNotifyScheduleAlert(ctx, wf, runID, params.Trigger, finalStatus, finalErr)
}

func (s *Service) maybeNotifyScheduleAlert(ctx context.Context, wf Workflow, runID, trigger, finalStatus, finalErr string) {
	if trigger != "schedule" || finalStatus == "canceled" || ctx.Err() != nil {
		return
	}
	s.mu.Lock()
	closed := s.closed
	handler := s.onScheduleAlert
	s.mu.Unlock()
	if closed || handler == nil {
		return
	}

	if finalStatus == "failed" {
		handler(ScheduleAlert{
			WorkflowID:   wf.ID,
			WorkflowName: wf.Name,
			Container:    wf.ContainerName,
			RunID:        runID,
			Failed:       true,
			ErrorText:    logclean.TruncateRunes(singleLineSummary(finalErr), 96),
		})
		return
	}
	if finalStatus != "succeeded" {
		return
	}

	detail, err := s.GetRunDetail(ctx, runID)
	if err != nil || !detail.HasBaseline {
		return
	}

	var (
		newErrCount int
		spikeCount  int
		topTemplate string
		topPriority int
		topCount    int
	)
	for _, c := range detail.Clusters {
		if c.DiffStatus == "resolved" {
			continue
		}
		isNewErr := c.DiffStatus == "new" && c.Severity == "ERR"
		isSpike := c.IsSpike && (c.Severity == "ERR" || c.Severity == "WARN")
		if isNewErr {
			newErrCount++
		}
		if isSpike {
			spikeCount++
		}
		prio := 0
		if isNewErr {
			prio = 2
		} else if isSpike {
			prio = 1
		}
		if prio > 0 && (prio > topPriority || (prio == topPriority && c.Count > topCount)) {
			topPriority = prio
			topCount = c.Count
			topTemplate = logclean.TruncateRunes(singleLineSummary(c.Template), 88)
		}
	}
	if newErrCount == 0 && spikeCount == 0 {
		return
	}
	s.mu.Lock()
	closed = s.closed
	s.mu.Unlock()
	if closed || ctx.Err() != nil {
		return
	}

	handler(ScheduleAlert{
		WorkflowID:   wf.ID,
		WorkflowName: wf.Name,
		Container:    wf.ContainerName,
		RunID:        runID,
		NewErrCount:  newErrCount,
		SpikeCount:   spikeCount,
		TopTemplate:  topTemplate,
	})
}

func singleLineSummary(s string) string {
	s = strings.TrimSpace(s)
	if idx := strings.IndexAny(s, "\r\n"); idx >= 0 {
		s = strings.TrimSpace(s[:idx])
	}
	return s
}

func (s *Service) executeStepWithRetry(ctx context.Context, state *runState, step StepDef) error {
	maxAttempts := 1 + step.MaxRetries
	if maxAttempts < 1 {
		maxAttempts = 1
	}
	if maxAttempts > 4 {
		maxAttempts = 4
	}
	timeoutSec := step.TimeoutSec
	if timeoutSec <= 0 {
		timeoutSec = 45
	} else if timeoutSec > 3600 {
		timeoutSec = 3600
	}
	timeout := time.Duration(timeoutSec) * time.Second

	var lastErr error
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		if attempt > 1 {
			select {
			case <-time.After(time.Duration(attempt-1) * 800 * time.Millisecond):
			case <-ctx.Done():
				return ctx.Err()
			}
		}

		srID := newID("sr")
		started := nowUTC()
		if _, insErr := s.db.WriteDB().ExecContext(context.Background(), `
			INSERT INTO step_runs(id, run_id, step_id, step_type, attempt, status, started_at)
			VALUES (?, ?, ?, ?, ?, 'running', ?)
		`, srID, state.runID, step.ID, string(step.Type), attempt, started); insErr != nil {
			log.Printf("写入步骤运行记录失败 (run=%s, step=%s): %v", state.runID, step.ID, insErr)
		}

		stepCtx, stepCancel := context.WithTimeout(ctx, timeout)
		output, err := s.runStep(stepCtx, state, step)
		stepCancel()

		redactedOut := logclean.TruncateUTF8(logclean.Redact(output), maxStepOutputBytes)
		finished := nowUTC()
		if err == nil {
			if _, updErr := s.db.WriteDB().ExecContext(context.Background(), `
				UPDATE step_runs SET status = 'succeeded', output_redacted = ?, finished_at = ? WHERE id = ?
			`, redactedOut, finished, srID); updErr != nil {
				log.Printf("更新步骤成功状态失败 (sr=%s): %v", srID, updErr)
			}
			return nil
		}

		status := "failed"
		if ctx.Err() != nil {
			status = "canceled"
		}
		errMsg := logclean.TruncateUTF8(logclean.Redact(err.Error()), 4096)
		if _, updErr := s.db.WriteDB().ExecContext(context.Background(), `
			UPDATE step_runs SET status = ?, output_redacted = ?, error = ?, finished_at = ? WHERE id = ?
		`, status, redactedOut, errMsg, finished, srID); updErr != nil {
			log.Printf("更新步骤失败状态失败 (sr=%s): %v", srID, updErr)
		}
		lastErr = err
		if ctx.Err() != nil {
			return ctx.Err()
		}
	}
	return lastErr
}

func (s *Service) runStep(ctx context.Context, state *runState, step StepDef) (string, error) {
	switch step.Type {
	case StepGitSnapshot:
		return s.runGitSnapshot(ctx, state)
	case StepDockerLogCollect:
		return s.runDockerLogCollect(ctx, state, step)
	case StepLogCleanCluster:
		return s.runLogCleanCluster(ctx, state, step)
	case StepLocalCmd:
		return runLocalCmd(ctx, step)
	case StepSSHCmd:
		return s.runSSHCmd(ctx, state, step)
	default:
		return "", fmt.Errorf("未知步骤类型: %s", step.Type)
	}
}

func (s *Service) inspectTargetContainerOnce(ctx context.Context, state *runState) (*docker.ContainerDetail, *docker.ImageInspectMeta, error) {
	if state.containerProbed {
		return state.containerDetail, state.imageMeta, state.containerErr
	}
	state.containerProbed = true
	if s.mgr == nil {
		state.containerErr = errors.New("Docker 管理器未初始化")
		return nil, nil, state.containerErr
	}
	serverID := strings.TrimSpace(state.wf.ServerID)
	if serverID == "" {
		state.containerErr = errors.New("尚未绑定目标主机，请在工作流设置中选择 SSH 主机或本机 Docker")
		return nil, nil, state.containerErr
	}
	containerName := strings.TrimSpace(state.wf.ContainerName)
	if containerName == "" {
		state.containerErr = errors.New("尚未配置目标容器名称")
		return nil, nil, state.containerErr
	}

	client, err := s.mgr.GetClient(ctx, serverID)
	if err != nil {
		state.containerErr = err
		return nil, nil, err
	}
	detail, err := client.InspectContainer(ctx, containerName)
	if err != nil {
		s.mgr.InvalidateClientIfBroken(serverID, client, err)
		state.containerErr = fmt.Errorf("查询容器 %s 失败: %w", containerName, err)
		return nil, nil, state.containerErr
	}
	state.containerDetail = &detail

	imgRef := strings.TrimSpace(detail.ImageID)
	if imgRef == "" {
		imgRef = strings.TrimSpace(detail.Image)
	}
	if imgRef != "" {
		imgCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
		if meta, mErr := client.InspectImageMeta(imgCtx, imgRef); mErr == nil {
			state.imageMeta = &meta
		}
		cancel()
	}
	return state.containerDetail, state.imageMeta, nil
}

func snapshotMatchLabel(kind string) string {
	switch kind {
	case gitops.MatchExactSHA:
		return "镜像 SHA 精确对齐"
	case gitops.MatchTimeAnchored:
		return "按镜像构建时间回溯锚定"
	case gitops.MatchTargetRef:
		return "目标分支对齐"
	default:
		return "本地工作区 HEAD"
	}
}

func formatSnapshotStepOutput(snap gitops.Snapshot, diffStat string, reused bool) string {
	shortSHA := snap.HeadSHA
	if len(shortSHA) > 8 {
		shortSHA = shortSHA[:8]
	}
	parts := []string{
		fmt.Sprintf("%s @ %s", snap.Branch, shortSHA),
		snapshotMatchLabel(snap.Meta.MatchKind),
	}
	if snap.Meta.Mismatch {
		parts = append(parts, "存在环境/版本错位预警")
	}
	if snap.DirtyCount > 0 {
		parts = append(parts, fmt.Sprintf("本地未提交 %d 处", snap.DirtyCount))
	}
	if reused {
		parts = append(parts, "与上次快照一致（直接复用）")
	} else {
		parts = append(parts, fmt.Sprintf("关联提交 %d 条", len(snap.Commits)))
	}
	head := strings.Join(parts, " · ")

	var extra []string
	for _, w := range snap.Meta.Warnings {
		if strings.TrimSpace(w) != "" {
			extra = append(extra, "提示："+w)
		}
	}
	if strings.TrimSpace(diffStat) != "" {
		extra = append(extra, diffStat)
	}
	if len(extra) == 0 {
		return head
	}
	return head + "\n" + strings.Join(extra, "\n")
}

func (s *Service) runGitSnapshot(ctx context.Context, state *runState) (string, error) {
	if strings.TrimSpace(state.wf.RepoPath) == "" {
		return "未配置本地仓库路径，跳过 Git 快照", nil
	}

	var runtimeHint gitops.RuntimeHint
	if strings.TrimSpace(state.wf.ServerID) != "" && strings.TrimSpace(state.wf.ContainerName) != "" {
		probeCtx, probeCancel := context.WithTimeout(ctx, 8*time.Second)
		detail, imgMeta, probeErr := s.inspectTargetContainerOnce(probeCtx, state)
		probeCancel()
		if probeErr != nil {
			// 若探测因短超时失败，重置标记让后续日志采集步骤按自身完整超时重试并输出明确报错。
			state.containerProbed = false
			state.containerErr = nil
		} else if detail != nil {
			runtimeHint = extractRuntimeHint(*detail, imgMeta)
		}
	}

	var prevSHA string
	if err := s.db.ReadDB().QueryRowContext(ctx, `
		SELECT head_sha FROM release_snapshots
		WHERE workflow_id = ?
		ORDER BY created_at DESC, rowid DESC LIMIT 1
	`, state.wf.ID).Scan(&prevSHA); err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}

	snap, err := gitops.CaptureTargetedSnapshot(ctx, gitops.SnapshotOptions{
		RepoPath:  state.wf.RepoPath,
		PrevSHA:   prevSHA,
		TargetRef: state.wf.Definition.TargetRef,
		Runtime:   runtimeHint,
	})
	if err != nil {
		return "", err
	}

	// 在单一写事务内复查最新快照并立即将 snapshot_id 绑定到当前 workflow_runs 行，消除并发删除旧运行导致的级联误删竞态。
	tx, err := s.db.WriteDB().BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer func() { _ = tx.Rollback() }()

	var (
		lastID      string
		lastRepo    string
		lastBranch  string
		lastSHA     string
		lastDirty   int
		lastDiff    string
		lastMetaRaw string
	)
	if err := tx.QueryRowContext(ctx, `
		SELECT id, repo_path, branch, head_sha, dirty_count, diff_stat, meta_json
		FROM release_snapshots
		WHERE workflow_id = ?
		ORDER BY created_at DESC, rowid DESC LIMIT 1
	`, state.wf.ID).Scan(&lastID, &lastRepo, &lastBranch, &lastSHA, &lastDirty, &lastDiff, &lastMetaRaw); err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}

	var lastMeta gitops.SnapshotMeta
	if lastMetaRaw != "" {
		_ = json.Unmarshal([]byte(lastMetaRaw), &lastMeta)
	}

	if lastID != "" &&
		snap.RepoPath == lastRepo &&
		snap.Branch == lastBranch &&
		snap.HeadSHA == lastSHA &&
		snap.DirtyCount == lastDirty &&
		snap.Meta.MatchKind == lastMeta.MatchKind &&
		snap.Meta.TargetRef == lastMeta.TargetRef &&
		snap.Meta.Mismatch == lastMeta.Mismatch {
		if _, err := tx.ExecContext(ctx, `UPDATE workflow_runs SET snapshot_id = ? WHERE id = ?`, lastID, state.runID); err != nil {
			return "", err
		}
		if err := tx.Commit(); err != nil {
			return "", err
		}
		state.snapshotID = lastID
		return formatSnapshotStepOutput(snap, lastDiff, true), nil
	}

	snapID := newID("snap")
	commitsBytes, _ := json.Marshal(snap.Commits)
	metaBytes, _ := json.Marshal(snap.Meta)
	now := nowUTC()
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO release_snapshots(id, workflow_id, run_id, repo_path, branch, head_sha, prev_sha, dirty_count, diff_stat, commits_json, meta_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, snapID, state.wf.ID, state.runID, snap.RepoPath, snap.Branch, snap.HeadSHA, snap.PrevSHA, snap.DirtyCount, snap.DiffStat, string(commitsBytes), string(metaBytes), now); err != nil {
		return "", err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE workflow_runs SET snapshot_id = ? WHERE id = ?`, snapID, state.runID); err != nil {
		return "", err
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	state.snapshotID = snapID
	return formatSnapshotStepOutput(snap, snap.DiffStat, false), nil
}

func shouldPreDropDebug(def Definition) bool {
	hasClean := false
	for _, st := range def.Steps {
		if st.Type == StepLogCleanCluster {
			hasClean = true
			if st.DropDebug != nil && !*st.DropDebug {
				return false
			}
		}
	}
	return hasClean
}

func humanSinceLabel(since string) string {
	switch strings.ToLower(strings.TrimSpace(since)) {
	case "15m":
		return "近 15 分钟"
	case "1h":
		return "近 1 小时"
	case "6h":
		return "近 6 小时"
	case "24h":
		return "近 24 小时"
	default:
		return "近 " + since
	}
}

func (s *Service) resolveLogWindow(ctx context.Context, state *runState, step StepDef) (resolvedLogWindow, error) {
	explicitParamTail := state.params.Tail > 0
	tail := state.params.Tail
	if tail <= 0 {
		tail = step.Tail
	}
	if tail <= 0 {
		tail = defaultTailLines
	}
	if tail > maxTailLines {
		tail = maxTailLines
	}

	since := strings.TrimSpace(state.params.Since)
	if since == "" {
		since = strings.TrimSpace(step.Since)
	}

	if strings.EqualFold(since, "last_run") {
		var prevStarted string
		err := s.db.ReadDB().QueryRowContext(ctx, `
			SELECT r.started_at FROM workflow_runs r
			WHERE r.workflow_id = ? AND r.id != ? AND r.status = 'succeeded'
			  AND NOT EXISTS (
				SELECT 1 FROM step_runs sr
				WHERE sr.run_id = r.id AND sr.step_type = 'docker_log_collect' AND sr.status != 'succeeded'
			  )
			ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1
		`, state.wf.ID, state.runID).Scan(&prevStarted)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return resolvedLogWindow{}, err
		}
		if prevStarted == "" {
			return resolvedLogWindow{
				dockerTail:  tail,
				dockerSince: "",
				label:       fmt.Sprintf("首次运行，tail=%d", tail),
			}, nil
		}
		dockerSince := prevStarted
		label := "自上次运行以来"
		if t, parseErr := time.Parse(time.RFC3339Nano, prevStarted); parseErr == nil {
			earliest := time.Now().UTC().Add(-maxLastRunLookback)
			if t.Before(earliest) {
				dockerSince = earliest.Format(utcNanoLayout)
				label = "自近 7 天以来（上次运行较早）"
			} else {
				label = fmt.Sprintf("自上次运行（%s）以来", t.Local().Format("01-02 15:04"))
			}
		}
		// 传入 maxRawStreamLines 让 Docker Engine 在 [since, now] 内从最新末尾截取，避免超长窗口从最旧端提前中断丢失最新日志。
		dockerTail := maxRawStreamLines
		if explicitParamTail {
			dockerTail = tail
			label = fmt.Sprintf("%s · 限 %d 行", label, tail)
		}
		return resolvedLogWindow{
			dockerTail:  dockerTail,
			dockerSince: dockerSince,
			label:       label,
		}, nil
	}

	if since != "" {
		dockerTail := maxRawStreamLines
		label := humanSinceLabel(since)
		if explicitParamTail {
			dockerTail = tail
			label = fmt.Sprintf("%s · 限 %d 行", label, tail)
		}
		return resolvedLogWindow{
			dockerTail:  dockerTail,
			dockerSince: since,
			label:       label,
		}, nil
	}

	return resolvedLogWindow{
		dockerTail:  tail,
		dockerSince: "",
		label:       fmt.Sprintf("tail=%d", tail),
	}, nil
}

func formatCleanSummary(rawScanned, preSkippedDebug, preSkippedBlank int, stats logclean.CleanStats, clusters []logclean.Cluster) string {
	errCnt, warnCnt, infoCnt := 0, 0, 0
	for _, c := range clusters {
		switch c.Severity {
		case "ERR":
			errCnt++
		case "WARN":
			warnCnt++
		default:
			infoCnt++
		}
	}
	total := rawScanned
	if total < stats.TotalLines {
		total = stats.TotalLines
	}
	skippedDebugBlank := preSkippedDebug + preSkippedBlank + stats.DroppedDebug + stats.DroppedBlank
	skippedNoise := stats.DroppedNoise

	var filterParts []string
	if skippedDebugBlank > 0 || skippedNoise == 0 {
		filterParts = append(filterParts, fmt.Sprintf("跳过 DEBUG/空行 %d 行", skippedDebugBlank))
	}
	if skippedNoise > 0 {
		filterParts = append(filterParts, fmt.Sprintf("规则过滤 %d 行", skippedNoise))
	}
	spanPart := ""
	if span := logclean.FormatTimeSpan(stats.FirstEventTS, stats.LastEventTS); span != "" {
		spanPart = "（" + span + "）"
	}
	return fmt.Sprintf("扫描 %d 行 → %s，保留有效日志 %d 条%s → 聚出 %d 个模板簇（ERR %d / WARN %d / INFO %d）",
		total, strings.Join(filterParts, " · "), stats.KeptEvents, spanPart, len(clusters), errCnt, warnCnt, infoCnt)
}

func appendRetainedSliding(buf []logclean.RawLine, item logclean.RawLine, capLimit int) []logclean.RawLine {
	if capLimit <= 0 {
		return buf
	}
	if len(buf) < capLimit {
		return append(buf, item)
	}
	// 当保留行数达到上限时，按 1/4 窗口批量前移以均摊 O(1) 开销并始终保留最新末尾日志。
	drop := max(capLimit/4, 1)
	if drop > len(buf) {
		drop = len(buf)
	}
	copy(buf, buf[drop:])
	clear(buf[len(buf)-drop:])
	buf = buf[:len(buf)-drop]
	return append(buf, item)
}

func truncateUTF8Boundary(s string, maxBytes int) string {
	if maxBytes <= 0 || s == "" {
		return ""
	}
	if len(s) <= maxBytes {
		return s
	}
	limit := maxBytes
	for limit > 0 && !utf8.RuneStart(s[limit]) {
		limit--
	}
	return s[:limit]
}

func (s *Service) runDockerLogCollect(ctx context.Context, state *runState, step StepDef) (string, error) {
	if s.mgr == nil {
		return "", errors.New("Docker 管理器未初始化")
	}
	serverID := strings.TrimSpace(state.wf.ServerID)
	if serverID == "" {
		return "", errors.New("尚未绑定目标主机，请在工作流设置中选择 SSH 主机或本机 Docker")
	}
	containerName := strings.TrimSpace(state.wf.ContainerName)
	if containerName == "" {
		return "", errors.New("尚未配置目标容器名称")
	}

	win, err := s.resolveLogWindow(ctx, state, step)
	if err != nil {
		return "", err
	}

	detailPtr, _, err := s.inspectTargetContainerOnce(ctx, state)
	if err != nil {
		return "", err
	}
	detail := *detailPtr

	client, err := s.mgr.GetClient(ctx, serverID)
	if err != nil {
		return "", err
	}
	body, err := client.OpenLogsSince(ctx, detail.ID, false, win.dockerTail, true, win.dockerSince)
	if err != nil {
		s.mgr.InvalidateClientIfBroken(serverID, client, err)
		return "", fmt.Errorf("拉取容器日志失败: %w", err)
	}
	defer body.Close()

	sf := logclean.NewStreamFilter(shouldPreDropDebug(state.wf.Definition))
	collected := make([]logclean.RawLine, 0, 512)
	rawScanned := 0
	preDebug := 0
	preBlank := 0
	evictedOld := false
	err = docker.StreamLogs(body, detail.Tty, func(e docker.LogEntry) error {
		rawScanned++
		trimmedLine := truncateUTF8Boundary(e.Line, maxRetainedRawLineBytes)
		keep, kind := sf.Keep(trimmedLine)
		if keep {
			if len(collected) >= maxRetainedRawLines {
				evictedOld = true
			}
			collected = appendRetainedSliding(collected, logclean.RawLine{
				Stream:    strings.Clone(e.Stream),
				Timestamp: strings.Clone(e.Timestamp),
				Line:      strings.Clone(trimmedLine),
			}, maxRetainedRawLines)
		} else if kind == logclean.DropDebug {
			preDebug++
		} else {
			preBlank++
		}
		if rawScanned >= maxRawStreamLines {
			return errStopStream
		}
		return nil
	})
	if err != nil && !errors.Is(err, errStopStream) {
		s.mgr.InvalidateClientIfBroken(serverID, client, err)
		return "", err
	}
	state.rawLogs = collected
	state.rawScanned = rawScanned
	state.preSkippedDebug = preDebug
	state.preSkippedBlank = preBlank
	if evictedOld {
		return fmt.Sprintf("已从容器 %s 扫描 %d 行原始日志（%s，保留最新有效候选 %d 行）",
			containerName, rawScanned, win.label, len(collected)), nil
	}
	return fmt.Sprintf("已从容器 %s 扫描 %d 行原始日志（%s，预留有效候选 %d 行）",
		containerName, rawScanned, win.label, len(collected)), nil
}

func (s *Service) runLogCleanCluster(ctx context.Context, state *runState, step StepDef) (string, error) {
	rawLogs := state.rawLogs
	state.rawLogs = nil
	if len(rawLogs) == 0 && state.rawScanned == 0 {
		return "当前窗口内无新日志行可供清洗", nil
	}
	dropDebug := true
	if step.DropDebug != nil {
		dropDebug = *step.DropDebug
	}
	clusters, stats, err := logclean.ProcessWithStats(rawLogs, logclean.CleanOptions{
		DropDebug:     dropDebug,
		NoisePatterns: step.NoisePatterns,
		MaxClusters:   step.MaxClusters,
	})
	rawLogs = nil
	if err != nil {
		return "", err
	}
	if err := s.persistClusters(ctx, state.wf, state.runID, state.snapshotID, clusters); err != nil {
		return "", err
	}
	return formatCleanSummary(state.rawScanned, state.preSkippedDebug, state.preSkippedBlank, stats, clusters), nil
}

func runLocalCmd(ctx context.Context, step StepDef) (string, error) {
	if !step.AllowWrite {
		return "", errors.New("未启用 allowWrite")
	}
	cmd := exec.CommandContext(ctx, step.Program, step.Args...)
	procutil.PrepareCommand(cmd)
	if cwd := strings.TrimSpace(step.Cwd); cwd != "" {
		cmd.Dir = cwd
	}
	buf := capped.New(maxCmdOutputBytes)
	cmd.Stdout = buf
	cmd.Stderr = buf
	err := cmd.Run()
	return buf.String(), err
}

func (s *Service) runSSHCmd(ctx context.Context, state *runState, step StepDef) (string, error) {
	if !step.AllowWrite {
		return "", errors.New("未启用 allowWrite")
	}
	if s.mgr == nil {
		return "", errors.New("Docker/SSH 管理器未初始化")
	}
	serverID := strings.TrimSpace(state.wf.ServerID)
	if serverID == "" || serverID == docker.LocalServerID {
		return "", errors.New("ssh_cmd 需要绑定远程 SSH 主机")
	}
	return s.mgr.RunSSHCommand(ctx, serverID, step.Command)
}
