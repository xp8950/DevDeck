package ai

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"devdeck/internal/store"

	einoclaude "github.com/cloudwego/eino-ext/components/model/claude"
	einogemini "github.com/cloudwego/eino-ext/components/model/gemini"
	einoopenai "github.com/cloudwego/eino-ext/components/model/openai"
	einomodel "github.com/cloudwego/eino/components/model"
	"github.com/cloudwego/eino/schema"
	"google.golang.org/genai"
)

const (
	emptyLocalAPIKeyPlaceholder = "devdeck-empty-local-key"
	maxEinoStreamBodyBytes      = 8 << 20
	maxAnthropicSSELineBytes    = 1 << 20
)

var (
	errStreamBodyTooLarge      = errors.New("AI 流式响应体积超出单轮 8MB 安全上限")
	errAnthropicSSELineTooLong = errors.New("Anthropic 流式响应单行体积超出 1MB 安全上限")
)

var (
	geminiModelsSuffixRE = regexp.MustCompile(`(?i)/models(?:/[^/]+:(?:stream)?generatecontent)?$`)
	geminiAPIVerTailRE   = regexp.MustCompile(`(?i)/(v1beta1|v1beta|v1alpha|v1)$`)
)

type claudeStreamReadyKey struct{}

type pipeWithOrigCloser struct {
	pr        *io.PipeReader
	closeOrig func() error
}

func (p *pipeWithOrigCloser) Read(b []byte) (int, error) {
	return p.pr.Read(b)
}

func (p *pipeWithOrigCloser) Close() error {
	_ = p.pr.Close()
	return p.closeOrig()
}

type gatedReadCloser struct {
	io.ReadCloser
	ctx   context.Context
	ready <-chan struct{}
	once  sync.Once
}

func (g *gatedReadCloser) Read(b []byte) (int, error) {
	var waitErr error
	g.once.Do(func() {
		select {
		case <-g.ready:
		case <-g.ctx.Done():
			waitErr = g.ctx.Err()
		}
	})
	if waitErr != nil {
		return 0, waitErr
	}
	return g.ReadCloser.Read(b)
}

// raceSafeClaudeModel 规避 eino-ext/claude@v0.1.26 中 Stream() 后台协程与命名返回值 err 的数据竞争。
type raceSafeClaudeModel struct {
	inner einomodel.ToolCallingChatModel
}

func (m *raceSafeClaudeModel) Generate(ctx context.Context, input []*schema.Message, opts ...einomodel.Option) (*schema.Message, error) {
	return m.inner.Generate(ctx, input, opts...)
}

func (m *raceSafeClaudeModel) Stream(ctx context.Context, input []*schema.Message, opts ...einomodel.Option) (*schema.StreamReader[*schema.Message], error) {
	ready := make(chan struct{})
	defer close(ready)
	gatedCtx := context.WithValue(ctx, claudeStreamReadyKey{}, (<-chan struct{})(ready))
	return m.inner.Stream(gatedCtx, input, opts...)
}

func (m *raceSafeClaudeModel) WithTools(tools []*schema.ToolInfo) (einomodel.ToolCallingChatModel, error) {
	next, err := m.inner.WithTools(tools)
	if err != nil {
		return nil, err
	}
	return &raceSafeClaudeModel{inner: next}, nil
}

type einoRoundTripper struct {
	base               http.RoundTripper
	originHost         string
	idleDur            time.Duration
	onIdle             func()
	stripPlaceholder   bool
	normalizeAnthropic bool
	extraQuery         url.Values
}

type limitedReadCloser struct {
	r         io.ReadCloser
	remaining int64
	exceeded  bool
}

func newLimitedReadCloser(r io.ReadCloser, maxBytes int64) io.ReadCloser {
	if r == nil || maxBytes <= 0 {
		return r
	}
	return &limitedReadCloser{
		r:         r,
		remaining: maxBytes,
	}
}

