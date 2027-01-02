-- name: ListIMChannelBindingsForActor :many
SELECT id, tenant_id, account_id, human_actor_id, provider, enabled,
       sealed_credentials, config_json, adapter_state_json,
       outbound_room_id, outbound_room_seq, pending_card_json,
       runtime_status, runtime_error_code, cooldown_until,
       last_inbound_at, last_outbound_at, created_at, updated_at,
       pairing_code_hash, pairing_expires_at, pairing_failed_attempts, pairing_locked_at,
       outbound_room_epoch
FROM im_channel_bindings
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND human_actor_id = sqlc.arg(human_actor_id)::text
ORDER BY created_at ASC;

-- name: GetIMChannelBindingForActor :one
SELECT id, tenant_id, account_id, human_actor_id, provider, enabled,
       sealed_credentials, config_json, adapter_state_json,
       outbound_room_id, outbound_room_seq, pending_card_json,
       runtime_status, runtime_error_code, cooldown_until,
       last_inbound_at, last_outbound_at, created_at, updated_at,
       pairing_code_hash, pairing_expires_at, pairing_failed_attempts, pairing_locked_at,
       outbound_room_epoch
FROM im_channel_bindings
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND human_actor_id = sqlc.arg(human_actor_id)::text
  AND provider = sqlc.arg(provider)::text;

-- name: GetIMChannelBindingByID :one
SELECT id, tenant_id, account_id, human_actor_id, provider, enabled,
       sealed_credentials, config_json, adapter_state_json,
       outbound_room_id, outbound_room_seq, pending_card_json,
       runtime_status, runtime_error_code, cooldown_until,
       last_inbound_at, last_outbound_at, created_at, updated_at,
       pairing_code_hash, pairing_expires_at, pairing_failed_attempts, pairing_locked_at,
       outbound_room_epoch
FROM im_channel_bindings
WHERE id = sqlc.arg(id)::text;

-- name: ListEnabledIMChannelBindings :many
-- Expiry competes with adoption for the same claim. Read delivery and cleanup
-- in one snapshot so a session can never be both live and retired.
WITH expired AS (
    DELETE FROM im_channel_pairings p
    USING im_channel_session_cleanup c
    WHERE c.id = p.binding_id AND (c.config_json->>'pairing_deadline')::timestamptz <= now()
    RETURNING p.binding_id
), unreachable AS (
    DELETE FROM im_channel_session_cleanup c
    WHERE NOT EXISTS (
        SELECT 1 FROM local_computers pc
        WHERE pc.computer_id = c.config_json->>'computer_id'
          AND pc.owner_tenant_id = c.tenant_id AND pc.owner_actor_id = c.human_actor_id
          AND pc.removed_at IS NULL
    ) AND NOT EXISTS (SELECT 1 FROM im_channel_pairings p WHERE p.binding_id = c.id)
    RETURNING c.id
)
SELECT b.id, b.tenant_id, b.account_id, b.human_actor_id, b.provider, b.enabled,
       b.sealed_credentials, b.config_json, b.adapter_state_json,
       b.outbound_room_id, b.outbound_room_seq, b.pending_card_json,
       b.runtime_status, b.runtime_error_code, b.cooldown_until,
       b.last_inbound_at, b.last_outbound_at, b.created_at, b.updated_at,
       b.pairing_code_hash, b.pairing_expires_at, b.pairing_failed_attempts, b.pairing_locked_at,
       b.outbound_room_epoch,
       reg.actor_id AS another_me_actor_id,
       room.id AS another_me_room_id, false AS cleanup_pending
FROM im_channel_bindings b
LEFT JOIN agent_registrations reg
  ON reg.tenant_id = b.tenant_id
 AND reg.represented_human_actor_id = b.human_actor_id
 AND reg.agent_type = 'anotherme'
 AND reg.status = 'active'
LEFT JOIN rooms room
  ON room.tenant_id = reg.tenant_id
 AND room.channel_kind = b.provider
 AND room.channel_human_actor_id = reg.represented_human_actor_id
 AND room.channel_agent_actor_id = reg.actor_id
 AND room.deletion_started_at IS NULL
WHERE b.enabled = true
  AND NOT EXISTS (
      SELECT 1
      FROM im_channel_pending_revokes r
      WHERE r.binding_id = b.id
  )
UNION ALL
SELECT c.id, c.tenant_id, c.account_id, c.human_actor_id, c.provider, false,
       c.sealed_credentials, c.config_json, '{}'::jsonb, NULL::text, 0::bigint, NULL::jsonb,
       'disconnected', NULL::text, NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, now(), now(),
       NULL::text, NULL::timestamptz, 0::integer, NULL::timestamptz, 0::bigint,
       NULL::text, NULL::text, true
FROM im_channel_session_cleanup c
WHERE (c.config_json ? 'pairing_started' OR c.config_json->>'pairing_deadline' IS NULL OR (c.config_json->>'pairing_deadline')::timestamptz <= now())
  AND NOT EXISTS (SELECT 1 FROM unreachable u WHERE u.id = c.id)
  AND (NOT EXISTS (SELECT 1 FROM im_channel_pairings p WHERE p.binding_id = c.id)
       OR EXISTS (SELECT 1 FROM expired e WHERE e.binding_id = c.id))
ORDER BY created_at ASC;

-- name: ListEnabledIMChannelWakeRoomIDs :many
SELECT DISTINCT COALESCE(room.id, b.outbound_room_id)::text AS room_id
FROM im_channel_bindings b
LEFT JOIN agent_registrations reg
  ON reg.tenant_id = b.tenant_id
 AND reg.represented_human_actor_id = b.human_actor_id
 AND reg.agent_type = 'anotherme'
 AND reg.status = 'active'
LEFT JOIN rooms room
  ON room.tenant_id = reg.tenant_id
 AND room.channel_kind = b.provider
 AND room.channel_human_actor_id = reg.represented_human_actor_id
 AND room.channel_agent_actor_id = reg.actor_id
 AND room.deletion_started_at IS NULL
WHERE b.enabled = true
  AND COALESCE(room.id, b.outbound_room_id) IS NOT NULL
  AND COALESCE(room.id, b.outbound_room_id) <> '';

-- name: HasEnabledIMChannelBindingForRoom :one
SELECT (
    EXISTS (
        SELECT 1
        FROM im_channel_bindings b
        WHERE b.enabled = true
          AND b.outbound_room_id = sqlc.arg(room_id)::text
    )
    OR EXISTS (
        SELECT 1
        FROM rooms r
        JOIN im_channel_bindings b
          ON b.tenant_id = r.tenant_id
         AND b.human_actor_id = r.channel_human_actor_id
         AND b.provider = r.channel_kind
         AND b.enabled = true
        WHERE r.id = sqlc.arg(room_id)::text
          AND r.channel_kind IS NOT NULL
          AND r.deletion_started_at IS NULL
    )
)::boolean AS has_binding;

-- name: GetChannelRoomForActor :one
SELECT r.id AS room_id, r.channel_agent_actor_id AS agent_actor_id
FROM rooms r
JOIN agent_registrations reg
  ON reg.tenant_id = r.tenant_id
 AND reg.actor_id = r.channel_agent_actor_id
 AND reg.represented_human_actor_id = r.channel_human_actor_id
 AND reg.agent_type = 'anotherme'
 AND reg.status = 'active'
WHERE r.tenant_id = sqlc.arg(tenant_id)::text
  AND r.channel_human_actor_id = sqlc.arg(human_actor_id)::text
  AND r.channel_kind = sqlc.arg(channel_kind)::text
  AND r.deletion_started_at IS NULL
LIMIT 1;

-- name: GetIMChannelDecisionState :one
SELECT room_id,
       status,
       (status = 'pending' AND (expires_at IS NULL OR expires_at > clock_timestamp()))::boolean AS open
FROM decisions
WHERE id = sqlc.arg(decision_id)::text;

-- name: IsDocumentBoundToRoom :one
SELECT EXISTS (
    SELECT 1
    FROM document_context_bindings
    WHERE document_id = sqlc.arg(document_id)::text
      AND binding_kind = 'room'
      AND room_id = sqlc.arg(room_id)::text
      AND status = 'active'
)::boolean AS bound;

-- name: AcquireIMChannelActorProviderLock :exec
SELECT pg_advisory_xact_lock(
    hashtextextended(
        jsonb_build_array(
            'im_channel_binding',
            sqlc.arg(tenant_id)::text,
            sqlc.arg(human_actor_id)::text,
            sqlc.arg(provider)::text
        )::text,
        0
    )
);

-- name: CompleteIMChannelSessionCleanup :exec
DELETE FROM im_channel_session_cleanup WHERE id = sqlc.arg(id)::text;

-- name: MarkIMChannelPairingStarted :exec
-- An acknowledged start can be retired as soon as another attempt owns the
-- slot. A lost response still needs the deadline in case launch is in flight.
UPDATE im_channel_session_cleanup
SET config_json = config_json || '{"pairing_started":true}'::jsonb
WHERE id = sqlc.arg(id)::text;

-- name: BeginIMChannelPairing :execrows
-- Reserve cleanup before any local credentials can be created. The record
-- remains hidden while this attempt owns the pairing slot.
WITH reservation AS (
    INSERT INTO im_channel_session_cleanup
        (id, tenant_id, human_actor_id, account_id, provider, sealed_credentials, config_json)
    SELECT sqlc.arg(id)::text, sqlc.arg(tenant_id)::text, sqlc.arg(human_actor_id)::text,
            sqlc.arg(account_id)::text, sqlc.arg(provider)::text, sqlc.arg(sealed_credentials)::bytea,
            sqlc.arg(config_json)::jsonb || jsonb_build_object('pairing_deadline', now() + make_interval(secs => sqlc.arg(ttl_seconds)::int))
    FROM local_computers pc
    WHERE pc.computer_id = (sqlc.arg(config_json)::jsonb)->>'computer_id'
      AND pc.owner_tenant_id = sqlc.arg(tenant_id)::text AND pc.owner_actor_id = sqlc.arg(human_actor_id)::text
      AND pc.removed_at IS NULL
    FOR SHARE
    RETURNING id, tenant_id, human_actor_id, provider
)
INSERT INTO im_channel_pairings (tenant_id, human_actor_id, provider, binding_id)
SELECT tenant_id, human_actor_id, provider, id FROM reservation
ON CONFLICT (tenant_id, human_actor_id, provider) DO UPDATE SET binding_id = EXCLUDED.binding_id;

