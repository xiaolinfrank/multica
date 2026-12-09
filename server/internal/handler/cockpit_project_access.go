package handler

import (
	"context"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func cockpitArtifactProjectAccess(ctx context.Context, q *db.Queries, ws, artifact pgtype.UUID, hidden projectaccess.Hidden) error {
	row, err := q.GetCockpitArtifact(ctx, db.GetCockpitArtifactParams{WorkspaceID: ws, ID: artifact})
	if errors.Is(err, pgx.ErrNoRows) {
		return service.ErrCockpitWorkflowNotFound
	}
	if err != nil {
		return err
	}
	if !hidden.CanSeeProject(row.ProjectID) {
		return service.ErrCockpitWorkflowNotFound
	}
	return nil
}

func (h *Handler) requireCockpitArtifactVisible(w http.ResponseWriter, r *http.Request, ws, artifact pgtype.UUID) bool {
	hidden, ok := h.requestHiddenProjects(w, r, uuidToString(ws))
	return ok && !writeCockpitActionError(w, r, cockpitArtifactProjectAccess(r.Context(), h.Queries, ws, artifact, hidden))
}

// CockpitNodeProjectAccess covers the router's node subresources, including
// commands whose handlers resolve the node through a service-specific loader.
func (h *Handler) CockpitNodeProjectAccess(param string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ws, ok := parseUUIDOrBadRequest(w, h.resolveWorkspaceID(r), "workspace id")
			if !ok {
				return
			}
			ref := chi.URLParam(r, param)
			id, err := util.ParseUUID(ref)
			if err != nil {
				board, err := h.Queries.GetCockpitByWorkspace(r.Context(), ws)
				if errors.Is(err, pgx.ErrNoRows) {
					writeError(w, http.StatusNotFound, "cockpit node not found")
					return
				}
				if err != nil {
					writeProjectAccessError(w, r, uuidToString(ws), err)
					return
				}
				node, err := h.Queries.GetCockpitNodeByCode(r.Context(), db.GetCockpitNodeByCodeParams{CockpitID: board.ID, Code: ref})
				if errors.Is(err, pgx.ErrNoRows) {
					writeError(w, http.StatusNotFound, "cockpit node not found")
					return
				}
				if err != nil {
					writeProjectAccessError(w, r, uuidToString(ws), err)
					return
				}
				id = node.ID
			}
			if h.requireCockpitNodeVisible(w, r, ws, id, "cockpit node not found") {
				next.ServeHTTP(w, r)
			}
		})
	}
}

func (h *Handler) requireCockpitNodeVisible(w http.ResponseWriter, r *http.Request, ws, id pgtype.UUID, notFound string) bool {
	hidden, ok := h.requestHiddenProjects(w, r, uuidToString(ws))
	if !ok {
		return false
	}
	rows, err := h.Queries.ListCockpitSurfaceAncestors(r.Context(), db.ListCockpitSurfaceAncestorsParams{WorkspaceID: ws, NodeID: id})
	if err != nil {
		writeProjectAccessError(w, r, uuidToString(ws), err)
		return false
	}
	if len(rows) == 0 {
		writeError(w, http.StatusNotFound, notFound)
		return false
	}
	for _, row := range rows {
		if row.CockpitNode.ProjectID.Valid && !hidden.CanSeeProject(row.CockpitNode.ProjectID) {
			writeError(w, http.StatusNotFound, notFound)
			return false
		}
	}
	return true
}

func (h *Handler) CockpitFinanceProjectAccess(kind string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			workspaceID := h.resolveWorkspaceID(r)
			ws, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace id")
			if !ok {
				return
			}
			id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, kind+"Id"), kind+" id")
			if !ok {
				return
			}
			node, err := h.Queries.GetCockpitFinanceNode(r.Context(), db.GetCockpitFinanceNodeParams{WorkspaceID: ws, ID: id, Kind: kind})
			notFound := kind + " not found"
			if errors.Is(err, pgx.ErrNoRows) {
				writeError(w, http.StatusNotFound, notFound)
				return
			}
			if err != nil {
				writeProjectAccessError(w, r, workspaceID, err)
				return
			}
			if !node.Valid || h.requireCockpitNodeVisible(w, r, ws, node, notFound) {
				next.ServeHTTP(w, r)
			}
		})
	}
}

func (h *Handler) CockpitIssueProjectAccess(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, ok := h.loadIssueForUser(w, r, chi.URLParam(r, "issueId")); ok {
			next.ServeHTTP(w, r)
		}
	})
}

func (h *Handler) ModuleProjectAccess(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		workspaceID := h.resolveWorkspaceID(r)
		ws, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace id")
		if !ok {
			return
		}
		id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "id"), "module id")
		if !ok {
			return
		}
		module, err := h.Queries.GetModuleInWorkspace(r.Context(), db.GetModuleInWorkspaceParams{WorkspaceID: ws, ID: id})
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "module not found")
			return
		}
		if err != nil {
			writeProjectAccessError(w, r, workspaceID, err)
			return
		}
		if h.requireProjectVisible(w, r, workspaceID, module.ProjectID, http.StatusNotFound, "module not found") {
			next.ServeHTTP(w, r)
		}
	})
}

func (h *Handler) requireCockpitChangeVisible(w http.ResponseWriter, r *http.Request, q *db.Queries, cc cockpitContext, change db.CockpitPendingChange) bool {
	ctx := r.Context()
	ws := uuidToString(cc.workspaceID)
	hidden, ok := h.requestHiddenProjects(w, r, ws)
	if !ok || hidden.Empty() {
		return ok
	}
	ancestors, err := q.ListCockpitSurfaceAncestors(ctx, db.ListCockpitSurfaceAncestorsParams{WorkspaceID: cc.workspaceID, NodeID: change.NodeID})
	if err != nil {
		writeProjectAccessError(w, r, ws, err)
		return false
	}
	for _, row := range ancestors {
		if row.CockpitNode.ProjectID.Valid && !hidden.CanSeeProject(row.CockpitNode.ProjectID) {
			writeError(w, http.StatusNotFound, "cockpit change not found")
			return false
		}
	}
	if change.SourceTaskID.Valid {
		task, err := q.GetAgentTaskInWorkspace(ctx, db.GetAgentTaskInWorkspaceParams{WorkspaceID: cc.workspaceID, ID: change.SourceTaskID})
		if err == nil {
			projects, err := projectaccess.TaskProjects(ctx, q, task)
			if err != nil {
				writeProjectAccessError(w, r, ws, err)
				return false
			}
			if !hidden.CanSeeProjects(projects) {
				writeError(w, http.StatusNotFound, "cockpit change not found")
				return false
			}
		} else if !errors.Is(err, pgx.ErrNoRows) {
			writeProjectAccessError(w, r, ws, err)
			return false
		}
	}
	return true
}