func (l *limitedReadCloser) Read(p []byte) (int, error) {
	if l.exceeded {
		return 0, errStreamBodyTooLarge
	}
	if len(p) == 0 {
		return 0, nil
	}
	if int64(len(p)) > l.remaining+1 {
		p = p[:l.remaining+1]
	}
	n, err := l.r.Read(p)
	if int64(n) > l.remaining {
		n = int(l.remaining)
		l.remaining = 0
		l.exceeded = true
		_ = l.r.Close()
		return n, errStreamBodyTooLarge
	}
	l.remaining -= int64(n)
	return n, err
}

func (l *limitedReadCloser) Close() error {
	return l.r.Close()
}

func readBoundedSSELine(br *bufio.Reader, maxBytes int) (string, error) {
	frag, err := br.ReadSlice('\n')
	if err != bufio.ErrBufferFull {
		if len(frag) > maxBytes {
			return "", errAnthropicSSELineTooLong
		}
		return string(frag), err
	}
	if len(frag) > maxBytes {
		return "", errAnthropicSSELineTooLong
	}
	var b strings.Builder
	b.Write(frag)
	for err == bufio.ErrBufferFull {
		frag, err = br.ReadSlice('\n')
		if b.Len()+len(frag) > maxBytes {
			return "", errAnthropicSSELineTooLong
		}
		b.Write(frag)
	}
	return b.String(), err
}

func normalizeAnthropicSSEBody(orig io.ReadCloser) io.ReadCloser {
	pr, pw := io.Pipe()
	var origOnce sync.Once
	closeOrig := func() error {
		var err error
		origOnce.Do(func() {
			err = orig.Close()
		})
		return err
	}
	go func() {
		defer func() { _ = closeOrig() }()
		br := bufio.NewReaderSize(orig, 32<<10)
		sawEvent := false
		for {
			line, err := readBoundedSSELine(br, maxAnthropicSSELineBytes)
			if len(line) > 0 {
				trimmed := strings.TrimRight(line, "\r\n")
				if trimmed == "" {
					sawEvent = false
				} else if strings.HasPrefix(trimmed, "event:") {
					sawEvent = true
				} else if !sawEvent && strings.HasPrefix(trimmed, "data:") {
					payload := strings.TrimSpace(strings.TrimPrefix(trimmed, "data:"))
					var head struct {
						Type string `json:"type"`
					}
					if json.Unmarshal([]byte(payload), &head) == nil && head.Type != "" {
						if _, wErr := io.WriteString(pw, "event: "+head.Type+"\n"); wErr != nil {
							_ = pw.CloseWithError(wErr)
							return
						}
						sawEvent = true
					}
				}
				if _, wErr := io.WriteString(pw, line); wErr != nil {
					_ = pw.CloseWithError(wErr)
					return
				}
			}
			if err != nil {
				if errors.Is(err, io.EOF) {
					_ = pw.Close()
				} else {
					_ = pw.CloseWithError(err)
				}
				return
			}
		}
	}()
	return &pipeWithOrigCloser{pr: pr, closeOrig: closeOrig}
}

func (rt *einoRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	cloned := req.Clone(req.Context())
	if rt.stripPlaceholder {
		if strings.Contains(cloned.Header.Get("Authorization"), emptyLocalAPIKeyPlaceholder) {
			cloned.Header.Del("Authorization")
		}
		if cloned.Header.Get("x-api-key") == emptyLocalAPIKeyPlaceholder {
			cloned.Header.Del("x-api-key")
		}
		if cloned.Header.Get("x-goog-api-key") == emptyLocalAPIKeyPlaceholder {
			cloned.Header.Del("x-goog-api-key")
		}
	}
	if len(rt.extraQuery) > 0 && cloned.URL != nil && (rt.originHost == "" || strings.EqualFold(cloned.URL.Host, rt.originHost)) {
		q := cloned.URL.Query()
		for k, vals := range rt.extraQuery {
			if !q.Has(k) {
				for _, v := range vals {
					q.Add(k, v)
				}
			}
		}
		cloned.URL.RawQuery = q.Encode()
	}

	var headerTimer *time.Timer
	if rt.idleDur > 0 && rt.onIdle != nil {
		headerTimer = time.AfterFunc(rt.idleDur, rt.onIdle)
	}
	resp, err := rt.base.RoundTrip(cloned)
	if headerTimer != nil {
		headerTimer.Stop()
	}
	if err != nil {
		return nil, err
	}
	body := resp.Body
	if body != nil {
		body = newLimitedReadCloser(body, maxEinoStreamBodyBytes)
	}
	isSSE := body != nil && strings.Contains(strings.ToLower(resp.Header.Get("Content-Type")), "text/event-stream")
	if rt.normalizeAnthropic && isSSE {
		body = normalizeAnthropicSSEBody(body)
	}
	if isSSE {
		if ready, ok := req.Context().Value(claudeStreamReadyKey{}).(<-chan struct{}); ok && ready != nil {
			body = &gatedReadCloser{ReadCloser: body, ctx: req.Context(), ready: ready}
		}
	}
	if rt.idleDur > 0 && rt.onIdle != nil && body != nil {
		body = newIdleWatchdogReader(body, rt.idleDur, rt.onIdle)
	}
	resp.Body = body
	return resp, nil
}

