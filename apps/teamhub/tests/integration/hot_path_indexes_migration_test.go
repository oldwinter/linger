//go:build integration_migration_history

package integration_test

import (
	"context"
	"os"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pressly/goose/v3"
)

// TestHotPathIndexesMigration verifies migration 00939 creates all four
// hot-path indexes, that PostgreSQL's cost-based planner selects each index on
// realistic populated tables, and that goose Down/Up cleanly drops and
// reapplies every index on a populated database.
func TestHotPathIndexesMigration(t *testing.T) {
	ctx := context.Background()
	databaseURL := newEmptyDatabase(t, "hot_path_indexes")
	db := openMigrationTestDatabase(t, databaseURL)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 938); err != nil {
		t.Fatalf("goose UpTo 938: %v", err)
	}
	if _, err := provider.UpTo(ctx, 939); err != nil {
		t.Fatalf("goose UpTo 939: %v", err)
	}

	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	expectedIndexes := []string{
		"public.work_items_tenant_running_tasks_idx",
		"public.work_items_tenant_state_updated_idx",
		"public.agent_run_tokens_active_run_id_idx",
		"public.agent_run_tokens_active_agent_mgmt_idx",
	}

	assertIndexesPresence := func(want bool, phase string) {
		t.Helper()
		for _, idx := range expectedIndexes {
			var exists bool
			if err := pool.QueryRow(ctx, `SELECT to_regclass($1) IS NOT NULL`, idx).Scan(&exists); err != nil {
				t.Fatalf("%s: check index %s: %v", phase, idx, err)
			}
			if exists != want {
				t.Fatalf("%s: index %s exists=%v, want %v", phase, idx, exists, want)
			}
		}
	}

	assertIndexesPresence(true, "after UpTo 939")

	// Seed realistic cardinality (3,000 historical resolved tasks + 5 active tasks,
	// 3,000 run tokens across 50 agents / 1,500 runs) so PostgreSQL's real
	// cost-based planner chooses indexes without disabling seqscan.
	seedSQL := `
BEGIN;
INSERT INTO public.accounts (id, password_hash, email)
VALUES ('acc_plan', 'hash', 'plan@example.com');

INSERT INTO public.actors (id, tenant_id, kind, display_name, account_id, handle)
VALUES ('act_h_plan', 'ten_plan', 'human', 'Plan Human', 'acc_plan', NULL);

INSERT INTO public.actors (id, tenant_id, kind, display_name, account_id, handle)
SELECT 'act_a_plan_' || a, 'ten_plan', 'agent', 'Plan Agent ' || a, NULL, 'plan_agent_' || a
FROM generate_series(1, 50) AS a;

INSERT INTO public.work_items (
    id, tenant_id, number, kind, title, priority, state, resolution,
    created_by_actor_id, updated_by_actor_id, created_at, updated_at,
    task_execution_generation, task_execution_status, task_execution_revision,
    task_desired_control, task_control_revision, task_control_settled_revision,
    task_execution_updated_at, task_next_reconcile_at, task_lease_generation
)
SELECT
    'wi_plan_' || i,
    'ten_plan',
    i,
    'task',
    'Task ' || i,
    'medium',
    CASE WHEN i <= 2995 THEN 'resolved' ELSE 'in_progress' END,
    CASE WHEN i <= 2995 THEN 'completed' ELSE NULL END,
    'act_h_plan',
    'act_h_plan',
    now() - ((3001 - i) || ' seconds')::interval,
    now() - ((3001 - i) || ' seconds')::interval,
    1,
    CASE
        WHEN i <= 2995 THEN 'idle'
        WHEN i <= 2998 THEN 'running'
        ELSE 'waiting_for_approval'
    END,
    1,
    'run',
    0,
    0,
    now() - ((3001 - i) || ' seconds')::interval,
    now(),
    0
FROM generate_series(1, 3000) AS i;

INSERT INTO public.task_execution_generations (
    task_id, tenant_id, generation, result_agent_actor_id, spec, spec_hash
)
SELECT
    'wi_plan_' || i, 'ten_plan', 1, 'act_a_plan_' || ((i % 50) + 1),
    '{"prompt":"audit"}'::jsonb, decode(lpad(to_hex(i), 64, '0'), 'hex')
FROM generate_series(1, 3000) AS i;

INSERT INTO public.task_execution_participants (
    task_id, tenant_id, generation, actor_id, agent_management_id, execution_context_ref
)
SELECT
    'wi_plan_' || i, 'ten_plan', 1, 'act_a_plan_' || ((i % 50) + 1),
    'agt_plan_' || ((i % 50) + 1), '{}'::jsonb
FROM generate_series(1, 3000) AS i;

INSERT INTO public.agent_run_tokens (
    jti, tenant_id, agent_actor_id, agent_management_id, run_id,
    context_kind, context_id, assignment_revision, issued_at, expires_at, revoked_at
)
SELECT
    'jti_plan_' || i,
    'ten_plan',
    'act_a_plan_' || ((i % 50) + 1),
    'agt_plan_' || ((i % 50) + 1),
    'run_plan_' || ((i % 1500) + 1),
    'room',
    'room_plan_1',
    1,
    now() - ((3001 - i) || ' seconds')::interval,
    now() + interval '1 hour',
    CASE WHEN i <= 500 THEN now() - interval '1 minute' ELSE NULL END
FROM generate_series(1, 3000) AS i;
COMMIT;
ANALYZE public.work_items;
ANALYZE public.agent_run_tokens;
`
	if _, err := pool.Exec(ctx, seedSQL); err != nil {
		t.Fatalf("seed plan verification data: %v", err)
	}

	planCases := []struct {
		name      string
		wantIndex string
		query     string
	}{
		{
			name:      "ListTenantRunningTasks hot work_items predicate",
			wantIndex: "work_items_tenant_running_tasks_idx",
			query: `EXPLAIN SELECT id, title, created_at
				FROM public.work_items
				WHERE tenant_id = 'ten_plan'
				  AND kind = 'task'
				  AND archived_at IS NULL
				  AND NOT quiet
				  AND task_execution_status IN ('running', 'waiting_for_approval')
				ORDER BY created_at, id
				LIMIT 100`,
		},
		{
			name:      "ListWorkItemsForHuman active/completed state pagination",
			wantIndex: "work_items_tenant_state_updated_idx",
			query: `EXPLAIN SELECT id, state, updated_at
				FROM public.work_items
				WHERE tenant_id = 'ten_plan'
				  AND state = 'in_progress'
				  AND archived_at IS NULL
				  AND (updated_at, id) < (now(), 'wi_cursor')
				ORDER BY updated_at DESC, id DESC
				LIMIT 21`,
		},
		{
			name:      "revoke_agent_run_tokens_on_run_terminal trigger",
			wantIndex: "agent_run_tokens_active_run_id_idx",
			query: `EXPLAIN UPDATE public.agent_run_tokens
				SET revoked_at = COALESCE(revoked_at, clock_timestamp())
				WHERE run_id = 'run_plan_999'
				  AND revoked_at IS NULL`,
		},
		{
			name:      "RevokeAgent active run tokens lookup",
			wantIndex: "agent_run_tokens_active_agent_mgmt_idx",
			query: `EXPLAIN UPDATE public.agent_run_tokens
				SET revoked_at = clock_timestamp()
				WHERE agent_management_id = 'agt_plan_17'
				  AND revoked_at IS NULL`,
		},
	}

	for _, tc := range planCases {
		rows, err := pool.Query(ctx, tc.query)
		if err != nil {
			t.Fatalf("%s: explain failed: %v", tc.name, err)
		}
		var planLines []string
		for rows.Next() {
			var line string
			if err := rows.Scan(&line); err != nil {
				rows.Close()
				t.Fatalf("%s: scan explain line: %v", tc.name, err)
			}
			planLines = append(planLines, line)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			t.Fatalf("%s: explain rows err: %v", tc.name, err)
		}
		rows.Close()
		plan := strings.Join(planLines, "\n")
		if !strings.Contains(plan, tc.wantIndex) {
			t.Fatalf("%s: expected query plan to use %s, got:\n%s", tc.name, tc.wantIndex, plan)
		}
	}

	// Verify Down cleanly drops all four indexes and Up reapplies idempotently.
	if _, err := provider.DownTo(ctx, 938); err != nil {
		t.Fatalf("goose DownTo 938: %v", err)
	}
	assertIndexesPresence(false, "after DownTo 938")

	if _, err := provider.UpTo(ctx, 939); err != nil {
		t.Fatalf("reapply goose UpTo 939: %v", err)
	}
	assertIndexesPresence(true, "after reapply UpTo 939")
}
