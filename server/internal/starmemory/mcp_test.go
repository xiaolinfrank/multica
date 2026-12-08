package starmemory

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

type testRPCResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  json.RawMessage `json:"result"`
	Error   *jsonRPCError   `json:"error"`
}

func runMCPSession(t *testing.T, server *MCPServer, lines ...string) []testRPCResponse {
	t.Helper()

	var in bytes.Buffer
	for _, line := range lines {
		in.WriteString(line)
		in.WriteByte('\n')
	}

	var out bytes.Buffer
	if err := server.Run(&in, &out); err != nil {
		t.Fatalf("MCPServer.Run failed: %v", err)
	}

	rawLines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if strings.TrimSpace(out.String()) == "" {
		return nil
	}

	responses := make([]testRPCResponse, 0, len(rawLines))
	for i, raw := range rawLines {
		var resp testRPCResponse
		if err := json.Unmarshal([]byte(raw), &resp); err != nil {
			t.Fatalf("response line %d is not valid JSON: %v\nline: %s", i, err, raw)
		}
		responses = append(responses, resp)
	}
	return responses
}

func mustMarshalRequest(t *testing.T, req map[string]any) string {
	t.Helper()
	data, err := json.Marshal(req)
	if err != nil {
		t.Fatalf("marshal request: %v", err)
	}
	return string(data)
}

func decodeToolCallResult(t *testing.T, resp testRPCResponse) (callToolResult, string) {
	t.Helper()
	if resp.Error != nil {
		t.Fatalf("unexpected JSON-RPC error: %+v", resp.Error)
	}
	var res callToolResult
	if err := json.Unmarshal(resp.Result, &res); err != nil {
		t.Fatalf("unmarshal callToolResult: %v\nraw: %s", err, string(resp.Result))
	}
	if len(res.Content) != 1 || res.Content[0].Type != "text" {
		t.Fatalf("expected single text content block, got %+v", res.Content)
	}
	return res, res.Content[0].Text
}

