package api

import (
	"errors"
	"log"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"

	"devdeck/internal/gitops"
	"devdeck/internal/workflow"
)

func (s *Server) registerWorkbenchRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/workbench/workflows", s.handleListWorkflows)
	mux.HandleFunc("POST /api/workbench/workflows", s.handleCreateWorkflow)
	mux.HandleFunc("PUT /api/workbench/workflows/{id}", s.handleUpdateWorkflow)
	mux.HandleFunc("DELETE /api/workbench/workflows/{id}", s.handleDeleteWorkflow)

	mux.HandleFunc("POST /api/workbench/workflows/{id}/runs", s.handleStartWorkflowRun)
	mux.HandleFunc("GET /api/workbench/workflows/{id}/runs", s.handleListWorkflowRuns)
	mux.HandleFunc("GET /api/workbench/runs/{runId}", s.handleGetWorkflowRun)
	mux.HandleFunc("POST /api/workbench/runs/{runId}/cancel", s.handleCancelWorkflowRun)
	mux.HandleFunc("DELETE /api/workbench/runs/{runId}", s.handleDeleteWorkflowRun)

	mux.HandleFunc("GET /api/workbench/clusters", s.handleSearchClusters)
	mux.HandleFunc("GET /api/workbench/snapshots", s.handleListSnapshots)

	mux.HandleFunc("GET /api/workbench/git/refs", s.handleListGitRefs)
	mux.HandleFunc("GET /api/workbench/git/source", s.handleGetGitSource)
	mux.HandleFunc("POST /api/workbench/git/open-ide", s.handleOpenGitSourceInIDE)
	mux.HandleFunc("GET /api/workbench/git/worktrees", s.handleListWorktrees)
	mux.HandleFunc("POST /api/workbench/git/worktrees", s.handleAddWorktree)
	mux.HandleFunc("DELETE /api/workbench/git/worktrees", s.handleRemoveWorktree)
}

func (s *Server) requireWorkbench(w http.ResponseWriter) bool {
	if s.workbench == nil {
		writeError(w, http.StatusServiceUnavailable, "工作流服务未初始化")
		return false
	}
	return true
}

