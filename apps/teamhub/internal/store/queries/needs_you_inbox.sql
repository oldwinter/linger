-- name: ListOpenInboxDecisionsForHuman :many
-- Lists open Typed Card decisions the signed-in Human is authorized to decide
-- in this Tenant, together with Room context and per-Human snooze state.
WITH caller AS MATERIALIZED (
    SELECT a.id, a.tenant_id
    FROM actors a
    WHERE a.id = sqlc.arg(caller_actor_id)::text
      AND a.tenant_id = sqlc.arg(tenant_id)::text
      AND a.kind = 'human'
      AND NOT EXISTS (
          SELECT 1
          FROM enterprise_memberships em
          WHERE em.tenant_id = a.tenant_id
            AND (em.actor_id = a.id OR (a.account_id IS NOT NULL AND em.account_id = a.account_id))
            AND em.status IN ('suspended', 'offboarded')
      )
)
SELECT decision.id AS decision_id,
       decision.message_id,
       decision.room_id,
       CASE
           WHEN room.direct_agent_actor_id IS NOT NULL THEN 'direct'
           WHEN room.parent_room_id IS NOT NULL THEN 'thread'
           ELSE 'room'
       END::text AS room_kind,
       room.name AS room_name,
       room.parent_room_id,
       coalesce(
           CASE WHEN room.direct_agent_actor_id IS NOT NULL THEN (
               SELECT peer_actor.display_name
               FROM actors peer_actor
               WHERE peer_actor.tenant_id = room.tenant_id
                 AND peer_actor.id = CASE
                     WHEN room.direct_human_actor_id = caller.id THEN room.direct_agent_actor_id
                     ELSE room.direct_human_actor_id
                 END
               LIMIT 1
           ) END,
           ''
       )::text AS direct_peer_name,
       coalesce(decision.alter_ego_task_id, '')::text AS alter_ego_task_id,
       decision.created_at,
       snooze.snoozed_until,
       (decision.kind = 'room_creation' AND coalesce(registration.visibility_scope, '') = 'workspace')::boolean AS room_member_decision_allowed
FROM caller
JOIN decisions decision
  ON decision.tenant_id = caller.tenant_id
JOIN message_cards mc
  ON mc.message_id = decision.message_id
 AND mc.tenant_id = decision.tenant_id
 AND mc.intent = 'decision_requested'
JOIN rooms room
  ON room.id = decision.room_id
 AND room.tenant_id = decision.tenant_id
 AND room.deleted_at IS NULL
 AND room.deletion_started_at IS NULL
 AND room.archived_at IS NULL
 AND NOT room.mute_notifications
 AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = caller.id)
JOIN rooms access_room
  ON access_room.id = COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id = decision.tenant_id
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
 AND access_room.parent_room_id IS NULL
 AND access_room.archived_at IS NULL
 AND NOT access_room.mute_notifications
JOIN active_room_members membership
  ON membership.room_id = access_room.id
 AND membership.tenant_id = decision.tenant_id
 AND membership.actor_id = caller.id
LEFT JOIN agent_registrations registration
  ON registration.actor_id = decision.requested_by_actor_id
 AND registration.tenant_id = decision.tenant_id
LEFT JOIN needs_you_inbox_snoozes snooze
  ON snooze.tenant_id = decision.tenant_id
 AND snooze.actor_id = caller.id
 AND snooze.item_kind = 'decision'
 AND snooze.item_id = decision.id
WHERE room_actor_participating(access_room.id, caller.id)
  AND (decision.status = 'pending' OR (decision.kind = 'connection_auth' AND decision.status = 'authorizing'))
  AND (decision.expires_at IS NULL OR decision.expires_at > sqlc.arg(now)::timestamptz)
  AND decision.kind = ANY (ARRAY[
      'connector_write'::text,
      'agent_change'::text,
      'question'::text,
      'runtime_permission'::text,
      'profile_setup_apps'::text,
      'profile_setup_sources'::text,
      'connection_auth'::text,
      'provider_key'::text,
      'browser_connection'::text,
      'room_creation'::text,
      'computer_permission'::text,
      'search_key'::text,
      'external_access_request'::text,
      'cli_action_confirmation'::text,
      'secure_form'::text
  ])
  AND (
      decision.decider_actor_id = caller.id
      OR (decision.kind = 'room_creation' AND coalesce(registration.visibility_scope, '') = 'workspace')
  )
  AND (
      sqlc.arg(include_snoozed)::boolean
      OR snooze.snoozed_until IS NULL
      OR snooze.snoozed_until <= sqlc.arg(now)::timestamptz
  )
ORDER BY decision.created_at DESC, decision.id DESC
LIMIT sqlc.arg(page_limit)::int;

