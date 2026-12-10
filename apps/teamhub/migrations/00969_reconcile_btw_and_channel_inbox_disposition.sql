-- +goose Up
-- Reconcile agent_inbox_message_disposition after importing upstream
-- 00967_room_channel_kind.sql so channel-room implicit mentions coexist with
-- fork group-room mention routing (00901) and BTW stealth side-chat semantics
-- (00966).
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.agent_inbox_message_disposition(p_tenant text, p_agent text, p_context text, p_inbox text, p_message text) RETURNS TABLE(disposition text, mentioned boolean)
    LANGUAGE sql STABLE
    AS $$
 SELECT CASE
   WHEN message.canceled
     OR message.message_kind<>'conversation' AND (message.message_kind<>'agent_runtime' OR NOT message.mentioned)
     OR runtime.request->>'context_key' IS DISTINCT FROM p_context AND runtime.id IS NOT NULL
     THEN 'ignore'
   WHEN runtime.request->>'kind'='native_question' THEN 'runtime_response'
   WHEN message.author_kind='agent' AND message.author_actor_id=p_agent THEN 'skip'
   WHEN message.mentioned THEN 'notify'
   WHEN registration.receives_all_messages AND NOT message.in_thread
     AND message.author_kind<>'agent'
     AND NOT message.mentions_other_agent
     AND NOT (message.message_kind='conversation' AND message.author_kind='human'
       AND message.card_context_message_id IS NOT NULL) THEN 'notify'
   ELSE 'skip' END,
  message.mentioned
 FROM (
  SELECT message.id,message.author_actor_id,message.message_kind,message.card_context_message_id,author.kind AS author_kind,
   coalesce(p_agent=ANY(message.mentioned_actor_ids),false)
   OR (message.message_kind='conversation' AND message.card_context_message_id IS NULL
    AND EXISTS(
     SELECT 1
     FROM rooms room
     JOIN rooms parent_or_self ON parent_or_self.id=coalesce(room.parent_room_id,room.id)
     LEFT JOIN rooms direct ON direct.id=coalesce(parent_or_self.side_chat_of_room_id,parent_or_self.id)
     WHERE room.id=message.room_id
       AND (
         (
           parent_or_self.side_chat_kind<>'btw'
           AND (
             (direct.direct_agent_actor_id=p_agent AND direct.direct_human_actor_id=message.author_actor_id)
             OR (direct.channel_agent_actor_id=p_agent AND direct.channel_human_actor_id=message.author_actor_id)
           )
         )
         OR (
           parent_or_self.side_chat_of_room_id IS NOT NULL
           AND parent_or_self.side_chat_kind='btw'
           AND parent_or_self.owner_human_actor_id=message.author_actor_id
           AND EXISTS (
             SELECT 1
             FROM active_room_members agent_member
             WHERE agent_member.room_id=parent_or_self.id
               AND agent_member.tenant_id=parent_or_self.tenant_id
               AND agent_member.actor_id=p_agent
           )
         )
       )
    )) AS mentioned,
   message.mentioned_actor_ids<>'{}'
    AND EXISTS(SELECT 1 FROM actors target
     WHERE target.tenant_id=message.tenant_id AND target.id=ANY(message.mentioned_actor_ids)
      AND target.kind='agent' AND target.id<>p_agent) AS mentions_other_agent,
   EXISTS(SELECT 1 FROM room_agent_message_cancellations cancellation WHERE cancellation.agent_actor_id=p_agent
     AND cancellation.message_id=message.id) AS canceled,
   EXISTS(SELECT 1 FROM rooms thread WHERE thread.id=message.room_id AND thread.parent_room_id IS NOT NULL) AS in_thread
  FROM messages message JOIN actors author ON author.id=message.author_actor_id AND author.tenant_id=message.tenant_id
  WHERE message.id=p_message AND message.tenant_id=p_tenant
    AND NOT starts_with(coalesce(p_inbox,''),'meta:') AND NOT starts_with(coalesce(p_inbox,''),'taskmeta:')
 ) message
 LEFT JOIN LATERAL (SELECT decision.id,decision.request->'runtime' AS request FROM decisions decision
  WHERE decision.message_id=message.card_context_message_id AND decision.request ? 'runtime'
    AND message.message_kind='agent_runtime') runtime ON true
 LEFT JOIN agent_registrations registration ON registration.actor_id=p_agent AND registration.tenant_id=p_tenant
 UNION ALL
 SELECT CASE WHEN EXISTS(SELECT 1 FROM agent_execution_contexts context
   WHERE context.context_key=p_context AND context.context_kind='alter_ego') THEN 'notify' ELSE 'skip' END,
  agent_inbox_directly_mentions(message.segments,p_agent)
 FROM task_meta_messages message
 WHERE starts_with(p_inbox,'meta:') AND message.id=p_message AND message.tenant_id=p_tenant
 UNION ALL
 SELECT CASE WHEN EXISTS(SELECT 1 FROM voice_live_tasks task
   JOIN voice_sessions voice ON voice.room_id=task.room_id AND voice.created_by_actor_id=task.owner_actor_id
   JOIN agent_execution_contexts context ON context.context_key=p_context AND context.context_kind='meta'
    AND context.tenant_id=voice.tenant_id AND context.agent_actor_id=voice.live_agent_actor_id
   WHERE task.work_item_id=message.task_id AND voice.purpose='chat_live'
    AND voice.status IN ('provisioning','connected','reconnecting') AND voice.live_lease_until>now()
    AND (context.room_id=voice.room_id OR context.room_id=task.home_room_id))
   THEN 'ignore' ELSE 'notify' END,
  agent_inbox_directly_mentions(message.segments,p_agent)
 FROM task_meta_callback_messages message
 WHERE starts_with(p_inbox,'taskmeta:') AND message.id=p_message AND message.tenant_id=p_tenant;