-- name: UpsertIMChannelBinding :one
-- Lock the Computer before its binding, then claim the pairing. Pause and
-- disconnect already lock the binding before cancelling a pending pairing.
WITH verified AS (
    SELECT c.id, c.tenant_id, c.human_actor_id, c.provider
    FROM im_channel_session_cleanup c JOIN local_computers pc
      ON pc.computer_id = c.config_json->>'computer_id'
     AND pc.owner_tenant_id = c.tenant_id AND pc.owner_actor_id = c.human_actor_id
     AND pc.removed_at IS NULL
    WHERE c.id = sqlc.arg(id)::text AND c.tenant_id = sqlc.arg(tenant_id)::text
      AND c.human_actor_id = sqlc.arg(human_actor_id)::text AND c.provider = sqlc.arg(provider)::text
      AND (c.config_json->>'pairing_deadline')::timestamptz > now()
      AND c.config_json->>'computer_id' = (sqlc.arg(config_json)::jsonb)->>'computer_id'
      AND c.config_json->>'fingerprint' = (sqlc.arg(config_json)::jsonb)->>'fingerprint'
    FOR SHARE OF pc
), claim AS (
    DELETE FROM im_channel_pairings p USING verified v
    WHERE p.tenant_id = v.tenant_id AND p.human_actor_id = v.human_actor_id
      AND p.provider = v.provider AND p.binding_id = v.id
      AND v.id IS DISTINCT FROM (
          SELECT b.id FROM im_channel_bindings b
          WHERE b.tenant_id = v.tenant_id AND b.human_actor_id = v.human_actor_id
            AND b.provider = v.provider
          FOR UPDATE
      )
    RETURNING p.binding_id
), adopted AS (
    DELETE FROM im_channel_session_cleanup c USING claim
    WHERE c.id = claim.binding_id
), existing AS (
    -- Plugin session retirement is tracked via im_channel_session_cleanup;
    -- only built-in providers record re-pair revokes here.
    SELECT id AS prev_id,
           tenant_id AS prev_tenant_id,
           human_actor_id AS prev_human_actor_id,
           provider AS prev_provider
    FROM im_channel_bindings
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND human_actor_id = sqlc.arg(human_actor_id)::text
      AND provider = sqlc.arg(provider)::text
      AND provider NOT LIKE 'plugin.%'
), recorded AS (
    INSERT INTO im_channel_pending_revokes (
        binding_id, tenant_id, human_actor_id, provider, reason
    )
    SELECT prev_id, prev_tenant_id, prev_human_actor_id, prev_provider, 'repaired'
    FROM existing
    WHERE prev_id <> sqlc.arg(id)::text
    ON CONFLICT (binding_id) DO UPDATE
        SET reason = EXCLUDED.reason
    RETURNING binding_id
), reread AS (
    -- The Room exists before its first binding, so its Agent may already have
    -- read a channel without capabilities.
    UPDATE agent_execution_contexts
    SET state_revision = state_revision + 1, updated_at = clock_timestamp()
    WHERE context_kind = 'meta' AND room_id = sqlc.narg(outbound_room_id)::text
      AND terminal_reason IS NULL
)
INSERT INTO im_channel_bindings (
    id, tenant_id, account_id, human_actor_id, provider, enabled,
    sealed_credentials, config_json, adapter_state_json,
    outbound_room_id, outbound_room_seq, outbound_room_epoch, pending_card_json,
    runtime_status, runtime_error_code, cooldown_until
)
SELECT
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(account_id)::text,
    sqlc.arg(human_actor_id)::text,
    sqlc.arg(provider)::text,
    true,
    sqlc.arg(sealed_credentials)::bytea,
    sqlc.arg(config_json)::jsonb,
    '{}'::jsonb,
    sqlc.narg(outbound_room_id)::text,
    sqlc.arg(outbound_room_seq)::bigint,
    0,
    NULL,
    'starting',
    NULL,
    NULL
WHERE sqlc.arg(provider)::text NOT LIKE 'plugin.%' OR EXISTS (SELECT 1 FROM claim)
ON CONFLICT (tenant_id, human_actor_id, provider) DO UPDATE SET
    id = EXCLUDED.id,
    account_id = EXCLUDED.account_id,
    enabled = true,
    sealed_credentials = EXCLUDED.sealed_credentials,
    config_json = EXCLUDED.config_json,
    adapter_state_json = '{}'::jsonb,
    outbound_room_id = EXCLUDED.outbound_room_id,
    outbound_room_seq = EXCLUDED.outbound_room_seq,
    outbound_room_epoch = 0,
    pending_card_json = NULL,
    runtime_status = 'starting',
    runtime_error_code = NULL,
    cooldown_until = NULL,
    last_inbound_at = NULL,
    last_outbound_at = NULL,
    pairing_code_hash = NULL,
    pairing_expires_at = NULL,
    pairing_failed_attempts = 0,
    pairing_locked_at = NULL,
    updated_at = now()
RETURNING id, tenant_id, account_id, human_actor_id, provider, enabled,
          sealed_credentials, config_json, adapter_state_json,
          outbound_room_id, outbound_room_seq, pending_card_json,
          runtime_status, runtime_error_code, cooldown_until,
          last_inbound_at, last_outbound_at, created_at, updated_at,
          pairing_code_hash, pairing_expires_at, pairing_failed_attempts, pairing_locked_at,
          outbound_room_epoch;

-- name: SetIMChannelBindingEnabled :one
-- Only the winning write can supersede a pairing in this slot.
WITH locked AS MATERIALIZED (
    SELECT id AS prev_id,
           tenant_id AS prev_tenant_id,
           human_actor_id AS prev_human_actor_id,
           provider AS prev_provider,
           enabled AS prev_enabled
    FROM im_channel_bindings
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND human_actor_id = sqlc.arg(human_actor_id)::text
      AND provider = sqlc.arg(provider)::text
      -- Optimistic guard: a stale or concurrent toggle never rewinds a live cursor.
      AND id = sqlc.arg(expected_id)::text
      AND enabled <> sqlc.arg(enabled)::boolean
      AND (NOT sqlc.arg(enabled)::boolean OR provider NOT LIKE 'plugin.%' OR EXISTS (
          SELECT 1 FROM local_computers pc
          WHERE pc.computer_id = im_channel_bindings.config_json->>'computer_id'
            AND pc.owner_tenant_id = im_channel_bindings.tenant_id
            AND pc.owner_actor_id = im_channel_bindings.human_actor_id
            AND pc.removed_at IS NULL
          FOR SHARE OF pc
      ))
    FOR UPDATE
),
recorded AS (
    INSERT INTO im_channel_pending_revokes (
        binding_id, tenant_id, human_actor_id, provider, reason
    )
    SELECT prev_id,
           prev_tenant_id,
           prev_human_actor_id,
           prev_provider,
           CASE
               WHEN NOT sqlc.arg(enabled)::boolean THEN 'disabled'
               ELSE 'rotated'
           END
    FROM locked
    WHERE prev_provider NOT LIKE 'plugin.%'
      AND (
          NOT sqlc.arg(enabled)::boolean
          OR (
              NOT prev_enabled
              AND sqlc.arg(enabled)::boolean
              AND btrim(COALESCE(sqlc.narg(new_id)::text, '')) <> ''
              AND prev_id <> sqlc.narg(new_id)::text
          )
      )
    ON CONFLICT (binding_id) DO UPDATE
        SET reason = EXCLUDED.reason
    RETURNING binding_id
),
cancel AS (
    DELETE FROM im_channel_pairings p USING locked l
    WHERE p.tenant_id = l.prev_tenant_id
      AND p.human_actor_id = l.prev_human_actor_id
      AND p.provider = l.prev_provider
),
reread AS (
    -- Capabilities are readable only while the binding is enabled.
    UPDATE agent_execution_contexts context
    SET state_revision = context.state_revision + 1, updated_at = clock_timestamp()
    FROM locked l
    WHERE sqlc.arg(enabled)::boolean
      AND context.context_kind = 'meta'
      AND context.room_id = sqlc.narg(outbound_room_id)::text
      AND context.terminal_reason IS NULL
)
UPDATE im_channel_bindings
SET id = CASE
        WHEN NOT enabled AND sqlc.arg(enabled)::boolean AND btrim(COALESCE(sqlc.narg(new_id)::text, '')) <> ''
        THEN sqlc.narg(new_id)::text
        ELSE id
    END,
    enabled = sqlc.arg(enabled)::boolean,
    runtime_status = CASE WHEN sqlc.arg(enabled)::boolean THEN 'starting' ELSE 'disconnected' END,
    runtime_error_code = NULL,
    cooldown_until = NULL,
    outbound_room_id = CASE WHEN sqlc.arg(enabled)::boolean THEN sqlc.narg(outbound_room_id)::text ELSE NULL END,
    outbound_room_seq = CASE WHEN sqlc.arg(enabled)::boolean THEN sqlc.arg(outbound_room_seq)::bigint ELSE 0 END,
    outbound_room_epoch = 0,
    pending_card_json = NULL,
    -- Clear any unclaimed pairing challenge on pause or binding ID rotation so
    -- a previously salted hash never lingers under a rotated binding ID.
    pairing_code_hash = CASE
        WHEN NOT sqlc.arg(enabled)::boolean
          OR (NOT enabled AND sqlc.arg(enabled)::boolean AND btrim(COALESCE(sqlc.narg(new_id)::text, '')) <> '')
        THEN NULL
        ELSE pairing_code_hash
    END,
    pairing_expires_at = CASE
        WHEN NOT sqlc.arg(enabled)::boolean
          OR (NOT enabled AND sqlc.arg(enabled)::boolean AND btrim(COALESCE(sqlc.narg(new_id)::text, '')) <> '')
        THEN NULL
        ELSE pairing_expires_at
    END,
    pairing_failed_attempts = CASE
        WHEN NOT sqlc.arg(enabled)::boolean
          OR (NOT enabled AND sqlc.arg(enabled)::boolean AND btrim(COALESCE(sqlc.narg(new_id)::text, '')) <> '')
        THEN 0
        ELSE pairing_failed_attempts
    END,
    pairing_locked_at = CASE
        WHEN NOT sqlc.arg(enabled)::boolean
          OR (NOT enabled AND sqlc.arg(enabled)::boolean AND btrim(COALESCE(sqlc.narg(new_id)::text, '')) <> '')
        THEN NULL
        ELSE pairing_locked_at
    END,
    updated_at = now()
FROM locked
WHERE im_channel_bindings.tenant_id = locked.prev_tenant_id
  AND im_channel_bindings.human_actor_id = locked.prev_human_actor_id
  AND im_channel_bindings.provider = locked.prev_provider
  AND im_channel_bindings.id = locked.prev_id
