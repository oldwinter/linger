-- name: ResolveReminderHumanRoomAuthority :one
SELECT room.tenant_id, caller.id AS actor_id, membership.role,
       (room.archived_at IS NOT NULL)::boolean AS room_archived
FROM rooms room
JOIN actors caller
  ON caller.tenant_id=room.tenant_id
 AND caller.account_id=sqlc.arg(account_id)::text
 AND caller.kind='human'
JOIN room_members membership
  ON membership.room_id=room.id
 AND membership.actor_id=caller.id
WHERE room.id=sqlc.arg(room_id)::text
  AND room.deleted_at IS NULL
  AND room_actor_participating(room.id, caller.id)
FOR KEY SHARE OF membership;

-- name: CountRoomReminders :one
-- A one-shot Routine that already fired is done and does not count.
SELECT count(*)::bigint
FROM room_reminders
WHERE room_id=sqlc.arg(room_id)::text AND tenant_id=sqlc.arg(tenant_id)::text
  AND (cadence_kind NOT IN ('once', 'once_wait') OR enabled);

-- name: CreateRoomReminder :one
INSERT INTO room_reminders (
    id, tenant_id, room_id, created_by_actor_id, name, instruction, mention_actor_id,
    cadence_kind, timezone, hour, minute, weekdays, interval_minutes, run_at,
    cron_expression, rrule, rrule_dtstart, rrule_fire_count, model_override, precheck_command,
    wait_event_source, wait_event_key, wait_event_kinds, event_rules, event_owner_actor_id,
    enabled, next_run_at, template_agent_actor_id, template_routine_key, "trigger",
    tracking_item_id, tracking_purpose,
    work_item_id, reasoning_effort_override, missed_run_grace_minutes,
    runs_in_mode, results_to_mode, results_to_target, results_to_owner_actor_id, results_to_binding_snapshot,
    quiet_when_unchanged, fail_loud_on_missing_source
) VALUES (
    sqlc.arg(id), sqlc.arg(tenant_id), sqlc.arg(room_id), sqlc.arg(created_by_actor_id),
    sqlc.arg(name), sqlc.arg(instruction), sqlc.narg(mention_actor_id), sqlc.narg(cadence_kind), sqlc.arg(timezone),
    sqlc.narg(hour), sqlc.narg(minute), sqlc.narg(weekdays)::text[], sqlc.narg(interval_minutes),
    sqlc.narg(run_at), sqlc.narg(cron_expression), sqlc.narg(rrule), sqlc.narg(rrule_dtstart), sqlc.arg(rrule_fire_count),
    sqlc.narg(model_override), sqlc.narg(precheck_command),
    sqlc.narg(wait_event_source), sqlc.narg(wait_event_key), sqlc.narg(wait_event_kinds)::text[], sqlc.narg(event_rules)::jsonb, sqlc.narg(event_owner_actor_id),
    sqlc.arg(enabled), sqlc.narg(next_run_at), sqlc.narg(template_agent_actor_id),
    sqlc.narg(template_routine_key), sqlc.narg(trigger_spec)::jsonb,
    sqlc.narg(tracking_item_id), sqlc.narg(tracking_purpose),
    sqlc.narg(work_item_id), sqlc.narg(reasoning_effort_override), sqlc.narg(missed_run_grace_minutes),
    coalesce(nullif(sqlc.arg(runs_in_mode)::text, ''), 'room'),
    coalesce(nullif(sqlc.arg(results_to_mode)::text, ''), 'room'),
    sqlc.narg(results_to_target),
    sqlc.narg(results_to_owner_actor_id),
    sqlc.narg(results_to_binding_snapshot)::jsonb,
    sqlc.arg(quiet_when_unchanged)::boolean,
    sqlc.arg(fail_loud_on_missing_source)::boolean
)
RETURNING *;

-- name: GetRoomReminder :one
SELECT *
FROM room_reminders
WHERE id=sqlc.arg(id)::text AND tenant_id=sqlc.arg(tenant_id)::text AND room_id=sqlc.arg(room_id)::text;

-- name: GetRoomReminderRoomID :one
-- The Room a Routine write authorizes in; the Routine row is locked afterwards.
SELECT room_id
FROM room_reminders
WHERE id=sqlc.arg(id)::text;

-- name: ListRoomReminders :many
SELECT *
FROM room_reminders
WHERE room_id=sqlc.arg(room_id)::text
  AND tenant_id=sqlc.arg(tenant_id)::text
  AND (
    sqlc.narg(cursor_created_at)::timestamptz IS NULL
    OR (created_at, id) < (sqlc.narg(cursor_created_at)::timestamptz, sqlc.narg(cursor_id)::text)
  )
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg(list_limit)::int;

-- name: ListTenantRemindersForHuman :many
-- Lists Routines across every non-deleted Room in the Tenant where the Human
-- Account is currently participating, matching ResolveReminderHumanRoomAuthority.
SELECT reminder.*
FROM room_reminders reminder
JOIN rooms room
  ON room.id=reminder.room_id
 AND room.tenant_id=reminder.tenant_id
JOIN actors caller
  ON caller.tenant_id=room.tenant_id
 AND caller.account_id=sqlc.arg(account_id)::text
 AND caller.kind='human'
JOIN room_members membership
  ON membership.room_id=room.id
 AND membership.actor_id=caller.id
WHERE reminder.tenant_id=sqlc.arg(tenant_id)::text
  AND room.deleted_at IS NULL
  AND room_actor_participating(room.id, caller.id)
  AND (
    sqlc.narg(room_id)::text IS NULL
    OR reminder.room_id=sqlc.narg(room_id)::text
  )
  AND (
    sqlc.narg(room_id)::text IS NOT NULL
    OR (
      (
        room.direct_agent_actor_id IS NULL
        OR EXISTS (
          SELECT 1
          FROM agent_registrations peer
          WHERE peer.actor_id=room.direct_agent_actor_id
            AND peer.tenant_id=room.tenant_id
            AND peer.status='active'
        )
      )
      AND (
        reminder.template_agent_actor_id IS NULL
        OR EXISTS (
          SELECT 1
          FROM agent_registrations template_agent
          WHERE template_agent.actor_id=reminder.template_agent_actor_id
            AND template_agent.tenant_id=reminder.tenant_id
            AND template_agent.status='active'
        )
      )
      AND (
        reminder.mention_actor_id IS NULL
        OR NOT EXISTS (
          SELECT 1
          FROM agent_registrations mentioned
          WHERE mentioned.actor_id=reminder.mention_actor_id
            AND mentioned.tenant_id=reminder.tenant_id
            AND mentioned.status<>'active'
        )
      )
    )
  )
  AND (
    sqlc.narg(enabled)::boolean IS NULL
    OR reminder.enabled=sqlc.narg(enabled)::boolean
  )
  AND (
    sqlc.narg(cursor_created_at)::timestamptz IS NULL
    OR (reminder.created_at, reminder.id) < (sqlc.narg(cursor_created_at)::timestamptz, sqlc.narg(cursor_id)::text)
  )
ORDER BY reminder.created_at DESC, reminder.id DESC
LIMIT sqlc.arg(list_limit)::int;

-- name: UpdateRoomReminder :one
UPDATE room_reminders
SET name=sqlc.arg(name),
    event_upgrade_rollback_cadence=CASE WHEN sqlc.arg(cadence_changed)::boolean THEN NULL ELSE event_upgrade_rollback_cadence END,
    instruction=sqlc.arg(instruction),
    mention_actor_id=sqlc.narg(mention_actor_id),
    cadence_kind=sqlc.arg(cadence_kind),
    timezone=sqlc.arg(timezone),
    hour=sqlc.narg(hour),
    minute=sqlc.narg(minute),
    weekdays=sqlc.narg(weekdays)::text[],
    interval_minutes=sqlc.narg(interval_minutes),
    run_at=sqlc.narg(run_at),
    cron_expression=sqlc.narg(cron_expression),
    rrule=sqlc.narg(rrule),
    rrule_dtstart=sqlc.narg(rrule_dtstart),
    rrule_fire_count=sqlc.arg(rrule_fire_count),
    model_override=sqlc.narg(model_override),
    precheck_command=sqlc.narg(precheck_command),
    wait_event_source=sqlc.narg(wait_event_source),
    wait_event_key=sqlc.narg(wait_event_key),
    wait_event_kinds=sqlc.narg(wait_event_kinds)::text[],
    event_rules=sqlc.narg(event_rules)::jsonb,
    event_owner_actor_id=sqlc.narg(event_owner_actor_id),
    work_item_id=sqlc.narg(work_item_id),
    reasoning_effort_override=sqlc.narg(reasoning_effort_override),
    missed_run_grace_minutes=sqlc.narg(missed_run_grace_minutes),
    runs_in_mode=coalesce(nullif(sqlc.arg(runs_in_mode)::text, ''), 'room'),
    results_to_mode=coalesce(nullif(sqlc.arg(results_to_mode)::text, ''), 'room'),
    results_to_target=sqlc.narg(results_to_target),
    results_to_owner_actor_id=sqlc.narg(results_to_owner_actor_id),
    results_to_binding_snapshot=sqlc.narg(results_to_binding_snapshot)::jsonb,
    quiet_when_unchanged=sqlc.arg(quiet_when_unchanged)::boolean,
    fail_loud_on_missing_source=sqlc.arg(fail_loud_on_missing_source)::boolean,
    enabled=sqlc.arg(enabled),
    next_run_at=sqlc.narg(next_run_at),
    revision=revision+1,
    updated_at=clock_timestamp()
