package aigateway

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
)

// ManagedModelPrefix is the client-side provider prefix that managed desktops
// may prepend to model IDs before forwarding to the server gateway.
const ManagedModelPrefix = "bayclaw-managed/"

// NormalizeModelID trims whitespace and strips the optional managed prefix.
func NormalizeModelID(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if stripped, ok := strings.CutPrefix(trimmed, ManagedModelPrefix); ok {
		return strings.TrimSpace(stripped)
	}
	return trimmed
}

// EffectiveModels computes the models permitted for a user by intersecting
// userAllowed with the server's global allowlist. A nil userAllowed slice means
// no per-user restriction (all global models are permitted); a non-nil empty
// slice permits no models.
func EffectiveModels(global []ModelDescriptor, userAllowed []string) []ModelDescriptor {
	if len(global) == 0 {
		return []ModelDescriptor{}
	}
	if userAllowed == nil {
		out := make([]ModelDescriptor, len(global))
		copy(out, global)
		return out
	}
	allowedSet := make(map[string]struct{}, len(userAllowed))
	for _, m := range userAllowed {
		if id := NormalizeModelID(m); id != "" {
			allowedSet[id] = struct{}{}
		}
	}
	out := make([]ModelDescriptor, 0, len(global))
	for _, m := range global {
		if _, ok := allowedSet[m.ID]; ok {
			out = append(out, m)
		}
	}
	return out
}

// DefaultModelID returns the first model marked Default, or the first model in
// the slice if none is marked Default.
func DefaultModelID(models []ModelDescriptor) string {
	if len(models) == 0 {
		return ""
	}
	for _, m := range models {
		if m.Default {
			return m.ID
		}
	}
	return models[0].ID
}

// ResolveAllowedModel strips any managed prefix and verifies the requested model
// exists in the user's effective model allowlist.
func ResolveAllowedModel(raw string, effective []ModelDescriptor) (ModelDescriptor, bool) {
	normalized := NormalizeModelID(raw)
	if normalized == "" {
		return ModelDescriptor{}, false
	}
	for _, m := range effective {
		if m.ID == normalized {
			return m, true
		}
	}
	return ModelDescriptor{}, false
}

// ToManagedModels converts internal descriptors into client-facing model views.
func ToManagedModels(models []ModelDescriptor) []ManagedModel {
	out := make([]ManagedModel, 0, len(models))
	for _, m := range models {
		var inputs []string
		if len(m.Input) > 0 {
			inputs = make([]string, len(m.Input))
			copy(inputs, m.Input)
		}
		out = append(out, ManagedModel{
			ID:            m.ID,
			Name:          m.Name,
			API:           m.API,
			ContextWindow: m.ContextWindow,
			ContextTokens: m.ContextTokens,
			Reasoning:     m.Reasoning,
			Input:         inputs,
		})
	}
	return out
}

// NormalizeAllowedModelsInput cleans an admin-provided model allowlist.
// A nil slice stays nil (meaning unrestricted); a non-nil slice is normalized
// and deduplicated.
func NormalizeAllowedModelsInput(in []string) []string {
	if in == nil {
		return nil
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, raw := range in {
		id := NormalizeModelID(raw)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	return out
}

// ComputePolicyRevision returns the first 16 lowercase hex characters of SHA-256
// over the JSON serialization of v.
func ComputePolicyRevision(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:8])
}

// RewriteRequestModel replaces only the top-level "model" field in a JSON
// object body, leaving all other fields untouched.
func RewriteRequestModel(body []byte, targetModel string) ([]byte, error) {
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(body, &obj); err != nil {
		return nil, fmt.Errorf("parse JSON object: %w", err)
	}
	if obj == nil {
		return nil, fmt.Errorf("request body must be a JSON object")
	}
	encodedModel, err := json.Marshal(targetModel)
	if err != nil {
		return nil, err
	}
	obj["model"] = json.RawMessage(encodedModel)
	return json.Marshal(obj)
}
