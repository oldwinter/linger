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
    enabled, managed, created_by_actor_id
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
    sqlc.arg(managed)::boolean,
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
  AND managed = false
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg(list_limit)::integer;

-- name: EnableManagedWebhookEndpoint :one
UPDATE webhook_endpoints
SET enabled = true,
    updated_at = now()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND managed = true
RETURNING *;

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
  AND NOT EXISTS (
      SELECT 1
      FROM managed_oauth_webhook_provisions p
      WHERE p.webhook_endpoint_id = webhook_endpoints.id
        AND p.status IN ('in_flight', 'uncertain')
  )
  AND (
      managed = false
      OR EXISTS (
          SELECT 1
          FROM managed_oauth_webhooks m
          WHERE m.webhook_endpoint_id = webhook_endpoints.id
      )
  )
RETURNING id;

-- name: IsWebhookEndpointAuthorized :one
SELECT (
    e.enabled
    AND (
        NOT e.managed
        OR EXISTS (
            SELECT 1
            FROM managed_oauth_webhooks m
            JOIN external_connections c
              ON c.id = m.external_connection_id
             AND c.status = 'active'
             AND c.revision = m.connection_revision
            WHERE m.webhook_endpoint_id = e.id
              AND m.tenant_id = e.tenant_id
              AND m.owner_actor_id = e.owner_actor_id
              AND m.status = 'active'
        )
    )
)::boolean
FROM webhook_endpoints e
WHERE e.id = sqlc.arg(id)::text
  AND e.tenant_id = sqlc.arg(tenant_id)::text
  AND e.owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: LockWebhookEndpointAuthorizedForShare :one
-- Verifies endpoint authorization while holding FOR SHARE on webhook_endpoints
-- so concurrent Disconnect/Delete settlement (which takes FOR UPDATE before
-- scanning wakes and running routine_runs) never misses an uncommitted Run or
-- deletes the endpoint out from under an in-flight routing transaction.
SELECT (
    e.enabled
    AND (
        NOT e.managed
        OR EXISTS (
            SELECT 1
            FROM managed_oauth_webhooks m
            JOIN external_connections c
              ON c.id = m.external_connection_id
             AND c.status = 'active'
             AND c.revision = m.connection_revision
            WHERE m.webhook_endpoint_id = e.id
              AND m.tenant_id = e.tenant_id
              AND m.owner_actor_id = e.owner_actor_id
              AND m.status = 'active'
        )
    )
)::boolean
FROM webhook_endpoints e
WHERE e.id = sqlc.arg(id)::text
  AND e.tenant_id = sqlc.arg(tenant_id)::text
  AND e.owner_actor_id = sqlc.arg(owner_actor_id)::text
FOR SHARE OF e;

-- name: LockWebhookEndpointForDeliveryShare :one
-- Verifies endpoint authorization and returns its routing target columns while
-- holding FOR SHARE on webhook_endpoints so both direct-Room and proactive
-- delivery paths fail closed if the endpoint was concurrently deleted,
-- disabled, disconnected, or retargeted after inbound admission.
SELECT (
    e.enabled
    AND (
        NOT e.managed
        OR EXISTS (
            SELECT 1
            FROM managed_oauth_webhooks m
            JOIN external_connections c
              ON c.id = m.external_connection_id
             AND c.status = 'active'
             AND c.revision = m.connection_revision
            WHERE m.webhook_endpoint_id = e.id
              AND m.tenant_id = e.tenant_id
              AND m.owner_actor_id = e.owner_actor_id
              AND m.status = 'active'
        )
    )
)::boolean AS authorized,
e.target_room_id,
e.target_agent_id
FROM webhook_endpoints e
WHERE e.id = sqlc.arg(id)::text
  AND e.tenant_id = sqlc.arg(tenant_id)::text
  AND e.owner_actor_id = sqlc.arg(owner_actor_id)::text
FOR SHARE OF e;

-- name: LockWebhookEndpointsForUpdate :many
SELECT id
FROM webhook_endpoints
WHERE id = ANY(sqlc.arg(ids)::text[])
ORDER BY id ASC
FOR UPDATE;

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

