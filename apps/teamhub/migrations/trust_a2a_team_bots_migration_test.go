package migrations_test

import (
	"math"
	"os"
	"strings"
	"testing"

	"github.com/pressly/goose/v3"
)

func TestTrustA2AAndTeamBotsMigration01007UpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01007_trust_a2a_and_team_bots.sql")
	if err != nil {
		t.Fatalf("read 01007_trust_a2a_and_team_bots.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01007 migration missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01007 migration missing -- +goose Up header")
	}

	for _, needle := range []string{
		"CREATE TABLE IF NOT EXISTS public.trust_local_identities",
		"CREATE TABLE IF NOT EXISTS public.trust_peer_invites",
		"CREATE TABLE IF NOT EXISTS public.trust_peers",
		"trust_peers_active_requires_mutual_consent",
		"CREATE TABLE IF NOT EXISTS public.trust_group_contexts",
		"CHECK (allow_personal_memory = false)",
		"CHECK (allow_local_vault = false)",
		"CHECK (allow_personal_connectors = false)",
		"CREATE TABLE IF NOT EXISTS public.trust_group_messages",
		"CREATE TABLE IF NOT EXISTS public.trust_a2a_exchanges",
		"CREATE TABLE IF NOT EXISTS public.team_bots",
		"CREATE TABLE IF NOT EXISTS public.team_bot_private_sessions",
		"CREATE TABLE IF NOT EXISTS public.team_bot_private_messages",
		"CREATE TABLE IF NOT EXISTS public.team_bot_private_memories",
		"CREATE TABLE IF NOT EXISTS public.team_bot_private_connectors",
		"CREATE TABLE IF NOT EXISTS public.team_bot_knowledge_contributions",
		"CREATE TABLE IF NOT EXISTS public.team_bot_shared_knowledge",
		"CREATE TABLE IF NOT EXISTS public.team_bot_leak_audit_events",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("01007 up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"DROP TABLE IF EXISTS public.team_bot_leak_audit_events",
		"DROP TABLE IF EXISTS public.team_bot_shared_knowledge",
		"DROP TABLE IF EXISTS public.team_bot_knowledge_contributions",
		"DROP TABLE IF EXISTS public.team_bot_private_connectors",
		"DROP TABLE IF EXISTS public.team_bot_private_memories",
		"DROP TABLE IF EXISTS public.team_bot_private_messages",
		"DROP TABLE IF EXISTS public.team_bot_private_sessions",
		"DROP TABLE IF EXISTS public.team_bots",
		"DROP TABLE IF EXISTS public.trust_a2a_exchanges",
		"DROP TABLE IF EXISTS public.trust_group_messages",
		"DROP TABLE IF EXISTS public.trust_group_contexts",
		"DROP TABLE IF EXISTS public.trust_peers",
		"DROP TABLE IF EXISTS public.trust_peer_invites",
		"DROP TABLE IF EXISTS public.trust_local_identities",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("01007 down migration missing %q", needle)
		}
	}
}

func TestTrustA2AAndTeamBotsMigration01007DiscoveredByGoose(t *testing.T) {
	t.Parallel()

	collected, err := goose.CollectMigrations(".", 0, math.MaxInt64)
	if err != nil {
		t.Fatalf("goose.CollectMigrations: %v", err)
	}
	found := false
	for _, m := range collected {
		if m.Version == 1007 {
			found = true
			break
		}
	}
	if !found {
		t.Fatal("expected migration version 1007 in Goose migration list")
	}
}
