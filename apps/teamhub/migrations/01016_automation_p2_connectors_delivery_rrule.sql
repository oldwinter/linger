-- +goose Up
-- Automation P2 (Wave 3 Track 3B-1): RFC 5545 RRULE recurrence scheduling
-- (`cadence_kind = 'rrule'`, `rrule`, `rrule_dtstart`, `rrule_fire_count`, and
-- `last_fire_status = 'rrule_completed'`), cross-channel `results_to` external
-- delivery (`results_to_mode IN ('external_channel', 'linear_issue')`,
-- `results_to_target`, `results_to_owner_actor_id`, `results_to_binding_snapshot`,
-- Run-level delivery snapshots on `routine_runs`, `routine_external_deliveries`
-- with Run-level idempotency and per-channel receipt keys), and isolated
-- OAuth auto-provisioned webhooks (`webhook_endpoints.managed`,
-- `managed_oauth_webhooks`, and `managed_oauth_webhook_cleanups`).
--
-- Goose runs this migration in a single transaction, so new or modified CHECK
-- and FOREIGN KEY constraints on existing tables are added NOT VALID here and
-- validated in 01017_automation_p2_connectors_delivery_rrule_validate.sql in a
-- separate transaction.

ALTER TABLE public.room_reminders
    ADD COLUMN IF NOT EXISTS rrule text NULL,
    ADD COLUMN IF NOT EXISTS rrule_dtstart timestamp with time zone NULL,
    ADD COLUMN IF NOT EXISTS rrule_fire_count integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS results_to_target text NULL,
    ADD COLUMN IF NOT EXISTS results_to_owner_actor_id text NULL,
    ADD COLUMN IF NOT EXISTS results_to_binding_snapshot jsonb NULL;

ALTER TABLE public.room_reminders
    DROP CONSTRAINT IF EXISTS room_reminders_results_to_owner_actor_fk,
    DROP CONSTRAINT IF EXISTS room_reminders_cadence_kind_check,
    DROP CONSTRAINT IF EXISTS room_reminders_cadence_shape,
    DROP CONSTRAINT IF EXISTS room_reminders_rrule_fire_count_check,
    DROP CONSTRAINT IF EXISTS room_reminders_results_to_mode_check,
    DROP CONSTRAINT IF EXISTS room_reminders_results_to_shape,
    DROP CONSTRAINT IF EXISTS room_reminders_last_fire_status_check;

