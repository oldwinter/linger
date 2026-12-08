-- name: ClearExpiredSubscriptionAccountCooldowns :exec
UPDATE local_computer_subscription_accounts
SET status='ready',
    cooldown_until=NULL,
    last_error='',
    updated_at=clock_timestamp()
WHERE computer_id=sqlc.arg(computer_id)::text
  AND enabled=true
  AND status='rate_limited'
  AND cooldown_until IS NOT NULL
  AND cooldown_until<=sqlc.arg(now_at)::timestamptz;

-- name: ListLocalComputerSubscriptionAccounts :many
SELECT *
FROM local_computer_subscription_accounts
WHERE computer_id=sqlc.arg(computer_id)::text
  AND (sqlc.arg(runtime_filter)::text='' OR runtime=sqlc.arg(runtime_filter)::text)
ORDER BY runtime ASC, priority ASC, created_at ASC, id ASC;

-- name: GetLocalComputerSubscriptionAccount :one
SELECT *
FROM local_computer_subscription_accounts
WHERE id=sqlc.arg(id)::text
  AND computer_id=sqlc.arg(computer_id)::text;

-- name: CountLocalComputerSubscriptionAccounts :one
SELECT count(*)::bigint
FROM local_computer_subscription_accounts
WHERE computer_id=sqlc.arg(computer_id)::text;

-- name: MaxSubscriptionAccountPriorityForRuntime :one
SELECT COALESCE(MAX(priority), 0)::int
FROM local_computer_subscription_accounts
WHERE computer_id=sqlc.arg(computer_id)::text
  AND runtime=sqlc.arg(runtime)::text;

-- name: CreateLocalComputerSubscriptionAccount :one
INSERT INTO local_computer_subscription_accounts (
    id, computer_id, tenant_id, owner_actor_id, runtime, label,
    home_dir, config_ref, priority, enabled, status
) VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(computer_id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(runtime)::text,
    sqlc.arg(label)::text,
    sqlc.arg(home_dir)::text,
    sqlc.arg(config_ref)::text,
    sqlc.arg(priority)::int,
    sqlc.arg(enabled)::boolean,
    sqlc.arg(status)::text
)
RETURNING *;

-- name: UpdateLocalComputerSubscriptionAccount :one
UPDATE local_computer_subscription_accounts
SET label=sqlc.arg(label)::text,
    home_dir=sqlc.arg(home_dir)::text,
    config_ref=sqlc.arg(config_ref)::text,
    priority=sqlc.arg(priority)::int,
    enabled=sqlc.arg(enabled)::boolean,
    status=sqlc.arg(status)::text,
    cooldown_until=sqlc.narg(cooldown_until)::timestamptz,
    updated_at=clock_timestamp()
WHERE id=sqlc.arg(id)::text
  AND computer_id=sqlc.arg(computer_id)::text
RETURNING *;

-- name: DeleteLocalComputerSubscriptionAccount :execrows
DELETE FROM local_computer_subscription_accounts
WHERE id=sqlc.arg(id)::text
  AND computer_id=sqlc.arg(computer_id)::text;

-- name: ResetLocalComputerSubscriptionAccountCooldown :one
UPDATE local_computer_subscription_accounts
SET status=CASE WHEN enabled THEN 'ready' ELSE 'disabled' END,
    cooldown_until=NULL,
    bucket_cooldowns='{}'::jsonb,
    last_error='',
    updated_at=clock_timestamp()
WHERE id=sqlc.arg(id)::text
  AND computer_id=sqlc.arg(computer_id)::text
RETURNING *;

-- name: MarkLocalComputerSubscriptionAccountRateLimited :one
UPDATE local_computer_subscription_accounts
SET status='rate_limited',
    cooldown_until=sqlc.arg(cooldown_until)::timestamptz,
    window_reset_at=sqlc.arg(cooldown_until)::timestamptz,
    last_error=sqlc.arg(last_error)::text,
    updated_at=clock_timestamp()
WHERE id=sqlc.arg(id)::text
  AND computer_id=sqlc.arg(computer_id)::text
RETURNING *;

-- name: RecordLocalComputerSubscriptionAccountUsage :one
UPDATE local_computer_subscription_accounts
SET input_tokens=input_tokens+sqlc.arg(input_tokens)::bigint,
    output_tokens=output_tokens+sqlc.arg(output_tokens)::bigint,
    cache_read_tokens=cache_read_tokens+sqlc.arg(cache_read_tokens)::bigint,
    requests_count=requests_count+sqlc.arg(requests_count)::bigint,
    usage_updated_at=clock_timestamp(),
    updated_at=clock_timestamp()
WHERE id=sqlc.arg(id)::text
  AND computer_id=sqlc.arg(computer_id)::text
RETURNING *;

-- name: ListQuotaWaitingWorkItemIDsForTenant :many
SELECT id
FROM work_items
WHERE tenant_id=sqlc.arg(tenant_id)::text
  AND state='waiting'
  AND wake_source='quota_reset'
  AND task_execution_status='idle'
  AND archived_at IS NULL
ORDER BY updated_at ASC, id ASC
LIMIT 100;
