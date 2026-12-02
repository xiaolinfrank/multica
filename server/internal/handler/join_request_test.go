package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// joinRequestWorkspace creates a discoverable workspace that this test owns and
// registers the join-request cleanup the table has no FK for.
func joinRequestWorkspace(t *testing.T, discoverable bool) string {
	t.Helper()
	suffix := fmt.Sprintf("%d-%d", time.Now().UnixNano(), testSeq.Add(1))
	wsID := dbfx.Workspace(t, "Join Request "+suffix, "jr-"+suffix, testutil.Cols{
		"discoverable": discoverable,
	})
	dbfx.Member(t, wsID, testUserID, "owner")
	dbfx.Cleanup(t, `DELETE FROM workspace_join_request WHERE workspace_id = $1`, wsID)
	return wsID
}

func joinRequestUser(t *testing.T, role string) string {
	t.Helper()
	email := fmt.Sprintf("jr-user-%d-%d@example.test", time.Now().UnixNano(), testSeq.Add(1))
	userID := dbfx.User(t, "Join Request User", email)
	dbfx.Cleanup(t, `DELETE FROM workspace_join_request WHERE user_id = $1`, userID)
	if role != "" {
		dbfx.Member(t, testWorkspaceID, userID, role)
	}
	return userID
}

func createJoinRequest(t *testing.T, userID, wsID, message string) *httptest.ResponseRecorder {
	t.Helper()
	req := withURLParam(
		newRequestAs(userID, http.MethodPost, "/api/workspaces/"+wsID+"/join-requests", map[string]any{"message": message}),
		"id", wsID,
	)
	w := httptest.NewRecorder()
	testHandler.CreateJoinRequest(w, req)
	return w
}

func decodeJoinRequestResponse(t *testing.T, rec *httptest.ResponseRecorder) WorkspaceJoinRequestResponse {
	t.Helper()
	var resp WorkspaceJoinRequestResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode join request: %v (body %s)", err, rec.Body.String())
	}
	return resp
}

func TestWorkspaceDiscoverable_FiltersSearchAndPagination(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}

	prefix := fmt.Sprintf("uxdisc%d", testSeq.Add(1))
	visibleA := dbfx.Workspace(t, "Visible A", prefix+"-alpha", testutil.Cols{"discoverable": true})
	visibleB := dbfx.Workspace(t, "Visible B", prefix+"-beta", testutil.Cols{"discoverable": true})
	hidden := dbfx.Workspace(t, "Hidden", prefix+"-hidden", testutil.Cols{"discoverable": false})
	dbfx.Cleanup(t, `DELETE FROM workspace_join_request WHERE workspace_id = ANY($1)`,
		[]string{visibleA, visibleB, hidden})

	call := func(extra string) DiscoverWorkspacesResponse {
		w := httptest.NewRecorder()
		testHandler.DiscoverWorkspaces(w, newRequest("GET", "/api/workspaces/discover?q="+prefix+extra, nil))
		if w.Code != http.StatusOK {
			t.Fatalf("DiscoverWorkspaces: expected 200, got %d: %s", w.Code, w.Body.String())
		}
		var resp DiscoverWorkspacesResponse
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatalf("decode discover response: %v", err)
		}
		return resp
	}

	all := call("")
	if all.Total != 2 {
		t.Fatalf("expected 2 discoverable matches, got %d: %+v", all.Total, all.Items)
	}
	if len(all.Items) != 2 {
		t.Fatalf("expected 2 items, got %d", len(all.Items))
	}
	for _, item := range all.Items {
		if item.ID == hidden {
			t.Fatalf("non-discoverable workspace leaked into the directory")
		}
		if item.MembershipStatus != "none" {
			t.Fatalf("caller is not a member; got status %q", item.MembershipStatus)
		}
	}

	firstPage := call("&limit=1&offset=0")
	if len(firstPage.Items) != 1 || firstPage.Total != 2 {
		t.Fatalf("limit=1: expected 1 item and total 2, got %d items, total %d", len(firstPage.Items), firstPage.Total)
	}
	secondPage := call("&limit=1&offset=1")
	if len(secondPage.Items) != 1 || secondPage.Items[0].ID == firstPage.Items[0].ID {
		t.Fatalf("offset=1 must return the other row")
	}

	// A hidden workspace is not requestable either.
	applicant := joinRequestUser(t, "")
	w := createJoinRequest(t, applicant, hidden, "hello")
	if w.Code != http.StatusNotFound {
		t.Fatalf("join request on hidden workspace: expected 404, got %d: %s", w.Code, w.Body.String())
	}
}

