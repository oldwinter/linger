-- name: ListRunningRoomIDsForTenantAccount :many
-- Active Meta Local Runs with a visible status Room that have not replied, plus
-- visible non-quiet running background Tasks (delegated from the Room or
-- started by Voice Live for that home Room), light the Room; a Thread lights
-- its parent. Queued Runs and pending background Tasks whose Local Computer is
-- not online stay off the sidebar so an offline Computer never leaves a Room
-- spinning indefinitely, while Cloud Agents and online Computers stay aligned
-- with active work.
WITH caller AS MATERIALIZED (
  SELECT a.id, a.tenant_id
  FROM actors a
  WHERE a.account_id = sqlc.arg(account_id)::text
    AND a.tenant_id = sqlc.arg(tenant_id)::text
    AND a.kind = 'human'
),
caller_memberships AS MATERIALIZED (
  SELECT m.room_id, m.tenant_id, m.membership_epoch_id
  FROM caller
  JOIN active_room_members m
    ON m.actor_id = caller.id
),
caller_room_ids AS MATERIALIZED (
  SELECT coalesce(array_agg(room_id), '{}'::text[]) AS ids
  FROM caller_memberships
),
caller_left_rooms AS MATERIALIZED (
  SELECT state.room_id
  FROM caller
  JOIN caller_memberships m ON true
  JOIN room_member_states state
    ON state.room_id = m.room_id
   AND state.actor_id = caller.id
   AND state.participation_epoch_id = m.membership_epoch_id
  WHERE state.left_at IS NOT NULL
),
active_meta_runs AS MATERIALIZED (
  SELECT run.run_id, run.context_key, run.status, run.status_room_id
  FROM agent_local_runs run
  WHERE run.status = 'running'
    AND run.status_room_id IS NOT NULL
  UNION ALL
  SELECT run.run_id, run.context_key, run.status, run.status_room_id
  FROM agent_local_runs run
  WHERE run.status = 'queued'
    AND run.status_room_id IS NOT NULL
),
tenant_active_meta_runs AS MATERIALIZED (
  SELECT run.run_id,
         run.status,
         run.status_room_id,
         context.room_id,
         context.tenant_id,
         context.agent_actor_id,
         context.membership_epoch_id
  FROM active_meta_runs run
  JOIN LATERAL (
    SELECT c.room_id, c.tenant_id, c.agent_actor_id, c.membership_epoch_id
    FROM agent_execution_contexts c
    WHERE c.context_key = run.context_key
      AND c.context_kind = 'meta'
      AND c.tenant_id = sqlc.arg(tenant_id)::text
    LIMIT 1
  ) context ON true
  WHERE run.status <> 'running' OR NOT agent_local_run_replied(run.run_id)
),
active_running_tasks AS MATERIALIZED (
  SELECT item.id AS item_id,
         item.tenant_id,
         task_link.room_id AS task_room_id
  FROM work_items item
  JOIN caller ON caller.tenant_id = item.tenant_id
  JOIN LATERAL (
    SELECT g.result_agent_actor_id
    FROM task_execution_generations g
    WHERE g.task_id = item.id
      AND g.tenant_id = item.tenant_id
      AND g.generation = item.task_execution_generation
    LIMIT 1
  ) generation ON true
  JOIN LATERAL (
    SELECT reg.computer_id
    FROM agent_registrations reg
    WHERE reg.actor_id = generation.result_agent_actor_id
      AND reg.tenant_id = item.tenant_id
      AND reg.status = 'active'
    LIMIT 1
  ) registration ON true
  LEFT JOIN LATERAL (
    SELECT c.status
    FROM local_computers c
    WHERE c.computer_id = registration.computer_id
      AND c.removed_at IS NULL
    LIMIT 1
  ) computer ON registration.computer_id IS NOT NULL
  CROSS JOIN LATERAL (
    SELECT origin.room_id
    FROM work_item_room_links origin
    WHERE origin.work_item_id = item.id
      AND origin.tenant_id = item.tenant_id
      AND origin.link_type = 'origin'
    UNION
    SELECT live.home_room_id AS room_id
    FROM voice_live_tasks live
    WHERE live.work_item_id = item.id
  ) task_link
  WHERE item.tenant_id = sqlc.arg(tenant_id)::text
    AND item.kind = 'task'
    AND item.archived_at IS NULL
    AND NOT item.quiet
    AND item.task_execution_generation IS NOT NULL
    AND item.task_execution_status = 'running'
    AND (
      coalesce(registration.computer_id, '') = ''
      OR computer.status = 'online'
      OR EXISTS (
        SELECT 1
        FROM (
          SELECT alter_ego_context.context_key
          FROM agent_execution_contexts alter_ego_context
          WHERE alter_ego_context.tenant_id = item.tenant_id
            AND alter_ego_context.context_kind = 'alter_ego'
            AND alter_ego_context.agent_actor_id = generation.result_agent_actor_id
            AND alter_ego_context.task_id = item.id
          LIMIT 1
        ) ae
        JOIN agent_local_runs alter_ego_run
          ON alter_ego_run.context_key = ae.context_key
         AND alter_ego_run.status = 'running'
      )
    )
)
SELECT room.id
FROM tenant_active_meta_runs run
JOIN caller ON caller.tenant_id = run.tenant_id
CROSS JOIN caller_room_ids
JOIN active_room_members agent_member
  ON agent_member.room_id = run.room_id
 AND agent_member.actor_id = run.agent_actor_id
 AND agent_member.membership_epoch_id = run.membership_epoch_id
JOIN LATERAL (
  SELECT r.id, r.parent_room_id
  FROM rooms r
  WHERE r.id = run.room_id
    AND r.tenant_id = run.tenant_id
    AND r.deleted_at IS NULL
    AND r.deletion_started_at IS NULL
    AND (r.side_chat_kind <> 'btw' OR r.owner_human_actor_id = caller.id)
  LIMIT 1
) room ON true
JOIN LATERAL (
  SELECT r.id, r.parent_room_id
  FROM rooms r
  WHERE r.id = run.status_room_id
    AND r.tenant_id = run.tenant_id
    AND r.deleted_at IS NULL
    AND r.deletion_started_at IS NULL
  LIMIT 1
) status_room ON true
LEFT JOIN agent_registrations registration
  ON run.status = 'queued'
 AND registration.actor_id = run.agent_actor_id
LEFT JOIN local_computers computer
  ON run.status = 'queued'
 AND computer.computer_id = registration.computer_id
 AND computer.removed_at IS NULL