-- name: ListWaitingWorkItemsForHuman :many
-- Lists non-archived Work Items in waiting state or delegated Tasks waiting for
-- approval, restricted to items visible to the signed-in Human in this Tenant,
-- joined with per-Human snooze state so snoozes never leak across Humans.
WITH caller AS MATERIALIZED (
    SELECT a.id, a.tenant_id
    FROM actors a
    WHERE a.id = sqlc.arg(caller_actor_id)::text
      AND a.tenant_id = sqlc.arg(tenant_id)::text
      AND a.kind = 'human'
      AND NOT EXISTS (
          SELECT 1
          FROM enterprise_memberships em
          WHERE em.tenant_id = a.tenant_id
            AND (em.actor_id = a.id OR (a.account_id IS NOT NULL AND em.account_id = a.account_id))
            AND em.status IN ('suspended', 'offboarded')
      )
),
owned_agents AS MATERIALIZED (
    SELECT registration.actor_id
    FROM caller
    JOIN agent_registrations registration
      ON registration.tenant_id = caller.tenant_id
     AND COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) = caller.id
)
SELECT wi.id, wi.tenant_id, wi.number, wi.kind, wi.title, wi.description, wi.priority,
       wi.state, wi.resolution, wi.version, wi.created_by_actor_id, wi.updated_by_actor_id,
       wi.archived_at, wi.created_at, wi.updated_at,
       wi.task_source_key, wi.task_execution_generation, wi.task_execution_status,
       wi.task_execution_revision, wi.task_execution_reason_code, wi.task_desired_control,
       wi.task_control_revision, wi.task_control_settled_revision, wi.task_control_outcome,
       wi.task_control_source_kind, wi.task_control_source_id, wi.task_control_requested_by_actor_id,
       wi.task_control_requested_at, wi.task_control_payload,
       wi.task_execution_updated_at, wi.task_next_reconcile_at, wi.task_worker_id,
       wi.task_lease_token_hash, wi.task_lease_generation, wi.task_lease_expires_at, wi.quiet,
       wi.wait_reason, wi.wake_source, snooze.snoozed_until AS snoozed_until, wi.external_links, wi.external_taint, wi.goal_id,
       wi.parent_work_item_id, wi.deliverables_json, wi.waiting_watchdog_notified_at
FROM caller
JOIN work_items wi
  ON wi.tenant_id = caller.tenant_id
LEFT JOIN needs_you_inbox_snoozes snooze
  ON snooze.tenant_id = wi.tenant_id
 AND snooze.actor_id = caller.id
 AND snooze.item_kind = 'work_item'
 AND snooze.item_id = wi.id
WHERE wi.archived_at IS NULL
  AND wi.state <> 'resolved'
  AND (wi.state = 'waiting' OR wi.task_execution_status = 'waiting_for_approval')
  AND NOT EXISTS (
      SELECT 1
      FROM work_item_room_links muted_link
      JOIN rooms muted_room
        ON muted_room.id = muted_link.room_id
       AND muted_room.tenant_id = muted_link.tenant_id
      WHERE muted_link.work_item_id = wi.id
        AND muted_link.link_type = 'origin'
        AND muted_room.mute_notifications
  )
  AND (
      wi.created_by_actor_id = caller.id
      OR EXISTS (
          SELECT 1 FROM work_item_assignments assignment
          WHERE assignment.work_item_id = wi.id
            AND assignment.tenant_id = wi.tenant_id
            AND assignment.actor_id = caller.id
      )
      OR EXISTS (
          SELECT 1
          FROM owned_agents oa
          WHERE oa.actor_id = wi.created_by_actor_id
      )
      OR EXISTS (
          SELECT 1
          FROM work_item_assignments sponsored_assignment
          JOIN owned_agents oa
            ON oa.actor_id = sponsored_assignment.actor_id
          WHERE sponsored_assignment.work_item_id = wi.id
            AND sponsored_assignment.tenant_id = wi.tenant_id
      )
      OR EXISTS (
          SELECT 1 FROM message_cards card
          WHERE card.work_item_id = wi.id
            AND card.tenant_id = wi.tenant_id
            AND card.decision_owner_actor_id = caller.id
      )
      OR EXISTS (
          SELECT 1
          FROM work_item_room_links origin_link
          JOIN rooms origin_room
            ON origin_room.id = origin_link.room_id
           AND origin_room.tenant_id = wi.tenant_id
           AND origin_room.deleted_at IS NULL
           AND origin_room.deletion_started_at IS NULL
           AND (origin_room.side_chat_kind <> 'btw' OR origin_room.owner_human_actor_id = caller.id)
          JOIN rooms access_room
            ON access_room.id = COALESCE(origin_room.parent_room_id, origin_room.id)
           AND access_room.tenant_id = wi.tenant_id
           AND access_room.deleted_at IS NULL
           AND access_room.deletion_started_at IS NULL
           AND access_room.parent_room_id IS NULL
          JOIN active_room_members membership
            ON membership.room_id = access_room.id
           AND membership.tenant_id = wi.tenant_id
           AND membership.actor_id = caller.id
          WHERE origin_link.work_item_id = wi.id
            AND origin_link.tenant_id = wi.tenant_id
            AND origin_link.link_type = 'origin'
            AND room_actor_participating(access_room.id, caller.id)
      )
      OR (
          wi.kind <> 'task'
          AND NOT EXISTS (
              SELECT 1 FROM work_item_room_links origin_link
              WHERE origin_link.work_item_id = wi.id
                AND origin_link.link_type = 'origin'
          )
      )
  )
  AND (
      sqlc.arg(include_snoozed)::boolean
      OR snooze.snoozed_until IS NULL
      OR snooze.snoozed_until <= sqlc.arg(now)::timestamptz
  )
