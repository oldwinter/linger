-- +goose Up
-- Validate NOT VALID check constraints added by 01009 in a separate
-- transaction so validation runs under SHARE UPDATE EXCLUSIVE without
-- extending 01009's ACCESS EXCLUSIVE lock across table scans.

ALTER TABLE public.room_reminders
    VALIDATE CONSTRAINT room_reminders_event_upgrade_rollback_cadence_check,
    VALIDATE CONSTRAINT room_reminders_last_fire_status_check,
    VALIDATE CONSTRAINT room_reminders_wait_event_source_check;

ALTER TABLE public.routine_runs
    VALIDATE CONSTRAINT routine_runs_status_check;

-- +goose Down
-- Constraint validation is a non-destructive metadata transition; rolling back
-- 01010 leaves constraints valid until 01009's Down migration reverts them.
SELECT 1;
