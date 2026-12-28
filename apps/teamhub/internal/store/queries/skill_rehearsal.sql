-- name: ListSkillRehearsalSources :many
-- Return references only. Opening a source goes through the normal Message read.
-- Probe up to 12 recent Runs per Context to establish a strict top-200 cutoff,
-- expand only overflowing Contexts down to that cutoff, check distinct Room
-- authority once, and look up deduplicated Message IDs by PK so the SRF
-- cardinality estimate cannot trigger a table scan on messages.
WITH agent_contexts AS MATERIALIZED (
    SELECT ctx.context_key
    FROM agent_execution_contexts ctx
    WHERE ctx.tenant_id = sqlc.arg(tenant_id)::text
      AND ctx.agent_actor_id = sqlc.arg(agent_id)::text
      AND EXISTS (
          SELECT 1
          FROM active_room_members member
          WHERE member.actor_id = sqlc.arg(actor_id)::text
            AND member.tenant_id = sqlc.arg(tenant_id)::text
      )
), probe AS MATERIALIZED (
    SELECT run.run_id, run.context_key, run.status_room_id, run.created_at, run.status, run.rn
    FROM agent_contexts ctx
    CROSS JOIN LATERAL (
        SELECT r.run_id, r.context_key, r.status_room_id, r.created_at, r.status,
               row_number() OVER () AS rn
        FROM (
            SELECT run.run_id, run.context_key, run.status_room_id, run.created_at, run.status
            FROM agent_local_runs run
            WHERE run.context_key = ctx.context_key
              AND run.status_room_id IS NOT NULL
              AND run.external_taint IS NULL
              AND run.status IN ('succeeded', 'failed', 'canceled')
            ORDER BY run.created_at DESC, run.run_id DESC
            LIMIT 12
        ) r
    ) run
), cutoff AS MATERIALIZED (
    SELECT p.created_at, p.run_id
    FROM probe p
    ORDER BY p.created_at DESC, p.run_id DESC
    OFFSET 199 LIMIT 1
), overflow_contexts AS (
    SELECT p.context_key, p.created_at AS last_created_at, p.run_id AS last_run_id
    FROM probe p
    LEFT JOIN cutoff c ON true
    WHERE p.rn = 12
      AND (c.run_id IS NULL OR (p.created_at, p.run_id) > (c.created_at, c.run_id))
), recent AS MATERIALIZED (
    SELECT run_id, context_key, status_room_id, created_at, status
    FROM (
        SELECT p.run_id, p.context_key, p.status_room_id, p.created_at, p.status
        FROM probe p
        UNION ALL
        SELECT extra.run_id, extra.context_key, extra.status_room_id, extra.created_at, extra.status
        FROM overflow_contexts ov
        LEFT JOIN cutoff c ON true
        CROSS JOIN LATERAL (
            SELECT run.run_id, run.context_key, run.status_room_id, run.created_at, run.status
            FROM agent_local_runs run
            WHERE run.context_key = ov.context_key
              AND run.status_room_id IS NOT NULL
              AND run.external_taint IS NULL
              AND run.status IN ('succeeded', 'failed', 'canceled')
              AND (run.created_at, run.run_id) < (ov.last_created_at, ov.last_run_id)
              AND (c.run_id IS NULL OR (run.created_at, run.run_id) > (c.created_at, c.run_id))
            ORDER BY run.created_at DESC, run.run_id DESC
            LIMIT 188
        ) extra
    ) combined
    ORDER BY created_at DESC, run_id DESC
    LIMIT 200
), eligible_rooms AS MATERIALIZED (
    SELECT r.id, r.name
    FROM (SELECT DISTINCT status_room_id FROM recent) dr
    JOIN rooms r
      ON r.id = dr.status_room_id
     AND r.tenant_id = sqlc.arg(tenant_id)::text
    JOIN active_room_members member
      ON member.room_id = CASE
            WHEN r.parent_room_id IS NOT NULL
             AND EXISTS (SELECT 1 FROM rooms p WHERE p.id = r.parent_room_id AND p.deleted_at IS NULL)
            THEN r.parent_room_id
            ELSE r.id
          END
     AND member.actor_id = sqlc.arg(actor_id)::text
    WHERE r.deleted_at IS NULL
      AND r.deletion_started_at IS NULL
      AND r.archived_at IS NULL
      AND (r.side_chat_kind <> 'btw' OR r.owner_human_actor_id = sqlc.arg(actor_id)::text)
      AND NOT EXISTS (
          SELECT 1
          FROM room_member_states state
          WHERE state.room_id = member.room_id
            AND state.actor_id = member.actor_id
            AND state.participation_epoch_id = member.membership_epoch_id
            AND state.left_at IS NOT NULL
      )
), eligible_runs AS (
    SELECT recent.run_id, recent.context_key, recent.created_at, recent.status,
           er.id AS room_id, er.name AS room_name
    FROM recent
    JOIN eligible_rooms er ON er.id = recent.status_room_id
    ORDER BY recent.created_at DESC, recent.run_id DESC
)
SELECT er.run_id, er.created_at, er.status, er.room_id, er.room_name, msg.message_id
FROM eligible_runs er
CROSS JOIN LATERAL (
    SELECT DISTINCT m.id AS message_id
    FROM (
        SELECT DISTINCT raw_msg.message_id
        FROM agent_local_run_inputs rel
        JOIN agent_runtime_inputs inp
          ON inp.context_key = rel.context_key
         AND inp.input_id = rel.input_id
         AND inp.source_kind = 'inbox'
        CROSS JOIN LATERAL jsonb_array_elements_text(
            jsonb_build_array(inp.source_message_id) ||
            CASE WHEN jsonb_typeof(inp.payload->'invocationMessageIds') = 'array'
                 THEN inp.payload->'invocationMessageIds' ELSE '[]'::jsonb END
        ) AS raw_msg(message_id)
        WHERE rel.run_id = er.run_id
          AND rel.context_key = er.context_key
          AND raw_msg.message_id IS NOT NULL
    ) cand
    CROSS JOIN LATERAL (
        SELECT m.id
        FROM messages m
        WHERE m.id = cand.message_id
          AND m.room_id = er.room_id
          AND m.tenant_id = sqlc.arg(tenant_id)::text
          AND m.author_actor_id = sqlc.arg(actor_id)::text
          AND m.message_kind = 'conversation'
          AND m.card_context_message_id IS NULL
          AND NOT m.external_trigger
          AND NOT m.external_non_owner
        LIMIT 1
    ) m
    ORDER BY m.id
) msg
ORDER BY er.created_at DESC, er.run_id DESC, msg.message_id
LIMIT 50;
