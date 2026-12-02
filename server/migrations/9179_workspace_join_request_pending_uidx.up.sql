CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_workspace_join_request_unique_pending
    ON workspace_join_request (workspace_id, user_id)
    WHERE status = 'pending';
