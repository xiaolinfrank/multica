package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/spf13/cobra"
)

const (
	todoTestUUID    = "11111111-1111-4111-8111-111111111111"
	todoTestProject = "22222222-2222-4222-8222-222222222222"
	todoTestModule  = "33333333-3333-4333-8333-333333333333"
	todoTestWork    = "44444444-4444-4444-8444-444444444444"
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

func todoQueryValues(raw string) map[string]string {
	values := map[string]string{}
	for _, pair := range splitQuery(raw) {
		values[pair[0]] = pair[1]
	}
	return values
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
	runTodoTestCommand(t, cmd, "--view", "from_agents", "--assignee", "me", "--status", "open",
		"--source-type", "agent_cli", "--issue", "BIO-7", "--project", todoTestProject,
		"--module", todoTestModule, "--q", "quote", "--limit", "10")

	if gotPath != "/api/todos" {
		t.Fatalf("path = %q", gotPath)
	}
	values := todoQueryValues(gotQuery)
	if values["view"] != "from_agents" || values["assignee_user_id"] != "me" || values["status"] != "open" ||
		values["source_type"] != "agent_cli" || values["linked_issue_id"] != "BIO-7" ||
		values["project_id"] != todoTestProject || values["module_id"] != todoTestModule ||
		values["q"] != "quote" || values["limit"] != "10" {
		t.Fatalf("query = %s", gotQuery)
	}
}

func TestTodoListResolvesProjectPrefixAndModuleTitle(t *testing.T) {
	projectPrefix := todoTestProject[:8]
	moduleTitle := "一期临床方案"
	var gotQuery string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/projects":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"projects": []any{
					map[string]any{"id": todoTestProject, "title": "Phase 1", "status": "active"},
				},
			})
		case "/api/modules":
			if r.URL.Query().Get("project_id") != todoTestProject {
				t.Errorf("modules project_id = %q, want resolved project", r.URL.Query().Get("project_id"))
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"modules": []any{
					map[string]any{"id": todoTestModule, "title": moduleTitle, "project_id": todoTestProject},
				},
			})
		case "/api/todos":
			gotQuery = r.URL.RawQuery
			_ = json.NewEncoder(w).Encode(map[string]any{"todos": []any{}})
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
	}))
	defer srv.Close()
	setCLITestServerEnv(t, srv.URL)

	runTodoTestCommand(t, newTodoListCommand(), "--project", projectPrefix, "--module", moduleTitle)

	values := todoQueryValues(gotQuery)
	if values["project_id"] != todoTestProject || values["module_id"] != todoTestModule {
		t.Fatalf("query = %s, want resolved ids", gotQuery)
	}
}

func TestTodoListTableRendersScopeAndIssueColumns(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"todos": []any{
				map[string]any{
					"id": "aaaaaaaa-1111-4111-8111-111111111111", "status": "open", "priority": "high",
					"due_date": nil, "title": "Ethics review",
					"project_id": todoTestProject, "module_id": todoTestModule, "linked_work_item_id": todoTestWork,
					"linked_cockpit_node_level": 4, "linked_cockpit_node_code": "01.01.01.01",
					"linked_cockpit_node_name":  "Ethics",
					"promoted_issue_identifier": "BIO-9",
				},
				map[string]any{
					"id": "bbbbbbbb-1111-4111-8111-111111111111", "status": "open", "priority": "none",
					"title": "Module task", "module_id": todoTestModule, "module_title": "Phase 1",
					"linked_cockpit_node_level": 2, "linked_cockpit_node_code": "01.02",
					"linked_issue_identifier": "BIO-10",
				},
			},
		})
	}))
	defer srv.Close()
	setCLITestServerEnv(t, srv.URL)

	out, err := captureStdout(t, func() error {
		cmd := newTodoListCommand()
		cmd.SetArgs([]string{"--output", "table"})
		cmd.SetOut(io.Discard)
		cmd.SetErr(io.Discard)
		return cmd.Execute()
	})
	if err != nil {
		t.Fatalf("list table: %v", err)
	}
	for _, want := range []string{"SCOPE", "ISSUE", "aaaaaaaa-1111", "L4 01.01.01.01 Ethics", "->BIO-9", "01.02 Phase 1", "BIO-10"} {
		if !strings.Contains(out, want) {
			t.Fatalf("list table missing %q:\n%s", want, out)
		}
	}
	if strings.Contains(out, "aaaaaaaa-1111-4111") {
		t.Fatalf("list table should truncate ids to 13-char UUIDv7 prefix unless --full-id:\n%s", out)
	}
}

