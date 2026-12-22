package api

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"runtime"
	"strings"
	"time"

	"devdeck/internal/ai"
	"devdeck/internal/mcpserver"
	"devdeck/internal/store"
	"devdeck/internal/workflow"
)

func (s *Server) registerAIMCPRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/ai/presets", s.handleGetAIPresets)
	mux.HandleFunc("GET /api/ai/workspace", s.handleGetAIWorkspace)
	mux.HandleFunc("PUT /api/ai/workspace", s.handleUpdateAIWorkspace)
	mux.HandleFunc("POST /api/ai/providers", s.handleAddAIProvider)
	mux.HandleFunc("PUT /api/ai/providers/{pid}", s.handleUpdateAIProvider)
	mux.HandleFunc("DELETE /api/ai/providers/{pid}", s.handleDeleteAIProvider)
	mux.HandleFunc("GET /api/ai/config", s.handleGetAIConfig)
	mux.HandleFunc("PUT /api/ai/config", s.handleSaveAIConfig)
	mux.HandleFunc("POST /api/ai/test", s.handleTestAIConfig)

	mux.HandleFunc("POST /api/workbench/runs/{runId}/analyze", s.handleAnalyzeRun)
	mux.HandleFunc("GET /api/workbench/runs/{runId}/analyses", s.handleListRunAnalyses)

	mux.HandleFunc("GET /api/mcp/info", s.handleGetMCPInfo)
	mux.HandleFunc("POST /api/mcp/config", s.handleUpdateMCPConfig)

	mux.HandleFunc("/mcp", s.handleMCP)
	mux.HandleFunc("/mcp/", s.handleMCP)
}

func (s *Server) handleGetAIPresets(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, ai.Presets())
}

func (s *Server) handleGetAIWorkspace(w http.ResponseWriter, _ *http.Request) {
	if s.store == nil {
		writeError(w, http.StatusServiceUnavailable, "配置存储未初始化")
		return
	}
	writeJSON(w, http.StatusOK, s.store.GetAIWorkspaceView())
}

func (s *Server) handleUpdateAIWorkspace(w http.ResponseWriter, r *http.Request) {
	if s.store == nil {
		writeError(w, http.StatusServiceUnavailable, "配置存储未初始化")
		return
	}
	var patch store.AIWorkspacePatch
	if !decodeJSON(w, r, 32<<10, &patch) {
		return
	}
	ws, err := s.store.UpdateAIWorkspace(patch)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "目标供应商不存在")
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, ws)
}

func (s *Server) handleAddAIProvider(w http.ResponseWriter, r *http.Request) {
	if s.store == nil {
		writeError(w, http.StatusServiceUnavailable, "配置存储未初始化")
		return
	}
	var in store.AIProviderInput
	if !decodeJSON(w, r, 64<<10, &in) {
		return
	}
	created, err := s.store.AddAIProvider(in)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, created)
}

func (s *Server) handleUpdateAIProvider(w http.ResponseWriter, r *http.Request) {
	if s.store == nil {
		writeError(w, http.StatusServiceUnavailable, "配置存储未初始化")
		return
	}
	var in store.AIProviderInput
	if !decodeJSON(w, r, 64<<10, &in) {
		return
	}
	updated, err := s.store.UpdateAIProvider(r.PathValue("pid"), in)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "供应商不存在")
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleDeleteAIProvider(w http.ResponseWriter, r *http.Request) {
	if s.store == nil {
		writeError(w, http.StatusServiceUnavailable, "配置存储未初始化")
		return
	}
	ws, err := s.store.DeleteAIProvider(r.PathValue("pid"))
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "供应商不存在")
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, ws)
}

func (s *Server) handleGetAIConfig(w http.ResponseWriter, _ *http.Request) {
	if s.store == nil {
		writeError(w, http.StatusServiceUnavailable, "配置存储未初始化")
		return
	}
	writeJSON(w, http.StatusOK, s.store.GetAIConfigView())
}

func (s *Server) handleSaveAIConfig(w http.ResponseWriter, r *http.Request) {
	if s.store == nil {
		writeError(w, http.StatusServiceUnavailable, "配置存储未初始化")
		return
	}
	var in store.AIConfigInput
	if !decodeJSON(w, r, 64<<10, &in) {
		return
	}
	view, err := s.store.SaveAIConfig(in)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, view)
}

