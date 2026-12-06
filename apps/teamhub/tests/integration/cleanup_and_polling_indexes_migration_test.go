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

// TestCleanupAndPollingHotPathIndexesMigration verifies migration 00940 creates
// all four cleanup/polling hot-path indexes, that PostgreSQL's real cost-based
// planner selects each expected index (including parameterized cleanup and
// generic cached plans) on populated tables, and that goose Down/Up cleanly
// drops and reapplies every index on a populated database.
func TestCleanupAndPollingHotPathIndexesMigration(t *testing.T) {
	ctx := context.Background()
	databaseURL := newEmptyDatabase(t, "cleanup_polling_indexes")
	db := openMigrationTestDatabase(t, databaseURL)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 939); err != nil {
		t.Fatalf("goose UpTo 939: %v", err)
	}
	if _, err := provider.UpTo(ctx, 940); err != nil {
		t.Fatalf("goose UpTo 940: %v", err)
	}

	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	expectedIndexes := []string{
		"public.agent_run_tokens_revoked_issued_idx",
		"public.agent_access_credentials_expires_idx",
		"public.agent_access_credentials_mgmt_all_idx",
		"public.task_subscriptions_owner_status_created_idx",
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

	assertIndexesPresence(true, "after UpTo 940")

	// Seed realistic production-scale cardinality so PostgreSQL's real
	// cost-based planner chooses indexes without disabling seqscan.
	seedSQL := `
BEGIN;
INSERT INTO public.accounts (id, password_hash, email)
SELECT 'acc_p2_' || i, 'hash', 'p2_' || i || '@example.com'
FROM generate_series(1, 8) AS i;

INSERT INTO public.actors (id, tenant_id, kind, display_name, account_id, handle)
SELECT 'act_h_p2_' || i, 'ten_p2_' || ((i - 1) % 4 + 1), 'human', 'Human ' || i, 'acc_p2_' || i, NULL
FROM generate_series(1, 8) AS i;

INSERT INTO public.actors (id, tenant_id, kind, display_name, account_id, handle)
SELECT 'act_a_p2_' || i, 'ten_p2_' || ((i - 1) % 4 + 1), 'agent', 'Agent ' || i, NULL, 'p2_agent_' || i
FROM generate_series(1, 100) AS i;

INSERT INTO public.local_computers (computer_id, display_name, owner_tenant_id, owner_actor_id, status, last_seen_at)
SELECT 'comp_p2_' || i, 'Mac ' || i, 'ten_p2_' || ((i - 1) % 4 + 1), 'act_h_p2_' || i, 'online', now()
FROM generate_series(1, 8) AS i;

INSERT INTO public.agent_registrations (
    actor_id, tenant_id, status, agent_type, instructions, runtime_model,
    created_by_actor_id, agent_management_id, computer_id, local_runtime_type, workspace_grant_id
)
SELECT
    'act_a_p2_' || i,
    'ten_p2_' || ((i - 1) % 4 + 1),
    'active',
    'general',
    'Audit instructions',
    'gpt-5',
    'act_h_p2_' || ((i - 1) % 8 + 1),
    'agt_p2_' || i,
    'comp_p2_' || ((i - 1) % 8 + 1),
    'codex',
    'wg_p2_' || i
FROM generate_series(1, 100) AS i;

INSERT INTO public.rooms (id, tenant_id, name, created_by_actor_id)
SELECT 'room_p2_' || i, 'ten_p2_' || ((i - 1) % 4 + 1), 'Room ' || i, 'act_h_p2_' || ((i - 1) % 4 + 1)
FROM generate_series(1, 40) AS i;

INSERT INTO public.work_items (
    id, tenant_id, number, kind, title, priority, state, resolution,
    created_by_actor_id, updated_by_actor_id, created_at, updated_at,
    task_execution_generation, task_execution_status, task_execution_revision,
    task_desired_control, task_control_revision, task_control_settled_revision,
    task_execution_updated_at, task_next_reconcile_at, task_lease_generation
)
SELECT
    'wi_p2_' || i,
    'ten_p2_' || ((i - 1) % 4 + 1),
    i,
    'task',
    'Task ' || i,
    'medium',
    'resolved',
    'completed',
    'act_h_p2_' || ((i - 1) % 4 + 1),
    'act_h_p2_' || ((i - 1) % 4 + 1),
    now() - ((4001 - i) || ' seconds')::interval,
    now() - ((4001 - i) || ' seconds')::interval,
    1,
    'idle',
    1,
    'run', 0, 0,
    now() - ((4001 - i) || ' seconds')::interval,
    now(), 0
FROM generate_series(1, 4000) AS i;

INSERT INTO public.task_execution_generations (
    task_id, tenant_id, generation, result_agent_actor_id, spec, spec_hash
)
SELECT
    'wi_p2_' || i, 'ten_p2_' || ((i - 1) % 4 + 1), 1, 'act_a_p2_' || ((i - 1) % 100 + 1),
    '{"prompt":"audit"}'::jsonb, decode(lpad(to_hex(i), 64, '0'), 'hex')
FROM generate_series(1, 4000) AS i;

INSERT INTO public.task_execution_participants (
    task_id, tenant_id, generation, actor_id, agent_management_id, execution_context_ref
)
SELECT
    'wi_p2_' || i, 'ten_p2_' || ((i - 1) % 4 + 1), 1, 'act_a_p2_' || ((i - 1) % 100 + 1),
    'agt_p2_' || ((i - 1) % 100 + 1), '{}'::jsonb
FROM generate_series(1, 4000) AS i;

-- 6,000 agent_run_tokens: 5,400 live, 300 expired, 300 revoked unexpired
INSERT INTO public.agent_run_tokens (
    jti, tenant_id, agent_actor_id, agent_management_id, run_id,
    context_kind, context_id, assignment_revision, issued_at, expires_at, revoked_at
)
SELECT
    'run_token_p2_' || i,
    'ten_p2_' || ((i - 1) % 4 + 1),
    'act_a_p2_' || ((i - 1) % 100 + 1),
    'agt_p2_' || ((i - 1) % 100 + 1),
    'run_p2_' || i,
    'room',
    'room_p2_' || ((i - 1) % 40 + 1),
    1,
    now() - ((6001 - i) || ' seconds')::interval,
    CASE WHEN i <= 300 THEN now() - interval '10 minutes' ELSE now() + interval '1 hour' END,
    CASE WHEN i > 300 AND i <= 600 THEN now() - interval '2 minutes' ELSE NULL END
FROM generate_series(1, 6000) AS i;

-- 5,000 agent_access_credentials: 4,700 live, 300 expired
INSERT INTO public.agent_access_credentials (
    id, token_hash, tenant_id, agent_actor_id, agent_management_id, label, created_at, expires_at, assignment_revision
)
SELECT
    'agent_cred_p2_' || i,
    decode(lpad(to_hex(i), 64, '0'), 'hex'),
    'ten_p2_' || ((i - 1) % 4 + 1),
    'act_a_p2_' || ((i - 1) % 100 + 1),
    'agt_p2_' || ((i - 1) % 100 + 1),
    'cred',
    now() - ((5001 - i) || ' seconds')::interval,
    CASE WHEN i <= 300 THEN now() - interval '10 minutes' ELSE now() + interval '24 hours' END,
    NULL
FROM generate_series(1, 5000) AS i;

-- 4,000 task_subscriptions: 3,850 dropped, 150 active
INSERT INTO public.task_subscriptions (
    id, tenant_id, owner_actor_id, task_id, source_type, normalized_source_key,
    display_label, status, created_by_actor_id, dropped_at, dropped_by_kind, dropped_by_actor_id, drop_reason
)
SELECT
    'tsub_' || lpad(to_hex(i), 32, '0'),
    'ten_p2_' || ((i - 1) % 4 + 1),
    'act_h_p2_' || ((i - 1) % 4 + 1),
    'wi_p2_' || i,
    'github',
    'oldwinter/linger#pr-' || i,
    'PR #' || i,
    CASE WHEN i <= 3850 THEN 'dropped' ELSE 'active' END,
    'act_a_p2_' || ((i - 1) % 100 + 1),
    CASE WHEN i <= 3850 THEN now() - interval '1 hour' ELSE NULL END,
    CASE WHEN i <= 3850 THEN 'owner' ELSE NULL END,
    CASE WHEN i <= 3850 THEN 'act_h_p2_' || ((i - 1) % 4 + 1) ELSE NULL END,
    CASE WHEN i <= 3850 THEN 'done' ELSE '' END
FROM generate_series(1, 4000) AS i;

-- 4,000 agent_suggestions: 3,800 dismissed/promoted, 200 open
INSERT INTO public.agent_suggestions (
    id, tenant_id, agent_actor_id, title, summary, dedupe_key, status, created_at
)
SELECT
    'sug_p2_' || i,
    'ten_p2_' || ((i - 1) % 4 + 1),
    'act_a_p2_' || ((i - 1) % 100 + 1),
    'Suggestion ' || i,
    'Summary ' || i,
    'dedupe_' || i,
    CASE WHEN i <= 3800 THEN 'dismissed' ELSE 'open' END,
    now() - ((4001 - i) || ' seconds')::interval
FROM generate_series(1, 4000) AS i;

-- 3,000 external_conversation_links
INSERT INTO public.external_conversation_links (
    id, tenant_id, agent_actor_id, provider, workspace_id, channel_id, thread_id,
    room_id, task_id, triggered_by_owner, trigger_external_user_id, trigger_display_name, updated_at
)
SELECT
    'ecl_' || lpad(to_hex(i), 32, '0'),
    'ten_p2_' || ((i - 1) % 4 + 1),
    'act_a_p2_' || ((i - 1) % 100 + 1),
    'slack',
    'ws_p2',
    'ch_' || ((i - 1) % 20 + 1),
    'thr_' || i,
    'room_p2_' || ((i - 1) % 40 + 1),
    CASE WHEN i <= 1500 THEN 'wi_p2_' || i ELSE NULL END,
    false,
    'ext_u_' || i,
    'Ext User ' || i,
    now() - ((3001 - i) || ' seconds')::interval
FROM generate_series(1, 3000) AS i;
COMMIT;

ANALYZE public.agent_run_tokens;
ANALYZE public.agent_access_credentials;
ANALYZE public.task_subscriptions;
ANALYZE public.agent_suggestions;
ANALYZE public.external_conversation_links;
`
	if _, err := pool.Exec(ctx, seedSQL); err != nil {
		t.Fatalf("seed plan verification data: %v", err)
	}

	planCases := []struct {
		name         string
		wantIndex    string
		genericPlan  bool
		prepareSQL   string
		explainQuery string
	}{
		{
			name:      "deleteExpiredRunTokensBatch parameterized cutoff uses expires_idx",
			wantIndex: "agent_run_tokens_expires_idx",
			explainQuery: `EXPLAIN SELECT rt.jti
				FROM public.agent_run_tokens rt
				WHERE rt.expires_at <= now()
				  AND NOT EXISTS(SELECT 1 FROM public.command_replays receipt WHERE receipt.credential_id = rt.jti)
				ORDER BY rt.issued_at LIMIT 100 FOR UPDATE OF rt SKIP LOCKED`,
		},
		{
			name:      "deleteRevokedRunTokensBatch uses partial revoked_issued_idx",
			wantIndex: "agent_run_tokens_revoked_issued_idx",
			explainQuery: `EXPLAIN SELECT rt.jti
				FROM public.agent_run_tokens rt
				WHERE rt.revoked_at IS NOT NULL
				  AND NOT EXISTS(SELECT 1 FROM public.command_replays receipt WHERE receipt.credential_id = rt.jti)
				ORDER BY rt.issued_at LIMIT 100 FOR UPDATE OF rt SKIP LOCKED`,
		},
		{
			name:      "deleteExpiredAccessCredentialsNowBatch uses partial expires_idx",
			wantIndex: "agent_access_credentials_expires_idx",
			explainQuery: `EXPLAIN SELECT credential.id
				FROM public.agent_access_credentials credential
				WHERE credential.expires_at <= now()
				  AND NOT EXISTS(SELECT 1 FROM public.command_replays receipt WHERE receipt.credential_id = credential.id)
				ORDER BY credential.created_at LIMIT 100 FOR UPDATE OF credential SKIP LOCKED`,
		},
		{
			name:        "RevokeAgent access credentials generic plan uses mgmt_all_idx",
			wantIndex:   "agent_access_credentials_mgmt_all_idx",
			genericPlan: true,
			prepareSQL: `PREPARE p2_revoke_cred(text) AS
				UPDATE public.agent_access_credentials
				SET expires_at = clock_timestamp()
				WHERE agent_management_id = $1 AND (expires_at IS NULL OR expires_at > now())`,
			explainQuery: `EXPLAIN EXECUTE p2_revoke_cred('agt_p2_17')`,
		},
		{
			name:        "RevokeRunTokens dynamic predicate generic plan uses active_agent_mgmt_idx",
			wantIndex:   "agent_run_tokens_active_agent_mgmt_idx",
			genericPlan: true,
			prepareSQL: `PREPARE p2_revoke_rt(text, text) AS
				UPDATE public.agent_run_tokens
				SET revoked_at = clock_timestamp()
				WHERE revoked_at IS NULL AND agent_management_id = $1 AND tenant_id = $2`,
			explainQuery: `EXPLAIN EXECUTE p2_revoke_rt('agt_p2_17', 'ten_p2_1')`,
		},
		{
			name:        "ListAllTaskSubscriptionsForOwner generic plan uses owner_status_created_idx",
			wantIndex:   "task_subscriptions_owner_status_created_idx",
			genericPlan: true,
			prepareSQL: `PREPARE p2_list_subs(text, text) AS
				SELECT id, status, created_at
				FROM public.task_subscriptions
				WHERE tenant_id = $1 AND owner_actor_id = $2
				ORDER BY status ASC, created_at DESC, id DESC
				LIMIT 100`,
			explainQuery: `EXPLAIN EXECUTE p2_list_subs('ten_p2_1', 'act_h_p2_1')`,
		},
		{
			name:        "ListAgentSuggestionsByStatus generic plan uses agent_status idx",
			wantIndex:   "idx_agent_suggestions_agent_status",
			genericPlan: true,
			prepareSQL: `PREPARE p2_list_sug_status(text, text, text, integer) AS
				SELECT id, status, priority, dedupe_key, created_at
				FROM public.agent_suggestions
				WHERE tenant_id = $1 AND agent_actor_id = $2 AND status = $3
				ORDER BY CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
				         created_at DESC, id DESC
				LIMIT $4`,
			explainQuery: `EXPLAIN EXECUTE p2_list_sug_status('ten_p2_1', 'act_a_p2_1', 'open', 50)`,
		},
		{
			name:        "resolveAuthoritativeExternalTaintInTx task lookup generic plan uses task_idx",
			wantIndex:   "external_conversation_links_task_idx",
			genericPlan: true,
			prepareSQL: `PREPARE p2_taint_task(text, text, text) AS
				SELECT id, provider, trigger_external_user_id, trigger_display_name
				FROM public.external_conversation_links
				WHERE tenant_id = $1 AND agent_actor_id = $2
				  AND triggered_by_owner = false AND muted_at IS NULL
				  AND task_id = $3
				ORDER BY updated_at DESC, id DESC
				LIMIT 1`,
			explainQuery: `EXPLAIN EXECUTE p2_taint_task('ten_p2_1', 'act_a_p2_1', 'wi_p2_1')`,
		},
	}

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire plan verification connection: %v", err)
	}
	defer conn.Release()

	for _, tc := range planCases {
		if tc.genericPlan {
			if _, err := conn.Exec(ctx, `SET plan_cache_mode = force_generic_plan`); err != nil {
				t.Fatalf("%s: force generic plan: %v", tc.name, err)
			}
		} else {
			if _, err := conn.Exec(ctx, `SET plan_cache_mode = auto`); err != nil {
				t.Fatalf("%s: reset plan cache mode: %v", tc.name, err)
			}
		}
		if tc.prepareSQL != "" {
			if _, err := conn.Exec(ctx, tc.prepareSQL); err != nil {
				t.Fatalf("%s: prepare failed: %v", tc.name, err)
			}
		}
		rows, err := conn.Query(ctx, tc.explainQuery)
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
	_, _ = conn.Exec(ctx, `DEALLOCATE ALL`)
	_, _ = conn.Exec(ctx, `SET plan_cache_mode = auto`)

	// Verify Down cleanly drops all four indexes and Up reapplies idempotently.
	if _, err := provider.DownTo(ctx, 939); err != nil {
		t.Fatalf("goose DownTo 939: %v", err)
	}
	assertIndexesPresence(false, "after DownTo 939")

	if _, err := provider.UpTo(ctx, 940); err != nil {
		t.Fatalf("reapply goose UpTo 940: %v", err)
	}
	assertIndexesPresence(true, "after reapply UpTo 940")
}
