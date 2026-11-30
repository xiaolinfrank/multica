package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/spf13/cobra"
)

func newIssueDirectoryTestCmd() *cobra.Command {
	cmd := &cobra.Command{Use: "directory"}
	cmd.Flags().Bool("ensure", false, "")
	cmd.Flags().String("output", "json", "")
	cmd.RunE = runIssueDirectory
	return cmd
}

type issueDirectoryTestServer struct {
	method   string
	path     string
	body     map[string]any
	response map[string]map[string]any
}

func (s *issueDirectoryTestServer) start(t *testing.T) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.method = r.Method
		s.path = r.URL.Path
		if r.Body != nil {
			_ = json.NewDecoder(r.Body).Decode(&s.body)
		}
		payload, ok := s.response[r.Method]
		if !ok {
			http.NotFound(w, r)
			return
		}
		json.NewEncoder(w).Encode(payload)
	}))
	t.Cleanup(srv.Close)
	t.Setenv("MULTICA_SERVER_URL", srv.URL)
	t.Setenv("MULTICA_WORKSPACE_ID", "ws-1")
	t.Setenv("MULTICA_TOKEN", "mat_test-token")
}

// captureStdout lives in cmd_skill_test.go; reuse it here so stdout capture
// behaves the same across command tests.

func TestIssueDirectoryShowsFilingFolder(t *testing.T) {
	issueID, projectID := uuid.NewString(), uuid.NewString()
	s := &issueDirectoryTestServer{response: map[string]map[string]any{
		http.MethodGet: {
			"issue_id":               issueID,
			"project_id":             projectID,
			"project_collab_path":    "/nas/collab",
			"full_path":              "/nas/collab/01-module/01.01-work-item",
			"source":                 "filing",
			"meeting_id":             nil,
			"status":                 "ok",
			"shared_collab_projects": []any{},
		},
	}}
	s.start(t)

	cmd := newIssueDirectoryTestCmd()
	out, err := captureStdout(t, func() error { return runIssueDirectory(cmd, []string{issueID}) })
	if err != nil {
		t.Fatalf("runIssueDirectory: %v", err)
	}
	if s.method != http.MethodGet || s.path != "/api/issues/"+issueID+"/directory" {
		t.Fatalf("request = %s %s, want GET /api/issues/%s/directory", s.method, s.path, issueID)
	}

	var payload map[string]any
	if err := json.Unmarshal([]byte(out), &payload); err != nil {
		t.Fatalf("decode JSON output: %v\n%s", err, out)
	}
	if payload["issue_id"] != issueID || payload["source"] != "filing" || payload["status"] != "ok" {
		t.Fatalf("payload = %#v", payload)
	}
	if payload["full_path"] != "/nas/collab/01-module/01.01-work-item" {
		t.Fatalf("full_path = %#v", payload["full_path"])
	}
	if _, ok := payload["shared_collab_projects"]; !ok {
		t.Fatalf("payload dropped shared_collab_projects: %#v", payload)
	}
}

func TestIssueDirectoryTableOutput(t *testing.T) {
	issueID, meetingID := uuid.NewString(), uuid.NewString()
	s := &issueDirectoryTestServer{response: map[string]map[string]any{
		http.MethodGet: {
			"issue_id":   issueID,
			"full_path":  "/nas/meetings/weekly-42",
			"source":     "meeting",
			"meeting_id": meetingID,
			"status":     "missing",
			"error":      "the folder is not there yet",
		},
	}}
	s.start(t)

	cmd := newIssueDirectoryTestCmd()
	if err := cmd.Flags().Set("output", "table"); err != nil {
		t.Fatalf("set --output: %v", err)
	}
	out, err := captureStdout(t, func() error { return runIssueDirectory(cmd, []string{issueID}) })
	if err != nil {
		t.Fatalf("runIssueDirectory: %v", err)
	}
	for _, want := range []string{"FIELD", "SOURCE", "meeting", "STATUS", "missing", "FULL PATH", "/nas/meetings/weekly-42", "MEETING ID", meetingID, "ERROR", "the folder is not there yet"} {
		if !strings.Contains(out, want) {
			t.Errorf("table output does not contain %q:\n%s", want, out)
		}
	}
}

