package handler

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/inbox"
	"github.com/multica-ai/multica/server/internal/logger"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/dbid"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const (
	joinRequestMessageMaxRunes = 500
	joinRequestDefaultPage     = 50
	joinRequestMaxPage         = 100
)

// WorkspaceJoinRequestResponse is one join request. Fields outside the row
// itself are filled in by the endpoint that returns it: an admin view carries
// the applicant and reviewer identity, the applicant's own view carries the
// workspace identity and its owner/admin names.
type WorkspaceJoinRequestResponse struct {
	ID            string  `json:"id"`
	WorkspaceID   string  `json:"workspace_id"`
	UserID        string  `json:"user_id"`
	Status        string  `json:"status"`
	Message       string  `json:"message"`
	ReviewedBy    *string `json:"reviewed_by"`
	ReviewedAt    *string `json:"reviewed_at"`
	ReviewNote    string  `json:"review_note"`
	CreatedAt     string  `json:"created_at"`
	UpdatedAt     string  `json:"updated_at"`
	UserName      string  `json:"user_name,omitempty"`
	UserEmail     string  `json:"user_email,omitempty"`
	UserAvatarURL *string `json:"user_avatar_url,omitempty"`
	ReviewerName  *string `json:"reviewer_name,omitempty"`

	WorkspaceName        string   `json:"workspace_name,omitempty"`
	WorkspaceSlug        string   `json:"workspace_slug,omitempty"`
	WorkspaceAvatarURL   *string  `json:"workspace_avatar_url,omitempty"`
	WorkspaceDescription *string  `json:"workspace_description,omitempty"`
	AdminNames           []string `json:"admin_names,omitempty"`
}

type DiscoverableWorkspaceResponse struct {
	ID                   string   `json:"id"`
	Name                 string   `json:"name"`
	Slug                 string   `json:"slug"`
	Description          *string  `json:"description"`
	AvatarURL            *string  `json:"avatar_url"`
	MemberCount          int64    `json:"member_count"`
	AdminNames           []string `json:"admin_names"`
	MembershipStatus     string   `json:"membership_status"`
	PendingRequestID     *string  `json:"pending_request_id,omitempty"`
	HasPendingInvitation bool     `json:"has_pending_invitation"`
}

type DiscoverWorkspacesResponse struct {
	Items []DiscoverableWorkspaceResponse `json:"items"`
	Total int64                           `json:"total"`
}

type MyJoinRequestsResponse struct {
	Items []WorkspaceJoinRequestResponse `json:"items"`
}

type WorkspaceJoinRequestsResponse struct {
	Items        []WorkspaceJoinRequestResponse `json:"items"`
	Total        int64                          `json:"total"`
	PendingCount int64                          `json:"pending_count"`
}

func joinRequestResponse(row db.WorkspaceJoinRequest) WorkspaceJoinRequestResponse {
	resp := WorkspaceJoinRequestResponse{
		ID:          uuidToString(row.ID),
		WorkspaceID: uuidToString(row.WorkspaceID),
		UserID:      uuidToString(row.UserID),
		Status:      row.Status,
		Message:     row.Message,
		ReviewNote:  row.ReviewNote,
		CreatedAt:   timestampToString(row.CreatedAt),
		UpdatedAt:   timestampToString(row.UpdatedAt),
	}
	if row.ReviewedBy.Valid {
		reviewedBy := uuidToString(row.ReviewedBy)
		resp.ReviewedBy = &reviewedBy
	}
	if row.ReviewedAt.Valid {
		reviewedAt := timestampToString(row.ReviewedAt)
		resp.ReviewedAt = &reviewedAt
	}
	return resp
}

func (h *Handler) withApplicant(resp WorkspaceJoinRequestResponse, name, email string, avatar pgtype.Text) WorkspaceJoinRequestResponse {
	resp.UserName = name
	resp.UserEmail = email
	resp.UserAvatarURL = h.resolveAvatarURLPtr(textToPtr(avatar))
	return resp
}