func TestJoinRequest_CreateDuplicateAndAlreadyMember(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}

	wsID := joinRequestWorkspace(t, true)
	applicant := joinRequestUser(t, "")

	created := createJoinRequest(t, applicant, wsID, "I would like to join")
	if created.Code != http.StatusCreated {
		t.Fatalf("create join request: expected 201, got %d: %s", created.Code, created.Body.String())
	}
	request := decodeJoinRequestResponse(t, created)
	if request.Status != "pending" || request.Message != "I would like to join" {
		t.Fatalf("unexpected request: %+v", request)
	}

	duplicate := createJoinRequest(t, applicant, wsID, "again")
	if duplicate.Code != http.StatusConflict {
		t.Fatalf("duplicate request: expected 409, got %d: %s", duplicate.Code, duplicate.Body.String())
	}

	// A member cannot request to join their own workspace.
	asMember := createJoinRequest(t, testUserID, wsID, "let me in")
	if asMember.Code != http.StatusConflict {
		t.Fatalf("already-member request: expected 409, got %d: %s", asMember.Code, asMember.Body.String())
	}

	// The applicant withdraws it, and a cancelled request can be re-sent.
	withdraw := withURLParam(
		newRequestAs(applicant, http.MethodDelete, "/api/join-requests/"+request.ID, nil),
		"id", request.ID,
	)
	ww := httptest.NewRecorder()
	testHandler.CancelJoinRequest(ww, withdraw)
	if ww.Code != http.StatusNoContent {
		t.Fatalf("withdraw: expected 204, got %d: %s", ww.Code, ww.Body.String())
	}
	reapply := createJoinRequest(t, applicant, wsID, "try again")
	if reapply.Code != http.StatusCreated {
		t.Fatalf("re-apply after withdrawal: expected 201, got %d: %s", reapply.Code, reapply.Body.String())
	}
}