WHERE run.room_id = ANY(caller_room_ids.ids)
  AND (
    run.status = 'running'
    OR (
      run.status = 'queued'
      AND (
        coalesce(registration.computer_id, '') = ''
        OR computer.status = 'online'
      )
    )
  )
  AND NOT EXISTS (
    SELECT 1
    FROM caller_left_rooms left_room
    WHERE left_room.room_id = CASE
      WHEN room.parent_room_id IS NOT NULL
       AND EXISTS (
         SELECT 1
         FROM rooms parent_room
         WHERE parent_room.id = room.parent_room_id
           AND parent_room.deleted_at IS NULL
       )
      THEN room.parent_room_id
      ELSE room.id
    END
  )
  AND (
    status_room.id = room.id
    OR NOT EXISTS (
      SELECT 1
      FROM caller_left_rooms left_room
      WHERE left_room.room_id = CASE
        WHEN status_room.parent_room_id IS NOT NULL
         AND EXISTS (
           SELECT 1
           FROM rooms parent_room
           WHERE parent_room.id = status_room.parent_room_id
             AND parent_room.deleted_at IS NULL
         )
        THEN status_room.parent_room_id
        ELSE status_room.id
      END
    )
  )
UNION
SELECT room.id
FROM active_running_tasks task
CROSS JOIN caller_room_ids
JOIN LATERAL (
  SELECT r.id, r.parent_room_id
  FROM rooms r
  WHERE r.id = task.task_room_id
    AND r.tenant_id = task.tenant_id
    AND r.deleted_at IS NULL
    AND r.deletion_started_at IS NULL
  LIMIT 1
) task_room ON true
JOIN LATERAL (
  SELECT r.id, r.parent_room_id
  FROM rooms r
  WHERE r.id = COALESCE(task_room.parent_room_id, task_room.id)
    AND r.tenant_id = task.tenant_id
    AND r.deleted_at IS NULL
    AND r.deletion_started_at IS NULL
  LIMIT 1
) room ON true
WHERE room.id = ANY(caller_room_ids.ids)
  AND NOT EXISTS (
    SELECT 1
    FROM caller_left_rooms left_room
    WHERE left_room.room_id = CASE
      WHEN task_room.parent_room_id IS NOT NULL
       AND EXISTS (
         SELECT 1
         FROM rooms parent_room
         WHERE parent_room.id = task_room.parent_room_id
           AND parent_room.deleted_at IS NULL
       )
      THEN task_room.parent_room_id
      ELSE task_room.id
    END
  )
  AND NOT EXISTS (
    SELECT 1
    FROM caller_left_rooms left_room
    WHERE left_room.room_id = CASE
      WHEN room.parent_room_id IS NOT NULL
       AND EXISTS (
         SELECT 1
         FROM rooms parent_room
         WHERE parent_room.id = room.parent_room_id
           AND parent_room.deleted_at IS NULL
       )
      THEN room.parent_room_id
      ELSE room.id
    END
  )
ORDER BY id;

-- name: ListFailedRoomRunsForTenantAccount :many
-- The latest Local Run of a visible Room in the last 7 days failed; a Thread's
-- Runs count for its parent. Returns structured public failure metadata and the
-- newest public activity summary in a single query.
WITH caller AS MATERIALIZED (
  SELECT a.id, a.tenant_id
  FROM actors a
  WHERE a.account_id = sqlc.arg(account_id)::text
    AND a.tenant_id = sqlc.arg(tenant_id)::text
    AND a.kind = 'human'
),
caller_memberships AS MATERIALIZED (
  SELECT m.room_id, m.membership_epoch_id
  FROM caller
  JOIN active_room_members m
    ON m.actor_id = caller.id
),
caller_left_rooms AS MATERIALIZED (
  SELECT state.room_id
  FROM caller
  JOIN caller_memberships m ON true
  JOIN room_member_states state
    ON state.room_id = m.room_id
   AND state.actor_id = caller.id
   AND state.participation_epoch_id = m.membership_epoch_id
  WHERE state.left_at IS NOT NULL
),
eligible_rooms AS MATERIALIZED (
  SELECT room.id AS room_id,
         room.tenant_id,
         caller.id AS caller_actor_id
  FROM caller
  JOIN caller_memberships membership ON true
  JOIN rooms room
    ON room.id = membership.room_id
   AND room.tenant_id = caller.tenant_id
  WHERE room.deleted_at IS NULL
    AND room.deletion_started_at IS NULL
    AND NOT room.mute_notifications
    AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = caller.id)
    AND NOT EXISTS (
      SELECT 1
      FROM caller_left_rooms left_room
      WHERE left_room.room_id = CASE
        WHEN room.parent_room_id IS NOT NULL
         AND EXISTS (
           SELECT 1
           FROM rooms parent_room
           WHERE parent_room.id = room.parent_room_id
             AND parent_room.deleted_at IS NULL
         )
        THEN room.parent_room_id
        ELSE room.id
      END
    )
),
context_latest AS (
  SELECT er.room_id,
         er.tenant_id,
         er.caller_actor_id,
         context.agent_actor_id,
         latest_run.run_id,
         latest_run.status,
         latest_run.status_room_id,
         latest_run.status_room_name,
         latest_run.created_at,
         latest_run.failed_at,
         latest_run.attempt_count,
         latest_run.visibility_kind,
         latest_run.visibility_title,
         latest_run.terminal
  FROM eligible_rooms er
  JOIN active_room_members agent_member
    ON agent_member.room_id = er.room_id
  JOIN LATERAL (
    SELECT c.context_key, c.agent_actor_id
    FROM agent_execution_contexts c
    WHERE c.agent_actor_id = agent_member.actor_id
      AND c.room_id = agent_member.room_id
      AND c.context_kind = 'meta'
      AND c.room_id IS NOT NULL
      AND c.tenant_id = er.tenant_id
      AND c.membership_epoch_id = agent_member.membership_epoch_id
    LIMIT 1
  ) context ON true
  CROSS JOIN LATERAL (
    SELECT run.run_id,
           run.status,
           coalesce(run.status_room_id, '')::text AS status_room_id,
           coalesce(CASE WHEN run.status_room_id IS NOT NULL AND run.status_room_id <> er.room_id THEN status_room.name END, '')::text AS status_room_name,
           run.created_at,
           COALESCE(run.finished_at, run.updated_at)::timestamptz AS failed_at,
           run.attempt_count,
           run.visibility_kind,
           coalesce(run.visibility_title, '')::text AS visibility_title,
           run.terminal
    FROM agent_local_runs run
    LEFT JOIN LATERAL (
      SELECT sr.id,
             sr.name,
             sr.parent_room_id,
             sr.side_chat_kind,
             sr.owner_human_actor_id
      FROM rooms sr
      WHERE run.status_room_id IS NOT NULL
        AND run.status_room_id <> er.room_id
        AND sr.id = run.status_room_id
        AND sr.tenant_id = er.tenant_id
        AND sr.deleted_at IS NULL
        AND sr.deletion_started_at IS NULL
      LIMIT 1
    ) status_room ON true
    WHERE run.context_key = context.context_key
      AND run.created_at > now() - interval '7 days'
      AND (
        run.status_room_id IS NULL
        OR run.status_room_id = er.room_id
        OR (
          status_room.id IS NOT NULL
          AND (status_room.side_chat_kind <> 'btw' OR status_room.owner_human_actor_id = er.caller_actor_id)
          AND NOT EXISTS (
            SELECT 1
            FROM caller_left_rooms left_room
            WHERE left_room.room_id = CASE
              WHEN status_room.parent_room_id IS NOT NULL
               AND EXISTS (
                 SELECT 1
                 FROM rooms parent_room
                 WHERE parent_room.id = status_room.parent_room_id
                   AND parent_room.deleted_at IS NULL
               )
              THEN status_room.parent_room_id
              ELSE status_room.id
            END
          )
        )
      )
    ORDER BY run.created_at DESC, run.run_id DESC
    LIMIT 1
  ) latest_run
),
latest AS (
  SELECT DISTINCT ON (cl.room_id)
         cl.room_id,
         cl.run_id,
         cl.status,
         cl.status_room_id,
         cl.status_room_name,
         cl.tenant_id,
         cl.caller_actor_id,
         cl.agent_actor_id,
         cl.failed_at,
         cl.attempt_count,
         cl.visibility_kind,
         cl.visibility_title,
         cl.terminal
  FROM context_latest cl
  ORDER BY cl.room_id, cl.created_at DESC, cl.run_id DESC
)
SELECT latest.room_id,
       latest.run_id,
       latest.status_room_id,
       latest.status_room_name,
       latest.agent_actor_id,
       coalesce(agent.display_name, '')::text AS agent_display_name,
       latest.failed_at,
       latest.attempt_count,
       coalesce((SELECT max(event.event_ordinal) FROM agent_runtime_status_events event
                 WHERE event.local_run_id = latest.run_id), 0)::bigint AS event_ordinal,
       coalesce(agent_local_run_effective_visibility_kind(latest.run_id, latest.visibility_kind), '')::text AS visibility_kind,
       latest.visibility_title,
       latest.terminal,
       coalesce(latest_event.summary, '')::text AS latest_activity
