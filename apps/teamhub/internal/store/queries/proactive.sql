-- name: GetRunProactiveWakeSource :one
-- The source of the delivered proactive wake that started this Run in this
-- Room, if one did. A Room notification input names the Messages it carries
-- in payload invocationMessageIds. A wake steered into a Run already answering
-- the Human does not make that Run proactive. Mixed initial inputs and any
-- Human input already attached when this Message is sent keep it ordinary.
-- Resolve the Run's message IDs once so the Human check can use messages.id
-- instead of evaluating JSON containment across the Room's message history.
WITH run_inputs AS MATERIALIZED (
  SELECT relation.relation, input.source_message_id, input.payload->'invocationMessageIds' AS invocation_ids
  FROM agent_local_run_inputs relation
  JOIN agent_runtime_inputs input
    ON input.context_key=relation.context_key AND input.input_id=relation.input_id
  WHERE relation.run_id=sqlc.arg(run_id)::text
),
message_refs AS MATERIALIZED (
  SELECT relation, source_message_id AS message_id
  FROM run_inputs
  WHERE source_message_id IS NOT NULL
  UNION
  SELECT relation, invocation.value #>> '{}' AS message_id
  FROM run_inputs
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(invocation_ids)='array' THEN invocation_ids ELSE '[]'::jsonb END
  ) AS invocation(value)
  -- Message IDs are JSON string elements even when they contain only digits.
  WHERE jsonb_typeof(invocation.value)='string'
)
SELECT wake.source
FROM message_refs ref
JOIN proactive_pending_wakes wake
  ON wake.room_id=sqlc.arg(room_id)::text AND wake.message_id=ref.message_id
WHERE ref.relation='initial' AND wake.delivered_at IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM message_refs human_ref
    JOIN messages human_message ON human_message.id=human_ref.message_id
    JOIN actors human_author ON human_author.id=human_message.author_actor_id
    WHERE human_message.room_id=sqlc.arg(room_id)::text
      AND human_message.message_kind='conversation' AND human_author.kind='human'
  )
ORDER BY wake.delivered_at, wake.id
LIMIT 1;

-- name: CreateProactiveOutput :exec
-- Only the first Message of a wake Run is its output.
INSERT INTO proactive_outputs(message_id,tenant_id,owner_actor_id,room_id,source,local_run_id)
VALUES (sqlc.arg(message_id)::text,sqlc.arg(tenant_id)::text,sqlc.arg(owner_actor_id)::text,
        sqlc.arg(room_id)::text,sqlc.arg(source)::text,sqlc.arg(local_run_id)::text)
ON CONFLICT DO NOTHING;

-- name: UpsertProactivePotentialItem :execrows
-- A source item enters once a day, tracked or reminded; a repeat judgment is
-- ignored.
INSERT INTO proactive_potential_items(id,tenant_id,owner_actor_id,content,source,source_key,reminded)
VALUES (sqlc.arg(id)::text,sqlc.arg(tenant_id)::text,sqlc.arg(owner_actor_id)::text,
        sqlc.arg(content)::text,sqlc.arg(source)::text,sqlc.arg(source_key)::text,sqlc.arg(reminded)::boolean)
ON CONFLICT (tenant_id,owner_actor_id,source,source_key) DO NOTHING;

-- name: HasProactiveSignalForSource :one
-- Whether this source item was already judged today: a candidate is judged
-- once a day.
SELECT EXISTS(
  SELECT 1 FROM proactive_potential_items
  WHERE tenant_id=sqlc.arg(tenant_id)::text AND owner_actor_id=sqlc.arg(owner_actor_id)::text
    AND source=sqlc.arg(source)::text AND source_key=sqlc.arg(source_key)::text
)::boolean;

-- name: GetProactiveSignalReminded :one
-- Whether today's judgment of this source item could remind the Human; one
-- that quiet hours or the daily limit gated could only track it.
SELECT reminded FROM proactive_potential_items
WHERE tenant_id=sqlc.arg(tenant_id)::text AND owner_actor_id=sqlc.arg(owner_actor_id)::text
  AND source=sqlc.arg(source)::text AND source_key=sqlc.arg(source_key)::text;