WHERE id=sqlc.arg(id)::text
  AND tenant_id=sqlc.arg(tenant_id)::text
  AND room_id=sqlc.arg(room_id)::text
  AND revision=sqlc.arg(expected_revision)::bigint
  AND (
    NOT sqlc.arg(enabled)::boolean
    OR (
      (
        template_agent_actor_id IS NULL OR EXISTS (
          SELECT 1 FROM agent_registrations registration
          WHERE registration.actor_id=room_reminders.template_agent_actor_id AND registration.status='active'
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM rooms room
        JOIN agent_registrations registration
          ON registration.actor_id=room.direct_agent_actor_id
         AND registration.tenant_id=room.tenant_id
        WHERE room.id=room_reminders.room_id
          AND room.direct_agent_actor_id IS NOT NULL
          AND registration.status<>'active'
      )
      AND (
        sqlc.narg(mention_actor_id)::text IS NULL OR NOT EXISTS (
          SELECT 1 FROM agent_registrations registration
          WHERE registration.actor_id=sqlc.narg(mention_actor_id)::text
            AND registration.tenant_id=room_reminders.tenant_id
            AND registration.status<>'active'
        )
      )
    )
  )
RETURNING *;

-- name: DeleteRoomReminder :one
DELETE FROM room_reminders
WHERE id=sqlc.arg(id)::text
  AND tenant_id=sqlc.arg(tenant_id)::text
  AND room_id=sqlc.arg(room_id)::text
  AND revision=sqlc.arg(expected_revision)::bigint
RETURNING *;

-- name: LockTrackingItemRoomRemindersForDelete :many
SELECT id, tenant_id, room_id
FROM room_reminders
WHERE tenant_id=sqlc.arg(tenant_id)::text
  AND tracking_item_id=ANY(sqlc.arg(tracking_item_ids)::text[])
ORDER BY room_id ASC, id ASC
FOR UPDATE;

-- name: DeleteTrackingItemRoomReminders :many
-- The Routines serving Tracking Items about to be deleted go first, so each
-- deletion is recorded in its Room instead of cascading silently.
DELETE FROM room_reminders
WHERE tenant_id=sqlc.arg(tenant_id)::text
  AND tracking_item_id=ANY(sqlc.arg(tracking_item_ids)::text[])
RETURNING *;

-- name: LockTemplateRoomRemindersForDelete :many
SELECT id, tenant_id, room_id
FROM room_reminders
WHERE template_routine_key=sqlc.arg(template_routine_key)::text
ORDER BY room_id ASC, id ASC
FOR UPDATE;

-- name: DeleteTemplateRoomReminders :many
DELETE FROM room_reminders
WHERE template_routine_key=sqlc.arg(template_routine_key)::text
RETURNING *;

-- name: GetDueRoomReminderOccurrence :one
-- Reads a due occurrence without locking so an optional precheck command can
-- run before acquiring the row lock.
SELECT reminder.*
FROM room_reminders reminder
JOIN rooms room ON room.id=reminder.room_id AND room.tenant_id=reminder.tenant_id
WHERE reminder.id=sqlc.arg(id)::text
  AND reminder.enabled
  AND reminder.next_run_at=sqlc.arg(due_at)::timestamptz
  AND room.deleted_at IS NULL
  AND room.archived_at IS NULL;

-- name: LockDueRoomReminderOccurrence :one
-- Locks one scheduled occurrence. An edited, paused, deleted, archived, or
-- already advanced Reminder has no row at this due time, so its stale job does
-- nothing.
SELECT reminder.*
FROM room_reminders reminder
JOIN rooms room ON room.id=reminder.room_id AND room.tenant_id=reminder.tenant_id
WHERE reminder.id=sqlc.arg(id)::text
  AND reminder.enabled
  AND reminder.next_run_at=sqlc.arg(due_at)::timestamptz
  AND room.deleted_at IS NULL
  AND room.archived_at IS NULL
FOR UPDATE OF reminder;

-- name: ListOverdueRoomReminderOccurrences :many
SELECT reminder.id, reminder.next_run_at
FROM room_reminders reminder
JOIN rooms room ON room.id=reminder.room_id AND room.tenant_id=reminder.tenant_id
WHERE reminder.enabled
  AND reminder.next_run_at<clock_timestamp()-interval '2 minutes'
  AND room.deleted_at IS NULL
  AND room.archived_at IS NULL
ORDER BY reminder.next_run_at, reminder.id;

-- name: ListEnabledRoomRemindersForRestore :many
-- Locks enabled Routines in a Room being restored so past-due occurrences can
-- advance cleanly before the Room becomes active again.
SELECT *
FROM room_reminders
WHERE room_id=sqlc.arg(room_id)::text
  AND tenant_id=sqlc.arg(tenant_id)::text
  AND enabled
ORDER BY id
FOR UPDATE;

-- name: LockRoomReminder :one
-- NO KEY UPDATE still lets a listener poll record deliveries, which reference
-- the Routine, while a write holds it.
SELECT *
FROM room_reminders
WHERE id=sqlc.arg(id)::text AND tenant_id=sqlc.arg(tenant_id)::text AND room_id=sqlc.arg(room_id)::text
FOR NO KEY UPDATE;

-- name: AdvanceRoomReminderSchedule :one
UPDATE room_reminders
SET next_run_at=sqlc.arg(next_run_at)::timestamptz,
    updated_at=clock_timestamp()
WHERE id=sqlc.arg(id)::text
  AND enabled
  AND next_run_at=sqlc.arg(expected_next_run_at)::timestamptz
RETURNING *;

-- name: FinishRoomReminderSchedule :one
-- A one-shot Routine past its occurrence is done: disabled, nothing scheduled.
UPDATE room_reminders
SET enabled=false,
    next_run_at=NULL,
    revision=revision+1,
    updated_at=clock_timestamp()
WHERE id=sqlc.arg(id)::text
  AND enabled
  AND next_run_at=sqlc.arg(expected_next_run_at)::timestamptz
RETURNING *;

-- name: AdvanceRoomReminderRRuleSchedule :one
-- Advances an RRULE Routine to its next occurrence while incrementing its fire count.
UPDATE room_reminders
SET next_run_at=sqlc.arg(next_run_at)::timestamptz,
    rrule_fire_count=rrule_fire_count + sqlc.arg(fire_delta)::integer,
    updated_at=clock_timestamp()
WHERE id=sqlc.arg(id)::text
  AND enabled
  AND next_run_at=sqlc.arg(expected_next_run_at)::timestamptz
RETURNING *;

-- name: FinishRoomReminderRRuleSchedule :one
-- Disables an RRULE Routine once its COUNT or UNTIL bound has been exhausted.
UPDATE room_reminders
SET enabled=false,
    next_run_at=NULL,
    rrule_fire_count=rrule_fire_count + sqlc.arg(fire_delta)::integer,
    last_fire_status='rrule_completed',
    last_fire_at=sqlc.arg(last_fire_at)::timestamptz,
    last_fire_detail=sqlc.arg(last_fire_detail)::text,
    revision=revision+1,
    updated_at=clock_timestamp()
WHERE id=sqlc.arg(id)::text
  AND enabled
  AND next_run_at=sqlc.arg(expected_next_run_at)::timestamptz
RETURNING *;

-- name: ResolveReminderAgentRoomAuthority :one
SELECT room.tenant_id, caller.id AS actor_id, membership.role,
       (room.archived_at IS NOT NULL)::boolean AS room_archived
FROM rooms room
JOIN actors caller
  ON caller.tenant_id=room.tenant_id
 AND caller.id=sqlc.arg(actor_id)::text
 AND caller.kind='agent'
JOIN agent_registrations registration
  ON registration.actor_id=caller.id
 AND registration.tenant_id=caller.tenant_id
 AND registration.agent_management_id=sqlc.arg(agent_management_id)::text
 AND registration.status='active'
JOIN room_members membership
  ON membership.room_id=room.id
 AND membership.actor_id=caller.id
WHERE room.id=sqlc.arg(room_id)::text
  AND room.deleted_at IS NULL
  AND room_actor_participating(room.id, caller.id)
FOR KEY SHARE OF membership, registration;

-- name: ListActiveHumanRoomMemberIDs :many
SELECT actor.id
FROM active_room_members membership
JOIN actors actor
  ON actor.id=membership.actor_id
 AND actor.tenant_id=membership.tenant_id
WHERE membership.room_id=sqlc.arg(room_id)::text
  AND membership.tenant_id=sqlc.arg(tenant_id)::text
  AND actor.kind='human'
ORDER BY actor.id;

-- name: GetLatestActiveHumanMessageAuthorID :one
SELECT actor.id
FROM messages message
JOIN actors actor
  ON actor.id=message.author_actor_id
 AND actor.tenant_id=message.tenant_id
JOIN active_room_members membership
  ON membership.room_id=message.room_id
 AND membership.tenant_id=message.tenant_id
 AND membership.actor_id=actor.id
WHERE message.room_id=sqlc.arg(room_id)::text
  AND message.tenant_id=sqlc.arg(tenant_id)::text
  AND message.message_kind='conversation'
  AND actor.kind='human'
  AND message.created_at<=sqlc.arg(before)::timestamptz
  AND NOT EXISTS (
    SELECT 1 FROM agent_runtime_inputs withdrawn
    WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=message.id
      AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
      AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
  )
ORDER BY message.created_at DESC, message.id DESC
LIMIT 1;

-- name: GetAgentOwnedTrackingItem :one
-- A Tracking Item of the Human this AnotherMe represents.
SELECT item.id, item.content
FROM memory_index.tracking_items item
JOIN agent_registrations registration ON registration.represented_human_actor_id=item.owner_actor_id
 AND registration.tenant_id=item.tenant_id
WHERE item.id=sqlc.arg(id)::text AND registration.actor_id=sqlc.arg(agent_actor_id)::text
  AND registration.agent_type='anotherme' AND registration.status<>'revoked'
  AND item.status='open'
FOR SHARE OF item;

-- name: LockNotificationItems :many
-- Lock before allocating a Room sequence, in the same order as batch closures.
SELECT id, revision FROM memory_index.tracking_items
WHERE tenant_id=sqlc.arg(tenant_id)::text AND owner_actor_id=sqlc.arg(owner_actor_id)::text
  AND id=ANY(sqlc.arg(ids)::text[]) AND status='open'
ORDER BY id FOR NO KEY UPDATE;

-- name: AppendTrackingNotification :execrows
-- Delivery is evidence of a send, not progress on the matter. Keep the
-- business revision and inactivity clock unchanged.
UPDATE memory_index.tracking_items
SET notified_message_ids=array_append(notified_message_ids, sqlc.arg(message_id)::text)
WHERE tenant_id=sqlc.arg(tenant_id) AND owner_actor_id=sqlc.arg(owner_actor_id)
  AND id=sqlc.arg(id) AND revision=sqlc.arg(expected_revision) AND status='open'
  AND NOT (sqlc.arg(message_id)::text=ANY(notified_message_ids));

-- name: CompleteTrackingItem :execrows
UPDATE memory_index.tracking_items SET status='done',revision=revision+1,
 updated_at=CASE WHEN status='open' THEN now() ELSE updated_at END
WHERE tenant_id=sqlc.arg(tenant_id) AND owner_actor_id=sqlc.arg(owner_actor_id)
  AND id=sqlc.arg(id) AND revision=sqlc.arg(expected_revision);

-- name: DeleteUndeliveredTrackingWakes :exec
DELETE FROM proactive_pending_wakes
WHERE tenant_id=sqlc.arg(tenant_id) AND tracking_item_id=ANY(sqlc.arg(ids)::text[]) AND delivered_at IS NULL;

-- name: IsTrackingItemClosed :one
-- A Routine serving a done Tracking Item has nothing left to do.
SELECT EXISTS (
  SELECT 1 FROM memory_index.tracking_items WHERE id=sqlc.arg(id)::text AND status='done'
)::boolean;

-- name: GetHumanActorTenantID :one
SELECT tenant_id FROM actors WHERE id=sqlc.arg(id)::text AND kind='human';

-- name: GetHumanActorIDByAccountInTenant :one
SELECT id
FROM actors
WHERE tenant_id=sqlc.arg(tenant_id)::text
  AND account_id=sqlc.arg(account_id)::text
  AND kind='human';

-- name: GetOwnerAccountIDByActor :one
SELECT coalesce(account_id, '')::text AS account_id
FROM actors
WHERE id=sqlc.arg(actor_id)::text
  AND tenant_id=sqlc.arg(tenant_id)::text
  AND kind='human';

-- name: ResolveReminderAgentSponsor :one
-- Resolves the active Human Sponsor for an active Agent so event_listener
-- ownership binds strictly to that Human.
SELECT reg.agent_type,
       coalesce(
           CASE WHEN reg.agent_type = 'anotherme' THEN reg.represented_human_actor_id ELSE reg.created_by_actor_id END,
           ''
       )::text AS sponsor_human_actor_id
FROM agent_registrations reg
WHERE reg.actor_id = sqlc.arg(agent_actor_id)::text
  AND reg.tenant_id = sqlc.arg(tenant_id)::text
  AND reg.status = 'active';

-- name: RoomReminderExists :one
SELECT EXISTS (
    SELECT 1
    FROM room_reminders
    WHERE id = sqlc.arg(id)::text
      AND tenant_id = sqlc.arg(tenant_id)::text
)::boolean;

-- name: GetRoutineLatestOccurrenceState :one
-- Reports the Routine's newest undelivered quiet wake and newest trigger
-- Message (and whether that Message reached a terminal Run), so the scheduler
-- can skip overlapping fires without blocking forever after 24 hours.
WITH latest_wake AS (
    SELECT wake.created_at
    FROM proactive_pending_wakes wake
    WHERE wake.room_id=sqlc.arg(room_id)::text
      AND wake.fired_routine_id=sqlc.arg(routine_id)::text
      AND wake.delivered_at IS NULL
    ORDER BY wake.created_at DESC, wake.id DESC
    LIMIT 1
),
latest_message AS (
    SELECT m.id, m.room_id, m.created_at, m.mentioned_actor_ids
    FROM messages m
    WHERE (
        m.room_id=sqlc.arg(room_id)::text
        OR EXISTS (
            SELECT 1
            FROM rooms thread_room
            WHERE thread_room.id=m.room_id
              AND thread_room.parent_room_id=sqlc.arg(room_id)::text
        )
    )
      AND m.fired_routine_id=sqlc.arg(routine_id)::text
    ORDER BY m.created_at DESC, m.id DESC
    LIMIT 1
)
SELECT
    (SELECT created_at FROM latest_wake)::timestamptz AS latest_undelivered_wake_at,
    (SELECT created_at FROM latest_message)::timestamptz AS latest_message_created_at,
    coalesce((
        SELECT (
            EXISTS (
                SELECT 1
                FROM agent_runtime_inputs input
                JOIN agent_local_run_inputs relation
                  ON relation.context_key=input.context_key
                 AND relation.input_id=input.input_id
                JOIN agent_local_runs run
                  ON run.context_key=relation.context_key
                 AND run.run_id=relation.run_id
                WHERE input.source_kind='inbox'
                  AND input.source_message_id=lm.id
                  AND run.status IN ('succeeded', 'failed', 'canceled')
            )
            OR EXISTS (
                SELECT 1
                FROM agent_execution_contexts ctx
                JOIN agent_runtime_inputs input
                  ON input.context_key=ctx.context_key
                JOIN agent_local_run_inputs relation
                  ON relation.context_key=input.context_key
                 AND relation.input_id=input.input_id
                JOIN agent_local_runs run
                  ON run.context_key=relation.context_key
                 AND run.run_id=relation.run_id
                WHERE ctx.context_kind='meta'
                  AND ctx.room_id=sqlc.arg(room_id)::text
                  AND ctx.agent_actor_id=ANY(lm.mentioned_actor_ids)
                  AND input.source_kind='inbox'
                  AND input.created_at>=lm.created_at
                  AND jsonb_typeof(input.payload->'invocationMessageIds')='array'
                  AND (input.payload->'invocationMessageIds') ? lm.id
                  AND run.status IN ('succeeded', 'failed', 'canceled')
            )
        )
        FROM latest_message lm
    ), false)::boolean AS latest_message_terminal,
    coalesce((
        SELECT EXISTS (
            SELECT 1
            FROM decisions d
            JOIN messages dm ON dm.id=d.message_id
            WHERE d.room_id=lm.room_id
              AND d.status='pending'
              AND (d.expires_at IS NULL OR d.expires_at>clock_timestamp())
              AND d.created_at>=lm.created_at
              AND (
                  d.requested_by_actor_id=ANY(lm.mentioned_actor_ids)
                  OR cardinality(lm.mentioned_actor_ids)=0
              )
              AND (
                  dm.local_run_id IS NULL
                  OR EXISTS (
                      SELECT 1
                      FROM agent_runtime_inputs input
                      JOIN agent_local_run_inputs relation
                        ON relation.context_key=input.context_key
                       AND relation.input_id=input.input_id
                      WHERE input.source_kind='inbox'
                        AND input.source_message_id=lm.id
                        AND relation.run_id=dm.local_run_id
                  )
                  OR EXISTS (
                      SELECT 1
                      FROM agent_execution_contexts ctx
                      JOIN agent_runtime_inputs input
                        ON input.context_key=ctx.context_key
                      JOIN agent_local_run_inputs relation
                        ON relation.context_key=input.context_key
                       AND relation.input_id=input.input_id
                      WHERE ctx.context_kind='meta'
                        AND ctx.room_id=sqlc.arg(room_id)::text
                        AND ctx.agent_actor_id=ANY(lm.mentioned_actor_ids)
                        AND input.source_kind='inbox'
                        AND input.created_at>=lm.created_at
                        AND jsonb_typeof(input.payload->'invocationMessageIds')='array'
                        AND (input.payload->'invocationMessageIds') ? lm.id
                        AND relation.run_id=dm.local_run_id
                  )
              )
        )
        FROM latest_message lm
    ), false)::boolean AS has_pending_human_decision;

-- name: PauseAgentTemplateOriginRoutines :many
UPDATE room_reminders
SET enabled=false, next_run_at=NULL, revision=revision+1, updated_at=clock_timestamp()
WHERE template_agent_actor_id=$1
RETURNING *;

-- name: RecordRoomReminderFireOutcome :exec
UPDATE room_reminders
SET last_fire_status=sqlc.arg(last_fire_status)::text,
    last_fire_at=sqlc.arg(last_fire_at)::timestamptz,
    last_fire_detail=sqlc.arg(last_fire_detail)::text,
    updated_at=clock_timestamp()
WHERE id=sqlc.arg(id)::text;

-- name: ListMatchingOnceWaitReminders :many
-- Active once_wait Routines belonging to a Room the event owner participates in
-- whose wait_event_source and wait_event_key match the incoming event.
SELECT reminder.*
FROM room_reminders reminder
JOIN rooms room
  ON room.id = reminder.room_id
 AND room.tenant_id = reminder.tenant_id
 AND room.deleted_at IS NULL
 AND room.archived_at IS NULL
WHERE reminder.tenant_id = sqlc.arg(tenant_id)::text
  AND reminder.cadence_kind = 'once_wait'
  AND reminder.enabled
  AND reminder.wait_event_source = sqlc.arg(wait_event_source)::text
  AND reminder.wait_event_key = sqlc.arg(wait_event_key)::text
  AND reminder.event_owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND EXISTS (
      SELECT 1
      FROM active_room_members member
      WHERE member.room_id = reminder.room_id
        AND member.tenant_id = reminder.tenant_id
        AND member.actor_id = sqlc.arg(owner_actor_id)::text
  )
  AND (
      room.direct_agent_actor_id IS NULL OR EXISTS (
          SELECT 1 FROM agent_registrations reg
          WHERE reg.actor_id = room.direct_agent_actor_id
            AND reg.tenant_id = room.tenant_id
            AND reg.status = 'active'
      )
  )
  AND (
      reminder.template_agent_actor_id IS NULL OR EXISTS (
          SELECT 1 FROM agent_registrations reg
          WHERE reg.actor_id = reminder.template_agent_actor_id
            AND reg.tenant_id = reminder.tenant_id
            AND reg.status = 'active'
      )
  )
  AND (
      reminder.mention_actor_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM agent_registrations reg
          WHERE reg.actor_id = reminder.mention_actor_id
            AND reg.tenant_id = reminder.tenant_id
            AND reg.status <> 'active'
      )
  )
