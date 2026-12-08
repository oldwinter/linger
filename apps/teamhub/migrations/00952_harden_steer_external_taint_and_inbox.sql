-- +goose Up
-- Harden queue/steer delivery against external non-Owner taint bypasses,
-- cross-Thread/cross-Inbox steer injection, and unauthorized member steers:
-- 1. Record explicit external_trigger / external_non_owner provenance on
--    messages and forbid external_non_owner messages from carrying steer mode.
-- 2. Propagate externalTrigger / externalNonOwner in Inbox payloads and only
--    emit deliveryMode='queue' for conversation and external inputs so internal
--    wakes (human_waiting card answers, taskmeta callbacks) stay distinguishable.
-- 3. Require exact same-Inbox match, external taint compatibility, and steer
--    subject authorization (Room Owner, Direct Room human, Agent Sponsor, or
--    active Run trigger author) before binding an input to a running Run.
-- 4. Freeze active external_taint onto newly queued Runs created by
--    place_agent_inbox_input and keep tainted vs untainted queued Runs isolated.

ALTER TABLE public.messages
    ADD COLUMN external_trigger boolean NOT NULL DEFAULT false,
    ADD COLUMN external_non_owner boolean NOT NULL DEFAULT false,
    ADD CONSTRAINT messages_external_non_owner_check CHECK (NOT external_non_owner OR external_trigger),
    ADD CONSTRAINT messages_external_non_owner_queue_check CHECK (NOT external_non_owner OR delivery_mode = 'queue');

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.agent_inbox_notification_payload(p_input text, p_tenant text, p_agent text, p_inbox text, p_message text, p_sequence bigint, p_mentioned boolean, p_targeted boolean) RETURNS jsonb
    LANGUAGE sql STABLE
    AS $$
WITH message AS (
 SELECT message.id,message.body,message.segments,message.author_actor_id,author.display_name AS author,author.kind AS author_kind,
  to_jsonb(message.context_message_ids) AS context_message_ids,message.team_protocol,message.team_protocol_snapshot,message.attachments,
  'room_event_v1' AS cursor_encoding,message.message_kind,message.fired_routine_id IS NOT NULL AS fired_routine,
  message.human_waiting,message.delivery_mode,message.external_trigger,message.external_non_owner
 FROM messages message JOIN actors author ON author.id=message.author_actor_id AND author.tenant_id=message.tenant_id
 WHERE message.id=p_message AND message.tenant_id=p_tenant
  AND NOT starts_with(p_inbox,'taskmeta:')
 UNION ALL
 SELECT message.id,message.body,message.segments,message.author_actor_id,author.display_name,author.kind,
  '[]'::jsonb,NULL,NULL::jsonb,'[]'::jsonb,'meta_seq_v1',NULL,false,false,NULL::text,false,false
 FROM task_meta_callback_messages message JOIN actors author ON author.id=message.author_actor_id AND author.tenant_id=message.tenant_id
 WHERE starts_with(p_inbox,'taskmeta:') AND message.id=p_message AND message.tenant_id=p_tenant
)
SELECT jsonb_build_object(
 'messageId',p_input,
 'rawMessage','',
 'segments',jsonb_build_array(jsonb_build_object('type','text','content','')),
 'sourceInboxIds',jsonb_build_array(p_inbox),
 'invocationMessageIds',jsonb_build_array(message.id),
 'notificationRender',jsonb_build_object('agentName',agent.display_name,
  'triggeredAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
 'acceptedNotification',jsonb_build_object(
  'inboxId',p_inbox,'cursorEncoding',message.cursor_encoding,
  'after',greatest(p_sequence-1,0)::text,'through',p_sequence::text,'targeted',p_targeted,
  'messages',jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
   'id',message.id,'body',message.body,'author',message.author,
   'authorActorId',message.author_actor_id,
   'authorType',CASE WHEN message.author_kind='agent' THEN 'agent' ELSE 'user' END,
   'messageKind',message.message_kind,'firedRoutine',nullif(message.fired_routine,false),
   'humanWaiting',nullif(message.human_waiting,false),
   'deliveryMode',CASE
    WHEN message.message_kind='conversation' THEN message.delivery_mode
    WHEN message.external_trigger OR message.external_non_owner THEN 'queue'
    WHEN message.delivery_mode='steer' THEN 'steer'
    ELSE NULL
   END,
   'externalTrigger',nullif(message.external_trigger,false),
   'externalNonOwner',nullif(message.external_non_owner,false),
   'mentioned',p_mentioned,'contextMessageIds',message.context_message_ids,
   'resourceReferences',agent_inbox_resource_references(message.segments,message.attachments),
   'teamProtocol',message.team_protocol,
   'teamProtocolSnapshot',message.team_protocol_snapshot)))))
