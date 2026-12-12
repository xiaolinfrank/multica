CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ai_gateway_operation_workspace
    ON ai_gateway_operation (workspace_id, accepted_at DESC, id DESC) WHERE workspace_id IS NOT NULL;
