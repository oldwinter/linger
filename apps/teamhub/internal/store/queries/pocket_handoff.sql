-- name: SetPairedPhonePushToStartGrant :execrows
UPDATE paired_phones
SET push_to_start_grant = sqlc.arg(push_to_start_grant)::text,
    activity_id = coalesce(sqlc.narg(activity_id)::text, activity_id),
    handoff_enabled = coalesce(sqlc.narg(handoff_enabled)::boolean, handoff_enabled),
    live_activity_updated_at = now()
WHERE id = $1 AND removed_at IS NULL;

-- name: SetPairedPhoneActiveActivityGrant :execrows
UPDATE paired_phones
SET active_activity_grant = sqlc.arg(active_activity_grant)::text,
    activity_id = coalesce(sqlc.narg(activity_id)::text, activity_id),
    handoff_enabled = coalesce(sqlc.narg(handoff_enabled)::boolean, handoff_enabled),
    live_activity_updated_at = now()
WHERE id = $1 AND removed_at IS NULL;

-- name: ClearPairedPhonePushToStartGrant :exec
UPDATE paired_phones
SET push_to_start_grant = '',
    live_activity_updated_at = now()
WHERE id = $1 AND removed_at IS NULL;

-- name: ClearPairedPhoneActiveActivityGrant :exec
UPDATE paired_phones
SET active_activity_grant = '',
    activity_id = '',
    live_activity_updated_at = now()
WHERE id = $1 AND removed_at IS NULL;

-- name: ClearAllPairedPhoneLiveActivityGrants :exec
UPDATE paired_phones
SET push_to_start_grant = '',
    active_activity_grant = '',
    activity_id = '',
    live_activity_updated_at = now()
WHERE id = $1 AND removed_at IS NULL;

-- name: EvictPairedPhonePushToStartGrant :exec
-- The Push Service refused the Live Activity push-to-start grant: clear only
-- this grant if unchanged, preserving the primary alert push_grant.
UPDATE paired_phones
SET push_to_start_grant = '',
    live_activity_updated_at = now()
WHERE id = $1 AND push_to_start_grant = $2;

-- name: EvictPairedPhoneActiveActivityGrant :exec
-- The Push Service refused the active Live Activity update grant: clear only
-- this grant and activity_id if unchanged, preserving push_grant.
UPDATE paired_phones
SET active_activity_grant = '',
    activity_id = '',
    live_activity_updated_at = now()
WHERE id = $1 AND active_activity_grant = $2;

-- name: ListLiveActivityTargetsForAccount :many
SELECT id,
       account_id,
       platform,
       coalesce(push_grant, '')::text AS push_grant,
       coalesce(push_service_url, '')::text AS push_service_url,
       push_to_start_grant,
       active_activity_grant,
       activity_id,
       handoff_enabled
FROM paired_phones
WHERE account_id = $1
  AND removed_at IS NULL
  AND approved_at IS NOT NULL
  AND handoff_enabled = true
  AND (
      push_to_start_grant <> ''
      OR active_activity_grant <> ''
      OR (platform = 'android' AND push_grant IS NOT NULL)
  )
ORDER BY last_seen_at DESC, id;

-- name: UpsertDesktopHandoffState :exec
INSERT INTO desktop_handoff_states (
    account_id,
    computer_id,
    lock_state,
    handoff_active,
    content_state,
    updated_at
)
VALUES ($1, $2, $3, $4, $5, now())
ON CONFLICT (account_id, computer_id) DO UPDATE
SET lock_state = EXCLUDED.lock_state,
    handoff_active = EXCLUDED.handoff_active,
    content_state = EXCLUDED.content_state,
    updated_at = now();

-- name: GetDesktopHandoffState :one
SELECT account_id,
       computer_id,
       lock_state,
       handoff_active,
       content_state,
       updated_at
FROM desktop_handoff_states
WHERE account_id = $1 AND computer_id = $2;
