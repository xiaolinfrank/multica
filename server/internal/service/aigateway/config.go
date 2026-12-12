package aigateway

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	DefaultDailyTokens          int64 = 2000000
	DefaultDailySearches        int   = 200
	DefaultSearchWorkspace            = "default"
	DefaultSearchServiceID            = "ops-web-search-001"
	DefaultSearchContent              = "summary"
	DefaultSearchWay                  = "pro"
	DefaultUpstreamDialWait           = 15 * time.Second
	DefaultLLMTotalTimeout            = 10 * time.Minute
	DefaultSearchTimeout              = 20 * time.Second
	DefaultHTTP2SendPingTimeout       = 5 * time.Second
	DefaultHTTP2PingTimeout           = 15 * time.Second
)

const (
	SearchProviderMagpie           = "magpie"
	SearchProviderAliyunOpenSearch = "aliyun-opensearch"
	SearchProviderTavily           = "tavily"
	SearchProviderGenericHTTP      = "generic-http"
	SearchProviderTencentTokenHub  = "tencent-tokenhub"
	DefaultTokenHubSearchEndpoint  = "https://tokenhub.tencentmaas.com/v1/responses"
	DefaultTokenHubSearchModel     = "deepseek-v4.1-flash-1017"
)

// ModelDescriptor defines an upstream model exposed through the managed gateway.
type ModelDescriptor struct {
	SupportsStreamUsage bool     `json:"supportsStreamUsage,omitempty"`
	ID                  string   `json:"id"`
	Name                string   `json:"name"`
	API                 string   `json:"api,omitempty"`
	ContextWindow       int      `json:"contextWindow,omitempty"`
	ContextTokens       int      `json:"contextTokens,omitempty"`
	Reasoning           bool     `json:"reasoning,omitempty"`
	Input               []string `json:"input,omitempty"`
	Default             bool     `json:"default,omitempty"`
}

// ManagedModel is the client-facing model metadata returned in managed-config.
type ManagedModel struct {
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	API           string   `json:"api,omitempty"`
	ContextWindow int      `json:"contextWindow,omitempty"`
	ContextTokens int      `json:"contextTokens,omitempty"`
	Reasoning     bool     `json:"reasoning,omitempty"`
	Input         []string `json:"input,omitempty"`
}

// Config is the immutable server-side configuration for the managed AI gateway.
type Config struct {
	Metering               MeteringConfig
	Enabled                bool
	LLMBaseURL             string
	LLMAPIKey              string
	LLMModels              []ModelDescriptor
	UpstreamUserAgent      string
	UpstreamHeaders        map[string]string
	EmbeddingBaseURL       string
	EmbeddingAPIKey        string
	EmbeddingModel         string
	EmbeddingDimensions    int
	SearchProvider         string
	SearchEndpoint         string
	SearchAPIKey           string
	SearchModel            string
	SearchFallbackProvider string
	SearchFallbackEndpoint string
	SearchFallbackAPIKey   string `json:"-"`
	SearchFallbackModel    string
	SearchWorkspace        string
	SearchServiceID        string
	SearchContentType      string
	SearchWay              string
	DefaultDailyTokens     int64
	DefaultDailySearches   int
	AdminEmails            []string
	ASR                    ASRConfig
	TTS                    TTSConfig
	Image                  ImageConfig
}

// LoadConfigFromEnv loads AI gateway config from process environment variables.
func LoadConfigFromEnv() (Config, error) {
	return LoadConfig(os.Getenv)
}

