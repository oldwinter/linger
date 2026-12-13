-- name: CreateEnterpriseInferenceNode :one
INSERT INTO enterprise_inference_nodes (
    id, org_id, tenant_id, name, endpoint_url, provider_kind,
    api_key_encrypted, models, weight, max_concurrency, status,
    hardware_info_json, created_by_account_id
)
VALUES (
    $1, $2, $3, $4, $5, $6,
    $7, $8, $9, $10, $11,
    $12, $13
)
RETURNING id, org_id, tenant_id, name, endpoint_url, provider_kind,
          api_key_encrypted, models, weight, max_concurrency, status,
          health_status, last_health_check_at, last_latency_ms, last_error,
          hardware_info_json, created_by_account_id, created_at, updated_at;

-- name: GetEnterpriseInferenceNode :one
SELECT id, org_id, tenant_id, name, endpoint_url, provider_kind,
       api_key_encrypted, models, weight, max_concurrency, status,
       health_status, last_health_check_at, last_latency_ms, last_error,
       hardware_info_json, created_by_account_id, created_at, updated_at
FROM enterprise_inference_nodes
WHERE org_id = $1 AND id = $2;

-- name: ListEnterpriseInferenceNodes :many
SELECT id, org_id, tenant_id, name, endpoint_url, provider_kind,
       api_key_encrypted, models, weight, max_concurrency, status,
       health_status, last_health_check_at, last_latency_ms, last_error,
       hardware_info_json, created_by_account_id, created_at, updated_at
FROM enterprise_inference_nodes
WHERE org_id = $1
ORDER BY weight DESC, name ASC, id ASC;

-- name: ListActiveEnterpriseInferenceNodes :many
SELECT id, org_id, tenant_id, name, endpoint_url, provider_kind,
       api_key_encrypted, models, weight, max_concurrency, status,
       health_status, last_health_check_at, last_latency_ms, last_error,
       hardware_info_json, created_by_account_id, created_at, updated_at
FROM enterprise_inference_nodes
WHERE org_id = $1 AND status = 'active' AND health_status <> 'unhealthy'
ORDER BY weight DESC, id ASC;

-- name: UpdateEnterpriseInferenceNode :one
UPDATE enterprise_inference_nodes
SET name = $3,
    endpoint_url = $4,
    provider_kind = $5,
    api_key_encrypted = $6,
    models = $7,
    weight = $8,
    max_concurrency = $9,
    status = $10,
    hardware_info_json = $11,
    updated_at = now()
WHERE org_id = $1 AND id = $2
RETURNING id, org_id, tenant_id, name, endpoint_url, provider_kind,
          api_key_encrypted, models, weight, max_concurrency, status,
          health_status, last_health_check_at, last_latency_ms, last_error,
          hardware_info_json, created_by_account_id, created_at, updated_at;

-- name: UpdateEnterpriseInferenceNodeHealth :execrows
UPDATE enterprise_inference_nodes
SET health_status = $3,
    last_health_check_at = now(),
    last_latency_ms = $4,
    last_error = $5,
    updated_at = now()
WHERE org_id = $1 AND id = $2;

-- name: DeleteEnterpriseInferenceNode :execrows
DELETE FROM enterprise_inference_nodes
WHERE org_id = $1 AND id = $2;

-- name: CountEnterpriseInferenceNodes :one
SELECT COUNT(*)::int AS node_count
FROM enterprise_inference_nodes
WHERE org_id = $1;

-- name: UpsertEnterpriseInferenceQuota :one
INSERT INTO enterprise_inference_quotas (
    id, org_id, tenant_id, scope_type, scope_id,
    daily_token_limit, monthly_token_limit, daily_request_limit,
    max_concurrent_requests, allowed_models, enabled, updated_by_account_id
)
VALUES (
    $1, $2, $3, $4, $5,
    $6, $7, $8,
    $9, $10, $11, $12
)
ON CONFLICT (org_id, scope_type, scope_id) DO UPDATE SET
    daily_token_limit = EXCLUDED.daily_token_limit,
    monthly_token_limit = EXCLUDED.monthly_token_limit,
    daily_request_limit = EXCLUDED.daily_request_limit,
    max_concurrent_requests = EXCLUDED.max_concurrent_requests,
    allowed_models = EXCLUDED.allowed_models,
    enabled = EXCLUDED.enabled,
    updated_by_account_id = EXCLUDED.updated_by_account_id,
    updated_at = now()