func (s *Server) handleTestAIConfig(w http.ResponseWriter, r *http.Request) {
	if s.store == nil {
		writeError(w, http.StatusServiceUnavailable, "配置存储未初始化")
		return
	}
	var in store.AIConfigInput
	if !decodeJSON(w, r, 64<<10, &in) {
		return
	}
	cfg, err := s.store.MergeAIConfigForTest(in)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Duration(cfg.TimeoutSec)*time.Second)
	defer cancel()
	resp, err := ai.TestConnection(ctx, cfg)
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":           true,
		"model":        resp.Model,
		"reply":        resp.Text,
		"latencyMs":    resp.LatencyMs,
		"inputTokens":  resp.InputTokens,
		"outputTokens": resp.OutputTokens,
	})
}

func (s *Server) handleAnalyzeRun(w http.ResponseWriter, r *http.Request) {
	if !s.requireWorkbench(w) {
		return
	}
	if s.store == nil || s.db == nil {
		writeError(w, http.StatusServiceUnavailable, "AI 分析服务未初始化")
		return
	}
	cfg := s.store.GetAIConfig()
	if !cfg.Enabled {
		writeError(w, http.StatusPreconditionRequired, "尚未启用 AI 解读，请先在「设置 → AI 接口」中配置并启用")
		return
	}
	if strings.TrimSpace(cfg.BaseURL) == "" || strings.TrimSpace(cfg.Model) == "" {
		writeError(w, http.StatusPreconditionRequired, "AI 接口地址或模型名称未配置")
		return
	}

	var body struct {
		ClusterID string `json:"clusterId"`
	}
	if !decodeJSONOptional(w, r, 16<<10, &body) {
		return
	}

	runID := r.PathValue("runId")
	detail, err := s.workbench.GetRunDetail(r.Context(), runID)
	if err != nil {
		if errors.Is(err, workflow.ErrNotFound) {
			writeError(w, http.StatusNotFound, "执行记录不存在")
			return
		}
		log.Printf("读取运行详情失败 (run=%s): %v", runID, err)
		writeError(w, http.StatusInternalServerError, "读取执行记录失败")
		return
	}
	wf, err := s.workbench.GetWorkflow(r.Context(), detail.Run.WorkflowID)
	if err != nil {
		log.Printf("读取工作流失败 (wf=%s): %v", detail.Run.WorkflowID, err)
		writeError(w, http.StatusInternalServerError, "读取工作流配置失败")
		return
	}

	sysPrompt, userPrompt, summary, err := ai.BuildAnalysisPrompt(wf, detail, body.ClusterID)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), time.Duration(cfg.TimeoutSec)*time.Second)
	defer cancel()
	resp, err := ai.Complete(ctx, cfg, ai.CompletionRequest{
		System: sysPrompt,
		User:   userPrompt,
	})
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}

	// 大模型已返回结果时使用独立短超时落盘，避免客户端提前断开丢失已计费报告。
	saveCtx, saveCancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
	defer saveCancel()
	saved, err := ai.SaveAnalysis(saveCtx, s.db, ai.Analysis{
		WorkflowID:     wf.ID,
		RunID:          detail.Run.ID,
		ClusterID:      strings.TrimSpace(body.ClusterID),
		ProviderFormat: cfg.Format,
		Model:          resp.Model,
		PromptSummary:  summary,
		ResultMarkdown: resp.Text,
		InputTokens:    resp.InputTokens,
		OutputTokens:   resp.OutputTokens,
	})
	if err != nil {
		log.Printf("保存 AI 诊断报告失败 (run=%s): %v", detail.Run.ID, err)
		writeError(w, http.StatusInternalServerError, "保存 AI 诊断报告失败")
		return
	}
	writeJSON(w, http.StatusCreated, saved)
}