ORDER BY wi.updated_at DESC, wi.id DESC
LIMIT sqlc.arg(page_limit)::int;

-- name: ListOpenDecisionIDsByAlterEgoTasks :many
WITH caller AS MATERIALIZED (
    SELECT a.id, a.tenant_id
    FROM actors a
    WHERE a.id = sqlc.arg(caller_actor_id)::text
      AND a.tenant_id = sqlc.arg(tenant_id)::text
      AND a.kind = 'human'
      AND NOT EXISTS (
          SELECT 1
          FROM enterprise_memberships em
          WHERE em.tenant_id = a.tenant_id
            AND (em.actor_id = a.id OR (a.account_id IS NOT NULL AND em.account_id = a.account_id))
            AND em.status IN ('suspended', 'offboarded')
      )
)
SELECT decision.alter_ego_task_id::text AS task_id,
       decision.id AS decision_id
FROM caller
JOIN decisions decision
  ON decision.tenant_id = caller.tenant_id
JOIN message_cards mc
  ON mc.message_id = decision.message_id
 AND mc.tenant_id = decision.tenant_id
 AND mc.intent = 'decision_requested'
JOIN rooms room
  ON room.id = decision.room_id
 AND room.tenant_id = decision.tenant_id
 AND room.deleted_at IS NULL
 AND room.deletion_started_at IS NULL
 AND room.archived_at IS NULL
 AND NOT room.mute_notifications
 AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = caller.id)
JOIN rooms access_room
  ON access_room.id = COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id = decision.tenant_id
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
 AND access_room.parent_room_id IS NULL
 AND access_room.archived_at IS NULL
 AND NOT access_room.mute_notifications
JOIN active_room_members membership
  ON membership.room_id = access_room.id
 AND membership.tenant_id = decision.tenant_id
 AND membership.actor_id = caller.id
LEFT JOIN agent_registrations registration
  ON registration.actor_id = decision.requested_by_actor_id
 AND registration.tenant_id = decision.tenant_id
WHERE room_actor_participating(access_room.id, caller.id)
  AND decision.alter_ego_task_id = ANY(sqlc.arg(task_ids)::text[])
  AND (decision.status = 'pending' OR (decision.kind = 'connection_auth' AND decision.status = 'authorizing'))
  AND (decision.expires_at IS NULL OR decision.expires_at > sqlc.arg(now)::timestamptz)
  AND (
      decision.decider_actor_id = caller.id
      OR (decision.kind = 'room_creation' AND coalesce(registration.visibility_scope, '') = 'workspace')
  )
ORDER BY decision.created_at DESC, decision.id DESC;

-- name: ListInboxRoomDisplayNames :many
WITH caller AS MATERIALIZED (
    SELECT a.id, a.tenant_id
    FROM actors a
    WHERE a.id = sqlc.arg(caller_actor_id)::text
      AND a.tenant_id = sqlc.arg(tenant_id)::text
      AND a.kind = 'human'
      AND NOT EXISTS (
          SELECT 1
          FROM enterprise_memberships em
          WHERE em.tenant_id = a.tenant_id
            AND (em.actor_id = a.id OR (a.account_id IS NOT NULL AND em.account_id = a.account_id))
            AND em.status IN ('suspended', 'offboarded')
      )
)
SELECT room.id,
       CASE
           WHEN room.direct_agent_actor_id IS NOT NULL THEN 'direct'
           WHEN room.parent_room_id IS NOT NULL THEN 'thread'
           ELSE 'room'
       END::text AS room_kind,
       room.name,
       coalesce(
           CASE WHEN room.direct_agent_actor_id IS NOT NULL THEN (
               SELECT peer_actor.display_name
               FROM actors peer_actor
               WHERE peer_actor.tenant_id = room.tenant_id
                 AND peer_actor.id = CASE
                     WHEN room.direct_human_actor_id = caller.id THEN room.direct_agent_actor_id
                     ELSE room.direct_human_actor_id
                 END
               LIMIT 1
           ) END,
           ''
       )::text AS direct_peer_name
