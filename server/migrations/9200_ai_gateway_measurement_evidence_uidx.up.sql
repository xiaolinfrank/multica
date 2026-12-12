CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_ai_gateway_measurement_evidence
    ON ai_gateway_measurement (subject_id, evidence_key);