// LoadConfig loads AI gateway config using the provided lookup function.
func LoadConfig(getenv func(string) string) (Config, error) {
	asr, err := loadASRConfig(getenv)
	if err != nil {
		return Config{}, err
	}
	tts, err := loadTTSConfig(getenv)
	if err != nil {
		return Config{}, err
	}
	image, err := loadImageConfig(getenv)
	if err != nil {
		return Config{}, err
	}
	metering, err := loadMeteringConfig(getenv)
	if err != nil {
		return Config{}, err
	}
	cfg := Config{
		Metering:               metering,
		ASR:                    asr,
		TTS:                    tts,
		Image:                  image,
		Enabled:                parseBoolEnv(getenv("AI_GATEWAY_ENABLED")),
		LLMBaseURL:             strings.TrimRight(strings.TrimSpace(getenv("AI_GATEWAY_LLM_BASE_URL")), "/"),
		LLMAPIKey:              strings.TrimSpace(getenv("AI_GATEWAY_LLM_API_KEY")),
		UpstreamUserAgent:      strings.TrimSpace(getenv("AI_GATEWAY_UPSTREAM_USER_AGENT")),
		EmbeddingBaseURL:       strings.TrimRight(strings.TrimSpace(getenv("AI_GATEWAY_EMBEDDING_BASE_URL")), "/"),
		EmbeddingAPIKey:        strings.TrimSpace(getenv("AI_GATEWAY_EMBEDDING_API_KEY")),
		EmbeddingModel:         NormalizeModelID(getenv("AI_GATEWAY_EMBEDDING_MODEL")),
		SearchProvider:         strings.ToLower(strings.TrimSpace(getenv("AI_GATEWAY_SEARCH_PROVIDER"))),
		SearchEndpoint:         strings.TrimRight(strings.TrimSpace(getenv("AI_GATEWAY_SEARCH_ENDPOINT")), "/"),
		SearchAPIKey:           strings.TrimSpace(getenv("AI_GATEWAY_SEARCH_API_KEY")),
		SearchModel:            strings.TrimSpace(getenv("AI_GATEWAY_SEARCH_MODEL")),
		SearchFallbackProvider: strings.ToLower(strings.TrimSpace(getenv("AI_GATEWAY_SEARCH_FALLBACK_PROVIDER"))),
		SearchFallbackEndpoint: strings.TrimSpace(getenv("AI_GATEWAY_SEARCH_FALLBACK_ENDPOINT")),
		SearchFallbackAPIKey:   strings.TrimSpace(getenv("AI_GATEWAY_SEARCH_FALLBACK_API_KEY")),
		SearchFallbackModel:    strings.TrimSpace(getenv("AI_GATEWAY_SEARCH_FALLBACK_MODEL")),
		SearchWorkspace:        defaultIfEmpty(strings.TrimSpace(getenv("AI_GATEWAY_SEARCH_WORKSPACE")), DefaultSearchWorkspace),
		SearchServiceID:        defaultIfEmpty(strings.TrimSpace(getenv("AI_GATEWAY_SEARCH_SERVICE_ID")), DefaultSearchServiceID),
		SearchContentType:      normalizeSearchContentType(getenv("AI_GATEWAY_SEARCH_CONTENT_TYPE")),
		SearchWay:              normalizeSearchWay(getenv("AI_GATEWAY_SEARCH_WAY")),
		DefaultDailyTokens:     DefaultDailyTokens,
		DefaultDailySearches:   DefaultDailySearches,
		AdminEmails:            parseEmailList(getenv("AI_GATEWAY_ADMIN_EMAILS")),
	}

	if rawModels := strings.TrimSpace(getenv("AI_GATEWAY_LLM_MODELS_JSON")); rawModels != "" {
		var parsed []ModelDescriptor
		if err := json.Unmarshal([]byte(rawModels), &parsed); err != nil {
			return Config{}, fmt.Errorf("parse AI_GATEWAY_LLM_MODELS_JSON: %w", err)
		}
		cfg.LLMModels = normalizeModelDescriptors(parsed)
	}

	if cfg.UpstreamUserAgent != "" && hasHeaderValueControlChars(cfg.UpstreamUserAgent) {
		return Config{}, fmt.Errorf("parse AI_GATEWAY_UPSTREAM_USER_AGENT: contains invalid control characters")
	}

	if rawHeaders := strings.TrimSpace(getenv("AI_GATEWAY_UPSTREAM_HEADERS_JSON")); rawHeaders != "" {
		var parsed map[string]string
		if err := json.Unmarshal([]byte(rawHeaders), &parsed); err != nil {
			return Config{}, fmt.Errorf("parse AI_GATEWAY_UPSTREAM_HEADERS_JSON: %w", err)
		}
		validated, err := validateUpstreamHeaders(parsed)
		if err != nil {
			return Config{}, fmt.Errorf("parse AI_GATEWAY_UPSTREAM_HEADERS_JSON: %w", err)
		}
		cfg.UpstreamHeaders = validated
	}

	if rawDims := strings.TrimSpace(getenv("AI_GATEWAY_EMBEDDING_DIMENSIONS")); rawDims != "" {
		dims, err := strconv.Atoi(rawDims)
		if err != nil || dims < 0 {
			return Config{}, fmt.Errorf("parse AI_GATEWAY_EMBEDDING_DIMENSIONS: must be a non-negative integer")
		}
		cfg.EmbeddingDimensions = dims
	}

	if rawTokens := strings.TrimSpace(getenv("AI_GATEWAY_DEFAULT_DAILY_TOKENS")); rawTokens != "" {
		v, err := strconv.ParseInt(rawTokens, 10, 64)
		if err != nil || v < 0 {
			return Config{}, fmt.Errorf("parse AI_GATEWAY_DEFAULT_DAILY_TOKENS: must be a non-negative integer")
		}
		cfg.DefaultDailyTokens = v
	}

	if rawSearches := strings.TrimSpace(getenv("AI_GATEWAY_DEFAULT_DAILY_SEARCHES")); rawSearches != "" {
		v, err := strconv.Atoi(rawSearches)
		if err != nil || v < 0 {
			return Config{}, fmt.Errorf("parse AI_GATEWAY_DEFAULT_DAILY_SEARCHES: must be a non-negative integer")
		}
		cfg.DefaultDailySearches = v
	}

	if cfg.SearchProvider != "" && !validSearchProvider(cfg.SearchProvider) {
		return Config{}, fmt.Errorf("unsupported AI_GATEWAY_SEARCH_PROVIDER %q", cfg.SearchProvider)
	}
	if cfg.SearchFallbackProvider != "" && !validSearchProvider(cfg.SearchFallbackProvider) {
		return Config{}, fmt.Errorf("unsupported AI_GATEWAY_SEARCH_FALLBACK_PROVIDER %q", cfg.SearchFallbackProvider)
	}

	return cfg, nil
}

