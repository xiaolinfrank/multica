package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/spf13/cobra"
)

func newIssueBatchUpdateTestCmd() *cobra.Command {
	cmd := &cobra.Command{Use: "update"}
	addIssueBatchUpdateFlags(cmd)
	return cmd
}

type issueBatchTestServer struct {
	supported         bool
	blockersSupported bool
	posts             []map[string]any
	response          map[string]any
	modules           []map[string]any
	moduleQueries     []string
	board             map[string]any
	failureStatus     int
	failureBody       map[string]any
}

func (s *issueBatchTestServer) start(t *testing.T, labels, properties []map[string]any) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/config":
			cfg := map[string]any{}
			if s.supported {
				cfg["issue_batch_ops_supported"] = true
			}
			if s.blockersSupported {
				cfg["issue_blockers_supported"] = true
			}
			json.NewEncoder(w).Encode(cfg)
		case "/api/labels":
			json.NewEncoder(w).Encode(map[string]any{"labels": labels})
		case "/api/properties":
			json.NewEncoder(w).Encode(map[string]any{"properties": properties})
		case "/api/modules":
			s.moduleQueries = append(s.moduleQueries, r.URL.Query().Get("project_id"))
			json.NewEncoder(w).Encode(map[string]any{"modules": s.modules})
		case "/api/cockpit":
			board := s.board
			if board == nil {
				board = map[string]any{}
			}
			json.NewEncoder(w).Encode(board)
		case "/api/issues/batch-update", "/api/issues/batch-delete":
			var body map[string]any
			json.NewDecoder(r.Body).Decode(&body)
			s.posts = append(s.posts, body)
			if s.failureStatus != 0 {
				w.WriteHeader(s.failureStatus)
				json.NewEncoder(w).Encode(s.failureBody)
				return
			}
			json.NewEncoder(w).Encode(s.response)
		default:
			if id, ok := strings.CutPrefix(r.URL.Path, "/api/issues/"); ok && r.Method == http.MethodGet {
				json.NewEncoder(w).Encode(map[string]any{"id": id, "identifier": "MUL-9"})
				return
			}
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	t.Setenv("MULTICA_SERVER_URL", srv.URL)
	t.Setenv("MULTICA_WORKSPACE_ID", "ws-1")
	t.Setenv("MULTICA_TOKEN", "mat_test-token")
}

func TestIssueBatchUpdateFailsClosedOnOldServer(t *testing.T) {
	s := &issueBatchTestServer{}
	s.start(t, nil, nil)
	cmd := newIssueBatchUpdateTestCmd()
	_ = cmd.Flags().Set("status", "done")
	_ = cmd.Flags().Set("dry-run", "true")
	err := runIssueBatchUpdate(cmd, []string{uuid.NewString()})
	if err == nil || !strings.Contains(err.Error(), "does not support batch results") {
		t.Fatalf("error = %v, want capability failure", err)
	}
	if len(s.posts) != 0 {
		t.Fatalf("old server received %d batch POST(s); a dry run there would write", len(s.posts))
	}
}

