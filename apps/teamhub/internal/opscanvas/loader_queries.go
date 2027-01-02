package opscanvas

// loadRoomsQuery loads visible active Rooms (and depth-1 Threads) in which the
// caller is an actively participating Human with an active enterprise
// membership (if the tenant has enterprise memberships).
const loadRoomsQuery = `
SELECT rm.id,
       rm.name,
       coalesce(rm.side_chat_of_room_id, '')::text AS side_chat_of_room_id,
       coalesce(rm.side_chat_kind, '')::text AS side_chat_kind,
       coalesce(rm.direct_agent_actor_id, '')::text AS direct_agent_actor_id,
       coalesce((
           SELECT link.work_item_id
           FROM work_item_room_links link
           WHERE link.tenant_id = rm.tenant_id AND link.room_id = rm.id
           ORDER BY (link.link_type = 'work') DESC, link.created_at ASC
           LIMIT 1
       ), '')::text AS bound_work_item_id,
       (rm.archived_at IS NOT NULL)::boolean AS archived,
       rm.updated_at
FROM rooms rm
JOIN actors caller
  ON caller.tenant_id = rm.tenant_id
 AND caller.id = $3
 AND caller.account_id = $2
 AND caller.kind = 'human'
JOIN rooms access_room
  ON access_room.id = COALESCE(rm.parent_room_id, rm.id)
 AND access_room.tenant_id = rm.tenant_id
 AND access_room.parent_room_id IS NULL
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
JOIN active_room_members membership
  ON membership.room_id = access_room.id
 AND membership.tenant_id = rm.tenant_id
 AND membership.actor_id = caller.id
WHERE rm.tenant_id = $1
  AND rm.deleted_at IS NULL
  AND rm.deletion_started_at IS NULL
  AND (
      coalesce(rm.side_chat_kind, '') <> 'btw'
      OR rm.owner_human_actor_id = caller.id
  )
  AND (
      coalesce(access_room.side_chat_kind, '') <> 'btw'
      OR access_room.owner_human_actor_id = caller.id
  )
  AND room_actor_participating(access_room.id, caller.id)
  AND NOT EXISTS (
      SELECT 1
      FROM enterprise_memberships em
      WHERE em.tenant_id = caller.tenant_id
        AND em.actor_id = caller.id
        AND em.status <> 'active'
  )
  AND NOT EXISTS (
      SELECT 1
      FROM enterprise_memberships em
      WHERE em.tenant_id = caller.tenant_id
        AND caller.account_id IS NOT NULL
        AND em.account_id = caller.account_id
        AND em.status <> 'active'
  )
ORDER BY rm.updated_at DESC, rm.id ASC
LIMIT $4`

// loadAgentsQuery loads visible active Agents for an active (non-suspended,
// non-offboarded) Human, ensuring room-only private Agents are visible only
// through live non-/btw Rooms where both caller and Agent actively participate.
const loadAgentsQuery = `
SELECT reg.actor_id,
       agent.display_name,
       reg.agent_type,
       coalesce(reg.description, '')::text AS description,
       coalesce(reg.computer_id, '')::text AS computer_id,
       coalesce(comp.display_name, '')::text AS computer_name,
       (coalesce(comp.status, '') = 'online')::boolean AS computer_online,
       coalesce(reg.workspace_grant_id, '')::text AS workspace_grant_id,
       coalesce(comp.workspace_grants, '[]'::jsonb) AS workspace_grants,
       coalesce(reg.local_runtime_type, '')::text AS local_runtime_type,
       coalesce(reg.runtime_model, '')::text AS runtime_model,
       reg.updated_at,
       (
           reg.agent_type IN ('general', 'anotherme')
           AND (
               reg.created_by_actor_id = caller.id
               OR reg.user_artifact_owner_actor_id = caller.id
               OR (reg.agent_type = 'anotherme' AND reg.represented_human_actor_id = caller.id)
               OR (reg.agent_type = 'general' AND reg.visibility_scope = 'workspace')
           )
       )::boolean AS authorized_owner
FROM agent_registrations reg
JOIN actors agent
  ON agent.id = reg.actor_id
 AND agent.tenant_id = reg.tenant_id
JOIN actors caller
  ON caller.tenant_id = reg.tenant_id
 AND caller.id = $3
 AND caller.account_id = $2
 AND caller.kind = 'human'
LEFT JOIN runtime_local_computers comp
  ON comp.computer_id = reg.computer_id
 AND comp.status <> 'removed'
WHERE reg.tenant_id = $1
  AND reg.status = 'active'
  AND NOT EXISTS (
      SELECT 1
      FROM enterprise_memberships em
      WHERE em.tenant_id = caller.tenant_id
        AND em.actor_id = caller.id
        AND em.status <> 'active'
  )
  AND NOT EXISTS (
      SELECT 1
      FROM enterprise_memberships em
      WHERE em.tenant_id = caller.tenant_id
        AND caller.account_id IS NOT NULL
        AND em.account_id = caller.account_id
        AND em.status <> 'active'
  )
  AND (
      reg.visibility_scope = 'workspace'
      OR reg.created_by_actor_id = caller.id
      OR (reg.agent_type = 'anotherme' AND reg.represented_human_actor_id = caller.id)
      OR EXISTS (
          SELECT 1
          FROM active_room_members caller_membership
          JOIN rooms shared_room
            ON shared_room.id = caller_membership.room_id
           AND shared_room.tenant_id = reg.tenant_id
           AND shared_room.parent_room_id IS NULL
           AND shared_room.deleted_at IS NULL
           AND shared_room.deletion_started_at IS NULL
           AND (
               coalesce(shared_room.side_chat_kind, '') <> 'btw'
               OR shared_room.owner_human_actor_id = caller.id
           )
          JOIN active_room_members agent_membership
            ON agent_membership.room_id = shared_room.id
           AND agent_membership.tenant_id = reg.tenant_id
           AND agent_membership.actor_id = reg.actor_id
          WHERE caller_membership.actor_id = caller.id
            AND caller_membership.tenant_id = reg.tenant_id
            AND room_actor_participating(shared_room.id, caller.id)
            AND room_actor_participating(shared_room.id, reg.actor_id)
            AND (
                reg.agent_type <> 'anotherme'
                OR reg.represented_human_actor_id IS NULL
                OR room_actor_participating(shared_room.id, reg.represented_human_actor_id)
            )
      )
  )
ORDER BY reg.created_at ASC, reg.actor_id ASC
LIMIT $4`