// EffectiveEmbeddingBaseURL returns the embedding upstream base URL, falling back to LLMBaseURL.
func (c Config) EffectiveEmbeddingBaseURL() string {
	if base := strings.TrimRight(strings.TrimSpace(c.EmbeddingBaseURL), "/"); base != "" {
		return base
	}
	return strings.TrimRight(strings.TrimSpace(c.LLMBaseURL), "/")
}

// EffectiveEmbeddingAPIKey returns the embedding upstream API key, falling back to LLMAPIKey.
func (c Config) EffectiveEmbeddingAPIKey() string {
	if key := strings.TrimSpace(c.EmbeddingAPIKey); key != "" {
		return key
	}
	return strings.TrimSpace(c.LLMAPIKey)
}

// LLMEnabled reports whether managed LLM proxying is enabled and configured.
func (c Config) LLMEnabled() bool {
	return c.Enabled && strings.TrimSpace(c.LLMBaseURL) != "" && len(c.LLMModels) > 0
}

// EmbeddingEnabled reports whether managed embedding proxying is enabled and configured.
func (c Config) EmbeddingEnabled() bool {
	return c.Enabled && c.EffectiveEmbeddingBaseURL() != "" && strings.TrimSpace(c.EmbeddingModel) != ""
}

// WebSearchEnabled reports whether managed web search is enabled and configured.
func (c Config) WebSearchEnabled() bool {
	return c.Enabled && (c.searchConfigured() || c.HasSearchFallback())
}

func validSearchProvider(provider string) bool {
	switch provider {
	case SearchProviderMagpie, SearchProviderAliyunOpenSearch, SearchProviderTavily, SearchProviderGenericHTTP, SearchProviderTencentTokenHub:
		return true
	default:
		return false
	}
}