FROM caller
JOIN rooms room
  ON room.tenant_id = caller.tenant_id
 AND room.id = ANY(sqlc.arg(room_ids)::text[])
 AND room.deleted_at IS NULL
 AND room.deletion_started_at IS NULL
 AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = caller.id)
JOIN rooms access_room
  ON access_room.id = COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id = caller.tenant_id
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
 AND access_room.parent_room_id IS NULL
JOIN active_room_members membership
  ON membership.room_id = access_room.id
 AND membership.tenant_id = caller.tenant_id
 AND membership.actor_id = caller.id
WHERE room_actor_participating(access_room.id, caller.id);

-- name: UpsertHerdrCoreTerminalAlert :exec
INSERT INTO herdr_core_terminal_alerts (
    computer_id, address, tenant_id, owner_actor_id, machine, turn, status_ms,
    app, name, cwd, title, room_id, work_item_id, block_kind, block_reason, tail, updated_at
)
VALUES (
    sqlc.arg(computer_id)::text,
    sqlc.arg(address)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(machine)::text,
    sqlc.arg(turn)::bigint,
    sqlc.arg(status_ms)::bigint,
    sqlc.arg(app)::text,
    sqlc.arg(name)::text,
    sqlc.arg(cwd)::text,
    sqlc.arg(title)::text,
    sqlc.arg(room_id)::text,
    sqlc.arg(work_item_id)::text,
    sqlc.arg(block_kind)::text,
    sqlc.arg(block_reason)::text,
    sqlc.arg(tail)::text,
    clock_timestamp()
)
ON CONFLICT (computer_id, address) DO UPDATE
SET tenant_id = EXCLUDED.tenant_id,
    owner_actor_id = EXCLUDED.owner_actor_id,
    machine = EXCLUDED.machine,
    turn = EXCLUDED.turn,
    status_ms = EXCLUDED.status_ms,
    app = EXCLUDED.app,
    name = EXCLUDED.name,
    cwd = EXCLUDED.cwd,
    title = EXCLUDED.title,
    room_id = EXCLUDED.room_id,
    work_item_id = EXCLUDED.work_item_id,
    block_kind = EXCLUDED.block_kind,
    block_reason = EXCLUDED.block_reason,
    tail = EXCLUDED.tail,
    updated_at = clock_timestamp();

-- name: DeleteHerdrCoreTerminalAlert :exec
DELETE FROM herdr_core_terminal_alerts
WHERE computer_id = sqlc.arg(computer_id)::text
  AND address = sqlc.arg(address)::text;

-- name: ListHerdrCoreTerminalAlertsForHuman :many
SELECT alert.computer_id,
       computer.display_name AS computer_name,
       computer.status AS computer_status,
       computer.last_seen_at AS computer_last_seen_at,
       alert.address,
       alert.machine,
       alert.turn,
       alert.status_ms,
       alert.app,
       alert.name,
       alert.cwd,
       alert.title,
       alert.room_id,
       alert.work_item_id,
       alert.block_kind,
       alert.block_reason,
       alert.tail,
       alert.updated_at,
       snooze.snoozed_until
FROM herdr_core_terminal_alerts alert
JOIN local_computers computer
  ON computer.computer_id = alert.computer_id
 AND computer.removed_at IS NULL
 AND computer.owner_tenant_id = alert.tenant_id
 AND computer.owner_actor_id = alert.owner_actor_id
LEFT JOIN needs_you_inbox_snoozes snooze
  ON snooze.tenant_id = alert.tenant_id
 AND snooze.actor_id = sqlc.arg(caller_actor_id)::text
 AND snooze.item_kind = 'herdr_terminal'
 AND snooze.computer_id = alert.computer_id
 AND snooze.address = alert.address
WHERE alert.tenant_id = sqlc.arg(tenant_id)::text
  AND alert.owner_actor_id = sqlc.arg(caller_actor_id)::text
  AND (
      sqlc.arg(include_snoozed)::boolean
      OR snooze.snoozed_until IS NULL
      OR snooze.snoozed_until <= sqlc.arg(now)::timestamptz
  )
ORDER BY alert.updated_at DESC, alert.computer_id, alert.address
LIMIT sqlc.arg(page_limit)::int;