-- name: GetLatestProactiveGuideline :one
SELECT version,rules,deleted_rules,clues FROM proactive_guidelines
WHERE tenant_id=sqlc.arg(tenant_id)::text AND owner_actor_id=sqlc.arg(owner_actor_id)::text
ORDER BY version DESC
LIMIT 1;

-- name: InsertProactiveGuideline :exec
-- The next version of a Human's guideline. Versions are consecutive, so a
-- writer that read an older latest version fails on the primary key.
INSERT INTO proactive_guidelines(tenant_id,owner_actor_id,version,rules,deleted_rules,clues,change_note)
VALUES (sqlc.arg(tenant_id)::text,sqlc.arg(owner_actor_id)::text,sqlc.arg(version)::integer,
        sqlc.arg(rules)::jsonb,sqlc.arg(deleted_rules)::jsonb,sqlc.arg(clues)::jsonb,sqlc.arg(change_note)::text);

-- name: CreateProactiveShadowDivergence :one
-- A replayed record returns the divergence already kept.
INSERT INTO proactive_shadow_divergences(id,tenant_id,owner_actor_id,rule_id,guideline_version,matter,shadow_action,taken_action)
VALUES (sqlc.arg(id)::text,sqlc.arg(tenant_id)::text,sqlc.arg(owner_actor_id)::text,sqlc.arg(rule_id)::text,
        sqlc.arg(guideline_version)::integer,sqlc.arg(matter)::text,sqlc.arg(shadow_action)::text,sqlc.arg(taken_action)::text)
ON CONFLICT (tenant_id,owner_actor_id,rule_id,guideline_version,matter,shadow_action,taken_action)
DO UPDATE SET matter=EXCLUDED.matter
RETURNING id,created_at;

-- name: PruneProactiveShadowDivergences :exec
-- Only the latest divergences are shown, so older ones are dropped as new
-- ones arrive.
DELETE FROM proactive_shadow_divergences
WHERE tenant_id=sqlc.arg(tenant_id)::text AND owner_actor_id=sqlc.arg(owner_actor_id)::text
  AND id NOT IN (
    SELECT id FROM proactive_shadow_divergences
    WHERE tenant_id=sqlc.arg(tenant_id)::text AND owner_actor_id=sqlc.arg(owner_actor_id)::text
    ORDER BY created_at DESC, id DESC
    LIMIT sqlc.arg(keep)::integer
  );

-- name: ListProactiveShadowDivergences :many
SELECT id,rule_id,guideline_version,matter,shadow_action,taken_action,created_at
FROM proactive_shadow_divergences
WHERE tenant_id=sqlc.arg(tenant_id)::text AND owner_actor_id=sqlc.arg(owner_actor_id)::text
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg(take)::integer;

-- name: ListProactiveTrackingItems :many
-- Use the nearest deadlines on both sides of now. One lookahead row lets
-- the Agent distinguish a complete list from a bounded prompt preview.
SELECT id,kind,content,due_at,due_text,source_date::text AS source_date
FROM memory_index.tracking_items
WHERE tenant_id=sqlc.arg(tenant_id)::text AND owner_actor_id=sqlc.arg(owner_actor_id)::text AND status='open'
ORDER BY abs(extract(epoch FROM (due_at - now()))) NULLS LAST, updated_at DESC, id
LIMIT 101;

-- name: LockConnectionAutoReminders :one
-- Share-locks a connection against its auto reminders switch and reads the
-- switch, for the listener sweep's install.
SELECT auto_reminders FROM external_connections WHERE id=sqlc.arg(id)::text FOR SHARE;

-- name: ListAnotherMeConnectionsWithoutListener :many
-- The Human's own active connections of a listenable provider with auto
-- reminders on, granted to their active AnotherMe, with no listener Routine
-- for that connection yet. A connection ID narrows it to that connection.
SELECT registration.tenant_id, registration.represented_human_actor_id::text AS represented_human_actor_id,
       registration.actor_id AS agent_actor_id, room.id AS room_id,
       c.id AS connection_id, c.provider, c.identity_label
FROM agent_registrations registration
JOIN rooms room ON room.tenant_id=registration.tenant_id
  AND room.direct_human_actor_id=registration.represented_human_actor_id
  AND room.direct_agent_actor_id=registration.actor_id
  AND room.deletion_started_at IS NULL
  AND room.archived_at IS NULL
