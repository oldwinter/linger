package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestMessageRuntimeDirectivesMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01044_message_runtime_directives.sql")
	if err != nil {
		t.Fatalf("read 01044_message_runtime_directives.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01044_message_runtime_directives.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01044_message_runtime_directives.sql missing -- +goose Up header")
	}

	for _, needle := range []string{
		"ADD COLUMN runtime_directives jsonb",
		"ADD COLUMN cancel_goal boolean NOT NULL DEFAULT false",
		"CREATE OR REPLACE FUNCTION public.agent_inbox_notification_payload",
		"'runtimeDirectives',message.runtime_directives",
		"'cancelGoal',nullif(message.cancel_goal,false)",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"CREATE OR REPLACE FUNCTION public.agent_inbox_notification_payload",
		"DROP COLUMN cancel_goal",
		"DROP COLUMN runtime_directives",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("down migration missing %q", needle)
		}
	}
	if strings.Contains(downPart, "'runtimeDirectives'") {
		t.Error("down migration should restore agent_inbox_notification_payload without runtimeDirectives")
	}
}
