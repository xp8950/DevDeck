package ai

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"devdeck/internal/store"

	"github.com/cloudwego/eino/callbacks"
	"github.com/cloudwego/eino/components/model"
	"github.com/cloudwego/eino/compose"
	"github.com/cloudwego/eino/flow/agent"
	"github.com/cloudwego/eino/flow/agent/react"
	"github.com/cloudwego/eino/schema"
	cbtemplate "github.com/cloudwego/eino/utils/callbacks"
)

const agentToolGuidePrompt = "\n\n## 只读自动取证工具使用准则\n" +
	"- 你已接入当前环境的只读脱敏诊断工具。若上下文中的日志片段、其余聚类、容器退出码/OOM/资源水位、宿主机磁盘端口或近期 Git 快照不足以得出确定结论，请**优先调用相应只读工具补齐证据**，不要在未查证前要求用户手工敲命令补充本可通过工具直接读取的信息。\n" +
	"- 如需调用工具，请直接发起 tool_calls（最多连续取证 2-3 轮），待证据收集完毕后再一次性输出结构清晰、简洁准确的中文 Markdown 诊断结论。"

// DiagnosticOptions 配置基于 CloudWeGo Eino ReAct 智能体的流式诊断参数与事件钩子。
type DiagnosticOptions struct {
	Source           DiagnosticSource
	Capabilities     LiveSourceCapabilities
	DefaultContainer string
	OnToolCall       func(step ToolStep)
	OnToolResult     func(step ToolStep)
	OnDelta          func(delta string) error
}

func toEinoMessages(req CompletionRequest, withToolGuide bool) []*schema.Message {
	var out []*schema.Message
	sys := strings.TrimSpace(req.System)
	if sys != "" {
		if withToolGuide {
			sys += agentToolGuidePrompt
		}
		out = append(out, schema.SystemMessage(sys))
	}
	if len(req.Messages) > 0 {
		for _, m := range req.Messages {
			content := strings.TrimSpace(m.Content)
			if content == "" {
				continue
			}
			switch strings.ToLower(strings.TrimSpace(m.Role)) {
			case "assistant":
				out = append(out, schema.AssistantMessage(content, nil))
			case "system":
				out = append(out, schema.SystemMessage(content))
			default:
				out = append(out, schema.UserMessage(content))
			}
		}
		return out
	}
	if strings.TrimSpace(req.User) != "" {
		out = append(out, schema.UserMessage(req.User))
	}
	return out
}

// normalizeToolArguments 归一化模型流式工具调用参数。
// eino-ext/claude 在流式解析 tool_use 时会将 "{}" 剥离为空串 ""，导致无参或全默认参数工具反序列化失败。
func normalizeToolArguments(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" || s == "null" {
		return "{}"
	}
	if json.Valid([]byte(s)) {
		// 兼容部分模型把 JSON 对象二次编码成 JSON 字符串（如 "{\"container\":\"app\"}"）。
		if s[0] == '"' {
			var unwrapped string
			if err := json.Unmarshal([]byte(s), &unwrapped); err == nil {
				u := strings.TrimSpace(unwrapped)
				if u == "" || u == "null" {
					return "{}"
				}
				if strings.HasPrefix(u, "{") && json.Valid([]byte(u)) {
					return u
				}
			}
		}
		return s
	}
	// 兼容流式分片拼接出多个空对象（如 "{}{}"）的情况。
	compact := strings.NewReplacer(" ", "", "\t", "", "\r", "", "\n", "").Replace(s)
	if compact != "" && strings.ReplaceAll(compact, "{}", "") == "" {
		return "{}"
	}
	return s
}

