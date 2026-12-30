package ai

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"devdeck/internal/logclean"
	"devdeck/internal/store"
)

// ResolveStreamEndpoint 计算 OpenAI、Anthropic 或 Gemini 原生接口的 SSE 流式请求地址。
func ResolveStreamEndpoint(format, baseURL string, modelOpt ...string) (string, error) {
	ep, err := ResolveEndpoint(format, baseURL, modelOpt...)
	if err != nil {
		return "", err
	}
	if strings.ToLower(strings.TrimSpace(format)) != store.AIFormatGemini {
		return ep, nil
	}
	u, err := url.Parse(ep)
	if err != nil {
		return "", err
	}
	if loc := geminiModelSuffixRE.FindStringIndex(u.Path); loc != nil {
		u.Path = u.Path[:loc[0]] + ":streamGenerateContent"
	}
	if u.RawPath != "" {
		if loc := geminiModelSuffixRE.FindStringIndex(u.RawPath); loc != nil {
			u.RawPath = u.RawPath[:loc[0]] + ":streamGenerateContent"
		}
	}
	q := u.Query()
	q.Set("alt", "sse")
	u.RawQuery = q.Encode()
	return u.String(), nil
}

var activeStreamTransport atomic.Pointer[http.Transport]

var sharedStreamTransport = sync.OnceValue(func() http.RoundTripper {
	if base, ok := http.DefaultTransport.(*http.Transport); ok {
		cloned := base.Clone()
		cloned.ResponseHeaderTimeout = 0
		activeStreamTransport.Store(cloned)
		return cloned
	}
	return http.DefaultTransport
})

// CloseIdleConnections 关闭默认 HTTP 传输层与已初始化 AI 流式传输层的空闲长连接。
func CloseIdleConnections() {
	if ci, ok := http.DefaultTransport.(interface{ CloseIdleConnections() }); ok {
		ci.CloseIdleConnections()
	}
	if tr := activeStreamTransport.Load(); tr != nil {
		tr.CloseIdleConnections()
	}
}

func newStreamHTTPClient(timeoutSec int) *http.Client {
	baseClient := newHTTPClient(timeoutSec)
	return &http.Client{
		Transport:     sharedStreamTransport(),
		CheckRedirect: baseClient.CheckRedirect,
	}
}

type idleWatchdogReader struct {
	r       io.ReadCloser
	idleDur time.Duration
	onIdle  func()
	mu      sync.Mutex
	timer   *time.Timer
	closed  bool
}

func newIdleWatchdogReader(r io.ReadCloser, idleDur time.Duration, onIdle func()) *idleWatchdogReader {
	w := &idleWatchdogReader{
		r:       r,
		idleDur: idleDur,
		onIdle:  onIdle,
	}
	w.timer = time.AfterFunc(idleDur, onIdle)
	return w
}

func (w *idleWatchdogReader) resetTimer() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.closed && w.timer != nil {
		w.timer.Reset(w.idleDur)
	}
}

func (w *idleWatchdogReader) Read(p []byte) (int, error) {
	w.resetTimer()
	n, err := w.r.Read(p)
	if n > 0 {
		w.resetTimer()
	}
	return n, err
}

func (w *idleWatchdogReader) Close() error {
	w.mu.Lock()
	w.closed = true
	if w.timer != nil {
		w.timer.Stop()
	}
	w.mu.Unlock()
	return w.r.Close()
}

type sseAccumulator struct {
	buf          strings.Builder
	onDelta      func(string) error
	firstEmitted bool
}

func (a *sseAccumulator) emit(delta string) error {
	if delta == "" {
		return nil
	}
	if !a.firstEmitted {
		delta = strings.TrimLeft(delta, "\r\n")
		if delta == "" {
			return nil
		}
		a.firstEmitted = true
	}
	if a.buf.Len()+len(delta) > maxRespBytes {
		return errors.New("AI 响应体积超出 2MB 限制")
	}
	a.buf.WriteString(delta)
	if a.onDelta != nil {
		return a.onDelta(delta)
	}
	return nil
}

