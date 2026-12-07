-- +goose Up
-- Lightweight parallel Side Chat support for 1:1 Direct Rooms.
-- Side Chats remain top-level Rooms (parent_room_id IS NULL) so each gets its own
-- meta:<agent_id>:room:<side_chat_id> Execution Context and runs concurrently with
-- the main Direct Room without triggering rooms_direct_pair_key uniqueness conflicts.

ALTER TABLE public.rooms
    ADD COLUMN side_chat_of_room_id text,
    ADD COLUMN forked_from_message_id text,
    ADD COLUMN IF NOT EXISTS archived_at timestamp with time zone,
    ADD COLUMN auto_title boolean NOT NULL DEFAULT false;

ALTER TABLE public.rooms
    ADD CONSTRAINT rooms_side_chat_of_room_fkey
        FOREIGN KEY (side_chat_of_room_id, tenant_id) REFERENCES public.rooms(id, tenant_id),
    ADD CONSTRAINT rooms_side_chat_not_self
        CHECK (side_chat_of_room_id IS NULL OR side_chat_of_room_id <> id),
    ADD CONSTRAINT rooms_side_chat_shape
        CHECK (
            side_chat_of_room_id IS NULL
            OR (
                parent_room_id IS NULL
                AND root_message_id IS NULL
                AND direct_human_actor_id IS NULL
                AND direct_agent_actor_id IS NULL
            )
        ),
    ADD CONSTRAINT rooms_forked_from_message_shape
        CHECK (forked_from_message_id IS NULL OR side_chat_of_room_id IS NOT NULL);

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.enforce_side_chat_parent_direct_room() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF NEW.side_chat_of_room_id IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1
            FROM public.rooms parent
            WHERE parent.id = NEW.side_chat_of_room_id
              AND parent.tenant_id = NEW.tenant_id
              AND parent.direct_human_actor_id IS NOT NULL
              AND parent.direct_agent_actor_id IS NOT NULL
              AND parent.parent_room_id IS NULL
              AND parent.side_chat_of_room_id IS NULL
        ) THEN
            RAISE EXCEPTION 'side_chat_of_room_id must reference a direct room in the same tenant';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
-- +goose StatementEnd

CREATE TRIGGER rooms_enforce_side_chat_parent_direct_room
    BEFORE INSERT OR UPDATE OF side_chat_of_room_id, tenant_id
    ON public.rooms
    FOR EACH ROW
    WHEN (NEW.side_chat_of_room_id IS NOT NULL)
    EXECUTE FUNCTION public.enforce_side_chat_parent_direct_room();

CREATE INDEX rooms_side_chat_of_room_idx
    ON public.rooms USING btree (tenant_id, side_chat_of_room_id, updated_at DESC, id DESC)
    WHERE (side_chat_of_room_id IS NOT NULL AND deleted_at IS NULL);

-- Wake the Direct Room's Agent without an explicit @mention in a Side Chat (and
-- any Thread inside a Side Chat), matching direct chat disposition semantics.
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
   -- An Agent that receives every message hears each unaddressed Human Room or
   -- Task message except a Human's decision result. A message that mentions
   -- other Agent(s) wakes only the Agents it mentions, another Agent's message
   -- wakes only the Agents it mentions, and a Thread wakes only the Agents its
   -- Messages mention.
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
   -- A Human's own words in a direct chat, a Side Chat of it, or a Thread under
   -- either address its Agent whether or not the client wrote the @: an API call
   -- or a forward must wake it and hold it to a reply just as the composer does.
   OR (message.message_kind='conversation' AND message.card_context_message_id IS NULL
    AND EXISTS(
     SELECT 1
     FROM rooms room
     JOIN rooms parent_or_self ON parent_or_self.id=coalesce(room.parent_room_id,room.id)
     JOIN rooms direct ON direct.id=coalesce(parent_or_self.side_chat_of_room_id,parent_or_self.id)
     WHERE room.id=message.room_id
       AND direct.direct_agent_actor_id=p_agent
       AND direct.direct_human_actor_id=message.author_actor_id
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
 -- A Task's alterEgo reads the private stream its coordinating Meta writes.
 SELECT CASE WHEN EXISTS(SELECT 1 FROM agent_execution_contexts context
   WHERE context.context_key=p_context AND context.context_kind='alter_ego') THEN 'notify' ELSE 'skip' END,
  agent_inbox_directly_mentions(message.segments,p_agent)
 FROM task_meta_messages message
 WHERE starts_with(p_inbox,'meta:') AND message.id=p_message AND message.tenant_id=p_tenant
 UNION ALL
 -- A report from a Task a call started is the live voice's to tell while
 -- its owner's call in that Room holds this Meta; it never wakes the Meta as
 -- well. Another user's call leaves it to the Meta.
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
    AND EXISTS(SELECT 1 FROM rooms room JOIN rooms direct ON direct.id=coalesce(room.parent_room_id,room.id)
     WHERE room.id=message.room_id AND direct.direct_agent_actor_id=p_agent
      AND direct.direct_human_actor_id=message.author_actor_id)) AS mentioned,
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

DROP INDEX IF EXISTS public.rooms_side_chat_of_room_idx;
DROP TRIGGER IF EXISTS rooms_enforce_side_chat_parent_direct_room ON public.rooms;
DROP FUNCTION IF EXISTS public.enforce_side_chat_parent_direct_room();

ALTER TABLE public.rooms
    DROP CONSTRAINT IF EXISTS rooms_forked_from_message_shape,
    DROP CONSTRAINT IF EXISTS rooms_side_chat_shape,
    DROP CONSTRAINT IF EXISTS rooms_side_chat_not_self,
    DROP CONSTRAINT IF EXISTS rooms_side_chat_of_room_fkey,
    DROP COLUMN IF EXISTS auto_title,
    DROP COLUMN IF EXISTS archived_at,
    DROP COLUMN IF EXISTS forked_from_message_id,
    DROP COLUMN IF EXISTS side_chat_of_room_id;
