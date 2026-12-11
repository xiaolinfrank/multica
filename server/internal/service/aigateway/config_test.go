package aigateway

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
)

func TestTokenHubSearchConfig(t *testing.T) {
	env := map[string]string{
		"AI_GATEWAY_ENABLED": "true", "AI_GATEWAY_LLM_API_KEY": "llm-test-key",
		"AI_GATEWAY_SEARCH_PROVIDER":          " Tencent-TokenHub ",
		"AI_GATEWAY_SEARCH_FALLBACK_PROVIDER": "tencent-tokenhub",
	}
	load := func() Config {
		t.Helper()
		cfg, err := LoadConfig(func(key string) string { return env[key] })
		if err != nil {
			t.Fatal(err)
		}
		return cfg
	}
	cfg := load()
	if cfg.WebSearchEnabled() || cfg.HasSearchFallback() || cfg.EffectiveSearchAPIKey() != "" {
		t.Fatal("TokenHub must require explicit credentials for both routes")
	}
	if cfg.EffectiveSearchEndpoint() != DefaultTokenHubSearchEndpoint || cfg.EffectiveSearchModel() != DefaultTokenHubSearchModel {
		t.Fatal("expected TokenHub endpoint and model defaults")
	}
	env["AI_GATEWAY_SEARCH_API_KEY"] = " primary-test-key "
	env["AI_GATEWAY_SEARCH_ENDPOINT"] = " https://example.test/v1/// "
	env["AI_GATEWAY_SEARCH_MODEL"] = " primary-model "
	env["AI_GATEWAY_SEARCH_FALLBACK_API_KEY"] = " fallback-test-key "
	env["AI_GATEWAY_SEARCH_FALLBACK_ENDPOINT"] = " https://fallback.example.test/custom/// "
	cfg = load()
	if !cfg.WebSearchEnabled() || !cfg.HasSearchFallback() || cfg.EffectiveSearchAPIKey() != "primary-test-key" ||
		cfg.EffectiveSearchEndpoint() != "https://example.test/v1/responses" || cfg.EffectiveSearchModel() != "primary-model" {
		t.Fatal("unexpected TokenHub primary configuration")
	}
	if cfg.searchFallbackConfig().EffectiveSearchModel() != DefaultTokenHubSearchModel {
		t.Fatal("fallback must use the TokenHub model default when unspecified")
	}
	env["AI_GATEWAY_SEARCH_FALLBACK_MODEL"] = " fallback-model "
	fallback := load().searchFallbackConfig()
	if fallback.EffectiveSearchModel() != "fallback-model" || fallback.EffectiveSearchAPIKey() != "fallback-test-key" ||
		fallback.EffectiveSearchEndpoint() != "https://fallback.example.test/custom" {
		t.Fatal("unexpected TokenHub fallback configuration")
	}
}

func TestImageUpstreamConfigValidationAndRedaction(t *testing.T) {
	for _, test := range []struct{ name, raw, errorText string }{
		{"object", `{}`, "expected an array"},
		{"null", `null`, "expected an array"},
		{"model required", `[{"model":"bayclaw-managed/"}]`, "non-empty, unique model"},
		{"duplicate", `[{"model":"a"},{"model":"bayclaw-managed/a"}]`, "non-empty, unique model"},
		{"protocol", `[{"model":"a","protocol":"other"}]`, "unsupported protocol"},
		{"env prefix", `[{"model":"a","apiKeyEnv":" OTHER_API_KEY "}]`, "apiKeyEnv must start with AI_GATEWAY_"},
		{"env prefix with explicit key", `[{"model":"a","apiKeyEnv":"OTHER_API_KEY","apiKey":"test-key"}]`, "apiKeyEnv must start with AI_GATEWAY_"},
	} {
		t.Run(test.name, func(t *testing.T) {
			_, err := LoadConfig(func(key string) string {
				if key == "AI_GATEWAY_IMAGE_UPSTREAMS_JSON" {
					return test.raw
				}
				if key == "OTHER_API_KEY" {
					t.Error("read an environment variable outside the AI gateway prefix")
				}
				return ""
			})
			if err == nil || !strings.Contains(err.Error(), test.errorText) || strings.Contains(err.Error(), "test-key") {
				t.Fatalf("unexpected validation error: %v", err)
			}
		})
	}
	env := map[string]string{
		"AI_GATEWAY_IMAGE_UPSTREAMS_JSON": `[{"model":"a","apiKeyEnv":" AI_GATEWAY_TEST_KEY "},{"model":"b","apiKeyEnv":"AI_GATEWAY_TEST_KEY","apiKey":" inline-fixture-key "}]`,
		"AI_GATEWAY_TEST_KEY":             " env-fixture-key ",
	}
	cfg, err := LoadConfig(func(key string) string { return env[key] })
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Image.Upstreams[0].APIKey != "env-fixture-key" || cfg.Image.Upstreams[1].APIKey != "inline-fixture-key" {
		t.Fatal("expected a resolved environment key and an explicit key override")
	}
	for _, value := range []any{cfg.Image, cfg.Image.Upstreams, cfg.ResolveImageTarget("a", false)} {
		for _, format := range []string{"%v", "%+v", "%#v"} {
			if strings.Contains(fmt.Sprintf(format, value), "fixture-key") {
				t.Fatal("image credentials appeared in formatted output")
			}
		}
	}
	encoded, err := json.Marshal(cfg.Image)
	if err != nil || strings.Contains(strings.ToLower(string(encoded)), "upstreams") || strings.Contains(string(encoded), "fixture-key") {
		t.Fatal("image configuration exposed upstream routes in JSON")
	}
}

