package store

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

const (
	// AIFormatOpenAI 使用兼容 OpenAI 的 POST /v1/chat/completions 接口。
	AIFormatOpenAI = "openai"
	// AIFormatAnthropic 使用 Anthropic Messages POST /v1/messages 接口。
	AIFormatAnthropic = "anthropic"
	// AIFormatGemini 使用 Google Gemini 原生 POST /v1beta/models/{model}:generateContent 接口。
	AIFormatGemini = "gemini"

	aiFileName  = "ai.json"
	mcpFileName = "mcp.json"

	aiSchemaVersion     = 2
	defaultAIMaxTokens  = 4096
	defaultAITimeoutSec = 90
)

// AIModelEntry 表示单个供应商下维护的模型条目。
type AIModelEntry struct {
	ID         string `json:"id"`
	Name       string `json:"name,omitempty"`
	ContextTag string `json:"contextTag,omitempty"`
	Vision     bool   `json:"vision,omitempty"`
	Reasoning  bool   `json:"reasoning,omitempty"`
	Enabled    bool   `json:"enabled"`
}

// AIProviderInput 为新增或更新单个 AI 供应商配置的请求体。
type AIProviderInput struct {
	PresetKey   string         `json:"presetKey"`
	Name        string         `json:"name"`
	Format      string         `json:"format"`
	BaseURL     string         `json:"baseUrl"`
	APIKey      string         `json:"apiKey,omitempty"`
	ClearAPIKey bool           `json:"clearApiKey,omitempty"`
	APIKeyURL   string         `json:"apiKeyUrl,omitempty"`
	Enabled     bool           `json:"enabled"`
	Models      []AIModelEntry `json:"models"`
}

// AIProviderView 为供本地桌面会话界面使用的供应商视图（磁盘仍仅存储 AES-256-GCM 密文）。
type AIProviderView struct {
	ID        string         `json:"id"`
	PresetKey string         `json:"presetKey"`
	Name      string         `json:"name"`
	Format    string         `json:"format"`
	BaseURL   string         `json:"baseUrl"`
	APIKey    string         `json:"apiKey"`
	HasAPIKey bool           `json:"hasApiKey"`
	APIKeyURL string         `json:"apiKeyUrl,omitempty"`
	Enabled   bool           `json:"enabled"`
	Models    []AIModelEntry `json:"models"`
	UpdatedAt string         `json:"updatedAt,omitempty"`
}

// AIWorkspaceView 为供本地已认证桌面会话直接编辑的多供应商工作区视图（包含解密后的 APIKey 以便前端掩码输入框回显，磁盘仅存 AES-256-GCM 密文）。
type AIWorkspaceView struct {
	Enabled          bool             `json:"enabled"`
	ActiveProviderID string           `json:"activeProviderId"`
	ActiveModelID    string           `json:"activeModelId"`
	MaxTokens        int              `json:"maxTokens"`
	TimeoutSec       int              `json:"timeoutSec"`
	Providers        []AIProviderView `json:"providers"`
}

// AIWorkspacePatch 更新全局开关、当前激活供应商/模型以及推理参数。
type AIWorkspacePatch struct {
	Enabled          *bool   `json:"enabled,omitempty"`
	ActiveProviderID *string `json:"activeProviderId,omitempty"`
	ActiveModelID    *string `json:"activeModelId,omitempty"`
	MaxTokens        *int    `json:"maxTokens,omitempty"`
	TimeoutSec       *int    `json:"timeoutSec,omitempty"`
}

// AIConfigInput 为保存或测试 AI 服务商配置的 HTTP 请求体（兼容旧接口与单模型测速）。
type AIConfigInput struct {
	ProviderID  string `json:"providerId,omitempty"`
	Enabled     bool   `json:"enabled"`
	Format      string `json:"format"`
	BaseURL     string `json:"baseUrl"`
	Model       string `json:"model"`
	APIKey      string `json:"apiKey,omitempty"`
	ClearAPIKey bool   `json:"clearApiKey,omitempty"`
	MaxTokens   int    `json:"maxTokens,omitempty"`
	TimeoutSec  int    `json:"timeoutSec,omitempty"`
}

// AIConfigView 为可安全通过 HTTP API 返回的脱敏单配置视图（映射自当前激活供应商）。
type AIConfigView struct {
	Enabled    bool   `json:"enabled"`
	Format     string `json:"format"`
	BaseURL    string `json:"baseUrl"`
	Model      string `json:"model"`
	HasAPIKey  bool   `json:"hasApiKey"`
	MaxTokens  int    `json:"maxTokens"`
	TimeoutSec int    `json:"timeoutSec"`
	UpdatedAt  string `json:"updatedAt,omitempty"`
}

