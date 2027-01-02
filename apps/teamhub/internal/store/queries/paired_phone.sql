-- name: CreateMobilePairingInvite :one
INSERT INTO mobile_pairing_invites (id, account_id, token_hash, expires_at)
VALUES ($1, $2, $3, now() + sqlc.arg(lifetime)::interval)
RETURNING id, expires_at;

-- name: ConsumeMobilePairingInvite :one
-- Spends one live invite; a used or expired invite returns no row.
UPDATE mobile_pairing_invites
SET consumed_at = now()
WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > now()
RETURNING id, account_id;

-- name: CreatePendingPairedPhone :one
INSERT INTO paired_phones (id, account_id, public_key, name, platform, confirmation_code)
VALUES ($1, $2, $3, $4, $5, $6)
RETURNING id;

-- name: CreatePhoneSession :one
-- A device Session has no idle renewal; the Gateway replaces it before it
-- expires.
INSERT INTO auth_sessions (id, account_id, token_hash, expires_at)
VALUES ($1, $2, $3, now() + sqlc.arg(lifetime)::interval)
RETURNING id;

-- name: GetPairedPhoneByKey :one
SELECT p.id, p.account_id, p.session_id, p.removed_at, p.approved_at, p.confirmation_code, p.created_at,
       s.token_hash AS session_token_hash, s.created_at AS session_created_at,
       s.expires_at AS session_expires_at, s.revoked_at AS session_revoked_at
FROM paired_phones p
LEFT JOIN auth_sessions s ON s.id = p.session_id
WHERE p.public_key = $1
FOR UPDATE OF p;

-- name: DeletePendingPairedPhone :exec
DELETE FROM paired_phones WHERE id = $1 AND approved_at IS NULL;

-- name: ApprovePairedPhone :one
UPDATE paired_phones
SET approved_at = now(), session_id = $3, last_seen_at = now()
WHERE id = $1 AND account_id = $2 AND approved_at IS NULL AND removed_at IS NULL
  AND created_at > now() - sqlc.arg(pending_lifetime)::interval
RETURNING id;

-- name: ReplacePairedPhoneSession :exec
UPDATE paired_phones SET session_id = $2, last_seen_at = now() WHERE id = $1;

-- name: RevokePhoneSession :exec
UPDATE auth_sessions
SET revoked_at = coalesce(revoked_at, now()),
    revoked_reason = CASE WHEN revoked_at IS NULL THEN sqlc.arg(reason)::text ELSE revoked_reason END
WHERE id = $1;

-- name: ClampPhoneSessionExpiry :exec
-- Lowers a paired-phone device Session's expires_at to its policy maximum
-- lifetime from created_at (bounded by now() + max_lifetime when created_at is
-- mildly ahead of now(), while always preserving expires_at > created_at).
UPDATE auth_sessions
SET expires_at = CASE
      WHEN now() + sqlc.arg(max_lifetime)::interval > created_at
        THEN LEAST(expires_at, created_at + sqlc.arg(max_lifetime)::interval, now() + sqlc.arg(max_lifetime)::interval)
      ELSE LEAST(expires_at, created_at + sqlc.arg(max_lifetime)::interval)
    END
WHERE id = sqlc.arg(id)
  AND sqlc.arg(max_lifetime)::interval > interval '0'
  AND revoked_at IS NULL
  AND expires_at > CASE
      WHEN now() + sqlc.arg(max_lifetime)::interval > created_at
        THEN LEAST(created_at + sqlc.arg(max_lifetime)::interval, now() + sqlc.arg(max_lifetime)::interval)
      ELSE created_at + sqlc.arg(max_lifetime)::interval
    END;

-- name: TouchPairedPhone :exec
UPDATE paired_phones SET last_seen_at = now() WHERE id = $1 AND removed_at IS NULL;