FROM latest
JOIN LATERAL (
  SELECT a.display_name
  FROM actors a
  WHERE a.id = latest.agent_actor_id
  LIMIT 1
) agent ON true
LEFT JOIN LATERAL (
  SELECT left(summary_eval.summary, 300)::text AS summary
  FROM agent_runtime_status_events event
  CROSS JOIN LATERAL (
    SELECT btrim(
      CASE
        WHEN event.event_type = 'activity.started'
          THEN COALESCE(event.payload->>'title', '')
        WHEN event.event_type = 'status.changed' AND COALESCE(event.payload->>'status', '') <> 'stopped'
          THEN COALESCE(event.payload->>'title', '')
        WHEN event.event_type = 'plan.updated'
          THEN COALESCE(
            (SELECT step->>'content'
             FROM jsonb_array_elements(
               CASE WHEN jsonb_typeof(event.payload->'steps') = 'array'
                    THEN event.payload->'steps' ELSE '[]'::jsonb END
             ) step
             WHERE step->>'status' = 'in_progress'
             LIMIT 1),
            ''
          )
        ELSE ''
      END
    ) AS summary
  ) summary_eval
  WHERE event.local_run_id = latest.run_id
    AND event.event_type IN ('activity.started', 'status.changed', 'plan.updated')
    AND summary_eval.summary <> ''
  ORDER BY event.event_ordinal DESC
  LIMIT 1
) latest_event ON true
WHERE latest.status = 'failed'
  AND NOT EXISTS (
    SELECT 1
    FROM human_dismissed_failed_runs dismissed
    WHERE dismissed.tenant_id = latest.tenant_id
      AND dismissed.actor_id = latest.caller_actor_id
      AND dismissed.run_id = latest.run_id
  )
ORDER BY latest.room_id;

-- name: ResolveAuthorizedFailedRunsForDismissal :many
-- Resolves failed Meta Local Runs in the caller's Tenant that the signed-in
-- Human is authorized to see, matching ListFailedRoomRunsForTenantAccount's
-- visibility predicate (active membership, non-deleted Rooms, /btw owner check).
SELECT caller.id AS caller_actor_id,
       run.run_id,
       room.id AS room_id,
       coalesce(run.status_room_id, '')::text AS status_room_id
FROM agent_local_runs run
JOIN agent_execution_contexts context ON context.context_key=run.context_key
JOIN rooms status_room
  ON status_room.id=COALESCE(run.status_room_id, context.room_id)
 AND status_room.tenant_id=context.tenant_id
JOIN rooms room
  ON room.id=context.room_id
 AND room.tenant_id=context.tenant_id
JOIN actors caller
  ON caller.tenant_id=room.tenant_id
 AND caller.account_id=sqlc.arg(account_id)::text
 AND caller.kind='human'
JOIN active_room_members membership
  ON membership.room_id=room.id
 AND membership.actor_id=caller.id
WHERE context.context_kind='meta'
  AND context.tenant_id=sqlc.arg(tenant_id)::text
  AND run.status='failed'
  AND run.run_id = ANY(sqlc.arg(run_ids)::text[])
  AND status_room.deleted_at IS NULL
  AND status_room.deletion_started_at IS NULL
  AND (status_room.side_chat_kind <> 'btw' OR status_room.owner_human_actor_id = caller.id)
  AND room_actor_participating(status_room.id, caller.id)
  AND room.deleted_at IS NULL
  AND room.deletion_started_at IS NULL
  AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = caller.id)
  AND room_actor_participating(room.id, caller.id)
ORDER BY run.run_id;

-- name: InsertHumanDismissedFailedRuns :execrows
-- Idempotently records dismissed failed Runs for one Human in one Tenant.
INSERT INTO human_dismissed_failed_runs(tenant_id, actor_id, run_id, room_id)
SELECT context.tenant_id,
       sqlc.arg(actor_id)::text,
       run.run_id,
       context.room_id
FROM agent_local_runs run
JOIN agent_execution_contexts context ON context.context_key = run.context_key
WHERE context.tenant_id = sqlc.arg(tenant_id)::text
  AND run.run_id = ANY(sqlc.arg(run_ids)::text[])
ON CONFLICT (tenant_id, actor_id, run_id) DO NOTHING;

