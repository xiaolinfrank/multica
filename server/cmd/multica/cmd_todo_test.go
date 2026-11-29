package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/spf13/cobra"
)

func runTodoTestCommand(t *testing.T, cmd *cobra.Command, args ...string) {
	t.Helper()
	cmd.SetArgs(args)
	cmd.SetOut(io.Discard)
	cmd.SetErr(io.Discard)
	cmd.SilenceUsage = true
	cmd.SilenceErrors = true
	if err := cmd.Execute(); err != nil {
		t.Fatalf("execute %s: %v", cmd.Name(), err)
	}
}

func TestTodoListSendsFilters(t *testing.T) {
	var gotPath, gotQuery string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotQuery = r.URL.Path, r.URL.RawQuery
		_ = json.NewEncoder(w).Encode(map[string]any{"todos": []any{}})
	}))
	defer srv.Close()
	setCLITestServerEnv(t, srv.URL)

	cmd := newTodoListCommand()
	runTodoTestCommand(t, cmd, "--view", "from_agents", "--assignee", "me", "--status", "open", "--source-type", "agent_cli", "--issue", "BIO-7", "--project", "p-1", "--q", "quote", "--limit", "10")

	if gotPath != "/api/todos" {
		t.Fatalf("path = %q", gotPath)
	}
	values := map[string]string{}
	for _, pair := range splitQuery(gotQuery) {
		values[pair[0]] = pair[1]
	}
	if values["view"] != "from_agents" || values["assignee_user_id"] != "me" || values["status"] != "open" ||
		values["source_type"] != "agent_cli" || values["linked_issue_id"] != "BIO-7" ||
		values["project_id"] != "p-1" || values["q"] != "quote" || values["limit"] != "10" {
		t.Fatalf("query = %s", gotQuery)
	}
}

func TestTodoCreateSendsBody(t *testing.T) {
	var body map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/todos" {
			t.Errorf("request = %s %s", r.Method, r.URL.Path)
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		_ = json.NewEncoder(w).Encode(map[string]any{"id": "todo-1"})
	}))
	defer srv.Close()
	setCLITestServerEnv(t, srv.URL)

	cmd := newTodoCreateCommand()
	runTodoTestCommand(t, cmd, "--title", "Confirm CRO quote", "--assignee", "u-1", "--notes", "see thread",
		"--due", "2026-12-01", "--priority", "high", "--issue", "BIO-7", "--private", "--idempotency-key", "k1")

	if body["title"] != "Confirm CRO quote" || body["assignee_user_id"] != "u-1" || body["notes"] != "see thread" ||
		body["due_date"] != "2026-12-01" || body["priority"] != "high" || body["linked_issue_id"] != "BIO-7" ||
		body["visibility"] != "private" || body["idempotency_key"] != "k1" {
		t.Fatalf("body = %#v", body)
	}
}

func TestTodoUpdateCompletePromoteDelete(t *testing.T) {
	var calls []string
	var patchBody, promoteBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls = append(calls, r.Method+" "+r.URL.Path)
		switch {
		case r.Method == http.MethodPatch:
			_ = json.NewDecoder(r.Body).Decode(&patchBody)
		case r.Method == http.MethodPost && r.URL.Path == "/api/todos/t1/promote":
			_ = json.NewDecoder(r.Body).Decode(&promoteBody)
		case r.Method == http.MethodDelete:
			w.WriteHeader(http.StatusNoContent)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"id": "t1"})
	}))
	defer srv.Close()
	setCLITestServerEnv(t, srv.URL)

	runTodoTestCommand(t, newTodoUpdateCommand(), "t1", "--title", "New", "--clear-due", "--expected-revision", "3")
	runTodoTestCommand(t, newTodoCompleteCommand(), "t1")
	runTodoTestCommand(t, newTodoReopenCommand(), "t1")
	runTodoTestCommand(t, newTodoPromoteCommand(), "t1", "--project", "p-1", "--mark-done")
	runTodoTestCommand(t, newTodoDeleteCommand(), "t1")

	want := []string{
		"PATCH /api/todos/t1",
		"POST /api/todos/t1/complete",
		"POST /api/todos/t1/reopen",
		"POST /api/todos/t1/promote",
		"DELETE /api/todos/t1",
	}
	if len(calls) != len(want) {
		t.Fatalf("calls = %v", calls)
	}
	for i := range want {
		if calls[i] != want[i] {
			t.Fatalf("call %d = %q, want %q", i, calls[i], want[i])
		}
	}
	if patchBody["title"] != "New" || patchBody["clear_due_date"] != true || patchBody["expected_revision"] != float64(3) {
		t.Fatalf("patch body = %#v", patchBody)
	}
	if promoteBody["project_id"] != "p-1" || promoteBody["mark_done"] != true {
		t.Fatalf("promote body = %#v", promoteBody)
	}
}

func TestIssueCommentAddSendsTodoFlags(t *testing.T) {
	const issueID = "11111111-1111-4111-8111-111111111111"
	var body map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/issues/"+issueID:
			_ = json.NewEncoder(w).Encode(map[string]any{"id": issueID, "identifier": "TST-1"})
		case r.Method == http.MethodPost && r.URL.Path == "/api/issues/"+issueID+"/comments":
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "c1", "content": "hi"})
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
	}))
	defer srv.Close()
	setCLITestServerEnv(t, srv.URL)

	cmd := newIssueCommentAddTestCmd()
	if err := cmd.Flags().Set("content", "hi"); err != nil {
		t.Fatal(err)
	}
	_ = cmd.Flags().Set("create-todo", "true")
	_ = cmd.Flags().Set("suppress-todo-member", "u-2")
	if err := runIssueCommentAdd(cmd, []string{issueID}); err != nil {
		t.Fatal(err)
	}
	if body["create_todos"] != true {
		t.Fatalf("create_todos = %#v", body["create_todos"])
	}
	suppressed, _ := body["suppress_todo_member_ids"].([]any)
	if len(suppressed) != 1 || suppressed[0] != "u-2" {
		t.Fatalf("suppress_todo_member_ids = %#v", body["suppress_todo_member_ids"])
	}

	body = nil
	cmd = newIssueCommentAddTestCmd()
	_ = cmd.Flags().Set("content", "hi")
	_ = cmd.Flags().Set("no-todo", "true")
	if err := runIssueCommentAdd(cmd, []string{issueID}); err != nil {
		t.Fatal(err)
	}
	if body["no_todo"] != true {
		t.Fatalf("no_todo = %#v", body["no_todo"])
	}
}

func splitQuery(raw string) [][2]string {
	var out [][2]string
	for _, pair := range splitOn(raw, '&') {
		if pair == "" {
			continue
		}
		key, value, _ := cutOn(pair, '=')
		out = append(out, [2]string{unescapeQuery(key), unescapeQuery(value)})
	}
	return out
}

func splitOn(s string, sep byte) []string {
	var out []string
	start := 0
	for i := 0; i < len(s); i++ {
		if s[i] == sep {
			out = append(out, s[start:i])
			start = i + 1
		}
	}
	return append(out, s[start:])
}

func cutOn(s string, sep byte) (string, string, bool) {
	for i := 0; i < len(s); i++ {
		if s[i] == sep {
			return s[:i], s[i+1:], true
		}
	}
	return s, "", false
}

func unescapeQuery(s string) string {
	out := make([]byte, 0, len(s))
	for i := 0; i < len(s); i++ {
		if s[i] == '+' {
			out = append(out, ' ')
			continue
		}
		out = append(out, s[i])
	}
	return string(out)
}
