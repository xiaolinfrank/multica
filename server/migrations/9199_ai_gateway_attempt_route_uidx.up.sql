CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_ai_gateway_attempt_route
    ON ai_gateway_attempt (operation_id, route_no, part_no, try_no);
