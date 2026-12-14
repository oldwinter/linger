-- +goose Up
-- Automation P2 (Wave 3 Track 3A): generic persistent event listener cadence
-- (`event_listener` with `event_rules` JSONB array on room_reminders), in-flight
-- event folding metadata (`folded_event_count`, `fold_key`) on routine_runs,
-- and `routed_event_listener` status on webhook_deliveries.
--
-- Goose runs this migration in a single transaction, so new or modified CHECK
-- constraints on existing tables are added NOT VALID here and validated in
-- 01006_automation_event_listeners_validate.sql in a separate transaction.

ALTER TABLE public.room_reminders
    ADD COLUMN IF NOT EXISTS event_rules jsonb NULL;

ALTER TABLE public.room_reminders
    DROP CONSTRAINT IF EXISTS room_reminders_cadence_kind_check,
    DROP CONSTRAINT IF EXISTS room_reminders_cadence_shape,
    DROP CONSTRAINT IF EXISTS room_reminders_enabled_shape;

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
        )
        OR (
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
                AND (event_rules IS NOT NULL)
                AND (jsonb_typeof(event_rules) = 'array')
                AND (jsonb_array_length(event_rules) BETWEEN 1 AND 8)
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
    ) NOT VALID,
    ADD CONSTRAINT room_reminders_enabled_shape CHECK (
        (next_run_at IS NOT NULL) = (
            enabled
            AND (cadence_kind IS NOT NULL)
            AND (cadence_kind <> 'event_listener'::text)
        )
    ) NOT VALID;

CREATE INDEX IF NOT EXISTS idx_room_reminders_event_listener_tenant
    ON public.room_reminders (tenant_id, room_id, created_at ASC, id ASC)
    WHERE cadence_kind = 'event_listener' AND enabled;

ALTER TABLE public.routine_runs
    ADD COLUMN IF NOT EXISTS folded_event_count integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS fold_key text NULL;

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
    ) NOT VALID;

CREATE INDEX IF NOT EXISTS idx_routine_runs_running_fold_key
    ON public.routine_runs (routine_id, fold_key)
    WHERE status = 'running' AND fold_key IS NOT NULL;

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

DELETE FROM public.routine_runs
WHERE trigger_kind = 'event_listener';

ALTER TABLE public.routine_runs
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
    DROP COLUMN IF EXISTS fold_key,
    DROP COLUMN IF EXISTS folded_event_count;

ALTER TABLE public.routine_runs
    VALIDATE CONSTRAINT routine_runs_trigger_kind_check;

DROP INDEX IF EXISTS public.idx_room_reminders_event_listener_tenant;

DELETE FROM public.room_reminders
WHERE cadence_kind = 'event_listener';

ALTER TABLE public.room_reminders
    DROP CONSTRAINT IF EXISTS room_reminders_enabled_shape,
    DROP CONSTRAINT IF EXISTS room_reminders_cadence_shape,
    DROP CONSTRAINT IF EXISTS room_reminders_cadence_kind_check,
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
    ) NOT VALID,
    ADD CONSTRAINT room_reminders_enabled_shape CHECK (
        (next_run_at IS NOT NULL) = (enabled AND (cadence_kind IS NOT NULL))
    ) NOT VALID;

ALTER TABLE public.room_reminders
    VALIDATE CONSTRAINT room_reminders_cadence_kind_check,
    VALIDATE CONSTRAINT room_reminders_cadence_shape,
    VALIDATE CONSTRAINT room_reminders_enabled_shape;