RETURNING im_channel_bindings.id, im_channel_bindings.tenant_id, im_channel_bindings.account_id,
          im_channel_bindings.human_actor_id, im_channel_bindings.provider, im_channel_bindings.enabled,
          im_channel_bindings.sealed_credentials, im_channel_bindings.config_json, im_channel_bindings.adapter_state_json,
          im_channel_bindings.outbound_room_id, im_channel_bindings.outbound_room_seq,
          im_channel_bindings.pending_card_json, im_channel_bindings.runtime_status, im_channel_bindings.runtime_error_code,
          im_channel_bindings.cooldown_until, im_channel_bindings.last_inbound_at, im_channel_bindings.last_outbound_at,
          im_channel_bindings.created_at, im_channel_bindings.updated_at, im_channel_bindings.pairing_code_hash,
          im_channel_bindings.pairing_expires_at, im_channel_bindings.pairing_failed_attempts, im_channel_bindings.pairing_locked_at,
          im_channel_bindings.outbound_room_epoch;

-- name: DeleteIMChannelBindingAndRecordPendingRevoke :one
WITH deleted AS (
    DELETE FROM im_channel_bindings
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND human_actor_id = sqlc.arg(human_actor_id)::text
      AND provider = sqlc.arg(provider)::text
    RETURNING id, tenant_id, human_actor_id, provider
),
cancel AS (
    DELETE FROM im_channel_pairings p USING deleted d
    WHERE p.tenant_id = d.tenant_id
      AND p.human_actor_id = d.human_actor_id
      AND p.provider = d.provider
),
recorded AS (
    INSERT INTO im_channel_pending_revokes (
        binding_id, tenant_id, human_actor_id, provider, reason
    )
    SELECT id, tenant_id, human_actor_id, provider, sqlc.arg(reason)::text
    FROM deleted
    ON CONFLICT (binding_id) DO UPDATE
        SET reason = EXCLUDED.reason
    RETURNING binding_id
)
SELECT d.id
FROM deleted d
JOIN recorded r ON r.binding_id = d.id;

-- name: ListIMChannelPendingRevokesForActor :many
SELECT binding_id, tenant_id, human_actor_id, provider, reason, created_at
FROM im_channel_pending_revokes
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND human_actor_id = sqlc.arg(human_actor_id)::text
  AND provider = sqlc.arg(provider)::text
ORDER BY created_at ASC, binding_id ASC;

-- name: DeleteIMChannelPendingRevoke :exec
DELETE FROM im_channel_pending_revokes
WHERE binding_id = sqlc.arg(binding_id)::text;

-- name: DeleteIMChannelBinding :one
WITH changed AS (
    DELETE FROM im_channel_bindings
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND human_actor_id = sqlc.arg(human_actor_id)::text
      AND provider = sqlc.arg(provider)::text
    RETURNING tenant_id, human_actor_id, provider
), cancel AS (
    DELETE FROM im_channel_pairings p USING changed c
    WHERE p.tenant_id = c.tenant_id AND p.human_actor_id = c.human_actor_id
      AND p.provider = c.provider
)
SELECT count(*)::bigint FROM changed;

-- name: RetireComputerChannels :exec
-- The removed Computer can no longer acknowledge cleanup. Keep paused bindings
-- visible so their owner can explicitly reconnect on a different Computer.
WITH retired AS (
    DELETE FROM im_channel_session_cleanup
    WHERE config_json->>'computer_id' = sqlc.arg(computer_id)::text
    RETURNING id
), cancelled AS (
    DELETE FROM im_channel_pairings p USING retired r WHERE p.binding_id = r.id
)
UPDATE im_channel_bindings
SET enabled = false, runtime_status = 'disconnected', runtime_error_code = NULL,
    cooldown_until = NULL, outbound_room_id = NULL, outbound_room_seq = 0,
    outbound_room_epoch = 0, pending_card_json = NULL, updated_at = now()
WHERE provider LIKE 'plugin.%' AND config_json->>'computer_id' = sqlc.arg(computer_id)::text
  AND enabled;