-- name: ListPairedPhones :many
-- Pending phones older than the pending lifetime are left out; Resume or
-- the next approval attempt deletes them.
SELECT id, name, platform, created_at, last_seen_at, approved_at, confirmation_code,
       (push_grant IS NOT NULL)::boolean AS push_enabled
FROM paired_phones
WHERE account_id = $1 AND removed_at IS NULL
  AND (approved_at IS NOT NULL OR created_at > now() - sqlc.arg(pending_lifetime)::interval)
ORDER BY created_at DESC, id;

-- name: RemovePairedPhone :one
UPDATE paired_phones
SET removed_at = now(),
    push_grant = NULL,
    push_service_url = NULL,
    push_to_start_grant = '',
    active_activity_grant = '',
    activity_id = '',
    live_activity_updated_at = now()
WHERE id = $1 AND account_id = $2 AND removed_at IS NULL
RETURNING session_id;

-- name: PairedPhoneExists :one
SELECT EXISTS (SELECT 1 FROM paired_phones WHERE id = $1 AND account_id = $2) AS exists;

-- name: GetPairedPhoneBySession :one
SELECT id, account_id FROM paired_phones
WHERE session_id = $1 AND removed_at IS NULL;

-- name: SetPairedPhonePushGrant :exec
UPDATE paired_phones
SET push_grant = sqlc.narg(push_grant), push_service_url = sqlc.narg(push_service_url)
WHERE id = $1 AND removed_at IS NULL;

-- name: ClearPairedPhonePushGrant :exec
-- The Push Service refused the grant: it expired or the phone uninstalled.
UPDATE paired_phones SET push_grant = NULL, push_service_url = NULL
WHERE id = $1 AND push_grant = $2;

-- name: ListPushTargetsForRoom :many
-- The phones of the Account that owns a Space's Human, with what each wants
-- to hear about and how far its Human has read the Room.
SELECT p.id, p.account_id, coalesce(p.session_id, '')::text AS session_id, p.push_grant::text AS push_grant, p.push_service_url::text AS push_service_url,
       human.id AS human_actor_id, p.push_replies, p.push_decisions, p.push_when_active,
       coalesce(state.read_through_room_seq, 0)::bigint AS read_through_room_seq
FROM paired_phones p
JOIN actors human ON human.account_id = p.account_id AND human.kind = 'human'
LEFT JOIN room_member_states state ON state.room_id = sqlc.arg(room_id)::text AND state.actor_id = human.id
WHERE human.tenant_id = sqlc.arg(tenant_id)::text AND p.removed_at IS NULL AND p.approved_at IS NOT NULL
  AND p.push_grant IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM rooms muted_room
    LEFT JOIN rooms muted_parent
      ON muted_parent.id = muted_room.parent_room_id
     AND muted_parent.tenant_id = muted_room.tenant_id
    WHERE muted_room.id = sqlc.arg(room_id)::text
      AND muted_room.tenant_id = sqlc.arg(tenant_id)::text
      AND (muted_room.mute_notifications OR COALESCE(muted_parent.mute_notifications, false))
  );

-- name: SetPairedPhonePushPreferences :execrows
UPDATE paired_phones
SET push_replies = $2, push_decisions = $3, push_when_active = $4
WHERE id = $1 AND removed_at IS NULL;

