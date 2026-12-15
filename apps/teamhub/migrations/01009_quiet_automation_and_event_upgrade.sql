-- +goose Up
-- Quiet Automation Contract (quiet_when_unchanged, fail_loud_on_missing_source,
-- last_quiet_run_at, skipped_quiet, failed_missing_source) and Schedule-to-Event
-- Upgrade Advisor persistence (dismissal timestamp, reversible rollback cadence
-- snapshot, and connected channel wait_event_source).
--
-- Goose executes this migration inside a single transaction. New or updated CHECK
-- constraints are added NOT VALID here and validated in
-- 01010_quiet_automation_and_event_upgrade_validate.sql in a separate transaction
-- so ACCESS EXCLUSIVE locks from ALTER TABLE are released before table scans.

ALTER TABLE public.room_reminders
    ADD COLUMN IF NOT EXISTS quiet_when_unchanged boolean NOT NULL DEFAULT true,
    ADD COLUMN IF NOT EXISTS fail_loud_on_missing_source boolean NOT NULL DEFAULT true,
    ADD COLUMN IF NOT EXISTS last_quiet_run_at timestamp with time zone NULL,
    ADD COLUMN IF NOT EXISTS event_upgrade_dismissed_at timestamp with time zone NULL,
    ADD COLUMN IF NOT EXISTS event_upgrade_rollback_cadence jsonb NULL;

ALTER TABLE public.room_reminders
    DROP CONSTRAINT IF EXISTS room_reminders_event_upgrade_rollback_cadence_check,
    ADD CONSTRAINT room_reminders_event_upgrade_rollback_cadence_check CHECK (
        event_upgrade_rollback_cadence IS NULL
        OR jsonb_typeof(event_upgrade_rollback_cadence) = 'object'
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
            'skipped_quiet',
            'failed_missing_source',
            'event_triggered',
            'deadline_triggered'
        )
    ) NOT VALID,
    DROP CONSTRAINT IF EXISTS room_reminders_wait_event_source_check,
    ADD CONSTRAINT room_reminders_wait_event_source_check CHECK (
        wait_event_source IS NULL OR wait_event_source IN (
            'github',
            'linear',
            'webhook',
            'channel',
            'quota_reset'
        )
    ) NOT VALID;

ALTER TABLE public.routine_runs
    DROP CONSTRAINT IF EXISTS routine_runs_status_check,
    ADD CONSTRAINT routine_runs_status_check CHECK (
        status IN (
            'running',
            'succeeded',
            'failed',
            'skipped_precheck',
            'skipped_overlap',
            'skipped_inactive',
            'skipped_missed_grace',
            'skipped_closed',
            'skipped_quiet',
            'failed_missing_source',
            'canceled'
        )
    ) NOT VALID;

-- +goose Down
UPDATE public.routine_runs
SET status = 'succeeded'
WHERE status = 'skipped_quiet';

UPDATE public.routine_runs
SET status = 'failed'
WHERE status = 'failed_missing_source';

ALTER TABLE public.routine_runs
    DROP CONSTRAINT IF EXISTS routine_runs_status_check,
    ADD CONSTRAINT routine_runs_status_check CHECK (
        status IN (
            'running',
            'succeeded',
            'failed',
            'skipped_precheck',
            'skipped_overlap',
            'skipped_inactive',
            'skipped_missed_grace',
            'skipped_closed',
            'canceled'
        )
    ) NOT VALID;

ALTER TABLE public.routine_runs
    VALIDATE CONSTRAINT routine_runs_status_check;

UPDATE public.room_reminders
SET last_fire_status = 'fired'
WHERE last_fire_status IN ('skipped_quiet', 'failed_missing_source');

UPDATE public.room_reminders
SET wait_event_source = 'webhook'
WHERE wait_event_source = 'channel';

ALTER TABLE public.room_reminders
    DROP CONSTRAINT IF EXISTS room_reminders_wait_event_source_check,
    ADD CONSTRAINT room_reminders_wait_event_source_check CHECK (
        wait_event_source IS NULL OR wait_event_source IN (
            'github',
            'linear',
            'webhook',
            'quota_reset'
        )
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
    VALIDATE CONSTRAINT room_reminders_wait_event_source_check,
    VALIDATE CONSTRAINT room_reminders_last_fire_status_check;

ALTER TABLE public.room_reminders
    DROP CONSTRAINT IF EXISTS room_reminders_event_upgrade_rollback_cadence_check,
    DROP COLUMN IF EXISTS event_upgrade_rollback_cadence,
    DROP COLUMN IF EXISTS event_upgrade_dismissed_at,
    DROP COLUMN IF EXISTS last_quiet_run_at,
    DROP COLUMN IF EXISTS fail_loud_on_missing_source,
    DROP COLUMN IF EXISTS quiet_when_unchanged;