func (a *sseAccumulator) text() string {
	return a.buf.String()
}

func readSSEFrames(r io.Reader, onEvent func(eventType, data string) (done bool, err error)) error {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 64<<10), maxRespBytes)

	var (
		eventType string
		dataLines []string
	)
	flush := func() (bool, error) {
		if len(dataLines) == 0 {
			eventType = ""
			return false, nil
		}
		ev := eventType
		payload := strings.Join(dataLines, "\n")
		eventType = ""
		dataLines = dataLines[:0]
		return onEvent(ev, payload)
	}

	for scanner.Scan() {
		line := strings.TrimSuffix(scanner.Text(), "\r")
		if line == "" {
			done, err := flush()
			if err != nil || done {
				return err
			}
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		field, val, hasColon := strings.Cut(line, ":")
		if hasColon {
			val = strings.TrimPrefix(val, " ")
		}
		switch field {
		case "event":
			eventType = strings.TrimSpace(val)
		case "data":
			dataLines = append(dataLines, val)
		}
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	_, err := flush()
	return err
}

// CompleteStream 发送 SSE 流式补全请求，每收到一段增量文本立即回调 onDelta。
// 当 ctx 被取消或中途超时时，返回的 CompletionResponse.Text 仍保留已接收的前半段文本。
func CompleteStream(
	ctx context.Context,
	cfg store.AIConfig,
	req CompletionRequest,
	onDelta func(delta string) error,
) (CompletionResponse, error) {
	format := strings.ToLower(strings.TrimSpace(cfg.Format))
	model := strings.TrimSpace(cfg.Model)
	if model == "" {
		return CompletionResponse{}, errors.New("模型名称不能为空")
	}
	endpoint, err := ResolveStreamEndpoint(format, cfg.BaseURL, model)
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
	if format == store.AIFormatOpenAI || format == store.AIFormatAnthropic {
		if m, ok := payload.(map[string]any); ok {
			m["stream"] = true
		}
	}
	rawReq, err := json.Marshal(payload)
	if err != nil {
		return CompletionResponse{}, err
	}

	timeoutSec := cfg.TimeoutSec
	if timeoutSec <= 0 {
		timeoutSec = 90
	}
	idleDur := time.Duration(timeoutSec) * time.Second

	reqCtx, cancelReq := context.WithCancelCause(ctx)
	defer cancelReq(nil)

	httpReq, err := http.NewRequestWithContext(reqCtx, http.MethodPost, endpoint, bytes.NewReader(rawReq))
	if err != nil {
		return CompletionResponse{}, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "text/event-stream")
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
	headerTimer := time.AfterFunc(idleDur, func() {
		cancelReq(context.DeadlineExceeded)
	})
	resp, err := newStreamHTTPClient(timeoutSec).Do(httpReq)
	headerTimer.Stop()
	if err != nil {
		return CompletionResponse{}, wrapTransportErr(ctx, reqCtx, err, cfg.APIKey)
	}
	watchedBody := newIdleWatchdogReader(resp.Body, idleDur, func() {
		cancelReq(context.DeadlineExceeded)
	})
	defer watchedBody.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(watchedBody, maxErrBodyBytes))
		return CompletionResponse{}, sanitizeError(resp.StatusCode, body, cfg.APIKey)
	}

	// 兼容忽略 stream:true 直接返回 application/json 的上游网关。
	ct := strings.ToLower(resp.Header.Get("Content-Type"))
	if !strings.Contains(ct, "text/event-stream") {
		rawResp, readErr := io.ReadAll(io.LimitReader(watchedBody, maxRespBytes+1))
		latencyMs := time.Since(started).Milliseconds()
		if readErr != nil {
			return CompletionResponse{}, wrapTransportErr(ctx, reqCtx, readErr, cfg.APIKey)
		}
		if len(rawResp) > maxRespBytes {
			return CompletionResponse{}, errors.New("AI 响应体积超出 2MB 限制")
		}
		var parsed CompletionResponse
		switch format {
		case store.AIFormatAnthropic:
			parsed, err = parseAnthropicResponse(rawResp, model, latencyMs)
		case store.AIFormatGemini:
			parsed, err = parseGeminiResponse(rawResp, model, latencyMs)
		default:
			parsed, err = parseOpenAIResponse(rawResp, model, latencyMs)
		}
		if err != nil {
			return CompletionResponse{}, wrapTransportErr(ctx, reqCtx, err, cfg.APIKey)
		}
		if parsed.Text != "" && onDelta != nil {
			if dErr := onDelta(parsed.Text); dErr != nil {
				return parsed, dErr
			}
		}
		return parsed, nil
	}

	acc := &sseAccumulator{onDelta: onDelta}
	var out CompletionResponse
	switch format {
	case store.AIFormatAnthropic:
		out, err = streamAnthropicSSE(watchedBody, acc, model, cfg.APIKey)
	case store.AIFormatGemini:
		out, err = streamGeminiSSE(watchedBody, acc, model, cfg.APIKey)
	default:
		out, err = streamOpenAISSE(watchedBody, acc, model, cfg.APIKey)
	}
	out.LatencyMs = time.Since(started).Milliseconds()
	if err != nil {
		return out, wrapTransportErr(ctx, reqCtx, err, cfg.APIKey)
	}
	if strings.TrimSpace(out.Text) == "" {
		return out, errors.New("AI 未返回文本内容（推理模型可能耗尽了输出 Token，请调大最大输出 Token 至 4096 以上）")
	}
	return out, nil
}

