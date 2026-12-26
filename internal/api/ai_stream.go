package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"devdeck/internal/ai"
	"devdeck/internal/docker"
	"devdeck/internal/logclean"
	"devdeck/internal/workflow"
)

const stoppedGenerationSuffix = "\n\n*（已手动停止生成）*"

func initSSE(w http.ResponseWriter) (http.Flusher, bool) {
	fl, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "当前连接不支持流式响应")
		return nil, false
	}
	h := w.Header()
	h.Set("Content-Type", "text/event-stream; charset=utf-8")
	h.Set("Cache-Control", "no-cache, no-transform")
	h.Set("Connection", "keep-alive")
	h.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	fl.Flush()
	return fl, true
}

func writeSSEEvent(w http.ResponseWriter, fl http.Flusher, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintf(w, "data: %s\n\n", raw); err != nil {
		return err
	}
	fl.Flush()
	return nil
}

// sseStreamWriter 统一封装互斥保护的 SSE 事件发送、写入失败标记与客户端断连即刻取消逻辑。
type sseStreamWriter struct {
	w           http.ResponseWriter
	fl          http.Flusher
	cancel      context.CancelFunc
	mu          sync.Mutex
	writeFailed bool
	closed      bool
}

func newSSEStreamWriter(parentCtx context.Context, w http.ResponseWriter, fl http.Flusher) (*sseStreamWriter, context.Context) {
	ctx, cancel := context.WithCancel(parentCtx)
	return &sseStreamWriter{
		w:      w,
		fl:     fl,
		cancel: cancel,
	}, ctx
}

func (sw *sseStreamWriter) Send(payload any) error {
	sw.mu.Lock()
	defer sw.mu.Unlock()
	if sw.closed || sw.writeFailed {
		return context.Canceled
	}
	if err := writeSSEEvent(sw.w, sw.fl, payload); err != nil {
		sw.writeFailed = true
		if sw.cancel != nil {
			sw.cancel()
		}
		return err
	}
	return nil
}

func (sw *sseStreamWriter) WriteFailed() bool {
	sw.mu.Lock()
	defer sw.mu.Unlock()
	return sw.writeFailed
}

