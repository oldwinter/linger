package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestAutomationEventListenersMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01005_automation_event_listeners.sql")
	if err != nil {
		t.Fatalf("read 01005_automation_event_listeners.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01005_automation_event_listeners.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01005_automation_event_listeners.sql missing -- +goose Up header")
	}
	for _, needle := range []string{
		"ADD COLUMN IF NOT EXISTS event_rules jsonb NULL",
		"ADD COLUMN IF NOT EXISTS event_owner_actor_id text NULL",
		"room_reminders_event_owner_actor_fk",
		"'event_listener'::text",
		"cadence_kind IS NOT NULL",
		"event_owner_actor_id IS NOT NULL",
		"precheck_command IS NULL",
		"jsonb_array_length(event_rules) BETWEEN 1 AND 8",
		"cadence_kind IS DISTINCT FROM 'event_listener'::text",
		"idx_room_reminders_event_listener_tenant",
		"ADD COLUMN IF NOT EXISTS folded_event_count integer NOT NULL DEFAULT 0",
		"ADD COLUMN IF NOT EXISTS fold_key text NULL",
		"ADD COLUMN IF NOT EXISTS routine_revision bigint NULL",
		"folded_event_count BETWEEN 0 AND 20",
		"idx_routine_runs_running_fold_key",
		"CREATE TABLE IF NOT EXISTS public.routine_run_messages",
		"CREATE TABLE IF NOT EXISTS public.routine_event_listener_receipts",
		"disposition text NOT NULL DEFAULT 'delivered'",
		"CREATE OR REPLACE FUNCTION place_agent_inbox_input",
		"IF v_msg_routine_run_id IS NOT NULL THEN",
		"'routed_event_listener'",
		"NOT VALID",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("01005 up migration missing %q", needle)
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
		t.Errorf("01005 up migration must NOT run VALIDATE CONSTRAINT in the same transaction as ALTER TABLE ADD CONSTRAINT")
	}

	rawValidate, err := os.ReadFile("01006_automation_event_listeners_validate.sql")
	if err != nil {
		t.Fatalf("read 01006_automation_event_listeners_validate.sql: %v", err)
	}
	validateUp, validateDown, ok := strings.Cut(string(rawValidate), "-- +goose Down")
	if !ok || !strings.Contains(validateUp, "-- +goose Up") || strings.TrimSpace(validateDown) == "" {
		t.Fatal("01006_automation_event_listeners_validate.sql missing -- +goose Up or -- +goose Down section")
	}
	for _, needle := range []string{
		"VALIDATE CONSTRAINT room_reminders_event_owner_actor_fk",
		"VALIDATE CONSTRAINT room_reminders_cadence_kind_check",
		"VALIDATE CONSTRAINT room_reminders_cadence_shape",
		"VALIDATE CONSTRAINT room_reminders_enabled_shape",
		"VALIDATE CONSTRAINT routine_runs_trigger_kind_check",
		"VALIDATE CONSTRAINT routine_runs_folded_event_count_check",
		"VALIDATE CONSTRAINT routine_runs_fold_key_check",
		"VALIDATE CONSTRAINT routine_runs_routine_revision_check",
		"VALIDATE CONSTRAINT webhook_deliveries_status_check",
	} {
		if !strings.Contains(validateUp, needle) {
			t.Errorf("01006 up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"RAISE EXCEPTION",
		"DROP TABLE IF EXISTS public.routine_event_listener_receipts",
		"DROP TABLE IF EXISTS public.routine_run_messages",
		"DROP INDEX IF EXISTS public.idx_routine_runs_running_fold_key",
		"DROP COLUMN IF EXISTS routine_revision",
		"DROP COLUMN IF EXISTS fold_key",
		"DROP COLUMN IF EXISTS folded_event_count",
		"DROP INDEX IF EXISTS public.idx_room_reminders_event_listener_tenant",
		"DROP CONSTRAINT IF EXISTS room_reminders_event_owner_actor_fk",
		"DROP COLUMN IF EXISTS event_owner_actor_id",
		"DROP COLUMN IF EXISTS event_rules",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("01005 down migration missing %q", needle)
		}
	}
	if strings.Contains(downPart, "DELETE FROM public.room_reminders") || strings.Contains(downPart, "DELETE FROM public.routine_runs") {
		t.Errorf("01005 down migration must fail closed instead of destructively deleting historical routines or runs")
	}
}