func (c Config) EffectiveSearchEndpoint() string {
	if c.SearchProvider == SearchProviderTencentTokenHub {
		endpoint := strings.TrimRight(strings.TrimSpace(c.SearchEndpoint), "/")
		if strings.HasSuffix(endpoint, "/v1") {
			return endpoint + "/responses"
		}
		return defaultIfEmpty(endpoint, DefaultTokenHubSearchEndpoint)
	}
	if endpoint := strings.TrimSpace(c.SearchEndpoint); endpoint != "" {
		return endpoint
	}
	switch c.SearchProvider {
	case SearchProviderMagpie:
		if base := strings.TrimRight(strings.TrimSpace(c.LLMBaseURL), "/"); base != "" {
			return strings.TrimSuffix(base, "/v1") + "/mcp/magpie/web-search"
		}
	case SearchProviderTavily:
		return defaultTavilyEndpoint
	}
	return ""
}

func (c Config) EffectiveSearchModel() string {
	model := strings.TrimSpace(c.SearchModel)
	if model == "" && c.SearchProvider == SearchProviderTencentTokenHub {
		return DefaultTokenHubSearchModel
	}
	return model
}

func (c Config) EffectiveSearchAPIKey() string {
	if key := strings.TrimSpace(c.SearchAPIKey); key != "" {
		return key
	}
	if c.SearchProvider == SearchProviderMagpie {
		return strings.TrimSpace(c.LLMAPIKey)
	}
	return ""
}

func (c Config) searchConfigured() bool {
	switch strings.ToLower(strings.TrimSpace(c.SearchProvider)) {
	case SearchProviderTencentTokenHub:
		return c.EffectiveSearchEndpoint() != "" && c.EffectiveSearchAPIKey() != ""
	case SearchProviderAliyunOpenSearch:
		return strings.TrimSpace(c.SearchEndpoint) != "" && strings.TrimSpace(c.SearchAPIKey) != ""
	case SearchProviderTavily:
		return strings.TrimSpace(c.SearchAPIKey) != "" || strings.TrimSpace(c.SearchEndpoint) != ""
	case SearchProviderGenericHTTP, SearchProviderMagpie:
		return c.EffectiveSearchEndpoint() != ""
	default:
		return false
	}
}

func (c Config) searchFallbackConfig() Config {
	c.SearchProvider = strings.ToLower(strings.TrimSpace(c.SearchFallbackProvider))
	c.SearchEndpoint = strings.TrimSpace(c.SearchFallbackEndpoint)
	c.SearchAPIKey = strings.TrimSpace(c.SearchFallbackAPIKey)
	c.SearchModel = strings.TrimSpace(c.SearchFallbackModel)
	return c
}

func (c Config) HasSearchFallback() bool {
	return c.searchFallbackConfig().searchConfigured()
}

// IsAdminEmail reports whether email is authorized for AI gateway admin APIs.
// An empty allowlist fails closed.
func (c Config) IsAdminEmail(email string) bool {
	normalized := strings.ToLower(strings.TrimSpace(email))
	if normalized == "" || len(c.AdminEmails) == 0 {
		return false
	}
	for _, allowed := range c.AdminEmails {
		if strings.ToLower(strings.TrimSpace(allowed)) == normalized {
			return true
		}
	}
	return false
}

// Service bundles AI gateway configuration and outbound HTTP clients.
type Service struct {
	Config          Config
	LLMHTTPClient   *http.Client
	SearchClient    *SearchClient
	ImageHTTPClient *http.Client
	ttsHTTPClient   *http.Client
	ttsCache        *ttsAudioCache
	Now             func() time.Time
}