func (s *Server) handleListRunAnalyses(w http.ResponseWriter, r *http.Request) {
	if !s.requireWorkbench(w) {
		return
	}
	if s.db == nil {
		writeJSON(w, http.StatusOK, []ai.Analysis{})
		return
	}
	list, err := ai.ListAnalyses(r.Context(), s.db, r.PathValue("runId"))
	if err != nil {
		log.Printf("查询 AI 诊断历史失败: %v", err)
		writeError(w, http.StatusInternalServerError, "读取 AI 诊断历史失败")
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func quoteArg(s string) string {
	if !strings.ContainsAny(s, " \t") {
		return s
	}
	if runtime.GOOS == "windows" {
		return `"` + strings.ReplaceAll(s, `"`, `\"`) + `"`
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func (s *Server) buildMCPInfo(cfg store.MCPConfig) map[string]any {
	exePath := s.runtime.ExecutablePath
	if exePath == "" {
		exePath = "devdeck.exe"
	}
	httpURL := ""
	if s.runtime.ListenAddr != "" {
		httpURL = strings.TrimRight(s.runtime.ListenAddr, "/") + "/mcp"
	}
	stdioArgs := []string{"--mcp-stdio"}
	if s.runtime.DataDir != "" {
		stdioArgs = append(stdioArgs, "--data-dir", s.runtime.DataDir)
	}
	stdioCfg, _ := json.MarshalIndent(map[string]any{
		"mcpServers": map[string]any{
			"devdeck": map[string]any{
				"command": exePath,
				"args":    stdioArgs,
			},
		},
	}, "", "  ")
	httpCfg, _ := json.MarshalIndent(map[string]any{
		"mcpServers": map[string]any{
			"devdeck-http": map[string]any{
				"url": httpURL,
				"headers": map[string]string{
					"Authorization": "Bearer " + cfg.Token,
				},
			},
		},
	}, "", "  ")

	quotedArgs := make([]string, 0, len(stdioArgs)+1)
	quotedArgs = append(quotedArgs, quoteArg(exePath))
	for _, a := range stdioArgs {
		quotedArgs = append(quotedArgs, quoteArg(a))
	}
	return map[string]any{
		"enabled":         cfg.Enabled,
		"httpUrl":         httpURL,
		"token":           cfg.Token,
		"stdioCommand":    strings.Join(quotedArgs, " "),
		"stdioConfigJson": string(stdioCfg),
		"httpConfigJson":  string(httpCfg),
		"tools":           mcpserver.ToolCatalog(),
	}
}

func (s *Server) handleGetMCPInfo(w http.ResponseWriter, _ *http.Request) {
	if s.store == nil {
		writeError(w, http.StatusServiceUnavailable, "配置存储未初始化")
		return
	}
	cfg, err := s.store.GetMCPConfig()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, s.buildMCPInfo(cfg))
}

func (s *Server) handleUpdateMCPConfig(w http.ResponseWriter, r *http.Request) {
	if s.store == nil {
		writeError(w, http.StatusServiceUnavailable, "配置存储未初始化")
		return
	}
	var body struct {
		Enabled     *bool `json:"enabled"`
		RotateToken bool  `json:"rotateToken"`
	}
	if !decodeJSON(w, r, 16<<10, &body) {
		return
	}
	cfg, err := s.store.UpdateMCPConfig(body.Enabled, body.RotateToken)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, s.buildMCPInfo(cfg))
}

func (s *Server) handleMCP(w http.ResponseWriter, r *http.Request) {
	if s.mcpHandler == nil || s.store == nil {
		writeError(w, http.StatusServiceUnavailable, "MCP 服务未初始化")
		return
	}
	cfg, err := s.store.GetMCPConfig()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if !cfg.Enabled {
		writeError(w, http.StatusForbidden, "本地 HTTP MCP 服务已在设置中停用")
		return
	}
	if origin := r.Header.Get("Origin"); origin != "" && !s.isAllowedOrigin(r) {
		writeError(w, http.StatusForbidden, "拒绝跨站来源访问 MCP")
		return
	}
	authorized := false
	if scheme, tok, ok := strings.Cut(strings.TrimSpace(r.Header.Get("Authorization")), " "); ok && strings.EqualFold(scheme, "Bearer") {
		got := strings.TrimSpace(tok)
		if subtle.ConstantTimeCompare([]byte(got), []byte(cfg.Token)) == 1 {
			authorized = true
		}
	}
	if !authorized {
		writeError(w, http.StatusUnauthorized, "缺少有效的 MCP Bearer 令牌")
		return
	}
	s.mcpHandler.ServeHTTP(w, r)
}
