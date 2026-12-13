package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestAgentRuntimeStatusEventsUsageUpdatedMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01000_agent_runtime_status_events_usage_updated.sql")
	if err != nil {
		t.Fatalf("read 01000_agent_runtime_status_events_usage_updated.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01000_agent_runtime_status_events_usage_updated.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01000_agent_runtime_status_events_usage_updated.sql missing -- +goose Up header")
	}

	for _, needle := range []string{
		"DROP CONSTRAINT agent_runtime_status_events_metadata_check",
		"DROP CONSTRAINT agent_runtime_status_events_type_check",
		"ADD CONSTRAINT agent_runtime_status_events_metadata_check CHECK",
		"ADD CONSTRAINT agent_runtime_status_events_type_check CHECK",
		"'status.changed'::text, 'plan.updated'::text, 'usage.updated'::text",
		"'usage.updated'::text",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"DISABLE TRIGGER agent_runtime_status_event_guard",
		"DELETE FROM public.agent_runtime_status_events",
		"ENABLE TRIGGER agent_runtime_status_event_guard",
		"ADD CONSTRAINT agent_runtime_status_events_metadata_check CHECK",
		"ADD CONSTRAINT agent_runtime_status_events_type_check CHECK",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("down migration missing %q", needle)
		}
	}
}