// AIConfig 保存供内部 API 调用的已解密当前激活 AI 服务商配置。
type AIConfig struct {
	Enabled    bool
	Format     string
	BaseURL    string
	Model      string
	APIKey     string
	MaxTokens  int
	TimeoutSec int
}

type storedAIProvider struct {
	ID        string         `json:"id"`
	PresetKey string         `json:"presetKey"`
	Name      string         `json:"name"`
	Format    string         `json:"format"`
	BaseURL   string         `json:"baseUrl"`
	APIKeyEnc string         `json:"apiKeyEnc,omitempty"`
	APIKeyURL string         `json:"apiKeyUrl,omitempty"`
	Enabled   bool           `json:"enabled"`
	Models    []AIModelEntry `json:"models"`
	UpdatedAt string         `json:"updatedAt,omitempty"`
}

type storedAIWorkspace struct {
	Version          int                `json:"version"`
	Enabled          bool               `json:"enabled"`
	ActiveProviderID string             `json:"activeProviderId"`
	ActiveModelID    string             `json:"activeModelId"`
	MaxTokens        int                `json:"maxTokens"`
	TimeoutSec       int                `json:"timeoutSec"`
	Providers        []storedAIProvider `json:"providers"`
}

type legacyStoredAIConfig struct {
	Enabled    bool   `json:"enabled"`
	Format     string `json:"format"`
	BaseURL    string `json:"baseUrl"`
	Model      string `json:"model"`
	APIKeyEnc  string `json:"apiKeyEnc,omitempty"`
	MaxTokens  int    `json:"maxTokens"`
	TimeoutSec int    `json:"timeoutSec"`
	UpdatedAt  string `json:"updatedAt,omitempty"`
}

// MCPConfig 配置本地回环地址的 Streamable HTTP MCP 服务。
type MCPConfig struct {
	Enabled bool   `json:"enabled"`
	Token   string `json:"token"`
}

var renameFileForStore = os.Rename

const (
	atomicRenameMaxAttempts = 5
	atomicRenameBackoff     = 30 * time.Millisecond
)

func atomicWriteFile(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	base := filepath.Base(path)
	f, err := os.CreateTemp(dir, base+".*.tmp")
	if err != nil {
		return err
	}
	tmpPath := f.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	_ = f.Chmod(perm)
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}

	var lastErr error
	for attempt := range atomicRenameMaxAttempts {
		if err := renameFileForStore(tmpPath, path); err == nil {
			cleanup = false
			return nil
		} else {
			lastErr = err
		}
		if attempt+1 < atomicRenameMaxAttempts {
			time.Sleep(atomicRenameBackoff)
		}
	}
	return lastErr
}

func saveJSONFile(path string, v any) error {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	return atomicWriteFile(path, data, 0o600)
}

func clampMaxTokens(v int) int {
	if v <= 0 {
		return defaultAIMaxTokens
	}
	return min(max(v, 256), 16384)
}

func clampTimeoutSec(v int) int {
	if v <= 0 {
		return defaultAITimeoutSec
	}
	return min(max(v, 10), 180)
}

func normalizeAIFormat(format string) string {
	f := strings.TrimSpace(strings.ToLower(format))
	if f == "" {
		return AIFormatOpenAI
	}
	return f
}

func normalizeAIInput(in AIConfigInput) AIConfigInput {
	in.Format = normalizeAIFormat(in.Format)
	in.BaseURL = strings.TrimRight(strings.TrimSpace(in.BaseURL), "/")
	in.Model = strings.TrimSpace(in.Model)
	in.APIKey = strings.TrimSpace(in.APIKey)
	in.MaxTokens = clampMaxTokens(in.MaxTokens)
	in.TimeoutSec = clampTimeoutSec(in.TimeoutSec)
	return in
}

func validateAIFormatAndURL(format, baseURL string, requireURL bool) error {
	switch format {
	case AIFormatOpenAI, AIFormatAnthropic, AIFormatGemini:
	default:
		return fmt.Errorf("不支持的 API 格式: %s（仅支持 openai、anthropic 或 gemini）", format)
	}
	if baseURL != "" || requireURL {
		u, err := url.Parse(baseURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return errors.New("Base URL 必须是有效的 http:// 或 https:// 地址")
		}
		if u.User != nil {
			return errors.New("Base URL 不允许包含用户名或密码")
		}
	}
	return nil
}