func (s *Server) handleListWorkflows(w http.ResponseWriter, r *http.Request) {
	if !s.requireWorkbench(w) {
		return
	}
	list, err := s.workbench.ListWorkflows(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleCreateWorkflow(w http.ResponseWriter, r *http.Request) {
	if !s.requireWorkbench(w) {
		return
	}
	var in workflow.WorkflowInput
	if !decodeJSON(w, r, 1<<20, &in) {
		return
	}
	created, err := s.workbench.CreateWorkflow(r.Context(), in)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, created)
}

func (s *Server) handleUpdateWorkflow(w http.ResponseWriter, r *http.Request) {
	if !s.requireWorkbench(w) {
		return
	}
	var in workflow.WorkflowInput
	if !decodeJSON(w, r, 1<<20, &in) {
		return
	}
	updated, err := s.workbench.UpdateWorkflow(r.Context(), r.PathValue("id"), in)
	if err != nil {
		if errors.Is(err, workflow.ErrNotFound) {
			writeError(w, http.StatusNotFound, "工作流不存在")
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleDeleteWorkflow(w http.ResponseWriter, r *http.Request) {
	if !s.requireWorkbench(w) {
		return
	}
	err := s.workbench.DeleteWorkflow(r.Context(), r.PathValue("id"))
	if err != nil {
		switch {
		case errors.Is(err, workflow.ErrNotFound):
			writeError(w, http.StatusNotFound, "工作流不存在")
		case errors.Is(err, workflow.ErrAlreadyRunning):
			writeError(w, http.StatusConflict, "工作流正在执行，请先取消后再删除")
		default:
			writeError(w, http.StatusInternalServerError, err.Error())
		}
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleStartWorkflowRun(w http.ResponseWriter, r *http.Request) {
	if !s.requireWorkbench(w) {
		return
	}
	var params workflow.RunParams
	if !decodeJSONOptional(w, r, 64<<10, &params) {
		return
	}
	run, err := s.workbench.StartRun(r.Context(), r.PathValue("id"), params)
	if err != nil {
		switch {
		case errors.Is(err, workflow.ErrNotFound):
			writeError(w, http.StatusNotFound, "工作流不存在")
		case errors.Is(err, workflow.ErrAlreadyRunning):
			writeError(w, http.StatusConflict, "该工作流已有任务正在运行")
		case errors.Is(err, workflow.ErrWriteNotConfirmed):
			writeError(w, http.StatusPreconditionRequired, "该工作流包含写操作步骤，请确认后再执行")
		case errors.Is(err, workflow.ErrInvalidInput):
			writeError(w, http.StatusBadRequest, strings.TrimPrefix(err.Error(), workflow.ErrInvalidInput.Error()+": "))
		default:
			writeError(w, http.StatusInternalServerError, err.Error())
		}
		return
	}
	writeJSON(w, http.StatusAccepted, run)
}

func (s *Server) handleListWorkflowRuns(w http.ResponseWriter, r *http.Request) {
	if !s.requireWorkbench(w) {
		return
	}
	list, err := s.workbench.ListRuns(r.Context(), r.PathValue("id"), 30)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleGetWorkflowRun(w http.ResponseWriter, r *http.Request) {
	if !s.requireWorkbench(w) {
		return
	}
	detail, err := s.workbench.GetRunDetail(r.Context(), r.PathValue("runId"))
	if err != nil {
		if errors.Is(err, workflow.ErrNotFound) {
			writeError(w, http.StatusNotFound, "执行记录不存在")
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handleCancelWorkflowRun(w http.ResponseWriter, r *http.Request) {
	if !s.requireWorkbench(w) {
		return
	}
	if !s.workbench.CancelRun(r.PathValue("runId")) {
		writeError(w, http.StatusNotFound, "没有运行中的对应任务")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "canceling"})
}

func (s *Server) handleDeleteWorkflowRun(w http.ResponseWriter, r *http.Request) {
	if !s.requireWorkbench(w) {
		return
	}
	err := s.workbench.DeleteRun(r.Context(), r.PathValue("runId"))
	if err != nil {
		switch {
		case errors.Is(err, workflow.ErrNotFound):
			writeError(w, http.StatusNotFound, "执行记录不存在")
		case errors.Is(err, workflow.ErrAlreadyRunning):
			writeError(w, http.StatusConflict, "该运行正在执行中，请先取消后再删除")
		default:
			writeError(w, http.StatusInternalServerError, err.Error())
		}
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleSearchClusters(w http.ResponseWriter, r *http.Request) {
	if !s.requireWorkbench(w) {
		return
	}
	q := r.URL.Query()
	list, err := s.workbench.SearchErrorClusters(r.Context(), q.Get("q"), q.Get("severity"), q.Get("workflowId"), q.Get("runId"), 120)
	if err != nil {
		if errors.Is(err, workflow.ErrInvalidQuery) {
			writeError(w, http.StatusBadRequest, strings.TrimPrefix(err.Error(), workflow.ErrInvalidQuery.Error()+": "))
			return
		}
		log.Printf("检索报错聚类失败: %v", err)
		writeError(w, http.StatusInternalServerError, "检索报错聚类失败")
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleListSnapshots(w http.ResponseWriter, r *http.Request) {
	if !s.requireWorkbench(w) {
		return
	}
	list, err := s.workbench.ListSnapshots(r.Context(), r.URL.Query().Get("workflowId"), 30)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleListGitRefs(w http.ResponseWriter, r *http.Request) {
	repoPath := strings.TrimSpace(r.URL.Query().Get("repoPath"))
	res, err := gitops.ListRefs(r.Context(), repoPath)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleGetGitSource(w http.ResponseWriter, r *http.Request) {
	if !s.requireWorkbench(w) {
		return
	}
	q := r.URL.Query()
	workflowID := strings.TrimSpace(q.Get("workflowId"))
	runID := strings.TrimSpace(q.Get("runId"))
	hint := strings.TrimSpace(q.Get("hint"))
	if workflowID == "" || hint == "" {
		writeError(w, http.StatusBadRequest, "缺少 workflowId 或 hint 参数")
		return
	}

	wf, err := s.workbench.GetWorkflow(r.Context(), workflowID)
	if err != nil {
		if errors.Is(err, workflow.ErrNotFound) {
			writeError(w, http.StatusNotFound, "工作流不存在")
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if strings.TrimSpace(wf.RepoPath) == "" {
		writeError(w, http.StatusBadRequest, "当前工作流尚未配置本地 Git 仓库路径")
		return
	}

	targetRef := strings.TrimSpace(q.Get("ref"))
	var snapMeta *gitops.SnapshotMeta
	var snapBranch string
	if runID != "" {
		detail, dErr := s.workbench.GetRunDetail(r.Context(), runID)
		if dErr != nil {
			if errors.Is(dErr, workflow.ErrNotFound) {
				writeError(w, http.StatusNotFound, "执行记录不存在")
				return
			}
			writeError(w, http.StatusInternalServerError, dErr.Error())
			return
		}
		if detail.Run.WorkflowID != wf.ID {
			writeError(w, http.StatusBadRequest, "执行记录与当前工作流不匹配")
			return
		}
		if detail.Snapshot != nil {
			if targetRef == "" && strings.TrimSpace(detail.Snapshot.HeadSHA) != "" {
				targetRef = strings.TrimSpace(detail.Snapshot.HeadSHA)
			}
			snapBranch = detail.Snapshot.Branch
			metaCopy := detail.Snapshot.Meta
			snapMeta = &metaCopy
		}
	}
	if targetRef == "" {
		targetRef = strings.TrimSpace(wf.TargetRef)
	}
	if targetRef == "" {
		targetRef = "HEAD"
	}

	focusLine, _ := strconv.Atoi(strings.TrimSpace(q.Get("line")))
	contextLines, _ := strconv.Atoi(strings.TrimSpace(q.Get("context")))

	excerpt, err := gitops.ReadSourceAtRef(r.Context(), wf.RepoPath, targetRef, hint, focusLine, contextLines)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	// 不向前端冗余暴露或依赖外部传入 repoPath，补充快照分支与环境对齐元数据。
	writeJSON(w, http.StatusOK, struct {
		gitops.SourceExcerpt
		Branch string               `json:"branch,omitempty"`
		Meta   *gitops.SnapshotMeta `json:"meta,omitempty"`
	}{
		SourceExcerpt: excerpt,
		Branch:        snapBranch,
		Meta:          snapMeta,
	})
}

func (s *Server) handleOpenGitSourceInIDE(w http.ResponseWriter, r *http.Request) {
	if !s.requireWorkbench(w) {
		return
	}
	var body struct {
		WorkflowID string `json:"workflowId"`
		Path       string `json:"path"`
		Line       int    `json:"line"`
		Editor     string `json:"editor"`
	}
	if !decodeJSON(w, r, 32<<10, &body) {
		return
	}
	wfID := strings.TrimSpace(body.WorkflowID)
	if wfID == "" || strings.TrimSpace(body.Path) == "" {
		writeError(w, http.StatusBadRequest, "缺少 workflowId 或 path 参数")
		return
	}
	wf, err := s.workbench.GetWorkflow(r.Context(), wfID)
	if err != nil {
		if errors.Is(err, workflow.ErrNotFound) {
			writeError(w, http.StatusNotFound, "工作流不存在")
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if strings.TrimSpace(wf.RepoPath) == "" {
		writeError(w, http.StatusBadRequest, "当前工作流未配置本地 Git 仓库路径")
		return
	}
	res, err := gitops.OpenInIDE(wf.RepoPath, body.Path, body.Line, body.Editor)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleListWorktrees(w http.ResponseWriter, r *http.Request) {
	repoPath := strings.TrimSpace(r.URL.Query().Get("repoPath"))
	list, err := gitops.ListWorktrees(r.Context(), repoPath)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleAddWorktree(w http.ResponseWriter, r *http.Request) {
	var body struct {
		RepoPath string `json:"repoPath"`
		Ref      string `json:"ref"`
		Branch   string `json:"branch"`
	}
	if !decodeJSON(w, r, 64<<10, &body) {
		return
	}
	baseDir := ""
	if s.runtime.DataDir != "" {
		baseDir = filepath.Join(s.runtime.DataDir, "worktrees")
	} else if s.store != nil {
		baseDir = filepath.Join(s.store.DataDir(), "worktrees")
	}
	if baseDir == "" {
		writeError(w, http.StatusInternalServerError, "数据目录未初始化")
		return
	}
	wt, err := gitops.AddWorktree(r.Context(), body.RepoPath, baseDir, body.Ref, body.Branch)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, wt)
}

func (s *Server) handleRemoveWorktree(w http.ResponseWriter, r *http.Request) {
	repoPath := strings.TrimSpace(r.URL.Query().Get("repoPath"))
	worktreePath := strings.TrimSpace(r.URL.Query().Get("worktreePath"))
	if repoPath == "" || worktreePath == "" {
		writeError(w, http.StatusBadRequest, "缺少 repoPath 或 worktreePath 参数")
		return
	}
	if err := gitops.RemoveWorktree(r.Context(), repoPath, worktreePath); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
