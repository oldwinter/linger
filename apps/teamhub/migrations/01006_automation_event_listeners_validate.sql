-- +goose Up
-- Validate NOT VALID check and foreign key constraints added by 01005 in a
-- separate transaction so validation runs under SHARE UPDATE EXCLUSIVE without
-- extending 01005's ACCESS EXCLUSIVE lock across table scans.

ALTER TABLE public.room_reminders
    VALIDATE CONSTRAINT room_reminders_event_owner_actor_fk,
    VALIDATE CONSTRAINT room_reminders_cadence_kind_check,
    VALIDATE CONSTRAINT room_reminders_cadence_shape,
    VALIDATE CONSTRAINT room_reminders_enabled_shape;

ALTER TABLE public.routine_runs
    VALIDATE CONSTRAINT routine_runs_trigger_kind_check,
    VALIDATE CONSTRAINT routine_runs_folded_event_count_check,
    VALIDATE CONSTRAINT routine_runs_fold_key_check,
    VALIDATE CONSTRAINT routine_runs_routine_revision_check;

ALTER TABLE public.webhook_deliveries
    VALIDATE CONSTRAINT webhook_deliveries_status_check;

-- +goose Down
-- Constraint validation is a non-destructive metadata transition; rolling back
-- 01006 leaves constraints valid until 01005's Down migration drops them.
SELECT 1;
