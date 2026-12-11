package aigateway

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	DefaultDailyImages  = 50
	DefaultImageTimeout = 180 * time.Second
	DefaultImageSize    = "1024x1024"
	DefaultImageQuality = "medium"
	DefaultImageFormat  = "png"
)

const (
	ImageUpstreamProtocolOpenAI          = "openai"
	ImageUpstreamProtocolTokenHubSI      = "tokenhub-si-image"
	ImageUpstreamProtocolTokenHubHunyuan = "tokenhub-hunyuan-v35"
	ImageUpstreamProtocolGemini          = "gemini-generate-content"
	DefaultTokenHubBaseURL               = "https://tokenhub.tencentmaas.com/v1"
	DefaultGeminiBaseURL                 = "https://generativelanguage.googleapis.com/v1beta"
)

type ImageUpstreamRoute struct {
	Model         string `json:"model"`
	UpstreamModel string `json:"upstreamModel,omitempty"`
	Protocol      string `json:"protocol,omitempty"`
	BaseURL       string `json:"baseUrl,omitempty"`
	APIKey        string `json:"apiKey,omitempty"`
	APIKeyEnv     string `json:"apiKeyEnv,omitempty"`
}

func (ImageUpstreamRoute) String() string { return "ImageUpstreamRoute{redacted}" }

func (r ImageUpstreamRoute) GoString() string { return r.String() }

type ImageTarget struct {
	ModelID       string
	UpstreamModel string
	Protocol      string
	BaseURL       string
	APIKey        string `json:"-"`
}

func (ImageTarget) String() string { return "ImageTarget{redacted}" }

func (t ImageTarget) GoString() string { return t.String() }

func (r ImageUpstreamRoute) normalized() ImageUpstreamRoute {
	r.Model = NormalizeModelID(r.Model)
	r.Protocol = defaultIfEmpty(strings.ToLower(strings.TrimSpace(r.Protocol)), ImageUpstreamProtocolOpenAI)
	r.BaseURL = strings.TrimRight(strings.TrimSpace(r.BaseURL), "/")
	r.APIKey = strings.TrimSpace(r.APIKey)
	r.APIKeyEnv = strings.TrimSpace(r.APIKeyEnv)
	r.UpstreamModel = strings.TrimSpace(r.UpstreamModel)
	if r.UpstreamModel == "" {
		r.UpstreamModel = r.Model
		if r.Protocol == ImageUpstreamProtocolTokenHubSI || r.Protocol == ImageUpstreamProtocolTokenHubHunyuan {
			r.UpstreamModel = strings.TrimPrefix(r.Model, "tencent-cloud/")
		}
		if r.Protocol == ImageUpstreamProtocolGemini {
			if model, ok := strings.CutPrefix(r.Model, "google/"); ok {
				r.UpstreamModel = model
			} else {
				r.UpstreamModel = strings.TrimPrefix(r.Model, "gemini/")
			}
		}
	}
	if r.Protocol == ImageUpstreamProtocolGemini {
		r.UpstreamModel = strings.TrimPrefix(r.UpstreamModel, "models/")
	}
	return r
}

type ImageModelDescriptor struct {
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	Default       bool     `json:"default,omitempty"`
	SupportsEdit  bool     `json:"supportsEdit,omitempty"`
	Sizes         []string `json:"sizes,omitempty"`
	Qualities     []string `json:"qualities,omitempty"`
	OutputFormats []string `json:"outputFormats,omitempty"`
	MaxCount      int      `json:"maxCount,omitempty"`
}

type ImageDefaults struct {
	Size         string `json:"size"`
	Quality      string `json:"quality"`
	OutputFormat string `json:"outputFormat"`
}

type ImageConfig struct {
	BaseURL         string
	APIKey          string `json:"-"`
	Models          []ImageModelDescriptor
	Upstreams       []ImageUpstreamRoute `json:"-"`
	Defaults        ImageDefaults
	FallbackBaseURL string
	FallbackAPIKey  string `json:"-"`
	FallbackModel   string
	DailyLimit      int
	TimeoutSeconds  int
}

func (c ImageConfig) String() string {
	return "ImageConfig{models=" + strconv.Itoa(len(c.Models)) + "}"
}

func (c ImageConfig) GoString() string { return c.String() }