// nodeSucceededAgentQuery relies on agent_local_runs_check (running and queued
// runs have finished_at IS NULL; terminal runs have finished_at IS NOT NULL)
// so each branch hits its partial index instead of scanning agent_local_runs.
const nodeSucceededAgentQuery = `
WITH agent_contexts AS MATERIALIZED (
    SELECT ctx.context_key
    FROM agent_execution_contexts ctx
    WHERE ctx.tenant_id = $1
      AND ctx.agent_actor_id = $2
),
agent_active_runs AS MATERIALIZED (
    SELECT 1
    FROM agent_contexts ctx
    JOIN agent_local_runs run
      ON run.context_key = ctx.context_key
     AND run.status = 'running'
    UNION ALL
    SELECT 1
    FROM agent_contexts ctx
    JOIN agent_local_runs run
      ON run.context_key = ctx.context_key
     AND run.status = 'queued'
)
SELECT EXISTS (SELECT 1 FROM agent_active_runs)::boolean,
       CASE
           WHEN EXISTS (SELECT 1 FROM agent_active_runs) THEN ''::text
           ELSE coalesce((
               SELECT fin.status
               FROM agent_contexts ctx
               CROSS JOIN LATERAL (
                   SELECT run.run_id,
                          run.status,
                          run.finished_at
                   FROM agent_local_runs run
                   WHERE run.context_key = ctx.context_key
                     AND run.finished_at IS NOT NULL
                   ORDER BY run.finished_at DESC, run.run_id DESC
                   LIMIT 1
               ) fin
               ORDER BY fin.finished_at DESC, fin.run_id DESC
               LIMIT 1
           ), '')::text
       END`

