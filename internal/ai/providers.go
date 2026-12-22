package ai

import "devdeck/internal/store"

// ProviderPreset 描述内置主流模型服务商预设信息，作为前后端单一数据源。
type ProviderPreset struct {
	Key          string               `json:"key"`
	Group        string               `json:"group"`
	Label        string               `json:"label"`
	Format       string               `json:"format"`
	BaseURL      string               `json:"baseUrl"`
	AltBaseURLs  map[string]string    `json:"altBaseUrls,omitempty"`
	APIKeyURL    string               `json:"apiKeyUrl,omitempty"`
	PresetModels []store.AIModelEntry `json:"presetModels,omitempty"`
	Hint         string               `json:"hint,omitempty"`
}

// Presets 返回精简后的主流供应商及「创建自定义供应商」预设。
func Presets() []ProviderPreset {
	return []ProviderPreset{
		{
			Key:       "openai",
			Group:     "国际主流",
			Label:     "OpenAI",
			Format:    store.AIFormatOpenAI,
			BaseURL:   "https://api.openai.com/v1",
			APIKeyURL: "https://platform.openai.com/api-keys",
			PresetModels: []store.AIModelEntry{
				{ID: "gpt-4.1", ContextTag: "1M", Vision: true, Enabled: true},
				{ID: "gpt-4.1-mini", ContextTag: "1M", Vision: true, Enabled: true},
				{ID: "gpt-5", Reasoning: true, Enabled: true},
				{ID: "o4-mini", Reasoning: true, Enabled: true},
			},
		},
		{
			Key:       "claude",
			Group:     "国际主流",
			Label:     "Claude",
			Format:    store.AIFormatAnthropic,
			BaseURL:   "https://api.anthropic.com",
			APIKeyURL: "https://console.anthropic.com/settings/keys",
			PresetModels: []store.AIModelEntry{
				{ID: "claude-sonnet-5-6", ContextTag: "200K", Vision: true, Enabled: true},
				{ID: "claude-opus-5-6", ContextTag: "200K", Vision: true, Enabled: true},
				{ID: "claude-haiku-5-5", ContextTag: "200K", Enabled: true},
			},
		},
		{
			Key:       "gemini",
			Group:     "国际主流",
			Label:     "Google Gemini",
			Format:    store.AIFormatGemini,
			BaseURL:   "https://generativelanguage.googleapis.com",
			APIKeyURL: "https://aistudio.google.com/app/apikey",
			PresetModels: []store.AIModelEntry{
				{ID: "gemini-3.8-flash", ContextTag: "1M", Vision: true, Enabled: true},
				{ID: "gemini-3.5-flash-lite", ContextTag: "1M", Vision: true, Enabled: true},
				{ID: "gemini-4-hydrogen", ContextTag: "1M", Reasoning: true, Enabled: true},
			},
			Hint: "使用原生 Gemini API（x-goog-api-key）",
		},
		{
			Key:       "openrouter",
			Group:     "国际主流",
			Label:     "OpenRouter",
			Format:    store.AIFormatOpenAI,
			BaseURL:   "https://openrouter.ai/api/v1",
			APIKeyURL: "https://openrouter.ai/keys",
			PresetModels: []store.AIModelEntry{
				{ID: "anthropic/claude-sonnet-4", ContextTag: "200K", Enabled: true},
				{ID: "openai/gpt-4.1", ContextTag: "1M", Enabled: true},
				{ID: "deepseek/deepseek-chat", Enabled: true},
			},
		},
		{
			Key:     "deepseek",
			Group:   "国产主流",
			Label:   "DeepSeek",
			Format:  store.AIFormatAnthropic,
			BaseURL: "https://api.deepseek.com/anthropic",
			AltBaseURLs: map[string]string{
				store.AIFormatAnthropic: "https://api.deepseek.com/anthropic",
				store.AIFormatOpenAI:    "https://api.deepseek.com/v1",
			},
			APIKeyURL: "https://platform.deepseek.com/api_keys",
			PresetModels: []store.AIModelEntry{
				{ID: "deepseek-flash", ContextTag: "1M", Vision: true, Enabled: true},
				{ID: "deepseek-v4-pro", ContextTag: "1M", Reasoning: true, Enabled: true},
			},
			Hint: "支持在卡片内自由切换 Anthropic Messages 或 OpenAI 兼容格式",
		},
		{
			Key:       "qwen",
			Group:     "国产主流",
			Label:     "阿里云百炼",
			Format:    store.AIFormatOpenAI,
			BaseURL:   "https://dashscope.aliyuncs.com/compatible-mode/v1",
			APIKeyURL: "https://bailian.console.aliyun.com/",
			PresetModels: []store.AIModelEntry{
				{ID: "qwen-plus", ContextTag: "128K", Enabled: true},
				{ID: "qwen-max", ContextTag: "128K", Enabled: true},
				{ID: "qwen-turbo", ContextTag: "1M", Enabled: true},
			},
		},
		{
			Key:       "zhipu",
			Group:     "国产主流",
			Label:     "智谱 GLM",
			Format:    store.AIFormatOpenAI,
			BaseURL:   "https://open.bigmodel.cn/api/paas/v4",
			APIKeyURL: "https://open.bigmodel.cn/usercenter/apikeys",
			PresetModels: []store.AIModelEntry{
				{ID: "glm-4.5", ContextTag: "128K", Enabled: true},
				{ID: "glm-5", Reasoning: true, Enabled: true},
			},
		},
		{
			Key:       "kimi",
			Group:     "国产主流",
			Label:     "Kimi",
			Format:    store.AIFormatOpenAI,
			BaseURL:   "https://api.moonshot.cn/v1",
			APIKeyURL: "https://platform.moonshot.cn/console/api-keys",
			PresetModels: []store.AIModelEntry{
				{ID: "kimi-k2.6", ContextTag: "256K", Enabled: true},
				{ID: "kimi-k3.1-pro", ContextTag: "1M", Reasoning: true, Enabled: true},
			},
		},
		{
			Key:       "doubao",
			Group:     "国产主流",
			Label:     "火山方舟（豆包）",
			Format:    store.AIFormatOpenAI,
			BaseURL:   "https://ark.cn-beijing.volces.com/api/v3",
			APIKeyURL: "https://console.volcengine.com/ark",
			Hint:      "请添加火山方舟推理接入点 ID（ep-...）或已开通模型名",
		},
		{
			Key:     "minimax",
			Group:   "国产主流",
			Label:   "MiniMax",
			Format:  store.AIFormatOpenAI,
			BaseURL: "https://api.minimaxi.com/v1",
			AltBaseURLs: map[string]string{
				store.AIFormatOpenAI: "https://api.minimaxi.com/v1",
			},
			APIKeyURL: "https://platform.minimaxi.com/",
			PresetModels: []store.AIModelEntry{
				{ID: "MiniMax-M1", ContextTag: "1M", Reasoning: true, Enabled: true},
			},
		},
		{
			Key:     "custom",
			Group:   "自定义",
			Label:   "创建自定义供应商",
			Format:  store.AIFormatOpenAI,
			BaseURL: "",
			Hint:    "支持任意兼容 OpenAI、Anthropic 或 Gemini 协议的服务地址",
		},
	}
}