$$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.agent_inbox_message_disposition(p_tenant text, p_agent text, p_context text, p_inbox text, p_message text) RETURNS TABLE(disposition text, mentioned boolean)
    LANGUAGE sql STABLE
    AS $$
 SELECT CASE
   WHEN message.canceled
     OR message.message_kind<>'conversation' AND (message.message_kind<>'agent_runtime' OR NOT message.mentioned)
     OR runtime.request->>'context_key' IS DISTINCT FROM p_context AND runtime.id IS NOT NULL
     THEN 'ignore'
   WHEN runtime.request->>'kind'='native_question' THEN 'runtime_response'
   WHEN message.author_kind='agent' AND message.author_actor_id=p_agent THEN 'skip'
   WHEN message.mentioned THEN 'notify'
   WHEN registration.receives_all_messages AND NOT message.in_thread
     AND NOT (message.message_kind='conversation' AND message.author_kind='human'
       AND message.card_context_message_id IS NOT NULL) THEN 'notify'
   ELSE 'skip' END,
  message.mentioned
 FROM (
  SELECT message.id,message.author_actor_id,message.message_kind,message.card_context_message_id,author.kind AS author_kind,
   coalesce(p_agent=ANY(message.mentioned_actor_ids),false)
   OR (message.message_kind='conversation' AND message.card_context_message_id IS NULL
    AND EXISTS(SELECT 1 FROM rooms room JOIN rooms owner_room ON owner_room.id=coalesce(room.parent_room_id,room.id)
     WHERE room.id=message.room_id
      AND ((owner_room.direct_agent_actor_id=p_agent AND owner_room.direct_human_actor_id=message.author_actor_id)
        OR (owner_room.channel_agent_actor_id=p_agent AND owner_room.channel_human_actor_id=message.author_actor_id)))) AS mentioned,
   EXISTS(SELECT 1 FROM room_agent_message_cancellations cancellation WHERE cancellation.agent_actor_id=p_agent
     AND cancellation.message_id=message.id) AS canceled,
   EXISTS(SELECT 1 FROM rooms thread WHERE thread.id=message.room_id AND thread.parent_room_id IS NOT NULL) AS in_thread
  FROM messages message JOIN actors author ON author.id=message.author_actor_id AND author.tenant_id=message.tenant_id
  WHERE message.id=p_message AND message.tenant_id=p_tenant
    AND NOT starts_with(coalesce(p_inbox,''),'meta:') AND NOT starts_with(coalesce(p_inbox,''),'taskmeta:')
 ) message
 LEFT JOIN LATERAL (SELECT decision.id,decision.request->'runtime' AS request FROM decisions decision
  WHERE decision.message_id=message.card_context_message_id AND decision.request ? 'runtime'
    AND message.message_kind='agent_runtime') runtime ON true
 LEFT JOIN agent_registrations registration ON registration.actor_id=p_agent AND registration.tenant_id=p_tenant
 UNION ALL
 SELECT CASE WHEN EXISTS(SELECT 1 FROM agent_execution_contexts context
   WHERE context.context_key=p_context AND context.context_kind='alter_ego') THEN 'notify' ELSE 'skip' END,
  agent_inbox_directly_mentions(message.segments,p_agent)
 FROM task_meta_messages message
 WHERE starts_with(p_inbox,'meta:') AND message.id=p_message AND message.tenant_id=p_tenant
 UNION ALL
 SELECT CASE WHEN EXISTS(SELECT 1 FROM voice_live_tasks task
   JOIN voice_sessions voice ON voice.room_id=task.room_id AND voice.created_by_actor_id=task.owner_actor_id
   JOIN agent_execution_contexts context ON context.context_key=p_context AND context.context_kind='meta'
    AND context.tenant_id=voice.tenant_id AND context.agent_actor_id=voice.live_agent_actor_id
   WHERE task.work_item_id=message.task_id AND voice.purpose='chat_live'
    AND voice.status IN ('provisioning','connected','reconnecting') AND voice.live_lease_until>now()
    AND (context.room_id=voice.room_id OR context.room_id=task.home_room_id))
   THEN 'ignore' ELSE 'notify' END,
  agent_inbox_directly_mentions(message.segments,p_agent)
 FROM task_meta_callback_messages message
 WHERE starts_with(p_inbox,'taskmeta:') AND message.id=p_message AND message.tenant_id=p_tenant;
$$;
-- +goose StatementEnd
