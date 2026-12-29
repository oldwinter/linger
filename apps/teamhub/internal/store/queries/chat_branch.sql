-- name: ReadChatBranch :many
-- Recheck both memberships and the anchor in the same snapshot as the text.
-- Agent claims can only read the common prefix, never either continuation.
WITH origin AS (
  SELECT sc.id AS branch_id, sc.name AS title, main.id AS main_id, main.tenant_id,
         main.direct_human_actor_id AS human_id, main.direct_agent_actor_id AS agent_id,
         anchor.room_seq AS fork_seq
  FROM rooms sc
  JOIN rooms main ON main.id=sc.side_chat_of_room_id AND main.tenant_id=sc.tenant_id
  JOIN actors owner ON owner.id=main.direct_human_actor_id AND owner.tenant_id=main.tenant_id
  JOIN agent_registrations agent ON agent.actor_id=main.direct_agent_actor_id
    AND agent.tenant_id=main.tenant_id AND agent.status='active'
  JOIN messages anchor ON anchor.id=sc.forked_from_message_id AND anchor.room_id=main.id
    AND anchor.message_kind='conversation' AND anchor.tenant_id=main.tenant_id
    AND anchor.room_seq IS NOT NULL AND anchor.card_context_message_id IS NULL
    AND anchor.author_actor_id IN (owner.id, agent.actor_id)
    AND NOT EXISTS (
      SELECT 1 FROM agent_runtime_inputs withdrawn
      WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=anchor.id
        AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
        AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
    )
  WHERE sc.id=sqlc.arg(branch_id)::text AND sc.side_chat_kind='standard'
    AND sc.owner_human_actor_id=owner.id
    AND sc.deleted_at IS NULL AND sc.deletion_started_at IS NULL
    AND main.deleted_at IS NULL AND main.deletion_started_at IS NULL AND main.archived_at IS NULL
    AND (
      (sqlc.arg(account_id)::text <> '' AND owner.account_id=sqlc.arg(account_id)::text
       AND main.id=sqlc.arg(parent_id)::text)
      OR (sqlc.arg(account_id)::text = '' AND sc.memory_excluded
          AND agent.actor_id=sqlc.arg(agent_id)::text AND main.tenant_id=sqlc.arg(tenant_id)::text)
    )
    AND room_actor_participating(main.id, owner.id)
    AND room_actor_participating(sc.id, owner.id)
    AND room_actor_participating(main.id, agent.actor_id)
    AND room_actor_participating(sc.id, agent.actor_id)
    AND (SELECT count(*) FROM active_room_members arm
      WHERE arm.room_id IN (sc.id, main.id)
        AND arm.actor_id IN (owner.id, agent.actor_id) AND arm.tenant_id=main.tenant_id) = 4
), parts AS (
  SELECT o.*, 'context'::text AS route, o.main_id AS room_id, 0::bigint AS low_seq, o.fork_seq AS high_seq, 20 AS page_size FROM origin o
  UNION ALL
  SELECT o.*, 'main'::text, o.main_id, o.fork_seq, NULL, 40 FROM origin o WHERE sqlc.arg(account_id)::text <> ''
  UNION ALL
  SELECT o.*, 'branch'::text, o.branch_id, 0, NULL, 40 FROM origin o WHERE sqlc.arg(account_id)::text <> ''
)
SELECT o.tenant_id, o.title, o.route::text AS route, msg.id, msg.created_at,
       (msg.author_actor_id=o.human_id)::boolean AS is_human, msg.segments,
       (msg.card_title IS NOT NULL OR msg.card_context_message_id IS NOT NULL
        OR EXISTS (SELECT 1 FROM message_cards card WHERE card.message_id=msg.id))::boolean AS is_card
FROM parts o
CROSS JOIN LATERAL (
  SELECT m.id, m.room_seq, m.author_actor_id, m.created_at, m.segments, m.card_title, m.card_context_message_id
  FROM room_events ev
  JOIN messages m ON m.room_id=ev.room_id AND m.id=ev.resource_id AND m.room_seq=ev.room_seq
  WHERE ev.room_id=o.room_id AND ev.event_type='message.created'
    AND m.tenant_id=o.tenant_id AND m.message_kind='conversation'
    AND m.card_context_message_id IS NULL
    AND m.author_actor_id IN (o.human_id, o.agent_id)
    AND ev.room_seq>o.low_seq AND ev.room_seq<=coalesce(o.high_seq, 9223372036854775807::bigint)
    AND NOT EXISTS (
      SELECT 1 FROM agent_runtime_inputs withdrawn
      WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
        AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
        AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
    )
  ORDER BY ev.room_seq DESC
  LIMIT o.page_size
) msg
ORDER BY o.route, msg.room_seq;