-- name: CountNeedsYouInboxForHuman :one
-- Counts active and snoozed inbox items for one Human in one Tenant without
-- truncating counts at the SQL page limit. Uses single-pass conditional
-- aggregation (FILTER) per category instead of duplicate active/snoozed scans.
WITH caller AS MATERIALIZED (
    SELECT a.id, a.tenant_id
    FROM actors a
    WHERE a.id = sqlc.arg(caller_actor_id)::text
      AND a.tenant_id = sqlc.arg(tenant_id)::text
      AND a.kind = 'human'
      AND NOT EXISTS (
          SELECT 1
          FROM enterprise_memberships em
          WHERE em.tenant_id = a.tenant_id
            AND (em.actor_id = a.id OR (a.account_id IS NOT NULL AND em.account_id = a.account_id))
            AND em.status IN ('suspended', 'offboarded')
      )
),
owned_agents AS MATERIALIZED (
    SELECT registration.actor_id
    FROM caller
    JOIN agent_registrations registration
      ON registration.tenant_id = caller.tenant_id
     AND COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) = caller.id
),
decision_counts AS (
    SELECT
        count(*) FILTER (WHERE snooze.snoozed_until IS NULL OR snooze.snoozed_until <= sqlc.arg(now)::timestamptz)::bigint AS active_decisions,
        count(*) FILTER (WHERE snooze.snoozed_until > sqlc.arg(now)::timestamptz)::bigint AS snoozed_decisions
    FROM caller
    JOIN decisions decision
      ON decision.tenant_id = caller.tenant_id
    JOIN message_cards mc
      ON mc.message_id = decision.message_id
     AND mc.tenant_id = decision.tenant_id
     AND mc.intent = 'decision_requested'
    JOIN rooms room
      ON room.id = decision.room_id
     AND room.tenant_id = decision.tenant_id
     AND room.deleted_at IS NULL
     AND room.deletion_started_at IS NULL
     AND room.archived_at IS NULL
     AND NOT room.mute_notifications
     AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = caller.id)
    JOIN rooms access_room
      ON access_room.id = COALESCE(room.parent_room_id, room.id)
     AND access_room.tenant_id = decision.tenant_id
     AND access_room.deleted_at IS NULL
     AND access_room.deletion_started_at IS NULL
     AND access_room.parent_room_id IS NULL
     AND access_room.archived_at IS NULL
     AND NOT access_room.mute_notifications
    JOIN active_room_members membership
      ON membership.room_id = access_room.id
     AND membership.tenant_id = decision.tenant_id
     AND membership.actor_id = caller.id
    LEFT JOIN agent_registrations registration
      ON registration.actor_id = decision.requested_by_actor_id
     AND registration.tenant_id = decision.tenant_id
    LEFT JOIN needs_you_inbox_snoozes snooze
      ON snooze.tenant_id = decision.tenant_id
     AND snooze.actor_id = caller.id
     AND snooze.item_kind = 'decision'
     AND snooze.item_id = decision.id
    WHERE room_actor_participating(access_room.id, caller.id)
      AND (decision.status = 'pending' OR (decision.kind = 'connection_auth' AND decision.status = 'authorizing'))
      AND (decision.expires_at IS NULL OR decision.expires_at > sqlc.arg(now)::timestamptz)
      AND decision.kind = ANY (ARRAY[
          'connector_write'::text,
          'agent_change'::text,
          'question'::text,
          'runtime_permission'::text,
          'profile_setup_apps'::text,
          'profile_setup_sources'::text,
          'connection_auth'::text,
          'provider_key'::text,
          'browser_connection'::text,
          'room_creation'::text,
          'computer_permission'::text,
          'search_key'::text,
          'external_access_request'::text,
          'cli_action_confirmation'::text,
          'secure_form'::text
      ])
      AND (
          decision.decider_actor_id = caller.id
          OR (decision.kind = 'room_creation' AND coalesce(registration.visibility_scope, '') = 'workspace')
      )
),
work_item_counts AS (
    SELECT
        count(*) FILTER (WHERE snooze.snoozed_until IS NULL OR snooze.snoozed_until <= sqlc.arg(now)::timestamptz)::bigint AS active_work_items,
        count(*) FILTER (WHERE snooze.snoozed_until > sqlc.arg(now)::timestamptz)::bigint AS snoozed_work_items
    FROM caller
    JOIN work_items wi
      ON wi.tenant_id = caller.tenant_id
    LEFT JOIN needs_you_inbox_snoozes snooze
      ON snooze.tenant_id = wi.tenant_id
     AND snooze.actor_id = caller.id
     AND snooze.item_kind = 'work_item'
     AND snooze.item_id = wi.id
    WHERE wi.archived_at IS NULL
      AND wi.state <> 'resolved'
      AND (wi.state = 'waiting' OR wi.task_execution_status = 'waiting_for_approval')
      AND NOT EXISTS (
          SELECT 1
          FROM work_item_room_links muted_link
          JOIN rooms muted_room
            ON muted_room.id = muted_link.room_id
           AND muted_room.tenant_id = muted_link.tenant_id
          WHERE muted_link.work_item_id = wi.id
            AND muted_link.link_type = 'origin'
            AND muted_room.mute_notifications
      )
      AND (
          wi.created_by_actor_id = caller.id
          OR EXISTS (
              SELECT 1 FROM work_item_assignments assignment
              WHERE assignment.work_item_id = wi.id
                AND assignment.tenant_id = wi.tenant_id
                AND assignment.actor_id = caller.id
          )
          OR EXISTS (
              SELECT 1
              FROM owned_agents oa
              WHERE oa.actor_id = wi.created_by_actor_id
          )
          OR EXISTS (
              SELECT 1
              FROM work_item_assignments sponsored_assignment
              JOIN owned_agents oa
                ON oa.actor_id = sponsored_assignment.actor_id
              WHERE sponsored_assignment.work_item_id = wi.id
                AND sponsored_assignment.tenant_id = wi.tenant_id
          )
          OR EXISTS (
              SELECT 1 FROM message_cards card
              WHERE card.work_item_id = wi.id
                AND card.tenant_id = wi.tenant_id
                AND card.decision_owner_actor_id = caller.id
          )
          OR EXISTS (
              SELECT 1
              FROM work_item_room_links origin_link
              JOIN rooms origin_room
                ON origin_room.id = origin_link.room_id
               AND origin_room.tenant_id = wi.tenant_id
               AND origin_room.deleted_at IS NULL
               AND origin_room.deletion_started_at IS NULL
               AND (origin_room.side_chat_kind <> 'btw' OR origin_room.owner_human_actor_id = caller.id)
              JOIN rooms access_room
                ON access_room.id = COALESCE(origin_room.parent_room_id, origin_room.id)
               AND access_room.tenant_id = wi.tenant_id
               AND access_room.deleted_at IS NULL
               AND access_room.deletion_started_at IS NULL
               AND access_room.parent_room_id IS NULL
              JOIN active_room_members membership
                ON membership.room_id = access_room.id
               AND membership.tenant_id = wi.tenant_id
               AND membership.actor_id = caller.id
              WHERE origin_link.work_item_id = wi.id
                AND origin_link.tenant_id = wi.tenant_id
                AND origin_link.link_type = 'origin'
                AND room_actor_participating(access_room.id, caller.id)
          )
          OR (
              wi.kind <> 'task'
              AND NOT EXISTS (
                  SELECT 1 FROM work_item_room_links origin_link
                  WHERE origin_link.work_item_id = wi.id
                    AND origin_link.link_type = 'origin'
              )
          )
      )
),
terminal_counts AS (
    SELECT
        count(*) FILTER (WHERE snooze.snoozed_until IS NULL OR snooze.snoozed_until <= sqlc.arg(now)::timestamptz)::bigint AS active_terminals,
        count(*) FILTER (WHERE snooze.snoozed_until > sqlc.arg(now)::timestamptz)::bigint AS snoozed_terminals
    FROM caller
    JOIN herdr_core_terminal_alerts alert
      ON alert.tenant_id = caller.tenant_id
     AND alert.owner_actor_id = caller.id
    JOIN local_computers computer
      ON computer.computer_id = alert.computer_id
     AND computer.removed_at IS NULL
     AND computer.owner_tenant_id = alert.tenant_id
     AND computer.owner_actor_id = alert.owner_actor_id
    LEFT JOIN needs_you_inbox_snoozes snooze
      ON snooze.tenant_id = alert.tenant_id
     AND snooze.actor_id = caller.id
     AND snooze.item_kind = 'herdr_terminal'
     AND snooze.computer_id = alert.computer_id
     AND snooze.address = alert.address
),
tracking_item_counts AS (
    SELECT
        count(*) FILTER (WHERE snooze.snoozed_until IS NULL OR snooze.snoozed_until <= sqlc.arg(now)::timestamptz)::bigint AS active_tracking_items,
        count(*) FILTER (WHERE snooze.snoozed_until > sqlc.arg(now)::timestamptz)::bigint AS snoozed_tracking_items
    FROM caller
    JOIN memory_index.tracking_items ti
      ON ti.tenant_id = caller.tenant_id
     AND ti.owner_actor_id = caller.id
    LEFT JOIN needs_you_inbox_snoozes snooze
      ON snooze.tenant_id = ti.tenant_id
     AND snooze.actor_id = caller.id
     AND snooze.item_kind = 'tracking_item'
     AND snooze.item_id = ti.id
    WHERE ti.status = 'open'
      AND ti.due_at IS NOT NULL
      AND ti.due_at <= sqlc.arg(due_before)::timestamptz
)
SELECT
    decision_counts.active_decisions,
    decision_counts.snoozed_decisions,
    work_item_counts.active_work_items,
    work_item_counts.snoozed_work_items,
    terminal_counts.active_terminals,
    terminal_counts.snoozed_terminals,
    tracking_item_counts.active_tracking_items,
    tracking_item_counts.snoozed_tracking_items
