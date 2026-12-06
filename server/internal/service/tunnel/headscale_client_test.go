package tunnel

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestLoadConfigDefaultsAndValidation(t *testing.T) {
	cfg, err := LoadConfig(func(string) string { return "" })
	if err != nil {
		t.Fatalf("empty env should succeed: %v", err)
	}
	if cfg.Enabled {
		t.Fatal("expected Enabled=false by default")
	}
	if cfg.ClientTag != DefaultClientTag {
		t.Fatalf("expected default ClientTag %q, got %q", DefaultClientTag, cfg.ClientTag)
	}
	if cfg.PreAuthTTLSeconds != DefaultPreAuthTTLSeconds {
		t.Fatalf("expected default PreAuthTTLSeconds %d, got %d", DefaultPreAuthTTLSeconds, cfg.PreAuthTTLSeconds)
	}
	if !cfg.IsEmailAllowed("anyone@example.com") {
		t.Fatal("expected empty AllowedEmails to permit all users")
	}

	env := map[string]string{
		"DESKTOP_TUNNEL_ENABLED":             "true",
		"DESKTOP_TUNNEL_HEADSCALE_URL":       "https://hs.example.com:9443/",
		"DESKTOP_TUNNEL_HEADSCALE_API_KEY":   "hs-test-key",
		"DESKTOP_TUNNEL_HEADSCALE_USER":      "bayclaw-infra",
		"DESKTOP_TUNNEL_CLIENT_TAG":          "tag:custom-client",
		"DESKTOP_TUNNEL_CANONICAL_HOST":      "bayclaw.example.com",
		"DESKTOP_TUNNEL_LAN_ADDR":            "10.0.0.10:13000",
		"DESKTOP_TUNNEL_SERVER_TAILNET_ADDR": "100.64.0.2:13000",
		"DESKTOP_TUNNEL_BOOTSTRAP_URL":       "https://auth.example.com:9443/",
		"DESKTOP_TUNNEL_PREAUTH_TTL_SECONDS": "600",
		"DESKTOP_TUNNEL_ALLOWED_EMAILS":      "Alice@Example.com, bob@example.com, alice@example.com",
	}
	cfg, err = LoadConfig(func(k string) string { return env[k] })
	if err != nil {
		t.Fatalf("valid env failed: %v", err)
	}
	if !cfg.Enabled || cfg.HeadscaleURL != "https://hs.example.com:9443" || cfg.BootstrapURL != "https://auth.example.com:9443" {
		t.Fatalf("unexpected normalized config: %+v", cfg)
	}
	if cfg.PreAuthTTL() != 10*time.Minute {
		t.Fatalf("expected 10m TTL, got %v", cfg.PreAuthTTL())
	}
	if !cfg.IsEmailAllowed("ALICE@example.com") || !cfg.IsEmailAllowed("bob@example.com") || cfg.IsEmailAllowed("carol@example.com") {
		t.Fatalf("unexpected email allowlist evaluation: %+v", cfg.AllowedEmails)
	}

	for _, badTTL := range []string{"0", "59", "3601", "abc"} {
		_, err := LoadConfig(func(k string) string {
			if k == "DESKTOP_TUNNEL_PREAUTH_TTL_SECONDS" {
				return badTTL
			}
			return ""
		})
		if err == nil {
			t.Fatalf("expected error for invalid TTL %q", badTTL)
		}
	}
}

func TestDeterministicNodeName(t *testing.T) {
	name1 := DeterministicNodeName("user-123", "device-abc")
	name2 := DeterministicNodeName("user-123", "device-abc")
	name3 := DeterministicNodeName("user-123", "device-xyz")
	name4 := DeterministicNodeName("user-456", "device-abc")

	if name1 != name2 {
		t.Fatalf("expected deterministic output, got %q vs %q", name1, name2)
	}
	if name1 == name3 || name1 == name4 {
		t.Fatalf("expected distinct outputs for different inputs: %q, %q, %q", name1, name3, name4)
	}
	if len(name1) != 20 {
		t.Fatalf("expected 20-char hostname, got len=%d (%q)", len(name1), name1)
	}
	if !regexp.MustCompile(`^bc-[0-9a-f]{8}-[0-9a-f]{8}$`).MatchString(name1) {
		t.Fatalf("hostname %q does not match expected RFC-1123 pattern", name1)
	}
}