JOIN external_connection_agent_grants d ON d.agent_actor_id=registration.actor_id AND d.tenant_id=registration.tenant_id
  AND d.represented_human_actor_id=registration.represented_human_actor_id AND d.status='active'
JOIN external_connections c ON c.id=d.connection_id AND c.status='active'
  AND c.provider=ANY(sqlc.arg(providers)::text[]) AND c.auto_reminders
  AND (sqlc.narg(connection_id)::text IS NULL OR c.id=sqlc.narg(connection_id)::text)
WHERE registration.agent_type='anotherme' AND registration.status='active'
  AND NOT EXISTS (
    SELECT 1 FROM room_reminders r
    WHERE r.template_agent_actor_id=registration.actor_id
      AND r.template_routine_key=sqlc.arg(routine_key_prefix)::text || c.id
  )
ORDER BY registration.tenant_id, registration.represented_human_actor_id, c.created_at, c.id
LIMIT 200;

-- name: GetAnotherMeHuman :one
SELECT represented_human_actor_id::text
FROM agent_registrations
WHERE actor_id=sqlc.arg(agent_actor_id)::text AND tenant_id=sqlc.arg(tenant_id)::text AND agent_type='anotherme';

-- name: ListProactiveMandates :many
-- The Work Items Another Me created under its Human's mandates, newest first.
SELECT activity.work_item_id, item.number, item.title, activity.details, activity.occurred_at,
       NOT proactive_mandate_in_force(activity.tenant_id, activity.details->>'owner_actor_id',
                                      activity.details->>'rule_id', activity.details->>'strength') AS revoked
FROM work_item_activities activity
JOIN work_items item ON item.id = activity.work_item_id AND item.tenant_id = activity.tenant_id
WHERE activity.tenant_id = sqlc.arg(tenant_id)::text AND activity.kind = 'mandate_recorded'
  AND activity.details->>'owner_actor_id' = sqlc.arg(owner_actor_id)::text
ORDER BY activity.occurred_at DESC
LIMIT sqlc.arg(take)::integer;

-- name: GetExternalConnectionIdentityLabel :one
-- The account label a proactive event names for its granted connection.
SELECT coalesce(identity_label,'')::text FROM external_connections WHERE id=sqlc.arg(id)::text;

-- name: CreateTaskSubscription :one
-- Idempotently ensures one active subscription linking an external normalized
-- thread key to a delegated Task for one owner.
INSERT INTO task_subscriptions(
    id, tenant_id, owner_actor_id, task_id, source_type, normalized_source_key,
    display_label, rule_id, created_by_actor_id
)
VALUES (
    sqlc.arg(id)::text, sqlc.arg(tenant_id)::text, sqlc.arg(owner_actor_id)::text,
    sqlc.arg(task_id)::text, sqlc.arg(source_type)::text, sqlc.arg(normalized_source_key)::text,
    sqlc.arg(display_label)::text, sqlc.narg(rule_id)::text, sqlc.arg(created_by_actor_id)::text
)
ON CONFLICT (tenant_id, owner_actor_id, source_type, normalized_source_key, task_id)
WHERE status = 'active'
DO UPDATE SET display_label = COALESCE(NULLIF(task_subscriptions.display_label, ''), EXCLUDED.display_label)
RETURNING id, tenant_id, owner_actor_id, task_id, source_type, normalized_source_key,
          display_label, rule_id, status, created_by_actor_id, created_at,
          dropped_at, dropped_by_kind, dropped_by_actor_id, drop_reason;

-- name: ListActiveTaskSubscriptionsBySource :many
-- Active subscriptions matching one owner's normalized external thread key,
-- with each Task's coordinator actor ID so callers can acquire per-Agent locks
-- in canonical order before locking work_items.
SELECT sub.id, sub.tenant_id, sub.owner_actor_id, sub.task_id, sub.source_type,
       sub.normalized_source_key, sub.display_label, sub.rule_id, sub.status,
       sub.created_by_actor_id, sub.created_at, sub.dropped_at,
       sub.dropped_by_kind, sub.dropped_by_actor_id, sub.drop_reason,
       COALESCE(gen.coordinator_actor_id, '')::text AS coordinator_actor_id