func makeStreamToolCallChecker(format, modelName, baseURL string) func(ctx context.Context, sr *schema.StreamReader[*schema.Message]) (bool, error) {
	lowerModel := strings.ToLower(strings.TrimSpace(modelName))
	lowerURL := strings.ToLower(strings.TrimSpace(baseURL))
	bufferPreamble := strings.EqualFold(strings.TrimSpace(format), store.AIFormatAnthropic) ||
		strings.Contains(lowerModel, "claude") ||
		strings.Contains(lowerModel, "anthropic") ||
		strings.Contains(lowerURL, "openrouter")
	return func(ctx context.Context, sr *schema.StreamReader[*schema.Message]) (bool, error) {
		defer sr.Close()
		for {
			if ctx != nil && ctx.Err() != nil {
				return false, ctx.Err()
			}
			msg, err := sr.Recv()
			if errors.Is(err, io.EOF) {
				return false, nil
			}
			if err != nil {
				return false, err
			}
			if msg == nil {
				continue
			}
			if len(msg.ToolCalls) > 0 {
				return true, nil
			}
			if len(msg.Content) == 0 {
				continue
			}
			if !bufferPreamble {
				return false, nil
			}
			// Claude 或经由 OpenRouter 的模型可能在 tool_use 块前先输出任意长度的过渡说明，需持续排空直至捕获 ToolCalls 或流结束。
		}
	}
}

func isToolUnsupportedError(err error) bool {
	if err == nil {
		return false
	}
	lower := strings.ToLower(err.Error())
	hasToolWord := strings.Contains(lower, "tool") || strings.Contains(lower, "function")
	if !hasToolWord {
		return false
	}
	return strings.Contains(lower, "not support") ||
		strings.Contains(lower, "unsupported") ||
		strings.Contains(lower, "not enabled") ||
		strings.Contains(lower, "unimplemented") ||
		strings.Contains(lower, "invalid_request") ||
		strings.Contains(lower, "400")
}

