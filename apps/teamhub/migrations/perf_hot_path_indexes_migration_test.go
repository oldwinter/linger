package migrations_test

import (
	"context"
	"database/sql"
	"fmt"
	"math"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
)

var (
	wave1BAddedIndexes = []string{
		"public.agent_runtime_inputs_invocation_msg_ids_gin_idx",
		"public.agent_runtime_inputs_source_message_id_idx",
		"public.team_bot_private_messages_bot_created_idx",
		"public.team_bot_private_messages_member_created_idx",
		"public.team_bot_private_memories_bot_updated_idx",
		"public.river_job_proactive_event_coalesce_idx",
		"public.idx_restart_recoveries_manual_expiry",
		"public.idx_restart_recoveries_auto_resumed",
		"public.proactive_pending_wakes_agent_undelivered_idx",
		"public.proactive_pending_wakes_routine_undelivered_idx",
		"public.webhook_endpoints_tenant_target_agent_idx",
		"public.trust_peers_pending_remote_host_idx",
		"public.enterprise_audit_events_org_category_seq_idx",
		"public.enterprise_audit_events_org_actor_seq_idx",
		"public.enterprise_audit_events_org_action_seq_idx",
		"public.room_reminders_polling_upgrade_sweep_idx",
		"public.enterprise_inference_tokens_org_created_idx",
	}

	wave1BDroppedRedundantIndexes = []string{
		"public.agent_skill_bindings_agent_idx",
		"public.document_placements_personal_list_idx",
		"memory_index.memory_index_sources_scope_idx",
		"public.room_routine_listeners_routine_idx",
		"public.task_execution_facts_task_idx",
		"public.task_subscriptions_routing_idx",
		"public.team_bot_private_connectors_member_idx",
		"public.voice_media_epochs_staging_prefix_idx",
		"public.agent_usage_buckets_tenant_day_idx",
		"public.enterprise_inference_usage_daily_org_date_idx",
		"public.life_flashback_dismissals_owner_date_idx",
	}

	wave1BDroppedMisalignedAuditIndexes = []string{
		"public.enterprise_audit_events_org_occurred_idx",
		"public.enterprise_audit_events_org_category_idx",
		"public.enterprise_audit_events_org_actor_idx",
		"public.enterprise_audit_events_org_action_idx",
	}
)

func stripSQLComments(sqlText string) string {
	var b strings.Builder
	for _, line := range strings.Split(sqlText, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "--") {
			continue
		}
		b.WriteString(trimmed)
		b.WriteByte('\n')
	}
	return b.String()
}

// TestPerfHotPathIndexesMigration01015UpAndDown verifies the static DDL structure
// and Up/Down symmetry of migration 01015_perf_hot_path_indexes.sql.
func TestPerfHotPathIndexesMigration01015UpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01015_perf_hot_path_indexes.sql")
	if err != nil {
		t.Fatalf("read 01015_perf_hot_path_indexes.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01015 migration missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01015 migration missing -- +goose Up header")
	}

	upSQL := stripSQLComments(upPart)
	downSQL := stripSQLComments(downPart)

	// Protective partial index must never be dropped.
	if strings.Contains(upSQL, "webhook_deliveries_rate_limit_idx") {
		t.Fatal("01015 up DDL must NOT reference or drop webhook_deliveries_rate_limit_idx")
	}
	if strings.Contains(downSQL, "webhook_deliveries_rate_limit_idx") {
		t.Fatal("01015 down DDL must NOT reference or drop webhook_deliveries_rate_limit_idx")
	}

	for _, qualified := range wave1BAddedIndexes {
		_, name, _ := strings.Cut(qualified, ".")
		if !strings.Contains(upSQL, "CREATE INDEX IF NOT EXISTS "+name) {
			t.Errorf("01015 up migration missing CREATE INDEX for %s", qualified)
		}
		if !strings.Contains(downSQL, "DROP INDEX IF EXISTS "+qualified) {
			t.Errorf("01015 down migration missing DROP INDEX for %s", qualified)
		}
	}

	allDropped := append([]string{}, wave1BDroppedRedundantIndexes...)
	allDropped = append(allDropped, wave1BDroppedMisalignedAuditIndexes...)
	for _, qualified := range allDropped {
		_, name, _ := strings.Cut(qualified, ".")
		if !strings.Contains(upSQL, "DROP INDEX IF EXISTS "+qualified) {
			t.Errorf("01015 up migration missing DROP INDEX for %s", qualified)
		}
		hasCreate := strings.Contains(downSQL, "CREATE INDEX IF NOT EXISTS "+name) ||
			strings.Contains(downSQL, "CREATE UNIQUE INDEX IF NOT EXISTS "+name)
		if !hasCreate {
			t.Errorf("01015 down migration missing symmetric restore CREATE INDEX for %s", qualified)
		}
	}

	if !strings.Contains(upSQL, "next_eligible_at ASC NULLS FIRST") {
		t.Error("01015 up migration missing optimized idx_restart_recoveries_due definition")
	}
	if !strings.Contains(downSQL, "(recovery_state, next_eligible_at)") {
		t.Error("01015 down migration missing original idx_restart_recoveries_due restoration")
	}
}