func TestJoinRequest_ApproveCreatesMemberAndIsOneShot(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}

	wsID := joinRequestWorkspace(t, true)
	applicantEmail := fmt.Sprintf("jr-approve-%d@example.test", time.Now().UnixNano())
	applicant := dbfx.User(t, "Approve Applicant", applicantEmail)
	dbfx.Cleanup(t, `DELETE FROM workspace_join_request WHERE user_id = $1`, applicant)

	// A pending email invitation for the same person must be settled by the
	// approval instead of lingering as a reservation.
	invitationID := dbfx.Insert(t, "workspace_invitation", testutil.Cols{
		"workspace_id":  wsID,
		"inviter_id":    testUserID,
		"invitee_email": strings.ToLower(applicantEmail),
		"role":          "member",
	})
	dbfx.Cleanup(t, `DELETE FROM workspace_invitation WHERE id = $1`, invitationID)

	created := createJoinRequest(t, applicant, wsID, "please")
	if created.Code != http.StatusCreated {
		t.Fatalf("create: expected 201, got %d: %s", created.Code, created.Body.String())
	}
	request := decodeJoinRequestResponse(t, created)

	approve := func() *httptest.ResponseRecorder {
		req := withURLParams(
			newRequest("POST", "/api/workspaces/"+wsID+"/join-requests/"+request.ID+"/approve", map[string]any{"role": "member"}),
			"id", wsID, "requestId", request.ID,
		)
		w := httptest.NewRecorder()
		testHandler.ApproveJoinRequest(w, req)
		return w
	}

	first := approve()
	if first.Code != http.StatusOK {
		t.Fatalf("approve: expected 200, got %d: %s", first.Code, first.Body.String())
	}
	var approved struct {
		Request WorkspaceJoinRequestResponse `json:"request"`
		Member  MemberWithUserResponse       `json:"member"`
	}
	if err := json.Unmarshal(first.Body.Bytes(), &approved); err != nil {
		t.Fatalf("decode approve: %v", err)
	}
	if approved.Request.Status != "approved" || approved.Member.UserID != applicant {
		t.Fatalf("unexpected approve response: %+v", approved)
	}

	// Membership exists and the user is onboarded in the same transaction.
	var role string
	dbfx.QueryRow(t, `SELECT role FROM member WHERE workspace_id = $1 AND user_id = $2`, wsID, applicant).Scan(&role)
	if role != "member" {
		t.Fatalf("expected member row with role member, got %q", role)
	}
	var onboarded bool
	dbfx.QueryRow(t, `SELECT onboarded_at IS NOT NULL FROM "user" WHERE id = $1`, applicant).Scan(&onboarded)
	if !onboarded {
		t.Fatalf("approved applicant must be marked onboarded")
	}

	// The pending invitation was settled, not left pending.
	var invitationStatus string
	dbfx.QueryRow(t, `SELECT status FROM workspace_invitation WHERE id = $1`, invitationID).Scan(&invitationStatus)
	if invitationStatus != "accepted" {
		t.Fatalf("expected invitation accepted after approval, got %q", invitationStatus)
	}

	// A second decision is refused, and the rejection path too.
	if again := approve(); again.Code != http.StatusConflict {
		t.Fatalf("second approve: expected 409, got %d: %s", again.Code, again.Body.String())
	}
	rejectReq := withURLParams(
		newRequest("POST", "/api/workspaces/"+wsID+"/join-requests/"+request.ID+"/reject", map[string]any{"review_note": "too late"}),
		"id", wsID, "requestId", request.ID,
	)
	rw := httptest.NewRecorder()
	testHandler.RejectJoinRequest(rw, rejectReq)
	if rw.Code != http.StatusConflict {
		t.Fatalf("reject after approve: expected 409, got %d: %s", rw.Code, rw.Body.String())
	}

	// The applicant was told they are in.
	notifications := dbfx.Count(t,
		`SELECT COUNT(*) FROM inbox_item WHERE recipient_id = $1 AND type = 'workspace_join_approved'`,
		applicant)
	if notifications != 1 {
		t.Fatalf("expected 1 workspace_join_approved inbox row, got %d", notifications)
	}
}

func TestJoinRequest_RejectSetsNote(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}

	wsID := joinRequestWorkspace(t, true)
	applicant := joinRequestUser(t, "")
	created := createJoinRequest(t, applicant, wsID, "hello")
	if created.Code != http.StatusCreated {
		t.Fatalf("create: expected 201, got %d: %s", created.Code, created.Body.String())
	}
	request := decodeJoinRequestResponse(t, created)

	req := withURLParams(
		newRequest("POST", "/api/workspaces/"+wsID+"/join-requests/"+request.ID+"/reject", map[string]any{"review_note": "not now"}),
		"id", wsID, "requestId", request.ID,
	)
	w := httptest.NewRecorder()
	testHandler.RejectJoinRequest(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("reject: expected 200, got %d: %s", w.Code, w.Body.String())
	}

	row, err := testHandler.Queries.GetWorkspaceJoinRequest(context.Background(), db.GetWorkspaceJoinRequestParams{
		ID:          parseUUID(request.ID),
		WorkspaceID: parseUUID(wsID),
	})
	if err != nil {
		t.Fatalf("load request: %v", err)
	}
	if row.Status != "rejected" || row.ReviewNote != "not now" || !row.ReviewedAt.Valid {
		t.Fatalf("unexpected rejected row: %+v", row)
	}
}

