-- +goose Up
-- Automation P2 (Wave 3 Track 3A): generic persistent event listener cadence
-- (`event_listener` with `event_rules` JSONB array and `event_owner_actor_id`
-- on room_reminders), in-flight event folding metadata (`folded_event_count`,
-- `fold_key`) on routine_runs, per-run message tracking (`routine_run_messages`)
-- for fold-key isolation and complete cancellation, transactional idempotency
-- receipts (`routine_event_listener_receipts`), and `routed_event_listener`
-- status on webhook_deliveries.
--
-- Goose runs this migration in a single transaction, so new or modified CHECK
-- and FOREIGN KEY constraints on existing tables are added NOT VALID here and
-- validated in 01006_automation_event_listeners_validate.sql in a separate
-- transaction.

ALTER TABLE public.room_reminders
    ADD COLUMN IF NOT EXISTS event_rules jsonb NULL,
    ADD COLUMN IF NOT EXISTS event_owner_actor_id text NULL;

ALTER TABLE public.room_reminders
    DROP CONSTRAINT IF EXISTS room_reminders_event_owner_actor_fk,
    DROP CONSTRAINT IF EXISTS room_reminders_cadence_kind_check,
    DROP CONSTRAINT IF EXISTS room_reminders_cadence_shape,
    DROP CONSTRAINT IF EXISTS room_reminders_enabled_shape;

