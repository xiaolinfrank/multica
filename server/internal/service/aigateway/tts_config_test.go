package aigateway

import (
	"slices"
	"strings"
	"testing"
)

func TestTTSConfig(t *testing.T) {
	cfg, err := LoadConfig(func(string) string { return "" })
	if err != nil {
		t.Fatal(err)
	}
	if c := cfg.TTS; c.Configured() || c.Voice != "403010" || c.SampleRate != 24000 || c.Speed != 0 ||
		c.DailyChars != 5000 || c.TimeoutSeconds != 15 || c.Region != "ap-shanghai" || c.Endpoint != "https://tts.tencentcloudapi.com" {
		t.Fatalf("unexpected TTS defaults: %+v", c)
	}
	settings := map[string]string{
		"PROVIDER": TTSProviderTencent, "SECRET_ID": "fixture-id", "SECRET_KEY": "fixture-secret",
		"VOICE": "1001", "VOICES": "1002, 1003", "SAMPLE_RATE": "16000", "SPEED": "-1.5",
		"DAILY_CHARS": "100", "TIMEOUT_SECONDS": "3", "REGION": "ap-beijing", "ENDPOINT": "https://tts.example.test/",
	}
	cfg, err = LoadConfig(func(key string) string { return settings[strings.TrimPrefix(key, "AI_GATEWAY_TTS_")] })
	if err != nil {
		t.Fatal(err)
	}
	if c := cfg.TTS; !c.Configured() || c.Voice != "1001" || !slices.Equal(c.Voices, []string{"1002", "1003"}) ||
		c.SampleRate != 16000 || c.Speed != -1.5 || c.DailyChars != 100 || c.TimeoutSeconds != 3 ||
		c.Region != "ap-beijing" || c.Endpoint != "https://tts.example.test/" {
		t.Fatalf("unexpected configured TTS values: %+v", c)
	}
}

func TestTTSConfigRejectsInvalidValues(t *testing.T) {
	for _, tc := range []struct{ key, value string }{
		{"PROVIDER", "unknown"}, {"SECRET_ID", ""}, {"SECRET_KEY", ""},
		{"VOICE", "0"}, {"VOICE", "+1001"}, {"VOICES", "1001,-1"}, {"VOICES", "1001,"},
		{"SAMPLE_RATE", "44100"}, {"SPEED", "NaN"}, {"SPEED", "6.1"},
		{"DAILY_CHARS", "0"}, {"TIMEOUT_SECONDS", "-1"}, {"ENDPOINT", "https://tts.example.test/speech"},
	} {
		t.Run(tc.key+"="+tc.value, func(t *testing.T) {
			settings := map[string]string{
				"PROVIDER": TTSProviderTencent, "SECRET_ID": "fixture-id", "SECRET_KEY": "fixture-secret",
			}
			settings[tc.key] = tc.value
			_, err := LoadConfig(func(key string) string { return settings[strings.TrimPrefix(key, "AI_GATEWAY_TTS_")] })
			if err == nil || !strings.Contains(err.Error(), "AI_GATEWAY_TTS_"+tc.key) {
				t.Fatalf("expected config error for %s, got %v", tc.key, err)
			}
		})
	}
}