func TestMCPServerFullLifecycle(t *testing.T) {
	store, err := NewStore(StoreOptions{
		Root:    t.TempDir(),
		Machine: "dev-workstation",
		Source:  "test-agent",
	})
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	server := &MCPServer{
		Store:   store,
		Version: "1.2.3",
	}

	responses := runMCPSession(
		t,
		server,
		mustMarshalRequest(t, map[string]any{
			"jsonrpc": "2.0",
			"id":      1,
			"method":  "initialize",
			"params": map[string]any{
				"protocolVersion": "2025-03-26",
			},
		}),
		// Notifications without id must not produce responses.
		mustMarshalRequest(t, map[string]any{
			"jsonrpc": "2.0",
			"method":  "notifications/initialized",
		}),
		mustMarshalRequest(t, map[string]any{
			"jsonrpc": "2.0",
			"method":  "notifications/cancelled",
			"params":  map[string]any{"requestId": 999},
		}),
		mustMarshalRequest(t, map[string]any{
			"jsonrpc": "2.0",
			"id":      2,
			"method":  "ping",
		}),
		mustMarshalRequest(t, map[string]any{
			"jsonrpc": "2.0",
			"id":      3,
			"method":  "tools/list",
		}),
		// Omitted arguments should default cleanly.
		mustMarshalRequest(t, map[string]any{
			"jsonrpc": "2.0",
			"id":      4,
			"method":  "tools/call",
			"params": map[string]any{
				"name": "memory_list_profiles",
			},
		}),
		mustMarshalRequest(t, map[string]any{
			"jsonrpc": "2.0",
			"id":      5,
			"method":  "tools/call",
			"params": map[string]any{
				"name": "memory_write",
				"arguments": map[string]any{
					"concept_id":  "projects/demo-app",
					"type":        "Project",
					"title":       "Demo App Architecture",
					"description": "Shared memory design notes for demo-app",
					"body":        "Use atomic temp-file writes and BM25 search for offline recall.",
					"tags":        []string{"demo-app", "architecture"},
					"extra_json":  `{"owner":"platform"}`,
				},
			},
		}),
		mustMarshalRequest(t, map[string]any{
			"jsonrpc": "2.0",
			"id":      6,
			"method":  "tools/call",
			"params": map[string]any{
				"name": "memory_search",
				"arguments": map[string]any{
					"query": "atomic temp-file demo-app",
					"limit": 5,
				},
			},
		}),
		mustMarshalRequest(t, map[string]any{
			"jsonrpc": "2.0",
			"id":      7,
			"method":  "tools/call",
			"params": map[string]any{
				"name": "memory_read",
				"arguments": map[string]any{
					"concept_id": "projects/demo-app",
				},
			},
		}),
		mustMarshalRequest(t, map[string]any{
			"jsonrpc": "2.0",
			"id":      8,
			"method":  "tools/call",
			"params": map[string]any{
				"name": "memory_append_log",
				"arguments": map[string]any{
					"action": "write",
					"detail": "Recorded demo-app architecture summary",
				},
			},
		}),
		mustMarshalRequest(t, map[string]any{
			"jsonrpc": "2.0",
			"id":      9,
			"method":  "tools/call",
			"params": map[string]any{
				"name":      "memory_open_profile",
				"arguments": map[string]any{},
			},
		}),
		mustMarshalRequest(t, map[string]any{
			"jsonrpc": "2.0",
			"id":      10,
			"method":  "tools/call",
			"params": map[string]any{
				"name": "memory_create_profile",
				"arguments": map[string]any{
					"profile_id": "reviewer",
					"name":       "Code Reviewer",
					"persona":    "Focus on correctness, lock safety, and boundary tests.",
				},
			},
		}),
		mustMarshalRequest(t, map[string]any{
			"jsonrpc": "2.0",
			"id":      11,
			"method":  "tools/call",
			"params": map[string]any{
				"name": "memory_list_profiles",
			},
		}),
		mustMarshalRequest(t, map[string]any{
			"jsonrpc": "2.0",
			"id":      12,
			"method":  "tools/call",
			"params": map[string]any{
				"name": "memory_delete_profile",
				"arguments": map[string]any{
					"profile_id": "reviewer",
				},
			},
		}),
		mustMarshalRequest(t, map[string]any{
			"jsonrpc": "2.0",
			"id":      13,
			"method":  "tools/call",
			"params": map[string]any{
				"name": "memory_list_profiles",
			},
		}),
	)

	if len(responses) != 13 {
		t.Fatalf("expected 13 responses (notifications produce none), got %d", len(responses))
	}

	// 1. initialize
	var initRes initializeResult
	if err := json.Unmarshal(responses[0].Result, &initRes); err != nil {
		t.Fatalf("unmarshal initialize result: %v", err)
	}
	if initRes.ProtocolVersion != "2025-03-26" {
		t.Fatalf("expected protocolVersion 2025-03-26, got %q", initRes.ProtocolVersion)
	}
	if initRes.ServerInfo.Name != "star-memory" || initRes.ServerInfo.Version != "1.2.3" {
		t.Fatalf("unexpected serverInfo: %+v", initRes.ServerInfo)
	}
	if initRes.Capabilities.Tools == nil {
		t.Fatalf("expected non-nil capabilities.tools")
	}

	// 2. ping
	if string(bytes.TrimSpace(responses[1].Result)) != "{}" {
		t.Fatalf("expected empty object for ping, got %s", string(responses[1].Result))
	}

	// 3. tools/list
	var toolsRes listToolsResult
	if err := json.Unmarshal(responses[2].Result, &toolsRes); err != nil {
		t.Fatalf("unmarshal tools/list result: %v", err)
	}
	expectedTools := map[string][]string{
		"memory_list_profiles":  nil,
		"memory_create_profile": {"profile_id"},
		"memory_delete_profile": {"profile_id"},
		"memory_open_profile":   nil,
		"memory_search":         {"query"},
		"memory_read":           {"concept_id"},
		"memory_write":          {"concept_id", "type"},
		"memory_append_log":     {"action", "detail"},
	}
	if len(toolsRes.Tools) != len(expectedTools) {
		t.Fatalf("expected %d tools, got %d", len(expectedTools), len(toolsRes.Tools))
	}
	seenTools := make(map[string]bool, len(toolsRes.Tools))
	for _, tool := range toolsRes.Tools {
		wantReq, ok := expectedTools[tool.Name]
		if !ok {
			t.Fatalf("unexpected tool in tools/list: %q", tool.Name)
		}
		seenTools[tool.Name] = true
		if tool.InputSchema["type"] != "object" {
			t.Fatalf("tool %q inputSchema.type = %v, want object", tool.Name, tool.InputSchema["type"])
		}
		if len(wantReq) > 0 {
			rawReq, _ := json.Marshal(tool.InputSchema["required"])
			var gotReq []string
			if err := json.Unmarshal(rawReq, &gotReq); err != nil {
				t.Fatalf("tool %q required decode: %v", tool.Name, err)
			}
			if fmt.Sprint(gotReq) != fmt.Sprint(wantReq) {
				t.Fatalf("tool %q required = %v, want %v", tool.Name, gotReq, wantReq)
			}
		}
	}
	if len(seenTools) != len(expectedTools) {
		t.Fatalf("duplicate or missing tools: %+v", seenTools)
	}

	// 4. memory_list_profiles (auto-initialized self)
	res, text := decodeToolCallResult(t, responses[3])
	if res.IsError {
		t.Fatalf("memory_list_profiles failed: %s", text)
	}
	var listPayload struct {
		Profiles []Profile `json:"profiles"`
	}
	if err := json.Unmarshal([]byte(text), &listPayload); err != nil {
		t.Fatalf("unmarshal profiles: %v", err)
	}
	if len(listPayload.Profiles) != 1 || listPayload.Profiles[0].ID != DefaultProfileID {
		t.Fatalf("expected auto-initialized %q profile, got %+v", DefaultProfileID, listPayload.Profiles)
	}

	// 5. memory_write
	res, text = decodeToolCallResult(t, responses[4])
	if res.IsError {
		t.Fatalf("memory_write failed: %s", text)
	}
	var written Concept
	if err := json.Unmarshal([]byte(text), &written); err != nil {
		t.Fatalf("unmarshal written concept: %v", err)
	}
	if written.ConceptID != "projects/demo-app" || written.Machine != "dev-workstation" || written.Source != "test-agent" {
		t.Fatalf("unexpected written concept: %+v", written)
	}

	// 6. memory_search
	res, text = decodeToolCallResult(t, responses[5])
	if res.IsError {
		t.Fatalf("memory_search failed: %s", text)
	}
	var searchPayload struct {
		ProfileID string         `json:"profile_id"`
		Query     string         `json:"query"`
		Results   []SearchResult `json:"results"`
	}
	if err := json.Unmarshal([]byte(text), &searchPayload); err != nil {
		t.Fatalf("unmarshal search payload: %v", err)
	}
	if searchPayload.ProfileID != DefaultProfileID || len(searchPayload.Results) == 0 || searchPayload.Results[0].ConceptID != "projects/demo-app" {
		t.Fatalf("unexpected search results: %+v", searchPayload)
	}

	// 7. memory_read
	res, text = decodeToolCallResult(t, responses[6])
	if res.IsError {
		t.Fatalf("memory_read failed: %s", text)
	}
	var readConcept Concept
	if err := json.Unmarshal([]byte(text), &readConcept); err != nil {
		t.Fatalf("unmarshal read concept: %v", err)
	}
	if readConcept.Title != "Demo App Architecture" || !strings.Contains(readConcept.Body, "BM25") {
		t.Fatalf("unexpected read concept: %+v", readConcept)
	}

	// 8. memory_append_log
	res, text = decodeToolCallResult(t, responses[7])
	if res.IsError {
		t.Fatalf("memory_append_log failed: %s", text)
	}

	// 9. memory_open_profile
	res, text = decodeToolCallResult(t, responses[8])
	if res.IsError {
		t.Fatalf("memory_open_profile failed: %s", text)
	}
	var opened Profile
	if err := json.Unmarshal([]byte(text), &opened); err != nil {
		t.Fatalf("unmarshal opened profile: %v", err)
	}
	if opened.ID != DefaultProfileID || !strings.Contains(opened.Index, "projects/demo-app.md") || !strings.Contains(opened.Log, "Recorded demo-app architecture summary") {
		t.Fatalf("opened profile missing expected index/log content: %+v", opened)
	}

	// 10. memory_create_profile
	res, text = decodeToolCallResult(t, responses[9])
	if res.IsError {
		t.Fatalf("memory_create_profile failed: %s", text)
	}
	var created Profile
	if err := json.Unmarshal([]byte(text), &created); err != nil {
		t.Fatalf("unmarshal created profile: %v", err)
	}
	if created.ID != "reviewer" || created.Name != "Code Reviewer" {
		t.Fatalf("unexpected created profile: %+v", created)
	}

	// 11. memory_list_profiles (now 2 profiles)
	res, text = decodeToolCallResult(t, responses[10])
	if res.IsError {
		t.Fatalf("memory_list_profiles (2) failed: %s", text)
	}
	listPayload.Profiles = nil
	if err := json.Unmarshal([]byte(text), &listPayload); err != nil {
		t.Fatalf("unmarshal profiles (2): %v", err)
	}
	if len(listPayload.Profiles) != 2 {
		t.Fatalf("expected 2 profiles after create, got %d", len(listPayload.Profiles))
	}

	// 12. memory_delete_profile
	res, text = decodeToolCallResult(t, responses[11])
	if res.IsError {
		t.Fatalf("memory_delete_profile failed: %s", text)
	}
	var deletedPayload struct {
		ProfileID string `json:"profile_id"`
		Deleted   bool   `json:"deleted"`
	}
	if err := json.Unmarshal([]byte(text), &deletedPayload); err != nil {
		t.Fatalf("unmarshal delete payload: %v", err)
	}
	if deletedPayload.ProfileID != "reviewer" || !deletedPayload.Deleted {
		t.Fatalf("unexpected delete payload: %+v", deletedPayload)
	}

	// 13. memory_list_profiles (back to 1 profile)
	res, text = decodeToolCallResult(t, responses[12])
	if res.IsError {
		t.Fatalf("memory_list_profiles (3) failed: %s", text)
	}
	listPayload.Profiles = nil
	if err := json.Unmarshal([]byte(text), &listPayload); err != nil {
		t.Fatalf("unmarshal profiles (3): %v", err)
	}
	if len(listPayload.Profiles) != 1 || listPayload.Profiles[0].ID != DefaultProfileID {
		t.Fatalf("expected only %q profile after delete, got %+v", DefaultProfileID, listPayload.Profiles)
	}
}

