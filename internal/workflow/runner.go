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

	"devdeck/internal/capped"
	"devdeck/internal/docker"
	"devdeck/internal/gitops"
	"devdeck/internal/logclean"
	"devdeck/internal/procutil"
)

const (
	defaultTailLines   = 2000
	maxTailLines       = 10000
	maxCmdOutputBytes  = 128 << 10
	maxStepOutputBytes = 64 << 10
)

var errStopStream = errors.New("stop stream limit reached")

type runState struct {
	wf         Workflow
	runID      string
	params     RunParams
	snapshotID string
	rawLogs    []logclean.RawLine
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
	s.mu.Unlock()

	insCtx, insCancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	_, err = s.db.WriteDB().ExecContext(insCtx, `
		INSERT INTO workflow_runs(id, workflow_id, trigger, status, params_json, started_at)
		VALUES (?, ?, ?, 'running', ?, ?)
	`, runID, workflowID, params.Trigger, string(paramsBytes), now)
	insCancel()
	if err != nil {
		s.releaseRun(workflowID, runID, cancel)
		return WorkflowRun{}, err
	}

	s.wg.Add(1)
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

// Shutdown 取消所有活跃的工作流运行，并最多等待 timeout 让其完成持久化。
func (s *Service) Shutdown(timeout time.Duration) {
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
	failedSteps := make(map[string]bool)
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
				failedSteps[step.ID] = true
				srID := newID("sr")
				now := nowUTC()
				if _, insErr := s.db.WriteDB().ExecContext(context.Background(), `
					INSERT INTO step_runs(id, run_id, step_id, step_type, attempt, status, output_redacted, error, started_at, finished_at)
					VALUES (?, ?, ?, ?, 1, 'interrupted', '', '前置日志采集步骤失败，已跳过', ?, ?)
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
			failedSteps[step.ID] = true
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

func (s *Service) runGitSnapshot(ctx context.Context, state *runState) (string, error) {
	if strings.TrimSpace(state.wf.RepoPath) == "" {
		return "未配置本地仓库路径，跳过 Git 快照", nil
	}
	var prevSHA string
	if err := s.db.ReadDB().QueryRowContext(ctx, `
		SELECT head_sha FROM release_snapshots WHERE workflow_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1
	`, state.wf.ID).Scan(&prevSHA); err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}

	snap, err := gitops.CaptureSnapshot(ctx, state.wf.RepoPath, prevSHA)
	if err != nil {
		return "", err
	}
	snapID := newID("snap")
	commitsBytes, _ := json.Marshal(snap.Commits)
	now := nowUTC()
	if _, err := s.db.WriteDB().ExecContext(ctx, `
		INSERT INTO release_snapshots(id, workflow_id, run_id, repo_path, branch, head_sha, prev_sha, dirty_count, diff_stat, commits_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, snapID, state.wf.ID, state.runID, snap.RepoPath, snap.Branch, snap.HeadSHA, snap.PrevSHA, snap.DirtyCount, snap.DiffStat, string(commitsBytes), now); err != nil {
		return "", err
	}
	state.snapshotID = snapID
	shortSHA := snap.HeadSHA
	if len(shortSHA) > 8 {
		shortSHA = shortSHA[:8]
	}
	return fmt.Sprintf("分支 %s @ %s · 未提交改动 %d 处 · 新增提交 %d 条\n%s",
		snap.Branch, shortSHA, snap.DirtyCount, len(snap.Commits), snap.DiffStat), nil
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

	client, err := s.mgr.GetClient(ctx, serverID)
	if err != nil {
		return "", err
	}
	detail, err := client.InspectContainer(ctx, containerName)
	if err != nil {
		s.mgr.InvalidateIfBroken(serverID, err)
		return "", fmt.Errorf("查询容器 %s 失败: %w", containerName, err)
	}
	body, err := client.OpenLogsSince(ctx, detail.ID, false, tail, true, since)
	if err != nil {
		s.mgr.InvalidateIfBroken(serverID, err)
		return "", fmt.Errorf("拉取容器日志失败: %w", err)
	}
	defer body.Close()

	collected := make([]logclean.RawLine, 0, min(tail, 512))
	err = docker.StreamLogs(body, detail.Tty, func(e docker.LogEntry) error {
		if len(collected) >= maxTailLines {
			return errStopStream
		}
		collected = append(collected, logclean.RawLine{
			Stream:    e.Stream,
			Timestamp: e.Timestamp,
			Line:      e.Line,
		})
		return nil
	})
	if err != nil && !errors.Is(err, errStopStream) {
		s.mgr.InvalidateIfBroken(serverID, err)
		return "", err
	}
	state.rawLogs = collected
	return fmt.Sprintf("已从容器 %s 拉取 %d 行原始日志（tail=%d）", containerName, len(collected), tail), nil
}

func (s *Service) runLogCleanCluster(ctx context.Context, state *runState, step StepDef) (string, error) {
	if len(state.rawLogs) == 0 {
		return "无日志行可供清洗", nil
	}
	dropDebug := true
	if step.DropDebug != nil {
		dropDebug = *step.DropDebug
	}
	clusters, dropped, err := logclean.Process(state.rawLogs, logclean.CleanOptions{
		DropDebug:     dropDebug,
		NoisePatterns: step.NoisePatterns,
		MaxClusters:   step.MaxClusters,
	})
	if err != nil {
		return "", err
	}
	if err := s.persistClusters(ctx, state.wf, state.runID, state.snapshotID, clusters); err != nil {
		return "", err
	}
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
	total := len(state.rawLogs)
	kept := total - dropped
	if kept < 0 {
		kept = 0
	}
	pct := float64(dropped) * 100 / float64(total)
	return fmt.Sprintf("原始 %d 行 → 已过滤噪声 %d 行（%.1f%%），保留 %d 行 → 聚出 %d 个模板簇（ERR %d / WARN %d / INFO %d）",
		total, dropped, pct, kept, len(clusters), errCnt, warnCnt, infoCnt), nil
}

func runLocalCmd(ctx context.Context, step StepDef) (string, error) {
	if !step.AllowWrite {
		return "", errors.New("未启用 allowWrite")
	}
	cmd := exec.CommandContext(ctx, step.Program, step.Args...)
	procutil.HideConsole(cmd)
	cmd.WaitDelay = 2 * time.Second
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