func TestTodoSummaryOutputFormats(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/todos/summary" {
			t.Errorf("path = %q, want /api/todos/summary", r.URL.Path)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"my_open": 3, "my_overdue": 1, "from_agents_open": 2,
			"assigned_by_me_open": 4, "workspace_open": 9,
		})
	}))
	defer srv.Close()
	setCLITestServerEnv(t, srv.URL)

	jsonOut, err := captureStdout(t, func() error {
		return newTodoSummaryCommand().Execute()
	})
	if err != nil {
		t.Fatalf("summary json: %v", err)
	}
	var got map[string]any
	if err := json.Unmarshal([]byte(jsonOut), &got); err != nil {
		t.Fatalf("decode summary json %q: %v", jsonOut, err)
	}
	if got["my_open"] != float64(3) || got["workspace_open"] != float64(9) {
		t.Fatalf("summary json = %#v", got)
	}

	tableOut, err := captureStdout(t, func() error {
		cmd := newTodoSummaryCommand()
		cmd.SetArgs([]string{"--output", "table"})
		return cmd.Execute()
	})
	if err != nil {
		t.Fatalf("summary table: %v", err)
	}
	for _, want := range []string{"METRIC", "my_open", "my_overdue", "from_agents_open", "assigned_by_me_open", "workspace_open"} {
		if !strings.Contains(tableOut, want) {
			t.Fatalf("summary table missing %q:\n%s", want, tableOut)
		}
	}
}

func TestTodoCreateResolvesModuleTitleAndSendsLinks(t *testing.T) {
	var body map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/modules":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"modules": []any{
					map[string]any{"id": todoTestModule, "title": "一期临床方案", "project_id": todoTestProject},
				},
			})
		case "/api/todos":
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]any{"id": todoTestUUID})
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
	}))
	defer srv.Close()
	setCLITestServerEnv(t, srv.URL)

	runTodoTestCommand(t, newTodoCreateCommand(), "--title", "Review protocol work item",
		"--assignee", "u-1", "--module", "一期临床方案",
		"--work-item", "01.02.01", "--cockpit-node", "01.02.01.01")

	if body["module_id"] != todoTestModule {
		t.Fatalf("module_id = %#v, want resolved module", body["module_id"])
	}
	if body["linked_work_item_id"] != "01.02.01" || body["linked_cockpit_node_id"] != "01.02.01.01" {
		t.Fatalf("cockpit refs = %#v", body)
	}
}

func TestTodoCreateSendsBody(t *testing.T) {
	var body map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/todos" {
			t.Errorf("request = %s %s", r.Method, r.URL.Path)
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		_ = json.NewEncoder(w).Encode(map[string]any{"id": todoTestUUID})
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

func TestTodoUpdateSendsClearFlagsAndResolvesShortID(t *testing.T) {
	const fullID = "deadbeef-1111-4111-8111-111111111111"
	var patchPath string
	var patchBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/todos":
			if r.URL.Query().Get("view") != "all" || r.URL.Query().Get("status") != "all" {
				t.Errorf("resolver query = %s", r.URL.RawQuery)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"todos": []any{
					map[string]any{"id": fullID, "title": "target"},
					map[string]any{"id": "cafebabe-1111-4111-8111-111111111111", "title": "other"},
				},
			})
		case r.Method == http.MethodPatch:
			patchPath = r.URL.Path
			_ = json.NewDecoder(r.Body).Decode(&patchBody)
			_ = json.NewEncoder(w).Encode(map[string]any{"id": fullID})
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
	}))
	defer srv.Close()
	setCLITestServerEnv(t, srv.URL)

	runTodoTestCommand(t, newTodoUpdateCommand(), "deadbeef",
		"--clear-project", "--clear-module", "--clear-issue", "--clear-work-item", "--clear-cockpit-node")

	if patchPath != "/api/todos/"+fullID {
		t.Fatalf("patch path = %q, want resolved todo", patchPath)
	}
	for _, key := range []string{
		"clear_project_id", "clear_module_id", "clear_linked_issue_id",
		"clear_linked_work_item_id", "clear_linked_cockpit_node_id",
	} {
		if patchBody[key] != true {
			t.Fatalf("patch body missing %s: %#v", key, patchBody)
		}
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
		case r.Method == http.MethodPost && r.URL.Path == "/api/todos/"+todoTestUUID+"/promote":
			_ = json.NewDecoder(r.Body).Decode(&promoteBody)
		case r.Method == http.MethodDelete:
			w.WriteHeader(http.StatusNoContent)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"id": todoTestUUID})
	}))
	defer srv.Close()
	setCLITestServerEnv(t, srv.URL)

	runTodoTestCommand(t, newTodoUpdateCommand(), todoTestUUID, "--title", "New", "--clear-due", "--expected-revision", "3")
	runTodoTestCommand(t, newTodoCompleteCommand(), todoTestUUID)
	runTodoTestCommand(t, newTodoReopenCommand(), todoTestUUID)
	runTodoTestCommand(t, newTodoPromoteCommand(), todoTestUUID, "--project", todoTestProject, "--mark-done")
	runTodoTestCommand(t, newTodoDeleteCommand(), todoTestUUID)

	want := []string{
		"PATCH /api/todos/" + todoTestUUID,
		"POST /api/todos/" + todoTestUUID + "/complete",
		"POST /api/todos/" + todoTestUUID + "/reopen",
		"POST /api/todos/" + todoTestUUID + "/promote",
		"DELETE /api/todos/" + todoTestUUID,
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
	if promoteBody["project_id"] != todoTestProject || promoteBody["mark_done"] != true {
		t.Fatalf("promote body = %#v", promoteBody)
	}
}

