// Package ai 提供多格式 LLM 客户端（OpenAI、Anthropic Messages 与 Google Gemini 原生）、
// 预设目录、纵深防御式提示词脱敏以及基于 SQLite 的分析历史持久化。
package ai

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"devdeck/internal/logclean"
	"devdeck/internal/store"
)

const (
	anthropicVersion = "2023-06-01"
	maxRespBytes     = 2 << 20
	maxErrBodyBytes  = 16 << 10
	truncationNotice = "\n\n*（提示：回答已达到最大输出 Token 上限，可在「设置 → AI 接口」中调大后重试。）*"
)

var (
	apiVersionSuffixRE  = regexp.MustCompile(`/v\d+$`)
	openaiReasoningRE   = regexp.MustCompile(`^(?:o\d|gpt-5|gpt-6)`)
	geminiModelSuffixRE = regexp.MustCompile(`(?i):generatecontent$`)
)

// ToolStep 记录 Eino ReAct 诊断智能体在单轮回答前自动执行的只读取证工具步骤摘要（不含原始敏感载荷）。
type ToolStep struct {
	CallID     string `json:"callId,omitempty"`
	Tool       string `json:"tool"`
	Label      string `json:"label"`
	Summary    string `json:"summary,omitempty"`
	OK         bool   `json:"ok"`
	DurationMs int64  `json:"durationMs,omitempty"`
}

// ChatMessage 表示 AI 诊断会话中的单轮对话消息。
type ChatMessage struct {
	Role      string     `json:"role"`
	Content   string     `json:"content"`
	Model     string     `json:"model,omitempty"`
	Steps     []ToolStep `json:"steps,omitempty"`
	CreatedAt string     `json:"createdAt,omitempty"`
}

// CompletionRequest 保存发送给已配置模型服务的系统提示词与单轮或多轮消息。
type CompletionRequest struct {
	System    string
	User      string
	Messages  []ChatMessage
	MaxTokens int
}

// CompletionResponse 返回提取的助手文本及 Token 元数据。
type CompletionResponse struct {
	Text         string     `json:"reply"`
	Model        string     `json:"model"`
	Steps        []ToolStep `json:"steps,omitempty"`
	InputTokens  int        `json:"inputTokens"`
	OutputTokens int        `json:"outputTokens"`
	LatencyMs    int64      `json:"latencyMs"`
}

func isOpenAIReasoningModel(model string) bool {
	m := strings.ToLower(strings.TrimSpace(model))
	// 兼容网关透传形式，例如 openai/o4-mini。
	if idx := strings.LastIndex(m, "/"); idx >= 0 {
		m = m[idx+1:]
	}
	return openaiReasoningRE.MatchString(m)
}

// ResolveEndpoint 计算 OpenAI、Anthropic 或 Gemini 原生接口的最终 POST URL。
func ResolveEndpoint(format, baseURL string, modelOpt ...string) (string, error) {
	raw := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if raw == "" {
		return "", errors.New("Base URL 不能为空")
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", errors.New("Base URL 必须是有效的 http:// 或 https:// 地址")
	}
	if u.User != nil {
		return "", errors.New("Base URL 不允许包含用户名或密码")
	}
	u.Path = strings.TrimRight(u.Path, "/")
	if u.RawPath != "" {
		u.RawPath = strings.TrimRight(u.RawPath, "/")
	}
	lowerPath := strings.ToLower(u.Path)
	rawBase := u.EscapedPath()
	setPath := func(suffix string) {
		u.Path += suffix
		if u.RawPath != "" {
			u.RawPath = rawBase + suffix
		}
	}
	switch strings.ToLower(strings.TrimSpace(format)) {
	case store.AIFormatAnthropic:
		if strings.HasSuffix(lowerPath, "/v1/messages") || strings.HasSuffix(lowerPath, "/messages") {
			// 已是完整 Messages 地址。
		} else if strings.HasSuffix(lowerPath, "/v1") {
			setPath("/messages")
		} else {
			setPath("/v1/messages")
		}
	case store.AIFormatOpenAI:
		if strings.HasSuffix(lowerPath, "/chat/completions") {
			// 已是完整补全地址。
		} else if apiVersionSuffixRE.MatchString(lowerPath) {
			setPath("/chat/completions")
		} else {
			setPath("/v1/chat/completions")
		}
	case store.AIFormatGemini:
		if !geminiModelSuffixRE.MatchString(lowerPath) {
			model := ""
			if len(modelOpt) > 0 {
				model = strings.TrimSpace(modelOpt[0])
			}
			var escaped string
			if model == "" {
				model = "{model}"
				escaped = "{model}"
			} else {
				model = strings.TrimPrefix(model, "models/")
				escaped = url.PathEscape(model)
			}
			prefix := "/v1beta/models/"
			if strings.HasSuffix(lowerPath, "/models") {
				prefix = "/"
			} else if strings.HasSuffix(lowerPath, "/v1beta") || strings.HasSuffix(lowerPath, "/v1alpha") || strings.HasSuffix(lowerPath, "/v1") {
				prefix = "/models/"
			}
			// 同步设置 Path 与 RawPath，避免 u.String() 对百分号做二次转义。
			u.Path = u.Path + prefix + model + ":generateContent"
			u.RawPath = rawBase + prefix + escaped + ":generateContent"
		}
	default:
		return "", fmt.Errorf("不支持的 API 格式: %s", format)
	}
	return u.String(), nil
}

