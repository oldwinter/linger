package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestPreserveForkLocalRuntimesAndChannelsMigration(t *testing.T) {
	raw, err := os.ReadFile("01056_preserve_fork_local_runtimes_and_channels.sql")
	if err != nil {
		t.Fatalf("read 01056_preserve_fork_local_runtimes_and_channels.sql: %v", err)
	}
	sql := string(raw)
	upPart, downPart, ok := strings.Cut(sql, "-- +goose Down")
	if !ok {
		t.Fatal("migration missing -- +goose Down section")
	}
	for _, needle := range []string{
		"agent_registrations_placement_check",
		"agent_registrations_pending_runtime_switch_check",
		"system_model_routes_runtime_type_check",
		"local_computer_subscription_accounts_runtime_check",
		"im_channel_pending_revokes_provider_check",
		"'gemini'",
		"'cursor'",
		"'opencode'",
		"'hermes'",
		"'dsh'",
		"'acp'",
		"^plugin\\.",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("Up migration missing %q", needle)
		}
	}
	if !strings.Contains(downPart, "forward-only") {
		t.Errorf("Down migration should declare forward-only guard")
	}
}