func withReviewer(resp WorkspaceJoinRequestResponse, reviewer pgtype.Text) WorkspaceJoinRequestResponse {
	resp.ReviewerName = textToPtr(reviewer)
	return resp
}

// requireJoinRequestManager is the fail-closed backstop behind the router's
// owner/admin + human-actor middleware: only a human owner/admin may read or
// decide the workspace's join requests.
func (h *Handler) requireJoinRequestManager(w http.ResponseWriter, r *http.Request) (db.Member, bool) {
	if isMachineCredentialActor(r) {
		writeError(w, http.StatusForbidden, humanActorOnlyMessage)
		return db.Member{}, false
	}
	member, ok := h.workspaceMember(w, r, workspaceIDFromURL(r, "id"))
	if !ok {
		return db.Member{}, false
	}
	if member.Role != "owner" && member.Role != "admin" {
		writeError(w, http.StatusForbidden, "insufficient permissions")
		return db.Member{}, false
	}
	return member, true
}

// DiscoverWorkspaces — GET /api/workspaces/discover?q=&limit=&offset=
func (h *Handler) DiscoverWorkspaces(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}

	query := r.URL.Query()
	search := strings.TrimSpace(query.Get("q"))
	limit := clampPageSize(query.Get("limit"), joinRequestDefaultPage, joinRequestMaxPage)
	offset := parsePageOffset(query.Get("offset"))

	rows, err := h.Queries.ListDiscoverableWorkspaces(r.Context(), db.ListDiscoverableWorkspacesParams{
		UserID:      parseUUID(userID),
		SearchQuery: search,
		PageLimit:   limit,
		PageOffset:  offset,
	})
	if err != nil {
		slog.Warn("list discoverable workspaces failed", append(logger.RequestAttrs(r), "error", err)...)
		writeError(w, http.StatusInternalServerError, "failed to list discoverable workspaces")
		return
	}
	total, err := h.Queries.CountDiscoverableWorkspaces(r.Context(), search)
	if err != nil {
		slog.Warn("count discoverable workspaces failed", append(logger.RequestAttrs(r), "error", err)...)
		writeError(w, http.StatusInternalServerError, "failed to list discoverable workspaces")
		return
	}

	items := make([]DiscoverableWorkspaceResponse, 0, len(rows))
	for _, row := range rows {
		item := DiscoverableWorkspaceResponse{
			ID:                   uuidToString(row.ID),
			Name:                 row.Name,
			Slug:                 row.Slug,
			Description:          textToPtr(row.Description),
			AvatarURL:            h.resolveAvatarURLPtr(textToPtr(row.AvatarUrl)),
			MemberCount:          row.MemberCount,
			AdminNames:           row.AdminNames,
			HasPendingInvitation: row.HasPendingInvitation,
		}
		if item.AdminNames == nil {
			item.AdminNames = []string{}
		}
		switch {
		case row.IsMember:
			item.MembershipStatus = "member"
		case row.PendingRequestID.Valid:
			item.MembershipStatus = "pending"
			requestID := uuidToString(row.PendingRequestID)
			item.PendingRequestID = &requestID
		default:
			item.MembershipStatus = "none"
		}
		items = append(items, item)
	}

	writeJSON(w, http.StatusOK, DiscoverWorkspacesResponse{Items: items, Total: total})
}