func validateAIInput(in AIConfigInput, requireEndpoint bool) error {
	if err := validateAIFormatAndURL(in.Format, in.BaseURL, requireEndpoint); err != nil {
		return err
	}
	if requireEndpoint && in.Model == "" {
		return errors.New("模型名称不能为空")
	}
	return nil
}

func normalizeModels(in []AIModelEntry) []AIModelEntry {
	seen := make(map[string]struct{}, len(in))
	out := make([]AIModelEntry, 0, len(in))
	for _, m := range in {
		id := strings.TrimSpace(m.ID)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, AIModelEntry{
			ID:         id,
			Name:       strings.TrimSpace(m.Name),
			ContextTag: strings.TrimSpace(m.ContextTag),
			Vision:     m.Vision,
			Reasoning:  m.Reasoning,
			Enabled:    m.Enabled,
		})
	}
	return out
}

func sameURLOrigin(a, b string) bool {
	ua, errA := url.Parse(strings.TrimSpace(a))
	ub, errB := url.Parse(strings.TrimSpace(b))
	if errA != nil || errB != nil || ua.Host == "" || ub.Host == "" {
		return false
	}
	normHost := func(u *url.URL) string {
		h := strings.ToLower(u.Hostname())
		p := u.Port()
		if p == "" {
			if strings.EqualFold(u.Scheme, "https") {
				p = "443"
			} else if strings.EqualFold(u.Scheme, "http") {
				p = "80"
			}
		}
		return net.JoinHostPort(h, p)
	}
	return strings.EqualFold(ua.Scheme, ub.Scheme) && normHost(ua) == normHost(ub)
}

func hostMatchesDomain(host, domain string) bool {
	return host == domain || strings.HasSuffix(host, "."+domain)
}

func guessPresetKeyAndName(format, baseURL string) (string, string) {
	host := ""
	if u, err := url.Parse(strings.TrimSpace(baseURL)); err == nil {
		host = strings.ToLower(u.Hostname())
	}
	switch {
	case hostMatchesDomain(host, "deepseek.com"):
		return "deepseek", "DeepSeek"
	case hostMatchesDomain(host, "openai.com"):
		return "openai", "OpenAI"
	case hostMatchesDomain(host, "anthropic.com"):
		return "claude", "Claude"
	case host == "generativelanguage.googleapis.com":
		return "gemini", "Google Gemini"
	case hostMatchesDomain(host, "openrouter.ai"):
		return "openrouter", "OpenRouter"
	case host == "dashscope.aliyuncs.com":
		return "qwen", "阿里云百炼"
	case hostMatchesDomain(host, "bigmodel.cn"):
		return "zhipu", "智谱 GLM"
	case hostMatchesDomain(host, "moonshot.cn"):
		return "kimi", "Kimi"
	case hostMatchesDomain(host, "volces.com"):
		return "doubao", "火山方舟（豆包）"
	case hostMatchesDomain(host, "minimax.chat"), hostMatchesDomain(host, "minimaxi.com"), hostMatchesDomain(host, "minimax.io"):
		return "minimax", "MiniMax"
	default:
		if format == AIFormatAnthropic {
			return "custom", "自定义（Anthropic）"
		}
		if format == AIFormatGemini {
			return "custom", "自定义（Gemini）"
		}
		return "custom", "自定义供应商"
	}
}

func sanitizeAPIKeyURL(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	u, err := url.Parse(s)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil {
		return ""
	}
	return s
}

func newAIProviderID() (string, error) {
	hexID, err := generateRandomHex(6)
	if err != nil {
		return "", err
	}
	return "aip-" + hexID, nil
}

func defaultAIWorkspace() storedAIWorkspace {
	return storedAIWorkspace{
		Version:    aiSchemaVersion,
		Enabled:    true,
		MaxTokens:  defaultAIMaxTokens,
		TimeoutSec: defaultAITimeoutSec,
		Providers:  []storedAIProvider{},
	}
}

func isProviderReady(p storedAIProvider, model string) bool {
	if strings.TrimSpace(p.BaseURL) == "" || strings.TrimSpace(model) == "" {
		return false
	}
	return p.APIKeyEnc != "" || p.PresetKey == "custom"
}

