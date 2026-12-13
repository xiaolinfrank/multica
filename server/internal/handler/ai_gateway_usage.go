package handler

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/service/aigateway"
	"github.com/multica-ai/multica/server/internal/service/aimeter"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type usageAudience int

const (
	usageSelf usageAudience = iota
	usageWorkspace
	usageOperator
)

func (h *Handler) GetMyGatewaySummary(w http.ResponseWriter, r *http.Request) {
	h.readGatewayUsage(w, r, usageSelf, true)
}
func (h *Handler) GetMyGatewayOperations(w http.ResponseWriter, r *http.Request) {
	h.readGatewayUsage(w, r, usageSelf, false)
}
func (h *Handler) GetWorkspaceGatewaySummary(w http.ResponseWriter, r *http.Request) {
	h.readGatewayUsage(w, r, usageWorkspace, true)
}
func (h *Handler) GetAdminGatewaySummary(w http.ResponseWriter, r *http.Request) {
	h.readGatewayUsage(w, r, usageOperator, true)
}
func (h *Handler) GetAdminGatewayOperations(w http.ResponseWriter, r *http.Request) {
	h.readGatewayUsage(w, r, usageOperator, false)
}

func invalidUsageQuery(w http.ResponseWriter) {
	writeAIGatewayError(w, http.StatusBadRequest, "invalid_usage_query", "invalid usage range, filter or cursor")
}

func gatewayUsageTime(raw string, fallback time.Time) (time.Time, error) {
	if raw == "" {
		return fallback, nil
	}
	t, err := time.Parse(time.DateOnly, raw)
	if err != nil {
		t, err = time.Parse(time.RFC3339Nano, raw)
	}
	if err != nil || t.Year() < 1 || t.Year() > 9999 {
		return time.Time{}, errors.New("invalid timestamp")
	}
	return t.UTC(), nil
}

func (h *Handler) gatewayUsageFilter(w http.ResponseWriter, r *http.Request, a usageAudience, now time.Time) (aimeter.Filter, bool) {
	var f aimeter.Filter
	var ok bool
	userID, ok := h.requireAIGatewayUser(w, r)
	if !ok {
		return f, false
	}
	args := r.URL.Query()
	for _, key := range []string{"user_id", "workspace_id", "service_type", "scene", "model", "from", "to", "grain", "scope", "group_by", "cursor", "limit"} {
		if len(args[key]) > 1 {
			invalidUsageQuery(w)
			return f, false
		}
	}
	if args.Has("user_id") {
		f.UserID, ok = parseUUIDOrBadRequest(w, args.Get("user_id"), "user_id")
		if !ok {
			return f, false
		}
	}
	if args.Has("workspace_id") {
		f.WorkspaceID, ok = parseUUIDOrBadRequest(w, args.Get("workspace_id"), "workspace_id")
		if !ok {
			return f, false
		}
	}
	denied := func() (aimeter.Filter, bool) {
		writeAIGatewayError(w, http.StatusForbidden, "usage_forbidden", "cannot read this usage scope")
		return f, false
	}
	switch a {
	case usageSelf:
		if f.UserID.Valid && f.UserID != userID {
			return denied()
		}
		f.UserID = userID
		if f.WorkspaceID.Valid {
			if _, err := h.Queries.GetMemberByUserAndWorkspace(r.Context(), db.GetMemberByUserAndWorkspaceParams{UserID: userID, WorkspaceID: f.WorkspaceID}); err != nil {
				return denied()
			}
		}
	case usageWorkspace:
		m, found := middleware.MemberFromContext(r.Context())
		if !found || m.UserID != userID || !m.WorkspaceID.Valid || (m.Role != "owner" && m.Role != "admin") {
			return denied()
		}
		if f.WorkspaceID.Valid && f.WorkspaceID != m.WorkspaceID {
			return denied()
		}
		if raw := r.Header.Get("X-Workspace-ID"); raw != "" && raw != m.WorkspaceID.String() {
			return denied()
		}
		if slug := r.Header.Get("X-Workspace-Slug"); slug != "" {
			ws, err := h.Queries.GetWorkspaceBySlug(r.Context(), slug)
			if err != nil || ws.ID != m.WorkspaceID {
				return denied()
			}
		}
		f.WorkspaceID = m.WorkspaceID
	case usageOperator:
		if _, _, allowed := h.requireAIGatewayAdmin(w, r); !allowed {
			return f, false
		}
	default:
		return denied()
	}
	f.Service, f.Model, f.Scene = args.Get("service_type"), args.Get("model"), args.Get("scene")
	switch f.Service {
	case "", "llm", "embedding", "search", "image":
	default:
		invalidUsageQuery(w)
		return f, false
	}
	switch f.Scene {
	case "", "unknown", "star_chat", "chat", "issue_run", "automation", "settings_test", "direct":
	default:
		invalidUsageQuery(w)
		return f, false
	}
	var err error
	f.To, err = gatewayUsageTime(args.Get("to"), aigateway.DayStart(now).AddDate(0, 0, 1))
	if err != nil {
		invalidUsageQuery(w)
		return f, false
	}
	f.From, err = gatewayUsageTime(args.Get("from"), f.To.AddDate(0, 0, -30))
	if err != nil || len(f.Model) > 256 || !f.From.Before(f.To) || f.To.Sub(f.From) > 365*24*time.Hour || f.From.Year() < 1 {
		invalidUsageQuery(w)
		return f, false
	}
	return f, true
}