func (c ImageConfig) withDefaults() ImageConfig {
	c.Defaults.Size = defaultIfEmpty(c.Defaults.Size, DefaultImageSize)
	c.Defaults.Quality = defaultIfEmpty(c.Defaults.Quality, DefaultImageQuality)
	c.Defaults.OutputFormat = defaultIfEmpty(c.Defaults.OutputFormat, DefaultImageFormat)
	if c.TimeoutSeconds == 0 {
		c.TimeoutSeconds = int(DefaultImageTimeout / time.Second)
	}
	c.FallbackModel = NormalizeModelID(c.FallbackModel)
	seen := make(map[string]bool, len(c.Models))
	models := make([]ImageModelDescriptor, 0, len(c.Models))
	for _, model := range c.Models {
		model.ID = NormalizeModelID(model.ID)
		if model.ID == "" || seen[model.ID] {
			continue
		}
		seen[model.ID] = true
		model.Name = defaultIfEmpty(strings.TrimSpace(model.Name), model.ID)
		models = append(models, model)
	}
	c.Models = models
	return c
}

var imageSizePattern = regexp.MustCompile(`^[0-9]+x[0-9]+$`)
var geminiImageModelPattern = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)

func loadImageConfig(getenv func(string) string) (ImageConfig, error) {
	get := func(suffix string) string { return strings.TrimSpace(getenv("AI_GATEWAY_IMAGE_" + suffix)) }
	cfg := ImageConfig{
		BaseURL: get("BASE_URL"), APIKey: get("API_KEY"),
		FallbackBaseURL: get("FALLBACK_BASE_URL"), FallbackAPIKey: get("FALLBACK_API_KEY"),
		FallbackModel: get("FALLBACK_MODEL"), DailyLimit: DefaultDailyImages,
		Defaults: ImageDefaults{Size: get("DEFAULT_SIZE"), Quality: get("DEFAULT_QUALITY"), OutputFormat: get("DEFAULT_FORMAT")},
	}
	if raw := get("MODELS_JSON"); raw != "" {
		if err := json.Unmarshal([]byte(raw), &cfg.Models); err != nil {
			return ImageConfig{}, errors.New("parse AI_GATEWAY_IMAGE_MODELS_JSON: expected an array of image model descriptors")
		}
	}
	if raw := get("UPSTREAMS_JSON"); raw != "" {
		if err := json.Unmarshal([]byte(raw), &cfg.Upstreams); err != nil || cfg.Upstreams == nil {
			return ImageConfig{}, errors.New("parse AI_GATEWAY_IMAGE_UPSTREAMS_JSON: expected an array of image upstream routes")
		}
		seen := make(map[string]bool, len(cfg.Upstreams))
		for i, entry := range cfg.Upstreams {
			route := entry.normalized()
			if route.Model == "" || seen[route.Model] {
				return ImageConfig{}, fmt.Errorf("parse AI_GATEWAY_IMAGE_UPSTREAMS_JSON: entry %d requires a non-empty, unique model", i+1)
			}
			switch route.Protocol {
			case ImageUpstreamProtocolOpenAI, ImageUpstreamProtocolTokenHubSI, ImageUpstreamProtocolTokenHubHunyuan:
			case ImageUpstreamProtocolGemini:
				if !geminiImageModelPattern.MatchString(route.UpstreamModel) || route.UpstreamModel == "." || route.UpstreamModel == ".." {
					return ImageConfig{}, fmt.Errorf("parse AI_GATEWAY_IMAGE_UPSTREAMS_JSON: entry %d requires upstreamModel to be a safe single Gemini model path segment", i+1)
				}
			default:
				return ImageConfig{}, fmt.Errorf("parse AI_GATEWAY_IMAGE_UPSTREAMS_JSON: entry %d has an unsupported protocol", i+1)
			}
			if route.APIKeyEnv != "" {
				if !strings.HasPrefix(route.APIKeyEnv, "AI_GATEWAY_") {
					return ImageConfig{}, fmt.Errorf("parse AI_GATEWAY_IMAGE_UPSTREAMS_JSON: entry %d apiKeyEnv must start with AI_GATEWAY_", i+1)
				}
				if route.APIKey == "" {
					route.APIKey = strings.TrimSpace(getenv(route.APIKeyEnv))
				}
			}
			seen[route.Model] = true
			cfg.Upstreams[i] = route
		}
	}
	cfg = cfg.withDefaults()
	if cfg.Defaults.Size != "auto" {
		width, height, _ := strings.Cut(cfg.Defaults.Size, "x")
		w, wErr := strconv.Atoi(width)
		h, hErr := strconv.Atoi(height)
		if !imageSizePattern.MatchString(cfg.Defaults.Size) || wErr != nil || hErr != nil || w <= 0 || h <= 0 {
			return ImageConfig{}, errors.New("AI_GATEWAY_IMAGE_DEFAULT_SIZE must be auto or positive WIDTHxHEIGHT")
		}
	}
	switch cfg.Defaults.Quality {
	case "low", "medium", "high", "xhigh", "max", "auto":
	default:
		return ImageConfig{}, errors.New("unsupported AI_GATEWAY_IMAGE_DEFAULT_QUALITY")
	}
	switch cfg.Defaults.OutputFormat {
	case "png", "jpeg", "webp":
	default:
		return ImageConfig{}, errors.New("unsupported AI_GATEWAY_IMAGE_DEFAULT_FORMAT")
	}
	if raw := strings.TrimSpace(getenv("AI_GATEWAY_DEFAULT_DAILY_IMAGES")); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 0 {
			return ImageConfig{}, errors.New("AI_GATEWAY_DEFAULT_DAILY_IMAGES must be a non-negative integer")
		}
		cfg.DailyLimit = n
	}
	if raw := get("TIMEOUT_SECONDS"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 || n > 600 {
			return ImageConfig{}, errors.New("AI_GATEWAY_IMAGE_TIMEOUT_SECONDS must be between 1 and 600")
		}
		cfg.TimeoutSeconds = n
	}
	return cfg, nil
}