ORDER BY reminder.created_at ASC, reminder.id ASC;

-- name: LockActiveOnceWaitReminder :one
SELECT reminder.*
FROM room_reminders reminder
JOIN rooms room
  ON room.id = reminder.room_id
 AND room.tenant_id = reminder.tenant_id
 AND room.deleted_at IS NULL
 AND room.archived_at IS NULL
WHERE reminder.id = sqlc.arg(id)::text
  AND reminder.tenant_id = sqlc.arg(tenant_id)::text
  AND reminder.cadence_kind = 'once_wait'
  AND reminder.enabled
  AND (
      room.direct_agent_actor_id IS NULL OR EXISTS (
          SELECT 1 FROM agent_registrations reg
          WHERE reg.actor_id = room.direct_agent_actor_id
            AND reg.tenant_id = room.tenant_id
            AND reg.status = 'active'
      )
  )
  AND (
      reminder.template_agent_actor_id IS NULL OR EXISTS (
          SELECT 1 FROM agent_registrations reg
          WHERE reg.actor_id = reminder.template_agent_actor_id
            AND reg.tenant_id = reminder.tenant_id
            AND reg.status = 'active'
      )
  )
  AND (
      reminder.mention_actor_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM agent_registrations reg
          WHERE reg.actor_id = reminder.mention_actor_id
            AND reg.tenant_id = reminder.tenant_id
            AND reg.status <> 'active'
      )
  )
FOR UPDATE OF reminder;

-- name: FinishOnceWaitReminder :one
UPDATE room_reminders
SET enabled = false,
    next_run_at = NULL,
    last_fire_status = sqlc.arg(last_fire_status)::text,
    last_fire_at = sqlc.arg(last_fire_at)::timestamptz,
    last_fire_detail = sqlc.arg(last_fire_detail)::text,
    revision = revision + 1,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND enabled
RETURNING *;

-- name: LockActiveOnceWaitReminderBySourceKey :one
-- Finds an already-active once_wait Routine matching the same Room, source,
-- and key so automated quota-resume scheduling stays deduplicated.
SELECT reminder.*
FROM room_reminders reminder
WHERE reminder.tenant_id = sqlc.arg(tenant_id)::text
  AND reminder.room_id = sqlc.arg(room_id)::text
  AND reminder.cadence_kind = 'once_wait'
  AND reminder.enabled
  AND reminder.wait_event_source = sqlc.arg(wait_event_source)::text
  AND reminder.wait_event_key = sqlc.arg(wait_event_key)::text
ORDER BY reminder.created_at ASC, reminder.id ASC
LIMIT 1
FOR UPDATE OF reminder;

-- name: RescheduleOnceWaitReminder :one
UPDATE room_reminders
SET instruction = sqlc.arg(instruction)::text,
    run_at = sqlc.arg(run_at)::timestamptz,
    next_run_at = sqlc.arg(next_run_at)::timestamptz,
    revision = revision + 1,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND enabled
RETURNING *;

-- name: ListActiveQuotaResetOnceWaitReminders :many
SELECT reminder.*
FROM room_reminders reminder
JOIN rooms room
  ON room.id = reminder.room_id
 AND room.tenant_id = reminder.tenant_id
 AND room.deleted_at IS NULL
 AND room.archived_at IS NULL
WHERE reminder.tenant_id = sqlc.arg(tenant_id)::text
  AND reminder.cadence_kind = 'once_wait'
  AND reminder.enabled
  AND reminder.wait_event_source = 'quota_reset'
  AND (sqlc.arg(wait_event_key)::text = '' OR reminder.wait_event_key = sqlc.arg(wait_event_key)::text)
  AND (
      room.direct_agent_actor_id IS NULL OR EXISTS (
          SELECT 1 FROM agent_registrations reg
          WHERE reg.actor_id = room.direct_agent_actor_id
            AND reg.tenant_id = room.tenant_id
            AND reg.status = 'active'
      )
  )
  AND (
      reminder.template_agent_actor_id IS NULL OR EXISTS (
          SELECT 1 FROM agent_registrations reg
          WHERE reg.actor_id = reminder.template_agent_actor_id
            AND reg.tenant_id = reminder.tenant_id
            AND reg.status = 'active'
      )
  )
  AND (
      reminder.mention_actor_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM agent_registrations reg
          WHERE reg.actor_id = reminder.mention_actor_id
            AND reg.tenant_id = reminder.tenant_id
            AND reg.status <> 'active'
      )
  )
ORDER BY reminder.next_run_at ASC NULLS LAST, reminder.id ASC
LIMIT 100;

-- name: FinishActiveQuotaResetRemindersForTask :execrows
-- Closes any active automated quota_reset once_wait Routines belonging to a
-- Task when that Task leaves waiting (resumed, stopped, resolved, or archived)
-- so orphaned quota reminders cannot linger until their original deadline.
UPDATE room_reminders
SET enabled = false,
    next_run_at = NULL,
    last_fire_status = 'skipped_closed',
    last_fire_at = clock_timestamp(),
    last_fire_detail = sqlc.arg(detail)::text,
    revision = revision + 1,
    updated_at = clock_timestamp()
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND cadence_kind = 'once_wait'
  AND enabled
  AND wait_event_source = 'quota_reset'
  AND wait_event_key = lower(btrim(sqlc.arg(task_id)::text));

-- name: ListActiveWatchPRRemindersInRoom :many
-- Locks active GitHub once_wait Routines in one Room for a canonical PR key
-- so watch-pr upsert deduplication and stop operations stay atomic.
SELECT reminder.*
FROM room_reminders reminder
WHERE reminder.tenant_id = sqlc.arg(tenant_id)::text
  AND reminder.room_id = sqlc.arg(room_id)::text
  AND reminder.cadence_kind = 'once_wait'
  AND reminder.enabled
  AND reminder.wait_event_source = 'github'
  AND lower(reminder.wait_event_key) = lower(sqlc.arg(wait_event_key)::text)
ORDER BY reminder.created_at ASC, reminder.id ASC
FOR UPDATE OF reminder;

-- name: ReplaceWatchPRReminder :one
-- Atomically replaces an existing active composite watch-pr Routine in place
-- without stacking duplicate watches.
UPDATE room_reminders
SET name = sqlc.arg(name)::text,
    instruction = sqlc.arg(instruction)::text,
    mention_actor_id = sqlc.narg(mention_actor_id)::text,
    timezone = sqlc.arg(timezone)::text,
    run_at = sqlc.arg(run_at)::timestamptz,
    next_run_at = sqlc.arg(next_run_at)::timestamptz,
    model_override = sqlc.narg(model_override)::text,
    reasoning_effort_override = sqlc.narg(reasoning_effort_override)::text,
    work_item_id = sqlc.narg(work_item_id)::text,
    wait_event_kinds = sqlc.arg(wait_event_kinds)::text[],
    event_owner_actor_id = COALESCE(sqlc.narg(event_owner_actor_id)::text, event_owner_actor_id),
    quiet_when_unchanged = sqlc.arg(quiet_when_unchanged)::boolean,
    fail_loud_on_missing_source = sqlc.arg(fail_loud_on_missing_source)::boolean,
    enabled = true,
    revision = revision + 1,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND room_id = sqlc.arg(room_id)::text
  AND cadence_kind = 'once_wait'
  AND enabled
RETURNING *;

-- name: StopWatchPRReminder :one
-- Atomically stops an active composite watch-pr Routine inside a Room write.
UPDATE room_reminders
SET instruction = sqlc.arg(instruction)::text,
    enabled = false,
    next_run_at = NULL,
    last_fire_status = 'skipped_closed',
    last_fire_at = sqlc.arg(stopped_at)::timestamptz,
    last_fire_detail = sqlc.arg(detail)::text,
    revision = revision + 1,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND room_id = sqlc.arg(room_id)::text
  AND cadence_kind = 'once_wait'
  AND enabled
RETURNING *;