// NewService builds a ready-to-use AI gateway service from cfg.
func NewService(cfg Config) *Service {
	cfg.LLMBaseURL = strings.TrimRight(strings.TrimSpace(cfg.LLMBaseURL), "/")
	cfg.UpstreamUserAgent = strings.TrimSpace(cfg.UpstreamUserAgent)
	if len(cfg.UpstreamHeaders) > 0 {
		if sanitized, err := validateUpstreamHeaders(cfg.UpstreamHeaders); err == nil {
			cfg.UpstreamHeaders = sanitized
		} else {
			cfg.UpstreamHeaders = nil
		}
	}
	cfg.EmbeddingBaseURL = strings.TrimRight(strings.TrimSpace(cfg.EmbeddingBaseURL), "/")
	cfg.EmbeddingModel = NormalizeModelID(cfg.EmbeddingModel)
	cfg.SearchProvider = strings.ToLower(strings.TrimSpace(cfg.SearchProvider))
	cfg.SearchEndpoint = strings.TrimRight(strings.TrimSpace(cfg.SearchEndpoint), "/")
	cfg.SearchWorkspace = defaultIfEmpty(strings.TrimSpace(cfg.SearchWorkspace), DefaultSearchWorkspace)
	cfg.SearchServiceID = defaultIfEmpty(strings.TrimSpace(cfg.SearchServiceID), DefaultSearchServiceID)
	cfg.SearchContentType = normalizeSearchContentType(cfg.SearchContentType)
	cfg.SearchWay = normalizeSearchWay(cfg.SearchWay)
	cfg.LLMModels = normalizeModelDescriptors(cfg.LLMModels)
	cfg.ASR = cfg.ASR.withDefaults()
	cfg.TTS = cfg.TTS.withDefaults()
	cfg.Image = cfg.Image.withDefaults()

	transport := &http.Transport{
		Proxy: http.ProxyFromEnvironment,
		DialContext: (&net.Dialer{
			Timeout:   DefaultUpstreamDialWait,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		ForceAttemptHTTP2: true,
		HTTP2: &http.HTTP2Config{
			// Send periodic HTTP/2 PING frames while awaiting slow upstream
			// responses (such as image generation or reasoning TTFT) so proxies
			// and NAT gateways with short idle timeouts do not drop the tunnel.
			SendPingTimeout: DefaultHTTP2SendPingTimeout,
			PingTimeout:     DefaultHTTP2PingTimeout,
		},
		MaxIdleConns:          100,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   DefaultUpstreamDialWait,
		ExpectContinueTimeout: 1 * time.Second,
	}

	llmClient := &http.Client{
		Transport: transport,
		// Total request duration is enforced via per-request context deadline (10m)
		// so streaming responses are never cut off by an http.Client.Timeout.
		Timeout: 0,
	}

	searchHTTPClient := &http.Client{
		Transport: transport.Clone(),
		Timeout:   DefaultSearchTimeout,
	}

	return &Service{
		Config:        cfg,
		LLMHTTPClient: llmClient,
		SearchClient:  NewSearchClient(cfg, searchHTTPClient),
		ImageHTTPClient: &http.Client{
			Transport:     transport,
			Timeout:       time.Duration(cfg.Image.TimeoutSeconds) * time.Second,
			CheckRedirect: rejectUpstreamRedirect,
		},
		ttsHTTPClient: &http.Client{
			Transport: transport,
			Timeout:   time.Duration(cfg.TTS.TimeoutSeconds) * time.Second,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
		ttsCache: newTTSAudioCache(ttsCacheMaxEntries, ttsCacheMaxBytes),
		Now:      time.Now,
	}
}

func rejectUpstreamRedirect(_ *http.Request, _ []*http.Request) error {
	return http.ErrUseLastResponse
}

// CurrentTime returns the current UTC time using the service clock.
func (s *Service) CurrentTime() time.Time {
	if s != nil && s.Now != nil {
		return s.Now().UTC()
	}
	return time.Now().UTC()
}

// DayStart returns the start of the current UTC day for daily quota accounting.
func DayStart(now time.Time) time.Time {
	return now.UTC().Truncate(24 * time.Hour)
}

func parseBoolEnv(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

func defaultIfEmpty(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}

func normalizeSearchContentType(raw string) string {
	switch strings.TrimSpace(raw) {
	case "snippet", "summary", "mainText":
		return strings.TrimSpace(raw)
	default:
		return DefaultSearchContent
	}
}

func normalizeSearchWay(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "lite", "pro":
		return strings.ToLower(strings.TrimSpace(raw))
	default:
		return DefaultSearchWay
	}
}

func parseEmailList(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	seen := make(map[string]struct{}, len(parts))
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		email := strings.ToLower(strings.TrimSpace(p))
		if email == "" {
			continue
		}
		if _, exists := seen[email]; exists {
			continue
		}
		seen[email] = struct{}{}
		out = append(out, email)
	}
	return out
}

func normalizeModelDescriptors(in []ModelDescriptor) []ModelDescriptor {
	if len(in) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]ModelDescriptor, 0, len(in))
	for _, item := range in {
		id := NormalizeModelID(item.ID)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		name := strings.TrimSpace(item.Name)
		if name == "" {
			name = id
		}
		var inputs []string
		if len(item.Input) > 0 {
			inputs = make([]string, 0, len(item.Input))
			for _, inType := range item.Input {
				if trimmed := strings.TrimSpace(inType); trimmed != "" {
					inputs = append(inputs, trimmed)
				}
			}
		}
		contextWindow := item.ContextWindow
		if contextWindow < 0 {
			contextWindow = 0
		}
		contextTokens := item.ContextTokens
		if contextTokens < 0 {
			contextTokens = 0
		}
		if contextWindow > 0 && contextTokens > contextWindow {
			contextTokens = contextWindow
		}
		out = append(out, ModelDescriptor{
			ID:                  id,
			Name:                name,
			API:                 strings.TrimSpace(item.API),
			ContextWindow:       contextWindow,
			ContextTokens:       contextTokens,
			Reasoning:           item.Reasoning,
			Input:               inputs,
			Default:             item.Default,
			SupportsStreamUsage: item.SupportsStreamUsage,
		})
	}
	return out
}