func TestSearchProviderConfig(t *testing.T) {
	env := map[string]string{
		"AI_GATEWAY_ENABLED": "true", "AI_GATEWAY_SEARCH_PROVIDER": " Magpie ",
		"AI_GATEWAY_LLM_BASE_URL": "https://example.test/custom/v1/", "AI_GATEWAY_LLM_API_KEY": " test-llm-key ",
		"AI_GATEWAY_SEARCH_FALLBACK_PROVIDER": "tavily", "AI_GATEWAY_SEARCH_FALLBACK_API_KEY": "test-fallback-key",
	}
	getenv := func(key string) string { return env[key] }
	cfg, err := LoadConfig(getenv)
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.WebSearchEnabled() || !cfg.HasSearchFallback() || cfg.EffectiveSearchEndpoint() != "https://example.test/custom/mcp/magpie/web-search" || cfg.EffectiveSearchAPIKey() != "test-llm-key" {
		t.Fatal("expected Magpie endpoint and key derived from LLM config, with Tavily fallback")
	}
	cfg.SearchEndpoint, cfg.SearchAPIKey = "https://example.test/search", "test-search-key"
	if cfg.EffectiveSearchEndpoint() != cfg.SearchEndpoint || cfg.EffectiveSearchAPIKey() != cfg.SearchAPIKey {
		t.Fatal("explicit search endpoint and key should take precedence")
	}
	cfg.SearchProvider = ""
	if !cfg.WebSearchEnabled() || cfg.searchFallbackConfig().EffectiveSearchEndpoint() != defaultTavilyEndpoint {
		t.Fatal("expected fallback-only search to be enabled")
	}
	env["AI_GATEWAY_SEARCH_FALLBACK_PROVIDER"] = "unsupported"
	if _, err := LoadConfig(getenv); err == nil {
		t.Fatal("expected invalid fallback provider to be rejected")
	}
}

func TestLoadConfig_Defaults(t *testing.T) {
	cfg, err := LoadConfig(func(string) string { return "" })
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cfg.Enabled {
		t.Fatal("expected Enabled=false by default")
	}
	if cfg.DefaultDailyTokens != DefaultDailyTokens {
		t.Fatalf("DefaultDailyTokens = %d, want %d", cfg.DefaultDailyTokens, DefaultDailyTokens)
	}
	if cfg.DefaultDailySearches != DefaultDailySearches {
		t.Fatalf("DefaultDailySearches = %d, want %d", cfg.DefaultDailySearches, DefaultDailySearches)
	}
	if cfg.SearchWorkspace != DefaultSearchWorkspace {
		t.Fatalf("SearchWorkspace = %q, want %q", cfg.SearchWorkspace, DefaultSearchWorkspace)
	}
	if cfg.SearchServiceID != DefaultSearchServiceID {
		t.Fatalf("SearchServiceID = %q, want %q", cfg.SearchServiceID, DefaultSearchServiceID)
	}
	if cfg.SearchContentType != DefaultSearchContent {
		t.Fatalf("SearchContentType = %q, want %q", cfg.SearchContentType, DefaultSearchContent)
	}
	if cfg.SearchWay != DefaultSearchWay {
		t.Fatalf("SearchWay = %q, want %q", cfg.SearchWay, DefaultSearchWay)
	}
	if cfg.IsAdminEmail("anyone@example.com") {
		t.Fatal("empty admin emails must fail closed")
	}
	if cfg.LLMEnabled() || cfg.EmbeddingEnabled() || cfg.WebSearchEnabled() {
		t.Fatal("capabilities must be disabled when AI_GATEWAY_ENABLED=false")
	}
}