func TestTodoPromoteCockpitCodeTableOutput(t *testing.T) {
	var promoteBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/todos/"+todoTestUUID+"/promote" {
			t.Errorf("request = %s %s", r.Method, r.URL.Path)
			return
		}
		_ = json.NewDecoder(r.Body).Decode(&promoteBody)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"todo": map[string]any{
				"id": todoTestUUID, "status": "open", "priority": "high",
				"title":                     "Review protocol work item",
				"linked_cockpit_node_level": 3, "linked_cockpit_node_code": "01.02.01",
				"linked_cockpit_node_name": "Protocol", "project_id": todoTestProject,
				"module_id": todoTestModule, "linked_work_item_id": todoTestWork,
				"promoted_issue_identifier": "BIO-42",
			},
			"issue": map[string]any{"id": "issue-1", "identifier": "BIO-42", "title": "Review protocol work item"},
		})
	}))
	defer srv.Close()
	setCLITestServerEnv(t, srv.URL)

	out, err := captureStdout(t, func() error {
		cmd := newTodoPromoteCommand()
		cmd.SetArgs([]string{todoTestUUID, "--work-item", "01.02.01", "--output", "table"})
		cmd.SetOut(io.Discard)
		cmd.SetErr(io.Discard)
		return cmd.Execute()
	})
	if err != nil {
		t.Fatalf("promote: %v", err)
	}
	if promoteBody["work_item_id"] != "01.02.01" {
		t.Fatalf("work_item_id = %#v, want the cockpit code passed through", promoteBody["work_item_id"])
	}
	if !strings.Contains(out, "Promoted to BIO-42: Review protocol work item") {
		t.Fatalf("promote table missing issue line:\n%s", out)
	}
	if strings.Contains(out, "No todos.") {
		t.Fatalf("promote table wrongly printed the empty-list message:\n%s", out)
	}
	if !strings.Contains(out, "Review protocol work item") || !strings.Contains(out, "->BIO-42") {
		t.Fatalf("promote table missing the todo row:\n%s", out)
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
	_ = cmd.Flags().Set("create-todo-member", "u-9")
	_ = cmd.Flags().Set("suppress-todo-member", "u-2")
	if err := runIssueCommentAdd(cmd, []string{issueID}); err != nil {
		t.Fatal(err)
	}
	if body["create_todos"] != true {
		t.Fatalf("create_todos = %#v", body["create_todos"])
	}
	created, _ := body["create_todo_member_ids"].([]any)
	if len(created) != 1 || created[0] != "u-9" {
		t.Fatalf("create_todo_member_ids = %#v", body["create_todo_member_ids"])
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

func TestIssueCommentUpdateSendsTodoFlags(t *testing.T) {
	chdirWithDaemonTaskMarker(t)
	const commentID = "11111111-1111-4111-8111-111111111111"
	var body map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPut || r.URL.Path != "/api/comments/"+commentID {
			t.Errorf("request = %s %s", r.Method, r.URL.Path)
			return
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		_ = json.NewEncoder(w).Encode(map[string]any{"id": commentID, "content": "hi"})
	}))
	defer srv.Close()
	setCLITestServerEnv(t, srv.URL)
	t.Setenv("MULTICA_TOKEN", "mat_test-token")

	cmd := newIssueCommentUpdateTestCmd()
	_ = cmd.Flags().Set("content", "hi [@Bob](mention://member/u-9)")
	_ = cmd.Flags().Set("expected-revision", "2")
	_ = cmd.Flags().Set("create-todo", "true")
	_ = cmd.Flags().Set("create-todo-member", "u-9")
	_ = cmd.Flags().Set("no-todo", "true")
	_ = cmd.Flags().Set("suppress-todo-member", "u-2")
	_ = cmd.Flags().Set("output", "table")

	stderr := captureStderr(t)
	defer stderr.restore()
	if err := runIssueCommentUpdate(cmd, []string{commentID}); err != nil {
		t.Fatalf("runIssueCommentUpdate: %v", err)
	}

	if body["create_todos"] != true || body["no_todo"] != true {
		t.Fatalf("body = %#v", body)
	}
	created, _ := body["create_todo_member_ids"].([]any)
	if len(created) != 1 || created[0] != "u-9" {
		t.Fatalf("create_todo_member_ids = %#v", body["create_todo_member_ids"])
	}
	suppressed, _ := body["suppress_todo_member_ids"].([]any)
	if len(suppressed) != 1 || suppressed[0] != "u-2" {
		t.Fatalf("suppress_todo_member_ids = %#v", body["suppress_todo_member_ids"])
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
