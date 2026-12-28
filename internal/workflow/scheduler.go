package workflow

import (
	"context"
	"log"
	"strings"
	"time"
)

const (
	schedulerInitialDelay = 8 * time.Second
	schedulerTickInterval = 30 * time.Second
)

func (s *Service) isAutoRunnable(wf Workflow) bool {
	if wf.AutoIntervalMin < 5 || wf.HasWriteSteps {
		return false
	}
	hasActionableStep := false
	for _, st := range wf.Definition.Steps {
		switch st.Type {
		case StepLocalCmd, StepSSHCmd:
			return false
		case StepDockerLogCollect:
			if strings.TrimSpace(wf.ServerID) == "" || strings.TrimSpace(wf.ContainerName) == "" {
				return false
			}
			if s.mgr == nil || !s.mgr.HasServer(wf.ServerID) {
				return false
			}
			hasActionableStep = true
		case StepGitSnapshot:
			if strings.TrimSpace(wf.RepoPath) != "" {
				hasActionableStep = true
			}
		}
	}
	return hasActionableStep
}

// RunDueSchedules 检查所有已开启自动巡检的只读工作流，对到期的条目触发一次增量采集（since="last_run", trigger="schedule"）。
func (s *Service) RunDueSchedules(ctx context.Context, now time.Time) int {
	list, err := s.listScheduleWorkflows(ctx)
	if err != nil {
		log.Printf("自动巡检读取工作流列表失败: %v", err)
		return 0
	}

	triggered := 0
	for _, wf := range list {
		if ctx.Err() != nil {
			break
		}
		if !s.isAutoRunnable(wf) {
			continue
		}
		interval := time.Duration(wf.AutoIntervalMin) * time.Minute

		if wf.LastRunAt != "" {
			if lastRunTime, parseErr := time.Parse(time.RFC3339Nano, wf.LastRunAt); parseErr == nil {
				if now.Sub(lastRunTime) < interval {
					continue
				}
			}
		}

		s.mu.Lock()
		_, busy := s.running[wf.ID]
		_, deleting := s.deleting[wf.ID]
		lastAttempt, hasAttempt := s.lastAutoAttempt[wf.ID]
		if busy || deleting || (hasAttempt && now.Sub(lastAttempt) < interval) {
			s.mu.Unlock()
			continue
		}
		s.lastAutoAttempt[wf.ID] = now
		s.mu.Unlock()

		_, startErr := s.StartRun(ctx, wf.ID, RunParams{
			Since:   "last_run",
			Trigger: "schedule",
		})
		if startErr != nil {
			log.Printf("自动巡检启动跳过 (wf=%s): %v", wf.Name, startErr)
			continue
		}
		triggered++
	}
	return triggered
}

// StartScheduler 启动后台轻量只读工作流自动巡检协程（幂等调用）。
func (s *Service) StartScheduler() {
	s.mu.Lock()
	if s.schedCancel != nil {
		s.mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	s.schedCancel = cancel
	s.schedDone = done
	s.mu.Unlock()

	go func() {
		defer close(done)
		initTimer := time.NewTimer(schedulerInitialDelay)
		select {
		case <-ctx.Done():
			initTimer.Stop()
			return
		case <-initTimer.C:
		}
		s.RunDueSchedules(ctx, time.Now().UTC())

		ticker := time.NewTicker(schedulerTickInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case t := <-ticker.C:
				s.RunDueSchedules(ctx, t.UTC())
			}
		}
	}()
}

func (s *Service) stopScheduler() {
	s.mu.Lock()
	cancel := s.schedCancel
	done := s.schedDone
	s.schedCancel = nil
	s.schedDone = nil
	s.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if done != nil {
		<-done
	}
}
