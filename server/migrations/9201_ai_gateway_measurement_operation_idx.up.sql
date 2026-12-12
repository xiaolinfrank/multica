CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ai_gateway_measurement_operation
    ON ai_gateway_measurement (operation_id);
