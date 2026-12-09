-- +goose Up
-- Stealth /btw Side Cabin support for both Direct Rooms and Group Rooms.
-- Enforces DB-level owner isolation metadata, memory exclusion across
-- memory_source views, notification muting in mobile push enqueueing, and
-- unmentioned Agent wake routing inside 2-member /btw cabins.

ALTER TABLE public.rooms
    ADD COLUMN IF NOT EXISTS side_chat_kind text NOT NULL DEFAULT 'standard',
    ADD COLUMN IF NOT EXISTS owner_human_actor_id text,
    ADD COLUMN IF NOT EXISTS memory_excluded boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS mute_notifications boolean NOT NULL DEFAULT false;

UPDATE public.rooms sc
SET owner_human_actor_id = parent.direct_human_actor_id
FROM public.rooms parent
WHERE sc.side_chat_of_room_id = parent.id
  AND sc.tenant_id = parent.tenant_id
  AND sc.owner_human_actor_id IS NULL
  AND parent.direct_human_actor_id IS NOT NULL;

ALTER TABLE public.rooms
    DROP CONSTRAINT IF EXISTS rooms_side_chat_kind_check,
    DROP CONSTRAINT IF EXISTS rooms_owner_human_actor_fkey,
    DROP CONSTRAINT IF EXISTS rooms_owner_human_side_chat_check,
    DROP CONSTRAINT IF EXISTS rooms_side_chat_btw_shape;

ALTER TABLE public.rooms
    ADD CONSTRAINT rooms_side_chat_kind_check
        CHECK (side_chat_kind IN ('standard', 'btw')),
    ADD CONSTRAINT rooms_owner_human_actor_fkey
        FOREIGN KEY (owner_human_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id),
    ADD CONSTRAINT rooms_owner_human_side_chat_check
        CHECK (owner_human_actor_id IS NULL OR side_chat_of_room_id IS NOT NULL),
    ADD CONSTRAINT rooms_side_chat_btw_shape
        CHECK (
            side_chat_kind <> 'btw'
            OR (
                side_chat_of_room_id IS NOT NULL
                AND owner_human_actor_id IS NOT NULL
                AND memory_excluded = true
                AND mute_notifications = true
            )
        );

CREATE INDEX IF NOT EXISTS rooms_side_chat_owner_idx
    ON public.rooms USING btree (side_chat_of_room_id, owner_human_actor_id)
    WHERE (side_chat_of_room_id IS NOT NULL AND deleted_at IS NULL);

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.enforce_side_chat_parent_direct_room() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF NEW.side_chat_of_room_id IS NOT NULL THEN
        IF NEW.owner_human_actor_id IS NOT NULL AND NOT EXISTS (
            SELECT 1
            FROM public.actors owner_actor
            WHERE owner_actor.id = NEW.owner_human_actor_id
              AND owner_actor.tenant_id = NEW.tenant_id
              AND owner_actor.kind = 'human'
        ) THEN
            RAISE EXCEPTION 'owner_human_actor_id must reference a human actor in the same tenant';
        END IF;

        IF NEW.side_chat_kind = 'btw' THEN
            IF NOT EXISTS (
                SELECT 1
                FROM public.rooms parent
                WHERE parent.id = NEW.side_chat_of_room_id
                  AND parent.tenant_id = NEW.tenant_id
                  AND parent.parent_room_id IS NULL
                  AND parent.side_chat_of_room_id IS NULL
            ) THEN
                RAISE EXCEPTION 'btw side_chat_of_room_id must reference a top-level room in the same tenant';
            END IF;
        ELSE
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
    END IF;
    RETURN NEW;
END;
$$;
-- +goose StatementEnd

DROP TRIGGER IF EXISTS rooms_enforce_side_chat_parent_direct_room ON public.rooms;
CREATE TRIGGER rooms_enforce_side_chat_parent_direct_room
    BEFORE INSERT OR UPDATE OF side_chat_of_room_id, side_chat_kind, owner_human_actor_id, tenant_id
    ON public.rooms
    FOR EACH ROW
    WHEN (NEW.side_chat_of_room_id IS NOT NULL)
    EXECUTE FUNCTION public.enforce_side_chat_parent_direct_room();

