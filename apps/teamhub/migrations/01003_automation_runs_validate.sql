-- +goose Up
-- Validate NOT VALID check constraints added by 01002 in a separate
-- transaction so validation runs under SHARE UPDATE EXCLUSIVE without
-- extending 01002's ACCESS EXCLUSIVE lock across table scans.

ALTER TABLE public.room_reminders
    VALIDATE CONSTRAINT room_reminders_reasoning_effort_override_check,
    VALIDATE CONSTRAINT room_reminders_missed_run_grace_minutes_check,
    VALIDATE CONSTRAINT room_reminders_runs_in_mode_check,
    VALIDATE CONSTRAINT room_reminders_results_to_mode_check,
    VALIDATE CONSTRAINT room_reminders_last_fire_status_check;

ALTER TABLE public.agent_look_around_configs
    VALIDATE CONSTRAINT agent_look_around_configs_focus_prompt_check;

ALTER TABLE public.webhook_deliveries
    VALIDATE CONSTRAINT webhook_deliveries_sanitized_headers_check;

-- +goose Down
-- Constraint validation is a non-destructive metadata transition; rolling back
-- 01003 leaves constraints valid until 01002's Down migration drops them.
SELECT 1;
