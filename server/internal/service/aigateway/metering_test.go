package aigateway

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func TestGatewayMeteringConfig(t *testing.T) {
	const secret = "fixture-value-used-only-for-signing-usage"
	vars := map[string]string{"AI_GATEWAY_ENABLED": "true", "AI_GATEWAY_LLM_MODELS_JSON": `[{"id":"example/chat","supportsStreamUsage":true}]`}
	load := func() (Config, error) { return LoadConfig(func(name string) string { return vars[name] }) }
	cfg, err := load()
	if err != nil || !cfg.Metering.Active() || cfg.Metering.Strict() || !cfg.LLMModels[0].SupportsStreamUsage {
		t.Fatal("unexpected observation defaults")
	}
	vars["AI_GATEWAY_METERING_MODE"] = "enabled"
	if _, err := load(); err == nil {
		t.Fatal("strict mode without a secret")
	}
	vars["AI_GATEWAY_METERING_SECRET"] = secret
	cfg, err = load()
	if err != nil || !cfg.Metering.Strict() {
		t.Fatal("strict mode unavailable")
	}
	raw, _ := json.Marshal(cfg)
	if bytes.Contains(raw, []byte(secret)) || strings.Contains(fmt.Sprintf("%v %#v", cfg, cfg), secret) {
		t.Fatal("metering secret leaked")
	}
	vars["AI_GATEWAY_METERING_MODE"] = "off"
	if cfg, err = load(); err != nil || cfg.Metering.Active() {
		t.Fatal("disabled mode")
	}
}

func TestRequestStreamUsagePreservesExplicitOptions(t *testing.T) {
	for _, in := range []string{`{"stream":false}`, `{"stream":true,"stream_options":null}`, `{"stream":true,"stream_options":{"include_usage":false}}`, `{"stream":true,"stream_options":{"include_usage":true}}`} {
		if out := RequestStreamUsage([]byte(in)); string(out) != in {
			t.Fatalf("rewrote %s", in)
		}
	}
	body := RequestStreamUsage([]byte(`{"stream":true,"stream_options":{"other":true},"seed":9007199254740993}`))
	if !bytes.Contains(body, []byte(`"other":true`)) || !bytes.Contains(body, []byte(`"include_usage":true`)) || !bytes.Contains(body, []byte("9007199254740993")) {
		t.Fatal("stream usage negotiation changed unrelated fields")
	}
}

func TestGatewayVerifiedRetentionRequiresExplicitOptIn(t *testing.T) {
	dest := t.TempDir()
	env := map[string]string{"AI_GATEWAY_METERING_ARCHIVE_DIR": dest}
	read := func() (MeteringConfig, error) { return loadMeteringConfig(func(key string) string { return env[key] }) }
	if got, err := read(); err != nil || got.VerifiedRetentionDir != "" {
		t.Fatal("directory alone enabled row removal")
	}
	env["AI_GATEWAY_METERING_PRUNE_VERIFIED"] = "true"
	if got, err := read(); err != nil || got.VerifiedRetentionDir != dest {
		t.Fatalf("verified retention setting ignored: %v", err)
	}
	for _, bad := range []string{"", "relative", "/"} {
		env["AI_GATEWAY_METERING_ARCHIVE_DIR"] = bad
		if _, err := read(); err == nil {
			t.Errorf("accepted unsafe path %q", bad)
		}
	}
}
