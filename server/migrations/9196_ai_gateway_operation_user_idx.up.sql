CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ai_gateway_operation_user
    ON ai_gateway_operation (user_id, accepted_at DESC, id DESC);