ALTER TABLE public.room_reminders
    ADD CONSTRAINT room_reminders_event_owner_actor_fk
        FOREIGN KEY (event_owner_actor_id, tenant_id)
        REFERENCES public.actors (id, tenant_id) NOT VALID,
    ADD CONSTRAINT room_reminders_cadence_kind_check CHECK (
        cadence_kind = ANY (ARRAY[
            'daily'::text,
            'weekly'::text,
            'every_n_minutes'::text,
            'once'::text,
            'cron'::text,
            'once_wait'::text,
            'event_listener'::text
        ])
    ) NOT VALID,
    ADD CONSTRAINT room_reminders_cadence_shape CHECK (
        (
            (cadence_kind IS NULL)
            AND (run_at IS NULL)
            AND (interval_minutes IS NULL)
            AND (cron_expression IS NULL)
            AND (wait_event_source IS NULL)
            AND (wait_event_key IS NULL)
            AND (wait_event_kinds IS NULL)
            AND (event_rules IS NULL)
            AND (event_owner_actor_id IS NULL)
        )
        OR (
            (cadence_kind IS NOT NULL)
            AND (
                (
                    (cadence_kind = 'daily'::text)
                    AND (hour IS NOT NULL)
                    AND (minute IS NOT NULL)
                    AND (weekdays IS NULL)
                    AND (interval_minutes IS NULL)
                    AND (run_at IS NULL)
                    AND (cron_expression IS NULL)
                    AND (wait_event_source IS NULL)
                    AND (wait_event_key IS NULL)
                    AND (wait_event_kinds IS NULL)
                    AND (event_rules IS NULL)
                    AND (event_owner_actor_id IS NULL)
                )
                OR (
                    (cadence_kind = 'weekly'::text)
                    AND (hour IS NOT NULL)
                    AND (minute IS NOT NULL)
                    AND (interval_minutes IS NULL)
                    AND (run_at IS NULL)
                    AND (cron_expression IS NULL)
                    AND (wait_event_source IS NULL)
                    AND (wait_event_key IS NULL)
                    AND (wait_event_kinds IS NULL)
                    AND (event_rules IS NULL)
                    AND (event_owner_actor_id IS NULL)
                    AND (
                        (weekdays IS NOT NULL)
                        AND (cardinality(weekdays) >= 1)
                        AND (cardinality(weekdays) <= 7)
                        AND (array_ndims(weekdays) = 1)
                        AND (array_position(weekdays, NULL::text) IS NULL)
                        AND (weekdays <@ ARRAY['monday'::text, 'tuesday'::text, 'wednesday'::text, 'thursday'::text, 'friday'::text, 'saturday'::text, 'sunday'::text])
                    )
                )
                OR (
                    (cadence_kind = 'every_n_minutes'::text)
                    AND (interval_minutes IS NOT NULL)
                    AND (hour IS NULL)
                    AND (minute IS NULL)
                    AND (weekdays IS NULL)
                    AND (run_at IS NULL)
                    AND (cron_expression IS NULL)
                    AND (wait_event_source IS NULL)
                    AND (wait_event_key IS NULL)
                    AND (wait_event_kinds IS NULL)
                    AND (event_rules IS NULL)
                    AND (event_owner_actor_id IS NULL)
                )
                OR (
                    (cadence_kind = 'once'::text)
                    AND (run_at IS NOT NULL)
                    AND (hour IS NULL)
                    AND (minute IS NULL)
                    AND (weekdays IS NULL)
                    AND (interval_minutes IS NULL)
                    AND (cron_expression IS NULL)
                    AND (wait_event_source IS NULL)
                    AND (wait_event_key IS NULL)
                    AND (wait_event_kinds IS NULL)
                    AND (event_rules IS NULL)
                    AND (event_owner_actor_id IS NULL)
                )
                OR (
                    (cadence_kind = 'cron'::text)
                    AND (cron_expression IS NOT NULL)
                    AND (length(cron_expression) BETWEEN 9 AND 120)
                    AND (hour IS NULL)
                    AND (minute IS NULL)
                    AND (weekdays IS NULL)
                    AND (interval_minutes IS NULL)
                    AND (run_at IS NULL)
                    AND (wait_event_source IS NULL)
                    AND (wait_event_key IS NULL)
                    AND (wait_event_kinds IS NULL)
                    AND (event_rules IS NULL)
                    AND (event_owner_actor_id IS NULL)
                )
                OR (
                    (cadence_kind = 'once_wait'::text)
                    AND (run_at IS NOT NULL)
                    AND (wait_event_source IS NOT NULL)
                    AND (wait_event_key IS NOT NULL)
                    AND (hour IS NULL)
                    AND (minute IS NULL)
                    AND (weekdays IS NULL)
                    AND (interval_minutes IS NULL)
                    AND (cron_expression IS NULL)
                    AND (event_rules IS NULL)
                    AND (event_owner_actor_id IS NULL)
                    AND (
                        wait_event_kinds IS NULL
                        OR (
                            cardinality(wait_event_kinds) >= 1
                            AND cardinality(wait_event_kinds) <= 32
                            AND array_ndims(wait_event_kinds) = 1
                            AND array_position(wait_event_kinds, NULL::text) IS NULL
                        )
                    )
                )
                OR (
                    (cadence_kind = 'event_listener'::text)
                    AND (event_owner_actor_id IS NOT NULL)
                    AND (precheck_command IS NULL)
                    AND (event_rules IS NOT NULL)
                    AND (jsonb_typeof(event_rules) IS NOT DISTINCT FROM 'array')
                    AND (
                        CASE
                            WHEN jsonb_typeof(event_rules) = 'array' THEN jsonb_array_length(event_rules) BETWEEN 1 AND 8
                            ELSE false
                        END
                    )
                    AND (hour IS NULL)
                    AND (minute IS NULL)
                    AND (weekdays IS NULL)
                    AND (interval_minutes IS NULL)
                    AND (run_at IS NULL)
                    AND (cron_expression IS NULL)
                    AND (wait_event_source IS NULL)
                    AND (wait_event_key IS NULL)
                    AND (wait_event_kinds IS NULL)
                )
            )
        )
    ) NOT VALID,
    ADD CONSTRAINT room_reminders_enabled_shape CHECK (
        (next_run_at IS NOT NULL) = (
            enabled
            AND (cadence_kind IS NOT NULL)
            AND (cadence_kind IS DISTINCT FROM 'event_listener'::text)
        )
    ) NOT VALID;

CREATE INDEX IF NOT EXISTS idx_room_reminders_event_listener_tenant
    ON public.room_reminders (tenant_id, event_owner_actor_id, created_at ASC, id ASC)
    WHERE cadence_kind = 'event_listener' AND enabled;

ALTER TABLE public.routine_runs
    ADD COLUMN IF NOT EXISTS folded_event_count integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS fold_key text NULL,
    ADD COLUMN IF NOT EXISTS routine_revision bigint NULL;

ALTER TABLE public.routine_runs
    DROP CONSTRAINT IF EXISTS routine_runs_trigger_kind_check,
    ADD CONSTRAINT routine_runs_trigger_kind_check CHECK (trigger_kind IN (
        'scheduled',
        'manual',
        'once_wait',
        'watch_pr',
        'webhook',
        'app_listener',
        'event_listener'
    )) NOT VALID,
    DROP CONSTRAINT IF EXISTS routine_runs_folded_event_count_check,
    ADD CONSTRAINT routine_runs_folded_event_count_check CHECK (
        folded_event_count BETWEEN 0 AND 20
    ) NOT VALID,
    DROP CONSTRAINT IF EXISTS routine_runs_fold_key_check,
    ADD CONSTRAINT routine_runs_fold_key_check CHECK (
        fold_key IS NULL OR (char_length(fold_key) BETWEEN 1 AND 512)
    ) NOT VALID,
    DROP CONSTRAINT IF EXISTS routine_runs_routine_revision_check,
    ADD CONSTRAINT routine_runs_routine_revision_check CHECK (
        routine_revision IS NULL OR routine_revision >= 1
    ) NOT VALID;