FROM message JOIN actors agent ON agent.id=p_agent AND agent.tenant_id=p_tenant;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.agent_local_run_matches_inbox(p_run text, p_inbox text) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
SELECT p_inbox IS NOT NULL AND p_inbox <> '' AND EXISTS (
 SELECT 1
 FROM agent_local_run_inputs relation
 JOIN agent_runtime_inputs input
   ON input.context_key = relation.context_key
  AND input.input_id = relation.input_id
 WHERE relation.run_id = p_run
   AND relation.relation = 'initial'
   AND (
    input.source_inbox_id = p_inbox
    OR (
     jsonb_typeof(input.payload->'sourceInboxIds') = 'array'
     AND input.payload->'sourceInboxIds' @> jsonb_build_array(p_inbox)
    )
   )
);
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.agent_context_active_external_taint(p_context text) RETURNS jsonb
    LANGUAGE sql STABLE
    AS $$
SELECT COALESCE(
 CASE WHEN ctx.context_kind = 'alter_ego' AND ctx.task_id IS NOT NULL THEN
  (SELECT wi.external_taint
   FROM work_items wi
   WHERE wi.id = ctx.task_id
     AND wi.tenant_id = ctx.tenant_id
     AND wi.external_taint IS NOT NULL
     AND (wi.external_taint->>'tainted')::boolean IS TRUE
   LIMIT 1)
 END,
 (SELECT jsonb_build_object(
   'tainted', true,
   'provider', link.provider,
   'link_id', link.id,
   'asker_external_user_id', link.trigger_external_user_id,
   'asker_display_name', CASE WHEN btrim(link.trigger_display_name) <> '' THEN link.trigger_display_name ELSE link.trigger_external_user_id END,
   'agent_display_name', COALESCE(agent.display_name, '')
  )
  FROM external_conversation_links link
  JOIN actors agent ON agent.id = link.agent_actor_id AND agent.tenant_id = link.tenant_id
  WHERE link.tenant_id = ctx.tenant_id
    AND link.agent_actor_id = ctx.agent_actor_id
    AND link.triggered_by_owner = false
    AND link.muted_at IS NULL
    AND (
     (ctx.context_kind = 'alter_ego' AND ctx.task_id IS NOT NULL AND link.task_id = ctx.task_id)
     OR (
      ctx.context_kind = 'meta'
      AND ctx.room_id IS NOT NULL
      AND (link.room_id = ctx.room_id OR collaboration_membership_room_id(link.room_id) = ctx.room_id)
     )
    )
  ORDER BY link.updated_at DESC, link.id DESC
  LIMIT 1)
)
FROM agent_execution_contexts ctx
WHERE ctx.context_key = p_context;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.agent_actor_can_steer_run(p_tenant text, p_context text, p_run text, p_actor text) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
SELECT p_actor IS NOT NULL AND p_actor <> '' AND EXISTS (
 SELECT 1
 FROM agent_execution_contexts context
 WHERE context.context_key = p_context
   AND context.tenant_id = p_tenant
   AND (
    -- Room Owner of the Context's collaboration Room.
    (context.room_id IS NOT NULL AND EXISTS (
     SELECT 1
     FROM active_room_members member
     WHERE member.room_id = collaboration_membership_room_id(context.room_id)
       AND member.tenant_id = context.tenant_id
       AND member.actor_id = p_actor
       AND member.role = 'owner'
    ))
    -- Sole Human participant of a 1:1 Direct Room.
    OR (context.room_id IS NOT NULL AND EXISTS (
     SELECT 1
     FROM rooms direct_room
     WHERE direct_room.id = context.room_id
       AND direct_room.tenant_id = context.tenant_id
       AND direct_room.direct_human_actor_id = p_actor
    ))
    -- Target Agent's Sponsor (or represented Human for AnotherMe).
    OR EXISTS (
     SELECT 1
     FROM agent_registrations reg
     WHERE reg.actor_id = context.agent_actor_id
       AND reg.tenant_id = context.tenant_id
       AND reg.status = 'active'
       AND (
        reg.created_by_actor_id = p_actor
        OR (reg.agent_type = 'anotherme' AND reg.represented_human_actor_id = p_actor)
       )
    )
    -- Trigger author of the active running Run's initial non-external Message.
    OR EXISTS (
     SELECT 1
     FROM agent_local_run_inputs relation
     JOIN agent_runtime_inputs input
       ON input.context_key = relation.context_key
      AND input.input_id = relation.input_id
     LEFT JOIN messages src_msg
       ON src_msg.id = input.source_message_id
      AND src_msg.tenant_id = context.tenant_id
     WHERE relation.run_id = p_run
       AND relation.relation = 'initial'
       AND (
        (
         src_msg.id IS NOT NULL
         AND src_msg.author_actor_id = p_actor
         AND NOT src_msg.external_trigger
         AND NOT src_msg.external_non_owner
        )
        OR (
         src_msg.id IS NULL
         AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
           CASE WHEN jsonb_typeof(input.payload->'acceptedNotification'->'messages') = 'array'
            THEN input.payload->'acceptedNotification'->'messages' ELSE '[]'::jsonb END
          ) AS msg(value)
          WHERE msg.value->>'authorActorId' = p_actor
            AND COALESCE((msg.value->>'externalTrigger')::boolean, false) = false
            AND COALESCE((msg.value->>'externalNonOwner')::boolean, false) = false
         )
        )
       )
    )
   )
);
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION place_agent_inbox_input(
 p_context text, p_inbox text, p_message text, p_input text, p_payload jsonb, p_targeted boolean)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
 v_run text;
 v_candidate text;
 v_candidate_taint jsonb;
 v_ordinal bigint := 0;
 v_chat boolean;
 v_has_conversation boolean;
 v_has_queue_mode boolean;
 v_has_external_trigger boolean;
 v_has_external_non_owner boolean;
 v_explicit_steer boolean;
 v_steer_allowed boolean;
 v_author_actor_id text;
 v_tenant_id text;
 v_context_kind text;
 v_room_id text;
 v_task_id text;
 v_document_id text;
 v_status_room_id text;
 v_visibility text;
 v_title text;
 v_context_external_taint jsonb;
 v_effective_taint jsonb;
 v_msg_external_trigger boolean := false;
 v_msg_external_non_owner boolean := false;
 v_msg_author_actor_id text;
