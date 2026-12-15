package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestSecureFormDecisionKindMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01012_secure_form_decision_kind.sql")
	if err != nil {
		t.Fatalf("read 01012_secure_form_decision_kind.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01012_secure_form_decision_kind.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01012_secure_form_decision_kind.sql missing -- +goose Up header")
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
		"'cli_action_confirmation'",
		"'cloud_escalation_privacy'",
	}
	for _, kind := range existingKinds {
		if !strings.Contains(upPart, kind) {
			t.Errorf("up migration missing existing decision kind %s", kind)
		}
		if !strings.Contains(downPart, kind) {
			t.Errorf("down migration missing existing decision kind %s", kind)
		}
	}
	if !strings.Contains(upPart, "'secure_form'") {
		t.Fatal("up migration missing 'secure_form'")
	}
	if !strings.Contains(downPart, "DELETE FROM public.decisions WHERE kind = 'secure_form';") {
		t.Fatal("down migration must delete secure_form rows before restoring decisions_kind_check")
	}
	_, downCheck, ok := strings.Cut(downPart, "ADD CONSTRAINT decisions_kind_check")
	if !ok {
		t.Fatal("down migration missing ADD CONSTRAINT decisions_kind_check")
	}
	if strings.Contains(downCheck, "'secure_form'") {
		t.Fatal("down migration constraint must not retain 'secure_form'")
	}
}