// ListMyJoinRequests — GET /api/join-requests
func (h *Handler) ListMyJoinRequests(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	rows, err := h.Queries.ListMyWorkspaceJoinRequests(r.Context(), db.ListMyWorkspaceJoinRequestsParams{
		UserID: parseUUID(userID),
		Limit:  joinRequestDefaultPage,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list join requests")
		return
	}
	items := make([]WorkspaceJoinRequestResponse, 0, len(rows))
	for _, row := range rows {
		resp := joinRequestResponse(db.WorkspaceJoinRequest{
			ID: row.ID, WorkspaceID: row.WorkspaceID, UserID: row.UserID, Status: row.Status,
			Message: row.Message, ReviewedBy: row.ReviewedBy, ReviewedAt: row.ReviewedAt,
			ReviewNote: row.ReviewNote, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt,
		})
		resp.WorkspaceName = row.WorkspaceName
		resp.WorkspaceSlug = row.WorkspaceSlug
		resp.WorkspaceAvatarURL = h.resolveAvatarURLPtr(textToPtr(row.WorkspaceAvatarUrl))
		resp.WorkspaceDescription = textToPtr(row.WorkspaceDescription)
		if row.AdminNames == nil {
			resp.AdminNames = []string{}
		} else {
			resp.AdminNames = row.AdminNames
		}
		items = append(items, resp)
	}
	writeJSON(w, http.StatusOK, MyJoinRequestsResponse{Items: items})
}

// CreateJoinRequest — POST /api/workspaces/{id}/join-requests.
// Open to any signed-in user who is not already a member: the workspace must be
// discoverable, which is exactly what makes it requestable.
func (h *Handler) CreateJoinRequest(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	if isMachineCredentialActor(r) {
		writeError(w, http.StatusForbidden, humanActorOnlyMessage)
		return
	}
	workspaceUUID, ok := parseUUIDOrBadRequest(w, workspaceIDFromURL(r, "id"), "workspace id")
	if !ok {
		return
	}

	var req struct {
		Message string `json:"message"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	message := strings.TrimSpace(req.Message)
	if utf8.RuneCountInString(message) > joinRequestMessageMaxRunes {
		writeError(w, http.StatusBadRequest, "message is too long")
		return
	}

	ws, err := h.Queries.GetWorkspace(r.Context(), workspaceUUID)
	if err != nil || !ws.Discoverable {
		writeError(w, http.StatusNotFound, "workspace not found")
		return
	}

	callerUUID := parseUUID(userID)
	if _, err := h.Queries.GetMemberByUserAndWorkspace(r.Context(), db.GetMemberByUserAndWorkspaceParams{
		UserID: callerUUID, WorkspaceID: ws.ID,
	}); err == nil {
		writeError(w, http.StatusConflict, "already a member of this workspace")
		return
	} else if !errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusInternalServerError, "failed to create join request")
		return
	}

	request, err := h.Queries.CreateWorkspaceJoinRequest(r.Context(), db.CreateWorkspaceJoinRequestParams{
		WorkspaceID: ws.ID,
		UserID:      callerUUID,
		Message:     message,
	})
	if err != nil {
		if isUniqueViolation(err) {
			writeError(w, http.StatusConflict, "join request already pending")
			return
		}
		slog.Warn("create join request failed", append(logger.RequestAttrs(r), "error", err, "workspace_id", uuidToString(ws.ID))...)
		writeError(w, http.StatusInternalServerError, "failed to create join request")
		return
	}

	applicant, err := h.Queries.GetUser(r.Context(), callerUUID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load user")
		return
	}

	h.notifyJoinRequested(r, ws, request, applicant)

	writeJSON(w, http.StatusCreated, joinRequestResponse(request))
}

// notifyJoinRequested fans the request out to the workspace's owners/admins as
// an action-required inbox row and publishes the realtime event. Both are best
// effort: the request itself is already committed.
func (h *Handler) notifyJoinRequested(r *http.Request, ws db.Workspace, request db.WorkspaceJoinRequest, applicant db.User) {
	details, _ := json.Marshal(map[string]string{
		"request_id":      uuidToString(request.ID),
		"workspace_id":    uuidToString(ws.ID),
		"workspace_name":  ws.Name,
		"workspace_slug":  ws.Slug,
		"applicant_id":    uuidToString(applicant.ID),
		"applicant_name":  applicant.Name,
		"applicant_email": applicant.Email,
		"message":         request.Message,
	})

	managers, err := h.Queries.ListWorkspaceManagerUserIDs(r.Context(), ws.ID)
	if err != nil {
		slog.Warn("join request: list workspace managers failed",
			append(logger.RequestAttrs(r), "error", err, "workspace_id", uuidToString(ws.ID))...)
	}
	for _, managerID := range managers {
		_, _, err := inbox.Deliver(r.Context(), h.Queries, h.Bus, inbox.Notification{Params: db.CreateInboxItemParams{
			ID:            dbid.NewV7(),
			WorkspaceID:   ws.ID,
			RecipientType: "member",
			RecipientID:   managerID,
			Type:          "workspace_join_requested",
			Severity:      "action_required",
			IssueID:       pgtype.UUID{},
			Title:         fmt.Sprintf("%s requested to join %s", applicant.Name, ws.Name),
			Body:          strToText(request.Message),
			ActorType:     pgtype.Text{String: "member", Valid: true},
			ActorID:       request.UserID,
			Details:       details,
		}})
		if err != nil {
			slog.Warn("join request inbox delivery failed",
				append(logger.RequestAttrs(r), "error", err,
					"workspace_id", uuidToString(ws.ID),
					"recipient_id", uuidToString(managerID))...)
		}
	}

	wsID := uuidToString(ws.ID)
	h.publish(protocol.EventJoinRequestCreated, wsID, "member", uuidToString(request.UserID), map[string]any{
		"request":      joinRequestResponse(request),
		"user_id":      uuidToString(request.UserID),
		"workspace_id": wsID,
	})
}

// CancelJoinRequest — DELETE /api/join-requests/{id}. The applicant withdraws
// their own pending request.
func (h *Handler) CancelJoinRequest(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	requestUUID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "id"), "join request id")
	if !ok {
		return
	}

	cancelled, err := h.Queries.CancelWorkspaceJoinRequest(r.Context(), db.CancelWorkspaceJoinRequestParams{
		ID: requestUUID, UserID: parseUUID(userID),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "join request not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to cancel join request")
		return
	}

	wsID := uuidToString(cancelled.WorkspaceID)
	h.publish(protocol.EventJoinRequestUpdated, wsID, "member", userID, map[string]any{
		"request":      joinRequestResponse(cancelled),
		"user_id":      userID,
		"workspace_id": wsID,
	})
	w.WriteHeader(http.StatusNoContent)
}

// ListWorkspaceJoinRequests — GET /api/workspaces/{id}/join-requests
func (h *Handler) ListWorkspaceJoinRequests(w http.ResponseWriter, r *http.Request) {
	requester, ok := h.requireJoinRequestManager(w, r)
	if !ok {
		return
	}
	query := r.URL.Query()
	statusFilter := strings.TrimSpace(query.Get("status"))
	if statusFilter == "all" {
		statusFilter = ""
	}
	if statusFilter != "" && statusFilter != "pending" && statusFilter != "approved" &&
		statusFilter != "rejected" && statusFilter != "cancelled" {
		writeError(w, http.StatusBadRequest, "invalid status filter")
		return
	}
	limit := clampPageSize(query.Get("limit"), joinRequestDefaultPage, joinRequestMaxPage)
	offset := parsePageOffset(query.Get("offset"))

	rows, err := h.Queries.ListWorkspaceJoinRequests(r.Context(), db.ListWorkspaceJoinRequestsParams{
		WorkspaceID:  requester.WorkspaceID,
		StatusFilter: statusFilter,
		PageLimit:    limit,
		PageOffset:   offset,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list join requests")
		return
	}
	counts, err := h.Queries.CountWorkspaceJoinRequestsByStatus(r.Context(), db.CountWorkspaceJoinRequestsByStatusParams{
		WorkspaceID:  requester.WorkspaceID,
		StatusFilter: statusFilter,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list join requests")
		return
	}

	items := make([]WorkspaceJoinRequestResponse, 0, len(rows))
	for _, row := range rows {
		resp := joinRequestResponse(db.WorkspaceJoinRequest{
			ID: row.ID, WorkspaceID: row.WorkspaceID, UserID: row.UserID, Status: row.Status,
			Message: row.Message, ReviewedBy: row.ReviewedBy, ReviewedAt: row.ReviewedAt,
			ReviewNote: row.ReviewNote, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt,
		})
		resp = h.withApplicant(resp, row.UserName, row.UserEmail, row.UserAvatarUrl)
		resp = withReviewer(resp, row.ReviewerName)
		items = append(items, resp)
	}
	writeJSON(w, http.StatusOK, WorkspaceJoinRequestsResponse{
		Items: items, Total: counts.TotalCount, PendingCount: counts.PendingCount,
	})
}

// GetWorkspaceJoinRequest — GET /api/workspaces/{id}/join-requests/{requestId}
func (h *Handler) GetWorkspaceJoinRequest(w http.ResponseWriter, r *http.Request) {
	requester, ok := h.requireJoinRequestManager(w, r)
	if !ok {
		return
	}
	requestUUID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "requestId"), "join request id")
	if !ok {
		return
	}
	row, err := h.Queries.GetWorkspaceJoinRequestWithUser(r.Context(), db.GetWorkspaceJoinRequestWithUserParams{
		ID: requestUUID, WorkspaceID: requester.WorkspaceID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "join request not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load join request")
		return
	}
	resp := joinRequestResponse(db.WorkspaceJoinRequest{
		ID: row.ID, WorkspaceID: row.WorkspaceID, UserID: row.UserID, Status: row.Status,
		Message: row.Message, ReviewedBy: row.ReviewedBy, ReviewedAt: row.ReviewedAt,
		ReviewNote: row.ReviewNote, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt,
	})
	resp = h.withApplicant(resp, row.UserName, row.UserEmail, row.UserAvatarUrl)
	resp = withReviewer(resp, row.ReviewerName)
	writeJSON(w, http.StatusOK, resp)
}

type decideJoinRequestRequest struct {
	// Approve only: "member" (default) or "admin".
	Role string `json:"role"`
	// Both approve and reject.
	ReviewNote string `json:"review_note"`
}

func decodeDecideJoinRequest(w http.ResponseWriter, r *http.Request) (decideJoinRequestRequest, bool) {
	var req decideJoinRequestRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return req, false
	}
	req.ReviewNote = strings.TrimSpace(req.ReviewNote)
	if utf8.RuneCountInString(req.ReviewNote) > joinRequestMessageMaxRunes {
		writeError(w, http.StatusBadRequest, "review note is too long")
		return req, false
	}
	return req, true
}

// ApproveJoinRequest — POST /api/workspaces/{id}/join-requests/{requestId}/approve
func (h *Handler) ApproveJoinRequest(w http.ResponseWriter, r *http.Request) {
	requester, ok := h.requireJoinRequestManager(w, r)
	if !ok {
		return
	}
	requestUUID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "requestId"), "join request id")
	if !ok {
		return
	}
	req, ok := decodeDecideJoinRequest(w, r)
	if !ok {
		return
	}
	role := strings.ToLower(strings.TrimSpace(req.Role))
	if role == "" {
		role = "member"
	}
	if role != "member" && role != "admin" {
		writeError(w, http.StatusBadRequest, "role must be member or admin")
		return
	}

	// The request holds no seat reservation (unlike an email invitation), so
	// this is a fresh admission and passes the same member-limit gate as any
	// other join.
	memberLimit, err := h.memberLimitFor(r.Context(), requester.WorkspaceID, role, false)
	if err != nil {
		if errors.Is(err, errMemberLimitReached) {
			writeMemberLimitReached(w)
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to approve join request")
		return
	}

	tx, err := h.TxStarter.Begin(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to approve join request")
		return
	}
	defer tx.Rollback(r.Context())
	qtx := h.Queries.WithTx(tx)

	if err := memberLimit.lock(r.Context(), qtx); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to approve join request")
		return
	}
	decided, err := qtx.DecideWorkspaceJoinRequest(r.Context(), db.DecideWorkspaceJoinRequestParams{
		ID:          requestUUID,
		WorkspaceID: requester.WorkspaceID,
		Status:      "approved",
		ReviewedBy:  requester.UserID,
		ReviewNote:  req.ReviewNote,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusConflict, "join request is no longer pending")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to approve join request")
		return
	}

	applicant, err := h.Queries.GetUser(r.Context(), decided.UserID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load applicant")
		return
	}

	member, memberErr := qtx.GetMemberByUserAndWorkspace(r.Context(), db.GetMemberByUserAndWorkspaceParams{
		UserID: decided.UserID, WorkspaceID: requester.WorkspaceID,
	})
	switch {
	case memberErr == nil:
		// Already joined while the request was pending (for example accepted an
		// invitation); the approval still concludes the request.
	case errors.Is(memberErr, pgx.ErrNoRows):
		admission, err := memberLimit.admit(r.Context(), qtx)
		if err != nil {
			_ = tx.Rollback(r.Context())
			if errors.Is(err, errMemberLimitReached) {
				admission.record(r.Context())
				writeMemberLimitReached(w)
				return
			}
			writeError(w, http.StatusInternalServerError, "failed to approve join request")
			return
		}
		member, err = qtx.CreateMember(r.Context(), db.CreateMemberParams{
			WorkspaceID: requester.WorkspaceID,
			UserID:      decided.UserID,
			Role:        role,
		})
		if err != nil {
			if isUniqueViolation(err) {
				writeError(w, http.StatusConflict, "already a member of this workspace")
				return
			}
			writeError(w, http.StatusInternalServerError, "failed to create membership")
			return
		}
		// Recorded only once the membership exists, so a rolled-back approval
		// never counts against the plan.
		defer admission.record(r.Context())
	default:
		writeError(w, http.StatusInternalServerError, "failed to load membership")
		return
	}

	// A pending email invitation for the applicant is settled by the approval:
	// otherwise it keeps a seat reservation and a stale pending row.
	if pendingInv, pendingErr := qtx.GetPendingInvitationByEmail(r.Context(), db.GetPendingInvitationByEmailParams{
		WorkspaceID: requester.WorkspaceID, InviteeEmail: strings.ToLower(applicant.Email),
	}); pendingErr == nil {
		if _, settleErr := qtx.AcceptInvitation(r.Context(), pendingInv.ID); settleErr != nil && !errors.Is(settleErr, pgx.ErrNoRows) {
			writeError(w, http.StatusInternalServerError, "failed to settle invitation")
			return
		}
	} else if !errors.Is(pendingErr, pgx.ErrNoRows) {
		writeError(w, http.StatusInternalServerError, "failed to load invitation")
		return
	}

	if _, err := qtx.MarkUserOnboarded(r.Context(), decided.UserID); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to mark user onboarded")
		return
	}

	if err := tx.Commit(r.Context()); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to approve join request")
		return
	}

	h.notifyJoinApproved(r, requester, decided, applicant, member)

	memberResp := h.memberWithUserResponse(member, applicant)
	writeJSON(w, http.StatusOK, map[string]any{
		"request": joinRequestResponse(decided),
		"member":  memberResp,
	})
}

func (h *Handler) notifyJoinApproved(r *http.Request, requester db.Member, request db.WorkspaceJoinRequest, applicant db.User, member db.Member) {
	ws, err := h.Queries.GetWorkspace(r.Context(), request.WorkspaceID)
	if err != nil {
		// Post-commit: a failed lookup must not fail the approval that already
		// succeeded, so only log.
		slog.Warn("join approval: load workspace failed", append(logger.RequestAttrs(r), "error", err)...)
		return
	}
	wsID := uuidToString(ws.ID)

	approverName := ""
	if approver, err := h.Queries.GetUser(r.Context(), requester.UserID); err == nil {
		approverName = approver.Name
	}

	details, _ := json.Marshal(map[string]string{
		"request_id":     uuidToString(request.ID),
		"workspace_id":   wsID,
		"workspace_name": ws.Name,
		"workspace_slug": ws.Slug,
		"approved_by":    approverName,
	})
	if _, _, err := inbox.Deliver(r.Context(), h.Queries, h.Bus, inbox.Notification{Params: db.CreateInboxItemParams{
		ID:            dbid.NewV7(),
		WorkspaceID:   ws.ID,
		RecipientType: "member",
		RecipientID:   request.UserID,
		Type:          "workspace_join_approved",
		Severity:      "info",
		IssueID:       pgtype.UUID{},
		Title:         fmt.Sprintf("Welcome to %s", ws.Name),
		Body:          strToText(request.ReviewNote),
		ActorType:     pgtype.Text{String: "member", Valid: true},
		ActorID:       requester.UserID,
		Details:       details,
	}}); err != nil {
		slog.Warn("join approval inbox delivery failed",
			append(logger.RequestAttrs(r), "error", err, "workspace_id", wsID)...)
	}

	// member:added carries the new membership to the workspace room and, via
	// its user_id, to the applicant's own connections (listeners.go).
	h.publish(protocol.EventMemberAdded, wsID, "member", uuidToString(requester.UserID), map[string]any{
		"member": h.memberWithUserResponse(member, applicant),
	})
	h.publish(protocol.EventJoinRequestUpdated, wsID, "member", uuidToString(requester.UserID), map[string]any{
		"request":      joinRequestResponse(request),
		"user_id":      uuidToString(request.UserID),
		"workspace_id": wsID,
	})
	h.notifyDaemonWorkspacesChanged(uuidToString(request.UserID))
}

// RejectJoinRequest — POST /api/workspaces/{id}/join-requests/{requestId}/reject
func (h *Handler) RejectJoinRequest(w http.ResponseWriter, r *http.Request) {
	requester, ok := h.requireJoinRequestManager(w, r)
	if !ok {
		return
	}
	requestUUID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "requestId"), "join request id")
	if !ok {
		return
	}
	req, ok := decodeDecideJoinRequest(w, r)
	if !ok {
		return
	}

	decided, err := h.Queries.DecideWorkspaceJoinRequest(r.Context(), db.DecideWorkspaceJoinRequestParams{
		ID:          requestUUID,
		WorkspaceID: requester.WorkspaceID,
		Status:      "rejected",
		ReviewedBy:  requester.UserID,
		ReviewNote:  req.ReviewNote,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusConflict, "join request is no longer pending")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to reject join request")
		return
	}

	wsID := uuidToString(decided.WorkspaceID)
	h.publish(protocol.EventJoinRequestUpdated, wsID, "member", uuidToString(requester.UserID), map[string]any{
		"request":      joinRequestResponse(decided),
		"user_id":      uuidToString(decided.UserID),
		"workspace_id": wsID,
	})
	writeJSON(w, http.StatusOK, map[string]any{"request": joinRequestResponse(decided)})
}

// clampPageSize parses a page size query value and bounds it to [1, max].
func clampPageSize(raw string, fallback, max int32) int32 {
	if raw == "" {
		return fallback
	}
	value, err := strconv.ParseInt(raw, 10, 32)
	if err != nil || value <= 0 {
		return fallback
	}
	if value > int64(max) {
		return max
	}
	return int32(value)
}

func parsePageOffset(raw string) int32 {
	if raw == "" {
		return 0
	}
	value, err := strconv.ParseInt(raw, 10, 32)
	if err != nil || value < 0 {
		return 0
	}
	return int32(value)
}
