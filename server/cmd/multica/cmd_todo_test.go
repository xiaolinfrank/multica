package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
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
		"--module", todoTestModule, "--q", "quote", "--tag", "budget review", "--limit", "10")

	if gotPath != "/api/todos" {
		t.Fatalf("path = %q", gotPath)
	}
	values := todoQueryValues(gotQuery)
	if values["view"] != "from_agents" || values["assignee_user_id"] != "me" || values["status"] != "open" ||
		values["source_type"] != "agent_cli" || values["linked_issue_id"] != "BIO-7" ||
		values["project_id"] != todoTestProject || values["module_id"] != todoTestModule ||
		values["q"] != "quote" || values["tag"] != "budget review" || values["limit"] != "10" {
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
					"id": "aaaaaaaa-1111-4111-8111-111111111111", "code": "TD-12", "status": "open", "priority": "high",
					"due_date": "2026-12-01", "due_time": "09:30", "title": "Ethics review",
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
	for _, want := range []string{"CODE", "DUE", "SCOPE", "ISSUE", "TD-12", "2026-12-01 09:30", "bbbbbbbb-1111", "L4 01.01.01.01 Ethics", "->BIO-9", "01.02 Phase 1", "BIO-10"} {
		if !strings.Contains(out, want) {
			t.Fatalf("list table missing %q:\n%s", want, out)
		}
	}
	if strings.Contains(out, "aaaaaaaa-1111") || strings.Contains(out, "bbbbbbbb-1111-4111") {
		t.Fatalf("list table should show the code or a short UUID fallback:\n%s", out)
	}
	full, err := captureStdout(t, func() error {
		cmd := newTodoListCommand()
		cmd.SetArgs([]string{"--output", "table", "--full-id"})
		return cmd.Execute()
	})
	if err != nil {
		t.Fatalf("list table with full IDs: %v", err)
	}
	if !strings.Contains(full, "TD-12") || !strings.Contains(full, "aaaaaaaa-1111-4111-8111-111111111111") {
		t.Fatalf("list table with --full-id should include both the code and UUID:\n%s", full)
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
	ids, _ := body["assignee_user_ids"].([]any)
	if len(ids) != 1 || ids[0] != "u-1" {
		t.Fatalf("assignee_user_ids = %#v, want [u-1]", body["assignee_user_ids"])
	}
}

func TestTodoCreateAndUpdateSendDetails(t *testing.T) {
	const timestamp = "2026-12-01T09:00:00+08:00"
	var bodies []map[string]any
	var calls []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls = append(calls, r.Method+" "+r.URL.Path)
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode request: %v", err)
		}
		bodies = append(bodies, body)
		_ = json.NewEncoder(w).Encode(map[string]any{"id": todoTestUUID})
	}))
	defer srv.Close()
	setCLITestServerEnv(t, srv.URL)

	details := []string{"--due-time", "09:30", "--remind-at", timestamp, "--recurrence", "monthly",
		"--tag", "finance,planning", "--tag", "internal", "--subtask", "Check receipts,Review totals", "--subtask", "Send summary"}
	runTodoTestCommand(t, newTodoCreateCommand(), append([]string{"--title", "Review expenses", "--private",
		"--assignee", "me", "--done", "--completed-at", timestamp, "--silent"}, details...)...)
	runTodoTestCommand(t, newTodoUpdateCommand(), append([]string{"#td-12"}, details...)...)
	runTodoTestCommand(t, newTodoUpdateCommand(), "TD-12", "--clear-due-time", "--clear-remind-at", "--clear-tags", "--clear-subtasks")

	wantCalls := []string{"POST /api/todos", "PATCH /api/todos/TD-12", "PATCH /api/todos/TD-12"}
	if !reflect.DeepEqual(calls, wantCalls) {
		t.Fatalf("calls = %v, want %v", calls, wantCalls)
	}
	wantDetails := map[string]any{
		"due_time": "09:30", "remind_at": timestamp, "recurrence": "monthly",
		"tags": []any{"finance", "planning", "internal"},
		"subtasks": []any{map[string]any{"title": "Check receipts"}, map[string]any{"title": "Review totals"},
			map[string]any{"title": "Send summary"}},
	}
	for i, body := range bodies[:2] {
		for key, want := range wantDetails {
			if !reflect.DeepEqual(body[key], want) {
				t.Errorf("body %d field %s = %#v, want %#v", i, key, body[key], want)
			}
		}
	}
	if create := bodies[0]; create["visibility"] != "private" || create["status"] != "done" ||
		create["completed_at"] != timestamp || create["silent"] != true {
		t.Errorf("completed private create body = %#v", create)
	}
	wantClear := map[string]any{"clear_due_time": true, "clear_remind_at": true, "tags": []any{}, "subtasks": []any{}}
	if !reflect.DeepEqual(bodies[2], wantClear) {
		t.Errorf("clear body = %#v, want %#v", bodies[2], wantClear)
	}
}