ALTER TABLE public.room_reminders
    ADD CONSTRAINT room_reminders_results_to_owner_actor_fk
        FOREIGN KEY (results_to_owner_actor_id, tenant_id)
        REFERENCES public.actors (id, tenant_id) NOT VALID,
    ADD CONSTRAINT room_reminders_cadence_kind_check CHECK (
        cadence_kind = ANY (ARRAY[
            'daily'::text,
            'weekly'::text,
            'every_n_minutes'::text,
            'once'::text,
            'cron'::text,
            'rrule'::text,
            'once_wait'::text,
            'event_listener'::text
        ])
    ) NOT VALID,
    ADD CONSTRAINT room_reminders_rrule_fire_count_check CHECK (
        rrule_fire_count >= 0
    ) NOT VALID,
    ADD CONSTRAINT room_reminders_cadence_shape CHECK (
        (
            (cadence_kind IS NULL)
            AND (run_at IS NULL)
            AND (interval_minutes IS NULL)
            AND (cron_expression IS NULL)
            AND (rrule IS NULL)
            AND (rrule_dtstart IS NULL)
            AND (rrule_fire_count = 0)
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
                    AND (rrule IS NULL)
                    AND (rrule_dtstart IS NULL)
                    AND (rrule_fire_count = 0)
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
                    AND (rrule IS NULL)
                    AND (rrule_dtstart IS NULL)
                    AND (rrule_fire_count = 0)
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
                    AND (rrule IS NULL)
                    AND (rrule_dtstart IS NULL)
                    AND (rrule_fire_count = 0)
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
                    AND (rrule IS NULL)
                    AND (rrule_dtstart IS NULL)
                    AND (rrule_fire_count = 0)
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
                    AND (rrule IS NULL)
                    AND (rrule_dtstart IS NULL)
                    AND (rrule_fire_count = 0)
                    AND (wait_event_source IS NULL)
                    AND (wait_event_key IS NULL)
                    AND (wait_event_kinds IS NULL)
                    AND (event_rules IS NULL)
                    AND (event_owner_actor_id IS NULL)
                )
                OR (
                    (cadence_kind = 'rrule'::text)
                    AND (rrule IS NOT NULL)
                    AND (char_length(rrule) BETWEEN 1 AND 512)
                    AND (rrule_dtstart IS NOT NULL)
                    AND (rrule_fire_count >= 0)
                    AND (hour IS NULL)
                    AND (minute IS NULL)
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
                    (cadence_kind = 'once_wait'::text)
                    AND (run_at IS NOT NULL)
                    AND (wait_event_source IS NOT NULL)
                    AND (wait_event_key IS NOT NULL)
                    AND (hour IS NULL)
                    AND (minute IS NULL)
                    AND (weekdays IS NULL)
                    AND (interval_minutes IS NULL)
                    AND (cron_expression IS NULL)
                    AND (rrule IS NULL)
                    AND (rrule_dtstart IS NULL)
                    AND (rrule_fire_count = 0)
                    AND (event_rules IS NULL)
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
                    AND (rrule IS NULL)
                    AND (rrule_dtstart IS NULL)
                    AND (rrule_fire_count = 0)
                    AND (wait_event_source IS NULL)
                    AND (wait_event_key IS NULL)
                    AND (wait_event_kinds IS NULL)
                )
            )
        )
    ) NOT VALID,
    ADD CONSTRAINT room_reminders_results_to_mode_check CHECK (
        results_to_mode IN (
            'room',
            'thread',
            'none',
            'external_channel',
            'linear_issue'
        )
    ) NOT VALID,
    ADD CONSTRAINT room_reminders_results_to_shape CHECK (
        (
            results_to_mode IN ('room', 'thread', 'none')
            AND results_to_target IS NULL
            AND results_to_owner_actor_id IS NULL
            AND results_to_binding_snapshot IS NULL
        )
        OR (
            results_to_mode IN ('external_channel', 'linear_issue')
            AND results_to_target IS NOT NULL
            AND char_length(results_to_target) BETWEEN 1 AND 256
            AND results_to_owner_actor_id IS NOT NULL
            AND results_to_binding_snapshot IS NOT NULL
            AND jsonb_typeof(results_to_binding_snapshot) = 'object'
        )
    ) NOT VALID,
    ADD CONSTRAINT room_reminders_last_fire_status_check CHECK (
        last_fire_status IS NULL OR last_fire_status IN (
            'fired',
            'skipped_precheck',
            'skipped_overlap',
            'skipped_inactive',
            'skipped_closed',
            'skipped_missed_grace',
            'skipped_quiet',
            'failed_missing_source',
            'event_triggered',
            'deadline_triggered',
            'rrule_completed'
        )
    ) NOT VALID;