func TestIssueBatchUpdateSendsLabelAndPropertyOpsAndFailsOnSkips(t *testing.T) {
	bugID, frontendID, staleID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	propertyID := uuid.NewString()
	a, b := uuid.NewString(), uuid.NewString()
	s := &issueBatchTestServer{supported: true, response: map[string]any{
		"updated": 1,
		"results": []map[string]any{
			{"issue_id": a, "identifier": "MUL-1", "outcome": "updated"},
			{"issue_id": b, "identifier": "MUL-2", "outcome": "skipped", "code": "parent_cycle", "message": "MUL-2 is an ancestor"},
		},
	}}
	s.start(t,
		[]map[string]any{{"id": bugID, "name": "Bug"}, {"id": frontendID, "name": "Frontend"}, {"id": staleID, "name": "Stale"}},
		[]map[string]any{{"id": propertyID, "name": "Notes", "type": "text", "config": map[string]any{}, "archived": false}},
	)

	cmd := newIssueBatchUpdateTestCmd()
	_ = cmd.Flags().Set("priority", "high")
	_ = cmd.Flags().Set("add-label", "bug")
	_ = cmd.Flags().Set("add-label", frontendID)
	_ = cmd.Flags().Set("remove-label", "Stale")
	_ = cmd.Flags().Set("property", "Notes=needs repro")
	_ = cmd.Flags().Set("output", "json")
	err := runIssueBatchUpdate(cmd, []string{a, b, a})
	if err == nil || !strings.Contains(err.Error(), "1 of 2 issues were skipped") {
		t.Fatalf("error = %v, want a skipped-issues failure", err)
	}
	if len(s.posts) != 1 {
		t.Fatalf("batch POST count = %d, want 1", len(s.posts))
	}
	body := s.posts[0]
	if got := body["issue_ids"]; !reflect.DeepEqual(got, []any{a, b}) {
		t.Errorf("issue_ids = %#v, want de-duplicated in order", got)
	}
	if got := body["updates"]; !reflect.DeepEqual(got, map[string]any{"priority": "high"}) {
		t.Errorf("updates = %#v", got)
	}
	wantLabels := map[string]any{"add": []any{bugID, frontendID}, "remove": []any{staleID}, "clear": false}
	if got := body["labels"]; !reflect.DeepEqual(got, wantLabels) {
		t.Errorf("labels = %#v, want %#v", got, wantLabels)
	}
	wantProps := map[string]any{"set": map[string]any{propertyID: "needs repro"}}
	if got := body["properties"]; !reflect.DeepEqual(got, wantProps) {
		t.Errorf("properties = %#v, want %#v", got, wantProps)
	}
	if _, ok := body["dry_run"]; ok {
		t.Errorf("dry_run sent without --dry-run")
	}
}

func TestIssueBatchUpdateRejectsMissingResults(t *testing.T) {
	s := &issueBatchTestServer{supported: true, response: map[string]any{"updated": 1}}
	s.start(t, nil, nil)
	cmd := newIssueBatchUpdateTestCmd()
	_ = cmd.Flags().Set("status", "done")
	err := runIssueBatchUpdate(cmd, []string{uuid.NewString()})
	if err == nil || !strings.Contains(err.Error(), "did not return per-issue results") {
		t.Fatalf("error = %v", err)
	}
}

func TestIssueBatchUpdateRequiresAChange(t *testing.T) {
	s := &issueBatchTestServer{supported: true}
	s.start(t, nil, nil)
	cmd := newIssueBatchUpdateTestCmd()
	err := runIssueBatchUpdate(cmd, []string{uuid.NewString()})
	if err == nil || !strings.Contains(err.Error(), "nothing to change") {
		t.Fatalf("error = %v", err)
	}
	if len(s.posts) != 0 {
		t.Fatalf("sent %d POST(s) for an empty change", len(s.posts))
	}
}

func TestIssueBatchUpdateClearAndReplaceLabels(t *testing.T) {
	bugID := uuid.NewString()
	id := uuid.NewString()
	s := &issueBatchTestServer{supported: true, response: map[string]any{
		"updated": 0, "dry_run": true,
		"results": []map[string]any{{"issue_id": id, "outcome": "would_update"}},
	}}
	s.start(t, []map[string]any{{"id": bugID, "name": "Bug"}}, nil)
	cmd := newIssueBatchUpdateTestCmd()
	_ = cmd.Flags().Set("clear-labels", "true")
	_ = cmd.Flags().Set("add-label", "Bug")
	_ = cmd.Flags().Set("dry-run", "true")
	if err := runIssueBatchUpdate(cmd, []string{id}); err != nil {
		t.Fatalf("runIssueBatchUpdate: %v", err)
	}
	body := s.posts[0]
	if body["dry_run"] != true {
		t.Errorf("dry_run = %#v", body["dry_run"])
	}
	if got := body["labels"]; !reflect.DeepEqual(got, map[string]any{"add": []any{bugID}, "remove": []any{}, "clear": true}) {
		t.Errorf("labels = %#v", got)
	}
}