// latestSettledAgentRunQuery splits active (running/queued) and finished runs
// across their partial indexes and probes agent_execution_contexts via primary
// key so every stage avoids sequential scans.
const latestSettledAgentRunQuery = `
WITH agent_contexts AS MATERIALIZED (
    SELECT ctx.context_key,
           ctx.room_id,
           ctx.task_id
    FROM agent_execution_contexts ctx
    WHERE ctx.tenant_id = $1
      AND ctx.agent_actor_id = $2
),
active_runs AS MATERIALIZED (
    SELECT run.run_id,
           run.context_key,
           run.status,
           run.status_room_id,
           coalesce(run.finished_at, run.updated_at, run.created_at) AS sort_at
    FROM agent_local_runs run
    WHERE run.status = 'running'
    UNION ALL
    SELECT run.run_id,
           run.context_key,
           run.status,
           run.status_room_id,
           coalesce(run.finished_at, run.updated_at, run.created_at) AS sort_at
    FROM agent_local_runs run
    WHERE run.status = 'queued'
),
agent_active_runs AS MATERIALIZED (
    SELECT run.run_id,
           run.context_key,
           coalesce(NULLIF(run.status_room_id, ''), NULLIF(ctx.room_id, ''), '')::text AS room_id,
           coalesce(ctx.task_id, '')::text AS task_id,
           run.status,
           run.sort_at
    FROM active_runs run
    JOIN agent_contexts ctx ON ctx.context_key = run.context_key
),
latest AS MATERIALIZED (
    SELECT run_id, context_key, room_id, task_id, status
    FROM (
        SELECT run_id, context_key, room_id, task_id, status, sort_at
        FROM agent_active_runs
        UNION ALL
        SELECT fin.run_id,
               ctx.context_key,
               coalesce(NULLIF(fin.status_room_id, ''), NULLIF(ctx.room_id, ''), '')::text AS room_id,
               coalesce(ctx.task_id, '')::text AS task_id,
               fin.status,
               fin.finished_at AS sort_at
        FROM agent_contexts ctx
        CROSS JOIN LATERAL (
            SELECT run.run_id,
                   run.status_room_id,
                   run.status,
                   run.finished_at
            FROM agent_local_runs run
            WHERE run.context_key = ctx.context_key
              AND run.finished_at IS NOT NULL
            ORDER BY run.finished_at DESC, run.run_id DESC
            LIMIT 1
        ) fin
    ) candidates
    ORDER BY sort_at DESC, run_id DESC
    LIMIT 1
)
SELECT coalesce((SELECT run_id FROM latest), '')::text,
       coalesce((SELECT room_id FROM latest), '')::text,
       coalesce((SELECT task_id FROM latest), '')::text,
       coalesce((SELECT status FROM latest), '')::text,
       EXISTS (SELECT 1 FROM agent_active_runs)::boolean,
       CASE
           WHEN coalesce((SELECT room_id FROM latest), '') = '' THEN false
           ELSE (
               EXISTS (
                   SELECT 1
                   FROM agent_active_runs ar
                   WHERE ar.room_id = (SELECT room_id FROM latest)
               )
               OR EXISTS (
                   SELECT 1
                   FROM active_runs run
                   JOIN LATERAL (
                       SELECT 1
                       FROM agent_execution_contexts ctx
                       WHERE ctx.context_key = run.context_key
                         AND ctx.tenant_id = $1
                         AND coalesce(NULLIF(run.status_room_id, ''), NULLIF(ctx.room_id, ''), '') = (SELECT room_id FROM latest)
                       LIMIT 1
                   ) matched ON true
                   WHERE run.status_room_id IS NULL
                      OR run.status_room_id = ''
                      OR run.status_room_id = (SELECT room_id FROM latest)
               )
           )
       END,
       coalesce((
           SELECT array_agg(src.source_message_id ORDER BY src.source_message_id)
           FROM (
               SELECT inp.source_message_id
               FROM agent_runtime_inputs inp
               WHERE inp.context_key = (SELECT context_key FROM latest)
                 AND inp.local_run_id = (SELECT run_id FROM latest)
                 AND inp.source_message_id IS NOT NULL
                 AND inp.source_message_id <> ''
               UNION
               SELECT inp.source_message_id
               FROM agent_local_run_inputs link
               JOIN agent_runtime_inputs inp
                 ON inp.context_key = link.context_key
                AND inp.input_id = link.input_id
               WHERE link.run_id = (SELECT run_id FROM latest)
                 AND link.context_key = (SELECT context_key FROM latest)
                 AND inp.source_message_id IS NOT NULL
                 AND inp.source_message_id <> ''
           ) src
       ), '{}'::text[])`

// countLiveRunningOnRoomQuery drives from the running partial index and probes
// agent_execution_contexts by primary key (context_key is unique, so LIMIT 1
// preserves exact cardinality while preventing a hash join full scan).
const countLiveRunningOnRoomQuery = `
SELECT count(*)::bigint
FROM agent_local_runs run
JOIN LATERAL (
    SELECT 1
    FROM agent_execution_contexts ctx
    WHERE ctx.context_key = run.context_key
      AND ctx.tenant_id = $1
      AND coalesce(NULLIF(run.status_room_id, ''), NULLIF(ctx.room_id, ''), '') = $2
    LIMIT 1
) matched ON true
WHERE run.status = 'running'
  AND (run.status_room_id IS NULL OR run.status_room_id = '' OR run.status_room_id = $2)`