BEGIN
 SELECT context.tenant_id, context.context_kind, context.room_id, context.task_id, context.document_id
 INTO v_tenant_id, v_context_kind, v_room_id, v_task_id, v_document_id
 FROM agent_execution_contexts context
 WHERE context.context_key=p_context;

 IF NOT starts_with(p_inbox,'taskmeta:') AND p_message IS NOT NULL AND v_tenant_id IS NOT NULL THEN
  SELECT message.external_trigger, message.external_non_owner, message.author_actor_id
  INTO v_msg_external_trigger, v_msg_external_non_owner, v_msg_author_actor_id
  FROM messages message
  WHERE message.id=p_message AND message.tenant_id=v_tenant_id;
  v_msg_external_trigger := COALESCE(v_msg_external_trigger, false);
  v_msg_external_non_owner := COALESCE(v_msg_external_non_owner, false);
 END IF;

 v_chat := agent_runtime_input_is_chat(p_payload) AND v_context_kind='meta';
 v_has_conversation := EXISTS (
  SELECT 1 FROM jsonb_array_elements(
   CASE WHEN jsonb_typeof(p_payload->'acceptedNotification'->'messages')='array'
    THEN p_payload->'acceptedNotification'->'messages' ELSE '[]'::jsonb END) AS message(value)
  WHERE message.value->>'messageKind'='conversation');
 v_has_queue_mode := EXISTS (
  SELECT 1 FROM jsonb_array_elements(
   CASE WHEN jsonb_typeof(p_payload->'acceptedNotification'->'messages')='array'
    THEN p_payload->'acceptedNotification'->'messages' ELSE '[]'::jsonb END) AS message(value)
  WHERE message.value->>'deliveryMode'='queue');
 v_has_external_trigger := v_msg_external_trigger OR EXISTS (
  SELECT 1 FROM jsonb_array_elements(
   CASE WHEN jsonb_typeof(p_payload->'acceptedNotification'->'messages')='array'
    THEN p_payload->'acceptedNotification'->'messages' ELSE '[]'::jsonb END) AS message(value)
  WHERE COALESCE((message.value->>'externalTrigger')::boolean, false)
     OR COALESCE((message.value->>'externalNonOwner')::boolean, false));
 v_has_external_non_owner := v_msg_external_non_owner OR EXISTS (
  SELECT 1 FROM jsonb_array_elements(
   CASE WHEN jsonb_typeof(p_payload->'acceptedNotification'->'messages')='array'
    THEN p_payload->'acceptedNotification'->'messages' ELSE '[]'::jsonb END) AS message(value)
  WHERE COALESCE((message.value->>'externalNonOwner')::boolean, false));
 v_explicit_steer := EXISTS (
  SELECT 1 FROM jsonb_array_elements(
   CASE WHEN jsonb_typeof(p_payload->'acceptedNotification'->'messages')='array'
    THEN p_payload->'acceptedNotification'->'messages' ELSE '[]'::jsonb END) AS message(value)
  WHERE message.value->>'deliveryMode'='steer');
 v_author_actor_id := COALESCE(
  v_msg_author_actor_id,
  (SELECT message.value->>'authorActorId'
   FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(p_payload->'acceptedNotification'->'messages')='array'
     THEN p_payload->'acceptedNotification'->'messages' ELSE '[]'::jsonb END) AS message(value)
   LIMIT 1)
 );

 v_context_external_taint := agent_context_active_external_taint(p_context);
 v_effective_taint := v_context_external_taint;
 IF v_effective_taint IS NULL AND v_has_external_non_owner THEN
  v_effective_taint := '{"tainted":true}'::jsonb;
 END IF;

 -- External channel triggers, external non-Owner inputs, and explicit queue
 -- inputs never steer an active Run. Conversation Messages default to 'queue'
 -- and steer only when explicitly marked 'steer' by an authorized actor on the
 -- same Inbox. Internal wakes (taskmeta: callbacks, human_waiting card answers)
 -- keep immediate steering semantics subject to same-Inbox and taint isolation.
 v_steer_allowed := (NOT v_has_external_trigger)
  AND (NOT v_has_external_non_owner)
  AND (NOT v_has_queue_mode)
  AND ((NOT v_has_conversation) OR v_explicit_steer);

 v_status_room_id := agent_runtime_meta_status_room_id(p_context, p_inbox);
 IF v_status_room_id IS NOT NULL THEN
  v_visibility := agent_runtime_input_visibility_kind(p_payload, p_inbox, 'inbox');
  IF v_visibility = 'background_callback' THEN
   v_title := agent_runtime_input_visibility_title(p_context, agent_runtime_input_effective_inbox(p_payload, p_inbox));
  END IF;
 END IF;

 IF v_steer_allowed AND (p_targeted OR v_chat) THEN
  SELECT run.run_id INTO v_run
  FROM agent_local_runs run
  WHERE run.context_key=p_context AND run.status='running' AND NOT run.cancellation_requested
   -- Same-Inbox isolation: never steer across parent Room / Thread boundaries.
   AND agent_local_run_matches_inbox(run.run_id, p_inbox)
   -- Fail-closed taint boundary: never inject into an untainted or mismatched
   -- running Run when active non-Owner external taint applies.
   AND (
    v_effective_taint IS NULL
    OR (
     run.external_taint IS NOT NULL
     AND (run.external_taint->>'tainted')::boolean IS TRUE
     AND (
      v_effective_taint->>'link_id' IS NULL
      OR run.external_taint->>'link_id' = v_effective_taint->>'link_id'
     )
    )
   )
   -- Steer subject authorization for Human conversation Messages.
   AND (
    NOT v_has_conversation
    OR agent_actor_can_steer_run(v_tenant_id, p_context, run.run_id, v_author_actor_id)
   );
  IF v_run IS NOT NULL THEN
   INSERT INTO agent_runtime_inputs(context_key,input_id,payload,payload_hash,source_kind,source_message_id,source_inbox_id,
    status,selection_result,steer_group_id)
   VALUES(p_context,p_input,p_payload,sha256(convert_to(p_payload::text,'UTF8')),'inbox',p_message,p_inbox,
    'steering','{"selected":"trusted_inbox_notification"}'::jsonb,'steer-'||replace(gen_random_uuid()::text,'-',''));
   PERFORM publish_teamhub_realtime_wake('agent-inbox:all','run.steered',p_context,0,0);
   RETURN;
  END IF;
 END IF;

 SELECT run.run_id, run.external_taint INTO v_candidate, v_candidate_taint
 FROM agent_local_runs run
 WHERE run.context_key=p_context AND run.status='queued'
 ORDER BY run.created_at DESC,run.run_id DESC LIMIT 1;
 IF v_candidate IS NOT NULL
  AND (NOT v_chat OR agent_local_run_serves_chat(v_candidate))
  -- Never coalesce tainted and untainted inputs into the same queued Run.
  AND ((v_effective_taint IS NOT NULL) = (v_candidate_taint IS NOT NULL AND (v_candidate_taint->>'tainted')::boolean IS TRUE))
  AND (
   v_effective_taint IS NULL
   OR v_effective_taint->>'link_id' IS NULL
   OR v_candidate_taint->>'link_id' = v_effective_taint->>'link_id'
  )
  AND NOT EXISTS (
   SELECT 1 FROM agent_local_run_inputs relation
   JOIN agent_runtime_inputs input ON input.context_key=relation.context_key AND input.input_id=relation.input_id
   WHERE relation.run_id=v_candidate AND (input.source_kind<>'inbox' OR input.source_inbox_id IS DISTINCT FROM p_inbox
    OR input.selection_result->>'selected' IS DISTINCT FROM 'trusted_inbox_notification')) THEN
  -- A Run being claimed or canceled keeps its Inputs; this Message starts the next one.
  SELECT run.run_id INTO v_run FROM agent_local_runs run
  WHERE run.run_id=v_candidate AND run.context_key=p_context AND run.status='queued' AND NOT run.cancellation_requested
  FOR NO KEY UPDATE SKIP LOCKED;
 END IF;
 IF v_run IS NULL THEN
  v_run := 'local-run-'||replace(gen_random_uuid()::text,'-','');
  INSERT INTO agent_local_runs(
   run_id,context_key,status,status_room_id,visibility_kind,visibility_title,
   context_kind,context_id,policy_mode,external_taint
  )
  VALUES(
   v_run,p_context,'queued',v_status_room_id,v_visibility,v_title,
   CASE v_context_kind WHEN 'meta' THEN 'room' WHEN 'alter_ego' THEN 'task' WHEN 'document' THEN 'document' ELSE NULL END,
   CASE v_context_kind WHEN 'meta' THEN v_room_id WHEN 'alter_ego' THEN v_task_id WHEN 'document' THEN v_document_id ELSE NULL END,
   'default',
   v_effective_taint
  );
 ELSE
  SELECT coalesce(max(relation.ordinal)+1,0) INTO v_ordinal FROM agent_local_run_inputs relation
  WHERE relation.run_id=v_run AND relation.relation='initial';
  IF v_status_room_id IS NOT NULL THEN
   UPDATE agent_local_runs
   SET status_room_id = coalesce(status_room_id, v_status_room_id),
       visibility_kind = CASE
        WHEN agent_local_run_visibility_rank(v_visibility) > agent_local_run_visibility_rank(visibility_kind) THEN v_visibility
        ELSE visibility_kind
       END,
       visibility_title = CASE
        WHEN agent_local_run_visibility_rank(v_visibility) > agent_local_run_visibility_rank(visibility_kind) THEN coalesce(v_title, visibility_title)
        ELSE coalesce(visibility_title, v_title)
       END,
       updated_at = clock_timestamp()
   WHERE run_id = v_run
     AND (status_room_id IS NULL OR agent_local_run_visibility_rank(v_visibility) > agent_local_run_visibility_rank(visibility_kind));
  END IF;
 END IF;
 INSERT INTO agent_runtime_inputs(context_key,input_id,payload,payload_hash,source_kind,source_message_id,source_inbox_id,
  status,selection_result,local_run_id)
 VALUES(p_context,p_input,p_payload,sha256(convert_to(p_payload::text,'UTF8')),'inbox',p_message,p_inbox,
  'handled','{"selected":"trusted_inbox_notification","effective":"enqueue"}'::jsonb,v_run);
 INSERT INTO agent_local_run_inputs(run_id,context_key,input_id,relation,ordinal)
 VALUES(v_run,p_context,p_input,'initial',v_ordinal);
 IF v_status_room_id IS NOT NULL AND v_tenant_id IS NOT NULL THEN
  PERFORM publish_teamhub_realtime_wake('tenant:'||v_tenant_id,'invalidate.room-run-status',v_status_room_id,0,0);
 END IF;
 PERFORM publish_teamhub_realtime_wake('agent-inbox:all','run.queued',p_context,0,0);
