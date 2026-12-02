-- Self-service join requests against discoverable workspaces.
--
-- No foreign keys by repository rule; the handler validates the workspace and
-- applicant, and workspace deletion sweeps the rows (DeleteWorkspace).
-- A partial unique index (9179) allows at most one pending request per
-- (workspace, user) while keeping a history of concluded decisions.
CREATE TABLE IF NOT EXISTS workspace_join_request (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL,
  user_id UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  message TEXT NOT NULL DEFAULT '',
  reviewed_by UUID,
  reviewed_at TIMESTAMPTZ,
  review_note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
