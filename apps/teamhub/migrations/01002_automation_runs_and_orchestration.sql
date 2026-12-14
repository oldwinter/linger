-- +goose Up
-- Automation P1 backend core: execution history (routine_runs), quiet-wake
-- routine_run_id linkage, Work Item FK and orchestration fields on
-- room_reminders, Look Around owner focus_prompt, and sanitized header
-- snapshots on webhook_deliveries.
--
-- Goose executes this migration inside a single transaction, so CONCURRENTLY
-- index creation is unavailable here. New CHECK constraints on existing tables
-- are added NOT VALID and validated in separate statements so constraint
-- definitions stay explicit and minimal-lock friendly.

CREATE TABLE IF NOT EXISTS public.routine_runs (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    room_id text NOT NULL,
    routine_id text NOT NULL REFERENCES public.room_reminders(id) ON DELETE CASCADE,
    trigger_kind text NOT NULL CHECK (trigger_kind IN (
        'scheduled',
        'manual',
        'once_wait',
        'watch_pr',
        'webhook',
        'app_listener'
    )),
    status text NOT NULL CHECK (status IN (
        'running',
        'succeeded',
        'failed',
        'skipped_precheck',
        'skipped_overlap',
        'skipped_inactive',
        'skipped_missed_grace',
        'skipped_closed',
        'canceled'
    )),
    started_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    finished_at timestamp with time zone NULL,
    summary text NOT NULL DEFAULT '' CHECK (char_length(summary) <= 2000),
    error_message text NOT NULL DEFAULT '' CHECK (char_length(error_message) <= 2000),
    trigger_payload_summary text NOT NULL DEFAULT '' CHECK (char_length(trigger_payload_summary) <= 4000),
    run_session_id text NULL,
    message_id text NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_routine_runs_routine_started
    ON public.routine_runs (routine_id, started_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_routine_runs_tenant_status
    ON public.routine_runs (tenant_id, status);

CREATE INDEX IF NOT EXISTS idx_routine_runs_running
    ON public.routine_runs (routine_id, started_at DESC)
    WHERE status = 'running';

CREATE INDEX IF NOT EXISTS idx_routine_runs_message_id
    ON public.routine_runs (message_id)
    WHERE message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_routine_runs_run_session_id
    ON public.routine_runs (run_session_id)
    WHERE run_session_id IS NOT NULL;

ALTER TABLE public.proactive_pending_wakes
    ADD COLUMN IF NOT EXISTS routine_run_id text NULL
        REFERENCES public.routine_runs(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_proactive_pending_wakes_routine_run_id
    ON public.proactive_pending_wakes (routine_run_id)
    WHERE routine_run_id IS NOT NULL;

ALTER TABLE public.room_reminders
    ADD COLUMN IF NOT EXISTS work_item_id text NULL REFERENCES public.work_items(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS reasoning_effort_override text NULL,
    ADD COLUMN IF NOT EXISTS missed_run_grace_minutes integer NULL,
    ADD COLUMN IF NOT EXISTS runs_in_mode text NOT NULL DEFAULT 'room',
    ADD COLUMN IF NOT EXISTS results_to_mode text NOT NULL DEFAULT 'room';

ALTER TABLE public.room_reminders
    DROP CONSTRAINT IF EXISTS room_reminders_reasoning_effort_override_check,
    ADD CONSTRAINT room_reminders_reasoning_effort_override_check CHECK (
        reasoning_effort_override IS NULL
        OR reasoning_effort_override IN ('low', 'medium', 'high', 'xhigh')
    ) NOT VALID,
    DROP CONSTRAINT IF EXISTS room_reminders_missed_run_grace_minutes_check,
    ADD CONSTRAINT room_reminders_missed_run_grace_minutes_check CHECK (
        missed_run_grace_minutes IS NULL
        OR (missed_run_grace_minutes >= 1 AND missed_run_grace_minutes <= 10080)
    ) NOT VALID,
    DROP CONSTRAINT IF EXISTS room_reminders_runs_in_mode_check,
    ADD CONSTRAINT room_reminders_runs_in_mode_check CHECK (
        runs_in_mode IN ('room', 'new_thread', 'fresh_session')
    ) NOT VALID,
    DROP CONSTRAINT IF EXISTS room_reminders_results_to_mode_check,
    ADD CONSTRAINT room_reminders_results_to_mode_check CHECK (
        results_to_mode IN ('room', 'thread', 'none')
    ) NOT VALID,
    DROP CONSTRAINT IF EXISTS room_reminders_last_fire_status_check,
    ADD CONSTRAINT room_reminders_last_fire_status_check CHECK (
        last_fire_status IS NULL OR last_fire_status IN (
            'fired',
            'skipped_precheck',
            'skipped_overlap',
            'skipped_inactive',
            'skipped_closed',
            'skipped_missed_grace',
            'event_triggered',
            'deadline_triggered'
        )
    ) NOT VALID;

ALTER TABLE public.room_reminders
    VALIDATE CONSTRAINT room_reminders_reasoning_effort_override_check,
    VALIDATE CONSTRAINT room_reminders_missed_run_grace_minutes_check,
    VALIDATE CONSTRAINT room_reminders_runs_in_mode_check,
    VALIDATE CONSTRAINT room_reminders_results_to_mode_check,
    VALIDATE CONSTRAINT room_reminders_last_fire_status_check;

CREATE INDEX IF NOT EXISTS idx_room_reminders_work_item_id
    ON public.room_reminders (tenant_id, work_item_id)
    WHERE work_item_id IS NOT NULL;

ALTER TABLE public.agent_look_around_configs
    ADD COLUMN IF NOT EXISTS focus_prompt text NULL;

ALTER TABLE public.agent_look_around_configs
    DROP CONSTRAINT IF EXISTS agent_look_around_configs_focus_prompt_check,
    ADD CONSTRAINT agent_look_around_configs_focus_prompt_check CHECK (
        focus_prompt IS NULL OR char_length(focus_prompt) <= 1000
    ) NOT VALID;

ALTER TABLE public.agent_look_around_configs
    VALIDATE CONSTRAINT agent_look_around_configs_focus_prompt_check;

ALTER TABLE public.webhook_deliveries
    ADD COLUMN IF NOT EXISTS sanitized_headers jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.webhook_deliveries
    DROP CONSTRAINT IF EXISTS webhook_deliveries_sanitized_headers_check,
    ADD CONSTRAINT webhook_deliveries_sanitized_headers_check CHECK (
        jsonb_typeof(sanitized_headers) = 'object'
    ) NOT VALID;

ALTER TABLE public.webhook_deliveries
    VALIDATE CONSTRAINT webhook_deliveries_sanitized_headers_check;

-- +goose Down
ALTER TABLE public.webhook_deliveries
    DROP CONSTRAINT IF EXISTS webhook_deliveries_sanitized_headers_check,
    DROP COLUMN IF EXISTS sanitized_headers;

ALTER TABLE public.agent_look_around_configs
    DROP CONSTRAINT IF EXISTS agent_look_around_configs_focus_prompt_check,
    DROP COLUMN IF EXISTS focus_prompt;

DROP INDEX IF EXISTS public.idx_room_reminders_work_item_id;

UPDATE public.room_reminders
SET last_fire_status = 'skipped_closed'
WHERE last_fire_status = 'skipped_missed_grace';

ALTER TABLE public.room_reminders
    DROP CONSTRAINT IF EXISTS room_reminders_last_fire_status_check,
    ADD CONSTRAINT room_reminders_last_fire_status_check CHECK (
        last_fire_status IS NULL OR last_fire_status IN (
            'fired',
            'skipped_precheck',
            'skipped_overlap',
            'skipped_inactive',
            'skipped_closed',
            'event_triggered',
            'deadline_triggered'
        )
    ) NOT VALID;

ALTER TABLE public.room_reminders
    VALIDATE CONSTRAINT room_reminders_last_fire_status_check;

ALTER TABLE public.room_reminders
    DROP CONSTRAINT IF EXISTS room_reminders_results_to_mode_check,
    DROP CONSTRAINT IF EXISTS room_reminders_runs_in_mode_check,
    DROP CONSTRAINT IF EXISTS room_reminders_missed_run_grace_minutes_check,
    DROP CONSTRAINT IF EXISTS room_reminders_reasoning_effort_override_check,
    DROP COLUMN IF EXISTS results_to_mode,
    DROP COLUMN IF EXISTS runs_in_mode,
    DROP COLUMN IF EXISTS missed_run_grace_minutes,
    DROP COLUMN IF EXISTS reasoning_effort_override,
    DROP COLUMN IF EXISTS work_item_id;

DROP INDEX IF EXISTS public.idx_proactive_pending_wakes_routine_run_id;

ALTER TABLE public.proactive_pending_wakes
    DROP COLUMN IF EXISTS routine_run_id;

DROP TABLE IF EXISTS public.routine_runs;
