-- name: ResolveWebhookHumanAuthority :one
SELECT actor.tenant_id, actor.id AS actor_id
FROM actors actor
WHERE actor.tenant_id = sqlc.arg(tenant_id)::text
  AND actor.account_id = sqlc.arg(account_id)::text
  AND actor.kind = 'human';

-- name: ValidateWebhookTargetRoom :one
SELECT room.id
FROM rooms room
JOIN active_room_members member
  ON member.room_id = room.id
 AND member.tenant_id = room.tenant_id
 AND member.actor_id = sqlc.arg(owner_actor_id)::text
WHERE room.id = sqlc.arg(room_id)::text
  AND room.tenant_id = sqlc.arg(tenant_id)::text
  AND room.deleted_at IS NULL
  AND room.archived_at IS NULL;

-- name: ValidateWebhookTargetAgent :one
SELECT actor.id
FROM actors actor
JOIN agent_registrations registration
  ON registration.actor_id = actor.id
 AND registration.tenant_id = actor.tenant_id
 AND registration.status = 'active'
WHERE actor.id = sqlc.arg(agent_actor_id)::text
  AND actor.tenant_id = sqlc.arg(tenant_id)::text
  AND actor.kind = 'agent'
  AND (
    sqlc.narg(room_id)::text IS NULL
    OR EXISTS (
      SELECT 1
      FROM active_room_members member
      WHERE member.room_id = sqlc.narg(room_id)::text
        AND member.tenant_id = actor.tenant_id
        AND member.actor_id = actor.id
    )
  );

-- name: CreateWebhookEndpoint :one
INSERT INTO webhook_endpoints (
    id, tenant_id, owner_actor_id, name, target_room_id, target_agent_id,
    adapter, secret_ciphertext, secret_epoch, filters_json, rate_limit_per_hour,
    enabled, created_by_actor_id
) VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(name)::text,
    sqlc.narg(target_room_id)::text,
    sqlc.narg(target_agent_id)::text,
    sqlc.arg(adapter)::text,
    sqlc.arg(secret_ciphertext)::bytea,
    sqlc.arg(secret_epoch)::bigint,
    sqlc.arg(filters_json)::jsonb,
    sqlc.arg(rate_limit_per_hour)::integer,
    sqlc.arg(enabled)::boolean,
    sqlc.arg(created_by_actor_id)::text
)
RETURNING *;

-- name: GetWebhookEndpointByID :one
SELECT *
FROM webhook_endpoints
WHERE id = sqlc.arg(id)::text;

-- name: GetWebhookEndpointForOwner :one
SELECT *
FROM webhook_endpoints
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: LockWebhookEndpointForOwner :one
SELECT *
FROM webhook_endpoints
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
FOR UPDATE;

-- name: ListWebhookEndpointsForOwner :many
SELECT *
FROM webhook_endpoints
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg(list_limit)::integer;

-- name: UpdateWebhookEndpoint :one
UPDATE webhook_endpoints
SET name = sqlc.arg(name)::text,
    target_room_id = sqlc.narg(target_room_id)::text,
    target_agent_id = sqlc.narg(target_agent_id)::text,
    filters_json = sqlc.arg(filters_json)::jsonb,
    rate_limit_per_hour = sqlc.arg(rate_limit_per_hour)::integer,
    enabled = sqlc.arg(enabled)::boolean,
    updated_at = now()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
RETURNING *;

-- name: RotateWebhookEndpointSecret :one
UPDATE webhook_endpoints
SET secret_ciphertext = sqlc.arg(secret_ciphertext)::bytea,
    secret_epoch = secret_epoch + 1,
    updated_at = now()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
RETURNING *;

-- name: DeleteWebhookEndpoint :one
DELETE FROM webhook_endpoints
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
RETURNING id;

-- name: IsWebhookEndpointAuthorized :one
SELECT enabled
FROM webhook_endpoints
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: CountWebhookDeliveriesInWindow :one
SELECT count(*)::bigint
FROM webhook_deliveries
WHERE webhook_id = sqlc.arg(webhook_id)::text
  AND received_at >= sqlc.arg(since)::timestamptz
  AND status NOT IN ('signature_failed', 'disabled', 'rate_limited');

-- name: InsertWebhookDelivery :one
INSERT INTO webhook_deliveries (
    id, webhook_id, tenant_id, owner_actor_id, adapter, event_type,
    subject_key, dedupe_key, status, http_status, payload_summary,
    sanitized_headers, error_code, received_at
) VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(webhook_id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(adapter)::text,
    sqlc.arg(event_type)::text,
    sqlc.arg(subject_key)::text,
    sqlc.arg(dedupe_key)::text,
    sqlc.arg(status)::text,
    sqlc.arg(http_status)::integer,
    sqlc.arg(payload_summary)::jsonb,
    sqlc.arg(sanitized_headers)::jsonb,
    sqlc.arg(error_code)::text,
    sqlc.arg(received_at)::timestamptz
)
RETURNING *;

-- name: ListWebhookDeliveriesForOwner :many
SELECT d.*
FROM webhook_deliveries d
JOIN webhook_endpoints e
  ON e.id = d.webhook_id
 AND e.tenant_id = sqlc.arg(tenant_id)::text
 AND e.owner_actor_id = sqlc.arg(owner_actor_id)::text
WHERE d.webhook_id = sqlc.arg(webhook_id)::text
ORDER BY d.received_at DESC, d.id DESC
LIMIT sqlc.arg(list_limit)::integer;

-- name: LockWebhookReceive :exec
SELECT pg_advisory_xact_lock(
    hashtextextended('webhook-receive:' || sqlc.arg(webhook_id)::text, 0)
);

-- name: UpdateWebhookDeliveryOutcome :exec
UPDATE webhook_deliveries
SET status = sqlc.arg(status)::text,
    http_status = sqlc.arg(http_status)::integer,
    error_code = sqlc.arg(error_code)::text
WHERE id = sqlc.arg(id)::text;

-- name: HasRecentWebhookDeliveryByDedupeKey :one
SELECT EXISTS (
    SELECT 1
    FROM webhook_deliveries
    WHERE webhook_id = sqlc.arg(webhook_id)::text
      AND dedupe_key = sqlc.arg(dedupe_key)::text
      AND received_at >= sqlc.arg(since)::timestamptz
      AND status IN ('accepted', 'routed_subscription', 'routed_proactive', 'routed_room', 'routed_once_wait', 'routed_event_listener')
)::boolean;
