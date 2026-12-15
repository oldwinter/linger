-- LingerX multi-provider IM channel queries (credential-configured providers
-- with single-owner write-once pairing-code claiming).

-- name: UpsertConfiguredIMChannelBinding :one
WITH existing AS (
    SELECT id AS prev_id,
           tenant_id AS prev_tenant_id,
           human_actor_id AS prev_human_actor_id,
           provider AS prev_provider
    FROM im_channel_bindings
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND human_actor_id = sqlc.arg(human_actor_id)::text
      AND provider = sqlc.arg(provider)::text
),
recorded AS (
    INSERT INTO im_channel_pending_revokes (
        binding_id, tenant_id, human_actor_id, provider, reason
    )
    SELECT prev_id, prev_tenant_id, prev_human_actor_id, prev_provider, 'reconfigured'
    FROM existing
    WHERE prev_id <> sqlc.arg(id)::text
    ON CONFLICT (binding_id) DO UPDATE
        SET reason = EXCLUDED.reason
    RETURNING binding_id
)
INSERT INTO im_channel_bindings (
    id, tenant_id, account_id, human_actor_id, provider, enabled,
    sealed_credentials, config_json, adapter_state_json,
    outbound_room_id, outbound_room_seq, outbound_room_epoch, pending_card_json,
    runtime_status, runtime_error_code, cooldown_until,
    pairing_code_hash, pairing_expires_at, pairing_failed_attempts, pairing_locked_at
)
VALUES (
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
    NULL,
    sqlc.arg(pairing_code_hash)::text,
    sqlc.arg(pairing_expires_at)::timestamptz,
    0,
    NULL
)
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
    pairing_code_hash = EXCLUDED.pairing_code_hash,
    pairing_expires_at = EXCLUDED.pairing_expires_at,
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

-- name: IssueIMChannelPairingChallenge :one
WITH locked AS (
    SELECT id AS prev_id,
           tenant_id AS prev_tenant_id,
           human_actor_id AS prev_human_actor_id,
           provider AS prev_provider
    FROM im_channel_bindings
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND human_actor_id = sqlc.arg(human_actor_id)::text
      AND provider = sqlc.arg(provider)::text
    FOR UPDATE
),
recorded AS (
    INSERT INTO im_channel_pending_revokes (
        binding_id, tenant_id, human_actor_id, provider, reason
    )
    SELECT prev_id, prev_tenant_id, prev_human_actor_id, prev_provider, 'repaired'
    FROM locked
    WHERE prev_id <> sqlc.arg(new_id)::text
    ON CONFLICT (binding_id) DO UPDATE
        SET reason = EXCLUDED.reason
    RETURNING binding_id
)
UPDATE im_channel_bindings
SET id = sqlc.arg(new_id)::text,
    enabled = true,
    config_json = config_json - 'remote_user_id' - 'remote_display_name',
    adapter_state_json = '{}'::jsonb,
    outbound_room_id = sqlc.narg(outbound_room_id)::text,
    outbound_room_seq = sqlc.arg(outbound_room_seq)::bigint,
    outbound_room_epoch = 0,
    pending_card_json = NULL,
    runtime_status = 'starting',
    runtime_error_code = NULL,
    cooldown_until = NULL,
    pairing_code_hash = sqlc.arg(pairing_code_hash)::text,
    pairing_expires_at = sqlc.arg(pairing_expires_at)::timestamptz,
    pairing_failed_attempts = 0,
    pairing_locked_at = NULL,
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

-- name: ClaimIMChannelPairingChallenge :one
UPDATE im_channel_bindings
SET config_json = config_json
        || jsonb_build_object('remote_user_id', sqlc.arg(remote_user_id)::text)
        || CASE
            WHEN btrim(COALESCE(sqlc.narg(remote_display_name)::text, '')) <> ''
            THEN jsonb_build_object('remote_display_name', btrim(sqlc.narg(remote_display_name)::text))
            ELSE '{}'::jsonb
        END,
    adapter_state_json = CASE
        WHEN sqlc.narg(adapter_state_patch)::jsonb IS NOT NULL
        THEN (adapter_state_json || sqlc.narg(adapter_state_patch)::jsonb) - 'remote_user_id'
        ELSE adapter_state_json - 'remote_user_id'
    END,
    pairing_code_hash = NULL,
    pairing_expires_at = NULL,
    pairing_failed_attempts = 0,
    pairing_locked_at = NULL,
    last_inbound_at = now(),
    updated_at = now()
WHERE id = sqlc.arg(id)::text
  AND enabled = true
  AND btrim(COALESCE(config_json->>'remote_user_id', '')) = ''
  AND btrim(COALESCE(adapter_state_json->>'remote_user_id', '')) = ''
  AND pairing_code_hash IS NOT NULL
  AND pairing_code_hash = sqlc.arg(expected_code_hash)::text
  AND pairing_locked_at IS NULL
  AND pairing_expires_at IS NOT NULL
  AND pairing_expires_at > sqlc.arg(now_ts)::timestamptz
RETURNING id, tenant_id, account_id, human_actor_id, provider, enabled,
          sealed_credentials, config_json, adapter_state_json,
          outbound_room_id, outbound_room_seq, pending_card_json,
          runtime_status, runtime_error_code, cooldown_until,
          last_inbound_at, last_outbound_at, created_at, updated_at,
          pairing_code_hash, pairing_expires_at, pairing_failed_attempts, pairing_locked_at,
          outbound_room_epoch;

-- name: RecordIMChannelPairingFailedAttempt :one
UPDATE im_channel_bindings
SET pairing_failed_attempts = pairing_failed_attempts + 1,
    pairing_locked_at = CASE
        WHEN pairing_failed_attempts + 1 >= sqlc.arg(max_attempts)::integer
        THEN sqlc.arg(now_ts)::timestamptz
        ELSE pairing_locked_at
    END,
    updated_at = now()
WHERE id = sqlc.arg(id)::text
  AND enabled = true
  AND btrim(COALESCE(config_json->>'remote_user_id', '')) = ''
  AND btrim(COALESCE(adapter_state_json->>'remote_user_id', '')) = ''
  AND pairing_code_hash IS NOT NULL
  AND pairing_locked_at IS NULL
  AND pairing_expires_at IS NOT NULL
  AND pairing_expires_at > sqlc.arg(now_ts)::timestamptz
RETURNING pairing_failed_attempts, pairing_locked_at;

-- name: GetIMChannelBindingByIDForUpdate :one
SELECT id, tenant_id, account_id, human_actor_id, provider, enabled,
       sealed_credentials, config_json, adapter_state_json,
       outbound_room_id, outbound_room_seq, pending_card_json,
       runtime_status, runtime_error_code, cooldown_until,
       last_inbound_at, last_outbound_at, created_at, updated_at,
       pairing_code_hash, pairing_expires_at, pairing_failed_attempts, pairing_locked_at,
       outbound_room_epoch
FROM im_channel_bindings
WHERE id = sqlc.arg(id)::text
FOR UPDATE;

-- name: HasActiveIMChannelBindingForBot :one
SELECT EXISTS (
    SELECT 1
    FROM im_channel_bindings
    WHERE provider = sqlc.arg(provider)::text
      AND enabled = true
      AND btrim(COALESCE(config_json->>'bot_id', '')) = btrim(sqlc.arg(bot_id)::text)
      AND NOT (
          tenant_id = sqlc.arg(exclude_tenant_id)::text
          AND human_actor_id = sqlc.arg(exclude_human_actor_id)::text
      )
)::boolean AS exists;
