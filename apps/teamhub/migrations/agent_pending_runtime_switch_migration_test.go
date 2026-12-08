package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestAgentPendingRuntimeSwitchMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("00958_agent_pending_runtime_switch.sql")
	if err != nil {
		t.Fatalf("read 00958_agent_pending_runtime_switch.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("00958_agent_pending_runtime_switch.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("00958_agent_pending_runtime_switch.sql missing -- +goose Up header")
	}

	for _, col := range []string{
		"pending_runtime_type",
		"pending_runtime_model",
		"pending_runtime_reasoning_effort",
	} {
		if !strings.Contains(upPart, "ADD COLUMN IF NOT EXISTS "+col) {
			t.Errorf("up migration missing idempotent ADD COLUMN IF NOT EXISTS %s", col)
		}
		if !strings.Contains(downPart, "DROP COLUMN IF EXISTS "+col) {
			t.Errorf("down migration missing DROP COLUMN IF EXISTS %s", col)
		}
	}
	if !strings.Contains(upPart, "agent_registrations_pending_runtime_switch_check") ||
		!strings.Contains(downPart, "DROP CONSTRAINT IF EXISTS agent_registrations_pending_runtime_switch_check") {
		t.Fatal("migration must add and drop agent_registrations_pending_runtime_switch_check symmetrically")
	}
	if !strings.Contains(upPart, "CREATE INDEX IF NOT EXISTS agent_registrations_pending_runtime_switch_idx") ||
		!strings.Contains(downPart, "DROP INDEX IF EXISTS agent_registrations_pending_runtime_switch_idx") {
		t.Fatal("migration must create and drop agent_registrations_pending_runtime_switch_idx symmetrically")
	}
}