CREATE INDEX IF NOT EXISTS idx_routine_runs_running_fold_key
    ON public.routine_runs (routine_id, fold_key, routine_revision)
    WHERE status = 'running' AND fold_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.routine_run_messages (
    routine_run_id text NOT NULL REFERENCES public.routine_runs(id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    message_id text NOT NULL REFERENCES public.messages(id) ON DELETE CASCADE,
    fold_key text NULL CHECK (fold_key IS NULL OR (char_length(fold_key) BETWEEN 1 AND 512)),
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (routine_run_id, message_id),
    UNIQUE (message_id)
);

CREATE INDEX IF NOT EXISTS idx_routine_run_messages_tenant_msg
    ON public.routine_run_messages (tenant_id, message_id);

CREATE TABLE IF NOT EXISTS public.routine_event_listener_receipts (
    tenant_id text NOT NULL,
    routine_id text NOT NULL REFERENCES public.room_reminders(id) ON DELETE CASCADE,
    source_scope text NOT NULL CHECK (char_length(source_scope) BETWEEN 1 AND 256),
    stable_event_id text NOT NULL CHECK (char_length(stable_event_id) BETWEEN 1 AND 512),
    routine_run_id text NULL REFERENCES public.routine_runs(id) ON DELETE SET NULL,
    folded boolean NOT NULL DEFAULT false,
    disposition text NOT NULL DEFAULT 'delivered' CHECK (disposition IN (
        'delivered',
        'folded',
        'skipped_inactive',
        'skipped_overlap'
    )),
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (routine_id, source_scope, stable_event_id)
);

CREATE INDEX IF NOT EXISTS idx_routine_event_listener_receipts_created_at
    ON public.routine_event_listener_receipts (created_at);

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

 v_steer_allowed := (NOT v_has_external_trigger)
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
 -- queued local run.
 IF v_msg_routine_run_id IS NOT NULL THEN
  SELECT run.run_id, run.external_taint INTO v_candidate, v_candidate_taint
  FROM agent_local_runs run
  WHERE run.context_key=p_context AND run.status='queued' AND NOT run.cancellation_requested
   AND EXISTS (
    SELECT 1 FROM agent_local_run_inputs relation
    JOIN agent_runtime_inputs input ON input.context_key=relation.context_key AND input.input_id=relation.input_id
    JOIN routine_run_messages existing_rrm
      ON existing_rrm.message_id=input.source_message_id
     AND existing_rrm.tenant_id=v_tenant_id
    WHERE relation.run_id=run.run_id
      AND existing_rrm.routine_run_id=v_msg_routine_run_id
      AND existing_rrm.fold_key IS NOT DISTINCT FROM v_msg_fold_key
   )
   AND NOT EXISTS (
    SELECT 1 FROM agent_local_run_inputs relation
    JOIN agent_runtime_inputs input ON input.context_key=relation.context_key AND input.input_id=relation.input_id
    LEFT JOIN routine_run_messages existing_rrm
      ON existing_rrm.message_id=input.source_message_id
     AND existing_rrm.tenant_id=v_tenant_id
    WHERE relation.run_id=run.run_id
      AND (existing_rrm.routine_run_id IS DISTINCT FROM v_msg_routine_run_id
        OR existing_rrm.fold_key IS DISTINCT FROM v_msg_fold_key)
   )
  ORDER BY run.created_at DESC,run.run_id DESC LIMIT 1;
 ELSE
  SELECT run.run_id, run.external_taint INTO v_candidate, v_candidate_taint
  FROM agent_local_runs run
  WHERE run.context_key=p_context AND run.status='queued'
  ORDER BY run.created_at DESC,run.run_id DESC LIMIT 1;
  IF v_candidate IS NOT NULL AND EXISTS (
    SELECT 1 FROM agent_local_run_inputs relation
    JOIN agent_runtime_inputs input ON input.context_key=relation.context_key AND input.input_id=relation.input_id
    JOIN routine_run_messages existing_rrm
      ON existing_rrm.message_id=input.source_message_id
     AND existing_rrm.tenant_id=v_tenant_id
    WHERE relation.run_id=v_candidate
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

ALTER TABLE public.webhook_deliveries
    DROP CONSTRAINT IF EXISTS webhook_deliveries_status_check,
    ADD CONSTRAINT webhook_deliveries_status_check CHECK (status IN (
        'accepted',
        'routed_subscription',
        'routed_proactive',
        'routed_room',
        'routed_once_wait',
        'routed_event_listener',
        'filtered_out',
        'signature_failed',
        'rate_limited',
        'disabled',
        'payload_invalid',
        'delivery_failed'
    )) NOT VALID;

-- +goose Down
-- Fail closed if any event_listener automations, runs, or undelivered wakes
-- exist so rolling back 01005 never silently destroys user data or leaves
-- orphaned pending wakes with NULL routine_run_id.
-- +goose StatementBegin
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM public.room_reminders WHERE cadence_kind = 'event_listener')
       OR EXISTS (SELECT 1 FROM public.routine_runs WHERE trigger_kind = 'event_listener')
       OR EXISTS (
           SELECT 1
           FROM public.proactive_pending_wakes wake
           LEFT JOIN public.room_reminders rr ON rr.id = wake.fired_routine_id
           LEFT JOIN public.routine_runs run ON run.id = wake.routine_run_id
           WHERE wake.delivered_at IS NULL
             AND (rr.cadence_kind = 'event_listener' OR run.trigger_kind = 'event_listener')
       ) THEN
        RAISE EXCEPTION 'cannot roll back 01005_automation_event_listeners while event_listener automations, runs, or pending wakes exist; migrate or cancel them first';
    END IF;
END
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

 v_steer_allowed := (NOT v_has_external_trigger)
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

 SELECT run.run_id, run.external_taint INTO v_candidate, v_candidate_taint
 FROM agent_local_runs run
 WHERE run.context_key=p_context AND run.status='queued'
 ORDER BY run.created_at DESC,run.run_id DESC LIMIT 1;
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

DROP INDEX IF EXISTS public.idx_routine_event_listener_receipts_created_at;
DROP TABLE IF EXISTS public.routine_event_listener_receipts;

DROP INDEX IF EXISTS public.idx_routine_run_messages_tenant_msg;
DROP TABLE IF EXISTS public.routine_run_messages;

UPDATE public.webhook_deliveries
SET status = 'routed_proactive'
WHERE status = 'routed_event_listener';

ALTER TABLE public.webhook_deliveries
    DROP CONSTRAINT IF EXISTS webhook_deliveries_status_check,
    ADD CONSTRAINT webhook_deliveries_status_check CHECK (status IN (
        'accepted',
        'routed_subscription',
        'routed_proactive',
        'routed_room',
        'routed_once_wait',
        'filtered_out',
        'signature_failed',
        'rate_limited',
        'disabled',
        'payload_invalid',
        'delivery_failed'
    )) NOT VALID;

ALTER TABLE public.webhook_deliveries
    VALIDATE CONSTRAINT webhook_deliveries_status_check;

DROP INDEX IF EXISTS public.idx_routine_runs_running_fold_key;

ALTER TABLE public.routine_runs
    DROP CONSTRAINT IF EXISTS routine_runs_routine_revision_check,
    DROP CONSTRAINT IF EXISTS routine_runs_fold_key_check,
    DROP CONSTRAINT IF EXISTS routine_runs_folded_event_count_check,
    DROP CONSTRAINT IF EXISTS routine_runs_trigger_kind_check,
    ADD CONSTRAINT routine_runs_trigger_kind_check CHECK (trigger_kind IN (
        'scheduled',
        'manual',
        'once_wait',
        'watch_pr',
        'webhook',
        'app_listener'
    )) NOT VALID,
    DROP COLUMN IF EXISTS routine_revision,
    DROP COLUMN IF EXISTS fold_key,
    DROP COLUMN IF EXISTS folded_event_count;

ALTER TABLE public.routine_runs
    VALIDATE CONSTRAINT routine_runs_trigger_kind_check;

DROP INDEX IF EXISTS public.idx_room_reminders_event_listener_tenant;

ALTER TABLE public.room_reminders
    DROP CONSTRAINT IF EXISTS room_reminders_event_owner_actor_fk,
    DROP CONSTRAINT IF EXISTS room_reminders_enabled_shape,
    DROP CONSTRAINT IF EXISTS room_reminders_cadence_shape,
    DROP CONSTRAINT IF EXISTS room_reminders_cadence_kind_check,
    DROP COLUMN IF EXISTS event_owner_actor_id,
    DROP COLUMN IF EXISTS event_rules;

ALTER TABLE public.room_reminders
    ADD CONSTRAINT room_reminders_cadence_kind_check CHECK (
        cadence_kind = ANY (ARRAY['daily'::text, 'weekly'::text, 'every_n_minutes'::text, 'once'::text, 'cron'::text, 'once_wait'::text])
    ) NOT VALID,
    ADD CONSTRAINT room_reminders_cadence_shape CHECK (
        (
            (cadence_kind IS NULL)
            AND (run_at IS NULL)
            AND (interval_minutes IS NULL)
            AND (cron_expression IS NULL)
            AND (wait_event_source IS NULL)
            AND (wait_event_key IS NULL)
            AND (wait_event_kinds IS NULL)
        )
        OR (
            (cadence_kind IS NOT NULL)
            AND (
                (
                    (cadence_kind = 'daily'::text)
                    AND (hour IS NOT NULL)
                    AND (minute IS NOT NULL)
                    AND (weekdays IS NULL)
                    AND (interval_minutes IS NULL)
                    AND (run_at IS NULL)
                    AND (cron_expression IS NULL)
                    AND (wait_event_source IS NULL)
                    AND (wait_event_key IS NULL)
                    AND (wait_event_kinds IS NULL)
                )
                OR (
                    (cadence_kind = 'weekly'::text)
                    AND (hour IS NOT NULL)
                    AND (minute IS NOT NULL)
                    AND (interval_minutes IS NULL)
                    AND (run_at IS NULL)
                    AND (cron_expression IS NULL)
                    AND (wait_event_source IS NULL)
                    AND (wait_event_key IS NULL)
                    AND (wait_event_kinds IS NULL)
                    AND (
                        (weekdays IS NOT NULL)
                        AND (cardinality(weekdays) >= 1)
                        AND (cardinality(weekdays) <= 7)
                        AND (array_ndims(weekdays) = 1)
                        AND (array_position(weekdays, NULL::text) IS NULL)
                        AND (weekdays <@ ARRAY['monday'::text, 'tuesday'::text, 'wednesday'::text, 'thursday'::text, 'friday'::text, 'saturday'::text, 'sunday'::text])
                    )
                )
                OR (
                    (cadence_kind = 'every_n_minutes'::text)
                    AND (interval_minutes IS NOT NULL)
                    AND (hour IS NULL)
                    AND (minute IS NULL)
                    AND (weekdays IS NULL)
                    AND (run_at IS NULL)
                    AND (cron_expression IS NULL)
                    AND (wait_event_source IS NULL)
                    AND (wait_event_key IS NULL)
                    AND (wait_event_kinds IS NULL)
                )
                OR (
                    (cadence_kind = 'once'::text)
                    AND (run_at IS NOT NULL)
                    AND (hour IS NULL)
                    AND (minute IS NULL)
                    AND (weekdays IS NULL)
                    AND (interval_minutes IS NULL)
                    AND (cron_expression IS NULL)
                    AND (wait_event_source IS NULL)
                    AND (wait_event_key IS NULL)
                    AND (wait_event_kinds IS NULL)
                )
                OR (
                    (cadence_kind = 'cron'::text)
                    AND (cron_expression IS NOT NULL)
                    AND (length(cron_expression) BETWEEN 9 AND 120)
                    AND (hour IS NULL)
                    AND (minute IS NULL)
                    AND (weekdays IS NULL)
                    AND (interval_minutes IS NULL)
                    AND (run_at IS NULL)
                    AND (wait_event_source IS NULL)
                    AND (wait_event_key IS NULL)
                    AND (wait_event_kinds IS NULL)
                )
                OR (
                    (cadence_kind = 'once_wait'::text)
                    AND (run_at IS NOT NULL)
                    AND (wait_event_source IS NOT NULL)
                    AND (wait_event_key IS NOT NULL)
                    AND (hour IS NULL)
                    AND (minute IS NULL)
                    AND (weekdays IS NULL)
                    AND (interval_minutes IS NULL)
                    AND (cron_expression IS NULL)
                    AND (
                        wait_event_kinds IS NULL
                        OR (
                            cardinality(wait_event_kinds) >= 1
                            AND cardinality(wait_event_kinds) <= 32
                            AND array_ndims(wait_event_kinds) = 1
                            AND array_position(wait_event_kinds, NULL::text) IS NULL
                        )
                    )
                )
            )
        )
    ) NOT VALID,
    ADD CONSTRAINT room_reminders_enabled_shape CHECK (
        (next_run_at IS NOT NULL) = (enabled AND (cadence_kind IS NOT NULL))
    ) NOT VALID;

ALTER TABLE public.room_reminders
    VALIDATE CONSTRAINT room_reminders_cadence_kind_check,
    VALIDATE CONSTRAINT room_reminders_cadence_shape,
    VALIDATE CONSTRAINT room_reminders_enabled_shape;