-- name: LockManagedOAuthWebhookScope :exec
SELECT pg_advisory_xact_lock(
    hashtextextended(
        'managed-oauth-webhook:' || sqlc.arg(tenant_id)::text || ':' ||
        sqlc.arg(owner_actor_id)::text || ':' ||
        lower(sqlc.arg(provider)::text) || ':' ||
        lower(sqlc.arg(target_scope)::text),
        0
    )
);

-- name: LockExternalConnectionForOAuthProvision :one
SELECT conn.id,
       conn.account_id,
       conn.provider,
       conn.upstream_connection_id,
       conn.status,
       conn.revision
FROM external_connections conn
JOIN actors owner_actor
  ON owner_actor.account_id = conn.account_id
 AND owner_actor.id = sqlc.arg(owner_actor_id)::text
 AND owner_actor.tenant_id = sqlc.arg(tenant_id)::text
 AND owner_actor.kind = 'human'
WHERE conn.id = sqlc.arg(connection_id)::text
FOR UPDATE OF conn;

-- name: GetActiveManagedOAuthWebhook :one
SELECT m.id,
       m.tenant_id,
       m.owner_actor_id,
       m.external_connection_id,
       m.connection_revision,
       m.webhook_endpoint_id,
       m.provider,
       m.target_scope,
       m.remote_webhook_id,
       m.status,
       m.created_at,
       m.updated_at
FROM managed_oauth_webhooks m
JOIN webhook_endpoints e
  ON e.id = m.webhook_endpoint_id
 AND e.tenant_id = m.tenant_id
 AND e.owner_actor_id = m.owner_actor_id
 AND e.enabled = true
 AND e.managed = true
JOIN external_connections c
  ON c.id = m.external_connection_id
 AND c.status = 'active'
 AND c.revision = m.connection_revision
WHERE m.tenant_id = sqlc.arg(tenant_id)::text
  AND m.owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND m.external_connection_id = sqlc.arg(external_connection_id)::text
  AND m.provider = lower(sqlc.arg(provider)::text)
  AND lower(m.target_scope) = lower(sqlc.arg(target_scope)::text)
  AND m.status = 'active'
LIMIT 1;

-- name: UpsertManagedOAuthWebhook :one
INSERT INTO managed_oauth_webhooks (
    id, tenant_id, owner_actor_id, external_connection_id, connection_revision,
    webhook_endpoint_id, provider, target_scope, remote_webhook_id, status
) VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(external_connection_id)::text,
    sqlc.arg(connection_revision)::bigint,
    sqlc.arg(webhook_endpoint_id)::text,
    lower(sqlc.arg(provider)::text),
    lower(sqlc.arg(target_scope)::text),
    sqlc.arg(remote_webhook_id)::text,
    'active'
)
ON CONFLICT (tenant_id, owner_actor_id, external_connection_id, provider, target_scope)
DO UPDATE SET
    connection_revision = EXCLUDED.connection_revision,
    webhook_endpoint_id = EXCLUDED.webhook_endpoint_id,
    remote_webhook_id = EXCLUDED.remote_webhook_id,
    status = 'active',
    updated_at = clock_timestamp()
RETURNING *;

-- name: GetManagedOAuthWebhookByEndpoint :one
SELECT m.id,
       m.tenant_id,
       m.owner_actor_id,
       m.external_connection_id,
       m.connection_revision,
       m.webhook_endpoint_id,
       m.provider,
       m.target_scope,
       m.remote_webhook_id,
       m.status,
       coalesce(c.upstream_connection_id, '')::text AS upstream_connection_id
FROM managed_oauth_webhooks m
LEFT JOIN external_connections c
  ON c.id = m.external_connection_id
 AND c.status <> 'revoked'
WHERE m.webhook_endpoint_id = sqlc.arg(webhook_endpoint_id)::text
  AND m.tenant_id = sqlc.arg(tenant_id)::text
  AND m.owner_actor_id = sqlc.arg(owner_actor_id)::text
LIMIT 1;

-- name: ListManagedOAuthWebhooksByConnection :many
SELECT m.id,
       m.tenant_id,
       m.owner_actor_id,
       m.external_connection_id,
       m.connection_revision,
       m.webhook_endpoint_id,
       m.provider,
       m.target_scope,
       m.remote_webhook_id,
       m.status,
       coalesce(c.upstream_connection_id, '')::text AS upstream_connection_id
