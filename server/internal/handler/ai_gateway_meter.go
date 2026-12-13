package handler

import (
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/service/aigateway"
	"github.com/multica-ai/multica/server/internal/service/aimeter"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

const (
	gatewayOperationHeader    = "X-BayClaw-Operation-ID"
	gatewayTaskHeader         = "X-BayClaw-Task-ID"
	gatewayUsageContextHeader = "X-BayClaw-Usage-Context"
)

type desktopUsageMetering struct {
	Enabled            bool `json:"enabled"`
	Idempotency        bool `json:"idempotency"`
	RetryWindowSeconds int  `json:"retryWindowSeconds"`
}

func usageMeteringCapability(cfg aigateway.MeteringConfig, enabled bool) *desktopUsageMetering {
	if !enabled || !cfg.Active() {
		return nil
	}
	feature := &desktopUsageMetering{Enabled: true, Idempotency: cfg.Strict()}
	if feature.Idempotency {
		feature.RetryWindowSeconds = 7 * 24 * 60 * 60
	}
	return feature
}

func (h *Handler) meterStore() aimeter.Store {
	store := aimeter.Store{DBTX: h.DB, Tx: h.TxStarter}
	if h.AIGateway != nil && h.AIGateway.Config.Metering.Strict() {
		store.Policy = h.AIGatewayPolicy
	}
	return store
}

func meterUnavailable(w http.ResponseWriter) {
	writeAIGatewayError(w, http.StatusServiceUnavailable, "metering_unavailable", "usage metering is unavailable")
}

func writeOperationReceipt(w http.ResponseWriter, rc *aimeter.Receipt) {
	setDesktopSessionNoStoreHeaders(w)
	if rc.Conflict {
		writeAIGatewayError(w, http.StatusConflict, "idempotency_conflict", "request key already used with different parameters")
		return
	}
	w.Header().Set(gatewayOperationHeader, rc.ID.String())
	if rc.Status == "in_progress" {
		writeAIGatewayError(w, http.StatusConflict, "operation_in_progress", "this request is already in progress")
	} else {
		writeAIGatewayError(w, http.StatusConflict, "operation_finished", "this request was already processed")
	}
}

// prepareMeter validates the authenticated scope before looking up a receipt.
// A scene requires a signed context or a fresh server-side check of a run.
func (h *Handler) prepareMeter(w http.ResponseWriter, r *http.Request, svc *aigateway.Service, userID pgtype.UUID, service, action, model string, body []byte, spec *aimeter.ImageSpec) (aimeter.Request, bool) {
	var none aimeter.Request
	cfg := svc.Config.Metering
	if !cfg.Active() {
		return none, true
	}
	req := aimeter.Request{UserID: userID, Attribution: "personal", Scene: "unknown", Service: service, Action: action, Model: model, Spec: spec, AcceptedAt: svc.CurrentTime(), Strict: cfg.Strict()}
	invalid := func() (aimeter.Request, bool) {
		writeAIGatewayError(w, http.StatusBadRequest, "invalid_usage_context", "invalid or conflicting usage context")
		return none, false
	}
	// This account-level endpoint only accepts the canonical UUID header.
	if r.Header.Get("X-Workspace-Slug") != "" || r.URL.Query().Has("workspace_id") || r.URL.Query().Has("workspace_slug") || r.URL.Query().Has("task_id") {
		return invalid()
	}
	for _, header := range []string{"X-Workspace-ID", gatewayUsageContextHeader, gatewayTaskHeader, idempotencyKeyHeader} {
		vals := r.Header.Values(header)
		if len(vals) > 1 || len(vals) == 1 && strings.TrimSpace(vals[0]) == "" {
			return invalid()
		}
	}
	if raw := r.Header.Get("X-Workspace-ID"); raw != "" {
		var ok bool
		req.WorkspaceID, ok = parseUUIDOrBadRequest(w, raw, "workspace_id")
		if !ok {
			return none, false
		}
		req.Attribution = "declared"
	}
	taskID := r.Header.Get(gatewayTaskHeader)
	if taskID != "" && (!req.WorkspaceID.Valid || r.Header.Get(gatewayUsageContextHeader) != "") {
		return invalid()
	}
	if raw := r.Header.Get(gatewayUsageContextHeader); raw != "" {
		proof, ok := aimeter.VerifyProof(raw, cfg.Secret, cfg.PreviousSecret, userID, req.AcceptedAt)
		if !ok || (req.WorkspaceID.Valid && proof.WorkspaceID != req.WorkspaceID) {
			return invalid()
		}
		req.WorkspaceID, req.Scene, req.Attribution, req.TaskID = proof.WorkspaceID, proof.Scene, "verified", proof.TaskID
	}
	if req.WorkspaceID.Valid {
		_, err := h.Queries.GetMemberByUserAndWorkspace(r.Context(), db.GetMemberByUserAndWorkspaceParams{WorkspaceID: req.WorkspaceID, UserID: userID})
		if errors.Is(err, pgx.ErrNoRows) {
			writeAIGatewayError(w, http.StatusForbidden, "workspace_forbidden", "workspace membership required")
			return none, false
		}
		if err != nil {
			meterUnavailable(w)
			return none, false
		}
	}
	if taskID != "" {
		task, _, ok := h.loadTaskForReadInWorkspace(w, r, taskID, req.WorkspaceID.String())
		if !ok {
			return none, false
		}
		scene, ok := h.gatewayTaskScene(w, r, task, userID, req.WorkspaceID)
		if !ok {
			return none, false
		}
		req.TaskID, req.Scene, req.Attribution = task.ID.String(), scene, "verified"
	}
	if key := r.Header.Get(idempotencyKeyHeader); key != "" && (req.Strict || cfg.Secret != "") {
		if err := req.BindKey(key, cfg.Secret, cfg.PreviousSecret, r.Header.Get("Content-Type"), body); err != nil {
			writeAIGatewayError(w, http.StatusBadRequest, "invalid_idempotency_key", "invalid request key or payload")
			return none, false
		}
		if !h.meterMayProceed(w, r, req) {
			return none, false
		}
		// On rollback, keep recognizing previously negotiated keys without
		// silently admitting keyed calls as unprotected requests.
		if !req.Strict {
			meterUnavailable(w)
			return none, false
		}
	}
	return req, true
}

func (h *Handler) meterMayProceed(w http.ResponseWriter, r *http.Request, req aimeter.Request) bool {
	if len(req.Key) == 0 {
		return true
	}
	rc, err := h.meterStore().Lookup(r.Context(), req)
	if err != nil {
		meterUnavailable(w)
		return false
	}
	if rc != nil {
		writeOperationReceipt(w, rc)
		return false
	}
	return true
}

func (h *Handler) claimMeter(w http.ResponseWriter, r *http.Request, req aimeter.Request) (*aimeter.Operation, bool) {
	if !req.UserID.Valid {
		return nil, true
	}
	op, rc, err := h.meterStore().Start(r.Context(), req)
	if errors.Is(err, aimeter.ErrQuotaExceeded) {
		writeAIGatewayError(w, http.StatusTooManyRequests, "quota_exceeded", "usage quota exceeded")
		return nil, false
	}
	if errors.Is(err, aimeter.ErrMembership) {
		writeAIGatewayError(w, http.StatusForbidden, "workspace_forbidden", "workspace membership required")
		return nil, false
	}
	if err != nil {
		if req.Strict {
			meterUnavailable(w)
			return nil, false
		}
		slog.Warn("ai metering: shadow request could not be recorded", "service", req.Service)
		return nil, true
	}
	if rc != nil {
		writeOperationReceipt(w, rc)
		return nil, false
	}
	w.Header().Set(gatewayOperationHeader, op.ID.String())
	return op, true
}

// meterResponseWriter observes JSON delivery without buffering another copy.
type meterResponseWriter struct {
	http.ResponseWriter
	failed bool
}

func (w *meterResponseWriter) Write(b []byte) (int, error) {
	n, err := w.ResponseWriter.Write(b)
	w.failed = w.failed || err != nil || n != len(b)
	return n, err
}

// TaskGatewayUsageContext derives a short-lived attribution proof from a
// readable run. It cannot be used to authenticate or invoke an agent.
func (h *Handler) TaskGatewayUsageContext(w http.ResponseWriter, r *http.Request) {
	setDesktopSessionNoStoreHeaders(w)
	userID, ok := h.requireAIGatewayUser(w, r)
	if !ok {
		return
	}
	task, workspace, ok := h.loadTaskForRead(w, r)
	if !ok {
		return
	}
	ws, ok := parseUUIDOrBadRequest(w, workspace, "workspace_id")
	if !ok {
		return
	}
	scene, ok := h.gatewayTaskScene(w, r, task, userID, ws)
	if !ok {
		return
	}
	svc := h.aiGatewayService()
	if !svc.Config.Enabled || !svc.Config.Metering.Strict() {
		writeAIGatewayError(w, http.StatusServiceUnavailable, "usage_context_unavailable", "usage contexts are disabled")
		return
	}
	expires := svc.CurrentTime().Add(10 * time.Minute)
	proof, err := aimeter.SignProof(svc.Config.Metering.Secret, aimeter.Proof{UserID: userID, WorkspaceID: ws, TaskID: task.ID.String(), Scene: scene, Expires: expires.Unix()})
	if err != nil {
		meterUnavailable(w)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"usage_context": proof, "scene": scene, "expires_at": expires.UTC().Truncate(time.Second)})
}

// Call only after the task read check, which validates chat ownership.
func (h *Handler) gatewayTaskScene(w http.ResponseWriter, r *http.Request, task db.AgentTaskQueue, userID, workspaceID pgtype.UUID) (string, bool) {
	participant := task.ChatSessionID.Valid || task.InitiatorUserID == userID || task.OriginatorUserID == userID
	// A delegated or scheduled run can execute on another member's device.
	// Verify the active runtime in this workspace without changing the actor.
	if !participant && task.Status == "running" && task.RuntimeID.Valid {
		runtime, err := h.Queries.GetAgentRuntimeForWorkspace(r.Context(), db.GetAgentRuntimeForWorkspaceParams{
			ID: task.RuntimeID, WorkspaceID: workspaceID,
		})
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			meterUnavailable(w)
			return "", false
		}
		participant = err == nil && runtime.OwnerID == userID
	}
	if !participant {
		writeAIGatewayError(w, http.StatusForbidden, "usage_forbidden", "a verified run participant is required")
		return "", false
	}
	switch {
	case task.AutopilotRunID.Valid:
		return "automation", true
	case task.ChatSessionID.Valid:
		return "chat", true
	case task.IssueID.Valid:
		return "issue_run", true
	default:
		return "direct", true
	}
}