-- Backfill verified Human creator or active Agent Sponsor ownership onto
-- pre-existing non-quota_reset once_wait / watch-pr routines so upgrading
-- preserves owner-scoped event matching and blocks cross-member replacement
-- or stopping. Rows whose creator cannot be verified remain NULL and fail
-- closed at runtime.
UPDATE public.room_reminders rem
SET event_owner_actor_id = resolved.owner_actor_id
FROM (
    SELECT r.id,
           r.tenant_id,
           CASE
               WHEN creator.kind = 'human' THEN creator.id
               WHEN creator.kind = 'agent'
                    AND sponsor.id IS NOT NULL
                    AND sponsor.kind = 'human'
               THEN sponsor.id
               ELSE NULL
           END AS owner_actor_id
    FROM public.room_reminders r
    JOIN public.actors creator
      ON creator.id = r.created_by_actor_id
     AND creator.tenant_id = r.tenant_id
    LEFT JOIN public.agent_registrations reg
      ON creator.kind = 'agent'
     AND reg.actor_id = r.created_by_actor_id
     AND reg.tenant_id = r.tenant_id
     AND reg.status = 'active'
    LEFT JOIN public.actors sponsor
      ON sponsor.tenant_id = r.tenant_id
     AND sponsor.id = CASE
         WHEN reg.agent_type = 'anotherme' THEN reg.represented_human_actor_id
         ELSE reg.created_by_actor_id
     END
     AND sponsor.kind = 'human'
    WHERE r.cadence_kind = 'once_wait'
      AND r.event_owner_actor_id IS NULL
      AND lower(btrim(coalesce(r.wait_event_source, ''))) <> 'quota_reset'
) resolved
WHERE rem.id = resolved.id
  AND rem.tenant_id = resolved.tenant_id
  AND resolved.owner_actor_id IS NOT NULL;

ALTER TABLE public.routine_runs
    ADD COLUMN IF NOT EXISTS results_to_mode text NULL,
    ADD COLUMN IF NOT EXISTS results_to_target text NULL,
    ADD COLUMN IF NOT EXISTS results_to_owner_actor_id text NULL,
    ADD COLUMN IF NOT EXISTS results_to_binding_snapshot jsonb NULL,
    ADD COLUMN IF NOT EXISTS external_delivery_status text NULL,
    ADD COLUMN IF NOT EXISTS external_delivery_detail text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS webhook_endpoint_id text NULL;

UPDATE public.routine_runs rr
SET results_to_mode = CASE
    WHEN rem.results_to_mode IN ('room', 'thread', 'none') THEN rem.results_to_mode
    ELSE 'room'
END
FROM public.room_reminders rem
WHERE rr.results_to_mode IS NULL
  AND rem.id = rr.routine_id
  AND rem.tenant_id = rr.tenant_id;

UPDATE public.routine_runs
SET results_to_mode = 'room'
WHERE results_to_mode IS NULL;

ALTER TABLE public.routine_runs
    DROP CONSTRAINT IF EXISTS routine_runs_results_to_owner_actor_fk,
    DROP CONSTRAINT IF EXISTS routine_runs_results_to_mode_check,
    DROP CONSTRAINT IF EXISTS routine_runs_results_to_shape,
    DROP CONSTRAINT IF EXISTS routine_runs_external_delivery_status_check,
    DROP CONSTRAINT IF EXISTS routine_runs_external_delivery_detail_check,
    DROP CONSTRAINT IF EXISTS routine_runs_webhook_endpoint_fk;

ALTER TABLE public.routine_runs
    ADD CONSTRAINT routine_runs_results_to_owner_actor_fk
        FOREIGN KEY (results_to_owner_actor_id, tenant_id)
        REFERENCES public.actors (id, tenant_id) NOT VALID,
    ADD CONSTRAINT routine_runs_results_to_mode_check CHECK (
        results_to_mode IS NULL OR results_to_mode IN (
            'room',
            'thread',
            'none',
            'external_channel',
            'linear_issue'
        )
    ) NOT VALID,
    ADD CONSTRAINT routine_runs_results_to_shape CHECK (
        (
            (results_to_mode IS NULL OR results_to_mode IN ('room', 'thread', 'none'))
            AND results_to_target IS NULL
            AND results_to_owner_actor_id IS NULL
            AND results_to_binding_snapshot IS NULL
        )
        OR (
            results_to_mode IN ('external_channel', 'linear_issue')
            AND results_to_target IS NOT NULL
            AND char_length(results_to_target) BETWEEN 1 AND 256
            AND results_to_owner_actor_id IS NOT NULL
            AND results_to_binding_snapshot IS NOT NULL
            AND jsonb_typeof(results_to_binding_snapshot) = 'object'
        )
    ) NOT VALID,
    ADD CONSTRAINT routine_runs_external_delivery_status_check CHECK (
        external_delivery_status IS NULL OR external_delivery_status IN (
            'pending',
            'delivered',
            'failed',
            'blocked_airgap',
            'blocked_forbidden'
        )
    ) NOT VALID,
    ADD CONSTRAINT routine_runs_external_delivery_detail_check CHECK (
        char_length(external_delivery_detail) <= 500
    ) NOT VALID,
    ADD CONSTRAINT routine_runs_webhook_endpoint_fk
        FOREIGN KEY (webhook_endpoint_id)
        REFERENCES public.webhook_endpoints (id) ON DELETE SET NULL NOT VALID;

