-- +goose Up
-- Validate NOT VALID check and foreign key constraints added by 01013 in a
-- separate transaction so validation runs under SHARE UPDATE EXCLUSIVE without
-- extending 01013's ACCESS EXCLUSIVE lock across table scans.

ALTER TABLE public.room_reminders
    VALIDATE CONSTRAINT room_reminders_results_to_owner_actor_fk,
    VALIDATE CONSTRAINT room_reminders_cadence_kind_check,
    VALIDATE CONSTRAINT room_reminders_rrule_fire_count_check,
    VALIDATE CONSTRAINT room_reminders_cadence_shape,
    VALIDATE CONSTRAINT room_reminders_results_to_mode_check,
    VALIDATE CONSTRAINT room_reminders_results_to_shape,
    VALIDATE CONSTRAINT room_reminders_last_fire_status_check;

ALTER TABLE public.routine_runs
    VALIDATE CONSTRAINT routine_runs_results_to_owner_actor_fk,
    VALIDATE CONSTRAINT routine_runs_results_to_mode_check,
    VALIDATE CONSTRAINT routine_runs_results_to_shape,
    VALIDATE CONSTRAINT routine_runs_external_delivery_status_check,
    VALIDATE CONSTRAINT routine_runs_external_delivery_detail_check,
    VALIDATE CONSTRAINT routine_runs_webhook_endpoint_fk;

ALTER TABLE public.external_channel_bindings
    VALIDATE CONSTRAINT external_channel_bindings_revision_check;

-- +goose Down
-- Constraint validation is a non-destructive metadata transition; rolling back
-- 01014 leaves constraints valid until 01013's Down migration drops them.
SELECT 1;