-- name: UpdateIMChannelRuntimeState :one
WITH target AS (
    SELECT
        id AS binding_id,
        (
            (
                (sqlc.narg(expected_runtime_status)::text IS NOT NULL
                    AND runtime_status = sqlc.narg(expected_runtime_status)::text)
                OR (sqlc.narg(expected_runtime_status)::text IS NULL
                    AND runtime_status NOT IN ('cooldown', 'error', 'auth_expired', 'conflict'))
            )
            AND COALESCE(runtime_error_code, '') = COALESCE(sqlc.narg(expected_runtime_error_code)::text, '')
            AND (
                (NOT sqlc.arg(expected_cooldown_absent)::boolean
                    AND sqlc.narg(expected_cooldown_until)::timestamptz IS NULL)
                OR (sqlc.arg(expected_cooldown_absent)::boolean
                    AND cooldown_until IS NULL
                    AND (sqlc.narg(expected_runtime_status)::text IS NOT NULL OR runtime_status <> 'cooldown'))
                OR (sqlc.narg(expected_cooldown_until)::timestamptz IS NOT NULL
                    AND cooldown_until IS NOT NULL
                    AND cooldown_until = sqlc.narg(expected_cooldown_until)::timestamptz)
            )
        ) AS runtime_clear_matched,
        (
            (runtime_status = 'connected'
                AND cooldown_until IS NULL
                AND COALESCE(runtime_error_code, '') = '')
            OR (
                runtime_status = 'cooldown'
                AND (
                    cooldown_until IS NULL
                    OR (sqlc.narg(cooldown_until)::timestamptz IS NOT NULL
                        AND sqlc.narg(cooldown_until)::timestamptz > cooldown_until)
                )
            )
        ) AS monotonic_cooldown_allowed,
        (
            NOT (
                NOT sqlc.arg(conditional_runtime_clear)::boolean
                AND sqlc.narg(runtime_status)::text = 'error'
                AND sqlc.narg(runtime_error_code)::text IN (
                    'DISCORD_NETWORK_ERROR',
                    'TELEGRAM_NETWORK_ERROR',
                    'WECHAT_NETWORK_ERROR',
                    'WECHAT_API_ERROR'
                )
                AND cooldown_until IS NOT NULL
                AND cooldown_until > now()
            )
        ) AS transient_error_allowed
    FROM im_channel_bindings
    WHERE id = sqlc.arg(id)::text
      AND enabled = true
    FOR UPDATE
),
updated AS (
UPDATE im_channel_bindings
SET runtime_status = CASE
        WHEN sqlc.narg(runtime_status)::text IS NOT NULL
         AND (NOT sqlc.arg(conditional_runtime_clear)::boolean OR target.runtime_clear_matched)
         AND (NOT sqlc.arg(monotonic_cooldown_restore)::boolean OR target.monotonic_cooldown_allowed)
         AND target.transient_error_allowed
        THEN sqlc.narg(runtime_status)::text
        ELSE im_channel_bindings.runtime_status
    END,
    runtime_error_code = CASE
        WHEN sqlc.arg(set_runtime_error_code)::boolean
         AND (NOT sqlc.arg(conditional_runtime_clear)::boolean OR target.runtime_clear_matched)
         AND (NOT sqlc.arg(monotonic_cooldown_restore)::boolean OR target.monotonic_cooldown_allowed)
         AND target.transient_error_allowed
        THEN sqlc.narg(runtime_error_code)::text
        ELSE im_channel_bindings.runtime_error_code
    END,
    cooldown_until = CASE
        WHEN (NOT sqlc.arg(conditional_runtime_clear)::boolean OR target.runtime_clear_matched)
         AND (NOT sqlc.arg(monotonic_cooldown_restore)::boolean OR target.monotonic_cooldown_allowed)
         AND target.transient_error_allowed
        THEN CASE
            WHEN sqlc.arg(clear_cooldown)::boolean THEN NULL
            WHEN sqlc.narg(cooldown_until)::timestamptz IS NOT NULL THEN
                CASE
                    WHEN im_channel_bindings.cooldown_until IS NOT NULL
                     AND im_channel_bindings.runtime_status = 'cooldown'
                     AND sqlc.narg(runtime_status)::text = 'cooldown'
                    THEN GREATEST(im_channel_bindings.cooldown_until, sqlc.narg(cooldown_until)::timestamptz)
                    ELSE sqlc.narg(cooldown_until)::timestamptz
                END
            WHEN sqlc.narg(runtime_status)::text IS NOT NULL
             AND sqlc.narg(runtime_status)::text <> 'cooldown'
             AND im_channel_bindings.cooldown_until IS NOT NULL
             AND im_channel_bindings.cooldown_until <= now()
            THEN NULL
            ELSE im_channel_bindings.cooldown_until
        END
        ELSE im_channel_bindings.cooldown_until
    END,
    adapter_state_json = CASE
        WHEN outbound_room_id IS NOT NULL
         AND btrim(outbound_room_id) <> ''
         AND sqlc.narg(outbound_room_id)::text IS NOT NULL
         AND outbound_room_id <> sqlc.narg(outbound_room_id)::text
        THEN
            -- Cross-room switch: strip previous room's active_card_ref and any
            -- room-scoped WAL entries that do not belong to the new room before
            -- merging adapter_state_patch (while preserving remote_user_id rules).
            CASE
                WHEN sqlc.narg(adapter_state_patch)::jsonb IS NOT NULL THEN
                    CASE
                        WHEN provider <> 'wechat' THEN
                            ((CASE
                                WHEN adapter_state_json->'pending_question_delivery'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                THEN (CASE
                                    WHEN adapter_state_json->'pending_card_transition'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                    THEN (CASE
                                        WHEN adapter_state_json->'outbound_progress'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                        THEN adapter_state_json - 'active_card_ref' - 'outbound_progress' - 'pending_card_transition' - 'pending_question_delivery'
                                        ELSE adapter_state_json - 'active_card_ref' - 'pending_card_transition' - 'pending_question_delivery'
                                    END)
                                    ELSE (CASE
                                        WHEN adapter_state_json->'outbound_progress'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                        THEN adapter_state_json - 'active_card_ref' - 'outbound_progress' - 'pending_question_delivery'
                                        ELSE adapter_state_json - 'active_card_ref' - 'pending_question_delivery'
                                    END)
                                END)
                                ELSE (CASE
                                    WHEN adapter_state_json->'pending_card_transition'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                    THEN (CASE
                                        WHEN adapter_state_json->'outbound_progress'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                        THEN adapter_state_json - 'active_card_ref' - 'outbound_progress' - 'pending_card_transition'
                                        ELSE adapter_state_json - 'active_card_ref' - 'pending_card_transition'
                                    END)
                                    ELSE (CASE
                                        WHEN adapter_state_json->'outbound_progress'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                        THEN adapter_state_json - 'active_card_ref' - 'outbound_progress'
                                        ELSE adapter_state_json - 'active_card_ref'
                                    END)
                                END)
                            END) || sqlc.narg(adapter_state_patch)::jsonb) - 'remote_user_id'
                        WHEN btrim(COALESCE(adapter_state_json->>'remote_user_id', '')) <> '' THEN
                            ((CASE
                                WHEN adapter_state_json->'pending_question_delivery'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                THEN (CASE
                                    WHEN adapter_state_json->'pending_card_transition'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                    THEN (CASE
                                        WHEN adapter_state_json->'outbound_progress'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                        THEN adapter_state_json - 'active_card_ref' - 'outbound_progress' - 'pending_card_transition' - 'pending_question_delivery'
                                        ELSE adapter_state_json - 'active_card_ref' - 'pending_card_transition' - 'pending_question_delivery'
                                    END)
                                    ELSE (CASE
                                        WHEN adapter_state_json->'outbound_progress'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                        THEN adapter_state_json - 'active_card_ref' - 'outbound_progress' - 'pending_question_delivery'
                                        ELSE adapter_state_json - 'active_card_ref' - 'pending_question_delivery'
                                    END)
                                END)
                                ELSE (CASE
                                    WHEN adapter_state_json->'pending_card_transition'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                    THEN (CASE
                                        WHEN adapter_state_json->'outbound_progress'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                        THEN adapter_state_json - 'active_card_ref' - 'outbound_progress' - 'pending_card_transition'
                                        ELSE adapter_state_json - 'active_card_ref' - 'pending_card_transition'
                                    END)
                                    ELSE (CASE
                                        WHEN adapter_state_json->'outbound_progress'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                        THEN adapter_state_json - 'active_card_ref' - 'outbound_progress'
                                        ELSE adapter_state_json - 'active_card_ref'
                                    END)
                                END)
                            END) || sqlc.narg(adapter_state_patch)::jsonb) || jsonb_build_object('remote_user_id', adapter_state_json->'remote_user_id')
                        WHEN btrim(COALESCE(config_json->>'remote_user_id', '')) <> '' THEN
                            ((CASE
                                WHEN adapter_state_json->'pending_question_delivery'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                THEN (CASE
                                    WHEN adapter_state_json->'pending_card_transition'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                    THEN (CASE
                                        WHEN adapter_state_json->'outbound_progress'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                        THEN adapter_state_json - 'active_card_ref' - 'outbound_progress' - 'pending_card_transition' - 'pending_question_delivery'
                                        ELSE adapter_state_json - 'active_card_ref' - 'pending_card_transition' - 'pending_question_delivery'
                                    END)
                                    ELSE (CASE
                                        WHEN adapter_state_json->'outbound_progress'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                        THEN adapter_state_json - 'active_card_ref' - 'outbound_progress' - 'pending_question_delivery'
                                        ELSE adapter_state_json - 'active_card_ref' - 'pending_question_delivery'
                                    END)
                                END)
                                ELSE (CASE
                                    WHEN adapter_state_json->'pending_card_transition'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                    THEN (CASE
                                        WHEN adapter_state_json->'outbound_progress'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                        THEN adapter_state_json - 'active_card_ref' - 'outbound_progress' - 'pending_card_transition'
                                        ELSE adapter_state_json - 'active_card_ref' - 'pending_card_transition'
                                    END)
                                    ELSE (CASE
                                        WHEN adapter_state_json->'outbound_progress'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                        THEN adapter_state_json - 'active_card_ref' - 'outbound_progress'
                                        ELSE adapter_state_json - 'active_card_ref'
                                    END)
                                END)
                            END) || sqlc.narg(adapter_state_patch)::jsonb) - 'remote_user_id'
                        ELSE
                            (CASE
                                WHEN adapter_state_json->'pending_question_delivery'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                THEN (CASE
                                    WHEN adapter_state_json->'pending_card_transition'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                    THEN (CASE
                                        WHEN adapter_state_json->'outbound_progress'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                        THEN adapter_state_json - 'active_card_ref' - 'outbound_progress' - 'pending_card_transition' - 'pending_question_delivery'
                                        ELSE adapter_state_json - 'active_card_ref' - 'pending_card_transition' - 'pending_question_delivery'
                                    END)
                                    ELSE (CASE
                                        WHEN adapter_state_json->'outbound_progress'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                        THEN adapter_state_json - 'active_card_ref' - 'outbound_progress' - 'pending_question_delivery'
                                        ELSE adapter_state_json - 'active_card_ref' - 'pending_question_delivery'
                                    END)
                                END)
                                ELSE (CASE
                                    WHEN adapter_state_json->'pending_card_transition'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                    THEN (CASE
                                        WHEN adapter_state_json->'outbound_progress'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                        THEN adapter_state_json - 'active_card_ref' - 'outbound_progress' - 'pending_card_transition'
                                        ELSE adapter_state_json - 'active_card_ref' - 'pending_card_transition'
                                    END)
                                    ELSE (CASE
                                        WHEN adapter_state_json->'outbound_progress'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                        THEN adapter_state_json - 'active_card_ref' - 'outbound_progress'
                                        ELSE adapter_state_json - 'active_card_ref'
                                    END)
                                END)
                            END) || sqlc.narg(adapter_state_patch)::jsonb
                    END
                ELSE
                    CASE
                        WHEN adapter_state_json->'pending_question_delivery'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                        THEN (CASE
                            WHEN adapter_state_json->'pending_card_transition'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                            THEN (CASE
                                WHEN adapter_state_json->'outbound_progress'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                THEN adapter_state_json - 'active_card_ref' - 'outbound_progress' - 'pending_card_transition' - 'pending_question_delivery'
                                ELSE adapter_state_json - 'active_card_ref' - 'pending_card_transition' - 'pending_question_delivery'
                            END)
                            ELSE (CASE
                                WHEN adapter_state_json->'outbound_progress'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                THEN adapter_state_json - 'active_card_ref' - 'outbound_progress' - 'pending_question_delivery'
                                ELSE adapter_state_json - 'active_card_ref' - 'pending_question_delivery'
                            END)
                        END)
                        ELSE (CASE
                            WHEN adapter_state_json->'pending_card_transition'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                            THEN (CASE
                                WHEN adapter_state_json->'outbound_progress'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                THEN adapter_state_json - 'active_card_ref' - 'outbound_progress' - 'pending_card_transition'
                                ELSE adapter_state_json - 'active_card_ref' - 'pending_card_transition'
                            END)
                            ELSE (CASE
                                WHEN adapter_state_json->'outbound_progress'->>'roomId' IS DISTINCT FROM sqlc.narg(outbound_room_id)::text
                                THEN adapter_state_json - 'active_card_ref' - 'outbound_progress'
                                ELSE adapter_state_json - 'active_card_ref'
                            END)
                        END)
                    END
            END
        WHEN sqlc.narg(adapter_state_patch)::jsonb IS NOT NULL THEN
            CASE
                WHEN provider <> 'wechat' THEN
                    (adapter_state_json || CASE
                        WHEN sqlc.arg(clear_pending_card)::boolean
                         AND sqlc.narg(clear_pending_card_decision_id)::text IS NOT NULL
                         AND jsonb_typeof(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref') = 'null'
                         AND (
                             (pending_card_json IS NOT NULL
                              AND pending_card_json->>'decisionId' IS DISTINCT FROM sqlc.narg(clear_pending_card_decision_id)::text)
                             OR (jsonb_typeof(adapter_state_json->'active_card_ref') = 'object'
                                 AND adapter_state_json->'active_card_ref'->>'decisionId' IS DISTINCT FROM sqlc.narg(clear_pending_card_decision_id)::text)
                         )
                        THEN sqlc.narg(adapter_state_patch)::jsonb - 'active_card_ref'
                        ELSE sqlc.narg(adapter_state_patch)::jsonb
                    END) - 'remote_user_id'
                WHEN btrim(COALESCE(adapter_state_json->>'remote_user_id', '')) <> '' THEN
                    (adapter_state_json || CASE
                        WHEN sqlc.arg(clear_pending_card)::boolean
                         AND sqlc.narg(clear_pending_card_decision_id)::text IS NOT NULL
                         AND jsonb_typeof(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref') = 'null'
                         AND (
                             (pending_card_json IS NOT NULL
                              AND pending_card_json->>'decisionId' IS DISTINCT FROM sqlc.narg(clear_pending_card_decision_id)::text)
                             OR (jsonb_typeof(adapter_state_json->'active_card_ref') = 'object'
                                 AND adapter_state_json->'active_card_ref'->>'decisionId' IS DISTINCT FROM sqlc.narg(clear_pending_card_decision_id)::text)
                         )
                        THEN sqlc.narg(adapter_state_patch)::jsonb - 'active_card_ref'
                        ELSE sqlc.narg(adapter_state_patch)::jsonb
                    END) || jsonb_build_object('remote_user_id', adapter_state_json->'remote_user_id')
                WHEN btrim(COALESCE(config_json->>'remote_user_id', '')) <> '' THEN
                    (adapter_state_json || CASE
                        WHEN sqlc.arg(clear_pending_card)::boolean
                         AND sqlc.narg(clear_pending_card_decision_id)::text IS NOT NULL
                         AND jsonb_typeof(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref') = 'null'
                         AND (
                             (pending_card_json IS NOT NULL
                              AND pending_card_json->>'decisionId' IS DISTINCT FROM sqlc.narg(clear_pending_card_decision_id)::text)
                             OR (jsonb_typeof(adapter_state_json->'active_card_ref') = 'object'
                                 AND adapter_state_json->'active_card_ref'->>'decisionId' IS DISTINCT FROM sqlc.narg(clear_pending_card_decision_id)::text)
                         )
                        THEN sqlc.narg(adapter_state_patch)::jsonb - 'active_card_ref'
                        ELSE sqlc.narg(adapter_state_patch)::jsonb
                    END) - 'remote_user_id'
                ELSE
                    adapter_state_json || CASE
                        WHEN sqlc.arg(clear_pending_card)::boolean
                         AND sqlc.narg(clear_pending_card_decision_id)::text IS NOT NULL
                         AND jsonb_typeof(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref') = 'null'
                         AND (
                             (pending_card_json IS NOT NULL
                              AND pending_card_json->>'decisionId' IS DISTINCT FROM sqlc.narg(clear_pending_card_decision_id)::text)
                             OR (jsonb_typeof(adapter_state_json->'active_card_ref') = 'object'
                                 AND adapter_state_json->'active_card_ref'->>'decisionId' IS DISTINCT FROM sqlc.narg(clear_pending_card_decision_id)::text)
                         )
                        THEN sqlc.narg(adapter_state_patch)::jsonb - 'active_card_ref'
                        ELSE sqlc.narg(adapter_state_patch)::jsonb
                    END
            END
        ELSE adapter_state_json
    END,
    outbound_room_id = COALESCE(sqlc.narg(outbound_room_id)::text, outbound_room_id),
    outbound_room_seq = CASE
        WHEN outbound_room_id IS NOT NULL
         AND btrim(outbound_room_id) <> ''
         AND sqlc.narg(outbound_room_id)::text IS NOT NULL
         AND outbound_room_id <> sqlc.narg(outbound_room_id)::text
        THEN COALESCE(sqlc.narg(outbound_room_seq)::bigint, 0)
        ELSE GREATEST(outbound_room_seq, COALESCE(sqlc.narg(outbound_room_seq)::bigint, 0))
    END,
    outbound_room_epoch = CASE
        WHEN sqlc.narg(outbound_room_id)::text IS NOT NULL
         AND COALESCE(btrim(outbound_room_id), '') <> btrim(sqlc.narg(outbound_room_id)::text)
        THEN outbound_room_epoch + 1
        ELSE outbound_room_epoch
    END,
    pending_card_json = CASE
        WHEN outbound_room_id IS NOT NULL
         AND btrim(outbound_room_id) <> ''
         AND sqlc.narg(outbound_room_id)::text IS NOT NULL
         AND outbound_room_id <> sqlc.narg(outbound_room_id)::text
        THEN CASE
            WHEN sqlc.arg(clear_pending_card)::boolean THEN
                CASE
                    WHEN sqlc.narg(clear_pending_card_decision_id)::text IS NULL
                      OR pending_card_json->>'decisionId' = sqlc.narg(clear_pending_card_decision_id)::text
                    THEN NULL
                    ELSE pending_card_json
                END
            ELSE sqlc.narg(pending_card_json)::jsonb
        END
        WHEN sqlc.arg(clear_pending_card)::boolean THEN
            CASE
                WHEN sqlc.narg(clear_pending_card_decision_id)::text IS NULL
                  OR pending_card_json->>'decisionId' = sqlc.narg(clear_pending_card_decision_id)::text
                THEN NULL
                ELSE pending_card_json
            END
        WHEN sqlc.narg(pending_card_json)::jsonb IS NOT NULL THEN sqlc.narg(pending_card_json)::jsonb
        ELSE pending_card_json
    END,
    last_inbound_at = CASE
        WHEN sqlc.arg(touch_inbound)::boolean THEN now()
        ELSE last_inbound_at
    END,
    last_outbound_at = CASE
        WHEN sqlc.arg(touch_outbound)::boolean THEN now()
        ELSE last_outbound_at
    END,
    updated_at = now()
FROM target
WHERE im_channel_bindings.id = target.binding_id
  AND im_channel_bindings.enabled = true
  -- Explicit pending_question_delivery WAL-identity CAS: whenever supplied,
  -- DB MUST currently hold a non-null pending_question_delivery object whose
  -- decisionId, sourceExternalId, and (if supplied) stepIndex match exactly.
  -- Rejects empty/cleared WALs and WALs replaced by a newer card B.
  AND (
      (sqlc.narg(expected_question_wal_decision_id)::text IS NULL
       AND sqlc.narg(expected_question_wal_source_external_id)::text IS NULL
       AND sqlc.narg(expected_question_wal_step_index)::bigint IS NULL)
      OR (
          jsonb_typeof(im_channel_bindings.adapter_state_json->'pending_question_delivery') = 'object'
          AND (sqlc.narg(expected_question_wal_decision_id)::text IS NULL
              OR btrim(COALESCE(im_channel_bindings.adapter_state_json->'pending_question_delivery'->>'decisionId', ''))
                 = btrim(sqlc.narg(expected_question_wal_decision_id)::text))
          AND (sqlc.narg(expected_question_wal_source_external_id)::text IS NULL
              OR btrim(COALESCE(im_channel_bindings.adapter_state_json->'pending_question_delivery'->>'sourceExternalId', ''))
                 = btrim(sqlc.narg(expected_question_wal_source_external_id)::text))
          AND (sqlc.narg(expected_question_wal_step_index)::bigint IS NULL
              OR (
                  COALESCE(
                      im_channel_bindings.adapter_state_json->'pending_question_delivery'->>'stepIndex',
                      im_channel_bindings.adapter_state_json->'pending_question_delivery'->>'questionIndex',
                      ''
                  ) ~ '^[0-9]+$'
                  AND COALESCE(
                      im_channel_bindings.adapter_state_json->'pending_question_delivery'->>'stepIndex',
                      im_channel_bindings.adapter_state_json->'pending_question_delivery'->>'questionIndex'
                  )::bigint = sqlc.narg(expected_question_wal_step_index)::bigint
              ))
      )
  )
  -- Explicit outbound_progress.inFlightIntent identity CAS: whenever supplied,
  -- DB MUST currently hold an outbound_progress object with an inFlightIntent
  -- whose intentId matches exactly and NO ambiguousDelivery marker.
  AND (
      sqlc.narg(expected_outbound_intent_id)::text IS NULL
      OR (
          jsonb_typeof(im_channel_bindings.adapter_state_json->'outbound_progress') = 'object'
          AND jsonb_typeof(im_channel_bindings.adapter_state_json->'outbound_progress'->'inFlightIntent') = 'object'
          AND jsonb_typeof(im_channel_bindings.adapter_state_json->'outbound_progress'->'ambiguousDelivery') IS DISTINCT FROM 'object'
          AND btrim(COALESCE(im_channel_bindings.adapter_state_json->'outbound_progress'->'inFlightIntent'->>'intentId', ''))
              = btrim(sqlc.narg(expected_outbound_intent_id)::text)
      )
  )
  -- Atomic mutual exclusion and monotonic watermark/step guard for ALL
  -- outbound_progress mutations without expected_outbound_intent_id
  -- (clears, ordinary progress writes, and arming new inFlightIntents):
  -- 1. Reject with 409 whenever DB currently holds an active unsettled
  --    inFlightIntent (or when arming a new inFlightIntent while DB holds an
  --    ambiguousDelivery marker), using strictly two-valued IS DISTINCT FROM
  --    predicates to avoid SQL three-valued NULL traps when keys are absent.
  -- 2. Clearing outbound_progress (null) MUST NOT erase an active unfinished
  --    same-room outbound_progress (roomSeq > outbound_room_seq) unless
  --    incoming outbound_room_seq monotonically covers that progress roomSeq.
  -- 3. Ordinary outbound_progress object writes AND arming new inFlightIntents
  --    MUST target roomSeq strictly above outbound_room_seq, match the bound
  --    room, never regress an active unfinished same-room outbound_progress
  --    (roomSeq, sentChunks, cardSent, cardPersisted, sentHtmlAttachments,
  --    sentDocuments, ambiguousDelivery), and when arming MUST target a
  --    stage/index not already completed.
  AND (
      sqlc.narg(expected_outbound_intent_id)::text IS NOT NULL
      OR sqlc.narg(adapter_state_patch)::jsonb IS NULL
      OR jsonb_typeof(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress') IS NULL
      OR (
          -- Cross-room switch (dual-field CAS guarded below) resets the old room's progress.
          outbound_room_id IS NOT NULL
          AND btrim(outbound_room_id) <> ''
          AND sqlc.narg(outbound_room_id)::text IS NOT NULL
          AND btrim(outbound_room_id) <> btrim(sqlc.narg(outbound_room_id)::text)
      )
      OR (
          (
              jsonb_typeof(im_channel_bindings.adapter_state_json->'outbound_progress') IS DISTINCT FROM 'object'
              OR (
                  (
                      jsonb_typeof(im_channel_bindings.adapter_state_json->'outbound_progress'->'inFlightIntent') IS DISTINCT FROM 'object'
                      OR jsonb_typeof(im_channel_bindings.adapter_state_json->'outbound_progress'->'ambiguousDelivery') IS NOT DISTINCT FROM 'object'
                  )
                  AND (
                      jsonb_typeof(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress') IS DISTINCT FROM 'object'
                      OR jsonb_typeof(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->'inFlightIntent') IS DISTINCT FROM 'object'
                      OR jsonb_typeof(im_channel_bindings.adapter_state_json->'outbound_progress'->'ambiguousDelivery') IS DISTINCT FROM 'object'
                  )
              )
          )
          AND (
              (
                  -- Clear outbound_progress (e.g. outbound_progress: null): reject with 409
                  -- if DB holds an unfinished same-room outbound_progress at a higher seq
                  -- than incoming outbound_room_seq (or incoming omits outbound_room_seq).
                  jsonb_typeof(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress') IS DISTINCT FROM 'object'
                  AND (
                      jsonb_typeof(im_channel_bindings.adapter_state_json->'outbound_progress') IS DISTINCT FROM 'object'
                      OR (
                          outbound_room_id IS NOT NULL
                          AND btrim(outbound_room_id) <> ''
                          AND btrim(COALESCE(im_channel_bindings.adapter_state_json->'outbound_progress'->>'roomId', ''))
                              <> btrim(outbound_room_id)
                      )
                      OR (CASE WHEN COALESCE(im_channel_bindings.adapter_state_json->'outbound_progress'->>'roomSeq', '') ~ '^[0-9]+$'
                               THEN (im_channel_bindings.adapter_state_json->'outbound_progress'->>'roomSeq')::bigint ELSE 0 END)
                         <= im_channel_bindings.outbound_room_seq
                      OR (
                          sqlc.narg(outbound_room_seq)::bigint IS NOT NULL
                          AND sqlc.narg(outbound_room_seq)::bigint
                              >= (CASE WHEN COALESCE(im_channel_bindings.adapter_state_json->'outbound_progress'->>'roomSeq', '') ~ '^[0-9]+$'
                                       THEN (im_channel_bindings.adapter_state_json->'outbound_progress'->>'roomSeq')::bigint ELSE 0 END)
                      )
                  )
              )
              OR (
                  -- Object write (ordinary progress update OR arming a new inFlightIntent):
                  -- enforce monotonic (roomSeq, step counters) CAS against watermark and DB progress.
                  jsonb_typeof(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress') IS NOT DISTINCT FROM 'object'
                  AND (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->>'roomSeq', '') ~ '^[0-9]+$'
                            THEN (sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->>'roomSeq')::bigint ELSE -1 END)
                      > im_channel_bindings.outbound_room_seq
                  AND (
                      outbound_room_id IS NULL
                      OR btrim(outbound_room_id) = ''
                      OR btrim(COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->>'roomId', '')) = btrim(outbound_room_id)
                  )
                  AND (
                      jsonb_typeof(im_channel_bindings.adapter_state_json->'outbound_progress') IS DISTINCT FROM 'object'
                      OR btrim(COALESCE(im_channel_bindings.adapter_state_json->'outbound_progress'->>'roomId', ''))
                         <> btrim(COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->>'roomId', ''))
                      OR (CASE WHEN COALESCE(im_channel_bindings.adapter_state_json->'outbound_progress'->>'roomSeq', '') ~ '^[0-9]+$'
                               THEN (im_channel_bindings.adapter_state_json->'outbound_progress'->>'roomSeq')::bigint ELSE 0 END)
                         <= im_channel_bindings.outbound_room_seq
                      OR (
                          jsonb_typeof(im_channel_bindings.adapter_state_json->'outbound_progress'->'ambiguousDelivery') IS DISTINCT FROM 'object'
                          AND (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->>'roomSeq', '') ~ '^[0-9]+$'
                                    THEN (sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->>'roomSeq')::bigint ELSE -1 END)
                              > (CASE WHEN COALESCE(im_channel_bindings.adapter_state_json->'outbound_progress'->>'roomSeq', '') ~ '^[0-9]+$'
                                      THEN (im_channel_bindings.adapter_state_json->'outbound_progress'->>'roomSeq')::bigint ELSE 0 END)
                      )
                      OR (
                          (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->>'roomSeq', '') ~ '^[0-9]+$'
                                THEN (sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->>'roomSeq')::bigint ELSE -1 END)
                          = (CASE WHEN COALESCE(im_channel_bindings.adapter_state_json->'outbound_progress'->>'roomSeq', '') ~ '^[0-9]+$'
                                  THEN (im_channel_bindings.adapter_state_json->'outbound_progress'->>'roomSeq')::bigint ELSE 0 END)
                          AND (
                              jsonb_typeof(im_channel_bindings.adapter_state_json->'outbound_progress'->'ambiguousDelivery') IS DISTINCT FROM 'object'
                              OR jsonb_typeof(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->'ambiguousDelivery') IS NOT DISTINCT FROM 'object'
                          )
                          AND (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->>'sentChunks', '') ~ '^[0-9]+$'
                                    THEN (sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->>'sentChunks')::bigint ELSE 0 END)
                              >= (CASE WHEN COALESCE(im_channel_bindings.adapter_state_json->'outbound_progress'->>'sentChunks', '') ~ '^[0-9]+$'
                                       THEN (im_channel_bindings.adapter_state_json->'outbound_progress'->>'sentChunks')::bigint ELSE 0 END)
                          AND (
                              COALESCE(im_channel_bindings.adapter_state_json->'outbound_progress'->>'cardSent', 'false') <> 'true'
                              OR COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->>'cardSent', 'false') = 'true'
                          )
                          AND (
                              COALESCE(im_channel_bindings.adapter_state_json->'outbound_progress'->>'cardPersisted', 'false') <> 'true'
                              OR COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->>'cardPersisted', 'false') = 'true'
                          )
                          AND (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->>'sentHtmlAttachments', '') ~ '^[0-9]+$'
                                    THEN (sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->>'sentHtmlAttachments')::bigint ELSE 0 END)
                              >= (CASE WHEN COALESCE(im_channel_bindings.adapter_state_json->'outbound_progress'->>'sentHtmlAttachments', '') ~ '^[0-9]+$'
                                       THEN (im_channel_bindings.adapter_state_json->'outbound_progress'->>'sentHtmlAttachments')::bigint ELSE 0 END)
                          AND (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->>'sentDocuments', '') ~ '^[0-9]+$'
                                    THEN (sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->>'sentDocuments')::bigint ELSE 0 END)
                              >= (CASE WHEN COALESCE(im_channel_bindings.adapter_state_json->'outbound_progress'->>'sentDocuments', '') ~ '^[0-9]+$'
                                       THEN (im_channel_bindings.adapter_state_json->'outbound_progress'->>'sentDocuments')::bigint ELSE 0 END)
                      )
                  )
                  AND (
                      jsonb_typeof(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->'inFlightIntent') IS DISTINCT FROM 'object'
                      OR (
                          (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->>'roomSeq', '') ~ '^[0-9]+$'
                                THEN (sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->>'roomSeq')::bigint ELSE -1 END)
                          = (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->'inFlightIntent'->>'roomSeq', '') ~ '^[0-9]+$'
                                  THEN (sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->'inFlightIntent'->>'roomSeq')::bigint ELSE -2 END)
                          AND (
                              outbound_room_id IS NULL
                              OR btrim(outbound_room_id) = ''
                              OR btrim(COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->'inFlightIntent'->>'roomId', '')) = btrim(outbound_room_id)
                          )
                          AND COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->'inFlightIntent'->>'stage', '') IN (
                              'chunk', 'card', 'html_attachment', 'html_fallback', 'document', 'document_fallback'
                          )
                          AND COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->'inFlightIntent'->>'index', '') ~ '^[0-9]+$'
                          AND (
                              jsonb_typeof(im_channel_bindings.adapter_state_json->'outbound_progress') IS DISTINCT FROM 'object'
                              OR btrim(COALESCE(im_channel_bindings.adapter_state_json->'outbound_progress'->>'roomId', ''))
                                 <> btrim(COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->>'roomId', ''))
                              OR (CASE WHEN COALESCE(im_channel_bindings.adapter_state_json->'outbound_progress'->>'roomSeq', '') ~ '^[0-9]+$'
                                       THEN (im_channel_bindings.adapter_state_json->'outbound_progress'->>'roomSeq')::bigint ELSE 0 END)
                                 <= im_channel_bindings.outbound_room_seq
                              OR (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->>'roomSeq', '') ~ '^[0-9]+$'
                                       THEN (sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->>'roomSeq')::bigint ELSE -1 END)
                                 > (CASE WHEN COALESCE(im_channel_bindings.adapter_state_json->'outbound_progress'->>'roomSeq', '') ~ '^[0-9]+$'
                                         THEN (im_channel_bindings.adapter_state_json->'outbound_progress'->>'roomSeq')::bigint ELSE 0 END)
                              OR (
                                  CASE COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->'inFlightIntent'->>'stage', '')
                                      WHEN 'chunk' THEN
                                          (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->'inFlightIntent'->>'index', '') ~ '^[0-9]+$'
                                                THEN (sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->'inFlightIntent'->>'index')::bigint ELSE -1 END)
                                          >= (CASE WHEN COALESCE(im_channel_bindings.adapter_state_json->'outbound_progress'->>'sentChunks', '') ~ '^[0-9]+$'
                                                   THEN (im_channel_bindings.adapter_state_json->'outbound_progress'->>'sentChunks')::bigint ELSE 0 END)
                                      WHEN 'card' THEN
                                          COALESCE(im_channel_bindings.adapter_state_json->'outbound_progress'->>'cardSent', 'false') <> 'true'
                                      WHEN 'html_attachment' THEN
                                          (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->'inFlightIntent'->>'index', '') ~ '^[0-9]+$'
                                                THEN (sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->'inFlightIntent'->>'index')::bigint ELSE -1 END)
                                          >= (CASE WHEN COALESCE(im_channel_bindings.adapter_state_json->'outbound_progress'->>'sentHtmlAttachments', '') ~ '^[0-9]+$'
                                                   THEN (im_channel_bindings.adapter_state_json->'outbound_progress'->>'sentHtmlAttachments')::bigint ELSE 0 END)
                                      WHEN 'html_fallback' THEN
                                          (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->'inFlightIntent'->>'index', '') ~ '^[0-9]+$'
                                                THEN (sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->'inFlightIntent'->>'index')::bigint ELSE -1 END)
                                          >= (CASE WHEN COALESCE(im_channel_bindings.adapter_state_json->'outbound_progress'->>'sentHtmlAttachments', '') ~ '^[0-9]+$'
                                                   THEN (im_channel_bindings.adapter_state_json->'outbound_progress'->>'sentHtmlAttachments')::bigint ELSE 0 END)
                                      WHEN 'document' THEN
                                          (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->'inFlightIntent'->>'index', '') ~ '^[0-9]+$'
                                                THEN (sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->'inFlightIntent'->>'index')::bigint ELSE -1 END)
                                          >= (CASE WHEN COALESCE(im_channel_bindings.adapter_state_json->'outbound_progress'->>'sentDocuments', '') ~ '^[0-9]+$'
                                                   THEN (im_channel_bindings.adapter_state_json->'outbound_progress'->>'sentDocuments')::bigint ELSE 0 END)
                                      WHEN 'document_fallback' THEN
                                          (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->'inFlightIntent'->>'index', '') ~ '^[0-9]+$'
                                                THEN (sqlc.narg(adapter_state_patch)::jsonb->'outbound_progress'->'inFlightIntent'->>'index')::bigint ELSE -1 END)
                                          >= (CASE WHEN COALESCE(im_channel_bindings.adapter_state_json->'outbound_progress'->>'sentDocuments', '') ~ '^[0-9]+$'
                                                   THEN (im_channel_bindings.adapter_state_json->'outbound_progress'->>'sentDocuments')::bigint ELSE 0 END)
                                      ELSE false
                                  END
                              )
                          )
                      )
                  )
              )
          )
      )
  )
  -- Explicit expected_outbound_room_id CAS: whenever supplied, MUST match current persisted room.
  AND (
      sqlc.narg(expected_outbound_room_id)::text IS NULL
      OR COALESCE(btrim(outbound_room_id), '') = btrim(sqlc.narg(expected_outbound_room_id)::text)
  )
  -- Explicit monotonic outbound_room_epoch CAS: whenever supplied, MUST match current room epoch.
  AND (
      sqlc.narg(expected_outbound_room_epoch)::bigint IS NULL
      OR outbound_room_epoch = sqlc.narg(expected_outbound_room_epoch)::bigint
  )
  -- Mandatory dual-field CAS for ANY outbound_room_id change (both initial assignment
  -- from NULL/empty and cross-room switches): caller MUST explicitly provide BOTH
  -- expected_outbound_room_id AND expected_outbound_room_epoch matching the current row,
  -- closing R1 -> R2 -> R1 ABA late-switch attacks.
  AND (
      sqlc.narg(outbound_room_id)::text IS NULL
      OR COALESCE(btrim(outbound_room_id), '') = btrim(sqlc.narg(outbound_room_id)::text)
      OR (
          sqlc.narg(expected_outbound_room_id)::text IS NOT NULL
          AND COALESCE(btrim(outbound_room_id), '') = btrim(sqlc.narg(expected_outbound_room_id)::text)
          AND sqlc.narg(expected_outbound_room_epoch)::bigint IS NOT NULL
          AND outbound_room_epoch = sqlc.narg(expected_outbound_room_epoch)::bigint
      )
  )
  AND (
      -- Cross-room switch: NEVER allowed without explicit dual-field CAS
      -- (expected_outbound_room_id AND expected_outbound_room_epoch) proving both
      -- the currently persisted room and monotonic epoch, AND still rejects closed
      -- decisions and mismatched card/ref.
      (
          outbound_room_id IS NOT NULL
          AND btrim(outbound_room_id) <> ''
          AND sqlc.narg(outbound_room_id)::text IS NOT NULL
          AND btrim(outbound_room_id) <> btrim(sqlc.narg(outbound_room_id)::text)
          AND sqlc.narg(expected_outbound_room_id)::text IS NOT NULL
          AND btrim(outbound_room_id) = btrim(sqlc.narg(expected_outbound_room_id)::text)
          AND sqlc.narg(expected_outbound_room_epoch)::bigint IS NOT NULL
          AND outbound_room_epoch = sqlc.narg(expected_outbound_room_epoch)::bigint
          -- Decision-scoped card clears (clear_pending_card_decision_id) MUST NEVER
          -- initiate a cross-room switch or wipe another room's active card.
          AND sqlc.narg(clear_pending_card_decision_id)::text IS NULL
          AND (
              sqlc.arg(clear_pending_card)::boolean
              OR sqlc.narg(pending_card_json)::jsonb IS NULL
              OR NOT EXISTS (
                  SELECT 1
                  FROM decisions d
                  WHERE d.id = btrim(COALESCE(sqlc.narg(pending_card_json)::jsonb->>'decisionId', ''))
                    AND d.status <> 'pending'
              )
          )
          AND (
              sqlc.arg(clear_pending_card)::boolean
              OR jsonb_typeof(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref') IS DISTINCT FROM 'object'
              OR (
                  NOT EXISTS (
                      SELECT 1
                      FROM decisions d
                      WHERE d.id = btrim(COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'decisionId', ''))
                        AND d.status <> 'pending'
                  )
                  AND (
                      sqlc.narg(pending_card_json)::jsonb IS NULL
                      OR (
                          (sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'decisionId') = (sqlc.narg(pending_card_json)::jsonb->>'decisionId')
                          AND (
                              sqlc.narg(pending_card_json)::jsonb->>'kind' <> 'question'
                              OR COALESCE(
                                  (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'stepIndex', sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'questionIndex', sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'question_index', '') ~ '^[0-9]+$' THEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'stepIndex', sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'questionIndex', sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'question_index')::bigint END)
                                  = (CASE WHEN COALESCE(sqlc.narg(pending_card_json)::jsonb->>'currentIndex', sqlc.narg(pending_card_json)::jsonb->>'questionIndex', sqlc.narg(pending_card_json)::jsonb->>'question_index', '') ~ '^[0-9]+$' THEN COALESCE(sqlc.narg(pending_card_json)::jsonb->>'currentIndex', sqlc.narg(pending_card_json)::jsonb->>'questionIndex', sqlc.narg(pending_card_json)::jsonb->>'question_index')::bigint ELSE 0 END),
                                  true
                              )
                          )
                      )
                  )
              )
          )
      )
      OR (
          -- Same-room (or initial room assignment from NULL/empty): reject any unproven cross-room write!
          NOT (
              outbound_room_id IS NOT NULL
              AND btrim(outbound_room_id) <> ''
              AND sqlc.narg(outbound_room_id)::text IS NOT NULL
              AND outbound_room_id <> sqlc.narg(outbound_room_id)::text
          )
          -- Reject stale outbound watermark updates carrying pending_card or active_card_ref mutations.
          AND NOT (
              sqlc.narg(outbound_room_seq)::bigint IS NOT NULL
              AND sqlc.narg(outbound_room_seq)::bigint < outbound_room_seq
              AND (
                  sqlc.narg(pending_card_json)::jsonb IS NOT NULL
                  OR jsonb_typeof(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref') IS NOT NULL
              )
          )
          -- Monotonic CAS guard on pending_card_json writes (reject version, question index, card_state_version regression, or closed decision resurrection).
          AND (
              sqlc.arg(clear_pending_card)::boolean
              OR sqlc.narg(pending_card_json)::jsonb IS NULL
              OR (
                  NOT EXISTS (
                      SELECT 1
                      FROM decisions d
                      WHERE d.id = btrim(COALESCE(sqlc.narg(pending_card_json)::jsonb->>'decisionId', ''))
                        AND d.status <> 'pending'
                  )
                  AND (
                      pending_card_json IS NULL
                      OR btrim(COALESCE(pending_card_json->>'decisionId', '')) = ''
                      OR pending_card_json->>'decisionId' IS DISTINCT FROM sqlc.narg(pending_card_json)::jsonb->>'decisionId'
                      OR (
                          (CASE WHEN COALESCE(sqlc.narg(pending_card_json)::jsonb->>'version', '') ~ '^[0-9]+$' THEN (sqlc.narg(pending_card_json)::jsonb->>'version')::bigint ELSE 0 END)
                          >= (CASE WHEN COALESCE(pending_card_json->>'version', '') ~ '^[0-9]+$' THEN (pending_card_json->>'version')::bigint ELSE 0 END)
                          AND NOT (
                              (CASE WHEN COALESCE(sqlc.narg(pending_card_json)::jsonb->>'version', '') ~ '^[0-9]+$' THEN (sqlc.narg(pending_card_json)::jsonb->>'version')::bigint ELSE 0 END)
                              = (CASE WHEN COALESCE(pending_card_json->>'version', '') ~ '^[0-9]+$' THEN (pending_card_json->>'version')::bigint ELSE 0 END)
                              AND pending_card_json->>'kind' = 'question'
                              AND sqlc.narg(pending_card_json)::jsonb->>'kind' = 'question'
                              AND (CASE WHEN COALESCE(sqlc.narg(pending_card_json)::jsonb->>'currentIndex', sqlc.narg(pending_card_json)::jsonb->>'questionIndex', sqlc.narg(pending_card_json)::jsonb->>'question_index', '') ~ '^[0-9]+$' THEN COALESCE(sqlc.narg(pending_card_json)::jsonb->>'currentIndex', sqlc.narg(pending_card_json)::jsonb->>'questionIndex', sqlc.narg(pending_card_json)::jsonb->>'question_index')::bigint ELSE 0 END)
                                < (CASE WHEN COALESCE(pending_card_json->>'currentIndex', pending_card_json->>'questionIndex', pending_card_json->>'question_index', '') ~ '^[0-9]+$' THEN COALESCE(pending_card_json->>'currentIndex', pending_card_json->>'questionIndex', pending_card_json->>'question_index')::bigint ELSE 0 END)
                          )
                          AND NOT (
                              (CASE WHEN COALESCE(sqlc.narg(pending_card_json)::jsonb->>'version', '') ~ '^[0-9]+$' THEN (sqlc.narg(pending_card_json)::jsonb->>'version')::bigint ELSE 0 END)
                              = (CASE WHEN COALESCE(pending_card_json->>'version', '') ~ '^[0-9]+$' THEN (pending_card_json->>'version')::bigint ELSE 0 END)
                              AND (
                                  pending_card_json->>'kind' <> 'question'
                                  OR sqlc.narg(pending_card_json)::jsonb->>'kind' <> 'question'
                                  OR (CASE WHEN COALESCE(sqlc.narg(pending_card_json)::jsonb->>'currentIndex', sqlc.narg(pending_card_json)::jsonb->>'questionIndex', sqlc.narg(pending_card_json)::jsonb->>'question_index', '') ~ '^[0-9]+$' THEN COALESCE(sqlc.narg(pending_card_json)::jsonb->>'currentIndex', sqlc.narg(pending_card_json)::jsonb->>'questionIndex', sqlc.narg(pending_card_json)::jsonb->>'question_index')::bigint ELSE 0 END)
                                   = (CASE WHEN COALESCE(pending_card_json->>'currentIndex', pending_card_json->>'questionIndex', pending_card_json->>'question_index', '') ~ '^[0-9]+$' THEN COALESCE(pending_card_json->>'currentIndex', pending_card_json->>'questionIndex', pending_card_json->>'question_index')::bigint ELSE 0 END)
                              )
                              AND (CASE WHEN COALESCE(pending_card_json->>'cardStateVersion', pending_card_json->>'card_state_version', '') ~ '^[0-9]+$' THEN COALESCE(pending_card_json->>'cardStateVersion', pending_card_json->>'card_state_version')::bigint ELSE 0 END) > 0
                              AND (CASE WHEN COALESCE(sqlc.narg(pending_card_json)::jsonb->>'cardStateVersion', sqlc.narg(pending_card_json)::jsonb->>'card_state_version', '') ~ '^[0-9]+$' THEN COALESCE(sqlc.narg(pending_card_json)::jsonb->>'cardStateVersion', sqlc.narg(pending_card_json)::jsonb->>'card_state_version')::bigint ELSE 0 END)
                                < (CASE WHEN COALESCE(pending_card_json->>'cardStateVersion', pending_card_json->>'card_state_version', '') ~ '^[0-9]+$' THEN COALESCE(pending_card_json->>'cardStateVersion', pending_card_json->>'card_state_version')::bigint ELSE 0 END)
                          )
                      )
                  )
                  AND (
                      jsonb_typeof(adapter_state_json->'active_card_ref') IS DISTINCT FROM 'object'
                      OR adapter_state_json->'active_card_ref'->>'decisionId' IS DISTINCT FROM sqlc.narg(pending_card_json)::jsonb->>'decisionId'
                      OR (
                          NOT COALESCE(
                              (CASE WHEN COALESCE(sqlc.narg(pending_card_json)::jsonb->>'version', '') ~ '^[0-9]+$' THEN (sqlc.narg(pending_card_json)::jsonb->>'version')::bigint END)
                              < (CASE WHEN COALESCE(adapter_state_json->'active_card_ref'->>'version', '') ~ '^[0-9]+$' THEN (adapter_state_json->'active_card_ref'->>'version')::bigint END),
                              false
                          )
                          AND NOT (
                              COALESCE(
                                  (CASE WHEN COALESCE(sqlc.narg(pending_card_json)::jsonb->>'version', '') ~ '^[0-9]+$' THEN (sqlc.narg(pending_card_json)::jsonb->>'version')::bigint END)
                                  = (CASE WHEN COALESCE(adapter_state_json->'active_card_ref'->>'version', '') ~ '^[0-9]+$' THEN (adapter_state_json->'active_card_ref'->>'version')::bigint END),
                                  true
                              )
                              AND sqlc.narg(pending_card_json)::jsonb->>'kind' = 'question'
                              AND COALESCE(
                                  (CASE WHEN COALESCE(sqlc.narg(pending_card_json)::jsonb->>'currentIndex', sqlc.narg(pending_card_json)::jsonb->>'questionIndex', sqlc.narg(pending_card_json)::jsonb->>'question_index', '') ~ '^[0-9]+$' THEN COALESCE(sqlc.narg(pending_card_json)::jsonb->>'currentIndex', sqlc.narg(pending_card_json)::jsonb->>'questionIndex', sqlc.narg(pending_card_json)::jsonb->>'question_index')::bigint ELSE 0 END)
                                  < (CASE WHEN COALESCE(adapter_state_json->'active_card_ref'->>'stepIndex', adapter_state_json->'active_card_ref'->>'questionIndex', adapter_state_json->'active_card_ref'->>'question_index', '') ~ '^[0-9]+$' THEN COALESCE(adapter_state_json->'active_card_ref'->>'stepIndex', adapter_state_json->'active_card_ref'->>'questionIndex', adapter_state_json->'active_card_ref'->>'question_index')::bigint END),
                                  false
                              )
                          )
                      )
                  )
              )
          )
          -- Monotonic CAS guard on active_card_ref object writes (consistent with incoming pending_card and non-regressive against persisted card/ref).
          AND (
              sqlc.arg(clear_pending_card)::boolean
              OR jsonb_typeof(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref') IS DISTINCT FROM 'object'
              OR (
                  NOT EXISTS (
                      SELECT 1
                      FROM decisions d
                      WHERE d.id = btrim(COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'decisionId', ''))
                        AND d.status <> 'pending'
                  )
                  AND (
                      sqlc.narg(pending_card_json)::jsonb IS NULL
                      OR (
                          (sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'decisionId') = (sqlc.narg(pending_card_json)::jsonb->>'decisionId')
                          AND (
                              sqlc.narg(pending_card_json)::jsonb->>'kind' <> 'question'
                              OR COALESCE(
                                  (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'stepIndex', sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'questionIndex', sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'question_index', '') ~ '^[0-9]+$' THEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'stepIndex', sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'questionIndex', sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'question_index')::bigint END)
                                  = (CASE WHEN COALESCE(sqlc.narg(pending_card_json)::jsonb->>'currentIndex', sqlc.narg(pending_card_json)::jsonb->>'questionIndex', sqlc.narg(pending_card_json)::jsonb->>'question_index', '') ~ '^[0-9]+$' THEN COALESCE(sqlc.narg(pending_card_json)::jsonb->>'currentIndex', sqlc.narg(pending_card_json)::jsonb->>'questionIndex', sqlc.narg(pending_card_json)::jsonb->>'question_index')::bigint ELSE 0 END),
                                  true
                              )
                          )
                      )
                  )
                  AND (
                      pending_card_json IS NULL
                      OR btrim(COALESCE(pending_card_json->>'decisionId', '')) = ''
                      OR (
                          sqlc.narg(pending_card_json)::jsonb IS NOT NULL
                          AND pending_card_json->>'decisionId' IS DISTINCT FROM (sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'decisionId')
                      )
                      OR (
                          pending_card_json->>'decisionId' = (sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'decisionId')
                          AND NOT COALESCE(
                              (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'version', '') ~ '^[0-9]+$' THEN (sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'version')::bigint END)
                              < (CASE WHEN COALESCE(pending_card_json->>'version', '') ~ '^[0-9]+$' THEN (pending_card_json->>'version')::bigint END),
                              false
                          )
                          AND NOT (
                              COALESCE(
                                  (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'version', '') ~ '^[0-9]+$' THEN (sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'version')::bigint END)
                                  = (CASE WHEN COALESCE(pending_card_json->>'version', '') ~ '^[0-9]+$' THEN (pending_card_json->>'version')::bigint END),
                                  true
                              )
                              AND pending_card_json->>'kind' = 'question'
                              AND COALESCE(
                                  (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'stepIndex', sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'questionIndex', sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'question_index', '') ~ '^[0-9]+$' THEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'stepIndex', sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'questionIndex', sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'question_index')::bigint END)
                                  < (CASE WHEN COALESCE(pending_card_json->>'currentIndex', pending_card_json->>'questionIndex', pending_card_json->>'question_index', '') ~ '^[0-9]+$' THEN COALESCE(pending_card_json->>'currentIndex', pending_card_json->>'questionIndex', pending_card_json->>'question_index')::bigint ELSE 0 END),
                                  false
                              )
                          )
                      )
                  )
                  AND (
                      jsonb_typeof(adapter_state_json->'active_card_ref') IS DISTINCT FROM 'object'
                      OR adapter_state_json->'active_card_ref'->>'decisionId' IS DISTINCT FROM (sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'decisionId')
                      OR (
                          NOT COALESCE(
                              (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'version', '') ~ '^[0-9]+$' THEN (sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'version')::bigint END)
                              < (CASE WHEN COALESCE(adapter_state_json->'active_card_ref'->>'version', '') ~ '^[0-9]+$' THEN (adapter_state_json->'active_card_ref'->>'version')::bigint END),
                              false
                          )
                          AND NOT (
                              COALESCE(
                                  (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'version', '') ~ '^[0-9]+$' THEN (sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'version')::bigint END)
                                  = (CASE WHEN COALESCE(adapter_state_json->'active_card_ref'->>'version', '') ~ '^[0-9]+$' THEN (adapter_state_json->'active_card_ref'->>'version')::bigint END),
                                  true
                              )
                              AND COALESCE(
                                  (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'stepIndex', sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'questionIndex', sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'question_index', '') ~ '^[0-9]+$' THEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'stepIndex', sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'questionIndex', sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'question_index')::bigint END)
                                  < (CASE WHEN COALESCE(adapter_state_json->'active_card_ref'->>'stepIndex', adapter_state_json->'active_card_ref'->>'questionIndex', adapter_state_json->'active_card_ref'->>'question_index', '') ~ '^[0-9]+$' THEN COALESCE(adapter_state_json->'active_card_ref'->>'stepIndex', adapter_state_json->'active_card_ref'->>'questionIndex', adapter_state_json->'active_card_ref'->>'question_index')::bigint END),
                                  false
                              )
                          )
                          AND NOT (
                              COALESCE(
                                  (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'version', '') ~ '^[0-9]+$' THEN (sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'version')::bigint END)
                                  = (CASE WHEN COALESCE(adapter_state_json->'active_card_ref'->>'version', '') ~ '^[0-9]+$' THEN (adapter_state_json->'active_card_ref'->>'version')::bigint END),
                                  true
                              )
                              AND COALESCE(
                                  (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'stepIndex', sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'questionIndex', sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'question_index', '') ~ '^[0-9]+$' THEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'stepIndex', sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'questionIndex', sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'question_index')::bigint END)
                                  = (CASE WHEN COALESCE(adapter_state_json->'active_card_ref'->>'stepIndex', adapter_state_json->'active_card_ref'->>'questionIndex', adapter_state_json->'active_card_ref'->>'question_index', '') ~ '^[0-9]+$' THEN COALESCE(adapter_state_json->'active_card_ref'->>'stepIndex', adapter_state_json->'active_card_ref'->>'questionIndex', adapter_state_json->'active_card_ref'->>'question_index')::bigint END),
                                  true
                              )
                              AND (CASE WHEN COALESCE(adapter_state_json->'active_card_ref'->>'cardStateVersion', adapter_state_json->'active_card_ref'->>'card_state_version', '') ~ '^[0-9]+$' THEN COALESCE(adapter_state_json->'active_card_ref'->>'cardStateVersion', adapter_state_json->'active_card_ref'->>'card_state_version')::bigint ELSE 0 END) > 0
                              AND (CASE WHEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'cardStateVersion', sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'card_state_version', '') ~ '^[0-9]+$' THEN COALESCE(sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'cardStateVersion', sqlc.narg(adapter_state_patch)::jsonb->'active_card_ref'->>'card_state_version')::bigint ELSE 0 END)
                                < (CASE WHEN COALESCE(adapter_state_json->'active_card_ref'->>'cardStateVersion', adapter_state_json->'active_card_ref'->>'card_state_version', '') ~ '^[0-9]+$' THEN COALESCE(adapter_state_json->'active_card_ref'->>'cardStateVersion', adapter_state_json->'active_card_ref'->>'card_state_version')::bigint ELSE 0 END)
                          )
                      )
                  )
              )
          )
      )
  )