type gatewayCursor struct {
	ID     string            `json:"id"`
	At     time.Time         `json:"at"`
	Filter [sha256.Size]byte `json:"filter"`
}

func gatewayPage(w http.ResponseWriter, r *http.Request, f aimeter.Filter, admin bool) (aimeter.Page, gatewayCursor, bool) {
	p := aimeter.Page{Filter: f, Admin: admin, Limit: 51}
	// The scope is always independently resolved from the caller. The digest
	// prevents accidentally carrying a cursor between different filters.
	raw, _ := json.Marshal(struct {
		Filter aimeter.Filter
		Admin  bool
	}{f, admin})
	cur := gatewayCursor{Filter: sha256.Sum256(raw)}
	args := r.URL.Query()
	if s := chi.URLParam(r, "usageOperationId"); s != "" {
		var ok bool
		p.ID, ok = parseUUIDOrBadRequest(w, s, "operation_id")
		p.Limit = 1
		return p, cur, ok
	}
	if args.Has("limit") {
		n, err := strconv.Atoi(args.Get("limit"))
		if err != nil || n < 1 || n > 100 {
			invalidUsageQuery(w)
			return p, cur, false
		}
		p.Limit = n + 1
	}
	if c := args.Get("cursor"); c != "" {
		if len(c) > 512 {
			invalidUsageQuery(w)
			return p, cur, false
		}
		b, err := base64.RawURLEncoding.DecodeString(c)
		var saved gatewayCursor
		if err != nil || json.Unmarshal(b, &saved) != nil || saved.Filter != cur.Filter || saved.At.Before(f.From) || !saved.At.Before(f.To) {
			invalidUsageQuery(w)
			return p, cur, false
		}
		var ok bool
		p.BeforeID, ok = parseUUIDOrBadRequest(w, saved.ID, "cursor.operation_id")
		if !ok {
			return p, cur, false
		}
		p.Before = saved.At
	}
	return p, cur, true
}