FROM decision_counts, work_item_counts, terminal_counts, tracking_item_counts;

-- name: GetInboxDecisionAccess :one
WITH caller AS MATERIALIZED (
    SELECT a.id, a.tenant_id
    FROM actors a
    WHERE a.id = sqlc.arg(caller_actor_id)::text
      AND a.tenant_id = sqlc.arg(tenant_id)::text
      AND a.kind = 'human'
      AND NOT EXISTS (
          SELECT 1
          FROM enterprise_memberships em
          WHERE em.tenant_id = a.tenant_id
            AND (em.actor_id = a.id OR (a.account_id IS NOT NULL AND em.account_id = a.account_id))
            AND em.status IN ('suspended', 'offboarded')
      )
)
SELECT decision.id,
       (
           decision.decider_actor_id = caller.id
           OR (decision.kind = 'room_creation' AND coalesce(registration.visibility_scope, '') = 'workspace')
       )::boolean AS can_decide
FROM caller
JOIN decisions decision
  ON decision.tenant_id = caller.tenant_id
 AND decision.id = sqlc.arg(decision_id)::text
JOIN message_cards mc
  ON mc.message_id = decision.message_id
 AND mc.tenant_id = decision.tenant_id
 AND mc.intent = 'decision_requested'
JOIN rooms room
  ON room.id = decision.room_id
 AND room.tenant_id = decision.tenant_id
 AND room.deleted_at IS NULL
 AND room.deletion_started_at IS NULL
 AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = caller.id)
