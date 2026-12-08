package aigateway

import (
	"encoding/json"
	"fmt"
	"math"
	"strings"
	"testing"
)

func TestLoadASRConfig(t *testing.T) {
	cfg, err := LoadConfig(func(string) string { return "" })
	if err != nil {
		t.Fatal(err)
	}
	want := ASRConfig{
		Endpoint: "wss://asr.cloud.tencent.com/asr/v2", Engine: "16k_zh_en_2.0",
		MaxSessionSeconds: 1800, DailySeconds: 7200, PacketMS: 200,
	}
	if cfg.ASR != want || cfg.ASREnabled() {
		t.Fatalf("unexpected defaults: %+v, enabled=%t", cfg.ASR, cfg.ASREnabled())
	}
	if serviceCfg := NewService(Config{}).Config; serviceCfg.ASR != want || serviceCfg.ASREnabled() {
		t.Fatal("default service configuration should use disabled ASR with default limits")
	}

	env := map[string]string{
		"AI_GATEWAY_ASR_PROVIDER":            "tencent-realtime-v1",
		"AI_GATEWAY_ASR_ENDPOINT":            "ws://localhost:1234/override",
		"AI_GATEWAY_ASR_APP_ID":              "123",
		"AI_GATEWAY_ASR_SECRET_ID":           "fake-secret-id",
		"AI_GATEWAY_ASR_SECRET_KEY":          "fake-secret-key",
		"AI_GATEWAY_ASR_ENGINE":              "16k_zh-TW",
		"AI_GATEWAY_ASR_HOTWORDS":            "ASR|11",
		"AI_GATEWAY_ASR_CUSTOMIZATION_ID":    "custom-model",
		"AI_GATEWAY_ASR_REPLACE_TEXT_ID":     "replace-dictionary",
		"AI_GATEWAY_ASR_MAX_SESSION_SECONDS": "60",
		"AI_GATEWAY_ASR_DAILY_SECONDS":       "120",
		"AI_GATEWAY_ASR_PACKET_MS":           "100",
	}
	getenv := func(key string) string { return env[key] }
	cfg, err = LoadConfig(getenv)
	if err != nil || cfg.ASREnabled() {
		t.Fatalf("configured ASR should remain disabled when the gateway is off: %v", err)
	}
	env["AI_GATEWAY_ENABLED"] = "true"
	cfg, err = LoadConfig(getenv)
	if err != nil || !cfg.ASREnabled() {
		t.Fatalf("expected ASR to be enabled: %v", err)
	}
	want = ASRConfig{
		Provider: "tencent-realtime-v1", Endpoint: "ws://localhost:1234/override",
		AppID: "123", SecretID: "fake-secret-id", SecretKey: "fake-secret-key",
		Engine: "16k_zh-TW", Hotwords: "ASR|11", CustomizationID: "custom-model", ReplaceTextID: "replace-dictionary",
		MaxSessionSeconds: 60, DailySeconds: 120, PacketMS: 100,
	}
	if cfg.ASR != want {
		t.Fatal("ASR settings did not load from environment")
	}
}

func TestLoadASRConfigValidation(t *testing.T) {
	cases := []struct{ key, value string }{
		{"PROVIDER", "unknown"},
		{"APP_ID", ""},
		{"SECRET_ID", ""},
		{"SECRET_KEY", " "},
		{"ENDPOINT", "https://example.test/asr"},
		{"ENDPOINT", "wss://"},
		{"ENDPOINT", "wss://user:fake-secret-key@example.test/asr"},
		{"ENDPOINT", "wss://example.test/asr?signature=fake-secret-key"},
		{"ENDPOINT", "wss://example.test/asr#fragment"},
		{"MAX_SESSION_SECONDS", "0"},
		{"MAX_SESSION_SECONDS", "2147483648"},
		{"DAILY_SECONDS", "-1"},
		{"DAILY_SECONDS", "2147483648"},
		{"PACKET_MS", "half"},
		{"PACKET_MS", "２００"},
		{"PACKET_MS", "67108864"},
	}
	for _, tc := range cases {
		t.Run(tc.key+"/"+tc.value, func(t *testing.T) {
			env := map[string]string{
				"AI_GATEWAY_ASR_PROVIDER":   "tencent-realtime-v1",
				"AI_GATEWAY_ASR_APP_ID":     "123",
				"AI_GATEWAY_ASR_SECRET_ID":  "fake-secret-id",
				"AI_GATEWAY_ASR_SECRET_KEY": "fake-secret-key",
			}
			env["AI_GATEWAY_ASR_"+tc.key] = tc.value
			_, err := LoadConfig(func(key string) string { return env[key] })
			if err == nil || !strings.Contains(err.Error(), "AI_GATEWAY_ASR_"+tc.key) {
				t.Fatalf("expected error naming the invalid setting, got %v", err)
			}
			if strings.Contains(err.Error(), "fake-secret-key") {
				t.Fatal("configuration error exposed credentials")
			}
		})
	}
}

func TestLoadASRConfigArithmeticLimits(t *testing.T) {
	env := map[string]string{
		"AI_GATEWAY_ASR_MAX_SESSION_SECONDS": "2147483647",
		"AI_GATEWAY_ASR_DAILY_SECONDS":       "2147483647",
		"AI_GATEWAY_ASR_PACKET_MS":           "67108863",
	}
	cfg, err := LoadConfig(func(key string) string { return env[key] })
	if err != nil {
		t.Fatal(err)
	}
	if cfg.ASR.MaxSessionSeconds != math.MaxInt32 || cfg.ASR.DailySeconds != math.MaxInt32 || cfg.ASR.PacketMS != math.MaxInt32/32 {
		t.Fatal("ASR sizing settings did not accept arithmetic limits")
	}
}

func TestASRConfigFormattingOmitsCredentials(t *testing.T) {
	cfg := Config{ASR: ASRConfig{AppID: "fake-app-id", SecretID: "fake-secret-id", SecretKey: "fake-secret-key"}}
	encoded, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	for _, value := range []string{cfg.ASR.String(), cfg.ASR.GoString(), fmt.Sprintf("%+v", cfg), fmt.Sprintf("%#v", cfg), string(encoded)} {
		if strings.Contains(value, "fake-") {
			t.Fatal("formatted or encoded configuration exposed ASR credentials")
		}
	}
}