func TestIssueDeleteDryRunSendsDryRunWithoutPrompt(t *testing.T) {
	id := uuid.NewString()
	s := &issueBatchTestServer{supported: true, response: map[string]any{
		"deleted": 0, "dry_run": true,
		"results": []map[string]any{{"issue_id": id, "identifier": "MUL-9", "outcome": "would_delete"}},
	}}
	s.start(t, nil, nil)
	if err := issueDeleteCmd.Flags().Set("dry-run", "true"); err != nil {
		t.Fatalf("set --dry-run: %v", err)
	}
	t.Cleanup(func() { _ = issueDeleteCmd.Flags().Set("dry-run", "false") })

	if err := runIssueDelete(issueDeleteCmd, []string{id}); err != nil {
		t.Fatalf("runIssueDelete: %v", err)
	}
	if len(s.posts) != 1 || s.posts[0]["dry_run"] != true {
		t.Fatalf("posts = %#v, want one batch-delete with dry_run", s.posts)
	}
}

func TestIssueBatchUpdateFilesModuleAndWorkItem(t *testing.T) {
	projectID, moduleID, workItemID, issueID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	s := &issueBatchTestServer{
		supported: true,
		response: map[string]any{
			"updated": 1,
			"results": []map[string]any{{"issue_id": issueID, "outcome": "updated"}},
		},
		// The module is named by title, so the CLI resolves it within
		// --project's scope; the work item is named by its third-level code.
		modules: []map[string]any{
			{"id": moduleID, "title": "Data workstream", "project_id": projectID},
			{"id": uuid.NewString(), "title": "Other workstream", "project_id": uuid.NewString()},
		},
		board: map[string]any{"nodes": []map[string]any{
			{"id": "11111111-1111-1111-1111-111111111111", "code": "01"},
			{"id": "22222222-2222-2222-2222-222222222222", "code": "01.01", "parent_id": "11111111-1111-1111-1111-111111111111"},
			{"id": workItemID, "code": "01.01.03", "parent_id": "22222222-2222-2222-2222-222222222222"},
		}},
	}
	s.start(t, nil, nil)

	cmd := newIssueBatchUpdateTestCmd()
	for flag, value := range map[string]string{
		"project":   projectID,
		"module":    "Data workstream",
		"work-item": "01.01.03",
		"output":    "json",
	} {
		if err := cmd.Flags().Set(flag, value); err != nil {
			t.Fatalf("set --%s: %v", flag, err)
		}
	}
	if err := runIssueBatchUpdate(cmd, []string{issueID}); err != nil {
		t.Fatalf("runIssueBatchUpdate: %v", err)
	}
	if len(s.moduleQueries) != 1 || s.moduleQueries[0] != projectID {
		t.Fatalf("module lookups = %v, want one scoped to %s", s.moduleQueries, projectID)
	}
	want := map[string]any{"project_id": projectID, "module_id": moduleID, "work_item_id": workItemID}
	if got := s.posts[0]["updates"]; !reflect.DeepEqual(got, want) {
		t.Fatalf("updates = %#v, want %#v", got, want)
	}
}

func TestIssueBatchUpdateClearsModuleAndWorkItem(t *testing.T) {
	issueID := uuid.NewString()
	s := &issueBatchTestServer{
		supported: true,
		response: map[string]any{
			"updated": 1,
			"results": []map[string]any{{"issue_id": issueID, "outcome": "updated"}},
		},
	}
	s.start(t, nil, nil)

	cmd := newIssueBatchUpdateTestCmd()
	for _, flag := range []string{"module", "work-item"} {
		if err := cmd.Flags().Set(flag, ""); err != nil {
			t.Fatalf("set --%s: %v", flag, err)
		}
	}
	if err := runIssueBatchUpdate(cmd, []string{issueID}); err != nil {
		t.Fatalf("runIssueBatchUpdate: %v", err)
	}
	want := map[string]any{"module_id": nil, "work_item_id": nil}
	if got := s.posts[0]["updates"]; !reflect.DeepEqual(got, want) {
		t.Fatalf("updates = %#v, want explicit nulls %#v", got, want)
	}
}

