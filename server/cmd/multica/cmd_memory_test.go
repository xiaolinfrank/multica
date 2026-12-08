package main

import (
	"bytes"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/starmemory"
)

func runMemoryCLI(t *testing.T, args ...string) string {
	t.Helper()
	cmd := newMemoryCommand()
	cmd.SetArgs(args)
	var out, stderr bytes.Buffer
	cmd.SetOut(&out)
	cmd.SetErr(&stderr)
	if err := cmd.Execute(); err != nil {
		t.Fatalf("memory %v: %v\n%s", args, err, stderr.String())
	}
	return out.String()
}

func readMemoryJSON[T any](t *testing.T, output string) T {
	t.Helper()
	var result T
	if err := json.Unmarshal([]byte(output), &result); err != nil {
		t.Fatalf("decode memory output %q: %v", output, err)
	}
	return result
}

func TestMemoryRegistered(t *testing.T) {
	cmd, args, err := rootCmd.Find([]string{"memory", "mcp"})
	if err != nil || len(args) != 0 || cmd == nil || cmd.Name() != "mcp" || cmd.Parent() != memoryCmd || memoryCmd.GroupID != groupAdditional {
		t.Fatalf("memory mcp registration: cmd=%v args=%v err=%v", cmd, args, err)
	}
}

