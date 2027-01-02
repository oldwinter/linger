-- name: GetAgentSendMessageThreadRoom :one
SELECT thread_room.id AS room_id,
       thread_room.parent_room_id::text AS parent_room_id,
       thread_room.tenant_id,
       actor.id AS agent_id,
       actor.kind AS agent_kind,
       actor.display_name AS agent_display_name,
       actor.account_id AS agent_account_id,
       actor.handle AS agent_handle,
       actor.created_at AS agent_created_at
FROM rooms thread_room
JOIN rooms parent_room
  ON parent_room.id=thread_room.parent_room_id
 AND parent_room.tenant_id=thread_room.tenant_id
 AND parent_room.parent_room_id IS NULL
 AND parent_room.deleted_at IS NULL
 AND parent_room.deletion_started_at IS NULL
JOIN room_members membership
  ON membership.room_id=parent_room.id
 AND membership.tenant_id=thread_room.tenant_id
JOIN actors actor
  ON actor.id=membership.actor_id
 AND actor.tenant_id=thread_room.tenant_id
JOIN agent_registrations registration
  ON registration.actor_id=actor.id
 AND registration.tenant_id=actor.tenant_id
 AND registration.status='active'
WHERE thread_room.id=sqlc.arg(thread_id)::text
  AND thread_room.tenant_id=sqlc.arg(tenant_id)::text
  AND thread_room.parent_room_id IS NOT NULL
  AND thread_room.deletion_started_at IS NULL
  AND thread_room.deleted_at IS NULL
  AND membership.actor_id=sqlc.arg(agent_actor_id)::text
  AND actor.kind='agent'
  AND room_actor_participating(parent_room.id, membership.actor_id)
  AND (
      parent_room.side_chat_kind <> 'btw'
      OR registration.agent_type <> 'anotherme'
      OR parent_room.owner_human_actor_id = registration.represented_human_actor_id
  )
  AND (
      registration.agent_type <> 'anotherme'
      OR (
          registration.represented_human_actor_id IS NOT NULL
          AND EXISTS (
              SELECT 1
              FROM active_room_members owner_member
              WHERE owner_member.room_id=parent_room.id
                AND owner_member.tenant_id=thread_room.tenant_id
                AND owner_member.actor_id=registration.represented_human_actor_id
          )
          AND room_actor_participating(parent_room.id, registration.represented_human_actor_id)
      )
  )
  AND (
      registration.visibility_scope <> 'sponsor'
      OR COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) IS NULL
      OR room_actor_participating(
          parent_room.id,
          COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)
      )
  )
  AND (
      EXISTS (
          SELECT 1
          FROM messages root
          WHERE root.id=thread_room.root_message_id
            AND root.room_id=thread_room.parent_room_id
            AND root.tenant_id=thread_room.tenant_id
            AND root.author_actor_id=membership.actor_id
            AND NOT EXISTS (
              SELECT 1 FROM agent_runtime_inputs withdrawn
              WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=root.id
                AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
                AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
            )
      ) OR EXISTS (
          SELECT 1
          FROM room_member_states opened
          WHERE opened.room_id=thread_room.id
            AND opened.actor_id=membership.actor_id
            AND opened.thread_opened_at IS NOT NULL
      ) OR EXISTS (
          SELECT 1
          FROM messages thread_msg
          WHERE thread_msg.room_id=thread_room.id
            AND thread_msg.tenant_id=thread_room.tenant_id
            AND thread_msg.message_kind='conversation'
            AND thread_msg.room_seq IS NOT NULL
            AND (thread_msg.author_actor_id=membership.actor_id OR (thread_msg.mentioned_actor_ids<>'{}' AND membership.actor_id=ANY(thread_msg.mentioned_actor_ids)))
            AND NOT EXISTS (
              SELECT 1 FROM agent_runtime_inputs withdrawn
              WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=thread_msg.id
                AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
                AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
            )
      )
  )
