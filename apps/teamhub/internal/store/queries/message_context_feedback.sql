-- name: ListMessageContextsForCreate :many
SELECT message.id AS context_message_id,message.body,message.segments,message.created_at,
       author.id AS author_actor_id,author.tenant_id AS author_tenant_id,
       author.kind AS author_kind,author.display_name AS author_display_name,
       author.account_id AS author_account_id,author.handle AS author_handle,
       author.created_at AS author_created_at
FROM messages message
JOIN actors author
  ON author.id=message.author_actor_id AND author.tenant_id=message.tenant_id
WHERE message.tenant_id=sqlc.arg(tenant_id)::text
  AND message.room_id=sqlc.arg(room_id)::text
  AND message.id=ANY(sqlc.arg(context_message_ids)::text[])
  AND message.message_kind NOT IN ('room_notice','agent_runtime','task_terminal_notice')
  AND NOT EXISTS (
      SELECT 1 FROM agent_runtime_inputs withdrawn
      WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=message.id
        AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
  )
ORDER BY array_position(sqlc.arg(context_message_ids)::text[],message.id);

-- name: ListMessageContextsForMessages :many
SELECT message.id AS message_id,(context.ordinality-1)::smallint AS position,
       source.id AS context_message_id,source.message_kind AS context_message_kind,
       source.body,source.segments,source.created_at,
       author.id AS author_actor_id,author.tenant_id AS author_tenant_id,
       author.kind AS author_kind,author.display_name AS author_display_name,
       author.account_id AS author_account_id,author.handle AS author_handle,
       author.created_at AS author_created_at
FROM messages message
CROSS JOIN LATERAL unnest(message.context_message_ids) WITH ORDINALITY context(context_message_id,ordinality)
JOIN messages source
  ON source.id=context.context_message_id
 AND source.tenant_id=message.tenant_id
 AND source.room_id=message.room_id
JOIN actors author
  ON author.id=source.author_actor_id AND author.tenant_id=source.tenant_id
WHERE message.id=ANY(sqlc.arg(message_ids)::text[])
  AND source.message_kind NOT IN ('room_notice','agent_runtime','task_terminal_notice')
  AND NOT EXISTS (
      SELECT 1 FROM agent_runtime_inputs withdrawn
      WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=source.id
        AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
  )
ORDER BY array_position(sqlc.arg(message_ids)::text[],message.id),context.ordinality;

-- name: VisibleReplyTarget :one
SELECT EXISTS (
    SELECT 1 FROM messages m
    WHERE m.id=sqlc.arg(message_id)::text AND m.room_id=sqlc.arg(room_id)::text
      AND m.tenant_id=sqlc.arg(tenant_id)::text AND m.message_kind<>'room_notice'
      AND NOT EXISTS (
          SELECT 1 FROM agent_runtime_inputs withdrawn
          WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
            AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
      )
)::boolean;

-- name: RemoveWithdrawnMessageReferences :exec
-- Serialized with new Messages by the delivery Room lock. Frozen Inbox
-- notifications carry only context IDs. Event replay also has inline previews.
WITH affected AS (
    UPDATE messages m
    SET context_message_ids=array_remove(m.context_message_ids, sqlc.arg(message_id)::text),
        reply_to_message_id=nullif(m.reply_to_message_id, sqlc.arg(message_id)::text)
    WHERE m.tenant_id=sqlc.arg(tenant_id)::text AND m.room_id=sqlc.arg(room_id)::text
      AND (sqlc.arg(message_id)::text=ANY(m.context_message_ids) OR m.reply_to_message_id=sqlc.arg(message_id)::text)
    RETURNING m.id
), events AS (
    UPDATE room_events e
    SET payload=jsonb_set(e.payload,'{message}',
        ((e.payload->'message') - 'context_messages' - 'reply_to_message_id')
        || CASE WHEN e.payload#>>'{message,reply_to_message_id}'<>sqlc.arg(message_id)::text
                THEN jsonb_build_object('reply_to_message_id', e.payload#>>'{message,reply_to_message_id}') ELSE '{}'::jsonb END
        || coalesce((SELECT jsonb_build_object('context_messages',jsonb_agg(item.value ORDER BY item.ord))
            FROM jsonb_array_elements(e.payload#>'{message,context_messages}') WITH ORDINALITY item(value,ord)
            WHERE item.value->>'message_id'<>sqlc.arg(message_id)::text HAVING count(*)>0),'{}'::jsonb))
    WHERE e.event_type='message.created' AND e.room_id=sqlc.arg(room_id)::text
      AND e.tenant_id=sqlc.arg(tenant_id)::text AND e.resource_id IN (SELECT id FROM affected)
), uploads AS (
    -- Only the upload events created in the same transaction as this
    -- Message belong to it. Existing documents referenced by it stay live.
    UPDATE room_events e SET payload='{"kind":"message.hidden"}'::jsonb
    FROM messages m
    JOIN room_events published ON published.room_id=m.room_id AND published.room_seq=m.room_seq
    WHERE m.id=sqlc.arg(message_id)::text AND m.room_id=sqlc.arg(room_id)::text AND m.tenant_id=sqlc.arg(tenant_id)::text
      AND e.room_id=m.room_id AND e.tenant_id=m.tenant_id AND e.actor_id=m.author_actor_id
      AND e.event_type='document.created' AND e.occurred_at=published.occurred_at
      AND m.attachments @> jsonb_build_array(jsonb_build_object('document_id',e.resource_id))
), revised AS (
    SELECT i.context_key,i.input_id,jsonb_set(i.payload,'{acceptedNotification,messages,0,contextMessageIds}',
        (i.payload#>'{acceptedNotification,messages,0,contextMessageIds}') - sqlc.arg(message_id)::text) AS body
    FROM agent_runtime_inputs i
    WHERE i.source_kind='inbox' AND i.source_message_id IN (SELECT id FROM affected)
      AND i.payload#>'{acceptedNotification,messages,0,contextMessageIds}' ? sqlc.arg(message_id)::text
)
UPDATE agent_runtime_inputs i SET payload=revised.body,
       payload_hash=sha256(convert_to(revised.body::text,'UTF8')),updated_at=clock_timestamp()
FROM revised WHERE i.context_key=revised.context_key AND i.input_id=revised.input_id;