-- name: GetRoomRunForControl :one
-- Stop finds a Run shown in the Room whatever its state. Such a Run belongs to
-- a Context of the Room or, for a Thread, of its parent.
SELECT run.run_id,run.status,run.context_room_id,run.agent_management_id,run.agent_actor_id,
       ARRAY(
           SELECT DISTINCT message.id
           FROM agent_runtime_inputs input
           LEFT JOIN agent_local_run_inputs link ON input.context_key=link.context_key AND input.input_id=link.input_id
           CROSS JOIN LATERAL (
               SELECT input.source_message_id AS message_id
               UNION
               SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(input.payload->'invocationMessageIds')='array'
                   THEN input.payload->'invocationMessageIds' ELSE '[]'::jsonb END)
           ) source
           JOIN messages message ON message.id=source.message_id AND message.room_id=sqlc.arg(room_id)::text AND message.tenant_id=run.tenant_id
           WHERE input.context_key=run.context_key
             AND (link.run_id=run.run_id OR (input.status='steering' AND run.status='running'))
           ORDER BY message.id
       )::text[] AS message_ids
FROM room_agent_runs run
WHERE run.room_id=sqlc.arg(room_id)::text
  AND run.context_room_id=collaboration_membership_room_id(sqlc.arg(room_id)::text)
  AND run.tenant_id=sqlc.arg(tenant_id)::text
  AND run.run_id=sqlc.arg(run_id)::text;

-- name: ListTenantRunningTasks :many
-- Non-quiet background Tasks currently running (or waiting for approval) for
-- Rooms visible to the caller in this Tenant, oldest first. Mirrors
-- RoomBackgroundTasks (origin links and Live home Rooms) and resolves the
-- executing Agent's live Direct Room with the caller plus the newest public
-- progress summary in a single query.
WITH caller AS MATERIALIZED (
  SELECT a.id, a.tenant_id
  FROM actors a
  WHERE a.account_id = sqlc.arg(account_id)::text
    AND a.tenant_id = sqlc.arg(tenant_id)::text
    AND a.kind = 'human'
),
caller_memberships AS MATERIALIZED (
  SELECT m.room_id, m.tenant_id, m.membership_epoch_id
  FROM caller
  JOIN active_room_members m
    ON m.actor_id = caller.id
),
caller_room_ids AS MATERIALIZED (
  SELECT coalesce(array_agg(room_id), '{}'::text[]) AS ids
  FROM caller_memberships
),
caller_left_rooms AS MATERIALIZED (
  SELECT state.room_id
  FROM caller
  JOIN caller_memberships m ON true
  JOIN room_member_states state
    ON state.room_id = m.room_id
   AND state.actor_id = caller.id
   AND state.participation_epoch_id = m.membership_epoch_id
  WHERE state.left_at IS NOT NULL
),
running_items AS MATERIALIZED (
  SELECT item.id,
         item.tenant_id,
         item.title,
         item.created_at,
         item.task_execution_generation,
         item.task_execution_status,
         item.quiet,
         COALESCE(origin_link.room_id, voice_task.home_room_id) AS origin_room_id
  FROM work_items item
  JOIN caller ON caller.tenant_id = item.tenant_id
  LEFT JOIN LATERAL (
    SELECT l.room_id
    FROM work_item_room_links l
    WHERE l.work_item_id = item.id
      AND l.tenant_id = item.tenant_id
      AND l.link_type = 'origin'
    LIMIT 1
  ) origin_link ON true
  LEFT JOIN voice_live_tasks voice_task
    ON voice_task.work_item_id = item.id
  WHERE item.tenant_id = sqlc.arg(tenant_id)::text
    AND item.kind = 'task'
    AND item.archived_at IS NULL
    AND NOT item.quiet
    AND item.task_execution_status IN ('running', 'waiting_for_approval')
)
SELECT item.id AS task_id,
       item.id AS work_item_id,
       item.title,
       origin_room.id AS origin_room_id,
       coalesce(generation.result_agent_actor_id, '')::text AS assignee_agent_id,
       coalesce(assignee.display_name, '')::text AS assignee_name,
       coalesce(assignee_room.id, '')::text AS assignee_room_id,
       COALESCE(generation.created_at, item.created_at)::timestamptz AS started_at,
       coalesce(latest_event.summary, '')::text AS latest_summary,
       coalesce(item.task_execution_status, 'running')::text AS status,
       item.quiet
FROM running_items item
CROSS JOIN caller
CROSS JOIN caller_room_ids
JOIN LATERAL (
  SELECT r.id, r.parent_room_id
  FROM rooms r
  WHERE r.id = item.origin_room_id
    AND r.tenant_id = item.tenant_id
    AND r.deleted_at IS NULL
    AND r.deletion_started_at IS NULL
  LIMIT 1
) origin_room ON item.origin_room_id IS NOT NULL
JOIN LATERAL (
  SELECT r.id
  FROM rooms r
  WHERE r.id = COALESCE(origin_room.parent_room_id, origin_room.id)
    AND r.tenant_id = item.tenant_id
    AND r.deleted_at IS NULL
    AND r.deletion_started_at IS NULL
  LIMIT 1
) access_room ON access_room.id = ANY(caller_room_ids.ids)
LEFT JOIN task_execution_generations generation
  ON generation.task_id = item.id
 AND generation.tenant_id = item.tenant_id
 AND generation.generation = item.task_execution_generation