FOR SHARE OF thread_room,membership;

-- name: GetAgentSendMessageReplayMessage :one
SELECT message.id
FROM messages message
WHERE message.id=sqlc.arg(message_id)::text
  AND message.tenant_id=sqlc.arg(tenant_id)::text
  AND message.room_id=sqlc.arg(room_id)::text
  AND message.author_actor_id=sqlc.arg(agent_actor_id)::text;

-- Serializes same-Run duplicate checks for one Inbox without touching Room row locks.
-- name: LockAgentRunMessageDedup :exec
SELECT pg_advisory_xact_lock(
    hashtextextended('agent-run-message-dedup|' || sqlc.arg(run_id)::text || '|' || sqlc.arg(room_id)::text, 0)
);

-- Lists visible conversation Messages already committed by this Run in this Inbox,
-- together with referenced Document Version metadata so attachment-differentiated
-- Messages do not collide.
-- name: ListRunVisibleMessagesForDedup :many
SELECT m.id,
       m.body,
       m.segments,
       coalesce(m.card_title, '')::text AS card_title,
       coalesce(m.card_kind, '')::text AS card_kind,
       coalesce(m.reply_to_message_id, '')::text AS reply_to_message_id,
       coalesce((
           SELECT jsonb_agg(jsonb_build_object(
               'document_id', dv.document_id,
               'version_id', dv.id,
               'filename', dv.filename,
               'media_type', dv.media_type,
               'sha256', dv.sha256,
               'size_bytes', dv.size_bytes
           ))
           FROM (
               SELECT DISTINCT dv.id, dv.document_id, dv.filename, dv.media_type, dv.sha256, dv.size_bytes
               FROM document_versions dv
               WHERE dv.tenant_id = m.tenant_id
                 AND (
                     dv.id IN (
                         SELECT att->>'document_version_id'
                         FROM jsonb_array_elements(m.attachments) AS att
                         WHERE att->>'document_version_id' IS NOT NULL
                     )
                     OR dv.id IN (
                         SELECT coalesce(d.current_version_id, d.native_import_source_version_id)
                         FROM jsonb_array_elements(m.segments) AS seg
                         JOIN documents d
                           ON d.id = seg->>'document_id'
                          AND d.tenant_id = m.tenant_id
                         WHERE seg->>'type' = 'document'
                           AND coalesce(d.current_version_id, d.native_import_source_version_id) IS NOT NULL
                     )
                 )
           ) dv
       ), '[]'::jsonb)::jsonb AS resource_versions
FROM messages m
WHERE m.local_run_id = sqlc.arg(local_run_id)::text
  AND m.tenant_id = sqlc.arg(tenant_id)::text
  AND m.room_id = sqlc.arg(room_id)::text
  AND m.author_actor_id = sqlc.arg(author_actor_id)::text
  AND m.message_kind = 'conversation'
  AND NOT EXISTS (
      SELECT 1
      FROM message_cards mc
      WHERE mc.message_id = m.id
  )
ORDER BY m.created_at, m.id;

-- Lists undelivered presentation sequence bubbles already queued by this Run in this Room.
-- name: ListRunPendingPresentationItemsForDedup :many
SELECT seq.id AS sequence_id,
       item.content,
       coalesce(seq.reply_to_message_id, '')::text AS reply_to_message_id
FROM agent_presentation_sequences seq
JOIN agent_presentation_sequence_items item
  ON item.sequence_id = seq.id
WHERE seq.local_run_id = sqlc.arg(local_run_id)::text
  AND seq.tenant_id = sqlc.arg(tenant_id)::text
  AND seq.room_id = sqlc.arg(room_id)::text
  AND seq.agent_actor_id = sqlc.arg(author_actor_id)::text
  AND seq.status IN ('pending', 'delivering')
  AND item.delivered_at IS NULL
ORDER BY seq.created_at, seq.id, item.position;