func newHTTPClient(timeoutSec int) *http.Client {
	if timeoutSec <= 0 {
		timeoutSec = 90
	}
	return &http.Client{
		Timeout: time.Duration(timeoutSec) * time.Second,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return errors.New("重定向次数过多")
			}
			if len(via) == 0 {
				return nil
			}
			prev := via[len(via)-1]
			// 禁止 HTTPS 降级为 HTTP，避免凭据与正文在明文链路泄露。
			if strings.EqualFold(prev.URL.Scheme, "https") && strings.EqualFold(req.URL.Scheme, "http") {
				return errors.New("已拒绝不安全的 HTTPS 到 HTTP 重定向")
			}
			// 跨 Host 或协议变化时剥离所有认证头。
			if !strings.EqualFold(req.URL.Host, prev.URL.Host) || !strings.EqualFold(req.URL.Scheme, prev.URL.Scheme) {
				req.Header.Del("Authorization")
				req.Header.Del("x-api-key")
				req.Header.Del("x-goog-api-key")
			}
			return nil
		},
	}
}

func sanitizeError(status int, body []byte, apiKey string) error {
	msg := strings.TrimSpace(string(body))
	var parsed struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
		Message string `json:"message"`
	}
	if json.Unmarshal(body, &parsed) == nil {
		if m := strings.TrimSpace(parsed.Error.Message); m != "" {
			msg = m
		} else if m := strings.TrimSpace(parsed.Message); m != "" {
			msg = m
		}
	}
	if apiKey != "" {
		msg = strings.ReplaceAll(msg, apiKey, "[已脱敏]")
	}
	msg = logclean.Redact(msg)
	msg = logclean.TruncateRunes(msg, 400)
	if msg == "" {
		return fmt.Errorf("AI 接口返回 HTTP %d", status)
	}
	return fmt.Errorf("AI 接口返回 HTTP %d: %s", status, msg)
}

func buildPayload(format, model string, maxTokens int, req CompletionRequest) (any, error) {
	turns := req.Messages
	if len(turns) == 0 {
		turns = []ChatMessage{{Role: "user", Content: req.User}}
	}
	switch format {
	case store.AIFormatAnthropic:
		msgs := make([]map[string]string, 0, len(turns))
		for _, t := range turns {
			role := "user"
			if t.Role == "assistant" {
				role = "assistant"
			}
			msgs = append(msgs, map[string]string{"role": role, "content": t.Content})
		}
		body := map[string]any{
			"model":      model,
			"max_tokens": maxTokens,
			"messages":   msgs,
		}
		if strings.TrimSpace(req.System) != "" {
			body["system"] = req.System
		}
		return body, nil
	case store.AIFormatOpenAI:
		msgs := make([]map[string]string, 0, len(turns)+1)
		if strings.TrimSpace(req.System) != "" {
			msgs = append(msgs, map[string]string{"role": "system", "content": req.System})
		}
		for _, t := range turns {
			role := "user"
			if t.Role == "assistant" {
				role = "assistant"
			}
			msgs = append(msgs, map[string]string{"role": role, "content": t.Content})
		}
		body := map[string]any{
			"model":    model,
			"messages": msgs,
		}
		// OpenAI o 系列及 GPT-5/6 推理模型要求使用 max_completion_tokens。
		if isOpenAIReasoningModel(model) {
			body["max_completion_tokens"] = maxTokens
		} else {
			body["max_tokens"] = maxTokens
		}
		return body, nil
	case store.AIFormatGemini:
		contents := make([]map[string]any, 0, len(turns))
		for _, t := range turns {
			role := "user"
			if t.Role == "assistant" {
				role = "model"
			}
			contents = append(contents, map[string]any{
				"role":  role,
				"parts": []map[string]string{{"text": t.Content}},
			})
		}
		body := map[string]any{
			"contents": contents,
			"generationConfig": map[string]any{
				"maxOutputTokens": maxTokens,
			},
		}
		if strings.TrimSpace(req.System) != "" {
			body["systemInstruction"] = map[string]any{
				"parts": []map[string]string{{"text": req.System}},
			}
		}
		return body, nil
	default:
		return nil, fmt.Errorf("不支持的 API 格式: %s", format)
	}
}