LEFT JOIN LATERAL (
  SELECT a.display_name
  FROM actors a
  WHERE a.id = generation.result_agent_actor_id
  LIMIT 1
) assignee ON generation.result_agent_actor_id IS NOT NULL
LEFT JOIN LATERAL (
  SELECT dr.id
  FROM rooms dr
  WHERE dr.tenant_id = item.tenant_id
    AND dr.direct_human_actor_id = caller.id
    AND dr.direct_agent_actor_id = generation.result_agent_actor_id
    AND dr.deleted_at IS NULL
    AND dr.deletion_started_at IS NULL
    AND dr.id = ANY(caller_room_ids.ids)
    AND NOT EXISTS (
      SELECT 1
      FROM caller_left_rooms left_room
      WHERE left_room.room_id = CASE
        WHEN dr.parent_room_id IS NOT NULL
         AND EXISTS (
           SELECT 1
           FROM rooms parent_room
           WHERE parent_room.id = dr.parent_room_id
             AND parent_room.deleted_at IS NULL
         )
        THEN dr.parent_room_id
        ELSE dr.id
      END
    )
  LIMIT 1
) assignee_room ON generation.result_agent_actor_id IS NOT NULL
LEFT JOIN LATERAL (
  SELECT task_ctx.context_key
  FROM agent_execution_contexts task_ctx
  WHERE task_ctx.context_kind = 'alter_ego'
    AND task_ctx.agent_actor_id = generation.result_agent_actor_id
    AND task_ctx.task_id = item.id
  LIMIT 1
) task_ctx ON generation.result_agent_actor_id IS NOT NULL
LEFT JOIN LATERAL (
  SELECT task_run.run_id
  FROM agent_local_runs task_run
  WHERE task_run.context_key = task_ctx.context_key
    AND task_run.status <> 'queued'
  ORDER BY task_run.created_at DESC, task_run.run_id DESC
  LIMIT 1
) latest_run ON task_ctx.context_key IS NOT NULL
LEFT JOIN LATERAL (
  SELECT left(summary_eval.summary, 300)::text AS summary
  FROM agent_runtime_status_events event
  CROSS JOIN LATERAL (
    SELECT btrim(
      CASE
        WHEN event.event_type IN ('status.changed', 'activity.started')
          THEN COALESCE(event.payload->>'title', '')
        WHEN event.event_type = 'plan.updated'
          THEN COALESCE(
            (SELECT step->>'content'
             FROM jsonb_array_elements(
               CASE WHEN jsonb_typeof(event.payload->'steps') = 'array'
                    THEN event.payload->'steps' ELSE '[]'::jsonb END
             ) step
             WHERE step->>'status' = 'in_progress'
             LIMIT 1),
            ''
          )
        ELSE ''
      END
    ) AS summary
  ) summary_eval
  WHERE event.local_run_id = latest_run.run_id
    AND event.event_type IN ('activity.started', 'status.changed', 'plan.updated')
    AND summary_eval.summary <> ''
  ORDER BY event.event_ordinal DESC
  LIMIT 1
) latest_event ON latest_run.run_id IS NOT NULL
WHERE NOT EXISTS (
    SELECT 1
    FROM caller_left_rooms left_room
    WHERE left_room.room_id = CASE
      WHEN origin_room.parent_room_id IS NOT NULL
       AND EXISTS (
         SELECT 1
         FROM rooms parent_room
         WHERE parent_room.id = origin_room.parent_room_id
           AND parent_room.deleted_at IS NULL
       )
      THEN origin_room.parent_room_id
      ELSE origin_room.id
    END
  )
ORDER BY item.created_at, item.id
LIMIT 100;

-- name: ListRoomQueuedMessagesForAccount :many
-- Unclaimed queued Human conversation Messages waiting for an Agent in this
-- Room or Thread, oldest first.
SELECT m.id AS message_id,
       m.tenant_id,
       m.room_id,
       COALESCE(m.runtime_directives->>'target_computer_id', '')::text AS target_computer_id,
       m.body AS raw_message,
       m.created_at,
       author.id AS author_id,
       author.kind AS author_kind,
       author.display_name AS author_display_name,
       agent.id AS agent_id,
       agent.kind AS agent_kind,
       agent.display_name AS agent_display_name,
       run.run_id,
       input.input_sequence,
       EXISTS (
           SELECT 1
           FROM agent_local_runs active_run
           WHERE active_run.context_key = run.context_key
             AND active_run.status = 'running'
             AND NOT active_run.cancellation_requested
             AND input.source_inbox_id IS NOT NULL
             AND agent_local_run_matches_inbox(active_run.run_id, input.source_inbox_id)
             AND (
                 agent_context_active_external_taint(run.context_key) IS NULL
                 OR (
                     active_run.external_taint IS NOT NULL
                     AND (active_run.external_taint->>'tainted')::boolean IS TRUE
                     AND (
                         agent_context_active_external_taint(run.context_key)->>'link_id' IS NULL
                         OR active_run.external_taint->>'link_id' = agent_context_active_external_taint(run.context_key)->>'link_id'
                     )
                 )
             )
             AND agent_actor_can_steer_run(context.tenant_id, run.context_key, active_run.run_id, caller.id)
       )::boolean AS has_running_run
FROM rooms room
JOIN actors caller
  ON caller.tenant_id = room.tenant_id
 AND caller.account_id = sqlc.arg(account_id)::text
 AND caller.kind = 'human'
JOIN active_room_members membership
  ON membership.room_id = collaboration_membership_room_id(room.id)
 AND membership.actor_id = caller.id
 AND room_actor_participating(room.id, caller.id)
JOIN messages m
  ON m.room_id = room.id
 AND m.tenant_id = room.tenant_id
 AND m.message_kind = 'conversation'
 AND NOT m.external_trigger
 AND NOT m.external_non_owner
JOIN actors author
  ON author.id = m.author_actor_id
 AND author.tenant_id = m.tenant_id
 AND author.kind = 'human'