func TestLoadConfig_FullAndFallbacks(t *testing.T) {
	env := map[string]string{
		"AI_GATEWAY_ENABLED":                "true",
		"AI_GATEWAY_LLM_BASE_URL":           "http://127.0.0.1:3425/v1/",
		"AI_GATEWAY_LLM_API_KEY":            "upstream-llm-key",
		"AI_GATEWAY_UPSTREAM_USER_AGENT":    "openclaw/2026.11.1",
		"AI_GATEWAY_UPSTREAM_HEADERS_JSON":  `{"X-App":"cli","x-stainless-lang":"js"}`,
		"AI_GATEWAY_LLM_MODELS_JSON":        `[{"id":"group/star-chat","name":"Star Chat","api":"openai-completions","contextWindow":1000000,"contextTokens":500000,"reasoning":true,"input":["text","image"],"default":true}]`,
		"AI_GATEWAY_EMBEDDING_MODEL":        "vendor/text-embedding-4b",
		"AI_GATEWAY_EMBEDDING_DIMENSIONS":   "2560",
		"AI_GATEWAY_SEARCH_PROVIDER":        "aliyun-opensearch",
		"AI_GATEWAY_SEARCH_ENDPOINT":        "https://search.example.test/",
		"AI_GATEWAY_SEARCH_API_KEY":         "search-key",
		"AI_GATEWAY_SEARCH_WORKSPACE":       "custom-ws",
		"AI_GATEWAY_SEARCH_SERVICE_ID":      "ops-custom-001",
		"AI_GATEWAY_SEARCH_CONTENT_TYPE":    "mainText",
		"AI_GATEWAY_SEARCH_WAY":             "lite",
		"AI_GATEWAY_DEFAULT_DAILY_TOKENS":   "0",
		"AI_GATEWAY_DEFAULT_DAILY_SEARCHES": "50",
		"AI_GATEWAY_ADMIN_EMAILS":           "Admin@Example.com, ops@example.com ",
	}

	cfg, err := LoadConfig(func(k string) string { return env[k] })
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !cfg.Enabled || !cfg.LLMEnabled() || !cfg.EmbeddingEnabled() || !cfg.WebSearchEnabled() {
		t.Fatalf("expected all capabilities enabled: %+v", cfg)
	}
	if cfg.EffectiveEmbeddingBaseURL() != "http://127.0.0.1:3425/v1" {
		t.Fatalf("EffectiveEmbeddingBaseURL = %q", cfg.EffectiveEmbeddingBaseURL())
	}
	if cfg.EffectiveEmbeddingAPIKey() != "upstream-llm-key" {
		t.Fatalf("EffectiveEmbeddingAPIKey = %q", cfg.EffectiveEmbeddingAPIKey())
	}
	if cfg.UpstreamUserAgent != "openclaw/2026.11.1" {
		t.Fatalf("UpstreamUserAgent = %q, want openclaw/2026.11.1", cfg.UpstreamUserAgent)
	}
	if cfg.UpstreamHeaders["X-App"] != "cli" || cfg.UpstreamHeaders["X-Stainless-Lang"] != "js" {
		t.Fatalf("unexpected UpstreamHeaders = %#v", cfg.UpstreamHeaders)
	}
	if len(cfg.LLMModels) != 1 || cfg.LLMModels[0].ContextWindow != 1000000 || cfg.LLMModels[0].ContextTokens != 500000 {
		t.Fatalf("unexpected LLMModels = %+v", cfg.LLMModels)
	}
	if cfg.EmbeddingDimensions != 2560 {
		t.Fatalf("EmbeddingDimensions = %d, want 2560", cfg.EmbeddingDimensions)
	}
	if cfg.DefaultDailyTokens != 0 {
		t.Fatalf("DefaultDailyTokens = %d, want 0 (unlimited)", cfg.DefaultDailyTokens)
	}
	if cfg.DefaultDailySearches != 50 {
		t.Fatalf("DefaultDailySearches = %d, want 50", cfg.DefaultDailySearches)
	}
	if !cfg.IsAdminEmail("admin@example.com") || !cfg.IsAdminEmail("OPS@EXAMPLE.COM") {
		t.Fatal("expected case-insensitive admin email match")
	}
	if cfg.IsAdminEmail("user@example.com") {
		t.Fatal("non-admin email should not match")
	}
}