func TestMCPServerLargePayloadExceedsScannerLimit(t *testing.T) {
	store, err := NewStore(StoreOptions{
		Root:    t.TempDir(),
		Machine: "dev-workstation",
		Source:  "test-agent",
	})
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	server := &MCPServer{Store: store, Version: "0.1.0"}

	// Construct a >160KB Markdown body to verify lines far larger than 64KB succeed.
	largeBody := strings.Repeat("Large concept payload line for stdio framing test.\n", 3300)
	if len(largeBody) <= 128*1024 {
		t.Fatalf("expected test body > 128KB, got %d bytes", len(largeBody))
	}

	responses := runMCPSession(
		t,
		server,
		mustMarshalRequest(t, map[string]any{
			"jsonrpc": "2.0",
			"id":      "write-large",
			"method":  "tools/call",
			"params": map[string]any{
				"name": "memory_write",
				"arguments": map[string]any{
					"concept_id": "expertise/large-document",
					"type":       "Reference",
					"title":      "Large Document",
					"body":       largeBody,
				},
			},
		}),
		mustMarshalRequest(t, map[string]any{
			"jsonrpc": "2.0",
			"id":      "read-large",
			"method":  "tools/call",
			"params": map[string]any{
				"name": "memory_read",
				"arguments": map[string]any{
					"concept_id": "expertise/large-document",
				},
			},
		}),
	)

	if len(responses) != 2 {
		t.Fatalf("expected 2 responses, got %d", len(responses))
	}

	writeRes, writeText := decodeToolCallResult(t, responses[0])
	if writeRes.IsError {
		t.Fatalf("large memory_write failed: %s", writeText)
	}

	readRes, readText := decodeToolCallResult(t, responses[1])
	if readRes.IsError {
		t.Fatalf("large memory_read failed: %s", readText)
	}
	var concept Concept
	if err := json.Unmarshal([]byte(readText), &concept); err != nil {
		t.Fatalf("unmarshal large concept: %v", err)
	}
	if concept.Body != largeBody {
		t.Fatalf("large body mismatch: got %d bytes, want %d bytes", len(concept.Body), len(largeBody))
	}
}