JOIN rooms access_room
  ON access_room.id = COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id = decision.tenant_id
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
 AND access_room.parent_room_id IS NULL
JOIN active_room_members membership
  ON membership.room_id = access_room.id
 AND membership.tenant_id = decision.tenant_id
 AND membership.actor_id = caller.id
LEFT JOIN agent_registrations registration
  ON registration.actor_id = decision.requested_by_actor_id
 AND registration.tenant_id = decision.tenant_id
WHERE room_actor_participating(access_room.id, caller.id);

-- name: CheckInboxWorkItemAccess :one
WITH caller AS MATERIALIZED (
    SELECT a.id, a.tenant_id
    FROM actors a
    WHERE a.id = sqlc.arg(caller_actor_id)::text
      AND a.tenant_id = sqlc.arg(tenant_id)::text
      AND a.kind = 'human'
      AND NOT EXISTS (
          SELECT 1
          FROM enterprise_memberships em
          WHERE em.tenant_id = a.tenant_id
            AND (em.actor_id = a.id OR (a.account_id IS NOT NULL AND em.account_id = a.account_id))
            AND em.status IN ('suspended', 'offboarded')
      )
),
owned_agents AS MATERIALIZED (
    SELECT registration.actor_id
    FROM caller
    JOIN agent_registrations registration
      ON registration.tenant_id = caller.tenant_id
     AND COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) = caller.id
)
SELECT wi.id
FROM caller
JOIN work_items wi
  ON wi.tenant_id = caller.tenant_id
 AND wi.id = sqlc.arg(work_item_id)::text
