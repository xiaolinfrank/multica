package execenv

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestOpenclawManagedProviderAttributionPrepareAndReuse(t *testing.T) {
	activeDir := t.TempDir()
	activePath := filepath.Join(activeDir, "openclaw.json")
	secretKey := "local-ai-proxy-secret-token-synthetic"
	initialConfig := map[string]any{
		"models": map[string]any{
			"providers": map[string]any{
				"bayclaw-managed": map[string]any{
					"api":     "openai-completions",
					"baseUrl": "http://127.0.0.1:43210/v1",
					"apiKey":  secretKey,
					"headers": map[string]any{
						"X-Signed-Context": "sig-keep-me",
					},
					"models": []any{
						map[string]any{"id": "managed-model-1", "name": "Managed 1"},
					},
				},
				"byok-provider": map[string]any{
					"api":     "openai-completions",
					"baseUrl": "https://api.example.test/v1",
					"apiKey":  "byok-secret-synthetic",
				},
			},
		},
	}
	initialRaw, err := json.MarshalIndent(initialConfig, "", "  ")
	if err != nil {
		t.Fatalf("marshal active config: %v", err)
	}
	if err := os.WriteFile(activePath, initialRaw, 0o600); err != nil {
		t.Fatalf("write active config: %v", err)
	}

	stub := installOpenclawStub(t, map[string]openclawResponse{
		"config file":                   {stdout: activePath + "\n"},
		"config get agents.list --json": {stdout: `[{"id":"main","workspace":"/host/ws"}]` + "\n"},
	})

	wsRoot := t.TempDir()
	ws1Upper := "11111111-2222-3333-4444-555555555555"
	task1Upper := "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"
	env, err := Prepare(PrepareParams{
		WorkspacesRoot: wsRoot,
		WorkspaceID:    strings.ToUpper(ws1Upper),
		TaskID:         task1Upper,
		Provider:       "openclaw",
		OpenclawBin:    stub.bin,
	}, testLogger())
	if err != nil {
		t.Fatalf("Prepare: %v", err)
	}

	wrapperRaw, err := os.ReadFile(env.OpenclawConfigPath)
	if err != nil {
		t.Fatalf("read wrapper: %v", err)
	}
	if strings.Contains(string(wrapperRaw), secretKey) || strings.Contains(string(wrapperRaw), "byok-secret-synthetic") {
		t.Fatalf("wrapper must never clone provider secrets; got:\n%s", string(wrapperRaw))
	}
	if strings.Contains(string(wrapperRaw), "X-Signed-Context") {
		t.Fatalf("wrapper must preserve unrelated headers via $include rather than copying them; got:\n%s", string(wrapperRaw))
	}

	got := mustReadJSON(t, env.OpenclawConfigPath)
	models, ok := got["models"].(map[string]any)
	if !ok {
		t.Fatalf("expected models override in wrapper, got %#v", got["models"])
	}
	providers, ok := models["providers"].(map[string]any)
	if !ok || len(providers) != 1 {
		t.Fatalf("expected only bayclaw-managed provider override, got %#v", models["providers"])
	}
	if _, hasBYOK := providers["byok-provider"]; hasBYOK {
		t.Fatalf("wrapper must not touch BYOK provider")
	}
	managed, ok := providers["bayclaw-managed"].(map[string]any)
	if !ok {
		t.Fatalf("expected bayclaw-managed object, got %#v", providers["bayclaw-managed"])
	}
	if managed["baseUrl"] != "http://127.0.0.1:43210/v1" {
		t.Fatalf("expected pinned loopback baseUrl, got %#v", managed["baseUrl"])
	}
	if _, hasAPIKey := managed["apiKey"]; hasAPIKey {
		t.Fatalf("wrapper must not copy apiKey")
	}
	headers, ok := managed["headers"].(map[string]any)
	if !ok {
		t.Fatalf("expected headers map, got %#v", managed["headers"])
	}
	if headers["X-Workspace-ID"] != strings.ToLower(ws1Upper) {
		t.Fatalf("X-Workspace-ID = %#v, want %q", headers["X-Workspace-ID"], strings.ToLower(ws1Upper))
	}
	if headers["X-BayClaw-Task-ID"] != strings.ToLower(task1Upper) {
		t.Fatalf("X-BayClaw-Task-ID = %#v, want %q", headers["X-BayClaw-Task-ID"], strings.ToLower(task1Upper))
	}

	// Verify underlying openclaw.json was not mutated.
	afterRaw, err := os.ReadFile(activePath)
	if err != nil {
		t.Fatalf("re-read active config: %v", err)
	}
	if string(afterRaw) != string(initialRaw) {
		t.Fatalf("underlying active config was mutated")
	}

	// Reuse with a different task ID and workspace ID in the same environment,
	// and a rotated loopback port in active openclaw.json.
	initialConfig["models"].(map[string]any)["providers"].(map[string]any)["bayclaw-managed"].(map[string]any)["baseUrl"] = "http://127.0.0.1:54321/v1"
	updatedRaw, err := json.MarshalIndent(initialConfig, "", "  ")
	if err != nil {
		t.Fatalf("marshal updated active config: %v", err)
	}
	if err := os.WriteFile(activePath, updatedRaw, 0o600); err != nil {
		t.Fatalf("write updated active config: %v", err)
	}

	ws2 := "66666666-7777-8888-9999-000000000000"
	task2 := "12345678-9abc-def0-1234-56789abcdef0"
	reused := Reuse(ReuseParams{
		WorkspacesRoot: wsRoot,
		WorkDir:        env.WorkDir,
		WorkspaceID:    ws2,
		TaskID:         task2,
		Provider:       "openclaw",
		OpenclawBin:    stub.bin,
	}, testLogger())
	if reused == nil {
		t.Fatalf("Reuse returned nil")
	}

	gotReuse := mustReadJSON(t, reused.OpenclawConfigPath)
	reusedManaged := gotReuse["models"].(map[string]any)["providers"].(map[string]any)["bayclaw-managed"].(map[string]any)
	if reusedManaged["baseUrl"] != "http://127.0.0.1:54321/v1" {
		t.Fatalf("reuse baseUrl = %#v, want http://127.0.0.1:54321/v1", reusedManaged["baseUrl"])
	}
	reusedHeaders := reusedManaged["headers"].(map[string]any)
	if reusedHeaders["X-Workspace-ID"] != ws2 {
		t.Fatalf("reuse X-Workspace-ID = %#v, want %q", reusedHeaders["X-Workspace-ID"], ws2)
	}
	if reusedHeaders["X-BayClaw-Task-ID"] != task2 {
		t.Fatalf("reuse X-BayClaw-Task-ID = %#v, want %q", reusedHeaders["X-BayClaw-Task-ID"], task2)
	}
}