END;
$$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION place_agent_inbox_input(
 p_context text, p_inbox text, p_message text, p_input text, p_payload jsonb, p_targeted boolean)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
 v_run text;
 v_candidate text;
 v_ordinal bigint := 0;
 v_chat boolean;
 v_has_conversation boolean;
 v_explicit_steer boolean;
 v_steer_allowed boolean;
 v_steer_any_inbox boolean;
 v_tenant_id text;
 v_context_kind text;
 v_status_room_id text;
 v_visibility text;
 v_title text;
BEGIN
 SELECT context.tenant_id, context.context_kind INTO v_tenant_id, v_context_kind
 FROM agent_execution_contexts context
 WHERE context.context_key=p_context;

 v_chat := agent_runtime_input_is_chat(p_payload) AND v_context_kind='meta';
 v_has_conversation := EXISTS (
  SELECT 1 FROM jsonb_array_elements(
   CASE WHEN jsonb_typeof(p_payload->'acceptedNotification'->'messages')='array'
    THEN p_payload->'acceptedNotification'->'messages' ELSE '[]'::jsonb END) AS message(value)
  WHERE message.value->>'messageKind'='conversation');
 v_explicit_steer := EXISTS (
  SELECT 1 FROM jsonb_array_elements(
   CASE WHEN jsonb_typeof(p_payload->'acceptedNotification'->'messages')='array'
    THEN p_payload->'acceptedNotification'->'messages' ELSE '[]'::jsonb END) AS message(value)
  WHERE message.value->>'deliveryMode'='steer');
 v_steer_allowed := (NOT v_has_conversation) OR v_explicit_steer;
 v_steer_any_inbox := v_chat AND v_steer_allowed;

 v_status_room_id := agent_runtime_meta_status_room_id(p_context, p_inbox);
 IF v_status_room_id IS NOT NULL THEN
  v_visibility := agent_runtime_input_visibility_kind(p_payload, p_inbox, 'inbox');
  IF v_visibility = 'background_callback' THEN
   v_title := agent_runtime_input_visibility_title(p_context, agent_runtime_input_effective_inbox(p_payload, p_inbox));
  END IF;
 END IF;

 IF v_steer_allowed AND (p_targeted OR v_chat) THEN
  SELECT run.run_id INTO v_run
  FROM agent_local_runs run
  WHERE run.context_key=p_context AND run.status='running' AND NOT run.cancellation_requested
   AND (v_steer_any_inbox OR EXISTS (
    SELECT 1 FROM agent_local_run_inputs relation
    JOIN agent_runtime_inputs input ON input.context_key=relation.context_key AND input.input_id=relation.input_id
    WHERE relation.run_id=run.run_id AND input.payload->'sourceInboxIds' @> jsonb_build_array(p_inbox)));
  IF v_run IS NOT NULL THEN
   INSERT INTO agent_runtime_inputs(context_key,input_id,payload,payload_hash,source_kind,source_message_id,source_inbox_id,
    status,selection_result,steer_group_id)
   VALUES(p_context,p_input,p_payload,sha256(convert_to(p_payload::text,'UTF8')),'inbox',p_message,p_inbox,
    'steering','{"selected":"trusted_inbox_notification"}'::jsonb,'steer-'||replace(gen_random_uuid()::text,'-',''));
   PERFORM publish_teamhub_realtime_wake('agent-inbox:all','run.steered',p_context,0,0);
   RETURN;
  END IF;
 END IF;

 SELECT run.run_id INTO v_candidate FROM agent_local_runs run
 WHERE run.context_key=p_context AND run.status='queued'
 ORDER BY run.created_at DESC,run.run_id DESC LIMIT 1;
 IF v_candidate IS NOT NULL AND (NOT v_chat OR agent_local_run_serves_chat(v_candidate)) AND NOT EXISTS (
  SELECT 1 FROM agent_local_run_inputs relation
  JOIN agent_runtime_inputs input ON input.context_key=relation.context_key AND input.input_id=relation.input_id
  WHERE relation.run_id=v_candidate AND (input.source_kind<>'inbox' OR input.source_inbox_id IS DISTINCT FROM p_inbox
   OR input.selection_result->>'selected' IS DISTINCT FROM 'trusted_inbox_notification')) THEN
  SELECT run.run_id INTO v_run FROM agent_local_runs run
  WHERE run.run_id=v_candidate AND run.context_key=p_context AND run.status='queued' AND NOT run.cancellation_requested
  FOR NO KEY UPDATE SKIP LOCKED;
 END IF;
 IF v_run IS NULL THEN
  v_run := 'local-run-'||replace(gen_random_uuid()::text,'-','');
  INSERT INTO agent_local_runs(run_id,context_key,status,status_room_id,visibility_kind,visibility_title)
  VALUES(v_run,p_context,'queued',v_status_room_id,v_visibility,v_title);
 ELSE
  SELECT coalesce(max(relation.ordinal)+1,0) INTO v_ordinal FROM agent_local_run_inputs relation
  WHERE relation.run_id=v_run AND relation.relation='initial';
  IF v_status_room_id IS NOT NULL THEN
   UPDATE agent_local_runs
   SET status_room_id = coalesce(status_room_id, v_status_room_id),
       visibility_kind = CASE
        WHEN agent_local_run_visibility_rank(v_visibility) > agent_local_run_visibility_rank(visibility_kind) THEN v_visibility
        ELSE visibility_kind
       END,
       visibility_title = CASE
        WHEN agent_local_run_visibility_rank(v_visibility) > agent_local_run_visibility_rank(visibility_kind) THEN coalesce(v_title, visibility_title)
        ELSE coalesce(visibility_title, v_title)
       END,
       updated_at = clock_timestamp()
   WHERE run_id = v_run
     AND (status_room_id IS NULL OR agent_local_run_visibility_rank(v_visibility) > agent_local_run_visibility_rank(visibility_kind));
  END IF;
 END IF;
 INSERT INTO agent_runtime_inputs(context_key,input_id,payload,payload_hash,source_kind,source_message_id,source_inbox_id,
  status,selection_result,local_run_id)
 VALUES(p_context,p_input,p_payload,sha256(convert_to(p_payload::text,'UTF8')),'inbox',p_message,p_inbox,
  'handled','{"selected":"trusted_inbox_notification","effective":"enqueue"}'::jsonb,v_run);
 INSERT INTO agent_local_run_inputs(run_id,context_key,input_id,relation,ordinal)
 VALUES(v_run,p_context,p_input,'initial',v_ordinal);
 IF v_status_room_id IS NOT NULL AND v_tenant_id IS NOT NULL THEN
  PERFORM publish_teamhub_realtime_wake('tenant:'||v_tenant_id,'invalidate.room-run-status',v_status_room_id,0,0);
 END IF;
 PERFORM publish_teamhub_realtime_wake('agent-inbox:all','run.queued',p_context,0,0);
