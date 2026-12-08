package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestCliActionConfirmationMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("00952_cli_action_confirmation.sql")
	if err != nil {
		t.Fatalf("read 00952_cli_action_confirmation.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("00952_cli_action_confirmation.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("00952_cli_action_confirmation.sql missing -- +goose Up header")
	}

	existingKinds := []string{
		"'connector_write'",
		"'agent_change'",
		"'question'",
		"'runtime_permission'",
		"'profile_setup_apps'",
		"'profile_setup_sources'",
		"'connection_auth'",
		"'provider_key'",
		"'browser_connection'",
		"'room_creation'",
		"'computer_permission'",
		"'search_key'",
		"'external_access_request'",
	}
	for _, kind := range existingKinds {
		if !strings.Contains(upPart, kind) {
			t.Errorf("up migration missing existing decision kind %s", kind)
		}
		if !strings.Contains(downPart, kind) {
			t.Errorf("down migration missing existing decision kind %s", kind)
		}
	}
	if !strings.Contains(upPart, "'cli_action_confirmation'") {
		t.Fatal("up migration missing 'cli_action_confirmation'")
	}
	if !strings.Contains(downPart, "DELETE FROM public.decisions WHERE kind = 'cli_action_confirmation';") {
		t.Fatal("down migration must delete cli_action_confirmation rows before restoring decisions_kind_check")
	}
	_, downCheck, ok := strings.Cut(downPart, "ADD CONSTRAINT decisions_kind_check")
	if !ok {
		t.Fatal("down migration missing ADD CONSTRAINT decisions_kind_check")
	}
	if strings.Contains(downCheck, "'cli_action_confirmation'") {
		t.Fatal("down migration constraint must not retain 'cli_action_confirmation'")
	}
}