// Complete 使用 cfg 发送单次非流式补全请求。
func Complete(ctx context.Context, cfg store.AIConfig, req CompletionRequest) (CompletionResponse, error) {
	format := strings.ToLower(strings.TrimSpace(cfg.Format))
	model := strings.TrimSpace(cfg.Model)
	if model == "" {
		return CompletionResponse{}, errors.New("模型名称不能为空")
	}
	endpoint, err := ResolveEndpoint(format, cfg.BaseURL, model)
	if err != nil {
		return CompletionResponse{}, err
	}
	maxTokens := req.MaxTokens
	if maxTokens <= 0 {
		maxTokens = cfg.MaxTokens
	}
	if maxTokens <= 0 {
		maxTokens = 4096
	}

	payload, err := buildPayload(format, model, maxTokens, req)
	if err != nil {
		return CompletionResponse{}, err
	}
	rawReq, err := json.Marshal(payload)
	if err != nil {
		return CompletionResponse{}, err
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(rawReq))
	if err != nil {
		return CompletionResponse{}, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	switch format {
	case store.AIFormatAnthropic:
		httpReq.Header.Set("anthropic-version", anthropicVersion)
		if cfg.APIKey != "" {
			httpReq.Header.Set("x-api-key", cfg.APIKey)
		}
	case store.AIFormatGemini:
		if cfg.APIKey != "" {
			httpReq.Header.Set("x-goog-api-key", cfg.APIKey)
		}
	default:
		if cfg.APIKey != "" {
			httpReq.Header.Set("Authorization", "Bearer "+cfg.APIKey)
		}
	}

	started := time.Now()
	resp, err := newHTTPClient(cfg.TimeoutSec).Do(httpReq)
	latencyMs := time.Since(started).Milliseconds()
	if err != nil {
		errMsg := err.Error()
		if cfg.APIKey != "" {
			errMsg = strings.ReplaceAll(errMsg, cfg.APIKey, "[已脱敏]")
		}
		errMsg = logclean.TruncateRunes(logclean.Redact(errMsg), 300)
		if errors.Is(err, context.DeadlineExceeded) {
			return CompletionResponse{}, fmt.Errorf("请求 AI 接口超时（%s）: %w", errMsg, context.DeadlineExceeded)
		}
		if errors.Is(err, context.Canceled) {
			return CompletionResponse{}, fmt.Errorf("AI 请求已取消（%s）: %w", errMsg, context.Canceled)
		}
		return CompletionResponse{}, fmt.Errorf("请求 AI 接口失败: %s", errMsg)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrBodyBytes))
		return CompletionResponse{}, sanitizeError(resp.StatusCode, body, cfg.APIKey)
	}

	rawResp, err := io.ReadAll(io.LimitReader(resp.Body, maxRespBytes+1))
	if err != nil {
		return CompletionResponse{}, fmt.Errorf("读取 AI 响应失败: %w", err)
	}
	if len(rawResp) > maxRespBytes {
		return CompletionResponse{}, errors.New("AI 响应体积超出 2MB 限制")
	}

	switch format {
	case store.AIFormatAnthropic:
		return parseAnthropicResponse(rawResp, model, latencyMs)
	case store.AIFormatGemini:
		return parseGeminiResponse(rawResp, model, latencyMs)
	default:
		return parseOpenAIResponse(rawResp, model, latencyMs)
	}
}

