CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ai_gateway_rollup_workspace
    ON ai_gateway_usage_rollup (workspace_id, grain, period_start) WHERE workspace_id IS NOT NULL;
