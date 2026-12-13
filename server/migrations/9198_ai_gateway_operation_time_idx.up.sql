CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ai_gateway_operation_time
    ON ai_gateway_operation (accepted_at, id);
