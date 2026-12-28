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
	"devdeck/internal/logclean"
	"devdeck/internal/mcpserver"
	"devdeck/internal/store"
)

func (s *Server) registerAIMCPRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/ai/presets", s.handleGetAIPresets)
	mux.HandleFunc("GET /api/ai/workspace", s.handleGetAIWorkspace)
	mux.HandleFunc("PUT /api/ai/workspace", s.handleUpdateAIWorkspace)
	mux.HandleFunc("POST /api/ai/providers", s.handleAddAIProvider)
	mux.HandleFunc("PUT /api/ai/providers/{pid}", s.handleUpdateAIProvider)
	mux.HandleFunc("DELETE /api/ai/providers/{pid}", s.handleDeleteAIProvider)
	mux.HandleFunc("POST /api/ai/test", s.handleTestAIConfig)

	mux.HandleFunc("POST /api/workbench/runs/{runId}/analyze/stream", s.handleAnalyzeRunStream)
	mux.HandleFunc("GET /api/workbench/runs/{runId}/analyses", s.handleListRunAnalyses)
	mux.HandleFunc("DELETE /api/workbench/runs/{runId}/analyses", s.handleClearRunAnalyses)
	mux.HandleFunc("POST /api/workbench/runs/{runId}/analyses/{analysisId}/messages/stream", s.handleReplyAnalysisStream)
	mux.HandleFunc("DELETE /api/workbench/runs/{runId}/analyses/{analysisId}", s.handleDeleteAnalysis)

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

func buildFollowUpMessages(contextPrompt string, history []ai.ChatMessage, newQuestion string) []ai.ChatMessage {
	// 严格保证 user -> assistant -> user 交替顺序，同时保留首轮运行日志上下文。
	const maxHistoryMsgs = 16
	firstUserExtra := ""
	rest := history
	if len(rest) > 0 && rest[0].Role == "user" {
		firstUserExtra = "\n\n## 首轮关注点\n" + logclean.Redact(rest[0].Content)
		rest = rest[1:]
	}
	firstAssistant := ""
	if len(rest) > 0 && rest[0].Role == "assistant" {
		firstAssistant = logclean.Redact(rest[0].Content)
		rest = rest[1:]
	}
	if len(rest) > maxHistoryMsgs {
		rest = rest[len(rest)-maxHistoryMsgs:]
		if len(rest) > 0 && rest[0].Role == "assistant" {
			rest = rest[1:]
		}
	}

	out := make([]ai.ChatMessage, 0, len(rest)+3)
	out = append(out, ai.ChatMessage{Role: "user", Content: contextPrompt + firstUserExtra})
	if strings.TrimSpace(firstAssistant) != "" {
		out = append(out, ai.ChatMessage{Role: "assistant", Content: firstAssistant})
	} else {
		out = append(out, ai.ChatMessage{Role: "assistant", Content: "已了解本次运行与日志上下文，请提出你的问题。"})
	}
	expectedRole := "user"
	for _, m := range rest {
		if strings.TrimSpace(m.Content) == "" {
			continue
		}
		role := "user"
		if m.Role == "assistant" {
			role = "assistant"
		}
		if role != expectedRole {
			continue
		}
		out = append(out, ai.ChatMessage{Role: role, Content: logclean.Redact(m.Content)})
		if expectedRole == "user" {
			expectedRole = "assistant"
		} else {
			expectedRole = "user"
		}
	}
	// 若历史末尾恰好停在 user，补齐一条占位回复以维持严格交替。
	if expectedRole == "assistant" {
		out = append(out, ai.ChatMessage{Role: "assistant", Content: "收到，请继续。"})
	}
	out = append(out, ai.ChatMessage{Role: "user", Content: logclean.Redact(newQuestion)})
	return out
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

func (s *Server) handleDeleteAnalysis(w http.ResponseWriter, r *http.Request) {
	if !s.requireWorkbench(w) {
		return
	}
	if s.db == nil {
		writeError(w, http.StatusServiceUnavailable, "数据库未初始化")
		return
	}
	err := ai.DeleteAnalysis(r.Context(), s.db, r.PathValue("runId"), r.PathValue("analysisId"))
	if err != nil {
		if errors.Is(err, ai.ErrAnalysisNotFound) {
			writeError(w, http.StatusNotFound, "AI 诊断会话不存在")
			return
		}
		log.Printf("删除 AI 诊断会话失败: %v", err)
		writeError(w, http.StatusInternalServerError, "删除 AI 诊断会话失败")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleClearRunAnalyses(w http.ResponseWriter, r *http.Request) {
	if !s.requireWorkbench(w) {
		return
	}
	if s.db == nil {
		writeError(w, http.StatusServiceUnavailable, "数据库未初始化")
		return
	}
	deleted, err := ai.ClearRunAnalyses(r.Context(), s.db, r.PathValue("runId"))
	if err != nil {
		log.Printf("清空 AI 诊断会话失败: %v", err)
		writeError(w, http.StatusInternalServerError, "清空 AI 诊断会话失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]int64{"deleted": deleted})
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