func redactErrText(msg, apiKey string, maxRunes int) string {
	if apiKey != "" {
		msg = strings.ReplaceAll(msg, apiKey, "[已脱敏]")
	}
	return logclean.TruncateRunes(logclean.Redact(msg), maxRunes)
}

func wrapTransportErr(parentCtx, reqCtx context.Context, err error, apiKey string) error {
	if parentCtx.Err() != nil {
		return parentCtx.Err()
	}
	if cause := context.Cause(reqCtx); errors.Is(cause, context.DeadlineExceeded) {
		return fmt.Errorf("请求 AI 接口超时: %w", context.DeadlineExceeded)
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return fmt.Errorf("请求 AI 接口超时: %w", context.DeadlineExceeded)
	}
	if errors.Is(err, context.Canceled) {
		return context.Canceled
	}
	return errors.New(redactErrText(err.Error(), apiKey, 300))
}

func streamOpenAISSE(r io.Reader, acc *sseAccumulator, fallbackModel, apiKey string) (CompletionResponse, error) {
	resolvedModel := fallbackModel
	var inTok, outTok int
	var finishReason string
	var refusal string

	err := readSSEFrames(r, func(_, data string) (bool, error) {
		trimmed := strings.TrimSpace(data)
		if trimmed == "" {
			return false, nil
		}
		if trimmed == "[DONE]" {
			return true, nil
		}
		var chunk struct {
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
				Delta        struct {
					Content string `json:"content"`
					Refusal string `json:"refusal"`
				} `json:"delta"`
			} `json:"choices"`
			Usage *struct {
				PromptTokens     int `json:"prompt_tokens"`
				CompletionTokens int `json:"completion_tokens"`
			} `json:"usage"`
		}
		if uErr := json.Unmarshal([]byte(trimmed), &chunk); uErr != nil {
			return false, fmt.Errorf("解析 OpenAI SSE 响应失败: %w", uErr)
		}
		if chunk.Error != nil && strings.TrimSpace(chunk.Error.Message) != "" {
			return false, fmt.Errorf("AI 接口返回错误: %s", redactErrText(chunk.Error.Message, apiKey, 300))
		}
		if chunk.BaseResp != nil && chunk.BaseResp.StatusCode != 0 {
			return false, fmt.Errorf("AI 接口返回错误 (%d): %s", chunk.BaseResp.StatusCode, redactErrText(chunk.BaseResp.StatusMsg, apiKey, 300))
		}
		if chunk.Model != "" {
			resolvedModel = chunk.Model
		}
		if chunk.Usage != nil {
			if chunk.Usage.PromptTokens > 0 {
				inTok = chunk.Usage.PromptTokens
			}
			if chunk.Usage.CompletionTokens > 0 {
				outTok = chunk.Usage.CompletionTokens
			}
		}
		if len(chunk.Choices) > 0 {
			c := chunk.Choices[0]
			if c.Delta.Content != "" {
				if eErr := acc.emit(c.Delta.Content); eErr != nil {
					return false, eErr
				}
			}
			if c.Delta.Refusal != "" {
				refusal += c.Delta.Refusal
			}
			if c.FinishReason != "" {
				finishReason = c.FinishReason
			}
		}
		return false, nil
	})

	if err == nil {
		hasText := strings.TrimSpace(acc.text()) != ""
		if finishReason == "content_filter" || strings.TrimSpace(refusal) != "" {
			if !hasText {
				if strings.TrimSpace(refusal) != "" {
					err = fmt.Errorf("AI 拒绝了本次请求: %s", redactErrText(refusal, apiKey, 240))
				} else {
					err = errors.New("AI 响应被内容安全策略拦截（content_filter）")
				}
			} else {
				err = acc.emit("\n\n> 提示：输出可能因内容安全策略被截断。")
			}
		} else if finishReason == "length" && hasText {
			err = acc.emit(truncationNotice)
		}
	}

	return CompletionResponse{
		Text:         acc.text(),
		Model:        resolvedModel,
		InputTokens:  inTok,
		OutputTokens: outTok,
	}, err
}

