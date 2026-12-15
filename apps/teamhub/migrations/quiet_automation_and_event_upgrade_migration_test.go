package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestQuietAutomationAndEventUpgradeMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01009_quiet_automation_and_event_upgrade.sql")
	if err != nil {
		t.Fatalf("read 01009_quiet_automation_and_event_upgrade.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01009_quiet_automation_and_event_upgrade.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01009_quiet_automation_and_event_upgrade.sql missing -- +goose Up header")
	}
	for _, needle := range []string{
		"quiet_when_unchanged boolean NOT NULL DEFAULT true",
		"fail_loud_on_missing_source boolean NOT NULL DEFAULT true",
		"last_quiet_run_at timestamp with time zone NULL",
		"event_upgrade_dismissed_at timestamp with time zone NULL",
		"event_upgrade_rollback_cadence jsonb NULL",
		"'skipped_quiet'",
		"'failed_missing_source'",
		"'channel'",
		"NOT VALID",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("01009 up migration missing %q", needle)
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
		t.Errorf("01009 up migration must NOT run VALIDATE CONSTRAINT in the same transaction as ALTER TABLE ADD CONSTRAINT")
	}

	rawValidate, err := os.ReadFile("01010_quiet_automation_and_event_upgrade_validate.sql")
	if err != nil {
		t.Fatalf("read 01010_quiet_automation_and_event_upgrade_validate.sql: %v", err)
	}
	validateUp, validateDown, ok := strings.Cut(string(rawValidate), "-- +goose Down")
	if !ok || !strings.Contains(validateUp, "-- +goose Up") || strings.TrimSpace(validateDown) == "" {
		t.Fatal("01010_quiet_automation_and_event_upgrade_validate.sql missing -- +goose Up or -- +goose Down section")
	}
	for _, needle := range []string{
		"VALIDATE CONSTRAINT room_reminders_event_upgrade_rollback_cadence_check",
		"VALIDATE CONSTRAINT room_reminders_last_fire_status_check",
		"VALIDATE CONSTRAINT room_reminders_wait_event_source_check",
		"VALIDATE CONSTRAINT routine_runs_status_check",
	} {
		if !strings.Contains(validateUp, needle) {
			t.Errorf("01010 up migration missing %q", needle)
		}
	}
	for _, needle := range []string{
		"DROP COLUMN IF EXISTS event_upgrade_rollback_cadence",
		"DROP COLUMN IF EXISTS event_upgrade_dismissed_at",
		"DROP COLUMN IF EXISTS last_quiet_run_at",
		"DROP COLUMN IF EXISTS fail_loud_on_missing_source",
		"DROP COLUMN IF EXISTS quiet_when_unchanged",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("down migration missing %q", needle)
		}
	}
}