func TestMemoryInitHealthAndSearch(t *testing.T) {
	root := t.TempDir()
	t.Setenv("STAR_MEMORY_ROOT", filepath.Join(t.TempDir(), "unused"))
	for range 2 {
		result := readMemoryJSON[struct {
			OK        bool   `json:"ok"`
			Root      string `json:"root"`
			ProfileID string `json:"profile_id"`
		}](t, runMemoryCLI(t, "init", "--root", root, "--json"))
		if !result.OK || result.Root != root || result.ProfileID != starmemory.DefaultProfileID {
			t.Fatalf("init result = %+v", result)
		}
	}
	store, err := starmemory.NewStore(starmemory.StoreOptions{Root: root, Machine: "sample-machine", Source: "sample-client"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.WriteConcept(starmemory.DefaultProfileID, starmemory.WriteConceptInput{
		ConceptID: "projects/sample", Type: "Project", Title: "Sample roadmap", Body: "Planning notes",
	}); err != nil {
		t.Fatal(err)
	}

	health := readMemoryJSON[starmemory.HealthReport](t, runMemoryCLI(t, "health", "--root", root, "--json"))
	if !health.OK || health.Status != "healthy" || health.ProfileCount != 1 || health.ConceptCount != 1 {
		t.Fatalf("health result = %+v", health)
	}

	t.Setenv("STAR_MEMORY_ROOT", root)
	results := readMemoryJSON[[]starmemory.SearchResult](t, runMemoryCLI(t, "search", "--query", "roadmap", "--json"))
	if len(results) != 1 || results[0].ConceptID != "projects/sample" {
		t.Fatalf("search results = %+v", results)
	}
	noResults := readMemoryJSON[[]starmemory.SearchResult](t, runMemoryCLI(t, "search", "--query", "absentword", "--json"))
	if noResults == nil || len(noResults) != 0 {
		t.Fatalf("expected an empty JSON array, got %+v", noResults)
	}

	indexPath := filepath.Join(root, "profiles", starmemory.DefaultProfileID, ".index", "index.json")
	if err := os.WriteFile(indexPath, []byte("invalid JSON"), 0o600); err != nil {
		t.Fatal(err)
	}
	health = readMemoryJSON[starmemory.HealthReport](t, runMemoryCLI(t, "health", "--root", root, "--json"))
	if health.OK || health.Repaired || len(health.Issues) == 0 {
		t.Fatalf("expected corrupt index to be reported, got %+v", health)
	}
	health = readMemoryJSON[starmemory.HealthReport](t, runMemoryCLI(t, "health", "--root", root, "--repair", "--json"))
	if !health.OK || !health.Repaired || health.Status != "repaired" || health.ConceptCount != 1 {
		t.Fatalf("expected index repair, got %+v", health)
	}
}

func TestMemorySearchRequiresQuery(t *testing.T) {
	root := t.TempDir()
	for _, args := range [][]string{nil, {"--query", " "}} {
		cmd := newMemoryCommand()
		cmd.SetArgs(append([]string{"search", "--root", root}, args...))
		cmd.SetOut(&bytes.Buffer{})
		cmd.SetErr(&bytes.Buffer{})
		if err := cmd.Execute(); err == nil || !strings.Contains(err.Error(), "query") {
			t.Fatalf("expected a query validation error for %v, got %v", args, err)
		}
	}
}

func TestMemoryPrintShell(t *testing.T) {
	t.Setenv("STAR_MEMORY_MACHINE", "fallback-machine")
	output := runMemoryCLI(t, "print-shell", "--machine", "sample-machine")
	for _, want := range []string{"<!-- BAYCLAW-STAR-MEMORY-START -->", "sample-machine", "memory_search", "<!-- BAYCLAW-STAR-MEMORY-END -->"} {
		if !strings.Contains(output, want) {
			t.Errorf("print-shell output is missing %q", want)
		}
	}
	if output := runMemoryCLI(t, "print-shell"); !strings.Contains(output, "fallback-machine") {
		t.Errorf("print-shell output is missing the environment machine: %q", output)
	}
}

func TestMemoryRebuildIndexInitializesEmptyStore(t *testing.T) {
	root := t.TempDir()
	runMemoryCLI(t, "rebuild-index", "--root", root, "--json")
	health := readMemoryJSON[starmemory.HealthReport](t, runMemoryCLI(t, "health", "--root", root, "--json"))
	if !health.OK || health.ProfileCount != 1 || health.ConceptCount != 0 {
		t.Fatalf("health after rebuilding an empty store = %+v", health)
	}
}

func TestMemoryMCPAndRebuildIndex(t *testing.T) {
	root := t.TempDir()
	t.Setenv("STAR_MEMORY_SOURCE", "fallback-client")
	t.Setenv("STAR_MEMORY_MACHINE", "fallback-machine")

	clientConn, serverConn := net.Pipe()
	t.Cleanup(func() {
		clientConn.Close()
		serverConn.Close()
	})
	if err := clientConn.SetDeadline(time.Now().Add(10 * time.Second)); err != nil {
		t.Fatal(err)
	}
	cmd := newMemoryCommand()
	cmd.SetArgs([]string{"mcp", "--root", root, "--source", "sample-client", "--machine", "sample-machine"})
	cmd.SetIn(serverConn)
	cmd.SetOut(serverConn)
	var stderr bytes.Buffer
	cmd.SetErr(&stderr)
	done := make(chan error, 1)
	go func() {
		defer serverConn.Close()
		done <- cmd.Execute()
	}()

	encoder := json.NewEncoder(clientConn)
	decoder := json.NewDecoder(clientConn)
	request := func(id int, method string, params map[string]any) json.RawMessage {
		t.Helper()
		message := map[string]any{"jsonrpc": "2.0", "id": id, "method": method}
		if params != nil {
			message["params"] = params
		}
		if err := encoder.Encode(message); err != nil {
			t.Fatalf("send MCP %s: %v", method, err)
		}
		var reply struct {
			JSONRPC string          `json:"jsonrpc"`
			ID      int             `json:"id"`
			Result  json.RawMessage `json:"result"`
			Error   json.RawMessage `json:"error"`
		}
		if err := decoder.Decode(&reply); err != nil {
			t.Fatalf("receive MCP %s: %v", method, err)
		}
		if reply.JSONRPC != "2.0" || reply.ID != id || len(reply.Result) == 0 || len(reply.Error) != 0 {
			t.Fatalf("unexpected MCP response for %s: %+v", method, reply)
		}
		return reply.Result
	}

	initialization := request(1, "initialize", map[string]any{"protocolVersion": "2025-03-26", "capabilities": map[string]any{}, "clientInfo": map[string]string{"name": "test-client", "version": "1"}})
	initResult := readMemoryJSON[struct {
		ProtocolVersion string `json:"protocolVersion"`
		ServerInfo      struct {
			Name    string `json:"name"`
			Version string `json:"version"`
		} `json:"serverInfo"`
	}](t, string(initialization))
	if initResult.ProtocolVersion != "2025-03-26" || initResult.ServerInfo.Name != "star-memory" || initResult.ServerInfo.Version != version {
		t.Fatalf("MCP initialize result = %+v", initResult)
	}
	if err := encoder.Encode(map[string]string{"jsonrpc": "2.0", "method": "notifications/initialized"}); err != nil {
		t.Fatalf("send MCP initialized notification: %v", err)
	}
	request(2, "ping", nil)
	call := func(id int, name string, args map[string]any) {
		t.Helper()
		result := request(id, "tools/call", map[string]any{"name": name, "arguments": args})
		envelope := readMemoryJSON[struct {
			Content []json.RawMessage `json:"content"`
			IsError bool              `json:"isError"`
		}](t, string(result))
		if envelope.IsError || len(envelope.Content) == 0 {
			t.Fatalf("MCP %s failed: %s", name, result)
		}
	}
	call(3, "memory_create_profile", map[string]any{"profile_id": "sample"})
	call(4, "memory_write", map[string]any{
		"profile_id": "sample", "concept_id": "projects/sample", "type": "Project", "title": "Sample roadmap", "body": "Planning notes",
	})
	call(5, "memory_write", map[string]any{
		"profile_id": "sample", "concept_id": "projects/notes", "type": "Project", "title": "Meeting notes", "body": "Discussed the roadmap",
	})

	if err := clientConn.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err != nil || stderr.Len() != 0 {
			t.Fatalf("MCP exit: %v\nstderr: %s", err, stderr.String())
		}
	case <-time.After(10 * time.Second):
		t.Fatal("MCP server did not exit after input closed")
	}

	for _, profileID := range []string{starmemory.DefaultProfileID, "sample"} {
		indexPath := filepath.Join(root, "profiles", profileID, ".index", "index.json")
		if err := os.WriteFile(indexPath, []byte("invalid JSON"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	result := readMemoryJSON[struct {
		OK           bool   `json:"ok"`
		Root         string `json:"root"`
		ProfileCount int    `json:"profileCount"`
	}](t, runMemoryCLI(t, "rebuild-index", "--root", root, "--json"))
	if !result.OK || result.Root != root || result.ProfileCount != 2 {
		t.Fatalf("rebuild-index result = %+v", result)
	}
	health := readMemoryJSON[starmemory.HealthReport](t, runMemoryCLI(t, "health", "--root", root, "--json"))
	if !health.OK || health.ProfileCount != 2 || health.ConceptCount != 2 {
		t.Fatalf("health after rebuilding both indexes = %+v", health)
	}
	results := readMemoryJSON[[]struct {
		ConceptID string `json:"concept_id"`
		Machine   string `json:"machine"`
		Source    string `json:"source"`
	}](t, runMemoryCLI(t, "search", "--root", root, "--profile-id", "sample", "--query", "roadmap", "--limit", "1", "--json"))
	if len(results) != 1 || results[0].ConceptID != "projects/sample" || results[0].Machine != "sample-machine" || results[0].Source != "sample-client" {
		t.Fatalf("search results after MCP write = %+v", results)
	}
}