-- name: UpdateWatchPRReminderOnEvent :one
-- Atomically persists a watch-pr state transition only while the Routine,
-- Room, owner membership, and canonical GitHub PR subject all still match.
UPDATE room_reminders
SET instruction = sqlc.arg(instruction)::text,
    enabled = sqlc.arg(enabled)::boolean,
    next_run_at = CASE WHEN sqlc.arg(enabled)::boolean THEN next_run_at ELSE NULL END,
    last_fire_status = sqlc.arg(last_fire_status)::text,
    last_fire_at = sqlc.arg(last_fire_at)::timestamptz,
    last_fire_detail = sqlc.arg(last_fire_detail)::text,
    revision = revision + 1,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND cadence_kind = 'once_wait'
  AND enabled
  AND lower(wait_event_source) = 'github'
  AND lower(wait_event_key) = lower(sqlc.arg(wait_event_key)::text)
  AND EXISTS (
      SELECT 1
      FROM rooms room
      WHERE room.id = room_reminders.room_id
        AND room.tenant_id = room_reminders.tenant_id
        AND room.deleted_at IS NULL
        AND room.archived_at IS NULL
        AND (
            room.direct_agent_actor_id IS NULL OR EXISTS (
                SELECT 1 FROM agent_registrations reg
                WHERE reg.actor_id = room.direct_agent_actor_id
                  AND reg.tenant_id = room.tenant_id
                  AND reg.status = 'active'
            )
        )
  )
  AND (
      room_reminders.template_agent_actor_id IS NULL OR EXISTS (
          SELECT 1 FROM agent_registrations reg
          WHERE reg.actor_id = room_reminders.template_agent_actor_id
            AND reg.tenant_id = room_reminders.tenant_id
            AND reg.status = 'active'
      )
  )
  AND (
      room_reminders.mention_actor_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM agent_registrations reg
          WHERE reg.actor_id = room_reminders.mention_actor_id
            AND reg.tenant_id = room_reminders.tenant_id
            AND reg.status <> 'active'
      )
  )
  AND room_reminders.event_owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND EXISTS (
      SELECT 1
      FROM active_room_members member
      WHERE member.room_id = room_reminders.room_id
        AND member.tenant_id = room_reminders.tenant_id
        AND member.actor_id = sqlc.arg(owner_actor_id)::text
  )
RETURNING *;

-- name: UpdateRoomReminderInstruction :exec
-- Updates the persisted instruction of a Routine after a deadline transition
-- so watch-pr terminal state stays synchronized with disabled status.
UPDATE room_reminders
SET instruction = sqlc.arg(instruction)::text,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text;

-- name: ListOwnerGitHubConnectionIdentities :many
-- Read-only lookup of active GitHub external_connections belonging to one
-- Human Actor's account so watch-pr can verify Owner GitHub identity.
SELECT coalesce(conn.remote_user_id, '')::text AS remote_user_id,
       coalesce(conn.identity_label, '')::text AS identity_label
FROM actors owner_actor
JOIN external_connections conn
  ON conn.account_id = owner_actor.account_id
WHERE owner_actor.id = sqlc.arg(owner_actor_id)::text
  AND owner_actor.tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor.kind = 'human'
  AND lower(conn.provider) = 'github'
  AND conn.status = 'active';

-- name: ListOwnerExternalIdentitiesForSource :many
-- Read-only lookup of verified Owner and Bot external identities for one
-- Human Actor across active external_connections and enabled
-- external_channel_bindings so event_listener anti-self-trigger and from=me
-- checks cover every wired source.
SELECT 'connection'::text AS origin,
       lower(conn.provider)::text AS provider,
       conn.id::text AS connection_id,
       coalesce(conn.remote_team_id, '')::text AS workspace_id,
       coalesce(conn.remote_user_id, '')::text AS external_user_id,
       coalesce(conn.identity_label, '')::text AS identity_label,
       coalesce(conn.remote_principal_key, '')::text AS principal_key,
       ''::text AS bot_id,
       ''::text AS bot_handle,
       false::boolean AS anti_self_only
FROM actors owner_actor
JOIN external_connections conn
  ON conn.account_id = owner_actor.account_id
WHERE owner_actor.id = sqlc.arg(owner_actor_id)::text
  AND owner_actor.tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor.kind = 'human'
  AND lower(conn.provider) = ANY(sqlc.arg(providers)::text[])
  AND conn.status = 'active'
UNION ALL
SELECT 'channel_binding'::text AS origin,
       lower(binding.provider)::text AS provider,
       ''::text AS connection_id,
       coalesce(binding.workspace_id, '')::text AS workspace_id,
       CASE
           WHEN binding.created_by_actor_id = sqlc.arg(owner_actor_id)::text
             OR (reg.agent_type = 'anotherme' AND reg.represented_human_actor_id = sqlc.arg(owner_actor_id)::text)
             OR (reg.agent_type <> 'anotherme' AND reg.created_by_actor_id = sqlc.arg(owner_actor_id)::text)
           THEN coalesce(binding.owner_external_user_id, '')::text
           ELSE ''::text
       END AS external_user_id,
       ''::text AS identity_label,
       ''::text AS principal_key,
       coalesce(binding.external_bot_id, '')::text AS bot_id,
       coalesce(binding.external_bot_handle, '')::text AS bot_handle,
       (NOT (
           binding.created_by_actor_id = sqlc.arg(owner_actor_id)::text
           OR (reg.agent_type = 'anotherme' AND reg.represented_human_actor_id = sqlc.arg(owner_actor_id)::text)
           OR (reg.agent_type <> 'anotherme' AND reg.created_by_actor_id = sqlc.arg(owner_actor_id)::text)
       ))::boolean AS anti_self_only
FROM external_channel_bindings binding
JOIN agent_registrations reg
  ON reg.actor_id = binding.agent_actor_id
 AND reg.tenant_id = binding.tenant_id
 AND reg.status = 'active'
WHERE binding.tenant_id = sqlc.arg(tenant_id)::text
  AND binding.enabled = true
  AND lower(binding.provider) = ANY(sqlc.arg(providers)::text[])
  AND (
      binding.created_by_actor_id = sqlc.arg(owner_actor_id)::text
      OR (reg.agent_type = 'anotherme' AND reg.represented_human_actor_id = sqlc.arg(owner_actor_id)::text)
      OR (reg.agent_type <> 'anotherme' AND reg.created_by_actor_id = sqlc.arg(owner_actor_id)::text)
      OR EXISTS (
          SELECT 1
          FROM room_reminders rr
          JOIN active_room_members arm
            ON arm.room_id = rr.room_id
           AND arm.tenant_id = rr.tenant_id
           AND arm.actor_id = binding.agent_actor_id
          WHERE rr.tenant_id = binding.tenant_id
            AND rr.event_owner_actor_id = sqlc.arg(owner_actor_id)::text
            AND rr.cadence_kind = 'event_listener'
            AND rr.enabled
      )
  );

-- name: FinishMatchingOnceWaitReminder :one
-- Atomically finishes an active once_wait Routine only when its tenant,
-- cadence_kind, normalized wait_event_source, normalized wait_event_key,
-- active Room, and owner membership predicates all still hold.
UPDATE room_reminders
SET enabled = false,
    next_run_at = NULL,
    last_fire_status = sqlc.arg(last_fire_status)::text,
    last_fire_at = sqlc.arg(last_fire_at)::timestamptz,
    last_fire_detail = sqlc.arg(last_fire_detail)::text,
    revision = revision + 1,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND cadence_kind = 'once_wait'
  AND enabled
  AND lower(wait_event_source) = sqlc.arg(wait_event_source)::text
  AND lower(wait_event_key) = sqlc.arg(wait_event_key)::text
  AND room_reminders.event_owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND EXISTS (
      SELECT 1
      FROM rooms room
      WHERE room.id = room_reminders.room_id
        AND room.tenant_id = room_reminders.tenant_id
        AND room.deleted_at IS NULL
        AND room.archived_at IS NULL
  )
  AND EXISTS (
      SELECT 1
      FROM active_room_members member
      WHERE member.room_id = room_reminders.room_id
        AND member.tenant_id = room_reminders.tenant_id
        AND member.actor_id = sqlc.arg(owner_actor_id)::text
  )
RETURNING *;

-- name: ValidateReminderWorkItemInTenant :one
-- Verifies a Work Item exists in tenant_id, is unarchived, and is accessible
-- by caller_actor_id (same Tenant for Humans; same Work Item visibility rules
-- as GetWorkItemForAgent for Agents) before linking a Routine to it.
SELECT wi.id
FROM work_items wi
JOIN actors caller
  ON caller.tenant_id = wi.tenant_id
 AND caller.id = sqlc.arg(caller_actor_id)::text
WHERE wi.id = sqlc.arg(work_item_id)::text
  AND wi.tenant_id = sqlc.arg(tenant_id)::text
  AND wi.archived_at IS NULL
  AND (
      caller.kind = 'human'
      OR (
          caller.kind = 'agent'
          AND (
              wi.created_by_actor_id = caller.id
              OR EXISTS (
                  SELECT 1 FROM work_item_assignments assignment
                  WHERE assignment.work_item_id = wi.id
                    AND assignment.actor_id = caller.id
              )
              OR EXISTS (
                  SELECT 1 FROM work_item_description_references reference
                  WHERE reference.work_item_id = wi.id
                    AND reference.actor_id = caller.id
              )
              OR EXISTS (
                  SELECT 1 FROM work_item_comment_references reference
                  WHERE reference.work_item_id = wi.id
                    AND reference.actor_id = caller.id
              )
              OR EXISTS (
                  SELECT 1 FROM work_item_access_grants access_grant
                  WHERE access_grant.work_item_id = wi.id
                    AND access_grant.actor_id = caller.id
              )
          )
      )
  )
FOR KEY SHARE OF wi;

-- name: InsertRoutineRun :one
INSERT INTO routine_runs (
    id, tenant_id, room_id, routine_id, trigger_kind, status,
    started_at, finished_at, summary, error_message,
    trigger_payload_summary, run_session_id, message_id, fold_key, routine_revision,
    results_to_mode, results_to_target, results_to_owner_actor_id, results_to_binding_snapshot,
    webhook_endpoint_id
) VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(room_id)::text,
    sqlc.arg(routine_id)::text,
    sqlc.arg(trigger_kind)::text,
    sqlc.arg(status)::text,
    sqlc.arg(started_at)::timestamptz,
    sqlc.narg(finished_at)::timestamptz,
    sqlc.arg(summary)::text,
    sqlc.arg(error_message)::text,
    sqlc.arg(trigger_payload_summary)::text,
    sqlc.narg(run_session_id)::text,
    sqlc.narg(message_id)::text,
    sqlc.narg(fold_key)::text,
    sqlc.narg(routine_revision)::bigint,
    coalesce(nullif(sqlc.arg(results_to_mode)::text, ''), 'room'),
    sqlc.narg(results_to_target)::text,
    sqlc.narg(results_to_owner_actor_id)::text,
    sqlc.narg(results_to_binding_snapshot)::jsonb,
    sqlc.narg(webhook_endpoint_id)::text
)
RETURNING *;

