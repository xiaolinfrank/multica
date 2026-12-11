package aigateway

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func TestImageConfig(t *testing.T) {
	env := map[string]string{
		"AI_GATEWAY_ENABLED": "true", "AI_GATEWAY_LLM_BASE_URL": "https://example.test/prefix/v1/",
		"AI_GATEWAY_LLM_API_KEY":          "test-llm-key",
		"AI_GATEWAY_IMAGE_MODELS_JSON":    `[{"id":"image-v1"},{"id":"bayclaw-managed/image-v2","default":true,"supportsEdit":true}]`,
		"AI_GATEWAY_IMAGE_FALLBACK_MODEL": "image-v1",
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
	if !cfg.ImageEnabled() || !cfg.HasImageFallback() || cfg.Image.DailyLimit != DefaultDailyImages ||
		cfg.Image.Defaults != (ImageDefaults{DefaultImageSize, DefaultImageQuality, DefaultImageFormat}) ||
		NewService(cfg).ImageHTTPClient.Timeout != DefaultImageTimeout {
		t.Fatalf("unexpected image configuration: %+v", cfg.Image)
	}
	if cfg.EffectiveImageBaseURL() != "https://example.test/prefix/v1" || cfg.EffectiveImageFallbackBaseURL() != cfg.EffectiveImageBaseURL() ||
		cfg.EffectiveImageAPIKey() != "test-llm-key" || cfg.EffectiveImageFallbackAPIKey() != "test-llm-key" {
		t.Fatal("expected image configuration to inherit LLM upstream")
	}
	for _, raw := range []string{"", "bayclaw-managed/image-v2"} {
		if model, ok := cfg.ResolveAllowedImageModel(raw); !ok || model.ID != "image-v2" || !model.SupportsEdit {
			t.Fatalf("resolve %q = %+v, %t", raw, model, ok)
		}
	}
	for _, raw := range []string{"unlisted", "bayclaw-managed/"} {
		if _, ok := cfg.ResolveAllowedImageModel(raw); ok {
			t.Fatalf("accepted %q", raw)
		}
	}
	env["AI_GATEWAY_DEFAULT_DAILY_IMAGES"] = "0"
	env["AI_GATEWAY_IMAGE_BASE_URL"] = "https://images.example.test/v1"
	env["AI_GATEWAY_IMAGE_API_KEY"] = "test-image-key"
	env["AI_GATEWAY_IMAGE_FALLBACK_BASE_URL"] = "https://fallback.example.test/v1"
	cfg = load()
	if cfg.Image.DailyLimit != 0 || cfg.EffectiveImageBaseURL() != env["AI_GATEWAY_IMAGE_BASE_URL"] || cfg.EffectiveImageFallbackAPIKey() != "" {
		t.Fatal("expected unlimited quota, explicit base URL and isolated fallback credentials")
	}
	env["AI_GATEWAY_IMAGE_FALLBACK_API_KEY"] = "test-fallback-key"
	cfg = load()
	if cfg.EffectiveImageAPIKey() != "test-image-key" || cfg.EffectiveImageFallbackAPIKey() != "test-fallback-key" {
		t.Fatal("expected explicit image credentials")
	}
	for _, image := range []ImageConfig{cfg.Image, {}} {
		encoded, err := json.Marshal(image)
		if err != nil {
			t.Fatal(err)
		}
		for _, text := range []string{fmt.Sprint(image), fmt.Sprintf("%#v", image), string(encoded)} {
			if strings.Contains(text, "test-image-key") || strings.Contains(text, "test-fallback-key") {
				t.Fatal("image config exposed credentials")
			}
		}
	}
	env["AI_GATEWAY_IMAGE_MODELS_JSON"] = "[]"
	if load().ImageEnabled() {
		t.Fatal("image generation enabled with an empty allowlist")
	}
}

func TestImageConfigValidation(t *testing.T) {
	for _, tc := range []struct{ key, value string }{
		{"IMAGE_MODELS_JSON", `{}`}, {"IMAGE_DEFAULT_SIZE", "0x1024"}, {"IMAGE_DEFAULT_SIZE", "1024x-1"},
		{"IMAGE_DEFAULT_SIZE", "+1x1"}, {"IMAGE_DEFAULT_QUALITY", "draft"}, {"IMAGE_DEFAULT_FORMAT", "gif"},
		{"DEFAULT_DAILY_IMAGES", "-1"}, {"IMAGE_TIMEOUT_SECONDS", "601"}, {"IMAGE_TIMEOUT_SECONDS", "0"},
	} {
		t.Run(tc.key+"/"+tc.value, func(t *testing.T) {
			_, err := LoadConfig(func(key string) string {
				if key == "AI_GATEWAY_"+tc.key {
					return tc.value
				}
				return ""
			})
			if err == nil || !strings.Contains(err.Error(), tc.key) {
				t.Fatalf("expected validation error for %s, got %v", tc.key, err)
			}
		})
	}
}