-- Plug Leak 1: exclude memory_excluded rooms from memory_source.subject_rooms.
CREATE OR REPLACE VIEW memory_source.subject_rooms AS
 SELECT subject.agent_management_id,
    subject.agent_actor_id,
    subject.represented_human_actor_id,
    room.tenant_id,
    room.id AS room_id,
    room.name AS room_name,
    room.created_by_actor_id AS room_created_by_actor_id,
    (EXISTS ( SELECT 1
           FROM public.active_room_members member
          WHERE ((member.tenant_id = room.tenant_id) AND (member.room_id = room.id) AND (member.actor_id = subject.agent_actor_id)))) AS agent_is_member,
    (EXISTS ( SELECT 1
           FROM public.active_room_members member
          WHERE ((member.tenant_id = room.tenant_id) AND (member.room_id = room.id) AND (member.actor_id = subject.represented_human_actor_id)))) AS represented_human_is_member
   FROM (memory_source.another_me_subjects subject
     JOIN public.rooms room ON (((room.tenant_id = subject.tenant_id) AND (room.deleted_at IS NULL) AND (NOT room.memory_excluded))))
  WHERE ((NOT (EXISTS ( SELECT 1
           FROM public.rooms parent
          WHERE ((parent.id = room.parent_room_id) AND (parent.tenant_id = room.tenant_id) AND parent.memory_excluded))))
    AND (EXISTS ( SELECT 1
           FROM public.active_room_members member
          WHERE ((member.tenant_id = room.tenant_id) AND (member.room_id = room.id) AND (member.actor_id = ANY (ARRAY[subject.agent_actor_id, subject.represented_human_actor_id]))))));

-- Plug Leak 2: exclude memory_excluded rooms from memory_source.conversation_messages.
CREATE OR REPLACE VIEW memory_source.conversation_messages AS
 SELECT message.id,
    message.tenant_id,
    message.room_id,
    message.author_actor_id,
    author.display_name AS author_display_name,
    author.kind AS author_kind,
    message.message_kind,
    message.body,
    message.created_at
   FROM ((public.messages message
     JOIN public.actors author ON (((author.id = message.author_actor_id) AND (author.tenant_id = message.tenant_id))))
     JOIN public.rooms room ON (((room.id = message.room_id) AND (room.tenant_id = message.tenant_id))))
  WHERE ((message.message_kind = 'conversation'::text)
    AND (NOT room.memory_excluded)
    AND (NOT (EXISTS ( SELECT 1
           FROM public.rooms parent
          WHERE ((parent.id = room.parent_room_id) AND (parent.tenant_id = room.tenant_id) AND parent.memory_excluded)))));

-- Plug Leak 4 (trigger side): never enqueue mobile push jobs for muted rooms.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.enqueue_mobile_push() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM public.rooms r
        LEFT JOIN public.rooms parent_room
          ON parent_room.id = r.parent_room_id
         AND parent_room.tenant_id = r.tenant_id
        WHERE r.id = NEW.room_id
          AND r.tenant_id = NEW.tenant_id
          AND (r.mute_notifications OR COALESCE(parent_room.mute_notifications, false))
    ) THEN
        RETURN NULL;
    END IF;
    IF EXISTS (
        SELECT 1
        FROM paired_phones p
        JOIN actors human ON human.account_id = p.account_id AND human.kind = 'human'
        WHERE human.tenant_id = NEW.tenant_id
          AND p.removed_at IS NULL AND p.approved_at IS NOT NULL AND p.push_grant IS NOT NULL
    ) THEN
        INSERT INTO river_job (kind, queue, args, max_attempts)
        VALUES ('mobile.push', 'mobile',
                jsonb_build_object('event_id', NEW.event_id, 'tenant_id', NEW.tenant_id), 5);
        PERFORM notify_river_queue('mobile');
    END IF;
    RETURN NULL;
END;
$$;
-- +goose StatementEnd

