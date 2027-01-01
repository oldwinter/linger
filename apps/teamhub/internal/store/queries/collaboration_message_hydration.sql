-- name: ListMessagesForRoomAccount :many
WITH caller_access AS MATERIALIZED (
  SELECT r.id AS room_id,
         r.tenant_id,
         room_actor_participating(r.id, caller.id) AS participating,
         (
           SELECT frozen.left_room_seq
           FROM room_member_states frozen
           WHERE frozen.room_id = r.id
             AND frozen.actor_id = caller.id
             AND frozen.participation_epoch_id = membership.membership_epoch_id
             AND frozen.left_at IS NOT NULL
         ) AS frozen_left_room_seq
  FROM rooms r
  JOIN actors caller
    ON caller.tenant_id = r.tenant_id
   AND caller.account_id = sqlc.arg(account_id)::text
   AND caller.kind = 'human'
  JOIN active_room_members membership
    ON membership.actor_id = caller.id
   AND membership.room_id = collaboration_membership_room_id(r.id)
  WHERE r.id = sqlc.arg(room_id)::text
    AND (r.side_chat_kind <> 'btw' OR r.owner_human_actor_id = caller.id)
),
cursor_bound AS MATERIALIZED (
  SELECT created_at, id
  FROM messages
  WHERE sqlc.arg(cursor)::text <> ''
    AND id = sqlc.arg(cursor)::text
    AND room_id = sqlc.arg(room_id)::text
),
message_page AS (
  SELECT m.id, m.tenant_id, m.room_id, m.room_seq, m.author_actor_id, m.body, m.segments,
         m.card_context_message_id, m.message_kind, m.delivery_mode, m.notice, m.card_title, m.card_kind,
         m.created_at,
         m.reply_to_message_id, m.mention_everyone, m.continues, m.runtime_directives, m.cancel_goal
  FROM messages m
  CROSS JOIN caller_access access
  WHERE m.room_id = sqlc.arg(room_id)::text
    AND (m.message_kind NOT IN ('agent_runtime','task_terminal_notice')) IS TRUE
    AND NOT EXISTS (
        SELECT 1 FROM agent_runtime_inputs withdrawn
        WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
          AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
          AND NOT EXISTS (
              SELECT 1 FROM agent_runtime_inputs remaining
              WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id
                AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
          )
    )
    AND (
      access.participating
      OR (
        access.frozen_left_room_seq IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM room_events saved
          WHERE saved.tenant_id = access.tenant_id
            AND saved.room_id = access.room_id
            AND saved.resource_id = m.id
            AND saved.event_type = 'message.created'
            AND saved.room_seq <= access.frozen_left_room_seq
        )
      )
    )
    AND (sqlc.arg(cursor)::text = '' OR (m.created_at, m.id) < (
        SELECT created_at, id FROM cursor_bound
    ))
  ORDER BY m.created_at DESC, m.id DESC
  LIMIT sqlc.arg(page_limit)::int
)
SELECT m.id, m.tenant_id, m.room_id, m.room_seq, m.author_actor_id, m.body, m.segments,
       m.card_context_message_id, m.message_kind, m.delivery_mode, m.notice, m.card_title, m.card_kind,
       m.created_at,
       m.reply_to_message_id, m.mention_everyone, m.continues, m.runtime_directives, m.cancel_goal,
       (card.message_id IS NOT NULL)::boolean AS has_card,
       author.kind AS author_kind,author.display_name AS author_display_name,
       author.account_id AS author_account_id,author.handle AS author_handle,
       author.created_at AS author_created_at
FROM message_page m
JOIN actors author ON author.id=m.author_actor_id AND author.tenant_id=m.tenant_id
LEFT JOIN message_cards card ON card.message_id=m.id
ORDER BY m.created_at, m.id;

-- name: ListRoutineMessageNames :many
-- Routine provenance is projected only into Human Message responses. A
-- one-shot follow-up the replying Agent scheduled for itself carries no label:
-- its created event names that Agent, it is not a template Routine, and its
-- row is cadence 'once' or already gone.
WITH output_runs AS MATERIALIZED (
    SELECT message.id AS message_id,
           message.local_run_id AS run_id,
           message.author_actor_id
    FROM messages message
    WHERE message.room_id=sqlc.arg(room_id)::text
      AND message.id=ANY(sqlc.arg(message_ids)::text[])
      AND message.local_run_id IS NOT NULL
),
source_refs AS MATERIALIZED (
    SELECT output.message_id,
           output.author_actor_id,
           source_ref.id AS source_message_id
    FROM output_runs output
    JOIN agent_local_run_inputs relation
      ON relation.run_id=output.run_id AND relation.relation='initial'
    JOIN agent_runtime_inputs input
      ON input.context_key=relation.context_key
     AND input.input_id=relation.input_id
     AND input.source_kind='inbox'
     AND jsonb_typeof(input.payload->'invocationMessageIds')='array'
    CROSS JOIN LATERAL jsonb_array_elements_text(input.payload->'invocationMessageIds') AS source_ref(id)
),
matched_sources AS MATERIALIZED (
    SELECT ref.message_id,
           ref.author_actor_id,
           source.tenant_id,
           source.room_id,
           source.room_seq
    FROM source_refs ref
    JOIN messages source
      ON source.room_id=sqlc.arg(room_id)::text
     AND source.id=ref.source_message_id
     AND source.message_kind='agent_runtime'
     AND source.mentioned_actor_ids<>'{}'
),
routine_sources AS (
    SELECT source.message_id,
           fired.resource_id AS routine_id,
           fired.room_seq AS fired_seq,
           fired.payload->>'routine_name' AS routine_name
    FROM matched_sources source
    JOIN room_events fired
      ON fired.tenant_id=source.tenant_id
     AND fired.room_id=source.room_id
     AND fired.room_seq=source.room_seq+1
     AND fired.event_type='routine.changed'
     AND fired.payload->>'change_kind'='fired'
    LEFT JOIN room_reminders routine
      ON routine.id=fired.resource_id
     AND routine.tenant_id=fired.tenant_id
     AND routine.room_id=fired.room_id
    WHERE NOT (
      routine.template_routine_key IS NULL
      AND (routine.id IS NULL OR routine.cadence_kind='once')
      AND EXISTS (
        SELECT 1 FROM room_events created
        WHERE created.tenant_id=fired.tenant_id
          AND created.room_id=fired.room_id
          AND created.resource_id=fired.resource_id
          AND created.actor_id=source.author_actor_id
          AND created.room_seq<fired.room_seq
          AND created.event_type='routine.changed'
          AND created.payload->>'change_kind'='created'
      )
    )
)
SELECT message_id::text AS message_id,
       ((array_agg(routine_name ORDER BY fired_seq DESC)
         FILTER (WHERE routine_name IS NOT NULL))[1])::text AS routine_name
FROM routine_sources
GROUP BY message_id
HAVING count(DISTINCT routine_id)=1 AND count(routine_name)>0;