func streamAnthropicSSE(r io.Reader, acc *sseAccumulator, fallbackModel, apiKey string) (CompletionResponse, error) {
	resolvedModel := fallbackModel
	var inTok, outTok int
	var stopReason string

	err := readSSEFrames(r, func(eventType, data string) (bool, error) {
		trimmed := strings.TrimSpace(data)
		if trimmed == "" || trimmed == "[DONE]" {
			return trimmed == "[DONE]", nil
		}
		var frame struct {
			Type    string `json:"type"`
			Message struct {
				Model string `json:"model"`
				Usage struct {
					InputTokens  int `json:"input_tokens"`
					OutputTokens int `json:"output_tokens"`
				} `json:"usage"`
			} `json:"message"`
			ContentBlock struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content_block"`
			Delta struct {
				Type       string `json:"type"`
				Text       string `json:"text"`
				StopReason string `json:"stop_reason"`
			} `json:"delta"`
			Usage struct {
				InputTokens  int `json:"input_tokens"`
				OutputTokens int `json:"output_tokens"`
			} `json:"usage"`
			Error *struct {
				Type    string `json:"type"`
				Message string `json:"message"`
			} `json:"error"`
		}
		if uErr := json.Unmarshal([]byte(trimmed), &frame); uErr != nil {
			return false, fmt.Errorf("解析 Anthropic SSE 响应失败: %w", uErr)
		}
		typ := frame.Type
		if typ == "" {
			typ = eventType
		}
		switch typ {
		case "ping":
			return false, nil
		case "error":
			msg := "Anthropic 流式接口异常"
			if frame.Error != nil && strings.TrimSpace(frame.Error.Message) != "" {
				msg = frame.Error.Message
			}
			return false, fmt.Errorf("AI 接口返回错误: %s", redactErrText(msg, apiKey, 300))
		case "message_start":
			if frame.Message.Model != "" {
				resolvedModel = frame.Message.Model
			}
			if frame.Message.Usage.InputTokens > 0 {
				inTok = frame.Message.Usage.InputTokens
			}
			if frame.Message.Usage.OutputTokens > 0 {
				outTok = frame.Message.Usage.OutputTokens
			}
		case "content_block_start":
			if frame.ContentBlock.Type == "text" && frame.ContentBlock.Text != "" {
				if eErr := acc.emit(frame.ContentBlock.Text); eErr != nil {
					return false, eErr
				}
			}
		case "content_block_delta":
			if (frame.Delta.Type == "text_delta" || frame.Delta.Type == "") && frame.Delta.Text != "" {
				if eErr := acc.emit(frame.Delta.Text); eErr != nil {
					return false, eErr
				}
			}
		case "message_delta":
			if frame.Delta.StopReason != "" {
				stopReason = frame.Delta.StopReason
			}
			if frame.Usage.InputTokens > 0 {
				inTok = frame.Usage.InputTokens
			}
			if frame.Usage.OutputTokens > 0 {
				outTok = frame.Usage.OutputTokens
			}
		case "message_stop":
			return true, nil
		}
		return false, nil
	})

	if err == nil {
		hasText := strings.TrimSpace(acc.text()) != ""
		if stopReason == "refusal" {
			if !hasText {
				err = errors.New("Anthropic 拒绝了本次请求（refusal）")
			} else {
				err = acc.emit("\n\n> 提示：模型触发拒答策略（refusal），输出可能不完整。")
			}
		} else if stopReason == "max_tokens" && hasText {
			err = acc.emit(truncationNotice)
		}
	}

	return CompletionResponse{
		Text:         acc.text(),
		Model:        resolvedModel,
		InputTokens:  inTok,
		OutputTokens: outTok,
	}, err
}