func parseValidatedBaseURL(rawBase string) (*url.URL, error) {
	raw := strings.TrimRight(strings.TrimSpace(rawBase), "/")
	if raw == "" {
		return nil, errors.New("Base URL 不能为空")
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, errors.New("Base URL 必须是有效的 http:// 或 https:// 地址")
	}
	if u.User != nil {
		return nil, errors.New("Base URL 不允许包含用户名或密码")
	}
	u.Path = strings.TrimRight(u.Path, "/")
	if u.RawPath != "" {
		u.RawPath = strings.TrimRight(u.RawPath, "/")
	}
	return u, nil
}

func resolveEinoOpenAIBaseURL(rawBase string) (string, string, url.Values, error) {
	u, err := parseValidatedBaseURL(rawBase)
	if err != nil {
		return "", "", nil, err
	}
	originHost := u.Host
	extraQuery := u.Query()
	u.RawQuery = ""
	u.Fragment = ""

	lowerPath := strings.ToLower(u.Path)
	if strings.HasSuffix(lowerPath, "/chat/completions") {
		u.Path = u.Path[:len(u.Path)-len("/chat/completions")]
	} else if !apiVersionSuffixRE.MatchString(lowerPath) {
		u.Path += "/v1"
	}
	return u.String(), originHost, extraQuery, nil
}

func resolveEinoAnthropicBaseURL(rawBase string) (string, string, url.Values, error) {
	u, err := parseValidatedBaseURL(rawBase)
	if err != nil {
		return "", "", nil, err
	}
	originHost := u.Host
	extraQuery := u.Query()
	u.RawQuery = ""
	u.Fragment = ""

	lowerPath := strings.ToLower(u.Path)
	switch {
	case strings.HasSuffix(lowerPath, "/v1/messages"):
		u.Path = u.Path[:len(u.Path)-len("/v1/messages")]
	case strings.HasSuffix(lowerPath, "/messages"):
		u.Path = u.Path[:len(u.Path)-len("/messages")]
	case strings.HasSuffix(lowerPath, "/v1"):
		u.Path = u.Path[:len(u.Path)-len("/v1")]
	}
	return u.String(), originHost, extraQuery, nil
}

func resolveEinoGeminiBase(rawBase, rawModel string) (baseOrigin, apiVer, cleanModel, originHost string, extraQuery url.Values, err error) {
	u, err := parseValidatedBaseURL(rawBase)
	if err != nil {
		return "", "", "", "", nil, err
	}
	originHost = u.Host
	extraQuery = u.Query()
	u.RawQuery = ""
	u.Fragment = ""

	if loc := geminiModelsSuffixRE.FindStringIndex(u.Path); loc != nil {
		u.Path = u.Path[:loc[0]]
	}
	apiVer = "v1beta"
	if m := geminiAPIVerTailRE.FindStringSubmatchIndex(u.Path); len(m) == 4 {
		apiVer = strings.ToLower(u.Path[m[2]:m[3]])
		u.Path = u.Path[:m[0]]
	}
	u.RawPath = ""
	baseOrigin = strings.TrimRight(u.String(), "/") + "/"
	cleanModel = strings.TrimPrefix(strings.TrimSpace(rawModel), "models/")
	return baseOrigin, apiVer, cleanModel, originHost, extraQuery, nil
}