func TestLoadConfig_NormalizesModelContextLimits(t *testing.T) {
	env := map[string]string{
		"AI_GATEWAY_LLM_MODELS_JSON": `[
			{"id":"group/clamped","name":"Clamped","contextWindow":500000,"contextTokens":1000000},
			{"id":"group/negative","name":"Negative","contextWindow":-100,"contextTokens":-50}
		]`,
	}
	cfg, err := LoadConfig(func(k string) string { return env[k] })
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(cfg.LLMModels) != 2 {
		t.Fatalf("expected 2 models, got %d", len(cfg.LLMModels))
	}
	if cfg.LLMModels[0].ContextWindow != 500000 || cfg.LLMModels[0].ContextTokens != 500000 {
		t.Fatalf("expected contextTokens clamped to contextWindow, got %+v", cfg.LLMModels[0])
	}
	if cfg.LLMModels[1].ContextWindow != 0 || cfg.LLMModels[1].ContextTokens != 0 {
		t.Fatalf("expected negative context values clamped to 0, got %+v", cfg.LLMModels[1])
	}
}

func TestLoadConfig_ValidationErrors(t *testing.T) {
	cases := []struct {
		name string
		env  map[string]string
	}{
		{"invalid models json", map[string]string{"AI_GATEWAY_LLM_MODELS_JSON": `{bad`}},
		{"negative dimensions", map[string]string{"AI_GATEWAY_EMBEDDING_DIMENSIONS": "-1"}},
		{"negative daily tokens", map[string]string{"AI_GATEWAY_DEFAULT_DAILY_TOKENS": "-10"}},
		{"negative daily searches", map[string]string{"AI_GATEWAY_DEFAULT_DAILY_SEARCHES": "-5"}},
		{"unsupported search provider", map[string]string{"AI_GATEWAY_SEARCH_PROVIDER": "unknown-provider"}},
		{"invalid upstream user agent crlf", map[string]string{"AI_GATEWAY_UPSTREAM_USER_AGENT": "openclaw\r\nX-Injected: 1"}},
		{"invalid upstream headers json", map[string]string{"AI_GATEWAY_UPSTREAM_HEADERS_JSON": `{bad`}},
		{"reserved upstream header authorization", map[string]string{"AI_GATEWAY_UPSTREAM_HEADERS_JSON": `{"Authorization":"Bearer hijack"}`}},
		{"reserved upstream header x-api-key", map[string]string{"AI_GATEWAY_UPSTREAM_HEADERS_JSON": `{"x-api-key":"hijack"}`}},
		{"invalid upstream header name", map[string]string{"AI_GATEWAY_UPSTREAM_HEADERS_JSON": `{"Bad Header":"v"}`}},
		{"invalid upstream header value crlf", map[string]string{"AI_GATEWAY_UPSTREAM_HEADERS_JSON": `{"X-App":"cli\nInjected: 1"}`}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := LoadConfig(func(k string) string { return tc.env[k] })
			if err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
		})
	}
}

func TestNewServiceConfiguresHTTP2KeepAlivePing(t *testing.T) {
	svc := NewService(Config{})
	for _, tc := range []struct {
		name   string
		client *http.Client
	}{
		{"LLMHTTPClient", svc.LLMHTTPClient},
		{"ImageHTTPClient", svc.ImageHTTPClient},
		{"SearchClient", svc.SearchClient.httpClient},
		{"ttsHTTPClient", svc.ttsHTTPClient},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tr, ok := tc.client.Transport.(*http.Transport)
			if !ok {
				t.Fatalf("expected *http.Transport, got %T", tc.client.Transport)
			}
			if !tr.ForceAttemptHTTP2 {
				t.Fatal("expected ForceAttemptHTTP2=true")
			}
			if tr.HTTP2 == nil {
				t.Fatal("expected HTTP2 config to be initialized")
			}
			if tr.HTTP2.SendPingTimeout != DefaultHTTP2SendPingTimeout || tr.HTTP2.PingTimeout != DefaultHTTP2PingTimeout {
				t.Fatalf("unexpected HTTP2 ping config: SendPingTimeout=%v PingTimeout=%v", tr.HTTP2.SendPingTimeout, tr.HTTP2.PingTimeout)
			}
		})
	}
}
