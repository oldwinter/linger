-- name: ListSkillRehearsalSources :many
-- Return references only. Opening a source goes through the normal Message read.
WITH recent AS (
    SELECT run.run_id, run.context_key, run.status_room_id, run.created_at, run.status
    FROM agent_local_runs run
    JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
    WHERE ctx.agent_actor_id = sqlc.arg(agent_id)::text
      AND ctx.tenant_id = sqlc.arg(tenant_id)::text
      AND run.status_room_id IS NOT NULL AND run.external_taint IS NULL
      AND run.status IN ('succeeded', 'failed', 'canceled')
    ORDER BY run.created_at DESC, run.run_id DESC
    LIMIT 200
), sources AS (
    SELECT recent.run_id, recent.status_room_id, recent.created_at, recent.status,
           jsonb_array_elements_text(
               jsonb_build_array(inp.source_message_id) ||
               CASE WHEN jsonb_typeof(inp.payload->'invocationMessageIds')='array'
                    THEN inp.payload->'invocationMessageIds' ELSE '[]'::jsonb END
           ) AS message_id
    FROM recent
    JOIN agent_local_run_inputs rel ON rel.run_id = recent.run_id AND rel.context_key = recent.context_key
    JOIN agent_runtime_inputs inp ON inp.context_key = rel.context_key AND inp.input_id = rel.input_id
    WHERE inp.source_kind = 'inbox'
)
SELECT DISTINCT src.run_id, src.created_at, src.status, r.id AS room_id,
       r.name AS room_name, m.id AS message_id
FROM sources src
JOIN messages m ON m.room_id = src.status_room_id AND m.id = src.message_id
JOIN rooms r ON r.id = m.room_id AND r.tenant_id = m.tenant_id
JOIN active_room_members member ON member.room_id = collaboration_membership_room_id(r.id)
    AND member.actor_id = m.author_actor_id
WHERE m.tenant_id = sqlc.arg(tenant_id)::text AND m.author_actor_id = sqlc.arg(actor_id)::text
    AND m.message_kind = 'conversation' AND m.card_context_message_id IS NULL
    AND NOT m.external_trigger AND NOT m.external_non_owner
    AND r.deleted_at IS NULL AND r.deletion_started_at IS NULL AND r.archived_at IS NULL
    AND (r.side_chat_kind <> 'btw' OR r.owner_human_actor_id = m.author_actor_id)
    AND room_actor_participating(r.id, m.author_actor_id)
ORDER BY src.created_at DESC, src.run_id DESC, m.id
LIMIT 50;
