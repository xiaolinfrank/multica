-- name: GetAIGatewayUserPolicy :one
SELECT * FROM ai_gateway_user_policy
WHERE user_id = $1;

-- name: UpsertAIGatewayUserPolicy :one
INSERT INTO ai_gateway_user_policy (
    user_id,
    enabled,
    daily_token_limit,
    daily_search_limit,
    allowed_models,
    note,
    updated_by
)
VALUES ($1, $2, $3, $4, $5, $6, $7)
ON CONFLICT (user_id) DO UPDATE SET
    enabled = EXCLUDED.enabled,
    daily_token_limit = EXCLUDED.daily_token_limit,
    daily_search_limit = EXCLUDED.daily_search_limit,
    allowed_models = EXCLUDED.allowed_models,
    note = EXCLUDED.note,
    updated_by = EXCLUDED.updated_by,
    updated_at = now()
RETURNING *;

-- name: ListAIGatewayUserPolicies :many
SELECT
    p.user_id,
    COALESCE(u.email, '')::text AS user_email,
    COALESCE(u.name, '')::text AS user_name,
    p.enabled,
    p.daily_token_limit,
    p.daily_search_limit,
    p.allowed_models,
    p.note,
    p.updated_by,
    p.created_at,
    p.updated_at
FROM ai_gateway_user_policy p
LEFT JOIN "user" u ON u.id = p.user_id
ORDER BY p.updated_at DESC, p.user_id ASC;

-- name: InsertAIGatewayUsageLog :one
INSERT INTO ai_gateway_usage_log (
    user_id,
    service_type,
    model,
    prompt_tokens,
    completion_tokens,
    total_tokens,
    search_count,
    status_code,
    latency_ms,
    audio_ms,
    text_chars
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
RETURNING *;

-- name: SumAIGatewayUserASRAudioMsSince :one
SELECT COALESCE(SUM(audio_ms), 0)::bigint AS audio_ms
FROM ai_gateway_usage_log
WHERE user_id = $1
  AND created_at >= $2
  AND service_type = 'asr';

-- name: SumAIGatewayUserTTSCharsSince :one
SELECT COALESCE(SUM(text_chars), 0)::bigint AS text_chars
FROM ai_gateway_usage_log
WHERE user_id = $1
  AND created_at >= $2
  AND service_type = 'tts';

-- name: SumAIGatewayUserUsageSince :one
SELECT
    COALESCE(SUM(prompt_tokens), 0)::bigint AS prompt_tokens,
    COALESCE(SUM(completion_tokens), 0)::bigint AS completion_tokens,
    COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
    COALESCE(SUM(search_count), 0)::bigint AS search_count,
    COUNT(*)::bigint AS request_count
FROM ai_gateway_usage_log
WHERE user_id = $1
  AND created_at >= $2;

-- name: AggregateAIGatewayUserUsageByModelSince :many
SELECT
    service_type,
    model,
    COALESCE(SUM(prompt_tokens), 0)::bigint AS prompt_tokens,
    COALESCE(SUM(completion_tokens), 0)::bigint AS completion_tokens,
    COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
    COALESCE(SUM(search_count), 0)::bigint AS search_count,
    COUNT(*)::bigint AS request_count
FROM ai_gateway_usage_log
WHERE user_id = $1
  AND created_at >= $2
GROUP BY service_type, model
ORDER BY total_tokens DESC, search_count DESC, service_type ASC, model ASC;

-- name: ListAIGatewayAdminUsageSummarySince :many
SELECT
    l.user_id,
    COALESCE(u.email, '')::text AS user_email,
    COALESCE(u.name, '')::text AS user_name,
    COALESCE(SUM(l.prompt_tokens), 0)::bigint AS prompt_tokens,
    COALESCE(SUM(l.completion_tokens), 0)::bigint AS completion_tokens,
    COALESCE(SUM(l.total_tokens), 0)::bigint AS total_tokens,
    COALESCE(SUM(l.search_count), 0)::bigint AS search_count,
    COUNT(*)::bigint AS request_count,
    MAX(l.created_at)::timestamptz AS last_used_at
FROM ai_gateway_usage_log l
LEFT JOIN "user" u ON u.id = l.user_id
WHERE l.created_at >= $1
GROUP BY l.user_id, u.email, u.name
ORDER BY total_tokens DESC, search_count DESC, l.user_id ASC;