func toProviderView(p storedAIProvider, key []byte) AIProviderView {
	models := make([]AIModelEntry, len(p.Models))
	copy(models, p.Models)
	apiKey := ""
	if p.APIKeyEnc != "" && len(key) > 0 {
		if plain, err := decryptString(key, p.APIKeyEnc); err == nil {
			apiKey = plain
		}
	}
	return AIProviderView{
		ID:        p.ID,
		PresetKey: p.PresetKey,
		Name:      p.Name,
		Format:    p.Format,
		BaseURL:   p.BaseURL,
		APIKey:    apiKey,
		HasAPIKey: p.APIKeyEnc != "",
		APIKeyURL: p.APIKeyURL,
		Enabled:   p.Enabled,
		Models:    models,
		UpdatedAt: p.UpdatedAt,
	}
}

func toWorkspaceView(ws storedAIWorkspace, key []byte) AIWorkspaceView {
	providers := make([]AIProviderView, 0, len(ws.Providers))
	for _, p := range ws.Providers {
		providers = append(providers, toProviderView(p, key))
	}
	return AIWorkspaceView{
		Enabled:          ws.Enabled,
		ActiveProviderID: ws.ActiveProviderID,
		ActiveModelID:    ws.ActiveModelID,
		MaxTokens:        ws.MaxTokens,
		TimeoutSec:       ws.TimeoutSec,
		Providers:        providers,
	}
}

func findProviderIdx(ws *storedAIWorkspace, id string) int {
	for i := range ws.Providers {
		if ws.Providers[i].ID == id {
			return i
		}
	}
	return -1
}

func firstEnabledModelID(models []AIModelEntry) string {
	for _, m := range models {
		if m.Enabled {
			return m.ID
		}
	}
	return ""
}

func (s *Store) ensureActivePointersLocked() {
	if len(s.ai.Providers) == 0 {
		s.ai.ActiveProviderID = ""
		s.ai.ActiveModelID = ""
		return
	}
	idx := findProviderIdx(&s.ai, s.ai.ActiveProviderID)
	if idx < 0 || !s.ai.Providers[idx].Enabled {
		fallback := idx
		if fallback < 0 {
			fallback = 0
		}
		for i, p := range s.ai.Providers {
			if p.Enabled {
				fallback = i
				break
			}
		}
		idx = fallback
		s.ai.ActiveProviderID = s.ai.Providers[idx].ID
	}
	p := s.ai.Providers[idx]
	if s.ai.ActiveModelID != "" {
		found := false
		for _, m := range p.Models {
			if m.ID == s.ai.ActiveModelID && m.Enabled {
				found = true
				break
			}
		}
		if found {
			return
		}
	}
	s.ai.ActiveModelID = firstEnabledModelID(p.Models)
}

func (s *Store) loadAI() error {
	path := filepath.Join(s.dir, aiFileName)
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			s.ai = defaultAIWorkspace()
			return nil
		}
		return err
	}
	var probe struct {
		Version   int             `json:"version"`
		Providers json.RawMessage `json:"providers"`
	}
	if err := json.Unmarshal(raw, &probe); err != nil {
		return fmt.Errorf("parse %s: %w", path, err)
	}
	if probe.Version >= aiSchemaVersion || (len(probe.Providers) > 0 && string(bytes.TrimSpace(probe.Providers)) != "null") {
		ws := defaultAIWorkspace()
		if err := json.Unmarshal(raw, &ws); err != nil {
			return fmt.Errorf("parse %s: %w", path, err)
		}
		ws.Version = aiSchemaVersion
		ws.MaxTokens = clampMaxTokens(ws.MaxTokens)
		ws.TimeoutSec = clampTimeoutSec(ws.TimeoutSec)
		if ws.Providers == nil {
			ws.Providers = []storedAIProvider{}
		}
		for i := range ws.Providers {
			ws.Providers[i].Format = normalizeAIFormat(ws.Providers[i].Format)
			ws.Providers[i].BaseURL = strings.TrimRight(strings.TrimSpace(ws.Providers[i].BaseURL), "/")
			ws.Providers[i].APIKeyURL = sanitizeAPIKeyURL(ws.Providers[i].APIKeyURL)
			ws.Providers[i].Models = normalizeModels(ws.Providers[i].Models)
		}
		s.ai = ws
		s.ensureActivePointersLocked()
		return nil
	}

	// 自动无损迁移旧版 v1 单份配置，保留已有 AES 加密 API Key。
	var leg legacyStoredAIConfig
	if err := json.Unmarshal(raw, &leg); err != nil {
		return fmt.Errorf("parse legacy %s: %w", path, err)
	}
	ws := defaultAIWorkspace()
	ws.Enabled = leg.Enabled
	ws.MaxTokens = clampMaxTokens(leg.MaxTokens)
	ws.TimeoutSec = clampTimeoutSec(leg.TimeoutSec)
	baseURL := strings.TrimRight(strings.TrimSpace(leg.BaseURL), "/")
	model := strings.TrimSpace(leg.Model)
	if baseURL != "" || model != "" || leg.APIKeyEnc != "" {
		format := normalizeAIFormat(leg.Format)
		presetKey, name := guessPresetKeyAndName(format, baseURL)
		id, idErr := newAIProviderID()
		if idErr != nil {
			id = "aip-migrated"
		}
		var models []AIModelEntry
		if model != "" {
			models = []AIModelEntry{{ID: model, Enabled: true}}
		}
		ws.Providers = []storedAIProvider{{
			ID:        id,
			PresetKey: presetKey,
			Name:      name,
			Format:    format,
			BaseURL:   baseURL,
			APIKeyEnc: leg.APIKeyEnc,
			Enabled:   true,
			Models:    models,
			UpdatedAt: leg.UpdatedAt,
		}}
		ws.ActiveProviderID = id
		ws.ActiveModelID = model
	}
	s.ai = ws
	return nil
}