func TestTodoMultiAssigneeCreateUpdateCompleteReopenAndTable(t *testing.T) {
	var createBodies []map[string]any
	var updateBody map[string]any
	var actionBodies []map[string]any
	var actionPaths []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/todos":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			createBodies = append(createBodies, body)
			_ = json.NewEncoder(w).Encode(map[string]any{"id": todoTestUUID})
		case r.Method == http.MethodPatch && r.URL.Path == "/api/todos/"+todoTestUUID:
			_ = json.NewDecoder(r.Body).Decode(&updateBody)
			_ = json.NewEncoder(w).Encode(map[string]any{"id": todoTestUUID})
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/api/todos/"+todoTestUUID+"/"):
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			actionPaths = append(actionPaths, r.URL.Path)
			actionBodies = append(actionBodies, body)
			_ = json.NewEncoder(w).Encode(map[string]any{"id": todoTestUUID})
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
	}))
	defer srv.Close()
	setCLITestServerEnv(t, srv.URL)

	// Repeated --assignee flags send assignee_user_ids only (no singular assignee_user_id).
	runTodoTestCommand(t, newTodoCreateCommand(), "--title", "Sign off proposal", "--assignee", "u-1", "--assignee", "u-2")
	// Comma-separated --assignee flags also work.
	runTodoTestCommand(t, newTodoCreateCommand(), "--title", "Sign off budget", "--assignee", "u-1, u-2")

	if len(createBodies) != 2 {
		t.Fatalf("create count = %d, want 2", len(createBodies))
	}
	for i, b := range createBodies {
		if _, hasSingle := b["assignee_user_id"]; hasSingle {
			t.Fatalf("create[%d] should not set singular assignee_user_id for multiple assignees: %#v", i, b)
		}
		ids, _ := b["assignee_user_ids"].([]any)
		if len(ids) != 2 || ids[0] != "u-1" || ids[1] != "u-2" {
			t.Fatalf("create[%d] assignee_user_ids = %#v, want [u-1 u-2]", i, b["assignee_user_ids"])
		}
	}

	// Update with multiple assignees.
	runTodoTestCommand(t, newTodoUpdateCommand(), todoTestUUID, "--assignee", "u-2,u-3")
	if _, hasSingle := updateBody["assignee_user_id"]; hasSingle {
		t.Fatalf("update should not set singular assignee_user_id for multiple assignees: %#v", updateBody)
	}
	uIDs, _ := updateBody["assignee_user_ids"].([]any)
	if len(uIDs) != 2 || uIDs[0] != "u-2" || uIDs[1] != "u-3" {
		t.Fatalf("update assignee_user_ids = %#v, want [u-2 u-3]", updateBody["assignee_user_ids"])
	}

	// Update with empty --assignee fails validation before hitting server.
	emptyUpdate := newTodoUpdateCommand()
	emptyUpdate.SetArgs([]string{todoTestUUID, "--assignee", " "})
	emptyUpdate.SetOut(io.Discard)
	emptyUpdate.SetErr(io.Discard)
	emptyUpdate.SilenceUsage = true
	emptyUpdate.SilenceErrors = true
	if err := emptyUpdate.Execute(); err == nil || !strings.Contains(err.Error(), "at least one member id") {
		t.Fatalf("empty update --assignee err = %v, want validation error", err)
	}

	// Complete & reopen with --assignee and --all.
	runTodoTestCommand(t, newTodoCompleteCommand(), todoTestUUID, "--assignee", "me")
	runTodoTestCommand(t, newTodoCompleteCommand(), todoTestUUID, "--all")
	runTodoTestCommand(t, newTodoReopenCommand(), todoTestUUID, "--assignee", "u-2")
	runTodoTestCommand(t, newTodoReopenCommand(), todoTestUUID, "--all")

	if len(actionPaths) != 4 {
		t.Fatalf("action count = %d, want 4", len(actionPaths))
	}
	if actionPaths[0] != "/api/todos/"+todoTestUUID+"/complete" || actionBodies[0]["assignee_user_id"] != "me" {
		t.Fatalf("action[0] = %s %#v", actionPaths[0], actionBodies[0])
	}
	if actionPaths[1] != "/api/todos/"+todoTestUUID+"/complete" || actionBodies[1]["all"] != true {
		t.Fatalf("action[1] = %s %#v", actionPaths[1], actionBodies[1])
	}
	if actionPaths[2] != "/api/todos/"+todoTestUUID+"/reopen" || actionBodies[2]["assignee_user_id"] != "u-2" {
		t.Fatalf("action[2] = %s %#v", actionPaths[2], actionBodies[2])
	}
	if actionPaths[3] != "/api/todos/"+todoTestUUID+"/reopen" || actionBodies[3]["all"] != true {
		t.Fatalf("action[3] = %s %#v", actionPaths[3], actionBodies[3])
	}

	// Passing --assignee and --all together is rejected.
	bothCmd := newTodoCompleteCommand()
	bothCmd.SetArgs([]string{todoTestUUID, "--assignee", "me", "--all"})
	bothCmd.SetOut(io.Discard)
	bothCmd.SetErr(io.Discard)
	bothCmd.SilenceUsage = true
	bothCmd.SilenceErrors = true
	if err := bothCmd.Execute(); err == nil || !strings.Contains(err.Error(), "cannot use --assignee and --all together") {
		t.Fatalf("--assignee + --all err = %v, want error", err)
	}

	// Table formatting displays open (done/total) for multi-assignee open todos,
	// while keeping single-assignee and done rows plain.
	table := formatTodoTableWithFullID(map[string]any{
		"todos": []any{
			map[string]any{
				"id": "aaaaaaaa-1111-4111-8111-111111111111", "status": "open", "priority": "high",
				"title": "Joint approval",
				"assignees": []any{
					map[string]any{"user_id": "u-1", "completed_at": "2026-12-08T01:00:00Z"},
					map[string]any{"user_id": "u-2", "completed_at": nil},
				},
			},
			map[string]any{
				"id": "bbbbbbbb-1111-4111-8111-111111111111", "status": "open", "priority": "none",
				"title": "Solo task",
				"assignees": []any{
					map[string]any{"user_id": "u-1", "completed_at": nil},
				},
			},
			map[string]any{
				"id": "cccccccc-1111-4111-8111-111111111111", "status": "done", "priority": "none",
				"title": "Finished joint",
				"assignees": []any{
					map[string]any{"user_id": "u-1", "completed_at": "2026-12-08T01:00:00Z"},
					map[string]any{"user_id": "u-2", "completed_at": "2026-12-08T02:00:00Z"},
				},
			},
		},
	}, false)
	if !strings.Contains(table, "open (1/2)") {
		t.Fatalf("table missing multi-assignee progress:\n%s", table)
	}
	if strings.Contains(table, "open (0/1)") || strings.Contains(table, "done (2/2)") {
		t.Fatalf("table should not add progress to single-assignee or done rows:\n%s", table)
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

func TestTodoReorderSendsPositions(t *testing.T) {
	var bodies []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/todos/reorder" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode reorder request: %v", err)
		}
		bodies = append(bodies, body)
		_ = json.NewEncoder(w).Encode(map[string]any{"updated": 2})
	}))
	defer srv.Close()
	setCLITestServerEnv(t, srv.URL)

	runTodoTestCommand(t, newTodoReorderCommand(), "--item", "#td-12:0", "--item", todoTestUUID+":2.5")
	table, err := captureStdout(t, func() error {
		cmd := newTodoReorderCommand()
		cmd.SetArgs([]string{"--output", "table", "--items-json",
			`[{"id":"TD-12","position":0},{"id":"` + todoTestUUID + `","position":2.5}]`})
		return cmd.Execute()
	})
	if err != nil {
		t.Fatalf("reorder table: %v", err)
	}
	if table != "UPDATED\n2\n" {
		t.Fatalf("reorder table = %q, want an UPDATED column with a count of 2", table)
	}

	want := map[string]any{"items": []any{
		map[string]any{"id": "TD-12", "position": float64(0)},
		map[string]any{"id": todoTestUUID, "position": 2.5},
	}}
	if !reflect.DeepEqual(bodies, []map[string]any{want, want}) {
		t.Fatalf("reorder bodies = %#v, want two requests with %#v", bodies, want)
	}
}

func TestTodoReorderRejectsInvalidItems(t *testing.T) {
	for _, tt := range []struct {
		name string
		args []string
		want string
	}{
		{"no flags", []string{}, "at least one"},
		{"both formats", []string{"--item", "TD-12:0", "--items-json", "[]"}, "none of the others can be"},
		{"missing separator", []string{"--item", "TD-12"}, "expected <id>:<position>"},
		{"invalid position", []string{"--item", "TD-12:NaN"}, "expected a finite number"},
		{"invalid JSON", []string{"--items-json", "{"}, "invalid --items-json"},
		{"empty JSON array", []string{"--items-json", "[]"}, "at least one"},
		{"missing position", []string{"--items-json", `[{"id":"TD-12"}]`}, "requires an id and a position"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			cmd := newTodoReorderCommand()
			cmd.SetArgs(tt.args)
			cmd.SetOut(io.Discard)
			cmd.SetErr(io.Discard)
			if err := cmd.Execute(); err == nil || !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("reorder %v = %v, want %q", tt.args, err, tt.want)
			}
		})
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