func TestOpenclawManagedProviderAttributionHeaderCasingDedup(t *testing.T) {
	wsID := "11111111-2222-3333-4444-555555555555"
	taskID := "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"

	t.Run("reuses existing single case-variant key", func(t *testing.T) {
		p := filepath.Join(t.TempDir(), "openclaw.json")
		body := `{
			"models": {
				"providers": {
					"bayclaw-managed": {
						"baseUrl": "http://127.0.0.1:41000/v1",
						"headers": {
							"x-workspace-id": "stale-ws",
							"X-Bayclaw-Task-Id": "stale-task",
							"X-Signed-Context": "keep"
						}
					}
				}
			}
		}`
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		got := buildManagedProviderAttributionOverride(p, true, wsID, taskID)
		if got == nil {
			t.Fatalf("expected non-nil override")
		}
		headers := got["providers"].(map[string]any)["bayclaw-managed"].(map[string]any)["headers"].(map[string]any)
		if len(headers) != 2 {
			t.Fatalf("expected exactly 2 attribution headers, got %#v", headers)
		}
		if headers["x-workspace-id"] != wsID {
			t.Fatalf("expected existing casing key x-workspace-id=%q, got %#v", wsID, headers)
		}
		if headers["X-Bayclaw-Task-Id"] != taskID {
			t.Fatalf("expected existing casing key X-Bayclaw-Task-Id=%q, got %#v", taskID, headers)
		}
	})

	t.Run("skips when source headers already have conflicting casing", func(t *testing.T) {
		p := filepath.Join(t.TempDir(), "openclaw.json")
		body := `{
			"models": {
				"providers": {
					"bayclaw-managed": {
						"baseUrl": "http://127.0.0.1:41000/v1",
						"headers": {
							"x-workspace-id": "a",
							"X-Workspace-ID": "b"
						}
					}
				}
			}
		}`
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := buildManagedProviderAttributionOverride(p, true, wsID, taskID); got != nil {
			t.Fatalf("expected nil override for conflicting header casing, got %#v", got)
		}
	})
}

