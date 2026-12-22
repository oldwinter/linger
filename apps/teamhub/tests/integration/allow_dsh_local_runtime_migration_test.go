package integration_test

import (
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/migrations"
)

func TestAllowDSHLocalRuntimeMigrationConstraints(t *testing.T) {
	allowParallelIntegrationTest(t)

	data, err := migrations.Files.ReadFile("01034_allow_dsh_local_runtime.sql")
	if err != nil {
		t.Fatalf("read 01034_allow_dsh_local_runtime.sql: %v", err)
	}
	upSQL, downSQL, found := strings.Cut(string(data), "-- +goose Down")
	if !found {
		t.Fatal("migration 01034 missing -- +goose Down section")
	}
	if !strings.Contains(downSQL, "forward-only") {
		t.Fatal("migration 01034 Down section must keep forward-only guard")
	}

	env, _, _ := newAnotherMeEnv(t)
	actorID := connectAnotherMeComputer(t, env, acmeTenant, "actor_acme_alice")

	// Re-applying the idempotent Up migration must succeed cleanly.
	if _, err := env.pool.Exec(t.Context(), upSQL); err != nil {
		t.Fatalf("re-apply 01034 migration: %v", err)
	}

	// 1. agent_registrations accepts 'dsh' for local_runtime_type and pending_runtime_type
	// with a valid pending_runtime_model, and rejects unsupported runtime names or missing model.
	if _, err := env.pool.Exec(t.Context(), `
		UPDATE agent_registrations
		SET local_runtime_type = 'dsh',
		    pending_runtime_type = 'dsh',
		    pending_runtime_model = 'deepseek-official/deepseek-chat'
		WHERE actor_id = $1
	`, actorID); err != nil {
		t.Fatalf("expected agent_registrations to accept dsh runtime and pending_runtime_model: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		UPDATE agent_registrations
		SET pending_runtime_type = 'dsh',
		    pending_runtime_model = NULL
		WHERE actor_id = $1
	`, actorID); err == nil {
		t.Fatal("expected agent_registrations pending_runtime_switch CHECK constraint to reject dsh without pending_runtime_model")
	}
	if _, err := env.pool.Exec(t.Context(), `
		UPDATE agent_registrations
		SET pending_runtime_type = 'bogus_runtime',
		    pending_runtime_model = 'some-model'
		WHERE actor_id = $1
	`, actorID); err == nil {
		t.Fatal("expected agent_registrations pending_runtime_switch CHECK constraint to reject bogus_runtime")
	}
	if _, err := env.pool.Exec(t.Context(), `
		UPDATE agent_registrations
		SET local_runtime_type = 'bogus_runtime'
		WHERE actor_id = $1
	`, actorID); err == nil {
		t.Fatal("expected agent_registrations placement CHECK constraint to reject bogus_runtime")
	}

	// 2. system_model_routes CHECK constraint accepts 'dsh' and rejects invalid values.
	var computerID string
	if err := env.pool.QueryRow(t.Context(), `
		SELECT computer_id FROM agent_registrations WHERE actor_id = $1
	`, actorID).Scan(&computerID); err != nil {
		t.Fatalf("query computer_id: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO system_model_routes (tenant_id, owner_actor_id, workload_kind, mode, computer_id, local_runtime_type)
		VALUES ($1, 'actor_acme_alice', 'triage', 'custom', $2, 'dsh')
		ON CONFLICT (tenant_id, owner_actor_id, workload_kind)
		DO UPDATE SET mode = 'custom', computer_id = EXCLUDED.computer_id, local_runtime_type = EXCLUDED.local_runtime_type
	`, acmeTenant, computerID); err != nil {
		t.Fatalf("expected system_model_routes CHECK constraint to accept dsh: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		UPDATE system_model_routes
		SET local_runtime_type = 'bogus_runtime'
		WHERE tenant_id = $1 AND owner_actor_id = 'actor_acme_alice' AND workload_kind = 'triage'
	`, acmeTenant); err == nil {
		t.Fatal("expected system_model_routes CHECK constraint to reject bogus_runtime")
	}

	// 3. local_computer_subscription_accounts (schema from migration 00929) accepts
	// 'dsh' with valid columns/status and rejects unsupported runtime values.
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO local_computer_subscription_accounts (id, computer_id, tenant_id, owner_actor_id, runtime, label, status)
		VALUES ('subacct_0123456789abcdef', $1, $2, 'actor_acme_alice', 'dsh', 'DeepSeek Primary', 'ready')
	`, computerID, acmeTenant); err != nil {
		t.Fatalf("expected local_computer_subscription_accounts CHECK constraint to accept dsh: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO local_computer_subscription_accounts (id, computer_id, tenant_id, owner_actor_id, runtime, label, status)
		VALUES ('subacct_fedcba9876543210', $1, $2, 'actor_acme_alice', 'bogus_runtime', 'Invalid Runtime', 'ready')
	`, computerID, acmeTenant); err == nil {
		t.Fatal("expected local_computer_subscription_accounts CHECK constraint to reject bogus_runtime")
	}
}