-- Wake the target Agent without an explicit @mention in a 2-member /btw cabin
-- (whether attached to a Direct Room or a Group Room), while preserving direct
-- chat and standard Side Chat disposition semantics.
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
           AND direct.direct_agent_actor_id=p_agent
           AND direct.direct_human_actor_id=message.author_actor_id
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

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.enqueue_mobile_push() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM paired_phones p
        JOIN actors human ON human.account_id = p.account_id AND human.kind = 'human'
        WHERE human.tenant_id = NEW.tenant_id
          AND p.removed_at IS NULL AND p.approved_at IS NOT NULL AND p.push_grant IS NOT NULL
    ) THEN
        INSERT INTO river_job (kind, queue, args, max_attempts)
        VALUES ('mobile.push', 'mobile',
                jsonb_build_object('event_id', NEW.event_id, 'tenant_id', NEW.tenant_id), 5);
        PERFORM notify_river_queue('mobile');
    END IF;
    RETURN NULL;
END;
$$;
-- +goose StatementEnd

CREATE OR REPLACE VIEW memory_source.conversation_messages AS
 SELECT message.id,
    message.tenant_id,
    message.room_id,
    message.author_actor_id,
    author.display_name AS author_display_name,
    author.kind AS author_kind,
    message.message_kind,
    message.body,
    message.created_at
   FROM (public.messages message
     JOIN public.actors author ON (((author.id = message.author_actor_id) AND (author.tenant_id = message.tenant_id))))
  WHERE (message.message_kind = 'conversation'::text);

CREATE OR REPLACE VIEW memory_source.subject_rooms AS
 SELECT subject.agent_management_id,
    subject.agent_actor_id,
    subject.represented_human_actor_id,
    room.tenant_id,
    room.id AS room_id,
    room.name AS room_name,
    room.created_by_actor_id AS room_created_by_actor_id,
    (EXISTS ( SELECT 1
           FROM public.active_room_members member
          WHERE ((member.tenant_id = room.tenant_id) AND (member.room_id = room.id) AND (member.actor_id = subject.agent_actor_id)))) AS agent_is_member,
    (EXISTS ( SELECT 1
           FROM public.active_room_members member
          WHERE ((member.tenant_id = room.tenant_id) AND (member.room_id = room.id) AND (member.actor_id = subject.represented_human_actor_id)))) AS represented_human_is_member
   FROM (memory_source.another_me_subjects subject
     JOIN public.rooms room ON (((room.tenant_id = subject.tenant_id) AND (room.deleted_at IS NULL))))
  WHERE (EXISTS ( SELECT 1
           FROM public.active_room_members member
          WHERE ((member.tenant_id = room.tenant_id) AND (member.room_id = room.id) AND (member.actor_id = ANY (ARRAY[subject.agent_actor_id, subject.represented_human_actor_id])))));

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

DROP TRIGGER IF EXISTS rooms_enforce_side_chat_parent_direct_room ON public.rooms;
CREATE TRIGGER rooms_enforce_side_chat_parent_direct_room
    BEFORE INSERT OR UPDATE OF side_chat_of_room_id, tenant_id
    ON public.rooms
    FOR EACH ROW
    WHEN (NEW.side_chat_of_room_id IS NOT NULL)
    EXECUTE FUNCTION public.enforce_side_chat_parent_direct_room();

DROP INDEX IF EXISTS public.rooms_side_chat_owner_idx;

ALTER TABLE public.rooms
    DROP CONSTRAINT IF EXISTS rooms_side_chat_btw_shape,
    DROP CONSTRAINT IF EXISTS rooms_owner_human_side_chat_check,
    DROP CONSTRAINT IF EXISTS rooms_owner_human_actor_fkey,
    DROP CONSTRAINT IF EXISTS rooms_side_chat_kind_check,
    DROP COLUMN IF EXISTS mute_notifications,
    DROP COLUMN IF EXISTS memory_excluded,
    DROP COLUMN IF EXISTS owner_human_actor_id,
    DROP COLUMN IF EXISTS side_chat_kind;
