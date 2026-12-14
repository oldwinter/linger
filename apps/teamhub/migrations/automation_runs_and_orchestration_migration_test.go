package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestAutomationRunsAndOrchestrationMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01002_automation_runs_and_orchestration.sql")
	if err != nil {
		t.Fatalf("read 01002_automation_runs_and_orchestration.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01002_automation_runs_and_orchestration.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01002_automation_runs_and_orchestration.sql missing -- +goose Up header")
	}
	for _, needle := range []string{
		"CREATE TABLE IF NOT EXISTS public.routine_runs",
		"REFERENCES public.room_reminders(id) ON DELETE CASCADE",
		"cancellation_requested_at timestamp with time zone NULL",
		"'skipped_inactive'",
		"idx_routine_runs_routine_started",
		"idx_routine_runs_tenant_status",
		"idx_routine_runs_running",
		"ALTER TABLE public.proactive_pending_wakes",
		"routine_run_id text NULL",
		"REFERENCES public.routine_runs(id) ON DELETE SET NULL",
		"CREATE UNIQUE INDEX IF NOT EXISTS idx_proactive_pending_wakes_routine_run_id",
		"work_item_id text NULL REFERENCES public.work_items(id) ON DELETE SET NULL",
		"reasoning_effort_override text NULL",
		"missed_run_grace_minutes integer NULL",
		"runs_in_mode text NOT NULL DEFAULT 'room'",
		"results_to_mode text NOT NULL DEFAULT 'room'",
		"skipped_missed_grace",
		"NOT VALID",
		"idx_room_reminders_work_item_id",
		"ALTER TABLE public.agent_look_around_configs",
		"focus_prompt text NULL",
		"ALTER TABLE public.webhook_deliveries",
		"sanitized_headers jsonb NOT NULL DEFAULT '{}'::jsonb",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("01002 up migration missing %q", needle)
		}
	}
	var nonCommentLines []string
	for _, line := range strings.Split(upPart, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "--") {
			continue
		}
		nonCommentLines = append(nonCommentLines, trimmed)
	}
	if strings.Contains(strings.ToUpper(strings.Join(nonCommentLines, "\n")), "VALIDATE CONSTRAINT") {
		t.Errorf("01002 up migration must NOT run VALIDATE CONSTRAINT in the same transaction as ALTER TABLE ADD CONSTRAINT")
	}

	rawValidate, err := os.ReadFile("01003_automation_runs_validate.sql")
	if err != nil {
		t.Fatalf("read 01003_automation_runs_validate.sql: %v", err)
	}
	validateUp, validateDown, ok := strings.Cut(string(rawValidate), "-- +goose Down")
	if !ok || !strings.Contains(validateUp, "-- +goose Up") || strings.TrimSpace(validateDown) == "" {
		t.Fatal("01003_automation_runs_validate.sql missing -- +goose Up or -- +goose Down section")
	}
	for _, needle := range []string{
		"VALIDATE CONSTRAINT room_reminders_reasoning_effort_override_check",
		"VALIDATE CONSTRAINT room_reminders_missed_run_grace_minutes_check",
		"VALIDATE CONSTRAINT room_reminders_runs_in_mode_check",
		"VALIDATE CONSTRAINT room_reminders_results_to_mode_check",
		"VALIDATE CONSTRAINT room_reminders_last_fire_status_check",
		"VALIDATE CONSTRAINT agent_look_around_configs_focus_prompt_check",
		"VALIDATE CONSTRAINT webhook_deliveries_sanitized_headers_check",
	} {
		if !strings.Contains(validateUp, needle) {
			t.Errorf("01003 up migration missing %q", needle)
		}
	}
	for _, needle := range []string{
		"DROP COLUMN IF EXISTS sanitized_headers",
		"DROP COLUMN IF EXISTS focus_prompt",
		"DROP INDEX IF EXISTS public.idx_room_reminders_work_item_id",
		"DROP COLUMN IF EXISTS results_to_mode",
		"DROP COLUMN IF EXISTS runs_in_mode",
		"DROP COLUMN IF EXISTS missed_run_grace_minutes",
		"DROP COLUMN IF EXISTS reasoning_effort_override",
		"DROP COLUMN IF EXISTS work_item_id",
		"DROP INDEX IF EXISTS public.idx_proactive_pending_wakes_routine_run_id",
		"DROP COLUMN IF EXISTS routine_run_id",
		"DROP TABLE IF EXISTS public.routine_runs",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("down migration missing %q", needle)
		}
	}
}