func TestIssueDirectoryEnsureCreatesFilingFolder(t *testing.T) {
	issueID := uuid.NewString()
	s := &issueDirectoryTestServer{response: map[string]map[string]any{
		http.MethodPost: {
			"full_path":              "/nas/collab/01-module",
			"source":                 "filing",
			"meeting_id":             nil,
			"status":                 "ok",
			"exists":                 true,
			"shared_collab_projects": []any{},
			"error":                  "",
		},
	}}
	s.start(t)

	cmd := newIssueDirectoryTestCmd()
	if err := cmd.Flags().Set("ensure", "true"); err != nil {
		t.Fatalf("set --ensure: %v", err)
	}
	out, err := captureStdout(t, func() error { return runIssueDirectory(cmd, []string{issueID}) })
	if err != nil {
		t.Fatalf("runIssueDirectory: %v", err)
	}
	if s.method != http.MethodPost || s.path != "/api/issues/"+issueID+"/directory/ensure" {
		t.Fatalf("request = %s %s, want POST /api/issues/%s/directory/ensure", s.method, s.path, issueID)
	}
	if s.body == nil || len(s.body) != 0 {
		t.Fatalf("ensure body = %#v, want an empty JSON object", s.body)
	}

	var payload map[string]any
	if err := json.Unmarshal([]byte(out), &payload); err != nil {
		t.Fatalf("decode JSON output: %v\n%s", err, out)
	}
	if payload["status"] != "ok" || payload["exists"] != true || payload["source"] != "filing" {
		t.Fatalf("payload = %#v", payload)
	}
}

// A meeting folder is reported, never created: --ensure still asks the server,
// and the response keeps saying the folder is missing instead of claiming
// success.
func TestIssueDirectoryEnsureReportsMissingMeetingFolder(t *testing.T) {
	issueID, meetingID := uuid.NewString(), uuid.NewString()
	s := &issueDirectoryTestServer{response: map[string]map[string]any{
		http.MethodPost: {
			"full_path":              "/nas/meetings/weekly-42",
			"source":                 "meeting",
			"meeting_id":             meetingID,
			"status":                 "missing",
			"exists":                 false,
			"shared_collab_projects": []any{},
			"error":                  "the meeting folder does not exist",
		},
	}}
	s.start(t)

	cmd := newIssueDirectoryTestCmd()
	if err := cmd.Flags().Set("ensure", "true"); err != nil {
		t.Fatalf("set --ensure: %v", err)
	}
	out, err := captureStdout(t, func() error { return runIssueDirectory(cmd, []string{issueID}) })
	if err != nil {
		t.Fatalf("runIssueDirectory: %v", err)
	}

	var payload map[string]any
	if err := json.Unmarshal([]byte(out), &payload); err != nil {
		t.Fatalf("decode JSON output: %v\n%s", err, out)
	}
	if payload["source"] != "meeting" || payload["status"] != "missing" || payload["exists"] != false {
		t.Fatalf("payload = %#v, want a reported (not created) meeting folder", payload)
	}
	if payload["meeting_id"] != meetingID || payload["error"] != "the meeting folder does not exist" {
		t.Fatalf("payload = %#v", payload)
	}
}

func TestIssueDirectoryRejectsUnknownReference(t *testing.T) {
	t.Setenv("MULTICA_SERVER_URL", "http://127.0.0.1:1")
	t.Setenv("MULTICA_TOKEN", "mat_test-token")
	cmd := newIssueDirectoryTestCmd()
	err := runIssueDirectory(cmd, []string{"not-an-issue"})
	if err == nil || !strings.Contains(err.Error(), "not a recognized issue reference") {
		t.Fatalf("error = %v, want a rejected issue reference", err)
	}
}
