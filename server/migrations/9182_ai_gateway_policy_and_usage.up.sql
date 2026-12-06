CREATE TABLE IF NOT EXISTS ai_gateway_user_policy (
    user_id UUID PRIMARY KEY,
    enabled BOOLEAN NOT NULL DEFAULT true,
    daily_token_limit BIGINT,
    daily_search_limit INTEGER,
    allowed_models TEXT[],
    note TEXT NOT NULL DEFAULT '',
    updated_by UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ai_gateway_usage_log (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL,
    service_type TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    prompt_tokens BIGINT NOT NULL DEFAULT 0,
    completion_tokens BIGINT NOT NULL DEFAULT 0,
    total_tokens BIGINT NOT NULL DEFAULT 0,
    search_count INTEGER NOT NULL DEFAULT 0,
    status_code INTEGER NOT NULL,
    latency_ms INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