RETURNING
    im_channel_bindings.runtime_status,
    im_channel_bindings.runtime_error_code,
    im_channel_bindings.cooldown_until,
    (sqlc.arg(conditional_runtime_clear)::boolean AND target.runtime_clear_matched)::boolean AS runtime_cleared,
    im_channel_bindings.pending_card_json,
    (CASE
        WHEN jsonb_typeof(im_channel_bindings.adapter_state_json->'active_card_ref') = 'object'
        THEN im_channel_bindings.adapter_state_json->'active_card_ref'
        ELSE NULL::jsonb
    END)::jsonb AS active_card_ref_json
)
SELECT
    runtime_status,
    runtime_error_code,
    cooldown_until,
    runtime_cleared,
    pending_card_json,
    active_card_ref_json
FROM updated;

-- name: ClearIMChannelPendingCardByDecision :exec
UPDATE im_channel_bindings
SET pending_card_json = NULL,
    adapter_state_json = CASE
        WHEN jsonb_typeof(adapter_state_json->'active_card_ref') = 'object'
         AND adapter_state_json->'active_card_ref'->>'decisionId' = sqlc.arg(decision_id)::text
        THEN adapter_state_json || '{"active_card_ref": null}'::jsonb
        ELSE adapter_state_json
    END,
    updated_at = now()