// RunDiagnosticStream 使用 Eino ReAct Agent 驱动只读自动取证与流式输出；未挂载工具或不支持工具调用时自动降级为 CompleteStream。
func RunDiagnosticStream(
	ctx context.Context,
	cfg store.AIConfig,
	req CompletionRequest,
	opts DiagnosticOptions,
) (CompletionResponse, error) {
	if opts.Source == nil {
		return CompleteStream(ctx, cfg, req, opts.OnDelta)
	}

	tr := &toolTracker{
		defaultCtr:   strings.TrimSpace(opts.DefaultContainer),
		apiKey:       cfg.APIKey,
		onToolCall:   opts.OnToolCall,
		onToolResult: opts.OnToolResult,
	}
	einoTools, err := buildDiagnosticEinoTools(opts.Source, opts.Capabilities, tr)
	if err != nil || len(einoTools) == 0 {
		return CompleteStream(ctx, cfg, req, opts.OnDelta)
	}

	started := time.Now()
	reqCtx, cancelReq := context.WithCancelCause(ctx)
	defer cancelReq(nil)

	chatModel, err := NewEinoChatModel(reqCtx, cfg, req.MaxTokens, func() {
		cancelReq(context.DeadlineExceeded)
	})
	if err != nil {
		return CompletionResponse{}, wrapTransportErr(ctx, reqCtx, err, cfg.APIKey)
	}

	reactAgent, err := react.NewAgent(reqCtx, &react.AgentConfig{
		ToolCallingModel: chatModel,
		MessageModifier: func(_ context.Context, input []*schema.Message) []*schema.Message {
			out := make([]*schema.Message, len(input))
			for i, msg := range input {
				if msg == nil || len(msg.ToolCalls) == 0 {
					out[i] = msg
					continue
				}
				cloned := *msg
				cloned.ToolCalls = make([]schema.ToolCall, len(msg.ToolCalls))
				for j, tc := range msg.ToolCalls {
					norm := normalizeToolArguments(tc.Function.Arguments)
					// 历史 tool_use 的 input 必须是合法 JSON 对象，避免 Anthropic/Gemini 二次序列化报错。
					if !json.Valid([]byte(norm)) || !strings.HasPrefix(norm, "{") {
						norm = "{}"
					}
					tc.Function.Arguments = norm
					cloned.ToolCalls[j] = tc
				}
				out[i] = &cloned
			}
			return out
		},
		ToolsConfig: compose.ToolsNodeConfig{
			Tools: einoTools,
			ToolArgumentsHandler: func(_ context.Context, _, arguments string) (string, error) {
				return normalizeToolArguments(arguments), nil
			},
			ToolCallMiddlewares: []compose.ToolMiddleware{
				{
					Invokable: func(next compose.InvokableToolEndpoint) compose.InvokableToolEndpoint {
						return func(tCtx context.Context, in *compose.ToolInput) (*compose.ToolOutput, error) {
							out, callErr := next(tCtx, in)
							if callErr == nil || tCtx.Err() != nil {
								return out, callErr
							}
							if strings.Contains(callErr.Error(), "failed to unmarshal arguments") {
								tr.markStarted()
								return &compose.ToolOutput{
									Result: encodeRedactedToolJSON(map[string]any{
										"ok":    false,
										"error": "工具 " + in.Name + " 参数 JSON 解析失败，请按工具定义传入合法 JSON 对象（无参请传 {}）",
									}, cfg.APIKey),
								}, nil
							}
							return nil, callErr
						}
					},
				},
			},
			UnknownToolsHandler: func(_ context.Context, name, _ string) (string, error) {
				tr.markStarted()
				return encodeRedactedToolJSON(map[string]any{
					"ok":    false,
					"error": "未知工具 " + name + "，请仅调用已声明的只读诊断工具",
				}, cfg.APIKey), nil
			},
		},
		MaxStep:               8,
		StreamToolCallChecker: makeStreamToolCallChecker(cfg.Format, cfg.Model, cfg.BaseURL),
	})
	if err != nil {
		return CompleteStream(ctx, cfg, req, opts.OnDelta)
	}

	var (
		usageMu                       sync.Mutex
		usageWG                       sync.WaitGroup
		modelRounds                   atomic.Int32
		totalInTokens, totalOutTokens int
		lastFinishReason              string
	)

	modelCb := &cbtemplate.ModelCallbackHandler{
		OnStart: func(cbCtx context.Context, _ *callbacks.RunInfo, _ *model.CallbackInput) context.Context {
			modelRounds.Add(1)
			return cbCtx
		},
		OnEndWithStreamOutput: func(cbCtx context.Context, _ *callbacks.RunInfo, output *schema.StreamReader[*model.CallbackOutput]) context.Context {
			usageWG.Add(1)
			go func() {
				defer usageWG.Done()
				defer output.Close()
				var roundIn, roundOut int
				var roundFinish string
				for {
					item, rErr := output.Recv()
					if rErr != nil {
						break
					}
					if item == nil {
						continue
					}
					if item.TokenUsage != nil {
						if item.TokenUsage.PromptTokens > 0 {
							roundIn = item.TokenUsage.PromptTokens
						}
						if item.TokenUsage.CompletionTokens > 0 {
							roundOut = item.TokenUsage.CompletionTokens
						}
					}
					if item.Message != nil && item.Message.ResponseMeta != nil {
						if item.Message.ResponseMeta.FinishReason != "" {
							roundFinish = item.Message.ResponseMeta.FinishReason
						}
						if u := item.Message.ResponseMeta.Usage; u != nil {
							if u.PromptTokens > 0 {
								roundIn = u.PromptTokens
							}
							if u.CompletionTokens > 0 {
								roundOut = u.CompletionTokens
							}
						}
					}
				}
				usageMu.Lock()
				totalInTokens += roundIn
				totalOutTokens += roundOut
				if roundFinish != "" {
					lastFinishReason = roundFinish
				}
				usageMu.Unlock()
			}()
			return cbCtx
		},
	}
	cbHandler := react.BuildAgentCallback(modelCb, &cbtemplate.ToolCallbackHandler{})

	inputMsgs := toEinoMessages(req, true)
	sr, streamErr := reactAgent.Stream(reqCtx, inputMsgs, agent.WithComposeOptions(compose.WithCallbacks(cbHandler)))
	if streamErr != nil {
		cancelReq(streamErr)
		usageWG.Wait()
		if !tr.hasStarted() && modelRounds.Load() <= 1 && ctx.Err() == nil && isToolUnsupportedError(streamErr) {
			return CompleteStream(ctx, cfg, req, opts.OnDelta)
		}
		return CompletionResponse{
			Model: cfg.Model,
			Steps: tr.stepsSnapshot(),
		}, wrapTransportErr(ctx, reqCtx, streamErr, cfg.APIKey)
	}

	acc := &sseAccumulator{onDelta: opts.OnDelta}
	var finishReason string
	for {
		chunk, rErr := sr.Recv()
		if errors.Is(rErr, io.EOF) {
			break
		}
		if rErr != nil {
			cancelReq(rErr)
			sr.Close()
			usageWG.Wait()
			if !acc.firstEmitted && !tr.hasStarted() && modelRounds.Load() <= 1 && ctx.Err() == nil && isToolUnsupportedError(rErr) {
				return CompleteStream(ctx, cfg, req, opts.OnDelta)
			}
			usageMu.Lock()
			inTok, outTok := totalInTokens, totalOutTokens
			usageMu.Unlock()
			return CompletionResponse{
				Text:         acc.text(),
				Model:        cfg.Model,
				Steps:        tr.stepsSnapshot(),
				InputTokens:  inTok,
				OutputTokens: outTok,
				LatencyMs:    time.Since(started).Milliseconds(),
			}, wrapTransportErr(ctx, reqCtx, rErr, cfg.APIKey)
		}
		if chunk == nil {
			continue
		}
		if chunk.ResponseMeta != nil {
			if chunk.ResponseMeta.FinishReason != "" {
				finishReason = chunk.ResponseMeta.FinishReason
			}
			if u := chunk.ResponseMeta.Usage; u != nil {
				usageMu.Lock()
				if totalInTokens == 0 && u.PromptTokens > 0 {
					totalInTokens = u.PromptTokens
				}
				if totalOutTokens == 0 && u.CompletionTokens > 0 {
					totalOutTokens = u.CompletionTokens
				}
				usageMu.Unlock()
			}
		}
		if chunk.Content != "" {
			if emitErr := acc.emit(chunk.Content); emitErr != nil {
				cancelReq(emitErr)
				sr.Close()
				usageWG.Wait()
				usageMu.Lock()
				inTok, outTok := totalInTokens, totalOutTokens
				usageMu.Unlock()
				return CompletionResponse{
					Text:         acc.text(),
					Model:        cfg.Model,
					Steps:        tr.stepsSnapshot(),
					InputTokens:  inTok,
					OutputTokens: outTok,
					LatencyMs:    time.Since(started).Milliseconds(),
				}, emitErr
			}
		}
	}
	sr.Close()
	usageWG.Wait()

	usageMu.Lock()
	inTok, outTok := totalInTokens, totalOutTokens
	if finishReason == "" {
		finishReason = lastFinishReason
	}
	usageMu.Unlock()

	lowerFinish := strings.ToLower(finishReason)
	if acc.firstEmitted && (lowerFinish == "length" || lowerFinish == "max_tokens") {
		_ = acc.emit(truncationNotice)
	}

	out := CompletionResponse{
		Text:         acc.text(),
		Model:        cfg.Model,
		Steps:        tr.stepsSnapshot(),
		InputTokens:  inTok,
		OutputTokens: outTok,
		LatencyMs:    time.Since(started).Milliseconds(),
	}
	if strings.TrimSpace(out.Text) == "" {
		return out, errors.New("AI 未返回文本内容（可能受模型输出上限或安全策略拦截，请重试或调大最大输出 Token）")
	}
	return out, nil
}