func streamGeminiSSE(r io.Reader, acc *sseAccumulator, fallbackModel, apiKey string) (CompletionResponse, error) {
	resolvedModel := fallbackModel
	var inTok, outTok int
	var finishReason string
	var blockReason string

	err := readSSEFrames(r, func(_, data string) (bool, error) {
		trimmed := strings.TrimSpace(data)
		if trimmed == "" || trimmed == "[DONE]" {
			return trimmed == "[DONE]", nil
		}
		var frame struct {
			ModelVersion string `json:"modelVersion"`
			Error        *struct {
				Message string `json:"message"`
			} `json:"error"`
			Candidates []struct {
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
		if uErr := json.Unmarshal([]byte(trimmed), &frame); uErr != nil {
			return false, fmt.Errorf("解析 Gemini SSE 响应失败: %w", uErr)
		}
		if frame.Error != nil && strings.TrimSpace(frame.Error.Message) != "" {
			return false, fmt.Errorf("Gemini 接口返回错误: %s", redactErrText(frame.Error.Message, apiKey, 300))
		}
		if frame.ModelVersion != "" {
			resolvedModel = frame.ModelVersion
		}
		if frame.PromptFeedback.BlockReason != "" {
			blockReason = frame.PromptFeedback.BlockReason
		}
		if frame.UsageMetadata.PromptTokenCount > 0 {
			inTok = frame.UsageMetadata.PromptTokenCount
		}
		if totOut := frame.UsageMetadata.CandidatesTokenCount + frame.UsageMetadata.ThoughtsTokenCount; totOut > 0 {
			outTok = totOut
		}
		if len(frame.Candidates) > 0 {
			cand := frame.Candidates[0]
			for _, p := range cand.Content.Parts {
				if !p.Thought && p.Text != "" {
					if eErr := acc.emit(p.Text); eErr != nil {
						return false, eErr
					}
				}
			}
			if cand.FinishReason != "" {
				finishReason = cand.FinishReason
			}
		}
		return false, nil
	})

	if err == nil {
		hasText := strings.TrimSpace(acc.text()) != ""
		if !hasText {
			if blockReason != "" {
				err = fmt.Errorf("Gemini 拦截了本次请求（blockReason=%s）", blockReason)
			} else if finishReason != "" && finishReason != "STOP" {
				err = fmt.Errorf("Gemini 未返回文本内容（finishReason=%s）", finishReason)
			}
		} else if finishReason == "MAX_TOKENS" {
			err = acc.emit(truncationNotice)
		} else if finishReason == "SAFETY" || finishReason == "RECITATION" || finishReason == "PROHIBITED_CONTENT" || finishReason == "BLOCKLIST" || finishReason == "SPII" {
			err = acc.emit(fmt.Sprintf("\n\n> 提示：输出因 %s 提前终止。", finishReason))
		}
	}

	return CompletionResponse{
		Text:         acc.text(),
		Model:        resolvedModel,
		InputTokens:  inTok,
		OutputTokens: outTok,
	}, err
}
