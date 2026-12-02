package handler

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func transferWorkspace(t *testing.T) string {
	t.Helper()
	suffix := fmt.Sprintf("%d-%d", time.Now().UnixNano(), testSeq.Add(1))
	wsID := dbfx.Workspace(t, "Transfer "+suffix, "tr-"+suffix)
	dbfx.Member(t, wsID, testUserID, "owner")
	return wsID
}

func transferUser(t *testing.T) string {
	t.Helper()
	email := fmt.Sprintf("tr-user-%d-%d@example.test", time.Now().UnixNano(), testSeq.Add(1))
	return dbfx.User(t, "Transfer User", email)
}

func postTransfer(t *testing.T, asUserID, wsID string, body map[string]any) *httptest.ResponseRecorder {
	t.Helper()
	req := withURLParam(
		newRequestAs(asUserID, http.MethodPost, "/api/workspaces/"+wsID+"/transfer-ownership", body),
		"id", wsID,
	)
	w := httptest.NewRecorder()
	testHandler.TransferWorkspaceOwnership(w, req)
	return w
}

func transferMemberRole(t *testing.T, wsID, userID string) string {
	t.Helper()
	var role string
	dbfx.QueryRow(t, `SELECT role FROM member WHERE workspace_id = $1 AND user_id = $2`, wsID, userID).Scan(&role)
	return role
}

func TestTransferWorkspaceOwnership_PromotesAndDemotes(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}

	wsID := transferWorkspace(t)
	targetUser := transferUser(t)
	targetMemberID := dbfx.Member(t, wsID, targetUser, "member")

	w := postTransfer(t, testUserID, wsID, map[string]any{
		"target_member_id": targetMemberID,
		"demote_self_to":   "member",
	})
	if w.Code != http.StatusOK {
		t.Fatalf("transfer: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	var resp TransferWorkspaceOwnershipResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode transfer: %v", err)
	}
	if resp.Target.UserID != targetUser || resp.Target.Role != "owner" {
		t.Fatalf("unexpected target: %+v", resp.Target)
	}
	if resp.Actor.UserID != testUserID || resp.Actor.Role != "member" {
		t.Fatalf("unexpected actor: %+v", resp.Actor)
	}
	if got := transferMemberRole(t, wsID, targetUser); got != "owner" {
		t.Fatalf("target role = %q, want owner", got)
	}
	if got := transferMemberRole(t, wsID, testUserID); got != "member" {
		t.Fatalf("actor role = %q, want member", got)
	}
}

func TestTransferWorkspaceOwnership_DemoteDefaultsToAdmin(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}

	wsID := transferWorkspace(t)
	targetUser := transferUser(t)
	targetMemberID := dbfx.Member(t, wsID, targetUser, "member")

	w := postTransfer(t, testUserID, wsID, map[string]any{"target_member_id": targetMemberID})
	if w.Code != http.StatusOK {
		t.Fatalf("transfer: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	if got := transferMemberRole(t, wsID, testUserID); got != "admin" {
		t.Fatalf("default demote role = %q, want admin", got)
	}
}

func TestTransferWorkspaceOwnership_RejectsNonOwner(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}

	wsID := transferWorkspace(t)
	adminUser := transferUser(t)
	dbfx.Member(t, wsID, adminUser, "admin")
	targetUser := transferUser(t)
	targetMemberID := dbfx.Member(t, wsID, targetUser, "member")

	w := postTransfer(t, adminUser, wsID, map[string]any{"target_member_id": targetMemberID})
	if w.Code != http.StatusForbidden {
		t.Fatalf("non-owner transfer: expected 403, got %d: %s", w.Code, w.Body.String())
	}
}

func TestTransferWorkspaceOwnership_RejectsGuestTarget(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}

	wsID := transferWorkspace(t)
	guestUser := transferUser(t)
	guestMemberID := dbfx.Member(t, wsID, guestUser, "guest")

	w := postTransfer(t, testUserID, wsID, map[string]any{"target_member_id": guestMemberID})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("guest target: expected 400, got %d: %s", w.Code, w.Body.String())
	}
}

func TestTransferWorkspaceOwnership_RejectsSelf(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}

	wsID := transferWorkspace(t)
	var ownMemberID string
	dbfx.QueryRow(t, `SELECT id FROM member WHERE workspace_id = $1 AND user_id = $2`, wsID, testUserID).Scan(&ownMemberID)

	w := postTransfer(t, testUserID, wsID, map[string]any{"target_member_id": ownMemberID})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("self target: expected 400, got %d: %s", w.Code, w.Body.String())
	}
}