func TestHeadscaleClient_ResolveUsernameAndCreatePreAuthKey(t *testing.T) {
	var userListCalls atomic.Int32
	var gotAuth string
	var gotPayload map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/user":
			userListCalls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"users":[{"id":"7","name":"other"},{"id":"42","name":"bayclaw-infra"}]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/preauthkey":
			if err := json.NewDecoder(r.Body).Decode(&gotPayload); err != nil {
				t.Errorf("decode request body: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"preAuthKey":{"id":"99","key":"hskey-one-time-secret","expiration":"2026-12-06T14:45:00Z"}}`))
		default:
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	client := NewHeadscaleClient(srv.URL, "secret-admin-key", "bayclaw-infra", srv.Client())
	exp := time.Date(2026, 12, 6, 14, 45, 0, 0, time.UTC)

	res, err := client.CreatePreAuthKey(context.Background(), CreatePreAuthKeyInput{
		Reusable:   false,
		Ephemeral:  false,
		Expiration: exp,
		ACLTags:    []string{"tag:bayclaw-client"},
	})
	if err != nil {
		t.Fatalf("CreatePreAuthKey failed: %v", err)
	}
	if gotAuth != "Bearer secret-admin-key" {
		t.Fatalf("expected Bearer auth header, got %q", gotAuth)
	}
	if gotPayload["user"] != "42" {
		t.Fatalf("expected resolved numeric user ID \"42\", got %#v", gotPayload["user"])
	}
	if gotPayload["reusable"] != false || gotPayload["ephemeral"] != false {
		t.Fatalf("unexpected reusable/ephemeral flags: %#v", gotPayload)
	}
	if gotPayload["expiration"] != "2026-12-06T14:45:00Z" {
		t.Fatalf("unexpected expiration: %#v", gotPayload["expiration"])
	}
	tags, _ := gotPayload["aclTags"].([]any)
	if len(tags) != 1 || tags[0] != "tag:bayclaw-client" {
		t.Fatalf("unexpected aclTags: %#v", gotPayload["aclTags"])
	}
	if res.ID != "99" || res.Key != "hskey-one-time-secret" || !res.Expiration.Equal(exp) {
		t.Fatalf("unexpected PreAuthKey result: %+v", res)
	}

	// Second call should reuse the cached resolved user ID without hitting /api/v1/user again.
	if _, err := client.CreatePreAuthKey(context.Background(), CreatePreAuthKeyInput{
		Expiration: exp,
		ACLTags:    []string{"tag:bayclaw-client"},
	}); err != nil {
		t.Fatalf("second CreatePreAuthKey failed: %v", err)
	}
	if userListCalls.Load() != 1 {
		t.Fatalf("expected /api/v1/user to be called once (cached), got %d", userListCalls.Load())
	}
}

func TestHeadscaleClient_NumericUserSkipsLookup(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/user" {
			t.Errorf("numeric user ID should not query /api/v1/user")
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		if r.Method == http.MethodPost && r.URL.Path == "/api/v1/preauthkey" {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["user"] != "1" {
				t.Errorf("expected user \"1\", got %#v", body["user"])
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"preAuthKey":{"id":"10","key":"hskey-numeric","expiration":"2026-12-06T15:00:00Z"}}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	client := NewHeadscaleClient(srv.URL, "api-key", "1", srv.Client())
	res, err := client.CreatePreAuthKey(context.Background(), CreatePreAuthKeyInput{
		Expiration: time.Date(2026, 12, 6, 15, 0, 0, 0, time.UTC),
	})
	if err != nil {
		t.Fatalf("CreatePreAuthKey failed: %v", err)
	}
	if res.Key != "hskey-numeric" {
		t.Fatalf("unexpected key: %q", res.Key)
	}
}

func TestHeadscaleClient_DeleteNodesByNameAndIdempotent404(t *testing.T) {
	var mu sync.Mutex
	var deletedPaths []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer test-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/node":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"nodes": [
					{"id": "11", "name": "bc-11112222-33334444", "givenName": "bc-11112222-33334444"},
					{"id": "12", "name": "other-name", "givenName": "bc-11112222-33334444"},
					{"id": "13", "name": "unrelated-host", "givenName": "unrelated-host"}
				]
			}`))
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/api/v1/node/"):
			mu.Lock()
			deletedPaths = append(deletedPaths, r.URL.Path)
			mu.Unlock()
			if r.URL.Path == "/api/v1/node/12" || r.URL.Path == "/api/v1/node/404-node" {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	client := NewHeadscaleClient(srv.URL, "test-token", "1", srv.Client())

	ids, err := client.DeleteNodesByName(context.Background(), "bc-11112222-33334444")
	if err != nil {
		t.Fatalf("DeleteNodesByName failed: %v", err)
	}
	wantIDs := []string{"11", "12"}
	if !reflect.DeepEqual(ids, wantIDs) {
		t.Fatalf("expected deleted IDs %v, got %v", wantIDs, ids)
	}
	wantPaths := []string{"/api/v1/node/11", "/api/v1/node/12"}
	if !reflect.DeepEqual(deletedPaths, wantPaths) {
		t.Fatalf("expected DELETE paths %v, got %v", wantPaths, deletedPaths)
	}

	// Direct 404 delete must succeed idempotently.
	if err := client.DeleteNodeByID(context.Background(), "404-node"); err != nil {
		t.Fatalf("expected 404 delete to succeed idempotently, got %v", err)
	}
}
