CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_workspace_join_request_workspace
    ON workspace_join_request (workspace_id, status, created_at DESC);