func TestJoinRequest_RequiresManagerAndHuman(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}

	wsID := joinRequestWorkspace(t, true)
	plain := joinRequestUser(t, "")
	dbfx.Member(t, wsID, plain, "member")
	guest := joinRequestUser(t, "")
	dbfx.Member(t, wsID, guest, "guest")

	listAs := func(userID string) *httptest.ResponseRecorder {
		req := withURLParam(newRequestAs(userID, "GET", "/api/workspaces/"+wsID+"/join-requests", nil), "id", wsID)
		w := httptest.NewRecorder()
		testHandler.ListWorkspaceJoinRequests(w, req)
		return w
	}

	if w := listAs(plain); w.Code != http.StatusForbidden {
		t.Fatalf("plain member list: expected 403, got %d: %s", w.Code, w.Body.String())
	}
	if w := listAs(guest); w.Code != http.StatusForbidden {
		t.Fatalf("guest list: expected 403, got %d: %s", w.Code, w.Body.String())
	}

	machineReq := withURLParam(newRequest("GET", "/api/workspaces/"+wsID+"/join-requests", nil), "id", wsID)
	machineReq.Header.Set("X-Actor-Source", "task_token")
	mw := httptest.NewRecorder()
	testHandler.ListWorkspaceJoinRequests(mw, machineReq)
	if mw.Code != http.StatusForbidden {
		t.Fatalf("task token list: expected 403, got %d: %s", mw.Code, mw.Body.String())
	}
}

func TestWorkspaceNasSettingExposedToGuest(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}

	ws := db.Workspace{
		ID:           parseUUID(testWorkspaceID),
		Name:         "Guest Face",
		Slug:         "guest-face",
		Settings:     []byte(`{"nas_enabled": true, "secret": "hidden"}`),
		IssuePrefix:  "GUE",
		IssueCounter: 0,
	}
	resp := testHandler.workspaceResponseFor(ws, "guest")
	settings, ok := resp.Settings.(map[string]any)
	if !ok {
		t.Fatalf("guest settings is %T", resp.Settings)
	}
	if settings["nas_enabled"] != true {
		t.Fatalf("guest must see nas_enabled, got %v", settings["nas_enabled"])
	}
	if _, leaked := settings["secret"]; leaked {
		t.Fatalf("guest settings must stay narrow")
	}
}

func TestUpdateWorkspaceDiscoverablePersists(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}

	dbfx.Exec(t, `UPDATE workspace SET discoverable = TRUE WHERE id = $1`, testWorkspaceID)
	t.Cleanup(func() {
		testPool.Exec(context.Background(), `UPDATE workspace SET discoverable = TRUE WHERE id = $1`, testWorkspaceID)
	})

	req := withURLParam(newRequest("PATCH", "/api/workspaces/"+testWorkspaceID, map[string]any{"discoverable": false}), "id", testWorkspaceID)
	w := httptest.NewRecorder()
	testHandler.UpdateWorkspace(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("update workspace: expected 200, got %d: %s", w.Code, w.Body.String())
	}

	var discoverable bool
	dbfx.QueryRow(t, `SELECT discoverable FROM workspace WHERE id = $1`, testWorkspaceID).Scan(&discoverable)
	if discoverable {
		t.Fatalf("discoverable should have been persisted as false")
	}

	resp := testHandler.workspaceToResponse(db.Workspace{
		ID: parseUUID(testWorkspaceID), Name: "x", Slug: "x", Discoverable: discoverable,
	})
	if resp.Discoverable {
		t.Fatalf("workspaceToResponse must carry discoverable")
	}
}
