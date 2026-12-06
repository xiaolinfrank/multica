CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ai_gateway_usage_created
    ON ai_gateway_usage_log (created_at DESC);