func parseAnthropicResponse(raw []byte, fallbackModel string, latencyMs int64) (CompletionResponse, error) {
	var parsed struct {
		Model      string `json:"model"`
		StopReason string `json:"stop_reason"`
		Content    []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		Usage struct {
			InputTokens  int `json:"input_tokens"`
			OutputTokens int `json:"output_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return CompletionResponse{}, fmt.Errorf("解析 Anthropic 响应失败: %w", err)
	}
	var parts []string
	for _, blk := range parsed.Content {
		if blk.Type == "text" && strings.TrimSpace(blk.Text) != "" {
			parts = append(parts, strings.TrimSpace(blk.Text))
		}
	}
	text := strings.Join(parts, "\n\n")
	if parsed.StopReason == "refusal" {
		if text == "" {
			return CompletionResponse{}, errors.New("Anthropic 拒绝了本次请求（refusal）")
		}
		text += "\n\n> 提示：模型触发拒答策略（refusal），输出可能不完整。"
	}
	if text == "" {
		return CompletionResponse{}, errors.New("AI 未返回文本内容（推理模型可能耗尽了输出 Token，请调大最大输出 Token 至 4096 以上）")
	}
	if parsed.StopReason == "max_tokens" {
		text += truncationNotice
	}
	model := parsed.Model
	if model == "" {
		model = fallbackModel
	}
	return CompletionResponse{
		Text:         text,
		Model:        model,
		InputTokens:  parsed.Usage.InputTokens,
		OutputTokens: parsed.Usage.OutputTokens,
		LatencyMs:    latencyMs,
	}, nil
}

func parseOpenAIResponse(raw []byte, fallbackModel string, latencyMs int64) (CompletionResponse, error) {
	var parsed struct {
		Model string `json:"model"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
		BaseResp *struct {
			StatusCode int    `json:"status_code"`
			StatusMsg  string `json:"status_msg"`
		} `json:"base_resp"`
		Choices []struct {
			FinishReason string `json:"finish_reason"`
			Message      struct {
				Content json.RawMessage `json:"content"`
				Refusal string          `json:"refusal"`
			} `json:"message"`
		} `json:"choices"`
		Usage struct {
			PromptTokens     int `json:"prompt_tokens"`
			CompletionTokens int `json:"completion_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return CompletionResponse{}, fmt.Errorf("解析 OpenAI 兼容响应失败: %w", err)
	}
	if parsed.Error != nil && strings.TrimSpace(parsed.Error.Message) != "" {
		return CompletionResponse{}, fmt.Errorf("AI 接口返回错误: %s", logclean.TruncateRunes(logclean.Redact(parsed.Error.Message), 300))
	}
	if parsed.BaseResp != nil && parsed.BaseResp.StatusCode != 0 {
		return CompletionResponse{}, fmt.Errorf("AI 接口返回错误 (%d): %s", parsed.BaseResp.StatusCode, logclean.TruncateRunes(logclean.Redact(parsed.BaseResp.StatusMsg), 300))
	}
	if len(parsed.Choices) == 0 {
		return CompletionResponse{}, errors.New("AI 响应中缺少 choices")
	}
	text := ""
	if rawContent := bytes.TrimSpace(parsed.Choices[0].Message.Content); len(rawContent) > 0 && !bytes.Equal(rawContent, []byte("null")) {
		var str string
		if err := json.Unmarshal(rawContent, &str); err == nil {
			text = strings.TrimSpace(str)
		} else {
			var blocks []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			}
			if err := json.Unmarshal(rawContent, &blocks); err == nil {
				var joined []string
				for _, b := range blocks {
					if (b.Type == "" || b.Type == "text") && strings.TrimSpace(b.Text) != "" {
						joined = append(joined, strings.TrimSpace(b.Text))
					}
				}
				text = strings.Join(joined, "\n\n")
			}
		}
	}
	if parsed.Choices[0].FinishReason == "content_filter" || strings.TrimSpace(parsed.Choices[0].Message.Refusal) != "" {
		if text == "" {
			if r := strings.TrimSpace(parsed.Choices[0].Message.Refusal); r != "" {
				return CompletionResponse{}, fmt.Errorf("AI 拒绝了本次请求: %s", logclean.TruncateRunes(logclean.Redact(r), 240))
			}
			return CompletionResponse{}, errors.New("AI 响应被内容安全策略拦截（content_filter）")
		}
		text += "\n\n> 提示：输出可能因内容安全策略被截断。"
	}
	if text == "" {
		return CompletionResponse{}, errors.New("AI 未返回文本内容（推理模型可能耗尽了输出 Token，请调大最大输出 Token 至 4096 以上）")
	}
	if parsed.Choices[0].FinishReason == "length" {
		text += truncationNotice
	}
	model := parsed.Model
	if model == "" {
		model = fallbackModel
	}
	return CompletionResponse{
		Text:         text,
		Model:        model,
		InputTokens:  parsed.Usage.PromptTokens,
		OutputTokens: parsed.Usage.CompletionTokens,
		LatencyMs:    latencyMs,
	}, nil
}

func parseGeminiResponse(raw []byte, fallbackModel string, latencyMs int64) (CompletionResponse, error) {
	var parsed struct {
		ModelVersion string `json:"modelVersion"`
		Candidates   []struct {
			FinishReason string `json:"finishReason"`
			Content      struct {
				Parts []struct {
					Text    string `json:"text"`
					Thought bool   `json:"thought"`
				} `json:"parts"`
			} `json:"content"`
		} `json:"candidates"`
		PromptFeedback struct {
			BlockReason string `json:"blockReason"`
		} `json:"promptFeedback"`
		UsageMetadata struct {
			PromptTokenCount     int `json:"promptTokenCount"`
			CandidatesTokenCount int `json:"candidatesTokenCount"`
			ThoughtsTokenCount   int `json:"thoughtsTokenCount"`
		} `json:"usageMetadata"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return CompletionResponse{}, fmt.Errorf("解析 Gemini 响应失败: %w", err)
	}
	if len(parsed.Candidates) == 0 {
		if r := strings.TrimSpace(parsed.PromptFeedback.BlockReason); r != "" {
			return CompletionResponse{}, fmt.Errorf("Gemini 拦截了本次请求（blockReason=%s）", r)
		}
		return CompletionResponse{}, errors.New("Gemini 响应中缺少 candidates")
	}
	cand := parsed.Candidates[0]
	var parts []string
	for _, p := range cand.Content.Parts {
		if !p.Thought && strings.TrimSpace(p.Text) != "" {
			parts = append(parts, strings.TrimSpace(p.Text))
		}
	}
	text := strings.Join(parts, "\n\n")
	if text == "" {
		if cand.FinishReason != "" && cand.FinishReason != "STOP" {
			return CompletionResponse{}, fmt.Errorf("Gemini 未返回文本内容（finishReason=%s）", cand.FinishReason)
		}
		return CompletionResponse{}, errors.New("Gemini 未返回文本内容（可能触发安全拦截或思考耗尽了输出 Token）")
	}
	if cand.FinishReason == "MAX_TOKENS" {
		text += truncationNotice
	} else if cand.FinishReason == "SAFETY" || cand.FinishReason == "RECITATION" || cand.FinishReason == "PROHIBITED_CONTENT" || cand.FinishReason == "BLOCKLIST" || cand.FinishReason == "SPII" {
		text += fmt.Sprintf("\n\n> 提示：输出因 %s 提前终止。", cand.FinishReason)
	}
	model := parsed.ModelVersion
	if model == "" {
		model = fallbackModel
	}
	return CompletionResponse{
		Text:         text,
		Model:        model,
		InputTokens:  parsed.UsageMetadata.PromptTokenCount,
		OutputTokens: parsed.UsageMetadata.CandidatesTokenCount + parsed.UsageMetadata.ThoughtsTokenCount,
		LatencyMs:    latencyMs,
	}, nil
}

// TestConnection 执行最小探测调用以验证 URL、格式、模型与凭据。
func TestConnection(ctx context.Context, cfg store.AIConfig) (CompletionResponse, error) {
	// 推理模型可能先消耗数百个隐藏思考 Token，给连通性探测留足余量避免误判空回复。
	probeMax := max(cfg.MaxTokens, 2048)
	return Complete(ctx, cfg, CompletionRequest{
		System:    "你是接口连通性探测助手。",
		User:      "请只回复：OK",
		MaxTokens: probeMax,
	})
}