func (s *Store) loadOrInitMCP() error {
	path := filepath.Join(s.dir, mcpFileName)
	enabled := true
	raw, err := os.ReadFile(path)
	if err == nil {
		var cfg MCPConfig
		if err := json.Unmarshal(raw, &cfg); err != nil {
			return fmt.Errorf("parse %s: %w", path, err)
		}
		if len(cfg.Token) >= 32 {
			s.mcp = cfg
			return nil
		}
		enabled = cfg.Enabled
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	tok, err := generateRandomHex(32)
	if err != nil {
		return err
	}
	cfg := MCPConfig{Enabled: enabled, Token: tok}
	if err := saveJSONFile(path, cfg); err != nil {
		return err
	}
	s.mcp = cfg
	return nil
}

// GetAIWorkspaceView 返回供本地已认证桌面界面编辑的多供应商 AI 配置工作区视图（含已解密的供应商 APIKey，磁盘仅持久化 AES-256-GCM 密文）。
func (s *Store) GetAIWorkspaceView() AIWorkspaceView {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return toWorkspaceView(s.ai, s.key)
}

// UpdateAIWorkspace 更新全局开关、当前激活供应商/模型以及默认推理参数。
func (s *Store) UpdateAIWorkspace(patch AIWorkspacePatch) (AIWorkspaceView, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := s.ai
	if patch.Enabled != nil {
		next.Enabled = *patch.Enabled
	}
	if patch.MaxTokens != nil {
		next.MaxTokens = clampMaxTokens(*patch.MaxTokens)
	}
	if patch.TimeoutSec != nil {
		next.TimeoutSec = clampTimeoutSec(*patch.TimeoutSec)
	}
	if patch.ActiveProviderID != nil {
		pid := strings.TrimSpace(*patch.ActiveProviderID)
		if pid != "" && findProviderIdx(&next, pid) < 0 {
			return AIWorkspaceView{}, ErrNotFound
		}
		next.ActiveProviderID = pid
	}
	if patch.ActiveModelID != nil {
		next.ActiveModelID = strings.TrimSpace(*patch.ActiveModelID)
	}
	prev := s.ai
	s.ai = next
	s.ensureActivePointersLocked()
	if err := saveJSONFile(filepath.Join(s.dir, aiFileName), s.ai); err != nil {
		s.ai = prev
		return AIWorkspaceView{}, err
	}
	return toWorkspaceView(s.ai, s.key), nil
}

// AddAIProvider 新增一个独立的 AI 供应商条目（独立 AES-256-GCM 加密 API Key）。
func (s *Store) AddAIProvider(in AIProviderInput) (AIProviderView, error) {
	format := normalizeAIFormat(in.Format)
	baseURL := strings.TrimRight(strings.TrimSpace(in.BaseURL), "/")
	if err := validateAIFormatAndURL(format, baseURL, in.Enabled); err != nil {
		return AIProviderView{}, err
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		return AIProviderView{}, errors.New("供应商名称不能为空")
	}
	presetKey := strings.TrimSpace(in.PresetKey)
	if presetKey == "" {
		presetKey = "custom"
	}
	id, err := newAIProviderID()
	if err != nil {
		return AIProviderView{}, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	keyEnc := ""
	if k := strings.TrimSpace(in.APIKey); k != "" {
		keyEnc, err = encryptString(s.key, k)
		if err != nil {
			return AIProviderView{}, err
		}
	}
	models := normalizeModels(in.Models)
	rec := storedAIProvider{
		ID:        id,
		PresetKey: presetKey,
		Name:      name,
		Format:    format,
		BaseURL:   baseURL,
		APIKeyEnc: keyEnc,
		APIKeyURL: sanitizeAPIKeyURL(in.APIKeyURL),
		Enabled:   in.Enabled,
		Models:    models,
		UpdatedAt: nowUTC(),
	}
	prev := s.ai
	activeIdx := findProviderIdx(&s.ai, s.ai.ActiveProviderID)
	s.ai.Providers = append(append([]storedAIProvider(nil), s.ai.Providers...), rec)
	if activeIdx < 0 || (rec.Enabled && !s.ai.Providers[activeIdx].Enabled) {
		s.ai.ActiveProviderID = rec.ID
		s.ai.ActiveModelID = firstEnabledModelID(rec.Models)
	}
	if err := saveJSONFile(filepath.Join(s.dir, aiFileName), s.ai); err != nil {
		s.ai = prev
		return AIProviderView{}, err
	}
	return toProviderView(rec, s.key), nil
}

// UpdateAIProvider 更新指定供应商配置；未传 APIKey 时保留原有密文。
func (s *Store) UpdateAIProvider(id string, in AIProviderInput) (AIProviderView, error) {
	format := normalizeAIFormat(in.Format)
	baseURL := strings.TrimRight(strings.TrimSpace(in.BaseURL), "/")
	if err := validateAIFormatAndURL(format, baseURL, in.Enabled); err != nil {
		return AIProviderView{}, err
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		return AIProviderView{}, errors.New("供应商名称不能为空")
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	idx := findProviderIdx(&s.ai, id)
	if idx < 0 {
		return AIProviderView{}, ErrNotFound
	}
	cur := s.ai.Providers[idx]
	var (
		keyEnc string
		err    error
	)
	if in.ClearAPIKey {
		keyEnc = ""
	} else {
		keyEnc, err = encryptIfSet(s.key, cur.APIKeyEnc, strings.TrimSpace(in.APIKey))
		if err != nil {
			return AIProviderView{}, err
		}
	}
	presetKey := cur.PresetKey
	if pk := strings.TrimSpace(in.PresetKey); pk != "" {
		presetKey = pk
	}
	apiKeyURL := cur.APIKeyURL
	if strings.TrimSpace(in.APIKeyURL) != "" {
		apiKeyURL = sanitizeAPIKeyURL(in.APIKeyURL)
	}
	rec := storedAIProvider{
		ID:        cur.ID,
		PresetKey: presetKey,
		Name:      name,
		Format:    format,
		BaseURL:   baseURL,
		APIKeyEnc: keyEnc,
		APIKeyURL: apiKeyURL,
		Enabled:   in.Enabled,
		Models:    normalizeModels(in.Models),
		UpdatedAt: nowUTC(),
	}
	prev := s.ai
	nextProviders := append([]storedAIProvider(nil), s.ai.Providers...)
	nextProviders[idx] = rec
	s.ai.Providers = nextProviders
	s.ensureActivePointersLocked()
	if err := saveJSONFile(filepath.Join(s.dir, aiFileName), s.ai); err != nil {
		s.ai = prev
		return AIProviderView{}, err
	}
	return toProviderView(rec, s.key), nil
}

// DeleteAIProvider 删除指定供应商条目；若删除的是当前激活项则自动回退至其余可用供应商。
func (s *Store) DeleteAIProvider(id string) (AIWorkspaceView, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx := findProviderIdx(&s.ai, id)
	if idx < 0 {
		return AIWorkspaceView{}, ErrNotFound
	}
	prev := s.ai
	nextProviders := make([]storedAIProvider, 0, len(s.ai.Providers)-1)
	nextProviders = append(nextProviders, s.ai.Providers[:idx]...)
	nextProviders = append(nextProviders, s.ai.Providers[idx+1:]...)
	s.ai.Providers = nextProviders
	if s.ai.ActiveProviderID == id {
		s.ai.ActiveProviderID = ""
		s.ai.ActiveModelID = ""
	}
	s.ensureActivePointersLocked()
	if err := saveJSONFile(filepath.Join(s.dir, aiFileName), s.ai); err != nil {
		s.ai = prev
		return AIWorkspaceView{}, err
	}
	return toWorkspaceView(s.ai, s.key), nil
}

func activeProviderLocked(ws *storedAIWorkspace) (storedAIProvider, bool) {
	if len(ws.Providers) == 0 {
		return storedAIProvider{}, false
	}
	idx := findProviderIdx(ws, ws.ActiveProviderID)
	if idx < 0 {
		return ws.Providers[0], true
	}
	return ws.Providers[idx], true
}

// GetAIConfigView 返回映射自当前激活供应商与模型的脱敏单配置视图（向后兼容）。
func (s *Store) GetAIConfigView() AIConfigView {
	s.mu.RLock()
	defer s.mu.RUnlock()
	p, ok := activeProviderLocked(&s.ai)
	if !ok {
		return AIConfigView{
			Enabled:    s.ai.Enabled,
			Format:     AIFormatOpenAI,
			MaxTokens:  s.ai.MaxTokens,
			TimeoutSec: s.ai.TimeoutSec,
		}
	}
	model := s.ai.ActiveModelID
	if model == "" {
		model = firstEnabledModelID(p.Models)
	}
	return AIConfigView{
		Enabled:    isProviderReady(p, model),
		Format:     p.Format,
		BaseURL:    p.BaseURL,
		Model:      model,
		HasAPIKey:  p.APIKeyEnc != "",
		MaxTokens:  s.ai.MaxTokens,
		TimeoutSec: s.ai.TimeoutSec,
		UpdatedAt:  p.UpdatedAt,
	}
}

// GetAIConfig 返回供内部 LLM 请求使用的已解密当前激活 AI 配置。
func (s *Store) GetAIConfig() AIConfig {
	s.mu.RLock()
	p, ok := activeProviderLocked(&s.ai)
	activeModel := s.ai.ActiveModelID
	maxTokens := s.ai.MaxTokens
	timeoutSec := s.ai.TimeoutSec
	key := s.key
	defaultModel := ""
	if ok && activeModel == "" {
		defaultModel = firstEnabledModelID(p.Models)
	}
	s.mu.RUnlock()

	if !ok {
		return AIConfig{
			Enabled:    false,
			Format:     AIFormatOpenAI,
			MaxTokens:  maxTokens,
			TimeoutSec: timeoutSec,
		}
	}
	apiKey, err := decryptString(key, p.APIKeyEnc)
	if err != nil {
		log.Printf("解密已保存的 AI API Key 失败: %v", err)
		apiKey = ""
	}
	model := activeModel
	if model == "" {
		model = defaultModel
	}
	if model == "" && len(p.Models) > 0 {
		model = p.Models[0].ID
	}
	return AIConfig{
		Enabled:    isProviderReady(p, model),
		Format:     p.Format,
		BaseURL:    p.BaseURL,
		Model:      model,
		APIKey:     apiKey,
		MaxTokens:  maxTokens,
		TimeoutSec: timeoutSec,
	}
}

// SaveAIConfig 兼容旧版单配置 PUT /api/ai/config：更新或创建对应供应商并设为当前激活。
func (s *Store) SaveAIConfig(in AIConfigInput) (AIConfigView, error) {
	in = normalizeAIInput(in)
	if err := validateAIInput(in, in.Enabled); err != nil {
		return AIConfigView{}, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	prev := s.ai

	idx := -1
	if in.ProviderID != "" {
		idx = findProviderIdx(&s.ai, in.ProviderID)
	} else if s.ai.ActiveProviderID != "" {
		idx = findProviderIdx(&s.ai, s.ai.ActiveProviderID)
	}

	var cur storedAIProvider
	if idx >= 0 {
		cur = s.ai.Providers[idx]
	} else {
		id, err := newAIProviderID()
		if err != nil {
			return AIConfigView{}, err
		}
		presetKey, name := guessPresetKeyAndName(in.Format, in.BaseURL)
		cur = storedAIProvider{
			ID:        id,
			PresetKey: presetKey,
			Name:      name,
			Enabled:   true,
		}
	}

	var (
		keyEnc string
		err    error
	)
	if in.ClearAPIKey {
		keyEnc = ""
	} else {
		keyEnc, err = encryptIfSet(s.key, cur.APIKeyEnc, in.APIKey)
		if err != nil {
			return AIConfigView{}, err
		}
	}
	models := slices.Clone(cur.Models)
	if in.Model != "" {
		found := false
		for i := range models {
			if models[i].ID == in.Model {
				models[i].Enabled = true
				found = true
				break
			}
		}
		if !found {
			models = append(models, AIModelEntry{ID: in.Model, Enabled: true})
		}
	}
	providerEnabled := cur.Enabled
	if in.Enabled {
		providerEnabled = true
	}
	rec := storedAIProvider{
		ID:        cur.ID,
		PresetKey: cur.PresetKey,
		Name:      cur.Name,
		Format:    in.Format,
		BaseURL:   in.BaseURL,
		APIKeyEnc: keyEnc,
		APIKeyURL: cur.APIKeyURL,
		Enabled:   providerEnabled,
		Models:    normalizeModels(models),
		UpdatedAt: nowUTC(),
	}
	nextProviders := append([]storedAIProvider(nil), s.ai.Providers...)
	if idx >= 0 {
		nextProviders[idx] = rec
	} else {
		nextProviders = append(nextProviders, rec)
	}
	s.ai.Providers = nextProviders
	s.ai.Enabled = in.Enabled
	s.ai.ActiveProviderID = rec.ID
	s.ai.ActiveModelID = in.Model
	s.ai.MaxTokens = in.MaxTokens
	s.ai.TimeoutSec = in.TimeoutSec
	if err := saveJSONFile(filepath.Join(s.dir, aiFileName), s.ai); err != nil {
		s.ai = prev
		return AIConfigView{}, err
	}
	return AIConfigView{
		Enabled:    s.ai.Enabled,
		Format:     rec.Format,
		BaseURL:    rec.BaseURL,
		Model:      s.ai.ActiveModelID,
		HasAPIKey:  rec.APIKeyEnc != "",
		MaxTokens:  s.ai.MaxTokens,
		TimeoutSec: s.ai.TimeoutSec,
		UpdatedAt:  rec.UpdatedAt,
	}, nil
}

// MergeAIConfigForTest 仅在目标协议与主机端口一致时复用对应供应商已保存的 API Key。
func (s *Store) MergeAIConfigForTest(in AIConfigInput) (AIConfig, error) {
	in = normalizeAIInput(in)
	if err := validateAIInput(in, true); err != nil {
		return AIConfig{}, err
	}
	apiKey := in.APIKey
	if apiKey == "" && !in.ClearAPIKey {
		s.mu.RLock()
		var (
			p  storedAIProvider
			ok bool
		)
		if in.ProviderID != "" {
			if idx := findProviderIdx(&s.ai, in.ProviderID); idx >= 0 {
				p = s.ai.Providers[idx]
				ok = true
			} else {
				s.mu.RUnlock()
				return AIConfig{}, ErrNotFound
			}
		}
		key := s.key
		s.mu.RUnlock()

		if ok && p.APIKeyEnc != "" && p.Format == in.Format && sameURLOrigin(p.BaseURL, in.BaseURL) {
			if decrypted, err := decryptString(key, p.APIKeyEnc); err == nil {
				apiKey = decrypted
			}
		}
	}
	return AIConfig{
		Enabled:    true,
		Format:     in.Format,
		BaseURL:    in.BaseURL,
		Model:      in.Model,
		APIKey:     apiKey,
		MaxTokens:  in.MaxTokens,
		TimeoutSec: in.TimeoutSec,
	}, nil
}

// GetMCPConfig 返回持久化的本地 HTTP MCP 配置与 Bearer 令牌。
func (s *Store) GetMCPConfig() (MCPConfig, error) {
	s.mu.RLock()
	cfg := s.mcp
	s.mu.RUnlock()
	if cfg.Token != "" {
		return cfg, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.loadOrInitMCP(); err != nil {
		return MCPConfig{}, err
	}
	return s.mcp, nil
}

// UpdateMCPConfig 更新 HTTP MCP 启用状态，并可选轮换 Bearer 令牌。
func (s *Store) UpdateMCPConfig(enabled *bool, rotateToken bool) (MCPConfig, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := s.mcp
	if enabled != nil {
		next.Enabled = *enabled
	}
	if rotateToken || len(next.Token) < 32 {
		tok, err := generateRandomHex(32)
		if err != nil {
			return MCPConfig{}, err
		}
		next.Token = tok
	}
	if err := saveJSONFile(filepath.Join(s.dir, mcpFileName), next); err != nil {
		return MCPConfig{}, err
	}
	s.mcp = next
	return next, nil
}