var reservedUpstreamHeaders = map[string]struct{}{
	"idempotency-key":         {},
	"x-bayclaw-operation-id":  {},
	"x-bayclaw-usage-context": {},
	"authorization":           {},
	"connection":              {},
	"content-length":          {},
	"cookie":                  {},
	"host":                    {},
	"keep-alive":              {},
	"proxy-authenticate":      {},
	"proxy-authorization":     {},
	"te":                      {},
	"trailer":                 {},
	"transfer-encoding":       {},
	"upgrade":                 {},
	"x-actor-source":          {},
	"x-agent-id":              {},
	"x-api-key":               {},
	"x-user-id":               {},
	"x-workspace-id":          {},
}

func hasHeaderValueControlChars(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c < 0x20 && c != '\t') || c == 0x7f {
			return true
		}
	}
	return false
}

func isValidHeaderToken(name string) bool {
	if name == "" {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if isAlphaNum {
			continue
		}
		switch c {
		case '!', '#', '$', '%', '&', '\'', '*', '+', '-', '.', '^', '_', '`', '|', '~':
			continue
		default:
			return false
		}
	}
	return true
}

func validateUpstreamHeaders(raw map[string]string) (map[string]string, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	out := make(map[string]string, len(raw))
	for rawKey, rawVal := range raw {
		key := strings.TrimSpace(rawKey)
		if !isValidHeaderToken(key) {
			return nil, fmt.Errorf("invalid header name %q", rawKey)
		}
		lower := strings.ToLower(key)
		if _, forbidden := reservedUpstreamHeaders[lower]; forbidden {
			return nil, fmt.Errorf("header %q is reserved and cannot be configured", key)
		}
		val := strings.TrimSpace(rawVal)
		if hasHeaderValueControlChars(val) {
			return nil, fmt.Errorf("header %q value contains invalid control characters", key)
		}
		if val == "" {
			continue
		}
		out[http.CanonicalHeaderKey(key)] = val
	}
	if len(out) == 0 {
		return nil, nil
	}
	return out, nil
}