-- name: GetMobilePushMessage :one
-- The facts a push job needs about one published Message: who wrote it and
-- where, whom it mentions, which Humans it asks to decide something,
-- whether a later Agent message in the Room supersedes it, and whether an
-- Agent is still working in the Room.
SELECT e.tenant_id, e.room_id, e.event_id, e.room_seq, e.occurred_at,
       m.id AS message_id, m.message_kind, m.mentioned_actor_ids,
       (author.kind = 'agent')::boolean AS from_agent,
       coalesce(r.direct_human_actor_id, '')::text AS direct_human_actor_id,
       coalesce(m.author_actor_id = r.direct_agent_actor_id, false)::boolean AS from_direct_agent,
       coalesce((
           SELECT array_agg(d.decider_actor_id ORDER BY d.decider_actor_id) FROM decisions d
           JOIN actors human ON human.id = d.decider_actor_id AND human.kind = 'human'
           WHERE d.message_id = m.id AND d.status = 'pending'
       ), '{}')::text[] AS decider_actor_ids,
       -- Only a direct chat's later reply speaks for this one: in a group,
       -- another Agent's message need not concern the Human at all.
       (r.direct_human_actor_id IS NOT NULL AND EXISTS (
           SELECT 1 FROM room_events later
           JOIN messages lm ON lm.id = later.resource_id
           JOIN actors la ON la.id = lm.author_actor_id AND la.kind = 'agent'
           WHERE later.room_id = e.room_id AND later.event_type = 'message.created'
             AND later.room_seq > e.room_seq AND lm.message_kind = 'conversation'
       ))::boolean AS superseded,
       -- As the Room's running light: a queued Run may wait indefinitely for
       -- an offline Computer, and a Run that replied has said its piece.
       EXISTS (
           SELECT 1 FROM room_agent_runs run
           WHERE run.context_room_id = e.room_id AND run.status = 'running'
             AND NOT agent_local_run_replied(run.run_id)
       )::boolean AS run_active,
       -- Provenance of a background sub-session or delegated task work Room so
       -- mobile push applies the same quiet-by-default policy as desktop/web.
       -- Side Chats derive provenance strictly from the actor that created the
       -- Side Chat Room (never from an attached non-task Work Item); delegated
       -- background Tasks derive provenance from their kind='task' work link.
       -- Top-level direct/group Rooms leave this empty (never suppressed).
       CASE
           WHEN r.side_chat_of_room_id IS NOT NULL THEN
               CASE
                   WHEN room_creator.kind = 'agent' THEN 'agent_spawned'
                   WHEN room_creator.kind = 'human' THEN 'user_initiated'
                   ELSE 'unknown'
               END
           ELSE coalesce((
               SELECT CASE
                   WHEN wi.task_source_key LIKE 'task_delegation:%' OR wi.task_source_key LIKE 'agent_dispatch:%' THEN 'agent_spawned'
                   WHEN wi_creator.kind = 'agent' THEN 'agent_spawned'
                   WHEN wi_creator.kind = 'human' THEN 'user_initiated'
                   ELSE 'unknown'
               END
               FROM work_item_room_links link
               JOIN work_items wi
                 ON wi.id = link.work_item_id
                AND wi.tenant_id = link.tenant_id
                AND wi.kind = 'task'
               LEFT JOIN actors wi_creator
                 ON wi_creator.id = wi.created_by_actor_id
                AND wi_creator.tenant_id = wi.tenant_id
               WHERE link.room_id = r.id
                 AND link.tenant_id = r.tenant_id
                 AND link.link_type = 'work'
               ORDER BY link.created_at DESC
               LIMIT 1
           ), '')
       END::text AS subsession_origin
FROM room_events e
JOIN messages m ON m.id = e.resource_id
JOIN actors author ON author.id = m.author_actor_id
JOIN rooms r ON r.id = e.room_id
LEFT JOIN actors room_creator ON room_creator.id = r.created_by_actor_id AND room_creator.tenant_id = r.tenant_id
LEFT JOIN rooms parent_room ON parent_room.id = r.parent_room_id AND parent_room.deleted_at IS NULL
WHERE e.event_id = $1 AND e.event_type = 'message.created'
  AND r.deleted_at IS NULL
  AND r.archived_at IS NULL
  AND NOT r.quick_ask_ephemeral
  AND NOT r.mute_notifications
  AND (parent_room.id IS NULL OR (parent_room.archived_at IS NULL AND NOT parent_room.mute_notifications))
  AND NOT EXISTS (
    SELECT 1 FROM agent_runtime_inputs withdrawn
    WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
      AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
      AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
  );