FROM task_subscriptions sub
JOIN work_items item
  ON item.id = sub.task_id AND item.tenant_id = sub.tenant_id
LEFT JOIN task_execution_generations gen
  ON gen.task_id = item.id AND gen.tenant_id = item.tenant_id
 AND gen.generation = item.task_execution_generation
WHERE sub.tenant_id = sqlc.arg(tenant_id)::text
  AND sub.owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND sub.source_type = sqlc.arg(source_type)::text
  AND sub.normalized_source_key = sqlc.arg(normalized_source_key)::text
  AND sub.status = 'active'
ORDER BY sub.created_at ASC, sub.id ASC;

-- name: LockTaskSubscriptionForUpdate :one
SELECT id, tenant_id, owner_actor_id, task_id, source_type, normalized_source_key,
       display_label, rule_id, status, created_by_actor_id, created_at,
       dropped_at, dropped_by_kind, dropped_by_actor_id, drop_reason
FROM task_subscriptions
WHERE id = sqlc.arg(id)::text
FOR UPDATE;

-- name: GetTaskSubscriptionByIDAndTask :one
SELECT id, tenant_id, owner_actor_id, task_id, source_type, normalized_source_key,
       display_label, rule_id, status, created_by_actor_id, created_at,
       dropped_at, dropped_by_kind, dropped_by_actor_id, drop_reason
