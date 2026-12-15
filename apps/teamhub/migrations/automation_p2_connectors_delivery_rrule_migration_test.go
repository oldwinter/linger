package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestAutomationP2ConnectorsDeliveryRRuleMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01016_automation_p2_connectors_delivery_rrule.sql")
	if err != nil {
		t.Fatalf("read 01016_automation_p2_connectors_delivery_rrule.sql: %v", err)
	}
	upPart, downPart, ok := strings.Cut(string(raw), "-- +goose Down")
	if !ok {
		t.Fatal("01016 missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01016 missing -- +goose Up header")
	}
	for _, needle := range []string{
		"ADD COLUMN IF NOT EXISTS rrule text NULL",
		"ADD COLUMN IF NOT EXISTS rrule_dtstart timestamp with time zone NULL",
		"ADD COLUMN IF NOT EXISTS rrule_fire_count integer NOT NULL DEFAULT 0",
		"ADD COLUMN IF NOT EXISTS results_to_target text NULL",
		"ADD COLUMN IF NOT EXISTS results_to_owner_actor_id text NULL",
		"ADD COLUMN IF NOT EXISTS results_to_binding_snapshot jsonb NULL",
		"room_reminders_results_to_owner_actor_fk",
		"'rrule'::text",
		"'external_channel'",
		"'linear_issue'",
		"'rrule_completed'",
		"room_reminders_results_to_shape",
		"ADD COLUMN IF NOT EXISTS results_to_mode text NULL",
		"UPDATE public.routine_runs rr",
		"ADD COLUMN IF NOT EXISTS external_delivery_status text NULL",
		"ADD COLUMN IF NOT EXISTS external_delivery_detail text NOT NULL DEFAULT ''",
		"ADD COLUMN IF NOT EXISTS webhook_endpoint_id text NULL",
		"idx_routine_runs_running_webhook_endpoint",
		"ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 1",
		"ADD COLUMN IF NOT EXISTS managed boolean NOT NULL DEFAULT false",
		"CREATE TABLE IF NOT EXISTS public.managed_oauth_webhooks",
		"CREATE TABLE IF NOT EXISTS public.managed_oauth_webhook_cleanups",
		"CREATE TABLE IF NOT EXISTS public.managed_oauth_webhook_provisions",
		"callback_url text NOT NULL DEFAULT ''",
		"'uncertain'",
		"UPDATE public.room_reminders rem",
		"CREATE TABLE IF NOT EXISTS public.routine_external_deliveries",
		"idx_routine_external_deliveries_receipt",
		"CREATE OR REPLACE FUNCTION place_agent_inbox_input",
		"NOT VALID",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("01016 up migration missing %q", needle)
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
		t.Errorf("01016 up migration must NOT run VALIDATE CONSTRAINT in the same transaction as ALTER TABLE ADD CONSTRAINT")
	}

	rawValidate, err := os.ReadFile("01017_automation_p2_connectors_delivery_rrule_validate.sql")
	if err != nil {
		t.Fatalf("read 01017_automation_p2_connectors_delivery_rrule_validate.sql: %v", err)
	}
	validateUp, validateDown, ok := strings.Cut(string(rawValidate), "-- +goose Down")
	if !ok || !strings.Contains(validateUp, "-- +goose Up") || strings.TrimSpace(validateDown) == "" {
		t.Fatal("01017 missing -- +goose Up or -- +goose Down section")
	}
	for _, needle := range []string{
		"VALIDATE CONSTRAINT room_reminders_results_to_owner_actor_fk",
		"VALIDATE CONSTRAINT room_reminders_cadence_kind_check",
		"VALIDATE CONSTRAINT room_reminders_rrule_fire_count_check",
		"VALIDATE CONSTRAINT room_reminders_cadence_shape",
		"VALIDATE CONSTRAINT room_reminders_results_to_mode_check",
		"VALIDATE CONSTRAINT room_reminders_results_to_shape",
		"VALIDATE CONSTRAINT room_reminders_last_fire_status_check",
		"VALIDATE CONSTRAINT routine_runs_results_to_owner_actor_fk",
		"VALIDATE CONSTRAINT routine_runs_results_to_mode_check",
		"VALIDATE CONSTRAINT routine_runs_results_to_shape",
		"VALIDATE CONSTRAINT routine_runs_external_delivery_status_check",
		"VALIDATE CONSTRAINT routine_runs_external_delivery_detail_check",
		"VALIDATE CONSTRAINT routine_runs_webhook_endpoint_fk",
		"VALIDATE CONSTRAINT external_channel_bindings_revision_check",
	} {
		if !strings.Contains(validateUp, needle) {
			t.Errorf("01017 up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"LOCK TABLE public.room_reminders",
		"RAISE EXCEPTION",
		"routine_external_deliveries",
		"managed_oauth_webhooks",
		"managed_oauth_webhook_cleanups",
		"managed_oauth_webhook_provisions",
		"proactive_pending_wakes",
		"DROP TABLE IF EXISTS public.routine_external_deliveries",
		"DROP TABLE IF EXISTS public.managed_oauth_webhook_provisions",
		"DROP TABLE IF EXISTS public.managed_oauth_webhook_cleanups",
		"DROP TABLE IF EXISTS public.managed_oauth_webhooks",
		"DROP COLUMN IF EXISTS managed",
		"DROP COLUMN IF EXISTS webhook_endpoint_id",
		"DROP COLUMN IF EXISTS external_delivery_status",
		"DROP COLUMN IF EXISTS results_to_binding_snapshot",
		"DROP COLUMN IF EXISTS results_to_owner_actor_id",
		"DROP COLUMN IF EXISTS results_to_target",
		"DROP COLUMN IF EXISTS rrule_fire_count",
		"DROP COLUMN IF EXISTS rrule_dtstart",
		"DROP COLUMN IF EXISTS rrule",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("01016 down migration missing %q", needle)
		}
	}
	if strings.Contains(downPart, "DELETE FROM public.room_reminders") || strings.Contains(downPart, "DELETE FROM public.routine_runs") {
		t.Errorf("01016 down migration must fail closed instead of destructively deleting historical routines or runs")
	}
}