CREATE INDEX IF NOT EXISTS idx_routine_runs_running_webhook_endpoint
    ON public.routine_runs (webhook_endpoint_id)
    WHERE webhook_endpoint_id IS NOT NULL AND status = 'running';

ALTER TABLE public.external_channel_bindings
    ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 1;

ALTER TABLE public.external_channel_bindings
    DROP CONSTRAINT IF EXISTS external_channel_bindings_revision_check;

ALTER TABLE public.external_channel_bindings
    ADD CONSTRAINT external_channel_bindings_revision_check CHECK (revision >= 1) NOT VALID;

ALTER TABLE public.webhook_endpoints
    ADD COLUMN IF NOT EXISTS managed boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS public.managed_oauth_webhooks (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    external_connection_id text NOT NULL REFERENCES public.external_connections(id) ON DELETE CASCADE,
    connection_revision bigint NOT NULL DEFAULT 1 CHECK (connection_revision >= 1),
    webhook_endpoint_id text NOT NULL REFERENCES public.webhook_endpoints(id) ON DELETE CASCADE,
    provider text NOT NULL CHECK (provider IN ('github', 'linear')),
    target_scope text NOT NULL CHECK (char_length(target_scope) BETWEEN 1 AND 256),
    remote_webhook_id text NOT NULL CHECK (char_length(remote_webhook_id) BETWEEN 1 AND 256),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'failed')),
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    UNIQUE (tenant_id, owner_actor_id, external_connection_id, provider, target_scope)
);

CREATE INDEX IF NOT EXISTS idx_managed_oauth_webhooks_endpoint
    ON public.managed_oauth_webhooks (webhook_endpoint_id);

CREATE INDEX IF NOT EXISTS idx_managed_oauth_webhooks_connection
    ON public.managed_oauth_webhooks (external_connection_id);