FROM managed_oauth_webhooks m
LEFT JOIN external_connections c
  ON c.id = m.external_connection_id
WHERE m.external_connection_id = sqlc.arg(external_connection_id)::text
ORDER BY m.webhook_endpoint_id ASC, m.id ASC;

-- name: InsertManagedOAuthWebhookCleanup :one
INSERT INTO managed_oauth_webhook_cleanups (
    id, tenant_id, owner_actor_id, external_connection_id,
    upstream_connection_id, provider, target_scope, remote_webhook_id, status
) VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.narg(external_connection_id)::text,
    sqlc.arg(upstream_connection_id)::text,
    lower(sqlc.arg(provider)::text),
    lower(sqlc.arg(target_scope)::text),
    sqlc.arg(remote_webhook_id)::text,
    'pending'
)
RETURNING *;

-- name: GetManagedOAuthWebhookCleanupForUpdate :one
SELECT *
FROM managed_oauth_webhook_cleanups
WHERE id = sqlc.arg(id)::text
FOR UPDATE;

-- name: ListPendingManagedOAuthWebhookCleanupsByConnection :many
-- Lists all uncompleted (pending or failed) managed OAuth webhook cleanups for
-- an upstream connection so Disconnect/Reauth cleanup never revokes OAuth
-- credentials while a known remote hook remains unconfirmed.
SELECT *
FROM managed_oauth_webhook_cleanups
WHERE status IN ('pending', 'failed')
  AND upstream_connection_id = sqlc.arg(upstream_connection_id)::text
ORDER BY created_at ASC, id ASC;

-- name: InsertManagedOAuthWebhookProvision :one
INSERT INTO managed_oauth_webhook_provisions (
    id, tenant_id, owner_actor_id, external_connection_id, connection_revision,
    upstream_connection_id, webhook_endpoint_id, provider, target_scope,
    callback_url, status, expires_at
) VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(external_connection_id)::text,
    sqlc.arg(connection_revision)::bigint,
    sqlc.arg(upstream_connection_id)::text,
    sqlc.arg(webhook_endpoint_id)::text,
    lower(sqlc.arg(provider)::text),
    lower(sqlc.arg(target_scope)::text),
    sqlc.arg(callback_url)::text,
    'in_flight',
    sqlc.arg(expires_at)::timestamptz
)
RETURNING *;

-- name: UpdateManagedOAuthWebhookProvisionStatus :exec
UPDATE managed_oauth_webhook_provisions
SET status = sqlc.arg(status)::text,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text;

-- name: LockManagedOAuthWebhookProvisionForUpdate :one
SELECT *
FROM managed_oauth_webhook_provisions
WHERE id = sqlc.arg(id)::text
FOR UPDATE;

-- name: HasInflightManagedOAuthWebhookProvision :one
SELECT EXISTS (
    SELECT 1
    FROM managed_oauth_webhook_provisions
    WHERE status = 'in_flight'
      AND expires_at > clock_timestamp()
      AND upstream_connection_id = sqlc.arg(upstream_connection_id)::text
)::boolean;

-- name: HasUnreconciledManagedOAuthWebhookProvisionByEndpoint :one
SELECT EXISTS (
    SELECT 1
    FROM managed_oauth_webhook_provisions
    WHERE webhook_endpoint_id = sqlc.arg(webhook_endpoint_id)::text
      AND status IN ('in_flight', 'uncertain')
)::boolean;

-- name: ListUnreconciledManagedOAuthWebhookProvisionsByUpstream :many
-- Lists uncertain or expired in_flight OAuth webhook provisions whose remote
-- creation outcome is unknown and must be reconciled by callback URL before
-- revoking upstream_connection_id.
SELECT *
FROM managed_oauth_webhook_provisions
WHERE upstream_connection_id = sqlc.arg(upstream_connection_id)::text
  AND (
      status = 'uncertain'
      OR (status = 'in_flight' AND expires_at <= clock_timestamp())
  )
ORDER BY created_at ASC, id ASC;