// NewEinoChatModel 基于 Eino 构建 ToolCallingChatModel，并挂载安全重定向、URL 归一化与空闲超时监控。
func NewEinoChatModel(
	ctx context.Context,
	cfg store.AIConfig,
	maxTokens int,
	onIdle func(),
) (einomodel.ToolCallingChatModel, error) {
	format := strings.ToLower(strings.TrimSpace(cfg.Format))
	modelName := strings.TrimSpace(cfg.Model)
	if modelName == "" {
		return nil, errors.New("模型名称不能为空")
	}
	if maxTokens <= 0 {
		maxTokens = cfg.MaxTokens
	}
	if maxTokens <= 0 {
		maxTokens = 4096
	}
	timeoutSec := cfg.TimeoutSec
	if timeoutSec <= 0 {
		timeoutSec = 90
	}
	idleDur := time.Duration(timeoutSec) * time.Second

	apiKey := strings.TrimSpace(cfg.APIKey)
	stripPlaceholder := false
	if apiKey == "" {
		apiKey = emptyLocalAPIKeyPlaceholder
		stripPlaceholder = true
	}

	makeClient := func(originHost string, extraQuery url.Values, normAnthropic bool) *http.Client {
		baseCli := newStreamHTTPClient(timeoutSec)
		return &http.Client{
			CheckRedirect: baseCli.CheckRedirect,
			Transport: &einoRoundTripper{
				base:               sharedStreamTransport(),
				originHost:         originHost,
				idleDur:            idleDur,
				onIdle:             onIdle,
				stripPlaceholder:   stripPlaceholder,
				normalizeAnthropic: normAnthropic,
				extraQuery:         extraQuery,
			},
		}
	}

	switch format {
	case store.AIFormatAnthropic:
		baseURL, originHost, extraQ, err := resolveEinoAnthropicBaseURL(cfg.BaseURL)
		if err != nil {
			return nil, err
		}
		cm, err := einoclaude.NewChatModel(ctx, &einoclaude.Config{
			APIKey:     apiKey,
			BaseURL:    &baseURL,
			Model:      modelName,
			MaxTokens:  maxTokens,
			HTTPClient: makeClient(originHost, extraQ, true),
		})
		if err != nil {
			return nil, err
		}
		return &raceSafeClaudeModel{inner: cm}, nil

	case store.AIFormatGemini:
		baseOrigin, apiVer, cleanModel, originHost, extraQ, err := resolveEinoGeminiBase(cfg.BaseURL, modelName)
		if err != nil {
			return nil, err
		}
		gCli, err := genai.NewClient(ctx, &genai.ClientConfig{
			APIKey:     apiKey,
			Backend:    genai.BackendGeminiAPI,
			HTTPClient: makeClient(originHost, extraQ, false),
			HTTPOptions: genai.HTTPOptions{
				BaseURL:    baseOrigin,
				APIVersion: apiVer,
			},
		})
		if err != nil {
			return nil, err
		}
		return einogemini.NewChatModel(ctx, &einogemini.Config{
			Client:    gCli,
			Model:     cleanModel,
			MaxTokens: &maxTokens,
		})

	default:
		baseURL, originHost, extraQ, err := resolveEinoOpenAIBaseURL(cfg.BaseURL)
		if err != nil {
			return nil, err
		}
		oCfg := &einoopenai.ChatModelConfig{
			APIKey:     apiKey,
			BaseURL:    baseURL,
			Model:      modelName,
			HTTPClient: makeClient(originHost, extraQ, false),
		}
		if isOpenAIReasoningModel(modelName) {
			oCfg.MaxCompletionTokens = &maxTokens
		} else {
			oCfg.MaxTokens = &maxTokens
		}
		return einoopenai.NewChatModel(ctx, oCfg)
	}
}