func TestIssueBatchUpdateResolvesBlockers(t *testing.T) {
	issueID, blockerID, otherID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	s := &issueBatchTestServer{
		supported:         true,
		blockersSupported: true,
		response: map[string]any{
			"updated": 1,
			"results": []map[string]any{{"issue_id": issueID, "outcome": "updated"}},
		},
	}
	s.start(t, nil, nil)

	cmd := newIssueBatchUpdateTestCmd()
	if err := cmd.Flags().Set("blocked-by", blockerID); err != nil {
		t.Fatalf("set --blocked-by: %v", err)
	}
	if err := cmd.Flags().Set("remove-blocked-by", otherID); err != nil {
		t.Fatalf("set --remove-blocked-by: %v", err)
	}
	if err := runIssueBatchUpdate(cmd, []string{issueID}); err != nil {
		t.Fatalf("runIssueBatchUpdate: %v", err)
	}
	want := map[string]any{
		"blocked_by":        []any{blockerID},
		"remove_blocked_by": []any{otherID},
	}
	if got := s.posts[0]["updates"]; !reflect.DeepEqual(got, want) {
		t.Fatalf("updates = %#v, want %#v", got, want)
	}
}

func TestIssueBatchUpdateFailsClosedWithoutBlockerSupport(t *testing.T) {
	s := &issueBatchTestServer{supported: true}
	s.start(t, nil, nil)

	cmd := newIssueBatchUpdateTestCmd()
	if err := cmd.Flags().Set("blocked-by", uuid.NewString()); err != nil {
		t.Fatalf("set --blocked-by: %v", err)
	}
	err := runIssueBatchUpdate(cmd, []string{uuid.NewString()})
	if err == nil || !strings.Contains(err.Error(), "does not support issue blockers") {
		t.Fatalf("error = %v, want a blocker capability failure", err)
	}
	if len(s.posts) != 0 {
		t.Fatalf("sent %d batch POST(s) without blocker support", len(s.posts))
	}
}

func TestIssueBatchUpdateReportsParentChildConflicts(t *testing.T) {
	issueID, parentID := uuid.NewString(), uuid.NewString()
	s := &issueBatchTestServer{
		supported:     true,
		failureStatus: http.StatusBadRequest,
		failureBody: map[string]any{
			"error": "a sub-issue must stay in its parent's module",
			"code":  "child_module_mismatch",
			"conflicts": []map[string]any{{
				"issue_id": issueID, "parent_issue_id": parentID, "code": "child_module_mismatch",
			}},
		},
	}
	s.start(t, nil, nil)

	cmd := newIssueBatchUpdateTestCmd()
	if err := cmd.Flags().Set("module", uuid.NewString()); err != nil {
		t.Fatalf("set --module: %v", err)
	}
	err := runIssueBatchUpdate(cmd, []string{issueID})
	if err == nil {
		t.Fatal("runIssueBatchUpdate succeeded; the server aborted the chunk")
	}
	for _, want := range []string{
		"a sub-issue must stay in its parent's module",
		"nothing was written",
		issueID,
		parentID,
		"child_module_mismatch",
	} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q does not mention %q", err.Error(), want)
		}
	}
}

func TestIssueBatchUpdateAcceptsWorkItemUUID(t *testing.T) {
	issueID, workItemID := uuid.NewString(), uuid.NewString()
	s := &issueBatchTestServer{
		supported: true,
		response: map[string]any{
			"updated": 1,
			"results": []map[string]any{{"issue_id": issueID, "outcome": "updated"}},
		},
	}
	s.start(t, nil, nil)

	cmd := newIssueBatchUpdateTestCmd()
	if err := cmd.Flags().Set("work-item", workItemID); err != nil {
		t.Fatalf("set --work-item: %v", err)
	}
	if err := runIssueBatchUpdate(cmd, []string{issueID}); err != nil {
		t.Fatalf("runIssueBatchUpdate: %v", err)
	}
	want := map[string]any{"work_item_id": workItemID}
	if got := s.posts[0]["updates"]; !reflect.DeepEqual(got, want) {
		t.Fatalf("updates = %#v, want %#v", got, want)
	}
}