func (h *Handler) readGatewayUsage(w http.ResponseWriter, r *http.Request, a usageAudience, summary bool) {
	setDesktopSessionNoStoreHeaders(w)
	svc, ok := h.requireAIGatewayEnabled(w)
	if !ok {
		return
	}
	if !svc.Config.Metering.Active() {
		writeAIGatewayError(w, http.StatusNotFound, "metering_disabled", "usage metering is not enabled")
		return
	}
	now := svc.CurrentTime()
	f, ok := h.gatewayUsageFilter(w, r, a, now)
	if !ok {
		return
	}
	args := r.URL.Query()
	scope := args.Get("scope")
	if scope == "" {
		scope = "user"
	}
	if scope != "user" && !(a == usageOperator && summary && scope == "upstream") {
		invalidUsageQuery(w)
		return
	}
	result := map[string]any{"version": 1, "as_of": now, "from": f.From, "to": f.To, "scope": scope}
	ctx := r.Context()
	if summary {
		grain := args.Get("grain")
		if grain == "" {
			grain = "day"
		}
		if grain != "day" && grain != "month" && grain != "total" {
			invalidUsageQuery(w)
			return
		}
		req := aimeter.SummaryQuery{Filter: f, Scope: scope, Grain: grain}
		if group := args.Get("group_by"); group != "" {
			req.GroupBy = strings.Split(group, ",")
			if len(req.GroupBy) > 8 {
				invalidUsageQuery(w)
				return
			}
			for _, g := range req.GroupBy {
				switch g {
				case "user_id", "workspace_id", "attribution", "scene", "service_type", "action", "model":
				case "provider":
					if scope != "upstream" {
						invalidUsageQuery(w)
						return
					}
				default:
					invalidUsageQuery(w)
					return
				}
			}
		}
		rows, err := aimeter.Summary(ctx, h.DB, req)
		if errors.Is(err, aimeter.ErrArchivedRange) {
			writeAIGatewayError(w, http.StatusConflict, "usage_archived", "partial days require archived details")
			return
		}
		if err != nil {
			meterUnavailable(w)
			return
		}
		if a == usageSelf {
			// Leaving a workspace must not reveal its identity through old buckets.
			visible := map[string]bool{}
			for i := range rows {
				ws := rows[i].WorkspaceID
				if ws == nil {
					continue
				}
				if _, seen := visible[*ws]; !seen {
					var id pgtype.UUID
					if id.Scan(*ws) != nil {
						meterUnavailable(w)
						return
					}
					_, err := h.Queries.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{WorkspaceID: id, UserID: f.UserID})
					if err != nil && !errors.Is(err, pgx.ErrNoRows) {
						meterUnavailable(w)
						return
					}
					visible[*ws] = err == nil
				}
				if !visible[*ws] {
					rows[i].WorkspaceID = nil
				}
			}
		}
		result["rows"], result["grain"] = rows, grain
	} else {
		p, c, ok := gatewayPage(w, r, f, a == usageOperator)
		if !ok {
			return
		}
		tx, err := h.TxStarter.Begin(ctx)
		if err != nil {
			meterUnavailable(w)
			return
		}
		defer tx.Rollback(ctx)
		if _, err = tx.Exec(ctx, "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"); err != nil {
			meterUnavailable(w)
			return
		}
		items, err := aimeter.Entries(ctx, tx, p)
		if err != nil {
			meterUnavailable(w)
			return
		}
		if p.ID.Valid {
			if len(items) == 0 {
				writeAIGatewayError(w, http.StatusNotFound, "operation_not_found", "usage operation not found")
				return
			}
			writeJSON(w, http.StatusOK, items[0])
			return
		}
		if len(items) == p.Limit {
			items = items[:len(items)-1]
			last := items[len(items)-1]
			c.ID, c.At = last.ID.String(), last.AcceptedAt
			encoded, _ := json.Marshal(c)
			result["next_cursor"] = base64.RawURLEncoding.EncodeToString(encoded)
		}
		days, err := aimeter.ArchivedDays(ctx, tx, f.From, f.To)
		if err != nil {
			meterUnavailable(w)
			return
		}
		result["archived_days"], result["items"] = days, items
	}
	writeJSON(w, http.StatusOK, result)
}

// CorrectGatewayUsage accepts numeric evidence only from a gateway operator.
// A correction never changes delivery or the legacy quota ledger.
func (h *Handler) CorrectGatewayUsage(w http.ResponseWriter, r *http.Request) {
	setDesktopSessionNoStoreHeaders(w)
	actor, svc, ok := h.requireAIGatewayAdmin(w, r)
	if !ok {
		return
	}
	if !svc.Config.Enabled || !svc.Config.Metering.Active() {
		writeAIGatewayError(w, http.StatusNotFound, "metering_disabled", "usage metering is not enabled")
		return
	}
	opID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "usageOperationId"), "operation_id")
	if !ok {
		return
	}
	var body struct {
		SubjectID  string         `json:"subject_id"`
		Expected   *int           `json:"expected_revision"`
		EvidenceID string         `json:"evidence_id"`
		Resolve    string         `json:"resolve_status"`
		Usage      aimeter.Values `json:"usage"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
	dec.DisallowUnknownFields()
	if dec.Decode(&body) != nil || body.Expected == nil || !errors.Is(dec.Decode(new(any)), io.EOF) {
		writeAIGatewayError(w, http.StatusBadRequest, "invalid_evidence", "invalid measurement correction")
		return
	}
	subject, ok := parseUUIDOrBadRequest(w, body.SubjectID, "subject_id")
	if !ok {
		return
	}
	revision, err := h.meterStore().Correct(r.Context(), aimeter.Correction{OperationID: opID, OperatorID: actor, SubjectID: subject, Expected: *body.Expected, EvidenceID: body.EvidenceID, Values: body.Usage, Resolve: body.Resolve})
	switch {
	case errors.Is(err, aimeter.ErrInvalidEvidence):
		writeAIGatewayError(w, http.StatusBadRequest, "invalid_evidence", err.Error())
	case errors.Is(err, aimeter.ErrRevision):
		writeAIGatewayError(w, http.StatusConflict, "revision_conflict", err.Error())
	case errors.Is(err, pgx.ErrNoRows):
		writeAIGatewayError(w, http.StatusNotFound, "operation_not_found", "usage subject not found")
	case err != nil:
		meterUnavailable(w)
	default:
		writeJSON(w, http.StatusOK, map[string]any{"operation_id": opID, "subject_id": subject, "revision": revision})
	}
}
