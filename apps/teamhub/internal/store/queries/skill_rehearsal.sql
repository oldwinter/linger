-- name: ListSkillRehearsalSources :many
-- Return references only. Opening a source goes through the normal Message read.
-- Adaptively probe recent Runs per Context in two index-bounded stages with
-- explicit (created_at DESC, run_id DESC) row numbering so single-context skew
-- and high-context fan-out both stay strictly equivalent to global top-200
-- without scanning unrelated Runs, then verify distinct Room authority once
-- and hydrate deduplicated Message IDs by PK.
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
), probe1_cfg AS MATERIALIZED (
    SELECT GREATEST(1, LEAST(200, (200 + count(*) - 1) / GREATEST(count(*), 1)))::int AS k1
    FROM agent_contexts
), probe1 AS MATERIALIZED (
    SELECT run.run_id, run.context_key, run.status_room_id, run.created_at, run.status, run.rn
    FROM agent_contexts ctx
    CROSS JOIN probe1_cfg cfg
    CROSS JOIN LATERAL (
        SELECT r.run_id, r.context_key, r.status_room_id, r.created_at, r.status,
               row_number() OVER (ORDER BY r.created_at DESC, r.run_id DESC) AS rn
        FROM (
            SELECT run.run_id, run.context_key, run.status_room_id, run.created_at, run.status
            FROM agent_local_runs run
            WHERE run.context_key = ctx.context_key
              AND run.status_room_id IS NOT NULL
              AND run.external_taint IS NULL
              AND run.status IN ('succeeded', 'failed', 'canceled')
            ORDER BY run.created_at DESC, run.run_id DESC
            LIMIT cfg.k1
        ) r
    ) run
), cutoff1 AS MATERIALIZED (
    SELECT p.created_at, p.run_id
    FROM probe1 p
    ORDER BY p.created_at DESC, p.run_id DESC
    OFFSET 199 LIMIT 1
), overflow1 AS MATERIALIZED (
    SELECT p.context_key,
           p.created_at AS last_created_at,
           p.run_id AS last_run_id,
           COALESCE(c.created_at, '-infinity'::timestamptz) AS floor_created_at,
           COALESCE(c.run_id, ''::text) AS floor_run_id
    FROM probe1 p
    CROSS JOIN probe1_cfg cfg
    LEFT JOIN cutoff1 c ON true
    WHERE p.rn = cfg.k1
      AND cfg.k1 < 200
      AND (c.run_id IS NULL OR (p.created_at, p.run_id) > (c.created_at, c.run_id))
), probe2_cfg AS MATERIALIZED (
    SELECT GREATEST(1, LEAST(200 - cfg.k1, (200 + count(ov.context_key) - 1) / GREATEST(count(ov.context_key), 1)))::int AS k2
    FROM probe1_cfg cfg
    LEFT JOIN overflow1 ov ON true
    GROUP BY cfg.k1
), probe2 AS MATERIALIZED (
    SELECT extra.run_id, extra.context_key, extra.status_room_id, extra.created_at, extra.status, extra.rn
    FROM overflow1 ov
    CROSS JOIN probe2_cfg cfg2
    CROSS JOIN LATERAL (
        SELECT r.run_id, r.context_key, r.status_room_id, r.created_at, r.status,
               row_number() OVER (ORDER BY r.created_at DESC, r.run_id DESC) AS rn
        FROM (
            SELECT run.run_id, run.context_key, run.status_room_id, run.created_at, run.status
            FROM agent_local_runs run
            WHERE run.context_key = ov.context_key
              AND run.status_room_id IS NOT NULL
              AND run.external_taint IS NULL
              AND run.status IN ('succeeded', 'failed', 'canceled')
              AND (run.created_at, run.run_id) < (ov.last_created_at, ov.last_run_id)
              AND (run.created_at, run.run_id) > (ov.floor_created_at, ov.floor_run_id)
            ORDER BY run.created_at DESC, run.run_id DESC
            LIMIT cfg2.k2
        ) r
    ) extra
), cutoff2 AS MATERIALIZED (
    SELECT u.created_at, u.run_id
    FROM (
        SELECT created_at, run_id FROM probe1
        UNION ALL
        SELECT created_at, run_id FROM probe2
    ) u
    ORDER BY u.created_at DESC, u.run_id DESC
    OFFSET 199 LIMIT 1
), overflow2 AS (
    SELECT p.context_key,
           p.created_at AS last_created_at,
           p.run_id AS last_run_id,
           COALESCE(c.created_at, '-infinity'::timestamptz) AS floor_created_at,
           COALESCE(c.run_id, ''::text) AS floor_run_id
    FROM probe2 p
    CROSS JOIN probe1_cfg cfg1
    CROSS JOIN probe2_cfg cfg2
    LEFT JOIN cutoff2 c ON true
    WHERE p.rn = cfg2.k2
      AND (cfg1.k1 + cfg2.k2) < 200
      AND (c.run_id IS NULL OR (p.created_at, p.run_id) > (c.created_at, c.run_id))
), recent AS MATERIALIZED (
    SELECT run_id, context_key, status_room_id, created_at, status
    FROM (
        SELECT p.run_id, p.context_key, p.status_room_id, p.created_at, p.status
        FROM probe1 p
        UNION ALL
        SELECT p2.run_id, p2.context_key, p2.status_room_id, p2.created_at, p2.status
        FROM probe2 p2
        UNION ALL
        SELECT extra.run_id, extra.context_key, extra.status_room_id, extra.created_at, extra.status
        FROM overflow2 ov
        CROSS JOIN probe1_cfg cfg1
        CROSS JOIN probe2_cfg cfg2
        CROSS JOIN LATERAL (
            SELECT run.run_id, run.context_key, run.status_room_id, run.created_at, run.status
            FROM agent_local_runs run
            WHERE run.context_key = ov.context_key
              AND run.status_room_id IS NOT NULL
              AND run.external_taint IS NULL
              AND run.status IN ('succeeded', 'failed', 'canceled')
              AND (run.created_at, run.run_id) < (ov.last_created_at, ov.last_run_id)
              AND (run.created_at, run.run_id) > (ov.floor_created_at, ov.floor_run_id)
            ORDER BY run.created_at DESC, run.run_id DESC
            LIMIT GREATEST(0, 200 - cfg1.k1 - cfg2.k2)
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
        SELECT raw_msg.message_id,
               BOOL_OR(
                   raw_msg.message_id = inp.source_message_id
                   AND (inp.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
               ) AS has_non_canceled_inbox_input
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
        GROUP BY raw_msg.message_id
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
          AND CASE
                WHEN cand.has_non_canceled_inbox_input THEN true
                ELSE NOT EXISTS (
                    SELECT 1 FROM agent_runtime_inputs withdrawn
                    WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
                      AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
                      AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
                )
              END
        LIMIT 1
    ) m
    ORDER BY m.id
) msg
ORDER BY er.created_at DESC, er.run_id DESC, msg.message_id
LIMIT 50;
