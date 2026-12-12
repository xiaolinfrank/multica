-- Requests count user actions. Attempts count provider dispatches, including
-- discarded routes. Measurements are immutable, complete versions of either.
CREATE TABLE IF NOT EXISTS ai_gateway_operation (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL,
    workspace_id UUID,
    attribution TEXT NOT NULL,
    scene TEXT NOT NULL,
    service_type TEXT NOT NULL CHECK (service_type IN ('llm','embedding','search','image')),
    action TEXT NOT NULL,
    requested_model TEXT NOT NULL DEFAULT '',
    requested_spec JSONB,
    key_digest BYTEA,
    payload_digest BYTEA,
    accepted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at TIMESTAMPTZ,
    status TEXT NOT NULL DEFAULT 'in_progress'
        CHECK (status IN ('in_progress','completed','failed','interrupted','unknown')),
    delivery TEXT NOT NULL DEFAULT 'not_started'
        CHECK (delivery IN ('not_started','complete','interrupted','unknown')),
    status_code INTEGER,
    selected_route INTEGER,
    model TEXT NOT NULL DEFAULT '',
    legacy_log_id UUID,
    CHECK ((key_digest IS NULL) = (payload_digest IS NULL))
);

CREATE TABLE IF NOT EXISTS ai_gateway_attempt (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    operation_id UUID NOT NULL,
    route_no INTEGER NOT NULL,
    part_no INTEGER NOT NULL,
    try_no INTEGER NOT NULL DEFAULT 1,
    provider TEXT NOT NULL,
    protocol TEXT NOT NULL,
    routed_model TEXT NOT NULL DEFAULT '',
    spec JSONB,
    started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at TIMESTAMPTZ,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','completed','failed','interrupted','unknown','not_sent')),
    status_code INTEGER,
    model TEXT NOT NULL DEFAULT '',
    latency_ms INTEGER,
    receipt_digest BYTEA
);

CREATE TABLE IF NOT EXISTS ai_gateway_measurement (
    operation_id UUID NOT NULL,
    subject_id UUID NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    evidence_key BYTEA NOT NULL,
    quality TEXT NOT NULL CHECK (quality IN ('reported','derived','missing','partial','conflict','unavailable')),
    reason TEXT NOT NULL,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    operator_id UUID,
    schema_version SMALLINT NOT NULL DEFAULT 1,
    input_tokens BIGINT CHECK (input_tokens >= 0),
    output_tokens BIGINT CHECK (output_tokens >= 0),
    total_tokens BIGINT CHECK (total_tokens >= 0),
    cache_read_tokens BIGINT CHECK (cache_read_tokens >= 0),
    cache_write_tokens BIGINT CHECK (cache_write_tokens >= 0),
    reasoning_tokens BIGINT CHECK (reasoning_tokens >= 0),
    search_calls BIGINT CHECK (search_calls >= 0),
    result_count BIGINT CHECK (result_count >= 0),
    tool_search_calls BIGINT CHECK (tool_search_calls >= 0),
    image_calls BIGINT CHECK (image_calls >= 0),
    requested_images BIGINT CHECK (requested_images >= 0),
    generated_images BIGINT CHECK (generated_images >= 0),
    returned_images BIGINT CHECK (returned_images >= 0),
    provider_unit TEXT,
    provider_amount NUMERIC CHECK (provider_amount >= 0 AND provider_amount < 'Infinity'::numeric),
    CHECK ((provider_unit IS NULL) = (provider_amount IS NULL)),
    PRIMARY KEY (subject_id, revision)
);

-- Day and month totals are projections. Never combine different grains or
-- count legacy and request measurements together.
CREATE TABLE IF NOT EXISTS ai_gateway_usage_rollup (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    grain TEXT NOT NULL CHECK (grain IN ('day','month')),
    period_start DATE NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('user','upstream','legacy')),
    user_id UUID NOT NULL,
    workspace_id UUID,
    attribution TEXT NOT NULL,
    scene TEXT NOT NULL,
    service_type TEXT NOT NULL,
    action TEXT NOT NULL,
    model TEXT NOT NULL,
    provider TEXT NOT NULL,
    request_count BIGINT NOT NULL,
    completed_count BIGINT NOT NULL,
    failed_count BIGINT NOT NULL,
    interrupted_count BIGINT NOT NULL,
    pending_count BIGINT NOT NULL,
    last_used_at TIMESTAMPTZ NOT NULL,
    input_tokens BIGINT CHECK (input_tokens >= 0),
    output_tokens BIGINT CHECK (output_tokens >= 0),
    total_tokens BIGINT CHECK (total_tokens >= 0),
    cache_read_tokens BIGINT CHECK (cache_read_tokens >= 0),
    cache_write_tokens BIGINT CHECK (cache_write_tokens >= 0),
    reasoning_tokens BIGINT CHECK (reasoning_tokens >= 0),
    search_calls BIGINT CHECK (search_calls >= 0),
    result_count BIGINT CHECK (result_count >= 0),
    tool_search_calls BIGINT CHECK (tool_search_calls >= 0),
    image_calls BIGINT CHECK (image_calls >= 0),
    requested_images BIGINT CHECK (requested_images >= 0),
    generated_images BIGINT CHECK (generated_images >= 0),
    returned_images BIGINT CHECK (returned_images >= 0),
    provider_unit TEXT,
    provider_amount NUMERIC
);

-- A day is replaced transactionally with its projections. A verified archive
-- also records its content hash and per-table record counts.
CREATE TABLE IF NOT EXISTS ai_gateway_usage_day (
    utc_day DATE PRIMARY KEY,
    rolled_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    dirty BOOLEAN NOT NULL DEFAULT false,
    archive_digest BYTEA,
    archived_at TIMESTAMPTZ,
    archive_counts JSONB,
    CHECK ((archived_at IS NULL) = (archive_digest IS NULL))
);