// TestPerfHotPathIndexesMigration01015DiscoveredByGoose verifies Goose collects version 1015.
func TestPerfHotPathIndexesMigration01015DiscoveredByGoose(t *testing.T) {
	t.Parallel()

	collected, err := goose.CollectMigrations(".", 0, math.MaxInt64)
	if err != nil {
		t.Fatalf("goose.CollectMigrations: %v", err)
	}
	found := false
	for _, m := range collected {
		if m.Version == 1015 {
			found = true
			break
		}
	}
	if !found {
		t.Fatal("expected migration version 1015 in Goose migration list")
	}
}

func openMigrationDB(t *testing.T, dsn string) *sql.DB {
	t.Helper()
	cfg, err := pgx.ParseConfig(dsn)
	if err != nil {
		t.Fatalf("parse database URL: %v", err)
	}
	db := stdlib.OpenDB(*cfg)
	t.Cleanup(func() { _ = db.Close() })
	return db
}

// TestPerfHotPathIndexesMigration01015LivePostgresUpDownUp exercises real
// PostgreSQL Up -> Down -> Up idempotency when TEST_DATABASE_URL is configured.
func TestPerfHotPathIndexesMigration01015LivePostgresUpDownUp(t *testing.T) {
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL not set; skipping live PostgreSQL Up->Down->Up check")
	}

	ctx := context.Background()
	controlCfg, err := pgx.ParseConfig(controlURL)
	if err != nil {
		t.Fatalf("parse TEST_DATABASE_URL: %v", err)
	}
	controlDB := openMigrationDB(t, controlURL)

	tempDBName := fmt.Sprintf("wave1b_mig_%d", time.Now().UnixNano())
	if _, err := controlDB.ExecContext(ctx, "CREATE DATABASE "+pgx.Identifier{tempDBName}.Sanitize()); err != nil {
		t.Fatalf("create temp database %s: %v", tempDBName, err)
	}
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = controlDB.ExecContext(cleanupCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{tempDBName}.Sanitize()+" WITH (FORCE)")
	})

	tempCfg := controlCfg.Copy()
	tempCfg.Database = tempDBName
	tempDB := stdlib.OpenDB(*tempCfg)
	t.Cleanup(func() { _ = tempDB.Close() })

	provider, err := goose.NewProvider(goose.DialectPostgres, tempDB, os.DirFS("."))
	if err != nil {
		t.Fatalf("goose.NewProvider: %v", err)
	}

	assertIndexExists := func(qualified string, want bool, phase string) {
		t.Helper()
		var exists bool
		if err := tempDB.QueryRowContext(ctx, `SELECT to_regclass($1) IS NOT NULL`, qualified).Scan(&exists); err != nil {
			t.Fatalf("%s: check index %s: %v", phase, qualified, err)
		}
		if exists != want {
			t.Fatalf("%s: index %s exists=%v, want %v", phase, qualified, exists, want)
		}
	}

	assertState := func(applied bool, phase string) {
		t.Helper()
		for _, idx := range wave1BAddedIndexes {
			assertIndexExists(idx, applied, phase)
		}
		for _, idx := range wave1BDroppedRedundantIndexes {
			assertIndexExists(idx, !applied, phase)
		}
		for _, idx := range wave1BDroppedMisalignedAuditIndexes {
			assertIndexExists(idx, !applied, phase)
		}
		// Protective partial index must ALWAYS be present in every state.
		assertIndexExists("public.webhook_deliveries_rate_limit_idx", true, phase)
		assertIndexExists("public.idx_restart_recoveries_due", true, phase)

		var dueDef string
		if err := tempDB.QueryRowContext(ctx, `SELECT pg_get_indexdef('public.idx_restart_recoveries_due'::regclass)`).Scan(&dueDef); err != nil {
			t.Fatalf("%s: read idx_restart_recoveries_due def: %v", phase, err)
		}
		if applied && !strings.Contains(dueDef, "NULLS FIRST") {
			t.Fatalf("%s: expected idx_restart_recoveries_due to use NULLS FIRST, got %q", phase, dueDef)
		}
		if !applied && !strings.Contains(dueDef, "(recovery_state, next_eligible_at)") {
			t.Fatalf("%s: expected original idx_restart_recoveries_due definition, got %q", phase, dueDef)
		}
	}

	if _, err := provider.UpTo(ctx, 1014); err != nil {
		t.Fatalf("goose UpTo 1014: %v", err)
	}
	assertState(false, "at 1014 before UpTo 1015")

	if _, err := provider.UpTo(ctx, 1015); err != nil {
		t.Fatalf("goose UpTo 1015: %v", err)
	}
	assertState(true, "after UpTo 1015")

	if _, err := provider.DownTo(ctx, 1014); err != nil {
		t.Fatalf("goose DownTo 1014: %v", err)
	}
	assertState(false, "after DownTo 1014")

	if _, err := provider.UpTo(ctx, 1015); err != nil {
		t.Fatalf("reapply goose UpTo 1015: %v", err)
	}
	assertState(true, "after reapply UpTo 1015")
}
