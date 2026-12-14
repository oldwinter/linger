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
		"'skipped_inactive'",
		"idx_routine_runs_routine_started",
		"idx_routine_runs_tenant_status",
		"idx_routine_runs_running",
		"ALTER TABLE public.proactive_pending_wakes",
		"routine_run_id text NULL",
		"REFERENCES public.routine_runs(id) ON DELETE SET NULL",
		"idx_proactive_pending_wakes_routine_run_id",
		"work_item_id text NULL REFERENCES public.work_items(id) ON DELETE SET NULL",
		"reasoning_effort_override text NULL",
		"missed_run_grace_minutes integer NULL",
		"runs_in_mode text NOT NULL DEFAULT 'room'",
		"results_to_mode text NOT NULL DEFAULT 'room'",
		"skipped_missed_grace",
		"NOT VALID",
		"VALIDATE CONSTRAINT room_reminders_last_fire_status_check",
		"idx_room_reminders_work_item_id",
		"ALTER TABLE public.agent_look_around_configs",
		"focus_prompt text NULL",
		"ALTER TABLE public.webhook_deliveries",
		"sanitized_headers jsonb NOT NULL DEFAULT '{}'::jsonb",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("up migration missing %q", needle)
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
