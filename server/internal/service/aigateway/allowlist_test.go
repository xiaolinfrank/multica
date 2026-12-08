package aigateway

import (
	"encoding/json"
	"testing"
)

func TestAllowlistNormalizationAndResolution(t *testing.T) {
	global := []ModelDescriptor{
		{ID: "group/star-chat", Name: "Star Chat", ContextWindow: 1000000, ContextTokens: 500000, Default: true},
		{ID: "group/star-code", Name: "Star Code", ContextWindow: 1000000, ContextTokens: 500000},
	}

	// nil userAllowed inherits entire global list.
	all := EffectiveModels(global, nil)
	if len(all) != 2 {
		t.Fatalf("expected 2 models, got %d", len(all))
	}
	managed := ToManagedModels(all)
	if len(managed) != 2 || managed[0].ContextWindow != 1000000 || managed[0].ContextTokens != 500000 {
		t.Fatalf("ToManagedModels did not preserve contextWindow/contextTokens: %+v", managed)
	}
	if got := DefaultModelID(all); got != "group/star-chat" {
		t.Fatalf("DefaultModelID = %q, want group/star-chat", got)
	}

	// Non-nil userAllowed intersects with global list and cannot expand beyond global.
	restricted := EffectiveModels(global, []string{"bayclaw-managed/group/star-code", "not-in-global"})
	if len(restricted) != 1 || restricted[0].ID != "group/star-code" {
		t.Fatalf("unexpected restricted models: %+v", restricted)
	}
	if got := DefaultModelID(restricted); got != "group/star-code" {
		t.Fatalf("DefaultModelID fallback = %q, want group/star-code", got)
	}

	// Empty non-nil userAllowed permits no models.
	none := EffectiveModels(global, []string{})
	if len(none) != 0 {
		t.Fatalf("expected 0 models for empty allowlist, got %d", len(none))
	}

	// Resolve bare ID and bayclaw-managed/<id> prefix.
	if m, ok := ResolveAllowedModel("group/star-chat", all); !ok || m.ID != "group/star-chat" {
		t.Fatalf("bare ID resolution failed: %+v, %v", m, ok)
	}
	if m, ok := ResolveAllowedModel("bayclaw-managed/group/star-chat", all); !ok || m.ID != "group/star-chat" {
		t.Fatalf("prefixed ID resolution failed: %+v, %v", m, ok)
	}
	if _, ok := ResolveAllowedModel("bayclaw-managed/forbidden-model", all); ok {
		t.Fatal("forbidden model must not resolve")
	}
	if _, ok := ResolveAllowedModel("", all); ok {
		t.Fatal("empty model must not resolve")
	}
}

func TestRewriteRequestModelPreservesOtherFields(t *testing.T) {
	raw := []byte(`{"model":"bayclaw-managed/group/star-chat","stream":true,"temperature":0.2,"messages":[{"role":"user","content":"hi"}]}`)
	rewritten, err := RewriteRequestModel(raw, "group/star-chat")
	if err != nil {
		t.Fatalf("RewriteRequestModel error: %v", err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(rewritten, &parsed); err != nil {
		t.Fatalf("unmarshal rewritten JSON: %v", err)
	}
	if parsed["model"] != "group/star-chat" {
		t.Fatalf("model = %v, want group/star-chat", parsed["model"])
	}
	if parsed["stream"] != true {
		t.Fatalf("stream = %v, want true", parsed["stream"])
	}
	if parsed["temperature"] != 0.2 {
		t.Fatalf("temperature = %v, want 0.2", parsed["temperature"])
	}
}

func TestComputePolicyRevisionDeterministic(t *testing.T) {
	a := ComputePolicyRevision(map[string]any{"enabled": true, "model": "m1"})
	b := ComputePolicyRevision(map[string]any{"enabled": true, "model": "m1"})
	c := ComputePolicyRevision(map[string]any{"enabled": true, "model": "m2"})
	if len(a) != 16 {
		t.Fatalf("expected 16 hex chars, got %q (len=%d)", a, len(a))
	}
	if a != b {
		t.Fatalf("expected deterministic hash: %q != %q", a, b)
	}
	if a == c {
		t.Fatalf("expected different hash for changed config: %q", a)
	}
}