FROM task_subscriptions
WHERE id = sqlc.arg(id)::text
  AND task_id = sqlc.arg(task_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: ListTaskSubscriptionsForOwnerTask :many
SELECT id, tenant_id, owner_actor_id, task_id, source_type, normalized_source_key,
       display_label, rule_id, status, created_by_actor_id, created_at,
       dropped_at, dropped_by_kind, dropped_by_actor_id, drop_reason
FROM task_subscriptions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND task_id = sqlc.arg(task_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, created_at DESC, id DESC;

-- name: ListActiveTaskSubscriptionsForOwner :many
SELECT id, tenant_id, owner_actor_id, task_id, source_type, normalized_source_key,
       display_label, rule_id, status, created_by_actor_id, created_at,
       dropped_at, dropped_by_kind, dropped_by_actor_id, drop_reason
FROM task_subscriptions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND status = 'active'
ORDER BY created_at DESC, id DESC
LIMIT 100;

-- name: ListAllTaskSubscriptionsForOwner :many
-- Relies on task_subscriptions_owner_status_created_idx ('active' < 'dropped')
-- to return active subscriptions first without sorting.
SELECT id, tenant_id, owner_actor_id, task_id, source_type, normalized_source_key,
       display_label, rule_id, status, created_by_actor_id, created_at,
       dropped_at, dropped_by_kind, dropped_by_actor_id, drop_reason
FROM task_subscriptions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY status ASC, created_at DESC, id DESC
LIMIT 100;

-- name: ListActiveTaskSubscriptionsForOwnerTask :many
SELECT id, tenant_id, owner_actor_id, task_id, source_type, normalized_source_key,
       display_label, rule_id, status, created_by_actor_id, created_at,
       dropped_at, dropped_by_kind, dropped_by_actor_id, drop_reason
FROM task_subscriptions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND task_id = sqlc.arg(task_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND status = 'active'
ORDER BY created_at DESC, id DESC
LIMIT 100;

-- name: ListAllTaskSubscriptionsForOwnerTask :many
SELECT id, tenant_id, owner_actor_id, task_id, source_type, normalized_source_key,
       display_label, rule_id, status, created_by_actor_id, created_at,
       dropped_at, dropped_by_kind, dropped_by_actor_id, drop_reason
FROM task_subscriptions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND task_id = sqlc.arg(task_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY status ASC, created_at DESC, id DESC
LIMIT 100;

-- name: DropTaskSubscription :one
UPDATE task_subscriptions
SET status = 'dropped',
    dropped_at = now(),
    dropped_by_kind = sqlc.arg(dropped_by_kind)::text,
    dropped_by_actor_id = sqlc.arg(dropped_by_actor_id)::text,
    drop_reason = sqlc.arg(drop_reason)::text
WHERE id = sqlc.arg(id)::text
  AND status = 'active'
RETURNING id, tenant_id, owner_actor_id, task_id, source_type, normalized_source_key,
          display_label, rule_id, status, created_by_actor_id, created_at,
          dropped_at, dropped_by_kind, dropped_by_actor_id, drop_reason;

-- name: HasTaskSubscriptionDelivery :one
SELECT EXISTS (
    SELECT 1 FROM task_subscription_deliveries
    WHERE subscription_id = sqlc.arg(subscription_id)::text
      AND event_dedupe_key = sqlc.arg(event_dedupe_key)::text
)::boolean;

-- name: InsertTaskSubscriptionDelivery :execrows
INSERT INTO task_subscription_deliveries(
    subscription_id, tenant_id, task_id, event_dedupe_key, event_source,
    event_external_id, event_state, actor_kind, outcome, task_execution_revision
)
VALUES (
    sqlc.arg(subscription_id)::text, sqlc.arg(tenant_id)::text, sqlc.arg(task_id)::text,
    sqlc.arg(event_dedupe_key)::text, sqlc.arg(event_source)::text,
    sqlc.arg(event_external_id)::text, sqlc.arg(event_state)::text,
    sqlc.arg(actor_kind)::text, sqlc.arg(outcome)::text, sqlc.narg(task_execution_revision)::bigint
)
ON CONFLICT (subscription_id, event_dedupe_key) DO NOTHING;

-- name: GetWorkItemSubscriptionContextForHuman :one
-- Resolves a caller-visible Work Item together with the signed-in Human's Actor
-- ID in that Tenant and the Work Item's origin Room for event fanout.
SELECT wi.id, wi.tenant_id, wi.kind, wi.version, caller.id AS human_actor_id,
       origin.room_id AS origin_room_id
FROM work_items wi
JOIN actors caller
  ON caller.tenant_id = wi.tenant_id
 AND caller.account_id = sqlc.arg(account_id)::text
 AND caller.kind = 'human'
 AND NOT EXISTS (
     SELECT 1
     FROM enterprise_memberships em
     WHERE em.tenant_id = caller.tenant_id
       AND (em.actor_id = caller.id OR (caller.account_id IS NOT NULL AND em.account_id = caller.account_id))
       AND em.status IN ('suspended', 'offboarded')
 )
LEFT JOIN work_item_room_links origin
  ON origin.work_item_id = wi.id
 AND origin.tenant_id = wi.tenant_id
 AND origin.link_type = 'origin'
WHERE wi.id = sqlc.arg(work_item_id)::text
  AND (
      wi.kind <> 'task'
      OR wi.created_by_actor_id = caller.id
      OR EXISTS (
          SELECT 1 FROM work_item_assignments task_assignment
          WHERE task_assignment.work_item_id = wi.id
            AND task_assignment.tenant_id = wi.tenant_id
            AND task_assignment.actor_id = caller.id
      )
      OR EXISTS (
          SELECT 1
          FROM work_item_room_links task_link
          JOIN rooms task_room
            ON task_room.id = task_link.room_id
           AND task_room.tenant_id = wi.tenant_id
           AND task_room.deleted_at IS NULL
           AND task_room.deletion_started_at IS NULL
           AND (task_room.side_chat_kind <> 'btw' OR task_room.owner_human_actor_id = caller.id)
          JOIN rooms task_access_room
            ON task_access_room.id = COALESCE(task_room.parent_room_id, task_room.id)
           AND task_access_room.tenant_id = wi.tenant_id
           AND task_access_room.deleted_at IS NULL
           AND task_access_room.deletion_started_at IS NULL
           AND task_access_room.parent_room_id IS NULL
          JOIN active_room_members task_membership
            ON task_membership.room_id = task_access_room.id
           AND task_membership.tenant_id = wi.tenant_id
           AND task_membership.actor_id = caller.id
          WHERE task_link.work_item_id = wi.id
            AND task_link.tenant_id = wi.tenant_id
            AND task_link.link_type IN ('origin', 'work')
            AND room_actor_participating(task_access_room.id, caller.id)
      )
      OR EXISTS (
          SELECT 1
          FROM agent_registrations task_registration
          WHERE task_registration.actor_id = wi.created_by_actor_id
            AND task_registration.tenant_id = wi.tenant_id
            AND COALESCE(task_registration.user_artifact_owner_actor_id, task_registration.represented_human_actor_id, task_registration.created_by_actor_id) = caller.id
      )
      OR EXISTS (
          SELECT 1
          FROM work_item_assignments task_sponsored_assignment
          JOIN agent_registrations task_registration
            ON task_registration.actor_id = task_sponsored_assignment.actor_id
           AND task_registration.tenant_id = wi.tenant_id
          WHERE task_sponsored_assignment.work_item_id = wi.id
            AND task_sponsored_assignment.tenant_id = wi.tenant_id
            AND COALESCE(task_registration.user_artifact_owner_actor_id, task_registration.represented_human_actor_id, task_registration.created_by_actor_id) = caller.id
      )
  );

-- name: GetWorkItemChangeEventContext :one
SELECT wi.id, wi.tenant_id, wi.version, origin.room_id AS origin_room_id
FROM work_items wi
LEFT JOIN work_item_room_links origin
  ON origin.work_item_id = wi.id
 AND origin.tenant_id = wi.tenant_id
 AND origin.link_type = 'origin'
WHERE wi.id = sqlc.arg(work_item_id)::text
  AND wi.tenant_id = sqlc.arg(tenant_id)::text;

-- name: ListActiveGrantedConnectionsForOwnerProvider :many
-- Returns up to two active granted connection IDs for an owner + Another Me +
-- provider so mail mandate acts that omit event_account can resolve an
-- unambiguous single mailbox without guessing across multiple accounts.
SELECT c.id
FROM external_connection_agent_grants d
JOIN external_connections c
  ON c.id = d.connection_id
 AND c.status = 'active'
 AND c.provider = sqlc.arg(provider)::text
WHERE d.tenant_id = sqlc.arg(tenant_id)::text
  AND d.represented_human_actor_id = sqlc.arg(owner_actor_id)::text
  AND d.agent_actor_id = sqlc.arg(agent_actor_id)::text
  AND d.status = 'active'
ORDER BY c.created_at ASC, c.id ASC
LIMIT 2;

-- name: AcquireProactiveEventCoalesceLock :exec
-- Serializes enqueue-time burst coalescing per external thread key inside the
-- caller's transaction so rapid concurrent webhooks collapse into one River job.
SELECT pg_advisory_xact_lock(hashtextextended(sqlc.arg(lock_key)::text, 0));

-- name: ListSiblingProactiveEventJobsForUpdate :many
-- Locks pending proactive.event River jobs sharing the same owner, source, and
-- external thread/conversation ID so a burst collapses into one triage/wake.
SELECT id, args
FROM river_job
WHERE kind = 'proactive.event'
  AND id <> sqlc.arg(exclude_job_id)::bigint
  AND state IN ('available', 'scheduled')
  AND args->'event'->>'tenant_id' = sqlc.arg(tenant_id)::text
  AND args->'event'->>'owner_actor_id' = sqlc.arg(owner_actor_id)::text
  AND args->'event'->>'source' = sqlc.arg(source)::text
  AND args->'event'->>'external_id' = sqlc.arg(external_id)::text
ORDER BY created_at ASC, id ASC
LIMIT 20
FOR UPDATE SKIP LOCKED;

-- name: UpdateProactiveEventJobArgs :exec
UPDATE river_job
SET args = sqlc.arg(args)::jsonb,
    state = CASE WHEN sqlc.arg(promote_urgent)::boolean AND state = 'scheduled' THEN 'available' ELSE state END,
    scheduled_at = CASE WHEN sqlc.arg(promote_urgent)::boolean AND scheduled_at > now() THEN now() ELSE scheduled_at END
WHERE id = sqlc.arg(id)::bigint
  AND kind = 'proactive.event';

-- name: CompleteCoalescedProactiveEventJobs :execrows
UPDATE river_job
SET state = 'completed',
    finalized_at = now()
WHERE id = ANY(sqlc.arg(ids)::bigint[])
  AND kind = 'proactive.event'
  AND state IN ('available', 'scheduled');
