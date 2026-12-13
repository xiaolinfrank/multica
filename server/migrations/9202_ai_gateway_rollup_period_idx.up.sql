CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ai_gateway_rollup_period
    ON ai_gateway_usage_rollup (grain, period_start, scope, user_id);
