-- +goose Up
-- Keep fork delivery authority, taint separation and Routine folding. A queued
-- retry owns its original inputs until the next claim, even while backed off.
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
 v_has_disallowed_kind boolean;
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
 v_msg_routine_run_id text;
 v_msg_fold_key text;
 v_msg_is_external_delivery boolean := false;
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

  SELECT rrm.routine_run_id, rrm.fold_key
  INTO v_msg_routine_run_id, v_msg_fold_key
  FROM routine_run_messages rrm
  WHERE rrm.message_id=p_message AND rrm.tenant_id=v_tenant_id;

  IF v_msg_routine_run_id IS NULL THEN
   SELECT rrun.id, rrun.fold_key
   INTO v_msg_routine_run_id, v_msg_fold_key
   FROM routine_runs rrun
   WHERE rrun.message_id=p_message AND rrun.tenant_id=v_tenant_id
   ORDER BY rrun.created_at DESC, rrun.id DESC
   LIMIT 1;
  END IF;

  IF v_msg_routine_run_id IS NOT NULL THEN
   SELECT (rrun.results_to_mode IN ('external_channel', 'linear_issue'))
   INTO v_msg_is_external_delivery
   FROM routine_runs rrun
   WHERE rrun.id=v_msg_routine_run_id AND rrun.tenant_id=v_tenant_id;
   v_msg_is_external_delivery := COALESCE(v_msg_is_external_delivery, false);
  END IF;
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
 v_has_disallowed_kind := (NOT starts_with(p_inbox, 'taskmeta:')) AND EXISTS (
  SELECT 1 FROM jsonb_array_elements(
   CASE WHEN jsonb_typeof(p_payload->'acceptedNotification'->'messages')='array'
    THEN p_payload->'acceptedNotification'->'messages' ELSE '[]'::jsonb END) AS message(value)
  WHERE CASE message.value->>'messageKind'
   WHEN 'conversation' THEN message.value->>'deliveryMode' IS DISTINCT FROM 'steer'
   WHEN 'agent_runtime' THEN (NOT COALESCE((message.value->>'humanWaiting')::boolean, false)) AND (message.value->>'deliveryMode' IS DISTINCT FROM 'steer')
   WHEN 'task_terminal_notice' THEN false
   ELSE message.value->>'deliveryMode' IS DISTINCT FROM 'steer'
  END);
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

 v_steer_allowed := (NOT v_msg_is_external_delivery)
  AND (NOT v_has_external_trigger)
  AND (NOT v_has_external_non_owner)
  AND (NOT v_has_queue_mode)
  AND (NOT v_has_disallowed_kind)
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
   AND agent_local_run_matches_inbox(run.run_id, p_inbox)
   AND NOT EXISTS (
    SELECT 1
    FROM routine_runs ext_run
    WHERE ext_run.tenant_id = v_tenant_id
      AND ext_run.results_to_mode IN ('external_channel', 'linear_issue')
      AND (
       ext_run.run_session_id = run.run_id
       OR EXISTS (
        SELECT 1
        FROM agent_local_run_inputs rel
        JOIN agent_runtime_inputs input
          ON input.context_key = rel.context_key
         AND input.input_id = rel.input_id
        WHERE rel.run_id = run.run_id
          AND (
           input.source_message_id = ext_run.message_id
           OR EXISTS (
            SELECT 1
            FROM routine_run_messages ext_rrm
            WHERE ext_rrm.routine_run_id = ext_run.id
              AND ext_rrm.tenant_id = v_tenant_id
              AND ext_rrm.message_id = input.source_message_id
           )
          )
       )
      )
   )
   AND (
    v_effective_taint IS NULL
    OR (
     run.external_taint IS NOT NULL
     AND (run.external_taint->>'tainted')::boolean IS TRUE
     AND (
      NULLIF(v_effective_taint->>'link_id', '') IS NULL
      OR run.external_taint->>'link_id' = v_effective_taint->>'link_id'
     )
    )
   )
   AND (
    NOT v_has_conversation
    OR agent_actor_can_steer_run(v_tenant_id, p_context, run.run_id, v_author_actor_id)
   );
  IF v_run IS NOT NULL THEN
   INSERT INTO agent_runtime_inputs(context_key,input_id,payload,payload_hash,source_kind,source_message_id,source_inbox_id,
    status,selection_result,steer_group_id)
   VALUES(p_context,p_input,p_payload,sha256(convert_to(p_payload::text,'UTF8')),'inbox',p_message,p_inbox,
    'steering',
    jsonb_strip_nulls(jsonb_build_object(
     'selected','trusted_inbox_notification',
     'target_run_id',v_run,
     'steer_actor_id',CASE WHEN v_has_conversation THEN v_author_actor_id ELSE NULL END
    )),
    'steer-'||replace(gen_random_uuid()::text,'-',''));
   PERFORM publish_teamhub_realtime_wake('agent-inbox:all','run.steered',p_context,0,0);
   RETURN;
  END IF;
 END IF;

 -- Routine-run isolation for tracked routine runs (keyed and unkeyed):
 -- messages belonging to a routine_run_id only coalesce with a queued local
 -- run holding that exact routine_run_id (and matching fold_key via IS NOT
 -- DISTINCT FROM), and non-routine inputs never coalesce into a routine run's
 -- queued local run. External results_to routine runs additionally never share
 -- a queued local run with any other routine run or ordinary conversation input.
 IF v_msg_routine_run_id IS NOT NULL THEN
  SELECT run.run_id, run.external_taint INTO v_candidate, v_candidate_taint
  FROM agent_local_runs run
  WHERE run.context_key=p_context AND run.status='queued' AND run.attempt_count=0 AND NOT run.cancellation_requested
   AND EXISTS (
    SELECT 1 FROM agent_local_run_inputs relation
    JOIN agent_runtime_inputs input ON input.context_key=relation.context_key AND input.input_id=relation.input_id
    LEFT JOIN routine_run_messages existing_rrm
      ON existing_rrm.message_id=input.source_message_id
     AND existing_rrm.tenant_id=v_tenant_id
    LEFT JOIN routine_runs existing_rrun
      ON existing_rrun.message_id=input.source_message_id
     AND existing_rrun.tenant_id=v_tenant_id
    WHERE relation.run_id=run.run_id
      AND COALESCE(existing_rrm.routine_run_id, existing_rrun.id)=v_msg_routine_run_id
      AND COALESCE(existing_rrm.fold_key, existing_rrun.fold_key) IS NOT DISTINCT FROM v_msg_fold_key
   )
   AND NOT EXISTS (
    SELECT 1 FROM agent_local_run_inputs relation
    JOIN agent_runtime_inputs input ON input.context_key=relation.context_key AND input.input_id=relation.input_id
    LEFT JOIN routine_run_messages existing_rrm
      ON existing_rrm.message_id=input.source_message_id
     AND existing_rrm.tenant_id=v_tenant_id
    LEFT JOIN routine_runs existing_rrun
      ON existing_rrun.message_id=input.source_message_id
     AND existing_rrun.tenant_id=v_tenant_id
    WHERE relation.run_id=run.run_id
      AND (COALESCE(existing_rrm.routine_run_id, existing_rrun.id) IS DISTINCT FROM v_msg_routine_run_id
        OR COALESCE(existing_rrm.fold_key, existing_rrun.fold_key) IS DISTINCT FROM v_msg_fold_key)
   )
  ORDER BY run.created_at DESC,run.run_id DESC LIMIT 1;
 ELSE
  SELECT run.run_id, run.external_taint INTO v_candidate, v_candidate_taint
  FROM agent_local_runs run
  WHERE run.context_key=p_context AND run.status='queued' AND run.attempt_count=0
  ORDER BY run.created_at DESC,run.run_id DESC LIMIT 1;
  IF v_candidate IS NOT NULL AND EXISTS (
    SELECT 1 FROM agent_local_run_inputs relation
    JOIN agent_runtime_inputs input ON input.context_key=relation.context_key AND input.input_id=relation.input_id
    LEFT JOIN routine_run_messages existing_rrm
      ON existing_rrm.message_id=input.source_message_id
     AND existing_rrm.tenant_id=v_tenant_id
    LEFT JOIN routine_runs existing_rrun
      ON existing_rrun.message_id=input.source_message_id
     AND existing_rrun.tenant_id=v_tenant_id
    WHERE relation.run_id=v_candidate
      AND (existing_rrm.routine_run_id IS NOT NULL OR existing_rrun.id IS NOT NULL)
  ) THEN
   v_candidate := NULL;
   v_candidate_taint := NULL;
  END IF;
 END IF;

 IF v_candidate IS NOT NULL
  AND (NOT v_chat OR agent_local_run_serves_chat(v_candidate))
  AND ((v_effective_taint IS NOT NULL) = (v_candidate_taint IS NOT NULL AND (v_candidate_taint->>'tainted')::boolean IS TRUE))
  AND (
   v_effective_taint IS NULL
   OR NULLIF(v_effective_taint->>'link_id', '') IS NULL
   OR v_candidate_taint->>'link_id' = v_effective_taint->>'link_id'
  )
  AND NOT EXISTS (
   SELECT 1 FROM agent_local_run_inputs relation
   JOIN agent_runtime_inputs input ON input.context_key=relation.context_key AND input.input_id=relation.input_id
   WHERE relation.run_id=v_candidate AND (input.source_kind<>'inbox' OR input.source_inbox_id IS DISTINCT FROM p_inbox
    OR input.selection_result->>'selected' IS DISTINCT FROM 'trusted_inbox_notification')) THEN
  SELECT run.run_id INTO v_run FROM agent_local_runs run
  WHERE run.run_id=v_candidate AND run.context_key=p_context AND run.status='queued' AND run.attempt_count=0 AND NOT run.cancellation_requested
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
 v_status_room_id := agent_runtime_meta_status_room_id(p_context, p_inbox);
 IF v_status_room_id IS NOT NULL THEN
  v_visibility := agent_runtime_input_visibility_kind(p_payload, p_inbox, 'inbox');
  IF v_visibility = 'background_callback' THEN
   v_title := agent_runtime_input_visibility_title(p_context, agent_runtime_input_effective_inbox(p_payload, p_inbox));
  END IF;
 END IF;

 IF p_targeted OR v_chat THEN
  SELECT run.run_id INTO v_run
  FROM agent_local_runs run
  WHERE run.context_key=p_context AND run.status='running' AND NOT run.cancellation_requested
   AND (v_chat OR EXISTS (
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
 WHERE run.context_key=p_context AND run.status='queued' AND run.attempt_count=0
 ORDER BY run.created_at DESC,run.run_id DESC LIMIT 1;
 IF v_candidate IS NOT NULL AND (NOT v_chat OR agent_local_run_serves_chat(v_candidate)) AND NOT EXISTS (
  SELECT 1 FROM agent_local_run_inputs relation
  JOIN agent_runtime_inputs input ON input.context_key=relation.context_key AND input.input_id=relation.input_id
  WHERE relation.run_id=v_candidate AND (input.source_kind<>'inbox' OR input.source_inbox_id IS DISTINCT FROM p_inbox
   OR input.selection_result->>'selected' IS DISTINCT FROM 'trusted_inbox_notification')) THEN
  -- A Run being claimed, already attempted, or canceled keeps its Inputs; this Message starts the next one.
  SELECT run.run_id INTO v_run FROM agent_local_runs run
  WHERE run.run_id=v_candidate AND run.context_key=p_context AND run.status='queued' AND run.attempt_count=0 AND NOT run.cancellation_requested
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
