package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestHelperPurposesArchiveAndHandoffsMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("00979_helper_purposes_archive_and_handoffs.sql")
	if err != nil {
		t.Fatalf("read 00979_helper_purposes_archive_and_handoffs.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("00979_helper_purposes_archive_and_handoffs.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("00979_helper_purposes_archive_and_handoffs.sql missing -- +goose Up header")
	}

	for _, needle := range []string{
		"CHECK (status IN ('active', 'archived', 'revoked'))",
		"agent_registrations_archive_shape",
		"CHECK (helper_purpose IS NULL OR helper_purpose IN ('one_time_goal', 'ongoing_help', 'on_demand_qa'))",
		"agent_registrations_tenant_archived_idx",
		"CREATE TABLE public.helper_handoffs",
		"helper_handoffs_idempotency_idx",
		"CREATE TABLE public.agent_knowledge_sources",
		"agent_knowledge_sources_shape_check",
		"CREATE OR REPLACE FUNCTION public.agent_context_can_receive_inbox",
		"reg.status='active'",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"DROP TABLE IF EXISTS public.agent_knowledge_sources",
		"DROP TABLE IF EXISTS public.helper_handoffs",
		"DROP COLUMN IF EXISTS helper_purpose",
		"DROP COLUMN IF EXISTS archived_at",
		"CREATE OR REPLACE FUNCTION public.agent_context_can_receive_inbox",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("down migration missing %q", needle)
		}
	}
}
