package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestCompanionRecoveryEnvelopeMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01001_companion_recovery_envelope.sql")
	if err != nil {
		t.Fatalf("read 01001_companion_recovery_envelope.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01001_companion_recovery_envelope.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01001_companion_recovery_envelope.sql missing -- +goose Up header")
	}
	for _, needle := range []string{
		"ALTER TABLE public.companion_client_state",
		"recovery_wrapped_master_key bytea",
		"recovery_verify_tag text NOT NULL DEFAULT ''",
		"companion_client_state_autosync_idx",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("up migration missing %q", needle)
		}
	}
	for _, needle := range []string{
		"DROP INDEX IF EXISTS public.companion_client_state_autosync_idx",
		"DROP COLUMN IF EXISTS recovery_verify_tag",
		"DROP COLUMN IF EXISTS recovery_wrapped_master_key",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("down migration missing %q", needle)
		}
	}
}