func TestMCPServerErrorHandlingAndRecovery(t *testing.T) {
	store, err := NewStore(StoreOptions{
		Root:    t.TempDir(),
		Machine: "dev-workstation",
		Source:  "test-agent",
	})
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	server := &MCPServer{Store: store}

	responses := runMCPSession(
		t,
		server,
		// Malformed JSON -> -32700 Parse error.
		`{"jsonrpc": "2.0", "id": 1, broken`,
		// Unknown method -> -32601 Method not found.
		mustMarshalRequest(t, map[string]any{
			"jsonrpc": "2.0",
			"id":      2,
			"method":  "resources/list",
		}),
		// Unknown tool -> MCP tool error (isError: true).
		mustMarshalRequest(t, map[string]any{
			"jsonrpc": "2.0",
			"id":      3,
			"method":  "tools/call",
			"params": map[string]any{
				"name":      "memory_nonexistent",
				"arguments": map[string]any{},
			},
		}),
		// Invalid tool execution (path traversal) -> MCP tool error (isError: true).
		mustMarshalRequest(t, map[string]any{
			"jsonrpc": "2.0",
			"id":      4,
			"method":  "tools/call",
			"params": map[string]any{
				"name": "memory_read",
				"arguments": map[string]any{
					"concept_id": "../secret",
				},
			},
		}),
		// Unsupported protocol version falls back to 2024-11-05 and defaults empty version to "dev".
		mustMarshalRequest(t, map[string]any{
			"jsonrpc": "2.0",
			"id":      5,
			"method":  "initialize",
			"params": map[string]any{
				"protocolVersion": "1999-01-01",
			},
		}),
		// Follow-up ping confirms the server loop stays alive after all errors.
		mustMarshalRequest(t, map[string]any{
			"jsonrpc": "2.0",
			"id":      6,
			"method":  "ping",
		}),
	)

	if len(responses) != 6 {
		t.Fatalf("expected 6 responses, got %d", len(responses))
	}

	// 1. Parse error
	if responses[0].Error == nil || responses[0].Error.Code != jsonRPCParseError {
		t.Fatalf("expected parse error %d, got %+v", jsonRPCParseError, responses[0].Error)
	}
	if string(responses[0].ID) != "null" {
		t.Fatalf("expected null id on parse error, got %s", string(responses[0].ID))
	}

	// 2. Method not found
	if responses[1].Error == nil || responses[1].Error.Code != jsonRPCMethodNotFound {
		t.Fatalf("expected method not found %d, got %+v", jsonRPCMethodNotFound, responses[1].Error)
	}
	if string(responses[1].ID) != "2" {
		t.Fatalf("expected id 2, got %s", string(responses[1].ID))
	}

	// 3. Unknown tool -> isError: true
	res, text := decodeToolCallResult(t, responses[2])
	if !res.IsError || !strings.Contains(text, "unknown tool") {
		t.Fatalf("expected unknown tool error, got isError=%v text=%s", res.IsError, text)
	}

	// 4. Path traversal -> isError: true
	res, text = decodeToolCallResult(t, responses[3])
	if !res.IsError {
		t.Fatalf("expected path traversal error, got success: %s", text)
	}

	// 5. Fallback protocolVersion & default version
	var initRes initializeResult
	if err := json.Unmarshal(responses[4].Result, &initRes); err != nil {
		t.Fatalf("unmarshal initialize fallback: %v", err)
	}
	if initRes.ProtocolVersion != defaultProtocolVersion {
		t.Fatalf("expected fallback protocolVersion %q, got %q", defaultProtocolVersion, initRes.ProtocolVersion)
	}
	if initRes.ServerInfo.Version != defaultMCPVersion {
		t.Fatalf("expected default version %q, got %q", defaultMCPVersion, initRes.ServerInfo.Version)
	}

	// 6. Loop survived and answered ping
	if responses[5].Error != nil || string(bytes.TrimSpace(responses[5].Result)) != "{}" {
		t.Fatalf("expected healthy ping response after errors, got result=%s err=%+v", string(responses[5].Result), responses[5].Error)
	}
}