WHERE wi.archived_at IS NULL
  AND (
      wi.created_by_actor_id = caller.id
      OR EXISTS (
          SELECT 1 FROM work_item_assignments assignment
          WHERE assignment.work_item_id = wi.id
            AND assignment.tenant_id = wi.tenant_id
            AND assignment.actor_id = caller.id
      )
      OR EXISTS (
          SELECT 1
          FROM owned_agents oa
          WHERE oa.actor_id = wi.created_by_actor_id
      )
      OR EXISTS (
          SELECT 1
          FROM work_item_assignments sponsored_assignment
          JOIN owned_agents oa
            ON oa.actor_id = sponsored_assignment.actor_id
          WHERE sponsored_assignment.work_item_id = wi.id
            AND sponsored_assignment.tenant_id = wi.tenant_id
      )
      OR EXISTS (
          SELECT 1 FROM message_cards card
          WHERE card.work_item_id = wi.id
            AND card.tenant_id = wi.tenant_id
            AND card.decision_owner_actor_id = caller.id
      )
      OR EXISTS (
          SELECT 1
          FROM work_item_room_links origin_link
          JOIN rooms origin_room
            ON origin_room.id = origin_link.room_id
           AND origin_room.tenant_id = wi.tenant_id
           AND origin_room.deleted_at IS NULL
           AND origin_room.deletion_started_at IS NULL
           AND (origin_room.side_chat_kind <> 'btw' OR origin_room.owner_human_actor_id = caller.id)
          JOIN rooms access_room
            ON access_room.id = COALESCE(origin_room.parent_room_id, origin_room.id)
           AND access_room.tenant_id = wi.tenant_id
           AND access_room.deleted_at IS NULL
           AND access_room.deletion_started_at IS NULL
           AND access_room.parent_room_id IS NULL
          JOIN active_room_members membership
            ON membership.room_id = access_room.id
           AND membership.tenant_id = wi.tenant_id
           AND membership.actor_id = caller.id
          WHERE origin_link.work_item_id = wi.id
            AND origin_link.tenant_id = wi.tenant_id
            AND origin_link.link_type = 'origin'
            AND room_actor_participating(access_room.id, caller.id)
      )
      OR (
          wi.kind <> 'task'
          AND NOT EXISTS (
              SELECT 1 FROM work_item_room_links origin_link
              WHERE origin_link.work_item_id = wi.id
                AND origin_link.link_type = 'origin'
          )
      )
  );

-- name: CheckInboxHerdrTerminalAccess :one
SELECT alert.computer_id, alert.address
FROM herdr_core_terminal_alerts alert
JOIN local_computers computer
  ON computer.computer_id = alert.computer_id
 AND computer.removed_at IS NULL
 AND computer.owner_tenant_id = alert.tenant_id
 AND computer.owner_actor_id = alert.owner_actor_id
WHERE alert.computer_id = sqlc.arg(computer_id)::text
  AND alert.address = sqlc.arg(address)::text
  AND alert.tenant_id = sqlc.arg(tenant_id)::text
  AND alert.owner_actor_id = sqlc.arg(caller_actor_id)::text;

-- name: UpsertNeedsYouInboxSnooze :exec
INSERT INTO needs_you_inbox_snoozes (
    tenant_id, actor_id, item_kind, item_id, snoozed_until, created_at, updated_at
)
VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(actor_id)::text,
    sqlc.arg(item_kind)::text,
    sqlc.arg(item_id)::text,
    sqlc.arg(snoozed_until)::timestamptz,
    clock_timestamp(),
    clock_timestamp()
)
ON CONFLICT (tenant_id, actor_id, item_kind, item_id) DO UPDATE
SET snoozed_until = EXCLUDED.snoozed_until,
    updated_at = clock_timestamp();

-- name: DeleteNeedsYouInboxSnooze :exec
DELETE FROM needs_you_inbox_snoozes
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND actor_id = sqlc.arg(actor_id)::text
  AND item_kind = sqlc.arg(item_kind)::text
  AND item_id = sqlc.arg(item_id)::text;

-- name: ListDueTrackingItemsForHuman :many
-- Lists overdue and due-soon open Tracking Items owned by the signed-in Human
-- in this Tenant, joined with per-Human inbox snooze state.
SELECT ti.id,
       ti.kind,
       ti.content,
       ti.due_at,
       ti.due_text,
       ti.source_ref,
       ti.created_at,
       ti.updated_at,
       snooze.snoozed_until
FROM memory_index.tracking_items ti
LEFT JOIN needs_you_inbox_snoozes snooze
  ON snooze.tenant_id = ti.tenant_id
 AND snooze.actor_id = sqlc.arg(caller_actor_id)::text
 AND snooze.item_kind = 'tracking_item'
 AND snooze.item_id = ti.id
WHERE ti.tenant_id = sqlc.arg(tenant_id)::text
  AND ti.owner_actor_id = sqlc.arg(caller_actor_id)::text
  AND ti.status = 'open'
  AND ti.due_at IS NOT NULL
  AND ti.due_at <= sqlc.arg(due_before)::timestamptz
  AND (
      sqlc.arg(include_snoozed)::boolean
      OR snooze.snoozed_until IS NULL
      OR snooze.snoozed_until <= sqlc.arg(now)::timestamptz
  )
ORDER BY ti.due_at ASC, ti.id ASC
LIMIT sqlc.arg(page_limit)::int;

-- name: CheckInboxTrackingItemAccess :one
SELECT ti.id
FROM memory_index.tracking_items ti
WHERE ti.tenant_id = sqlc.arg(tenant_id)::text
  AND ti.owner_actor_id = sqlc.arg(caller_actor_id)::text
  AND ti.id = sqlc.arg(tracking_item_id)::text
  AND ti.status = 'open';