// countLiveRunningOnAgentQuery counts running executions for one agent using
// the running partial index and the (tenant_id, agent_actor_id) index on
// agent_execution_contexts.
const countLiveRunningOnAgentQuery = `
SELECT count(*)::bigint
FROM agent_local_runs run
JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
WHERE ctx.tenant_id = $1
  AND ctx.agent_actor_id = $2
  AND run.status = 'running'`

// loadRecentRunsQuery splits active (running/queued) runs, directly indexed
// per-kind contexts (partitioned per agent_execution_contexts_identity_check),
// empty-identifier authorized-agent fallbacks, and status_room_id overrides
// across partial and composite indexes. OFFSET 0 fences the per-agent LATERAL
// context lookups so PostgreSQL keeps probing the per-kind partial indexes
// rather than pulling them up into a sequential scan on
// agent_execution_contexts.
func loadRecentRunsQuery() string {
	taskVis := taskVisibilitySQL("wi", "$4", "$6")
	return `
WITH target_agents AS MATERIALIZED (
    SELECT DISTINCT actor_id
    FROM unnest($2::text[]) AS a(actor_id)
),
visible_meta_contexts AS MATERIALIZED (
    SELECT context.context_key,
           context.agent_actor_id,
           context.room_id,
           context.task_id
    FROM target_agents agt
    CROSS JOIN LATERAL (
        SELECT ctx.context_key,
               ctx.agent_actor_id,
               ctx.room_id,
               ctx.task_id
        FROM agent_execution_contexts ctx
        WHERE ctx.context_kind = 'meta'
          AND ctx.agent_actor_id = agt.actor_id
          AND ctx.room_id IS NOT NULL
          AND ctx.room_id <> ''
          AND ctx.room_id = ANY($3::text[])
          AND ctx.tenant_id = $1
        OFFSET 0
    ) context
),
direct_finished_contexts AS MATERIALIZED (
    SELECT context_key, agent_actor_id, room_id, task_id, 'meta'::text AS branch_kind
    FROM visible_meta_contexts
    UNION ALL
    SELECT context.context_key,
           context.agent_actor_id,
           context.room_id,
           context.task_id,
           'empty_meta'::text AS branch_kind
    FROM target_agents agt
    CROSS JOIN LATERAL (
        SELECT ctx.context_key,
               ctx.agent_actor_id,
               ctx.room_id,
               ctx.task_id
        FROM agent_execution_contexts ctx
        WHERE ctx.context_kind = 'meta'
          AND ctx.agent_actor_id = agt.actor_id
          AND ctx.room_id IS NOT NULL
          AND ctx.room_id = ''
          AND ctx.tenant_id = $1
        OFFSET 0
    ) context
    WHERE agt.actor_id = ANY($6::text[])
    UNION ALL
    SELECT context.context_key,
           context.agent_actor_id,
           context.room_id,
           context.task_id,
           'document'::text AS branch_kind
    FROM target_agents agt
    CROSS JOIN LATERAL (
        SELECT ctx.context_key,
               ctx.agent_actor_id,
               ctx.room_id,
               ctx.task_id
        FROM agent_execution_contexts ctx
        WHERE ctx.context_kind = 'document'
          AND ctx.agent_actor_id = agt.actor_id
          AND ctx.tenant_id = $1
        OFFSET 0
    ) context
    WHERE agt.actor_id = ANY($6::text[])
    UNION ALL
    SELECT context.context_key,
           context.agent_actor_id,
           context.room_id,
           context.task_id,
           'alter_ego'::text AS branch_kind
    FROM target_agents agt
    CROSS JOIN LATERAL (
        SELECT ctx.context_key,
               ctx.agent_actor_id,
               ctx.room_id,
               ctx.task_id
        FROM agent_execution_contexts ctx
        WHERE ctx.context_kind = 'alter_ego'
          AND ctx.agent_actor_id = agt.actor_id
          AND ctx.tenant_id = $1
        OFFSET 0
    ) context
),
direct_finished_runs AS MATERIALIZED (
    SELECT run.run_id,
           context.agent_actor_id,
           coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '')::text AS effective_room_id,
           coalesce(context.task_id, '')::text AS task_id,
           run.status,
           coalesce(run.visibility_title, '')::text AS visibility_title,
           run.terminal,
           run.finished_at AS event_at,
           context.branch_kind
    FROM agent_local_runs run
    JOIN direct_finished_contexts context ON context.context_key = run.context_key
    WHERE run.context_key = ANY(ARRAY(SELECT context_key FROM direct_finished_contexts))
      AND run.finished_at IS NOT NULL
      AND run.finished_at >= $5
      AND (
          (context.branch_kind = 'meta' AND (run.status_room_id IS NULL OR run.status_room_id = '' OR run.status_room_id = ANY($3::text[])))
          OR (context.branch_kind <> 'meta' AND (run.status_room_id IS NULL OR run.status_room_id = ''))
      )
),
active_runs AS MATERIALIZED (
    SELECT run.run_id,
           run.context_key,
           run.status_room_id,
           run.status,
           run.visibility_title,
           run.terminal,
           coalesce(run.finished_at, run.updated_at, run.created_at) AS event_at
    FROM agent_local_runs run
    WHERE run.status = 'running'
      AND (run.status_room_id IS NULL OR run.status_room_id = '' OR run.status_room_id = ANY($3::text[]))
    UNION ALL
    SELECT run.run_id,
           run.context_key,
           run.status_room_id,
           run.status,
           run.visibility_title,
           run.terminal,
           coalesce(run.finished_at, run.updated_at, run.created_at) AS event_at
    FROM agent_local_runs run
    WHERE run.status = 'queued'
      AND (run.status_room_id IS NULL OR run.status_room_id = '' OR run.status_room_id = ANY($3::text[]))
)
SELECT run_id,
       agent_actor_id,
       effective_room_id,
       task_id,
       status,
       visibility_title,
       terminal,
       event_at
FROM (
    SELECT run.run_id,
           context.agent_actor_id,
           coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '')::text AS effective_room_id,
           coalesce(context.task_id, '')::text AS task_id,
           run.status,
           coalesce(run.visibility_title, '')::text AS visibility_title,
           run.terminal,
           run.event_at
    FROM active_runs run
    JOIN LATERAL (
        SELECT ctx.agent_actor_id, ctx.room_id, ctx.task_id
        FROM agent_execution_contexts ctx
        WHERE ctx.context_key = run.context_key
          AND ctx.tenant_id = $1
          AND ctx.agent_actor_id = ANY($2::text[])
        LIMIT 1
    ) context ON true
    WHERE (
        (coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '') <> ''
         AND coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '') = ANY($3::text[]))
        OR (
            coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '') = ''
            AND (
                (coalesce(context.task_id, '') = '' AND context.agent_actor_id = ANY($6::text[]))
                OR (
                    coalesce(context.task_id, '') <> ''
                    AND EXISTS (
                        SELECT 1
                        FROM work_items wi
                        WHERE wi.id = context.task_id
                          AND wi.tenant_id = $1
                          AND wi.archived_at IS NULL
                          AND ` + taskVis + `
                    )
                )
            )
        )
    )
    UNION ALL
    SELECT dfr.run_id,
           dfr.agent_actor_id,
           dfr.effective_room_id,
           dfr.task_id,
           dfr.status,
           dfr.visibility_title,
           dfr.terminal,
           dfr.event_at
    FROM direct_finished_runs dfr
    WHERE dfr.branch_kind <> 'alter_ego'
       OR (dfr.task_id = '' AND dfr.agent_actor_id = ANY($6::text[]))
       OR (
           dfr.task_id <> ''
           AND EXISTS (
               SELECT 1
               FROM work_items wi
               WHERE wi.id = dfr.task_id
                 AND wi.tenant_id = $1
                 AND wi.archived_at IS NULL
                 AND ` + taskVis + `
           )
       )
    UNION ALL
    SELECT run.run_id,
           context.agent_actor_id,
           run.status_room_id::text AS effective_room_id,
           coalesce(context.task_id, '')::text AS task_id,
           run.status,
           coalesce(run.visibility_title, '')::text AS visibility_title,
           run.terminal,
           run.finished_at AS event_at
    FROM (
        SELECT run.run_id,
               run.context_key,
               run.status_room_id,
               run.status,
               coalesce(run.visibility_title, '')::text AS visibility_title,
               run.terminal,
               run.finished_at
        FROM agent_local_runs run
        WHERE run.status_room_id IS NOT NULL
          AND run.status_room_id <> ''
          AND run.status_room_id = ANY($3::text[])
          AND run.finished_at IS NOT NULL
          AND run.finished_at >= $5
          AND NOT EXISTS (
              SELECT 1
              FROM visible_meta_contexts m
              WHERE m.context_key = run.context_key
          )
    ) run
    JOIN LATERAL (
        SELECT ctx.agent_actor_id, ctx.room_id, ctx.task_id
        FROM agent_execution_contexts ctx
        WHERE ctx.context_key = run.context_key
          AND ctx.tenant_id = $1
          AND ctx.agent_actor_id = ANY($2::text[])
        LIMIT 1
    ) context ON true
) combined
ORDER BY event_at DESC, run_id DESC
LIMIT 400`
}