-- name: DeleteStagedDisabledManagedWebhookEndpoint :execrows
DELETE FROM webhook_endpoints e
WHERE e.id = sqlc.arg(id)::text
  AND e.managed = true
  AND e.enabled = false
  AND NOT EXISTS (
      SELECT 1
      FROM managed_oauth_webhooks m
      WHERE m.webhook_endpoint_id = e.id
  )
  AND NOT EXISTS (
      SELECT 1
      FROM managed_oauth_webhook_provisions p
      WHERE p.webhook_endpoint_id = e.id
        AND p.status IN ('in_flight', 'uncertain')
  );

-- name: GetManagedOAuthWebhookByScope :one
SELECT m.id,
       m.tenant_id,
       m.owner_actor_id,
       m.external_connection_id,
       m.connection_revision,
       m.webhook_endpoint_id,
       m.provider,
       m.target_scope,
       m.remote_webhook_id,
       m.status
FROM managed_oauth_webhooks m
WHERE m.tenant_id = sqlc.arg(tenant_id)::text
  AND m.owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND m.external_connection_id = sqlc.arg(external_connection_id)::text
  AND m.provider = lower(sqlc.arg(provider)::text)
  AND lower(m.target_scope) = lower(sqlc.arg(target_scope)::text)
LIMIT 1;

-- name: GetActiveConnectionUpstreamByID :one
SELECT upstream_connection_id
FROM external_connections
WHERE id = sqlc.arg(id)::text
  AND status = 'active';

-- name: MarkManagedOAuthWebhookCleanupCompleted :exec
UPDATE managed_oauth_webhook_cleanups
SET status = 'completed',
    last_error_code = '',
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text;

-- name: RecordManagedOAuthWebhookCleanupAttempt :exec
UPDATE managed_oauth_webhook_cleanups
SET status = sqlc.arg(status)::text,
    attempts = attempts + 1,
    last_error_code = sqlc.arg(last_error_code)::text,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text;

-- name: DeleteWebhookEndpointsByIDs :execrows
DELETE FROM webhook_endpoints
WHERE id = ANY(sqlc.arg(ids)::text[])
  AND NOT EXISTS (
      SELECT 1
      FROM managed_oauth_webhook_provisions p
      WHERE p.webhook_endpoint_id = webhook_endpoints.id
        AND p.status IN ('in_flight', 'uncertain')
  )
  AND (
      managed = false
      OR EXISTS (
          SELECT 1
          FROM managed_oauth_webhooks m
          WHERE m.webhook_endpoint_id = webhook_endpoints.id
      )
  );

-- name: ListOwnerActiveOAuthConnectionsForProvider :many
SELECT conn.id,
       conn.account_id,
       conn.provider,
       conn.upstream_connection_id,
       conn.revision,
       coalesce(conn.remote_user_id, '')::text AS remote_user_id,
       coalesce(conn.identity_label, '')::text AS identity_label
FROM actors owner_actor
JOIN external_connections conn
  ON conn.account_id = owner_actor.account_id
WHERE owner_actor.id = sqlc.arg(owner_actor_id)::text
  AND owner_actor.tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor.kind = 'human'
  AND lower(conn.provider) = lower(sqlc.arg(provider)::text)
  AND conn.status = 'active'
ORDER BY conn.updated_at DESC, conn.id DESC;

-- name: HasOwnerActiveWebhookEndpointForAdapter :one
SELECT EXISTS (
    SELECT 1
    FROM webhook_endpoints
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND owner_actor_id = sqlc.arg(owner_actor_id)::text
      AND adapter = lower(sqlc.arg(adapter)::text)
      AND enabled = true
      AND managed = false
)::boolean;

-- name: ListOwnerActiveManagedOAuthWebhookScopes :many
SELECT m.provider, m.target_scope
FROM managed_oauth_webhooks m
JOIN webhook_endpoints e
  ON e.id = m.webhook_endpoint_id
 AND e.enabled = true
 AND e.managed = true
JOIN external_connections c
  ON c.id = m.external_connection_id
 AND c.status = 'active'
 AND c.revision = m.connection_revision
WHERE m.tenant_id = sqlc.arg(tenant_id)::text
  AND m.owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND m.status = 'active'
ORDER BY m.provider ASC, m.target_scope ASC;