CREATE TABLE IF NOT EXISTS public.managed_oauth_webhook_cleanups (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    external_connection_id text NULL,
    upstream_connection_id text NOT NULL CHECK (char_length(upstream_connection_id) BETWEEN 1 AND 256),
    provider text NOT NULL CHECK (provider IN ('github', 'linear')),
    target_scope text NOT NULL CHECK (char_length(target_scope) BETWEEN 1 AND 256),
    remote_webhook_id text NOT NULL CHECK (char_length(remote_webhook_id) BETWEEN 1 AND 256),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'failed')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    last_error_code text NOT NULL DEFAULT '' CHECK (char_length(last_error_code) <= 128),
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_managed_oauth_webhook_cleanups_pending
    ON public.managed_oauth_webhook_cleanups (external_connection_id, upstream_connection_id)
    WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS public.managed_oauth_webhook_provisions (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    external_connection_id text NOT NULL REFERENCES public.external_connections(id) ON DELETE CASCADE,
    connection_revision bigint NOT NULL CHECK (connection_revision >= 1),
    upstream_connection_id text NOT NULL CHECK (char_length(upstream_connection_id) BETWEEN 1 AND 256),
    webhook_endpoint_id text NOT NULL REFERENCES public.webhook_endpoints(id) ON DELETE CASCADE,
    provider text NOT NULL CHECK (provider IN ('github', 'linear')),
    target_scope text NOT NULL CHECK (char_length(target_scope) BETWEEN 1 AND 256),
    callback_url text NOT NULL DEFAULT '' CHECK (char_length(callback_url) <= 512),
    status text NOT NULL DEFAULT 'in_flight' CHECK (status IN ('in_flight', 'uncertain', 'completed', 'aborted')),
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_managed_oauth_webhook_provisions_inflight
    ON public.managed_oauth_webhook_provisions (upstream_connection_id, external_connection_id)
    WHERE status IN ('in_flight', 'uncertain');

CREATE TABLE IF NOT EXISTS public.routine_external_deliveries (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    routine_id text NOT NULL REFERENCES public.room_reminders(id) ON DELETE CASCADE,
    routine_run_id text NOT NULL REFERENCES public.routine_runs(id) ON DELETE CASCADE,
    owner_actor_id text NOT NULL,
    delivery_mode text NOT NULL CHECK (delivery_mode IN ('external_channel', 'linear_issue')),
    target_ref text NOT NULL CHECK (char_length(target_ref) BETWEEN 1 AND 256),
    provider text NOT NULL CHECK (provider IN ('slack', 'linear', 'im_channel')),
    workspace_id text NOT NULL DEFAULT '',
    external_channel_id text NOT NULL DEFAULT '',
    external_message_id text NOT NULL DEFAULT '',
    bot_actor_id text NOT NULL DEFAULT '',
    binding_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(binding_snapshot) = 'object'),
    idempotency_key text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 256),
    dispatch_attempts integer NOT NULL DEFAULT 0 CHECK (dispatch_attempts >= 0),
    dispatched_at timestamp with time zone NULL,
    status text NOT NULL CHECK (status IN (
        'pending',
        'dispatching',
        'delivered',
        'failed',
        'blocked_airgap',
        'blocked_forbidden'
    )),
    error_detail text NOT NULL DEFAULT '' CHECK (char_length(error_detail) <= 500),
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    UNIQUE (routine_run_id),
    UNIQUE (idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_routine_external_deliveries_receipt
    ON public.routine_external_deliveries (tenant_id, owner_actor_id, provider, workspace_id, external_channel_id, external_message_id)
    WHERE external_message_id <> '' AND status = 'delivered';

-- Isolate external results_to routine runs in place_agent_inbox_input so they
-- never share a running or queued agent_local_runs batch/finalResponse with
-- ordinary conversation messages or other routine runs.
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
  WHERE run.context_key=p_context AND run.status='queued' AND NOT run.cancellation_requested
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
  WHERE run.context_key=p_context AND run.status='queued'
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
DO $$
BEGIN
    LOCK TABLE public.room_reminders,
               public.routine_runs,
               public.routine_external_deliveries,
               public.managed_oauth_webhooks,
               public.managed_oauth_webhook_cleanups,
               public.managed_oauth_webhook_provisions,
               public.webhook_endpoints,
               public.proactive_pending_wakes
        IN ACCESS EXCLUSIVE MODE;

    IF EXISTS (SELECT 1 FROM public.room_reminders WHERE cadence_kind = 'rrule') THEN
        RAISE EXCEPTION 'cannot roll back 01016_automation_p2_connectors_delivery_rrule while rrule room_reminders exist';
    END IF;
    IF EXISTS (
        SELECT 1
        FROM public.room_reminders
        WHERE results_to_mode IN ('external_channel', 'linear_issue')
           OR results_to_target IS NOT NULL
           OR results_to_owner_actor_id IS NOT NULL
           OR results_to_binding_snapshot IS NOT NULL
    ) THEN
        RAISE EXCEPTION 'cannot roll back 01016_automation_p2_connectors_delivery_rrule while external results_to room_reminders exist';
    END IF;
    IF EXISTS (SELECT 1 FROM public.room_reminders WHERE last_fire_status = 'rrule_completed') THEN
        RAISE EXCEPTION 'cannot roll back 01016_automation_p2_connectors_delivery_rrule while rrule_completed last_fire_status rows exist';
    END IF;
    IF EXISTS (
        SELECT 1
        FROM public.room_reminders
        WHERE cadence_kind = 'once_wait' AND event_owner_actor_id IS NOT NULL
    ) THEN
        RAISE EXCEPTION 'cannot roll back 01016_automation_p2_connectors_delivery_rrule while once_wait routines with event_owner_actor_id exist';
    END IF;
    IF EXISTS (
        SELECT 1
        FROM public.routine_runs
        WHERE results_to_mode IN ('external_channel', 'linear_issue')
           OR results_to_target IS NOT NULL
           OR results_to_owner_actor_id IS NOT NULL
           OR results_to_binding_snapshot IS NOT NULL
           OR external_delivery_status IS NOT NULL
           OR external_delivery_detail <> ''
    ) THEN
        RAISE EXCEPTION 'cannot roll back 01016_automation_p2_connectors_delivery_rrule while routine_runs with external delivery state exist';
    END IF;
    IF EXISTS (SELECT 1 FROM public.routine_external_deliveries) THEN
        RAISE EXCEPTION 'cannot roll back 01016_automation_p2_connectors_delivery_rrule while routine_external_deliveries rows exist';
    END IF;
    IF EXISTS (SELECT 1 FROM public.managed_oauth_webhooks)
       OR EXISTS (SELECT 1 FROM public.webhook_endpoints WHERE managed = true) THEN
        RAISE EXCEPTION 'cannot roll back 01016_automation_p2_connectors_delivery_rrule while managed OAuth webhooks exist';
    END IF;
    IF EXISTS (SELECT 1 FROM public.managed_oauth_webhook_cleanups WHERE status <> 'completed') THEN
        RAISE EXCEPTION 'cannot roll back 01016_automation_p2_connectors_delivery_rrule while pending or failed managed_oauth_webhook_cleanups exist';
    END IF;
    IF EXISTS (SELECT 1 FROM public.managed_oauth_webhook_provisions WHERE status IN ('in_flight', 'uncertain')) THEN
        RAISE EXCEPTION 'cannot roll back 01016_automation_p2_connectors_delivery_rrule while in_flight or uncertain managed_oauth_webhook_provisions exist';
    END IF;
    IF EXISTS (
        SELECT 1
        FROM public.routine_runs rr
        JOIN public.webhook_endpoints ep ON ep.id = rr.webhook_endpoint_id
        WHERE rr.status = 'running' AND ep.managed = true
    ) THEN
        RAISE EXCEPTION 'cannot roll back 01016_automation_p2_connectors_delivery_rrule while running routine_runs for managed webhooks exist';
    END IF;
    IF EXISTS (
        SELECT 1
        FROM public.proactive_pending_wakes wake
        LEFT JOIN public.webhook_endpoints ep ON ep.id = wake.webhook_endpoint_id
        LEFT JOIN public.managed_oauth_webhooks mwh ON mwh.webhook_endpoint_id = wake.webhook_endpoint_id
        LEFT JOIN public.routine_runs run ON run.id = wake.routine_run_id
        WHERE wake.delivered_at IS NULL
          AND (
              ep.managed = true
              OR mwh.id IS NOT NULL
              OR run.results_to_mode IN ('external_channel', 'linear_issue')
              OR run.external_delivery_status IS NOT NULL
          )
    ) THEN
        RAISE EXCEPTION 'cannot roll back 01016_automation_p2_connectors_delivery_rrule while undelivered pending wakes for managed webhooks or external delivery runs exist';
    END IF;
END
$$;
-- +goose StatementEnd

-- Restore place_agent_inbox_input to its 01005 definition.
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

DROP INDEX IF EXISTS public.idx_routine_external_deliveries_receipt;
DROP TABLE IF EXISTS public.routine_external_deliveries;

DROP INDEX IF EXISTS public.idx_managed_oauth_webhook_provisions_inflight;
DROP TABLE IF EXISTS public.managed_oauth_webhook_provisions;

DROP INDEX IF EXISTS public.idx_managed_oauth_webhook_cleanups_pending;
DROP TABLE IF EXISTS public.managed_oauth_webhook_cleanups;

DROP INDEX IF EXISTS public.idx_managed_oauth_webhooks_connection;
DROP INDEX IF EXISTS public.idx_managed_oauth_webhooks_endpoint;
DROP TABLE IF EXISTS public.managed_oauth_webhooks;

ALTER TABLE public.webhook_endpoints
    DROP COLUMN IF EXISTS managed;

ALTER TABLE public.external_channel_bindings
    DROP CONSTRAINT IF EXISTS external_channel_bindings_revision_check,
    DROP COLUMN IF EXISTS revision;

DROP INDEX IF EXISTS public.idx_routine_runs_running_webhook_endpoint;

ALTER TABLE public.routine_runs
    DROP CONSTRAINT IF EXISTS routine_runs_webhook_endpoint_fk,
    DROP CONSTRAINT IF EXISTS routine_runs_external_delivery_detail_check,
    DROP CONSTRAINT IF EXISTS routine_runs_external_delivery_status_check,
    DROP CONSTRAINT IF EXISTS routine_runs_results_to_shape,
    DROP CONSTRAINT IF EXISTS routine_runs_results_to_mode_check,
    DROP CONSTRAINT IF EXISTS routine_runs_results_to_owner_actor_fk,
    DROP COLUMN IF EXISTS webhook_endpoint_id,
    DROP COLUMN IF EXISTS external_delivery_detail,
    DROP COLUMN IF EXISTS external_delivery_status,
    DROP COLUMN IF EXISTS results_to_binding_snapshot,
    DROP COLUMN IF EXISTS results_to_owner_actor_id,
    DROP COLUMN IF EXISTS results_to_target,
    DROP COLUMN IF EXISTS results_to_mode;

ALTER TABLE public.room_reminders
    DROP CONSTRAINT IF EXISTS room_reminders_last_fire_status_check,
    DROP CONSTRAINT IF EXISTS room_reminders_results_to_shape,
    DROP CONSTRAINT IF EXISTS room_reminders_results_to_mode_check,
    DROP CONSTRAINT IF EXISTS room_reminders_rrule_fire_count_check,
    DROP CONSTRAINT IF EXISTS room_reminders_cadence_shape,
    DROP CONSTRAINT IF EXISTS room_reminders_cadence_kind_check,
    DROP CONSTRAINT IF EXISTS room_reminders_results_to_owner_actor_fk,
    DROP COLUMN IF EXISTS results_to_binding_snapshot,
    DROP COLUMN IF EXISTS results_to_owner_actor_id,
    DROP COLUMN IF EXISTS results_to_target,
    DROP COLUMN IF EXISTS rrule_fire_count,
    DROP COLUMN IF EXISTS rrule_dtstart,
    DROP COLUMN IF EXISTS rrule;

ALTER TABLE public.room_reminders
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
    ADD CONSTRAINT room_reminders_results_to_mode_check CHECK (
        results_to_mode IN ('room', 'thread', 'none')
    ) NOT VALID,
    ADD CONSTRAINT room_reminders_last_fire_status_check CHECK (
        last_fire_status IS NULL OR last_fire_status IN (
            'fired',
            'skipped_precheck',
            'skipped_overlap',
            'skipped_inactive',
            'skipped_closed',
            'skipped_missed_grace',
            'skipped_quiet',
            'failed_missing_source',
            'event_triggered',
            'deadline_triggered'
        )
    ) NOT VALID;

ALTER TABLE public.room_reminders
    VALIDATE CONSTRAINT room_reminders_cadence_kind_check,
    VALIDATE CONSTRAINT room_reminders_cadence_shape,
    VALIDATE CONSTRAINT room_reminders_results_to_mode_check,
    VALIDATE CONSTRAINT room_reminders_last_fire_status_check;
