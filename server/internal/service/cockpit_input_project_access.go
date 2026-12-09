package service

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/projectaccess"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// CheckCockpitInputProjectAccess checks objects addressed by member routes before
// their handlers reveal command or object state. Claim routes also check the
// project using the verified Run principal in the service.
func (s *IssueService) CheckCockpitInputProjectAccess(ctx context.Context, p CockpitInputQuery, hidden projectaccess.Hidden) error {
	return checkCockpitInputProjectAccess(ctx, s.Queries, p, hidden)
}

func checkCockpitInputProjectAccess(ctx context.Context, q *db.Queries, p CockpitInputQuery, hidden projectaccess.Hidden) error {
	if p.IssueID.Valid {
		issue, err := q.GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{WorkspaceID: p.WorkspaceID, ID: p.IssueID})
		if errors.Is(err, pgx.ErrNoRows) || err == nil && !hidden.CanSeeProject(issue.ProjectID) {
			return inputError("not_found", "The selected Issue is unavailable in this workspace.")
		}
		if err != nil {
			return err
		}
	}
	if !p.InputID.Valid {
		return nil
	}
	row, err := q.GetCockpitInput(ctx, db.GetCockpitInputParams{WorkspaceID: p.WorkspaceID, ID: p.InputID})
	if errors.Is(err, pgx.ErrNoRows) || err == nil && !hidden.CanSeeProject(row.ProjectID) {
		return inputError("not_found", "The selected input is unavailable in this workspace.")
	}
	if err != nil || hidden.Empty() {
		return err
	}
	for _, id := range []pgtype.UUID{row.OriginIssueID, row.SourceIssueID} {
		if !id.Valid {
			continue
		}
		issue, err := q.GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{WorkspaceID: p.WorkspaceID, ID: id})
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return err
		}
		if !hidden.CanSeeProject(issue.ProjectID) {
			return inputError("not_found", "The selected input is unavailable in this workspace.")
		}
	}
	return nil
}

func inputHiddenProjects(ctx context.Context, q *db.Queries, p CockpitInputRead, a cockpitInputAuthority) (projectaccess.Hidden, error) {
	if p.ActorSource == "human" {
		return projectaccess.ForMember(ctx, q, a.Member)
	}
	return projectaccess.ForPrincipals(ctx, q, p.WorkspaceID, projectaccess.RunPrincipals(a.Run, a.AgentOwnerID)...)
}
