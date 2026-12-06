CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ai_gateway_usage_user_created
    ON ai_gateway_usage_log (user_id, created_at DESC);