WHERE id = sqlc.arg(id)::text
  AND pending_card_json->>'decisionId' = sqlc.arg(decision_id)::text;

-- name: MergeIMChannelAdapterState :exec
UPDATE im_channel_bindings
SET adapter_state_json = CASE
        WHEN sqlc.narg(adapter_state_patch)::jsonb IS NOT NULL THEN
            CASE
                WHEN provider <> 'wechat'
                THEN (adapter_state_json || sqlc.narg(adapter_state_patch)::jsonb) - 'remote_user_id'
                WHEN btrim(COALESCE(adapter_state_json->>'remote_user_id', '')) <> ''
                THEN (adapter_state_json || sqlc.narg(adapter_state_patch)::jsonb)
                     || jsonb_build_object('remote_user_id', adapter_state_json->'remote_user_id')
                WHEN btrim(COALESCE(config_json->>'remote_user_id', '')) <> ''
                THEN (adapter_state_json || sqlc.narg(adapter_state_patch)::jsonb) - 'remote_user_id'
                ELSE adapter_state_json || sqlc.narg(adapter_state_patch)::jsonb
            END
        ELSE adapter_state_json
    END,
    last_inbound_at = now(),
    updated_at = now()
WHERE id = sqlc.arg(id)::text
  AND enabled = true;