RETURNING id, org_id, tenant_id, scope_type, scope_id,
          daily_token_limit, monthly_token_limit, daily_request_limit,
          max_concurrent_requests, allowed_models, enabled,
          updated_by_account_id, created_at, updated_at;

-- name: GetEnterpriseInferenceQuota :one
SELECT id, org_id, tenant_id, scope_type, scope_id,
       daily_token_limit, monthly_token_limit, daily_request_limit,
       max_concurrent_requests, allowed_models, enabled,
       updated_by_account_id, created_at, updated_at
FROM enterprise_inference_quotas
WHERE org_id = $1 AND scope_type = $2 AND scope_id = $3;

-- name: ListEnterpriseInferenceQuotas :many
SELECT id, org_id, tenant_id, scope_type, scope_id,
       daily_token_limit, monthly_token_limit, daily_request_limit,
       max_concurrent_requests, allowed_models, enabled,
       updated_by_account_id, created_at, updated_at
FROM enterprise_inference_quotas
WHERE org_id = $1
ORDER BY scope_type ASC, scope_id ASC;

-- name: DeleteEnterpriseInferenceQuota :execrows
DELETE FROM enterprise_inference_quotas
WHERE org_id = $1 AND id = $2;

-- name: CreateEnterpriseInferenceToken :one
INSERT INTO enterprise_inference_tokens (
    id, org_id, tenant_id, account_id, label, token_prefix, token_hash,
    allowed_models, expires_at, created_by_account_id
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
RETURNING id, org_id, tenant_id, account_id, label, token_prefix,
          allowed_models, expires_at, last_used_at, revoked_at,
          revoked_by_account_id, revoked_reason, created_by_account_id, created_at;

-- name: GetEnterpriseInferenceTokenByHash :one
SELECT id, org_id, tenant_id, account_id, label, token_prefix,
       allowed_models, expires_at, last_used_at, revoked_at,
       revoked_by_account_id, revoked_reason, created_by_account_id, created_at
FROM enterprise_inference_tokens
WHERE token_hash = $1 AND revoked_at IS NULL
  AND (expires_at IS NULL OR expires_at > now());

-- name: GetEnterpriseInferenceTokenByID :one
SELECT id, org_id, tenant_id, account_id, label, token_prefix,
       allowed_models, expires_at, last_used_at, revoked_at,
       revoked_by_account_id, revoked_reason, created_by_account_id, created_at
FROM enterprise_inference_tokens
WHERE org_id = $1 AND id = $2;

-- name: ListEnterpriseInferenceTokens :many
SELECT id, org_id, tenant_id, account_id, label, token_prefix,
       allowed_models, expires_at, last_used_at, revoked_at,
       revoked_by_account_id, revoked_reason, created_by_account_id, created_at
FROM enterprise_inference_tokens
WHERE org_id = sqlc.arg(org_id)
  AND (sqlc.arg(account_id_filter)::text = '' OR account_id = sqlc.arg(account_id_filter)::text)
ORDER BY created_at DESC, id DESC;

-- name: TouchEnterpriseInferenceTokenUsed :exec
UPDATE enterprise_inference_tokens
SET last_used_at = now()
WHERE id = $1 AND revoked_at IS NULL;

-- name: RevokeEnterpriseInferenceToken :execrows
UPDATE enterprise_inference_tokens
SET revoked_at = COALESCE(revoked_at, now()),
    revoked_by_account_id = CASE WHEN revoked_at IS NULL THEN $3 ELSE revoked_by_account_id END,
    revoked_reason = CASE WHEN revoked_at IS NULL THEN $4 ELSE revoked_reason END
WHERE org_id = $1 AND id = $2 AND revoked_at IS NULL;

-- name: RevokeAccountEnterpriseInferenceTokens :execrows
UPDATE enterprise_inference_tokens
SET revoked_at = COALESCE(revoked_at, now()),
    revoked_by_account_id = CASE WHEN revoked_at IS NULL THEN $3 ELSE revoked_by_account_id END,
    revoked_reason = CASE WHEN revoked_at IS NULL THEN $4 ELSE revoked_reason END
WHERE org_id = $1 AND account_id = $2 AND revoked_at IS NULL;

-- name: AddEnterpriseInferenceUsageDaily :one
INSERT INTO enterprise_inference_usage_daily (
    org_id, tenant_id, usage_date, account_id, node_id, model,
    request_count, error_count, prompt_tokens, completion_tokens, total_tokens, total_latency_ms
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
ON CONFLICT (org_id, usage_date, account_id, node_id, model) DO UPDATE SET
    request_count = enterprise_inference_usage_daily.request_count + EXCLUDED.request_count,
    error_count = enterprise_inference_usage_daily.error_count + EXCLUDED.error_count,
    prompt_tokens = enterprise_inference_usage_daily.prompt_tokens + EXCLUDED.prompt_tokens,
    completion_tokens = enterprise_inference_usage_daily.completion_tokens + EXCLUDED.completion_tokens,
    total_tokens = enterprise_inference_usage_daily.total_tokens + EXCLUDED.total_tokens,
    total_latency_ms = enterprise_inference_usage_daily.total_latency_ms + EXCLUDED.total_latency_ms,
    updated_at = now()
RETURNING org_id, tenant_id, usage_date, account_id, node_id, model,
          request_count, error_count, prompt_tokens, completion_tokens, total_tokens,
          total_latency_ms, updated_at;

-- name: GetEnterpriseInferenceUsageDailyForAccount :one
SELECT COALESCE(SUM(request_count), 0)::bigint AS request_count,
       COALESCE(SUM(error_count), 0)::bigint AS error_count,
       COALESCE(SUM(prompt_tokens), 0)::bigint AS prompt_tokens,
       COALESCE(SUM(completion_tokens), 0)::bigint AS completion_tokens,
       COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens
FROM enterprise_inference_usage_daily
WHERE org_id = $1 AND account_id = $2 AND usage_date = $3;

-- name: GetEnterpriseInferenceUsageRangeForAccount :one
SELECT COALESCE(SUM(request_count), 0)::bigint AS request_count,
       COALESCE(SUM(error_count), 0)::bigint AS error_count,
       COALESCE(SUM(prompt_tokens), 0)::bigint AS prompt_tokens,
       COALESCE(SUM(completion_tokens), 0)::bigint AS completion_tokens,
       COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens
FROM enterprise_inference_usage_daily
WHERE org_id = $1 AND account_id = $2 AND usage_date >= $3 AND usage_date <= $4;

-- name: ListEnterpriseInferenceUsageDaily :many
SELECT org_id, tenant_id, usage_date, account_id, node_id, model,
       request_count, error_count, prompt_tokens, completion_tokens, total_tokens,
       total_latency_ms, updated_at
FROM enterprise_inference_usage_daily
WHERE org_id = sqlc.arg(org_id)
  AND usage_date >= sqlc.arg(from_date)::date
  AND usage_date <= sqlc.arg(to_date)::date
  AND (sqlc.arg(account_id_filter)::text = '' OR account_id = sqlc.arg(account_id_filter)::text)
  AND (sqlc.arg(node_id_filter)::text = '' OR node_id = sqlc.arg(node_id_filter)::text)
  AND (sqlc.arg(model_filter)::text = '' OR model = sqlc.arg(model_filter)::text)
ORDER BY usage_date DESC, account_id ASC, model ASC
LIMIT sqlc.arg(page_limit)::int;
