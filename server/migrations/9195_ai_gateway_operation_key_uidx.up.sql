CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_ai_gateway_operation_key
    ON ai_gateway_operation (user_id, key_digest) WHERE key_digest IS NOT NULL;
