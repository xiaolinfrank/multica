CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_workspace_join_request_user
    ON workspace_join_request (user_id, created_at DESC);