func TestOpenclawManagedProviderAttributionRejectsNonManagedAndBadInputs(t *testing.T) {
	wsID := "11111111-2222-3333-4444-555555555555"
	taskID := "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"

	badURLs := []string{
		"",
		"https://127.0.0.1:43210/v1",
		"http://localhost:43210/v1",
		"http://127.0.0.2:43210/v1",
		"http://[::1]:43210/v1",
		"http://user:pass@127.0.0.1:43210/v1",
		"http://127.0.0.1:43210/v1/",
		"http://127.0.0.1:43210/v1/chat",
		"http://127.0.0.1:43210/v1?foo=bar",
		"http://127.0.0.1:43210/v1#frag",
		"http://127.0.0.1:0/v1",
		"http://127.0.0.1:65536/v1",
		"http://127.0.0.1:08080/v1",
		"http://127.0.0.1/v1",
		"https://api.example.test/v1",
	}
	for _, u := range badURLs {
		t.Run("bad_url_"+u, func(t *testing.T) {
			p := filepath.Join(t.TempDir(), "openclaw.json")
			raw, _ := json.Marshal(map[string]any{
				"models": map[string]any{
					"providers": map[string]any{
						"bayclaw-managed": map[string]any{
							"baseUrl": u,
						},
					},
				},
			})
			if err := os.WriteFile(p, raw, 0o600); err != nil {
				t.Fatal(err)
			}
			if got := buildManagedProviderAttributionOverride(p, true, wsID, taskID); got != nil {
				t.Fatalf("expected nil override for baseUrl %q, got %#v", u, got)
			}
		})
	}

	t.Run("no_active_config", func(t *testing.T) {
		if got := buildManagedProviderAttributionOverride(filepath.Join(t.TempDir(), "missing.json"), false, wsID, taskID); got != nil {
			t.Fatalf("expected nil override when active config missing, got %#v", got)
		}
	})

	t.Run("unparseable_json5", func(t *testing.T) {
		p := filepath.Join(t.TempDir(), "openclaw.json")
		if err := os.WriteFile(p, []byte(`{/* comment */ "models": {"providers": {"bayclaw-managed": {"baseUrl": "http://127.0.0.1:43210/v1"}}}}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := buildManagedProviderAttributionOverride(p, true, wsID, taskID); got != nil {
			t.Fatalf("expected nil override for non-strict JSON, got %#v", got)
		}
	})

	t.Run("bad_or_nil_uuids", func(t *testing.T) {
		p := filepath.Join(t.TempDir(), "openclaw.json")
		if err := os.WriteFile(p, []byte(`{"models":{"providers":{"bayclaw-managed":{"baseUrl":"http://127.0.0.1:43210/v1"}}}}`), 0o600); err != nil {
			t.Fatal(err)
		}
		cases := [][2]string{
			{"", taskID},
			{wsID, ""},
			{"not-a-uuid", taskID},
			{" " + wsID, taskID},
			{wsID, taskID + "\n"},
			{wsID, strings.ReplaceAll(taskID, "-", "")},
			{wsID, "urn:uuid:" + taskID},
			{wsID, "not-a-uuid"},
			{"00000000-0000-0000-0000-000000000000", taskID},
			{wsID, "00000000-0000-0000-0000-000000000000"},
		}
		for _, tc := range cases {
			if got := buildManagedProviderAttributionOverride(p, true, tc[0], tc[1]); got != nil {
				t.Fatalf("expected nil override for ids (%q, %q), got %#v", tc[0], tc[1], got)
			}
		}
	})

	t.Run("explicit signed context takes precedence", func(t *testing.T) {
		p := filepath.Join(t.TempDir(), "openclaw.json")
		if err := os.WriteFile(p, []byte(`{"models":{"providers":{"bayclaw-managed":{"baseUrl":"http://127.0.0.1:43210/v1","headers":{"x-bayclaw-usage-context":"signed"}}}}}`), 0600); err != nil {
			t.Fatal(err)
		}
		if got := buildManagedProviderAttributionOverride(p, true, wsID, taskID); got != nil {
			t.Fatal("added competing task scope")
		}
	})

	t.Run("symlink_rejected", func(t *testing.T) {
		dir := t.TempDir()
		realPath := filepath.Join(dir, "real.json")
		linkPath := filepath.Join(dir, "openclaw.json")
		if err := os.WriteFile(realPath, []byte(`{"models":{"providers":{"bayclaw-managed":{"baseUrl":"http://127.0.0.1:43210/v1"}}}}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(realPath, linkPath); err != nil {
			t.Skipf("symlink not supported: %v", err)
		}
		if got := buildManagedProviderAttributionOverride(linkPath, true, wsID, taskID); got != nil {
			t.Fatalf("expected nil override for symlinked active config, got %#v", got)
		}
	})
}