func (c Config) ImageEnabled() bool {
	return c.Enabled && len(c.Image.Models) > 0 &&
		(c.EffectiveImageBaseURL() != "" || c.ResolveImageTarget(c.DefaultImageModelID(), false).BaseURL != "")
}

func (c Config) EffectiveImageBaseURL() string {
	return strings.TrimRight(firstNonEmpty(c.Image.BaseURL, c.LLMBaseURL), "/")
}

func (c Config) EffectiveImageAPIKey() string {
	return firstNonEmpty(c.Image.APIKey, c.LLMAPIKey)
}

func (c Config) EffectiveImageFallbackBaseURL() string {
	if base := strings.TrimRight(strings.TrimSpace(c.Image.FallbackBaseURL), "/"); base != "" {
		return base
	}
	if strings.TrimSpace(c.Image.FallbackModel) != "" {
		return c.EffectiveImageBaseURL()
	}
	return ""
}

func (c Config) EffectiveImageFallbackAPIKey() string {
	if key := strings.TrimSpace(c.Image.FallbackAPIKey); key != "" {
		return key
	}
	if c.EffectiveImageFallbackBaseURL() == c.EffectiveImageBaseURL() {
		return c.EffectiveImageAPIKey()
	}
	return ""
}

func (c Config) HasImageFallback() bool {
	return strings.TrimSpace(c.Image.FallbackModel) != "" && c.ResolveImageTarget(c.Image.FallbackModel, true).BaseURL != ""
}

func (c Config) ResolveImageTarget(modelID string, isFallback bool) ImageTarget {
	normalized := NormalizeModelID(modelID)
	baseURL := c.EffectiveImageBaseURL()
	for _, entry := range c.Image.Upstreams {
		route := entry.normalized()
		if route.Model != normalized {
			continue
		}
		routeBase := route.BaseURL
		if routeBase == "" {
			switch route.Protocol {
			case ImageUpstreamProtocolGemini:
				routeBase = DefaultGeminiBaseURL
			case ImageUpstreamProtocolTokenHubSI, ImageUpstreamProtocolTokenHubHunyuan:
				routeBase = DefaultTokenHubBaseURL
			default:
				routeBase = baseURL
			}
		}
		key := route.APIKey
		if key == "" && routeBase == baseURL {
			key = c.EffectiveImageAPIKey()
		}
		return ImageTarget{normalized, route.UpstreamModel, route.Protocol, routeBase, key}
	}
	if isFallback {
		return ImageTarget{normalized, normalized, ImageUpstreamProtocolOpenAI, c.EffectiveImageFallbackBaseURL(), c.EffectiveImageFallbackAPIKey()}
	}
	return ImageTarget{normalized, normalized, ImageUpstreamProtocolOpenAI, baseURL, c.EffectiveImageAPIKey()}
}

func (c Config) DefaultImageModelID() string {
	for _, model := range c.Image.Models {
		if model.Default {
			return model.ID
		}
	}
	if len(c.Image.Models) > 0 {
		return c.Image.Models[0].ID
	}
	return ""
}

func (c Config) ResolveAllowedImageModel(raw string) (ImageModelDescriptor, bool) {
	id := NormalizeModelID(raw)
	if strings.TrimSpace(raw) == "" {
		id = c.DefaultImageModelID()
	}
	for _, model := range c.Image.Models {
		if id != "" && id == model.ID {
			return model, true
		}
	}
	if id != "" && c.HasImageFallback() && id == c.Image.FallbackModel {
		return ImageModelDescriptor{ID: id, Name: id}, true
	}
	return ImageModelDescriptor{}, false
}

// IsPrimaryImageModel reports whether id is explicitly configured in Image.Models.
func (c Config) IsPrimaryImageModel(id string) bool {
	normalized := NormalizeModelID(id)
	for _, model := range c.Image.Models {
		if normalized != "" && normalized == model.ID {
			return true
		}
	}
	return false
}