END;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.agent_inbox_notification_payload(p_input text, p_tenant text, p_agent text, p_inbox text, p_message text, p_sequence bigint, p_mentioned boolean, p_targeted boolean) RETURNS jsonb
    LANGUAGE sql STABLE
    AS $$
WITH message AS (
 SELECT message.id,message.body,message.segments,message.author_actor_id,author.display_name AS author,author.kind AS author_kind,
  to_jsonb(message.context_message_ids) AS context_message_ids,message.team_protocol,message.team_protocol_snapshot,message.attachments,
  'room_event_v1' AS cursor_encoding,message.message_kind,message.fired_routine_id IS NOT NULL AS fired_routine,
  message.human_waiting,message.delivery_mode
 FROM messages message JOIN actors author ON author.id=message.author_actor_id AND author.tenant_id=message.tenant_id
 WHERE message.id=p_message AND message.tenant_id=p_tenant
  AND NOT starts_with(p_inbox,'taskmeta:')
 UNION ALL
 SELECT message.id,message.body,message.segments,message.author_actor_id,author.display_name,author.kind,
  '[]'::jsonb,NULL,NULL::jsonb,'[]'::jsonb,'meta_seq_v1',NULL,false,false,NULL::text
 FROM task_meta_callback_messages message JOIN actors author ON author.id=message.author_actor_id AND author.tenant_id=message.tenant_id
 WHERE starts_with(p_inbox,'taskmeta:') AND message.id=p_message AND message.tenant_id=p_tenant
)
SELECT jsonb_build_object(
 'messageId',p_input,
 'rawMessage','',
 'segments',jsonb_build_array(jsonb_build_object('type','text','content','')),
 'sourceInboxIds',jsonb_build_array(p_inbox),
 'invocationMessageIds',jsonb_build_array(message.id),
 'notificationRender',jsonb_build_object('agentName',agent.display_name,
  'triggeredAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
 'acceptedNotification',jsonb_build_object(
  'inboxId',p_inbox,'cursorEncoding',message.cursor_encoding,
  'after',greatest(p_sequence-1,0)::text,'through',p_sequence::text,'targeted',p_targeted,
  'messages',jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
   'id',message.id,'body',message.body,'author',message.author,
   'authorActorId',message.author_actor_id,
   'authorType',CASE WHEN message.author_kind='agent' THEN 'agent' ELSE 'user' END,
   'messageKind',message.message_kind,'firedRoutine',nullif(message.fired_routine,false),
   'humanWaiting',nullif(message.human_waiting,false),
   'deliveryMode',message.delivery_mode,
   'mentioned',p_mentioned,'contextMessageIds',message.context_message_ids,
   'resourceReferences',agent_inbox_resource_references(message.segments,message.attachments),
   'teamProtocol',message.team_protocol,
   'teamProtocolSnapshot',message.team_protocol_snapshot)))))
FROM message JOIN actors agent ON agent.id=p_agent AND agent.tenant_id=p_tenant;
$$;
-- +goose StatementEnd

DROP FUNCTION IF EXISTS public.agent_actor_can_steer_run(text, text, text, text);
DROP FUNCTION IF EXISTS public.agent_context_active_external_taint(text);
DROP FUNCTION IF EXISTS public.agent_local_run_matches_inbox(text, text);

ALTER TABLE public.messages
    DROP CONSTRAINT messages_external_non_owner_queue_check,
    DROP CONSTRAINT messages_external_non_owner_check,
    DROP COLUMN external_non_owner,
    DROP COLUMN external_trigger;