func (sw *sseStreamWriter) Close() {
	sw.mu.Lock()
	sw.closed = true
	cancel := sw.cancel
	sw.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func appendStoppedNotice(text string) string {
	trimmed := strings.TrimRight(text, " \t\r\n")
	if trimmed == "" {
		return ""
	}
	if strings.HasSuffix(trimmed, stoppedGenerationSuffix) {
		return trimmed
	}
	return trimmed + stoppedGenerationSuffix
}

func (s *Server) handleAnalyzeRunStream(w http.ResponseWriter, r *http.Request) {
	if !s.requireWorkbench(w) {
		return
	}
	if s.store == nil || s.db == nil {
		writeError(w, http.StatusServiceUnavailable, "AI 分析服务未初始化")
		return
	}
	cfg := s.store.GetAIConfig()
	if !cfg.Enabled || strings.TrimSpace(cfg.BaseURL) == "" || strings.TrimSpace(cfg.Model) == "" {
		writeError(w, http.StatusPreconditionRequired, "请先在「设置 → AI 接口」中填入 API Key 与模型")
		return
	}

	var body struct {
		ClusterID string `json:"clusterId"`
		Question  string `json:"question"`
	}
	if !decodeJSONOptional(w, r, 32<<10, &body) {
		return
	}
	question := strings.TrimSpace(body.Question)
	if len([]rune(question)) > 6000 {
		writeError(w, http.StatusBadRequest, "提问内容过长（上限 6000 字）")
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
	redactedQuestion := logclean.Redact(question)
	userDisplay := "请结合本次运行的日志聚类与代码变更快照进行整体诊断解读"
	if strings.TrimSpace(body.ClusterID) != "" {
		userDisplay = "请分析该条日志聚类（" + summary + "）的原因与排查建议"
	}
	if redactedQuestion != "" {
		userDisplay = redactedQuestion
		summary = "对话提问 · " + logclean.TruncateRunes(redactedQuestion, 40)
		userPrompt = userPrompt + "\n\n## 用户具体问题\n请结合以上运行快照与脱敏日志直接回答以下问题：\n" + redactedQuestion
	}

	fl, ok := initSSE(w)
	if !ok {
		return
	}
	analysisID := ai.NewAnalysisID()
	if err := writeSSEEvent(w, fl, map[string]any{
		"type":          "meta",
		"analysisId":    analysisID,
		"model":         cfg.Model,
		"promptSummary": summary,
	}); err != nil {
		return
	}

	startedAt := time.Now().UTC().Format("2006-01-02T15:04:05.000000000Z")
	sse, streamCtx := newSSEStreamWriter(r.Context(), w, fl)
	defer sse.Close()

	diagSrc, diagCaps := ai.NewLiveDiagnosticSource(s.mgr, s.workbench, wf.ServerID, wf.ID, detail.Run.ID)
	resp, streamErr := ai.RunDiagnosticStream(streamCtx, cfg, ai.CompletionRequest{
		System: sysPrompt,
		User:   userPrompt,
	}, ai.DiagnosticOptions{
		Source:           diagSrc,
		Capabilities:     diagCaps,
		DefaultContainer: wf.ContainerName,
		OnToolCall: func(step ai.ToolStep) {
			_ = sse.Send(map[string]any{
				"type":   "tool_call",
				"callId": step.CallID,
				"tool":   step.Tool,
				"label":  step.Label,
			})
		},
		OnToolResult: func(step ai.ToolStep) {
			_ = sse.Send(map[string]any{
				"type":       "tool_result",
				"callId":     step.CallID,
				"tool":       step.Tool,
				"label":      step.Label,
				"ok":         step.OK,
				"summary":    step.Summary,
				"durationMs": step.DurationMs,
			})
		},
		OnDelta: func(delta string) error {
			return sse.Send(map[string]any{"type": "delta", "text": delta})
		},
	})
	repliedAt := time.Now().UTC().Format("2006-01-02T15:04:05.000000000Z")

	abortedByClient := sse.WriteFailed() || r.Context().Err() != nil || errors.Is(streamErr, context.Canceled)
	if abortedByClient {
		partial := appendStoppedNotice(resp.Text)
		if partial == "" {
			return
		}
		model := resp.Model
		if model == "" {
			model = cfg.Model
		}
		saveCtx, saveCancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
		defer saveCancel()
		if _, saveErr := ai.SaveAnalysis(saveCtx, s.db, ai.Analysis{
			ID:             analysisID,
			WorkflowID:     wf.ID,
			RunID:          detail.Run.ID,
			ClusterID:      strings.TrimSpace(body.ClusterID),
			ProviderFormat: cfg.Format,
			Model:          model,
			PromptSummary:  summary,
			ResultMarkdown: partial,
			Messages: []ai.ChatMessage{
				{Role: "user", Content: userDisplay, CreatedAt: startedAt},
				{Role: "assistant", Content: partial, Model: model, Steps: resp.Steps, CreatedAt: repliedAt},
			},
			InputTokens:  resp.InputTokens,
			OutputTokens: resp.OutputTokens,
		}); saveErr != nil {
			log.Printf("保存已停止的 AI 部分诊断记录跳过 (run=%s): %v", detail.Run.ID, saveErr)
		}
		return
	}

	if streamErr != nil {
		_ = sse.Send(map[string]any{"type": "error", "error": friendlyError(streamErr)})
		return
	}

	saveCtx, saveCancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
	defer saveCancel()
	saved, err := ai.SaveAnalysis(saveCtx, s.db, ai.Analysis{
		ID:             analysisID,
		WorkflowID:     wf.ID,
		RunID:          detail.Run.ID,
		ClusterID:      strings.TrimSpace(body.ClusterID),
		ProviderFormat: cfg.Format,
		Model:          resp.Model,
		PromptSummary:  summary,
		ResultMarkdown: resp.Text,
		Messages: []ai.ChatMessage{
			{Role: "user", Content: userDisplay, CreatedAt: startedAt},
			{Role: "assistant", Content: resp.Text, Model: resp.Model, Steps: resp.Steps, CreatedAt: repliedAt},
		},
		InputTokens:  resp.InputTokens,
		OutputTokens: resp.OutputTokens,
	})
	if err != nil {
		log.Printf("保存 AI 诊断报告失败 (run=%s): %v", detail.Run.ID, err)
		_ = sse.Send(map[string]any{"type": "error", "error": "保存 AI 诊断报告失败"})
		return
	}
	_ = sse.Send(map[string]any{"type": "done", "analysis": saved})
}

func (s *Server) handleReplyAnalysisStream(w http.ResponseWriter, r *http.Request) {
	if !s.requireWorkbench(w) {
		return
	}
	if s.store == nil || s.db == nil {
		writeError(w, http.StatusServiceUnavailable, "AI 分析服务未初始化")
		return
	}
	cfg := s.store.GetAIConfig()
	if !cfg.Enabled || strings.TrimSpace(cfg.BaseURL) == "" || strings.TrimSpace(cfg.Model) == "" {
		writeError(w, http.StatusPreconditionRequired, "请先在「设置 → AI 接口」中填入 API Key 与模型")
		return
	}

	var body struct {
		Message string `json:"message"`
	}
	if !decodeJSON(w, r, 32<<10, &body) {
		return
	}
	msg := strings.TrimSpace(body.Message)
	if msg == "" {
		writeError(w, http.StatusBadRequest, "提问内容不能为空")
		return
	}
	if len([]rune(msg)) > 6000 {
		writeError(w, http.StatusBadRequest, "提问内容过长（上限 6000 字）")
		return
	}

	runID := r.PathValue("runId")
	analysisID := r.PathValue("analysisId")
	existing, err := ai.GetAnalysis(r.Context(), s.db, analysisID)
	if err != nil {
		if errors.Is(err, ai.ErrAnalysisNotFound) {
			writeError(w, http.StatusNotFound, "AI 诊断会话不存在")
			return
		}
		log.Printf("读取 AI 会话失败 (id=%s): %v", analysisID, err)
		writeError(w, http.StatusInternalServerError, "读取 AI 会话失败")
		return
	}
	if existing.RunID != runID {
		writeError(w, http.StatusNotFound, "AI 诊断会话不属于当前运行")
		return
	}

	detail, err := s.workbench.GetRunDetail(r.Context(), runID)
	if err != nil {
		if errors.Is(err, workflow.ErrNotFound) {
			writeError(w, http.StatusNotFound, "执行记录不存在")
			return
		}
		writeError(w, http.StatusInternalServerError, "读取执行记录失败")
		return
	}
	wf, err := s.workbench.GetWorkflow(r.Context(), detail.Run.WorkflowID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "读取工作流配置失败")
		return
	}

	sysPrompt, contextPrompt, _, promptErr := ai.BuildAnalysisPrompt(wf, detail, existing.ClusterID)
	if promptErr != nil {
		sysPrompt, contextPrompt, _, promptErr = ai.BuildAnalysisPrompt(wf, detail, "")
	}
	if promptErr != nil {
		sysPrompt = "你是资深的后端与容器运维排障专家。请使用简洁、准确的中文 Markdown 回答用户的排障追问。"
		contextPrompt = "工作流：" + logclean.Redact(wf.Name)
	}
	sysPrompt += "\n\n当前处于多轮排障对话中：请针对用户的具体追问直接给出精准、可执行的回答，无需重复首轮固定的小节标题；如需给出容器命令，仅使用标准 docker 命令（禁止输出 kubectl）。"

	fl, ok := initSSE(w)
	if !ok {
		return
	}
	if err := writeSSEEvent(w, fl, map[string]any{"type": "meta", "model": cfg.Model}); err != nil {
		return
	}

	userAt := time.Now().UTC().Format("2006-01-02T15:04:05.000000000Z")
	llmMsgs := buildFollowUpMessages(contextPrompt, existing.Messages, msg)
	sse, streamCtx := newSSEStreamWriter(r.Context(), w, fl)
	defer sse.Close()

	diagSrc, diagCaps := ai.NewLiveDiagnosticSource(s.mgr, s.workbench, wf.ServerID, wf.ID, detail.Run.ID)
	resp, streamErr := ai.RunDiagnosticStream(streamCtx, cfg, ai.CompletionRequest{
		System:   sysPrompt,
		Messages: llmMsgs,
	}, ai.DiagnosticOptions{
		Source:           diagSrc,
		Capabilities:     diagCaps,
		DefaultContainer: wf.ContainerName,
		OnToolCall: func(step ai.ToolStep) {
			_ = sse.Send(map[string]any{
				"type":   "tool_call",
				"callId": step.CallID,
				"tool":   step.Tool,
				"label":  step.Label,
			})
		},
		OnToolResult: func(step ai.ToolStep) {
			_ = sse.Send(map[string]any{
				"type":       "tool_result",
				"callId":     step.CallID,
				"tool":       step.Tool,
				"label":      step.Label,
				"ok":         step.OK,
				"summary":    step.Summary,
				"durationMs": step.DurationMs,
			})
		},
		OnDelta: func(delta string) error {
			return sse.Send(map[string]any{"type": "delta", "text": delta})
		},
	})
	repliedAt := time.Now().UTC().Format("2006-01-02T15:04:05.000000000Z")

	abortedByClient := sse.WriteFailed() || r.Context().Err() != nil || errors.Is(streamErr, context.Canceled)
	if abortedByClient {
		partial := appendStoppedNotice(resp.Text)
		if partial == "" {
			return
		}
		model := resp.Model
		if model == "" {
			model = cfg.Model
		}
		saveCtx, saveCancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
		defer saveCancel()
		if _, saveErr := ai.AppendAnalysisTurn(saveCtx, s.db, existing.ID, model, []ai.ChatMessage{
			{Role: "user", Content: logclean.Redact(msg), CreatedAt: userAt},
			{Role: "assistant", Content: partial, Model: model, Steps: resp.Steps, CreatedAt: repliedAt},
		}, resp.InputTokens, resp.OutputTokens); saveErr != nil {
			log.Printf("追加已停止的 AI 对话记录跳过 (id=%s): %v", existing.ID, saveErr)
		}
		return
	}

	if streamErr != nil {
		_ = sse.Send(map[string]any{"type": "error", "error": friendlyError(streamErr)})
		return
	}

	saveCtx, saveCancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
	defer saveCancel()
	updated, err := ai.AppendAnalysisTurn(saveCtx, s.db, existing.ID, resp.Model, []ai.ChatMessage{
		{Role: "user", Content: logclean.Redact(msg), CreatedAt: userAt},
		{Role: "assistant", Content: resp.Text, Model: resp.Model, Steps: resp.Steps, CreatedAt: repliedAt},
	}, resp.InputTokens, resp.OutputTokens)
	if err != nil {
		log.Printf("更新 AI 对话记录失败 (id=%s): %v", existing.ID, err)
		_ = sse.Send(map[string]any{"type": "error", "error": "保存对话回复失败"})
		return
	}
	_ = sse.Send(map[string]any{"type": "done", "analysis": updated})
}

func (s *Server) handleDiagnoseContainerLogsStream(w http.ResponseWriter, r *http.Request) {
	if s.store == nil {
		writeError(w, http.StatusServiceUnavailable, "配置存储未初始化")
		return
	}
	serverID := strings.TrimSpace(r.PathValue("id"))
	if serverID == "" || (serverID != docker.LocalServerID && !s.store.Exists(serverID)) {
		writeError(w, http.StatusNotFound, "主机不存在")
		return
	}
	cfg := s.store.GetAIConfig()
	if !cfg.Enabled || strings.TrimSpace(cfg.BaseURL) == "" || strings.TrimSpace(cfg.Model) == "" {
		writeError(w, http.StatusPreconditionRequired, "请先在「设置 → AI 接口」中填入 API Key 与模型")
		return
	}

	var body struct {
		ContainerName string           `json:"containerName"`
		Image         string           `json:"image"`
		Status        string           `json:"status"`
		FilterDesc    string           `json:"filterDesc"`
		Lines         []string         `json:"lines"`
		Messages      []ai.ChatMessage `json:"messages"`
		Question      string           `json:"question"`
	}
	if !decodeJSON(w, r, 512<<10, &body) {
		return
	}
	question := strings.TrimSpace(body.Question)
	if len([]rune(question)) > 6000 {
		writeError(w, http.StatusBadRequest, "提问内容过长（上限 6000 字）")
		return
	}
	if len(body.Messages) > 40 {
		body.Messages = body.Messages[len(body.Messages)-40:]
	}
	if len(body.Messages) > 0 && question == "" {
		writeError(w, http.StatusBadRequest, "追问内容不能为空")
		return
	}

	serverLabel := "远程 Linux SSH 主机"
	if serverID == docker.LocalServerID {
		serverLabel = "本机 Docker 引擎"
	}
	ctrName := strings.TrimSpace(body.ContainerName)
	if ctrName == "" {
		ctrName = strings.TrimSpace(r.PathValue("cid"))
	}

	sysPrompt, contextPrompt, stats, err := ai.BuildContainerLogsPrompt(ai.ContainerLogsInput{
		ServerLabel:     serverLabel,
		ContainerName:   ctrName,
		Image:           body.Image,
		Status:          body.Status,
		FilterDesc:      body.FilterDesc,
		Lines:           body.Lines,
		AllowEmptyLines: question != "" || len(body.Messages) > 0,
	})
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	var compReq ai.CompletionRequest
	if len(body.Messages) > 0 {
		sysPrompt += "\n\n当前处于多轮排障对话中：请针对用户的具体追问直接给出精准、可执行的回答，无需重复首轮固定的小节标题；如需给出容器命令，仅使用标准 docker 命令（禁止输出 kubectl）。"
		compReq = ai.CompletionRequest{
			System:   sysPrompt,
			Messages: buildFollowUpMessages(contextPrompt, body.Messages, question),
		}
	} else {
		userPrompt := contextPrompt
		if question != "" {
			userPrompt += "\n\n## 用户具体问题\n请结合以上脱敏实时日志直接回答：\n" + logclean.Redact(question)
		}
		compReq = ai.CompletionRequest{
			System: sysPrompt,
			User:   userPrompt,
		}
	}

	fl, ok := initSSE(w)
	if !ok {
		return
	}
	if err := writeSSEEvent(w, fl, map[string]any{
		"type":      "meta",
		"model":     cfg.Model,
		"lineCount": stats.LineCount,
		"errCount":  stats.ErrCount,
		"warnCount": stats.WarnCount,
	}); err != nil {
		return
	}

	sse, streamCtx := newSSEStreamWriter(r.Context(), w, fl)
	defer sse.Close()

	targetCtr := strings.TrimSpace(r.PathValue("cid"))
	if targetCtr == "" {
		targetCtr = ctrName
	}
	diagSrc, diagCaps := ai.NewLiveDiagnosticSource(s.mgr, s.workbench, serverID, "", "")
	resp, streamErr := ai.RunDiagnosticStream(streamCtx, cfg, compReq, ai.DiagnosticOptions{
		Source:           diagSrc,
		Capabilities:     diagCaps,
		DefaultContainer: targetCtr,
		OnToolCall: func(step ai.ToolStep) {
			_ = sse.Send(map[string]any{
				"type":   "tool_call",
				"callId": step.CallID,
				"tool":   step.Tool,
				"label":  step.Label,
			})
		},
		OnToolResult: func(step ai.ToolStep) {
			_ = sse.Send(map[string]any{
				"type":       "tool_result",
				"callId":     step.CallID,
				"tool":       step.Tool,
				"label":      step.Label,
				"ok":         step.OK,
				"summary":    step.Summary,
				"durationMs": step.DurationMs,
			})
		},
		OnDelta: func(delta string) error {
			return sse.Send(map[string]any{"type": "delta", "text": delta})
		},
	})
	if sse.WriteFailed() || r.Context().Err() != nil || errors.Is(streamErr, context.Canceled) {
		return
	}
	if streamErr != nil {
		_ = sse.Send(map[string]any{"type": "error", "error": friendlyError(streamErr)})
		return
	}

	_ = sse.Send(map[string]any{
		"type":  "done",
		"reply": resp.Text,
		"model": resp.Model,
		"steps": resp.Steps,
	})
}