JOIN agent_runtime_inputs input
  ON input.source_message_id = m.id
 AND input.source_kind = 'inbox'
 AND input.status = 'handled'
 AND (input.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
JOIN agent_local_run_inputs link
  ON link.context_key = input.context_key
 AND link.input_id = input.input_id
 AND link.relation = 'initial'
JOIN agent_local_runs run
  ON run.run_id = link.run_id
 AND run.context_key = link.context_key
 AND run.status = 'queued'
 AND NOT run.cancellation_requested
JOIN agent_execution_contexts context
  ON context.context_key = run.context_key
 AND context.tenant_id = room.tenant_id
 AND context.context_kind = 'meta'
JOIN actors agent
  ON agent.id = context.agent_actor_id
 AND agent.tenant_id = context.tenant_id
WHERE room.id = sqlc.arg(room_id)::text
  AND room.deleted_at IS NULL
  AND room.deletion_started_at IS NULL
  AND NOT EXISTS (
      SELECT 1
      FROM room_agent_message_cancellations cancellation
      WHERE cancellation.agent_actor_id = context.agent_actor_id
        AND cancellation.message_id = m.id
  )
ORDER BY input.input_sequence, m.created_at, m.id, agent.id;

-- name: GetRoomQueuedMessageControlAuthority :one
-- Authorizes a Human Room member to promote or cancel a queued Message in the
-- Room or Thread and tells whether the caller may mutate it (author or owner).
SELECT m.id AS message_id,
       m.tenant_id,
       m.room_id,
       caller.id AS caller_actor_id,
       (membership.role = 'owner')::boolean AS is_room_owner,
       (m.author_actor_id = caller.id OR membership.role = 'owner')::boolean AS allowed
FROM rooms room
JOIN actors caller
  ON caller.tenant_id = room.tenant_id
 AND caller.account_id = sqlc.arg(account_id)::text
 AND caller.kind = 'human'
JOIN active_room_members membership
  ON membership.room_id = collaboration_membership_room_id(room.id)
 AND membership.actor_id = caller.id
 AND room_actor_participating(room.id, caller.id)
JOIN messages m
  ON m.id = sqlc.arg(message_id)::text
 AND m.room_id = room.id
 AND m.tenant_id = room.tenant_id
 AND m.message_kind = 'conversation'
 AND NOT m.external_trigger
 AND NOT m.external_non_owner
JOIN actors author
  ON author.id = m.author_actor_id
 AND author.tenant_id = m.tenant_id
 AND author.kind = 'human'
WHERE room.id = sqlc.arg(room_id)::text
  AND room.deleted_at IS NULL
  AND room.deletion_started_at IS NULL;

-- name: ListAgentContextKeysForRoomMessage :many
SELECT DISTINCT input.context_key
FROM agent_runtime_inputs input
JOIN agent_execution_contexts context
  ON context.context_key = input.context_key
WHERE input.source_message_id = sqlc.arg(message_id)::text
  AND input.source_kind = 'inbox'
  AND context.tenant_id = sqlc.arg(tenant_id)::text
  AND context.context_kind = 'meta'
ORDER BY input.context_key;

-- name: ListAgentRuntimeInputsForMessageInContext :many
SELECT input.input_id,
       input.status AS input_status,
       input.local_run_id,
       coalesce(input.source_inbox_id, '')::text AS source_inbox_id,
       coalesce(run.run_id, '')::text AS linked_run_id,
       coalesce(run.status, '')::text AS linked_run_status,
       coalesce(run.cancellation_requested, false)::boolean AS linked_run_cancellation_requested
FROM agent_runtime_inputs input
LEFT JOIN agent_local_run_inputs link
  ON link.context_key = input.context_key
 AND link.input_id = input.input_id
 AND link.relation = 'initial'
LEFT JOIN agent_local_runs run
  ON run.run_id = link.run_id
 AND run.context_key = link.context_key
WHERE input.context_key = sqlc.arg(context_key)::text
  AND input.source_message_id = sqlc.arg(message_id)::text
  AND input.source_kind = 'inbox'
ORDER BY input.input_sequence, input.input_id;

-- name: GetActiveRunningRunForInboxSteer :one
-- Finds the active running Run in context_key matching inbox_id, reporting
-- whether actor_id is authorized to steer it and whether its external taint
-- boundary permits steering.
SELECT run.run_id,
       agent_actor_can_steer_run(
           sqlc.arg(tenant_id)::text,
           run.context_key,
           run.run_id,
           sqlc.arg(actor_id)::text
       )::boolean AS actor_allowed,
       (
           agent_context_active_external_taint(run.context_key) IS NULL
           OR (
               run.external_taint IS NOT NULL
               AND (run.external_taint->>'tainted')::boolean IS TRUE
               AND (
                   agent_context_active_external_taint(run.context_key)->>'link_id' IS NULL
                   OR run.external_taint->>'link_id' = agent_context_active_external_taint(run.context_key)->>'link_id'
               )
           )
       )::boolean AS taint_compatible
FROM agent_local_runs run
WHERE run.context_key = sqlc.arg(context_key)::text
  AND run.status = 'running'
  AND NOT run.cancellation_requested
  AND agent_local_run_matches_inbox(run.run_id, sqlc.arg(inbox_id)::text)
  AND NOT EXISTS (
      SELECT 1
      FROM routine_runs ext_run
      WHERE ext_run.tenant_id = sqlc.arg(tenant_id)::text
        AND ext_run.results_to_mode IN ('external_channel', 'linear_issue')
        AND (
            ext_run.run_session_id = run.run_id
            OR EXISTS (
                SELECT 1
                FROM agent_local_run_inputs rel
                JOIN agent_runtime_inputs inp
                  ON inp.context_key = rel.context_key
                 AND inp.input_id = rel.input_id
                WHERE rel.run_id = run.run_id
                  AND (
                      ext_run.message_id = inp.source_message_id
                      OR (
                          jsonb_typeof(inp.payload->'invocationMessageIds') = 'array'
                          AND ext_run.message_id IS NOT NULL
                          AND (inp.payload->'invocationMessageIds') ? ext_run.message_id
                      )
                      OR EXISTS (
                          SELECT 1
                          FROM routine_run_messages rrm
                          WHERE rrm.routine_run_id = ext_run.id
                            AND rrm.tenant_id = ext_run.tenant_id
                            AND (
                                rrm.message_id = inp.source_message_id
                                OR (
                                    jsonb_typeof(inp.payload->'invocationMessageIds') = 'array'
                                    AND (inp.payload->'invocationMessageIds') ? rrm.message_id
                                )
                            )
                      )
                  )
            )
        )
  )
LIMIT 1;

-- name: PromoteQueuedInboxInputToSteer :execrows
WITH updated_payload AS (
    SELECT jsonb_set(
        payload,
        '{acceptedNotification,messages,0,deliveryMode}',
        '"steer"'::jsonb,
        true
    ) AS payload
    FROM agent_runtime_inputs
    WHERE context_key = sqlc.arg(context_key)::text
      AND input_id = sqlc.arg(input_id)::text
      AND status = 'handled'
      AND jsonb_typeof(payload->'acceptedNotification'->'messages') = 'array'
      AND jsonb_array_length(payload->'acceptedNotification'->'messages') = 1
      AND payload->'acceptedNotification'->'messages'->0->>'messageKind' = 'conversation'
      AND COALESCE((payload->'acceptedNotification'->'messages'->0->>'externalTrigger')::boolean, false) = false
      AND COALESCE((payload->'acceptedNotification'->'messages'->0->>'externalNonOwner')::boolean, false) = false
)
UPDATE agent_runtime_inputs input
SET status = 'steering',
    local_run_id = NULL,
    steer_group_id = sqlc.arg(steer_group_id)::text,
    selection_result = jsonb_strip_nulls(jsonb_build_object(
        'selected', 'trusted_inbox_notification',
        'target_run_id', sqlc.arg(target_run_id)::text,
        'steer_actor_id', sqlc.arg(steer_actor_id)::text
    )),
    payload = updated_payload.payload,
    payload_hash = sha256(convert_to(updated_payload.payload::text, 'UTF8')),
    updated_at = clock_timestamp()
FROM updated_payload
WHERE input.context_key = sqlc.arg(context_key)::text
  AND input.input_id = sqlc.arg(input_id)::text
  AND input.status = 'handled';

-- name: MarkQueuedInboxInputCanceled :execrows
UPDATE agent_runtime_inputs
SET local_run_id = NULL,
    selection_result = '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb,
    updated_at = clock_timestamp()
WHERE context_key = sqlc.arg(context_key)::text
  AND input_id = sqlc.arg(input_id)::text
  AND status = 'handled';

-- name: CountAgentLocalRunInputs :one
SELECT count(*)::bigint
FROM agent_local_run_inputs
WHERE run_id = sqlc.arg(run_id)::text;

-- name: CancelEmptyQueuedAgentLocalRunSilently :execrows
UPDATE agent_local_runs
SET status = 'canceled',
    terminal = sqlc.arg(terminal)::jsonb,
    status_room_id = NULL,
    queue_ahead = NULL,
    finished_at = clock_timestamp(),
    updated_at = clock_timestamp()
WHERE run_id = sqlc.arg(run_id)::text
  AND context_key = sqlc.arg(context_key)::text
  AND status = 'queued';

-- name: InsertRoomAgentMessageCancellation :exec
INSERT INTO room_agent_message_cancellations(tenant_id, room_id, agent_actor_id, message_id)
VALUES (sqlc.arg(tenant_id)::text, sqlc.arg(room_id)::text, sqlc.arg(agent_actor_id)::text, sqlc.arg(message_id)::text)
ON CONFLICT DO NOTHING;

-- name: SetMessageDeliveryModeSteer :exec
UPDATE messages
SET delivery_mode = 'steer'
WHERE id = sqlc.arg(message_id)::text
  AND room_id = sqlc.arg(room_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND message_kind = 'conversation'
  AND NOT external_trigger
  AND NOT external_non_owner
  AND delivery_mode <> 'steer';

-- name: PublishAgentInboxWake :exec
SELECT publish_teamhub_realtime_wake('agent-inbox:all', sqlc.arg(kind)::text, sqlc.arg(context_key)::text, 0, 0);

-- name: PublishRoomRunStatusInvalidation :exec
SELECT publish_teamhub_realtime_wake('tenant:' || sqlc.arg(tenant_id)::text, 'invalidate.room-run-status', sqlc.arg(room_id)::text, 0, 0);

-- name: ListRunningRoomOpenActivitiesForTenantAccount :many
-- Currently open (started, not finished, and not superseded by a queued
-- yield/reclaim, stopped, or waiting_background boundary without post-boundary
-- progress) activity.started events for eligible running Meta Runs and visible
-- running background Tasks whose parent Room is authorized for account_id and
-- in room_ids. Enforces the exact same account membership, participation,
-- active agent membership epoch, /btw ownership, live room/status_room, and
-- active agent registration predicates as ListRunningRoomIDsForTenantAccount.
-- Bounds per-run event scans via backward PK index scans (LIMIT 32 candidates,
-- LIMIT 8 open rows per run) so busy runs never materialize unbounded history.
WITH caller AS MATERIALIZED (
  SELECT a.id, a.tenant_id
  FROM actors a
  WHERE a.account_id = sqlc.arg(account_id)::text
    AND a.tenant_id = sqlc.arg(tenant_id)::text
    AND a.kind = 'human'
),
caller_memberships AS MATERIALIZED (
  SELECT m.room_id, m.tenant_id, m.membership_epoch_id
  FROM caller
  JOIN active_room_members m
    ON m.actor_id = caller.id
),
allowed_room_ids AS MATERIALIZED (
  SELECT coalesce(array_agg(m.room_id), '{}'::text[]) AS ids
  FROM caller_memberships m
  WHERE m.room_id = ANY(sqlc.arg(room_ids)::text[])
),
caller_left_rooms AS MATERIALIZED (
  SELECT state.room_id
  FROM caller
  JOIN caller_memberships m ON true
  JOIN room_member_states state
    ON state.room_id = m.room_id
   AND state.actor_id = caller.id
   AND state.participation_epoch_id = m.membership_epoch_id
  WHERE state.left_at IS NOT NULL
),
running_meta_runs AS MATERIALIZED (
  SELECT run.run_id,
         run.status_room_id,
         context.room_id,
         context.tenant_id,
         context.agent_actor_id,
         context.membership_epoch_id
  FROM agent_local_runs run
  CROSS JOIN allowed_room_ids
  JOIN LATERAL (
    SELECT c.room_id, c.tenant_id, c.agent_actor_id, c.membership_epoch_id
    FROM agent_execution_contexts c
    WHERE c.context_key = run.context_key
      AND c.context_kind = 'meta'
      AND c.tenant_id = sqlc.arg(tenant_id)::text
    LIMIT 1
  ) context ON true
  WHERE run.status = 'running'
    AND run.status_room_id IS NOT NULL
    AND context.room_id = ANY(allowed_room_ids.ids)
    AND NOT agent_local_run_replied(run.run_id)
),
eligible_meta_runs AS MATERIALIZED (
  SELECT run.run_id,
         room.id::text AS room_id
  FROM running_meta_runs run
  JOIN caller ON caller.tenant_id = run.tenant_id
  JOIN active_room_members agent_member
    ON agent_member.room_id = run.room_id
   AND agent_member.actor_id = run.agent_actor_id
   AND agent_member.membership_epoch_id = run.membership_epoch_id
  JOIN LATERAL (
    SELECT r.id, r.parent_room_id
    FROM rooms r
    WHERE r.id = run.room_id
      AND r.tenant_id = run.tenant_id
      AND r.deleted_at IS NULL
      AND r.deletion_started_at IS NULL
      AND (r.side_chat_kind <> 'btw' OR r.owner_human_actor_id = caller.id)
    LIMIT 1
  ) room ON true
  JOIN LATERAL (
    SELECT r.id, r.parent_room_id
    FROM rooms r
    WHERE r.id = run.status_room_id
      AND r.tenant_id = run.tenant_id
      AND r.deleted_at IS NULL
      AND r.deletion_started_at IS NULL
    LIMIT 1
  ) status_room ON true
  WHERE NOT EXISTS (
    SELECT 1
    FROM caller_left_rooms left_room
    WHERE left_room.room_id = CASE
      WHEN room.parent_room_id IS NOT NULL
       AND EXISTS (
         SELECT 1
         FROM rooms parent_room
         WHERE parent_room.id = room.parent_room_id
           AND parent_room.deleted_at IS NULL
       )
      THEN room.parent_room_id
      ELSE room.id
    END
  )
  AND (
    status_room.id = room.id
    OR NOT EXISTS (
      SELECT 1
      FROM caller_left_rooms left_room
      WHERE left_room.room_id = CASE
        WHEN status_room.parent_room_id IS NOT NULL
         AND EXISTS (
           SELECT 1
           FROM rooms parent_room
           WHERE parent_room.id = status_room.parent_room_id
             AND parent_room.deleted_at IS NULL
         )
        THEN status_room.parent_room_id
        ELSE status_room.id
      END
    )
  )
),
eligible_task_runs AS MATERIALIZED (
  SELECT alter_ego_run.run_id,
         room.id::text AS room_id
  FROM work_items item
  JOIN caller ON caller.tenant_id = item.tenant_id
  CROSS JOIN allowed_room_ids
  JOIN LATERAL (
    SELECT g.result_agent_actor_id
    FROM task_execution_generations g
    WHERE g.task_id = item.id
      AND g.tenant_id = item.tenant_id
      AND g.generation = item.task_execution_generation
    LIMIT 1
  ) generation ON true
  JOIN LATERAL (
    SELECT reg.actor_id
    FROM agent_registrations reg
    WHERE reg.actor_id = generation.result_agent_actor_id
      AND reg.tenant_id = item.tenant_id
      AND reg.status = 'active'
    LIMIT 1
  ) registration ON true
  JOIN LATERAL (
    SELECT c.context_key
    FROM agent_execution_contexts c
    WHERE c.tenant_id = item.tenant_id
      AND c.context_kind = 'alter_ego'
      AND c.agent_actor_id = generation.result_agent_actor_id
      AND c.task_id = item.id
    LIMIT 1
  ) alter_ego_context ON true
  JOIN LATERAL (
    SELECT r.run_id
    FROM agent_local_runs r
    WHERE r.context_key = alter_ego_context.context_key
      AND r.status = 'running'
    ORDER BY r.created_at DESC, r.run_id DESC
    LIMIT 4
  ) alter_ego_run ON true
  CROSS JOIN LATERAL (
    SELECT origin.room_id
    FROM work_item_room_links origin
    WHERE origin.work_item_id = item.id
      AND origin.tenant_id = item.tenant_id
      AND origin.link_type = 'origin'
    UNION
    SELECT live.home_room_id AS room_id
    FROM voice_live_tasks live
    WHERE live.work_item_id = item.id
  ) task_link
  JOIN LATERAL (
    SELECT r.id, r.parent_room_id
    FROM rooms r
    WHERE r.id = task_link.room_id
      AND r.tenant_id = item.tenant_id
      AND r.deleted_at IS NULL
      AND r.deletion_started_at IS NULL
    LIMIT 1
  ) task_room ON true
  JOIN LATERAL (
    SELECT r.id, r.parent_room_id
    FROM rooms r
    WHERE r.id = COALESCE(task_room.parent_room_id, task_room.id)
      AND r.tenant_id = item.tenant_id
      AND r.deleted_at IS NULL
      AND r.deletion_started_at IS NULL
      AND (r.side_chat_kind <> 'btw' OR r.owner_human_actor_id = caller.id)
    LIMIT 1
  ) room ON true
  WHERE item.tenant_id = sqlc.arg(tenant_id)::text
    AND item.kind = 'task'
    AND item.archived_at IS NULL
    AND NOT item.quiet
    AND item.task_execution_generation IS NOT NULL
    AND item.task_execution_status = 'running'
    AND room.id = ANY(allowed_room_ids.ids)
    AND NOT EXISTS (
      SELECT 1
      FROM caller_left_rooms left_room
      WHERE left_room.room_id = CASE
        WHEN task_room.parent_room_id IS NOT NULL
         AND EXISTS (
           SELECT 1
           FROM rooms parent_room
           WHERE parent_room.id = task_room.parent_room_id
             AND parent_room.deleted_at IS NULL
         )
        THEN task_room.parent_room_id
        ELSE task_room.id
      END
    )
    AND NOT EXISTS (
      SELECT 1
      FROM caller_left_rooms left_room
      WHERE left_room.room_id = CASE
        WHEN room.parent_room_id IS NOT NULL
         AND EXISTS (
           SELECT 1
           FROM rooms parent_room
           WHERE parent_room.id = room.parent_room_id
             AND parent_room.deleted_at IS NULL
         )
        THEN room.parent_room_id
        ELSE room.id
      END
    )
),
active_runs AS (
  SELECT DISTINCT run_id, room_id
  FROM (
    SELECT run_id, room_id FROM eligible_meta_runs
    UNION ALL
    SELECT run_id, room_id FROM eligible_task_runs
  ) combined
)
SELECT run.room_id,
       run.run_id,
       started.event_ordinal,
       started.created_at,
       started.payload
FROM active_runs run
LEFT JOIN LATERAL (
  SELECT e.event_ordinal, e.payload->>'status' AS status
  FROM agent_runtime_status_events e
  WHERE e.local_run_id = run.run_id
    AND e.event_type = 'status.changed'
  ORDER BY e.event_ordinal DESC
  LIMIT 1
) latest_status ON true
CROSS JOIN LATERAL (
  SELECT recent.event_ordinal,
         recent.created_at,
         recent.payload
  FROM (
    SELECT e.event_ordinal,
           e.activity_id,
           e.created_at,
           e.payload
    FROM agent_runtime_status_events e
    WHERE e.local_run_id = run.run_id
      AND e.event_type = 'activity.started'
      AND e.activity_id IS NOT NULL
    ORDER BY e.event_ordinal DESC
    LIMIT 32
  ) recent
  WHERE NOT EXISTS (
    SELECT 1
    FROM agent_runtime_status_events finished
    WHERE finished.local_run_id = run.run_id
      AND finished.activity_id = recent.activity_id
      AND finished.event_type = 'activity.finished'
      AND finished.event_ordinal > recent.event_ordinal
  )
  AND NOT EXISTS (
    SELECT 1
    FROM agent_runtime_status_events boundary
    WHERE boundary.local_run_id = run.run_id
      AND boundary.event_ordinal > recent.event_ordinal
      AND boundary.event_type = 'status.changed'
      AND boundary.payload->>'status' IN ('queued', 'stopped')
  )
  AND (
    coalesce(latest_status.status, '') <> 'waiting_background'
    OR recent.event_ordinal > latest_status.event_ordinal
  )
  ORDER BY recent.event_ordinal DESC
  LIMIT 8
) started
WHERE coalesce(latest_status.status, '') <> 'stopped'
  AND NOT (
    coalesce(latest_status.status, '') IN ('queued', 'waiting_background')
    AND NOT EXISTS (
      SELECT 1
      FROM agent_runtime_status_events progress
      WHERE progress.local_run_id = run.run_id
        AND progress.event_ordinal > latest_status.event_ordinal
        AND progress.event_type IN ('activity.started', 'plan.updated', 'presentation.output_created')
    )
  )
ORDER BY run.room_id, started.created_at DESC, run.run_id DESC, started.event_ordinal DESC;