func TestRenderThinShell(t *testing.T) {
	t.Setenv("STAR_MEMORY_MACHINE", "env-fallback-host")

	rendered := RenderThinShell("dev-box-01")
	for _, want := range []string{
		"<!-- BAYCLAW-STAR-MEMORY-START -->",
		"<!-- BAYCLAW-STAR-MEMORY-MACHINE -->",
		"**Current machine**: `dev-box-01`",
		"<!-- /BAYCLAW-STAR-MEMORY-MACHINE -->",
		"# Star Memory（星舵共享记忆）",
		"`self`",
		"`memory_open_profile`",
		"`memory_search`",
		"`memory_read`",
		"`memory_write`",
		"`memory_append_log`",
		"`memory_delete_profile`",
		"`projects/<name>`",
		"`expertise/<topic>`",
		"`playbook.md`",
		"<!-- BAYCLAW-STAR-MEMORY-END -->",
	} {
		if !strings.Contains(rendered, want) {
			t.Errorf("RenderThinShell missing %q", want)
		}
	}

	if size := len(rendered); size < 900 || size > 2500 {
		t.Errorf("expected compact thin shell (~1.5-2KB), got %d bytes", size)
	}

	// Empty machine argument falls back to MachineName (env var).
	fallback := RenderThinShell("")
	if !strings.Contains(fallback, "**Current machine**: `env-fallback-host`") {
		t.Errorf("expected env fallback host in thin shell, got:\n%s", fallback)
	}

	// Backticks and newlines in machine name are sanitized so Markdown stays intact.
	sanitized := RenderThinShell("host`name\ninjected")
	if !strings.Contains(sanitized, "**Current machine**: `host name injected`") {
		t.Errorf("expected sanitized host name, got:\n%s", sanitized)
	}
}