-- name: ListRoutineRuns :many
SELECT *
FROM routine_runs
WHERE routine_id = sqlc.arg(routine_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND room_id = sqlc.arg(room_id)::text
  AND (
    sqlc.narg(cursor_started_at)::timestamptz IS NULL
    OR (started_at, id) < (sqlc.narg(cursor_started_at)::timestamptz, sqlc.narg(cursor_id)::text)
  )
ORDER BY started_at DESC, id DESC
LIMIT sqlc.arg(list_limit)::int;

-- name: GetRoutineRun :one
SELECT *
FROM routine_runs
WHERE id = sqlc.arg(id)::text
  AND routine_id = sqlc.arg(routine_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND room_id = sqlc.arg(room_id)::text;

-- name: LockRoutineRunForUpdate :one
SELECT *
FROM routine_runs
WHERE id = sqlc.arg(id)::text
  AND routine_id = sqlc.arg(routine_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND room_id = sqlc.arg(room_id)::text
FOR NO KEY UPDATE;

-- name: MarkRoutineRunCancellationRequested :one
UPDATE routine_runs
SET cancellation_requested_at = COALESCE(cancellation_requested_at, sqlc.arg(requested_at)::timestamptz),
    summary = CASE WHEN sqlc.arg(summary)::text <> '' THEN sqlc.arg(summary)::text ELSE summary END,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND routine_id = sqlc.arg(routine_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND status = 'running'
RETURNING *;

-- name: SkipUndispatchedRoutineRuns :exec
-- An archive may already have removed the wake envelopes. Only settle
-- undispatched runs, never a run that already handed off a message.
UPDATE routine_runs
SET status = 'skipped_inactive',
    finished_at = sqlc.arg(finished_at)::timestamptz,
    summary = sqlc.arg(summary)::text,
    updated_at = clock_timestamp()
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND room_id = sqlc.arg(room_id)::text
  AND routine_id = sqlc.arg(routine_id)::text
  AND status = 'running'
  AND message_id IS NULL;

-- name: UpdateRoutineRunTerminal :one
UPDATE routine_runs
SET status = sqlc.arg(status)::text,
    finished_at = sqlc.arg(finished_at)::timestamptz,
    summary = CASE WHEN sqlc.arg(summary)::text <> '' THEN sqlc.arg(summary)::text ELSE summary END,
    error_message = CASE WHEN sqlc.arg(error_message)::text <> '' THEN sqlc.arg(error_message)::text ELSE error_message END,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND routine_id = sqlc.arg(routine_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND status = 'running'
RETURNING *;

-- name: FinalizeRoutineRunDelivery :one
UPDATE routine_runs
SET status = sqlc.arg(status)::text,
    finished_at = sqlc.narg(finished_at)::timestamptz,
    summary = CASE WHEN sqlc.arg(summary)::text <> '' THEN sqlc.arg(summary)::text ELSE summary END,
    message_id = COALESCE(sqlc.narg(message_id)::text, message_id),
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND status = 'running'
RETURNING *;

-- name: AttachRoutineRunMessageIDByID :execrows
UPDATE routine_runs
SET message_id = sqlc.arg(message_id)::text,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND status = 'running'
  AND message_id IS NULL;

-- name: LockRoutineLocalRunForUpdate :one
SELECT run_id, context_key, status, cancellation_requested, terminal, updated_at
FROM agent_local_runs
WHERE run_id = sqlc.arg(run_id)::text
  AND context_key = sqlc.arg(context_key)::text
FOR NO KEY UPDATE;

-- name: TouchAgentLocalRunCancellation :execrows
UPDATE agent_local_runs
SET updated_at = clock_timestamp()
WHERE context_key = sqlc.arg(context_key)::text
  AND run_id = sqlc.arg(run_id)::text
  AND status = 'running'
  AND cancellation_requested;

-- name: GetRoutineRunActiveLocalRun :one
-- Finds the underlying agent_local_runs record (if any) associated with a
-- running routine_runs row via run_session_id, message_id, or routine_run_messages.
SELECT matched.run_id,
       matched.context_key,
       matched.status,
       matched.cancellation_requested,
       matched.terminal,
       matched.agent_actor_id,
       matched.agent_management_id,
       matched.context_room_id
FROM (
    SELECT run.run_id,
           run.context_key,
           run.status,
           run.cancellation_requested,
           run.terminal,
           run.created_at,
           ctx.agent_actor_id,
           ctx.agent_management_id,
           coalesce(ctx.room_id, '')::text AS context_room_id
    FROM agent_local_runs run
    JOIN agent_execution_contexts ctx
      ON ctx.context_key = run.context_key
    WHERE ctx.tenant_id = sqlc.arg(tenant_id)::text
      AND sqlc.narg(run_session_id)::text IS NOT NULL
      AND run.run_id = sqlc.narg(run_session_id)::text
    UNION ALL
    SELECT run.run_id,
           run.context_key,
           run.status,
           run.cancellation_requested,
           run.terminal,
           run.created_at,
           ctx.agent_actor_id,
           ctx.agent_management_id,
           coalesce(ctx.room_id, '')::text AS context_room_id
    FROM agent_runtime_inputs inp
    JOIN agent_local_run_inputs rel
      ON rel.context_key = inp.context_key
     AND rel.input_id = inp.input_id
    JOIN agent_local_runs run
      ON run.run_id = rel.run_id
    JOIN agent_execution_contexts ctx
      ON ctx.context_key = run.context_key
    WHERE ctx.tenant_id = sqlc.arg(tenant_id)::text
      AND sqlc.narg(message_id)::text IS NOT NULL
      AND (
        inp.source_message_id = sqlc.narg(message_id)::text
        OR (
          jsonb_typeof(inp.payload->'invocationMessageIds') = 'array'
          AND (inp.payload->'invocationMessageIds') ? sqlc.narg(message_id)::text
        )
      )
    UNION ALL
    SELECT run.run_id,
           run.context_key,
           run.status,
           run.cancellation_requested,
           run.terminal,
           run.created_at,
           ctx.agent_actor_id,
           ctx.agent_management_id,
           coalesce(ctx.room_id, '')::text AS context_room_id
    FROM routine_run_messages rrm
    JOIN agent_runtime_inputs inp
      ON inp.source_message_id = rrm.message_id
    JOIN agent_local_run_inputs rel
      ON rel.context_key = inp.context_key
     AND rel.input_id = inp.input_id
    JOIN agent_local_runs run
      ON run.run_id = rel.run_id
    JOIN agent_execution_contexts ctx
      ON ctx.context_key = run.context_key
    WHERE rrm.routine_run_id = sqlc.narg(routine_run_id)::text
      AND rrm.tenant_id = sqlc.arg(tenant_id)::text
      AND ctx.tenant_id = sqlc.arg(tenant_id)::text
      AND sqlc.narg(routine_run_id)::text IS NOT NULL
    UNION ALL
    SELECT run.run_id,
           run.context_key,
           run.status,
           run.cancellation_requested,
           run.terminal,
           run.created_at,
           ctx.agent_actor_id,
           ctx.agent_management_id,
           coalesce(ctx.room_id, '')::text AS context_room_id
    FROM routine_run_messages rrm
    JOIN agent_runtime_inputs inp
      ON jsonb_typeof(inp.payload->'invocationMessageIds') = 'array'
     AND (inp.payload->'invocationMessageIds') ? rrm.message_id
    JOIN agent_local_run_inputs rel
      ON rel.context_key = inp.context_key
     AND rel.input_id = inp.input_id
    JOIN agent_local_runs run
      ON run.run_id = rel.run_id
    JOIN agent_execution_contexts ctx
      ON ctx.context_key = run.context_key
    WHERE rrm.routine_run_id = sqlc.narg(routine_run_id)::text
      AND rrm.tenant_id = sqlc.arg(tenant_id)::text
      AND ctx.tenant_id = sqlc.arg(tenant_id)::text
      AND sqlc.narg(routine_run_id)::text IS NOT NULL
) matched
ORDER BY matched.created_at DESC, matched.run_id DESC
LIMIT 1;

-- name: ListMetaContextKeysForRoutineCancel :many
-- Returns every Meta execution context key that holds or may ingest a routine
-- run's trigger or folded messages or local run, sorted ascending for
-- deadlock-free locking.
SELECT DISTINCT context_key
FROM (
    SELECT run.context_key
    FROM agent_local_runs run
    JOIN agent_execution_contexts ctx
      ON ctx.context_key = run.context_key
    WHERE ctx.tenant_id = sqlc.arg(tenant_id)::text
      AND sqlc.narg(run_session_id)::text IS NOT NULL
      AND run.run_id = sqlc.narg(run_session_id)::text
    UNION
    SELECT inp.context_key
    FROM agent_runtime_inputs inp
    JOIN agent_execution_contexts ctx
      ON ctx.context_key = inp.context_key
    WHERE ctx.tenant_id = sqlc.arg(tenant_id)::text
      AND sqlc.narg(message_id)::text IS NOT NULL
      AND (
        inp.source_message_id = sqlc.narg(message_id)::text
        OR (
          jsonb_typeof(inp.payload->'invocationMessageIds') = 'array'
          AND (inp.payload->'invocationMessageIds') ? sqlc.narg(message_id)::text
        )
      )
    UNION
    SELECT inp.context_key
    FROM routine_run_messages rrm
    JOIN agent_runtime_inputs inp
      ON inp.source_message_id = rrm.message_id
    JOIN agent_execution_contexts ctx
      ON ctx.context_key = inp.context_key
     AND ctx.tenant_id = rrm.tenant_id
    WHERE rrm.tenant_id = sqlc.arg(tenant_id)::text
      AND sqlc.narg(routine_run_id)::text IS NOT NULL
      AND rrm.routine_run_id = sqlc.narg(routine_run_id)::text
    UNION
    SELECT inp.context_key
    FROM routine_run_messages rrm
    JOIN agent_runtime_inputs inp
      ON jsonb_typeof(inp.payload->'invocationMessageIds') = 'array'
     AND (inp.payload->'invocationMessageIds') ? rrm.message_id
    JOIN agent_execution_contexts ctx
      ON ctx.context_key = inp.context_key
     AND ctx.tenant_id = rrm.tenant_id
    WHERE rrm.tenant_id = sqlc.arg(tenant_id)::text
      AND sqlc.narg(routine_run_id)::text IS NOT NULL
      AND rrm.routine_run_id = sqlc.narg(routine_run_id)::text
    UNION
    SELECT ctx.context_key
    FROM messages msg
    JOIN rooms r
      ON r.id = msg.room_id
     AND r.tenant_id = msg.tenant_id
    JOIN agent_execution_contexts ctx
      ON ctx.tenant_id = msg.tenant_id
     AND ctx.context_kind = 'meta'
     AND ctx.terminal_reason IS NULL
     AND ctx.room_id = coalesce(r.parent_room_id, r.id)
    WHERE msg.tenant_id = sqlc.arg(tenant_id)::text
      AND sqlc.narg(message_id)::text IS NOT NULL
      AND msg.id = sqlc.narg(message_id)::text
    UNION
    SELECT ctx.context_key
    FROM routine_run_messages rrm
    JOIN messages msg
      ON msg.id = rrm.message_id
     AND msg.tenant_id = rrm.tenant_id
    JOIN rooms r
      ON r.id = msg.room_id
     AND r.tenant_id = msg.tenant_id
    JOIN agent_execution_contexts ctx
      ON ctx.tenant_id = msg.tenant_id
     AND ctx.context_kind = 'meta'
     AND ctx.terminal_reason IS NULL
     AND ctx.room_id = coalesce(r.parent_room_id, r.id)
    WHERE rrm.tenant_id = sqlc.arg(tenant_id)::text
      AND sqlc.narg(routine_run_id)::text IS NOT NULL
      AND rrm.routine_run_id = sqlc.narg(routine_run_id)::text
) candidates
ORDER BY context_key ASC;

-- name: LockAgentExecutionContextsForUpdate :many
SELECT context_key, tenant_id, agent_actor_id, agent_management_id, coalesce(room_id, '')::text AS room_id
FROM agent_execution_contexts
WHERE context_key = ANY(sqlc.arg(context_keys)::text[])
ORDER BY context_key ASC
FOR NO KEY UPDATE;

-- name: ListRoutineMessageInputsInContext :many
SELECT inp.input_id,
       inp.status AS input_status,
       coalesce(run.run_id, '')::text AS linked_run_id,
       coalesce(run.status, '')::text AS linked_run_status
FROM agent_runtime_inputs inp
LEFT JOIN agent_local_run_inputs rel
  ON rel.context_key = inp.context_key
 AND rel.input_id = inp.input_id
 AND rel.relation = 'initial'
LEFT JOIN agent_local_runs run
  ON run.run_id = rel.run_id
 AND run.context_key = rel.context_key
WHERE inp.context_key = sqlc.arg(context_key)::text
  AND (
    inp.source_message_id = sqlc.arg(message_id)::text
    OR (
      jsonb_typeof(inp.payload->'invocationMessageIds') = 'array'
      AND (inp.payload->'invocationMessageIds') ? sqlc.arg(message_id)::text
    )
  )
ORDER BY inp.input_sequence, inp.input_id;

-- name: CancelRoutineQueuedLocalRun :execrows
UPDATE agent_local_runs
SET status = 'canceled',
    terminal = sqlc.arg(terminal)::jsonb,
    queue_ahead = NULL,
    finished_at = clock_timestamp(),
    updated_at = clock_timestamp()
WHERE run_id = sqlc.arg(run_id)::text
  AND context_key = sqlc.arg(context_key)::text
  AND status = 'queued';

-- name: CancelRoutineQueuedRunInputs :execrows
UPDATE agent_runtime_inputs
SET local_run_id = NULL,
    selection_result = '{"selected":"routine_cancel","effective":"canceled"}'::jsonb,
    updated_at = clock_timestamp()
WHERE context_key = sqlc.arg(context_key)::text
  AND input_id IN (
      SELECT input_id
      FROM agent_local_run_inputs
      WHERE run_id = sqlc.arg(run_id)::text
        AND context_key = sqlc.arg(context_key)::text
  );

-- name: CancelRoutineMessageForRoomAgents :execrows
INSERT INTO room_agent_message_cancellations(tenant_id, room_id, agent_actor_id, message_id)
SELECT message.tenant_id, message.room_id, membership.actor_id, message.id
FROM messages message
JOIN active_room_members membership
  ON membership.room_id = coalesce((SELECT parent_room_id FROM rooms WHERE id = message.room_id), message.room_id)
JOIN actors agent
  ON agent.id = membership.actor_id
 AND agent.tenant_id = message.tenant_id
 AND agent.kind = 'agent'
WHERE message.id = sqlc.arg(message_id)::text
  AND message.tenant_id = sqlc.arg(tenant_id)::text
ON CONFLICT DO NOTHING;

-- name: CancelRoutineRunMessagesForRoomAgents :execrows
INSERT INTO room_agent_message_cancellations(tenant_id, room_id, agent_actor_id, message_id)
SELECT message.tenant_id, message.room_id, membership.actor_id, message.id
FROM routine_run_messages rrm
JOIN messages message
  ON message.id = rrm.message_id
 AND message.tenant_id = rrm.tenant_id
JOIN active_room_members membership
  ON membership.room_id = coalesce((SELECT parent_room_id FROM rooms WHERE id = message.room_id), message.room_id)
JOIN actors agent
  ON agent.id = membership.actor_id
 AND agent.tenant_id = message.tenant_id
 AND agent.kind = 'agent'
WHERE rrm.routine_run_id = sqlc.arg(routine_run_id)::text
  AND rrm.tenant_id = sqlc.arg(tenant_id)::text
ON CONFLICT DO NOTHING;

-- name: RoutineRunMessageCancellationExists :one
SELECT EXISTS (
    SELECT 1
    FROM room_agent_message_cancellations
    WHERE message_id = sqlc.arg(message_id)::text
      AND tenant_id = sqlc.arg(tenant_id)::text
)::boolean;

-- name: ListActiveAutomationsForWorkItems :many
SELECT rr.id, rr.work_item_id, rr.room_id, rr.name, rr.cadence_kind,
       rr.enabled, rr.next_run_at, rr.last_fire_status
FROM room_reminders rr
JOIN rooms room
  ON room.id = rr.room_id
 AND room.tenant_id = rr.tenant_id
 AND room.deleted_at IS NULL
JOIN active_room_members membership
  ON membership.room_id = collaboration_membership_room_id(rr.room_id)
 AND membership.tenant_id = rr.tenant_id
 AND membership.actor_id = sqlc.arg(viewer_actor_id)::text
WHERE rr.tenant_id = sqlc.arg(tenant_id)::text
  AND rr.enabled = true
  AND rr.work_item_id = ANY(sqlc.arg(work_item_ids)::text[])
  AND room_actor_participating(rr.room_id, sqlc.arg(viewer_actor_id)::text)
ORDER BY rr.created_at DESC, rr.id DESC;

-- name: ListActiveEventListenerReminders :many
-- Active persistent event_listener Routines in tenant_id strictly owned by
-- owner_actor_id (never another member in a shared group Room), belonging to
-- an unarchived Room where owner_actor_id is an active member and creator/target
-- agents remain active and sponsored by owner_actor_id.
SELECT reminder.*
FROM room_reminders reminder
JOIN rooms room
  ON room.id = reminder.room_id
 AND room.tenant_id = reminder.tenant_id
 AND room.deleted_at IS NULL
 AND room.archived_at IS NULL
WHERE reminder.tenant_id = sqlc.arg(tenant_id)::text
  AND reminder.cadence_kind = 'event_listener'
  AND reminder.enabled
  AND reminder.event_rules IS NOT NULL
  AND reminder.event_owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND (
      room.direct_human_actor_id IS NULL
      OR room.direct_human_actor_id = sqlc.arg(owner_actor_id)::text
  )
  AND (
      reminder.created_by_actor_id = sqlc.arg(owner_actor_id)::text
      OR EXISTS (
          SELECT 1
          FROM agent_registrations creator_reg
          WHERE creator_reg.actor_id = reminder.created_by_actor_id
            AND creator_reg.tenant_id = reminder.tenant_id
            AND creator_reg.status = 'active'
            AND (
                (creator_reg.agent_type = 'anotherme' AND creator_reg.represented_human_actor_id = sqlc.arg(owner_actor_id)::text)
                OR (creator_reg.agent_type <> 'anotherme' AND creator_reg.created_by_actor_id = sqlc.arg(owner_actor_id)::text)
            )
      )
  )
  AND EXISTS (
      SELECT 1
      FROM active_room_members member
      WHERE member.room_id = reminder.room_id
        AND member.tenant_id = reminder.tenant_id
        AND member.actor_id = sqlc.arg(owner_actor_id)::text
  )
  AND (
      room.direct_agent_actor_id IS NULL OR EXISTS (
          SELECT 1 FROM agent_registrations reg
          WHERE reg.actor_id = room.direct_agent_actor_id
            AND reg.tenant_id = room.tenant_id
            AND reg.status = 'active'
      )
  )
  AND (
      reminder.template_agent_actor_id IS NULL OR EXISTS (
          SELECT 1 FROM agent_registrations reg
          WHERE reg.actor_id = reminder.template_agent_actor_id
            AND reg.tenant_id = reminder.tenant_id
            AND reg.status = 'active'
      )
  )
  AND (
      reminder.mention_actor_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM agent_registrations reg
          WHERE reg.actor_id = reminder.mention_actor_id
            AND reg.tenant_id = reminder.tenant_id
            AND reg.status <> 'active'
      )
  )
ORDER BY reminder.created_at ASC, reminder.id ASC;

-- name: LockEventListenerFoldKey :exec
-- Serializes concurrent event triggers sharing one (routine_id, fold_key)
-- before locking room_reminders so two simultaneous events fold cleanly
-- without racing to spawn duplicate running executions.
SELECT pg_advisory_xact_lock(
    hashtextextended('routine-fold|' || sqlc.arg(routine_id)::text || '|' || sqlc.arg(fold_key)::text, 0)
);

-- name: LockActiveEventListenerReminder :one
-- Locks one enabled event_listener Routine with FOR NO KEY UPDATE while
-- confirming its owner binding, Room, creator sponsorship, and owner
-- membership are still active.
SELECT reminder.*
FROM room_reminders reminder
JOIN rooms room
  ON room.id = reminder.room_id
 AND room.tenant_id = reminder.tenant_id
 AND room.deleted_at IS NULL
 AND room.archived_at IS NULL
WHERE reminder.id = sqlc.arg(id)::text
  AND reminder.tenant_id = sqlc.arg(tenant_id)::text
  AND reminder.cadence_kind = 'event_listener'
  AND reminder.enabled
  AND reminder.event_rules IS NOT NULL
  AND reminder.event_owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND (
      room.direct_human_actor_id IS NULL
      OR room.direct_human_actor_id = sqlc.arg(owner_actor_id)::text
  )
  AND (
      reminder.created_by_actor_id = sqlc.arg(owner_actor_id)::text
      OR EXISTS (
          SELECT 1
          FROM agent_registrations creator_reg
          WHERE creator_reg.actor_id = reminder.created_by_actor_id
            AND creator_reg.tenant_id = reminder.tenant_id
            AND creator_reg.status = 'active'
            AND (
                (creator_reg.agent_type = 'anotherme' AND creator_reg.represented_human_actor_id = sqlc.arg(owner_actor_id)::text)
                OR (creator_reg.agent_type <> 'anotherme' AND creator_reg.created_by_actor_id = sqlc.arg(owner_actor_id)::text)
            )
      )
  )
  AND EXISTS (
      SELECT 1
      FROM active_room_members member
      WHERE member.room_id = reminder.room_id
        AND member.tenant_id = reminder.tenant_id
        AND member.actor_id = sqlc.arg(owner_actor_id)::text
  )
  AND (
      room.direct_agent_actor_id IS NULL OR EXISTS (
          SELECT 1 FROM agent_registrations reg
          WHERE reg.actor_id = room.direct_agent_actor_id
            AND reg.tenant_id = room.tenant_id
            AND reg.status = 'active'
      )
  )
  AND (
      reminder.template_agent_actor_id IS NULL OR EXISTS (
          SELECT 1 FROM agent_registrations reg
          WHERE reg.actor_id = reminder.template_agent_actor_id
            AND reg.tenant_id = reminder.tenant_id
            AND reg.status = 'active'
      )
  )
  AND (
      reminder.mention_actor_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM agent_registrations reg
          WHERE reg.actor_id = reminder.mention_actor_id
            AND reg.tenant_id = reminder.tenant_id
            AND reg.status <> 'active'
      )
  )
FOR NO KEY UPDATE OF reminder;

-- name: ListRunningRoutineRunsByFoldKey :many
-- Lists newest running routine_runs rows for one (routine_id, fold_key,
-- routine_revision) without locking so the caller can acquire canonical locks
-- (wakes, contexts, local runs, then routine_runs FOR NO KEY UPDATE) in strict
-- deadlock-free order.
SELECT *
FROM routine_runs
WHERE routine_id = sqlc.arg(routine_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND fold_key = sqlc.arg(fold_key)::text
  AND routine_revision = sqlc.arg(routine_revision)::bigint
  AND status = 'running'
ORDER BY started_at DESC, id DESC
LIMIT 10;

-- name: InsertRoutineRunMessage :exec
INSERT INTO routine_run_messages (routine_run_id, tenant_id, message_id, fold_key)
VALUES (
    sqlc.arg(routine_run_id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(message_id)::text,
    sqlc.narg(fold_key)::text
)
ON CONFLICT (message_id) DO NOTHING;

-- name: ListRoutineRunMessageIDs :many
SELECT message_id
FROM routine_run_messages
WHERE routine_run_id = sqlc.arg(routine_run_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
ORDER BY created_at ASC, message_id ASC;

-- name: ListLocalRunsForRoutineMessages :many
SELECT DISTINCT
       run.run_id,
       run.context_key,
       run.status,
       run.cancellation_requested,
       run.terminal,
       ctx.agent_actor_id,
       ctx.agent_management_id,
       coalesce(ctx.room_id, '')::text AS context_room_id
FROM agent_local_runs run
JOIN agent_execution_contexts ctx
  ON ctx.context_key = run.context_key
JOIN agent_local_run_inputs rel
  ON rel.run_id = run.run_id
 AND rel.context_key = run.context_key
JOIN agent_runtime_inputs inp
  ON inp.context_key = rel.context_key
 AND inp.input_id = rel.input_id
WHERE ctx.tenant_id = sqlc.arg(tenant_id)::text
  AND (
    (
      inp.source_message_id IS NOT NULL
      AND inp.source_message_id = ANY(sqlc.arg(message_ids)::text[])
    )
    OR (
      jsonb_typeof(inp.payload->'invocationMessageIds') = 'array'
      AND (inp.payload->'invocationMessageIds') ?| sqlc.arg(message_ids)::text[]
    )
  )
ORDER BY run.context_key ASC, run.run_id ASC;

-- name: InsertRoutineEventListenerReceipt :one
INSERT INTO routine_event_listener_receipts (
    tenant_id, routine_id, source_scope, stable_event_id
) VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(routine_id)::text,
    sqlc.arg(source_scope)::text,
    sqlc.arg(stable_event_id)::text
)
ON CONFLICT (routine_id, source_scope, stable_event_id) DO NOTHING
RETURNING routine_id;

-- name: GetRoutineEventListenerReceipt :one
SELECT routine_run_id, folded, disposition
FROM routine_event_listener_receipts
WHERE routine_id = sqlc.arg(routine_id)::text
  AND source_scope = sqlc.arg(source_scope)::text
  AND stable_event_id = sqlc.arg(stable_event_id)::text;

-- name: UpdateRoutineEventListenerReceipt :exec
UPDATE routine_event_listener_receipts
SET routine_run_id = sqlc.narg(routine_run_id)::text,
    folded = sqlc.arg(folded)::boolean,
    disposition = sqlc.arg(disposition)::text
WHERE routine_id = sqlc.arg(routine_id)::text
  AND source_scope = sqlc.arg(source_scope)::text
  AND stable_event_id = sqlc.arg(stable_event_id)::text;

-- name: HasFoldCapSkipForActiveRun :one
SELECT EXISTS (
    SELECT 1
    FROM routine_runs
    WHERE routine_id = sqlc.arg(routine_id)::text
      AND tenant_id = sqlc.arg(tenant_id)::text
      AND fold_key = sqlc.arg(fold_key)::text
      AND routine_revision = sqlc.arg(routine_revision)::bigint
      AND status = 'skipped_overlap'
      AND started_at >= sqlc.arg(active_run_started_at)::timestamptz
)::boolean;

-- name: IncrementRoutineRunFoldedEventCount :one
-- Atomically increments folded_event_count on an active, non-canceling running
-- routine_runs row matching routine_revision while enforcing the hard cap of
-- 20 folded follow-up events.
UPDATE routine_runs
SET folded_event_count = folded_event_count + 1,
    summary = CASE WHEN sqlc.arg(summary)::text <> '' THEN sqlc.arg(summary)::text ELSE summary END,
    webhook_endpoint_id = COALESCE(webhook_endpoint_id, sqlc.narg(webhook_endpoint_id)::text),
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND routine_id = sqlc.arg(routine_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND routine_revision = sqlc.arg(routine_revision)::bigint
  AND status = 'running'
  AND cancellation_requested_at IS NULL
  AND folded_event_count < 20
RETURNING *;

-- name: GetMessageRoomIDByID :one
SELECT room_id
FROM messages
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: GetRoomReminderByIDInTenant :one
SELECT *
FROM room_reminders
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: DismissRoomReminderEventUpgrade :one
UPDATE room_reminders
SET event_upgrade_dismissed_at = clock_timestamp(),
    revision = revision + 1,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND room_id = sqlc.arg(room_id)::text
  AND revision = sqlc.arg(expected_revision)::bigint
RETURNING *;

-- name: ApplyRoomReminderEventUpgrade :one
UPDATE room_reminders
SET cadence_kind = 'event_listener',
    hour = NULL,
    minute = NULL,
    weekdays = NULL,
    interval_minutes = NULL,
    cron_expression = NULL,
    rrule = NULL,
    rrule_dtstart = NULL,
    rrule_fire_count = 0,
    run_at = NULL,
    precheck_command = NULL,
    wait_event_source = NULL,
    wait_event_key = NULL,
    wait_event_kinds = NULL,
    event_rules = sqlc.arg(event_rules)::jsonb,
    event_owner_actor_id = sqlc.arg(event_owner_actor_id)::text,
    next_run_at = NULL,
    event_upgrade_rollback_cadence = sqlc.arg(rollback_cadence)::jsonb,
    event_upgrade_dismissed_at = NULL,
    revision = revision + 1,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND room_id = sqlc.arg(room_id)::text
  AND revision = sqlc.arg(expected_revision)::bigint
RETURNING *;

-- name: RollbackRoomReminderEventUpgrade :one
UPDATE room_reminders
SET cadence_kind = sqlc.arg(cadence_kind)::text,
    timezone = sqlc.arg(timezone)::text,
    hour = sqlc.narg(hour),
    minute = sqlc.narg(minute),
    weekdays = sqlc.narg(weekdays)::text[],
    interval_minutes = sqlc.narg(interval_minutes),
    run_at = sqlc.narg(run_at),
    cron_expression = sqlc.narg(cron_expression),
    wait_event_source = NULL,
    wait_event_key = NULL,
    wait_event_kinds = NULL,
    event_rules = NULL,
    event_owner_actor_id = NULL,
    next_run_at = sqlc.narg(next_run_at),
    precheck_command = sqlc.narg(precheck_command),
    event_upgrade_rollback_cadence = NULL,
    revision = revision + 1,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND room_id = sqlc.arg(room_id)::text
  AND revision = sqlc.arg(expected_revision)::bigint
  AND event_upgrade_rollback_cadence IS NOT NULL
RETURNING *;

-- name: ListOwnerExternalConnectionsForEventAdvisor :many
SELECT ec.id,
       ec.provider,
       ec.status,
       coalesce(ec.identity_label, '')::text AS identity_label,
       coalesce(ec.remote_team_name, '')::text AS remote_team_name,
       coalesce(ec.status_error_code, '')::text AS status_error_code,
       coalesce(ec.reauthorization_error_code, '')::text AS reauthorization_error_code
FROM external_connections ec
JOIN actors owner_actor
  ON owner_actor.account_id = ec.account_id
 AND owner_actor.tenant_id = sqlc.arg(tenant_id)::text
 AND owner_actor.id = sqlc.arg(owner_actor_id)::text
 AND owner_actor.kind = 'human'
ORDER BY ec.updated_at DESC, ec.id ASC;

-- name: ListOwnerWebhookEndpointsForEventAdvisor :many
SELECT id, name, adapter, enabled
FROM webhook_endpoints
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY created_at DESC, id ASC;

-- name: ListOwnerIMChannelBindingsForEventAdvisor :many
SELECT id,
       provider,
       enabled,
       runtime_status,
       coalesce(runtime_error_code, '')::text AS runtime_error_code
FROM im_channel_bindings
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND human_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY created_at DESC, id ASC;

-- name: GetLatestRunningRoutineRun :one
SELECT *
FROM routine_runs
WHERE routine_id = sqlc.arg(routine_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND room_id = sqlc.arg(room_id)::text
  AND status = 'running'
ORDER BY started_at DESC, id DESC
LIMIT 1
FOR NO KEY UPDATE;

-- name: RecordRoomReminderQuietRunOutcome :exec
UPDATE room_reminders
SET last_quiet_run_at = sqlc.arg(ran_at)::timestamptz,
    last_fire_status = CASE
        WHEN last_fire_status IN ('rrule_completed', 'skipped_closed') THEN last_fire_status
        ELSE 'skipped_quiet'
    END,
    last_fire_at = CASE
        WHEN last_fire_status IN ('rrule_completed', 'skipped_closed') THEN last_fire_at
        ELSE sqlc.arg(ran_at)::timestamptz
    END,
    last_fire_detail = CASE
        WHEN last_fire_status IN ('rrule_completed', 'skipped_closed') THEN last_fire_detail
        ELSE sqlc.arg(detail)::text
    END,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: ListActivePollingRemindersForSweep :many
SELECT rr.*
FROM room_reminders rr
JOIN rooms room
  ON room.id = rr.room_id
 AND room.tenant_id = rr.tenant_id
 AND room.deleted_at IS NULL
 AND room.archived_at IS NULL
WHERE rr.enabled = true
  AND rr.event_upgrade_dismissed_at IS NULL
  AND rr.cadence_kind IN ('every_n_minutes', 'every_n_hours', 'cron', 'daily', 'weekly')
ORDER BY rr.updated_at DESC, rr.id ASC
LIMIT sqlc.arg(list_limit)::int;

-- name: HasActiveEventListenerForSource :one
-- Reports whether owner_actor_id has at least one enabled event_listener
-- Routine in tenant_id watching the specified event source (e.g. 'slack').
SELECT EXISTS (
    SELECT 1
    FROM room_reminders reminder
    JOIN rooms room
      ON room.id = reminder.room_id
     AND room.tenant_id = reminder.tenant_id
     AND room.deleted_at IS NULL
     AND room.archived_at IS NULL
    WHERE reminder.tenant_id = sqlc.arg(tenant_id)::text
      AND reminder.cadence_kind = 'event_listener'
      AND reminder.enabled
      AND reminder.event_owner_actor_id = sqlc.arg(owner_actor_id)::text
      AND reminder.event_rules IS NOT NULL
      AND jsonb_typeof(reminder.event_rules) = 'array'
      AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(reminder.event_rules) AS rule_elem
          WHERE lower(coalesce(rule_elem->>'source', '')) = lower(sqlc.arg(source)::text)
      )
)::boolean;

-- name: GetRoomReminderByID :one
SELECT *
FROM room_reminders
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: GetRoutineRunByID :one
SELECT *
FROM routine_runs
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: GetRoutineRunLocalRunTerminal :one
-- Fetches the terminal payload of the Agent Local Run linked to a Routine Run
-- so external results_to delivery can publish the full redacted final response.
SELECT run.terminal
FROM routine_runs rr
JOIN agent_local_runs run
  ON run.run_id = rr.run_session_id
JOIN agent_execution_contexts ctx
  ON ctx.context_key = run.context_key
 AND ctx.tenant_id = rr.tenant_id
WHERE rr.id = sqlc.arg(routine_run_id)::text
  AND rr.tenant_id = sqlc.arg(tenant_id)::text
  AND rr.run_session_id IS NOT NULL
LIMIT 1;

-- name: ListRoutineRunLocalRunInputsForProvenance :many
-- Lists every input (initial and steer) linked to a Local Run so external
-- results_to delivery can verify exclusive single-run provenance before
-- reading finalResponse.
SELECT rel.relation AS run_relation,
       inp.source_kind,
       coalesce(inp.source_message_id, '')::text AS source_message_id,
       inp.payload
FROM agent_local_run_inputs rel
JOIN agent_runtime_inputs inp
  ON inp.context_key = rel.context_key
 AND inp.input_id = rel.input_id
JOIN agent_execution_contexts ctx
  ON ctx.context_key = rel.context_key
WHERE rel.run_id = sqlc.arg(run_id)::text
  AND ctx.tenant_id = sqlc.arg(tenant_id)::text
ORDER BY rel.relation ASC, rel.ordinal ASC, rel.input_id ASC;

-- name: ListRoutineRunIDsLinkedToLocalRunOrMessages :many
-- Lists every routine_runs.id linked to run_id or any of message_ids so
-- external delivery can fail closed if multiple routine runs shared a Local Run.
SELECT DISTINCT rr.id
FROM routine_runs rr
WHERE rr.tenant_id = sqlc.arg(tenant_id)::text
  AND (
    rr.run_session_id = sqlc.arg(run_id)::text
    OR (
      cardinality(sqlc.arg(message_ids)::text[]) > 0
      AND (
        rr.message_id = ANY(sqlc.arg(message_ids)::text[])
        OR EXISTS (
          SELECT 1
          FROM routine_run_messages rrm
          WHERE rrm.routine_run_id = rr.id
            AND rrm.tenant_id = rr.tenant_id
            AND rrm.message_id = ANY(sqlc.arg(message_ids)::text[])
        )
      )
    )
  )
ORDER BY rr.id ASC;

-- name: CountMessagesOwnedByRoutineRun :one
-- Counts how many of message_ids belong exclusively to (routine_run_id, routine_id)
-- with matching fired_routine_id on messages.
SELECT count(DISTINCT m.id)::bigint
FROM messages m
WHERE m.tenant_id = sqlc.arg(tenant_id)::text
  AND m.id = ANY(sqlc.arg(message_ids)::text[])
  AND m.fired_routine_id = sqlc.arg(routine_id)::text
  AND (
    EXISTS (
      SELECT 1
      FROM routine_runs rr
      WHERE rr.id = sqlc.arg(routine_run_id)::text
        AND rr.tenant_id = m.tenant_id
        AND rr.routine_id = sqlc.arg(routine_id)::text
        AND rr.message_id = m.id
    )
    OR EXISTS (
      SELECT 1
      FROM routine_run_messages rrm
      JOIN routine_runs rr
        ON rr.id = rrm.routine_run_id
       AND rr.tenant_id = rrm.tenant_id
      WHERE rrm.routine_run_id = sqlc.arg(routine_run_id)::text
        AND rrm.tenant_id = m.tenant_id
        AND rr.routine_id = sqlc.arg(routine_id)::text
        AND rrm.message_id = m.id
    )
  );

-- name: InsertPendingRoutineExternalDelivery :one
INSERT INTO routine_external_deliveries (
    id, tenant_id, routine_id, routine_run_id, owner_actor_id,
    delivery_mode, target_ref, provider, workspace_id, external_channel_id,
    binding_snapshot, idempotency_key, status
) VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(routine_id)::text,
    sqlc.arg(routine_run_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(delivery_mode)::text,
    sqlc.arg(target_ref)::text,
    sqlc.arg(provider)::text,
    sqlc.arg(workspace_id)::text,
    sqlc.arg(external_channel_id)::text,
    sqlc.arg(binding_snapshot)::jsonb,
    sqlc.arg(idempotency_key)::text,
    'pending'
)
ON CONFLICT (routine_run_id) DO NOTHING
RETURNING *;

-- name: GetRoutineExternalDeliveryByRunID :one
SELECT *
FROM routine_external_deliveries
WHERE routine_run_id = sqlc.arg(routine_run_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: LockRoutineExternalDeliveryByRunID :one
SELECT *
FROM routine_external_deliveries
WHERE routine_run_id = sqlc.arg(routine_run_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
FOR UPDATE;

-- name: MarkRoutineExternalDeliveryDispatching :one
UPDATE routine_external_deliveries
SET provider = sqlc.arg(provider)::text,
    workspace_id = sqlc.arg(workspace_id)::text,
    external_channel_id = sqlc.arg(external_channel_id)::text,
    bot_actor_id = sqlc.arg(bot_actor_id)::text,
    status = 'dispatching',
    dispatch_attempts = dispatch_attempts + 1,
    dispatched_at = clock_timestamp(),
    error_detail = '',
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND status = 'pending'
RETURNING *;

-- name: ResetRoutineExternalDeliveryPending :one
UPDATE routine_external_deliveries
SET status = 'pending',
    error_detail = sqlc.arg(error_detail)::text,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND status IN ('pending', 'dispatching')
RETURNING *;

-- name: UpdateRoutineExternalDeliveryOutcome :one
UPDATE routine_external_deliveries
SET provider = sqlc.arg(provider)::text,
    workspace_id = sqlc.arg(workspace_id)::text,
    external_channel_id = sqlc.arg(external_channel_id)::text,
    external_message_id = sqlc.arg(external_message_id)::text,
    bot_actor_id = sqlc.arg(bot_actor_id)::text,
    status = sqlc.arg(status)::text,
    error_detail = sqlc.arg(error_detail)::text,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
RETURNING *;

-- name: UpdateRoutineRunExternalDeliveryStatus :exec
UPDATE routine_runs
SET external_delivery_status = sqlc.arg(external_delivery_status)::text,
    external_delivery_detail = sqlc.arg(external_delivery_detail)::text,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: ListStrandedDispatchingExternalDeliveries :many
SELECT *
FROM routine_external_deliveries
WHERE status = 'dispatching'
  AND coalesce(dispatched_at, updated_at) <= sqlc.arg(cutoff)::timestamptz
ORDER BY coalesce(dispatched_at, updated_at) ASC, id ASC
LIMIT sqlc.arg(list_limit)::int;

-- name: ListStrandedPendingExternalDeliveries :many
SELECT d.*
FROM routine_external_deliveries d
WHERE d.status = 'pending'
  AND d.updated_at <= sqlc.arg(cutoff)::timestamptz
  AND NOT EXISTS (
      SELECT 1
      FROM river_job j
      WHERE j.kind = 'reminder.external_delivery'
        AND j.finalized_at IS NULL
        AND j.args->>'routine_run_id' = d.routine_run_id
        AND j.args->>'tenant_id' = d.tenant_id
  )
ORDER BY d.updated_at ASC, d.id ASC
LIMIT sqlc.arg(list_limit)::int;

-- name: HasActiveExternalDeliveryRiverJob :one
SELECT EXISTS (
    SELECT 1
    FROM river_job j
    WHERE j.kind = 'reminder.external_delivery'
      AND j.finalized_at IS NULL
      AND j.args->>'routine_run_id' = sqlc.arg(routine_run_id)::text
      AND j.args->>'tenant_id' = sqlc.arg(tenant_id)::text
)::boolean;

-- name: HasRoutineExternalDeliveryReceipt :one
-- Anti-loop check: reports whether an inbound Slack message ts or Linear
-- comment ID was written by LingerX external results_to delivery, matching the
-- exact 6-tuple (tenant, owner, provider, workspace, channel, message) without
-- wildcarding missing workspace or channel values.
SELECT EXISTS (
    SELECT 1
    FROM routine_external_deliveries
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND owner_actor_id = sqlc.arg(owner_actor_id)::text
      AND provider = sqlc.arg(provider)::text
      AND workspace_id = sqlc.arg(workspace_id)::text
      AND external_channel_id = sqlc.arg(external_channel_id)::text
      AND external_message_id = sqlc.arg(external_message_id)::text
      AND status = 'delivered'
)::boolean;

-- name: ListOwnerActiveExternalChannelBindings :many
-- Active external_channel_bindings strictly owned or sponsored by owner_actor_id
-- for double-stage external results_to authorization.
SELECT binding.id,
       binding.agent_actor_id,
       binding.provider,
       binding.workspace_id,
       binding.workspace_name,
       binding.external_bot_id,
       binding.external_bot_handle,
       binding.owner_external_user_id,
       binding.default_room_id,
       binding.credentials_ciphertext,
       binding.credential_metadata_json,
       binding.created_by_actor_id,
       binding.revision AS binding_revision,
       binding.updated_at AS binding_updated_at,
       encode(sha256(coalesce(binding.credentials_ciphertext, ''::bytea)), 'hex')::text AS credential_digest
FROM external_channel_bindings binding
JOIN agent_registrations reg
  ON reg.actor_id = binding.agent_actor_id
 AND reg.tenant_id = binding.tenant_id
 AND reg.status = 'active'
WHERE binding.tenant_id = sqlc.arg(tenant_id)::text
  AND binding.enabled = true
  AND (
      binding.created_by_actor_id = sqlc.arg(owner_actor_id)::text
      OR (reg.agent_type = 'anotherme' AND reg.represented_human_actor_id = sqlc.arg(owner_actor_id)::text)
      OR (reg.agent_type <> 'anotherme' AND reg.created_by_actor_id = sqlc.arg(owner_actor_id)::text)
  )
ORDER BY binding.id ASC;

-- name: GetOwnerExternalChannelBindingByID :one
SELECT binding.id,
       binding.agent_actor_id,
       binding.provider,
       binding.workspace_id,
       binding.workspace_name,
       binding.external_bot_id,
       binding.external_bot_handle,
       binding.owner_external_user_id,
       binding.default_room_id,
       binding.credential_metadata_json,
       binding.created_by_actor_id,
       binding.revision AS binding_revision,
       binding.updated_at AS binding_updated_at,
       encode(sha256(coalesce(binding.credentials_ciphertext, ''::bytea)), 'hex')::text AS credential_digest
FROM external_channel_bindings binding
JOIN agent_registrations reg
  ON reg.actor_id = binding.agent_actor_id
 AND reg.tenant_id = binding.tenant_id
 AND reg.status = 'active'
WHERE binding.id = sqlc.arg(id)::text
  AND binding.tenant_id = sqlc.arg(tenant_id)::text
  AND binding.enabled = true
  AND (
      binding.created_by_actor_id = sqlc.arg(owner_actor_id)::text
      OR (reg.agent_type = 'anotherme' AND reg.represented_human_actor_id = sqlc.arg(owner_actor_id)::text)
      OR (reg.agent_type <> 'anotherme' AND reg.created_by_actor_id = sqlc.arg(owner_actor_id)::text)
  );

-- name: ListOwnerExternalChannelLinksForChannel :many
-- Lists every active, unmuted external_conversation_links binding matching
-- channel_id for owner_actor_id so Stage-1 fails closed on ambiguity.
SELECT DISTINCT
       binding.id AS binding_id,
       binding.agent_actor_id,
       binding.provider,
       binding.workspace_id,
       binding.external_bot_id,
       binding.external_bot_handle,
       binding.credential_metadata_json,
       binding.revision AS binding_revision,
       binding.updated_at AS binding_updated_at,
       encode(sha256(coalesce(binding.credentials_ciphertext, ''::bytea)), 'hex')::text AS credential_digest,
       link.channel_id
FROM external_conversation_links link
JOIN external_channel_bindings binding
  ON binding.id = link.binding_id
 AND binding.tenant_id = link.tenant_id
 AND binding.enabled = true
 AND binding.workspace_id = link.workspace_id
JOIN agent_registrations reg
  ON reg.actor_id = binding.agent_actor_id
 AND reg.tenant_id = binding.tenant_id
 AND reg.status = 'active'
WHERE link.tenant_id = sqlc.arg(tenant_id)::text
  AND link.channel_id = sqlc.arg(channel_id)::text
  AND link.muted_at IS NULL
  AND (
      binding.created_by_actor_id = sqlc.arg(owner_actor_id)::text
      OR (reg.agent_type = 'anotherme' AND reg.represented_human_actor_id = sqlc.arg(owner_actor_id)::text)
      OR (reg.agent_type <> 'anotherme' AND reg.created_by_actor_id = sqlc.arg(owner_actor_id)::text)
  )
ORDER BY binding.id ASC;

-- name: HasActiveExternalConversationLinkForBindingChannel :one
SELECT EXISTS (
    SELECT 1
    FROM external_conversation_links link
    WHERE link.tenant_id = sqlc.arg(tenant_id)::text
      AND link.binding_id = sqlc.arg(binding_id)::text
      AND link.channel_id = sqlc.arg(channel_id)::text
      AND link.workspace_id = sqlc.arg(workspace_id)::text
      AND link.muted_at IS NULL
)::boolean;

-- name: GetOwnerActiveIMChannelBindingByID :one
SELECT id, tenant_id, account_id, human_actor_id, provider, enabled,
       coalesce(outbound_room_id, '')::text AS outbound_room_id,
       encode(sha256(sealed_credentials), 'hex')::text AS credential_digest
FROM im_channel_bindings
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND human_actor_id = sqlc.arg(owner_actor_id)::text
  AND enabled = true;

-- name: ListOwnerActiveGrantedExternalConnectionsByProvider :many
-- Lists every active OAuth connection owned by owner_actor_id with an active
-- external_connection_agent_grants row for agent_actor_id so Stage-1 requires
-- an explicit grant and fails closed on multi-workspace ambiguity.
SELECT conn.id,
       conn.account_id,
       conn.provider,
       conn.upstream_connection_id,
       conn.revision AS connection_revision,
       coalesce(conn.remote_team_id, '')::text AS workspace_id,
       coalesce(conn.remote_user_id, '')::text AS remote_user_id,
       coalesce(conn.identity_label, '')::text AS identity_label,
       grant_row.id AS grant_id,
       grant_row.revision AS grant_revision,
       grant_row.agent_actor_id AS grant_agent_actor_id
FROM actors owner_actor
JOIN external_connections conn
  ON conn.account_id = owner_actor.account_id
JOIN external_connection_agent_grants grant_row
  ON grant_row.connection_id = conn.id
 AND grant_row.tenant_id = owner_actor.tenant_id
 AND grant_row.represented_human_actor_id = owner_actor.id
 AND grant_row.agent_actor_id = sqlc.arg(agent_actor_id)::text
 AND grant_row.status = 'active'
WHERE owner_actor.id = sqlc.arg(owner_actor_id)::text
  AND owner_actor.tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor.kind = 'human'
  AND lower(conn.provider) = lower(sqlc.arg(provider)::text)
  AND conn.status = 'active'
ORDER BY conn.id ASC, grant_row.id ASC;

-- name: GetOwnerActiveGrantedExternalConnectionByID :one
-- Exact Stage-2 re-verification of a pinned OAuth connection, workspace, and
-- agent grant; never falls back to another workspace or connection.
SELECT conn.id,
       conn.account_id,
       conn.provider,
       conn.upstream_connection_id,
       conn.revision AS connection_revision,
       coalesce(conn.remote_team_id, '')::text AS workspace_id,
       coalesce(conn.remote_user_id, '')::text AS remote_user_id,
       grant_row.id AS grant_id,
       grant_row.revision AS grant_revision,
       grant_row.agent_actor_id AS grant_agent_actor_id
FROM actors owner_actor
JOIN external_connections conn
  ON conn.account_id = owner_actor.account_id
JOIN external_connection_agent_grants grant_row
  ON grant_row.connection_id = conn.id
 AND grant_row.tenant_id = owner_actor.tenant_id
 AND grant_row.represented_human_actor_id = owner_actor.id
 AND grant_row.agent_actor_id = sqlc.arg(agent_actor_id)::text
 AND grant_row.id = sqlc.arg(grant_id)::text
 AND grant_row.status = 'active'
WHERE owner_actor.id = sqlc.arg(owner_actor_id)::text
  AND owner_actor.tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor.kind = 'human'
  AND conn.id = sqlc.arg(connection_id)::text
  AND lower(conn.provider) = lower(sqlc.arg(provider)::text)
  AND conn.status = 'active';

-- name: ListRoomReminderIDsBySelection :many
-- Verifies and locks Routine rows owned by a Room before selectively pausing
-- them inside the Room restore transaction.
SELECT id
FROM room_reminders
WHERE tenant_id=sqlc.arg(tenant_id)::text
  AND room_id=sqlc.arg(room_id)::text
  AND id=ANY(sqlc.arg(ids)::text[])
ORDER BY id
FOR UPDATE;

-- name: PauseRoomRemindersForRestore :execrows
-- Atomically pauses selected enabled Routines during Room restore before
-- AdvancePastDueForRestoredRoomTx runs and before archived_at is cleared.
UPDATE room_reminders
SET enabled=false,
    next_run_at=NULL,
    revision=revision+1,
    updated_at=clock_timestamp()
WHERE tenant_id=sqlc.arg(tenant_id)::text
  AND room_id=sqlc.arg(room_id)::text
  AND id=ANY(sqlc.arg(ids)::text[])
  AND enabled=true;
