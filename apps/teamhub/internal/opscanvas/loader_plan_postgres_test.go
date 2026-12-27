package opscanvas

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

type explainPlanEnvelope struct {
	Plan          explainPlanNode `json:"Plan"`
	ExecutionTime float64         `json:"Execution Time"`
}

type explainPlanNode struct {
	NodeType     string            `json:"Node Type"`
	RelationName string            `json:"Relation Name,omitempty"`
	IndexName    string            `json:"Index Name,omitempty"`
	Filter       string            `json:"Filter,omitempty"`
	IndexCond    string            `json:"Index Cond,omitempty"`
	SharedHit    int64             `json:"Shared Hit Blocks,omitempty"`
	Plans        []explainPlanNode `json:"Plans,omitempty"`
}

func collectSeqScanRelations(node explainPlanNode, out *[]string) {
	if node.NodeType == "Seq Scan" && node.RelationName != "" {
		*out = append(*out, node.RelationName)
	}
	for _, child := range node.Plans {
		collectSeqScanRelations(child, out)
	}
}

func runExplainJSONWithPlanCacheMode(ctx context.Context, pool *pgxpool.Pool, mode, sql string, args ...any) (explainPlanEnvelope, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return explainPlanEnvelope{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if mode != "" {
		if _, err := tx.Exec(ctx, "SET LOCAL plan_cache_mode = "+mode); err != nil {
			return explainPlanEnvelope{}, err
		}
	}
	var raw []byte
	if err := tx.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+sql, args...).Scan(&raw); err != nil {
		return explainPlanEnvelope{}, err
	}
	var plans []explainPlanEnvelope
	if err := json.Unmarshal(raw, &plans); err != nil {
		return explainPlanEnvelope{}, err
	}
	if len(plans) == 0 {
		return explainPlanEnvelope{}, fmt.Errorf("empty EXPLAIN JSON result")
	}
	return plans[0], nil
}

// TestLoaderQueriesPostgresPlanAvoidsFullScans seeds realistic multi-tenant
// scale (450 rooms, 3,450 execution contexts, 12,000 local runs) inside an
// isolated test prefix and verifies via PostgreSQL EXPLAIN (ANALYZE, BUFFERS,
// FORMAT JSON) that LatestSettledAgentRun, loadRecentRuns, NodeSucceeded, and
// CountLiveRunningOnTarget execute with zero Seq Scan on agent_local_runs and
// zero Seq Scan on agent_execution_contexts, while matching baseline SQL
// row-for-row.
func TestLoaderQueriesPostgresPlanAvoidsFullScans(t *testing.T) {
	url := os.Getenv("TEST_DATABASE_URL")
	if url == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	suffix := fmt.Sprintf("p%012x", time.Now().UnixNano()&0xffffffffffff)
	tenPrefix := "ten_" + suffix + "_"
	ctxPrefix := "ctx_" + suffix + "_"

	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec failed: %v", err)
		}
	}
	defer func() {
		_, _ = pool.Exec(ctx, "DELETE FROM agent_local_run_inputs WHERE context_key LIKE $1", ctxPrefix+"%")
		_, _ = pool.Exec(ctx, "DELETE FROM agent_runtime_inputs WHERE context_key LIKE $1", ctxPrefix+"%")
		_, _ = pool.Exec(ctx, "DELETE FROM agent_local_runs WHERE context_key LIKE $1", ctxPrefix+"%")
		_, _ = pool.Exec(ctx, "DELETE FROM agent_execution_contexts WHERE context_key LIKE $1", ctxPrefix+"%")
		for _, tbl := range []string{
			"work_item_room_links",
			"work_item_assignments",
			"work_items",
			"room_member_states",
			"room_members",
			"rooms",
			"agent_registrations",
			"actors",
		} {
			_, _ = pool.Exec(ctx, "DELETE FROM "+tbl+" WHERE tenant_id LIKE $1", tenPrefix+"%")
		}
		_, _ = pool.Exec(ctx, "DELETE FROM accounts WHERE id LIKE $1", "hum_"+suffix+"_%")
	}()

	// Seed 5 tenants, 450 rooms, 3,450 agent_execution_contexts, 12,000 agent_local_runs.
	exec(`
WITH tenant_specs(tid, t_idx, n_humans, n_agents, n_rooms, n_tasks) AS (
    VALUES
        ($1::text || '1', 1, 4, 40, 300, 100),
        ($1::text || '2', 2, 2, 15,  38,  25),
        ($1::text || '3', 3, 2, 15,  38,  25),
        ($1::text || '4', 4, 2, 15,  37,  25),
        ($1::text || '5', 5, 2, 15,  37,  25)
)
INSERT INTO accounts (id, email, password_hash)
SELECT format('hum_%s_%s_%s', $2::text, ts.t_idx, g), format('hum_%s_%s_%s@example.com', $2::text, ts.t_idx, g), 'x'
FROM tenant_specs ts, generate_series(1, ts.n_humans) g`, tenPrefix, suffix)

	exec(`
WITH tenant_specs(tid, t_idx, n_humans, n_agents, n_rooms, n_tasks) AS (
    VALUES
        ($1::text || '1', 1, 4, 40, 300, 100),
        ($1::text || '2', 2, 2, 15,  38,  25),
        ($1::text || '3', 3, 2, 15,  38,  25),
        ($1::text || '4', 4, 2, 15,  37,  25),
        ($1::text || '5', 5, 2, 15,  37,  25)
)
INSERT INTO actors (id, tenant_id, kind, display_name, account_id, handle)
SELECT format('hum_%s_%s_%s', $2::text, ts.t_idx, g), ts.tid, 'human', format('Human %s', g), format('hum_%s_%s_%s', $2::text, ts.t_idx, g), NULL
FROM tenant_specs ts, generate_series(1, ts.n_humans) g`, tenPrefix, suffix)

	exec(`
WITH tenant_specs(tid, t_idx, n_humans, n_agents, n_rooms, n_tasks) AS (
    VALUES
        ($1::text || '1', 1, 4, 40, 300, 100),
        ($1::text || '2', 2, 2, 15,  38,  25),
        ($1::text || '3', 3, 2, 15,  38,  25),
        ($1::text || '4', 4, 2, 15,  37,  25),
        ($1::text || '5', 5, 2, 15,  37,  25)
)
INSERT INTO actors (id, tenant_id, kind, display_name, account_id, handle)
SELECT format('agt_%s_%s_%s', $2::text, ts.t_idx, g), ts.tid, 'agent', format('Agent %s', g), NULL, format('agt-%s-%s-%s', $2::text, ts.t_idx, g)
FROM tenant_specs ts, generate_series(1, ts.n_agents) g`, tenPrefix, suffix)

	exec(`
WITH tenant_specs(tid, t_idx, n_humans, n_agents, n_rooms, n_tasks) AS (
    VALUES
        ($1::text || '1', 1, 4, 40, 300, 100),
        ($1::text || '2', 2, 2, 15,  38,  25),
        ($1::text || '3', 3, 2, 15,  38,  25),
        ($1::text || '4', 4, 2, 15,  37,  25),
        ($1::text || '5', 5, 2, 15,  37,  25)
)
INSERT INTO agent_registrations (
    actor_id, tenant_id, agent_management_id, status, instructions,
    runtime_model, created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id
)
SELECT format('agt_%s_%s_%s', $2::text, ts.t_idx, g), ts.tid, format('agt_%s_%s_%s', $2::text, ts.t_idx, g),
       'active', 'Test', 'test-model', format('hum_%s_%s_1', $2::text, ts.t_idx), 'comp_p', 'codex', 'grant_p'
FROM tenant_specs ts, generate_series(1, ts.n_agents) g`, tenPrefix, suffix)

	exec(`
WITH tenant_specs(tid, t_idx, n_humans, n_agents, n_rooms, n_tasks) AS (
    VALUES
        ($1::text || '1', 1, 4, 40, 300, 100),
        ($1::text || '2', 2, 2, 15,  38,  25),
        ($1::text || '3', 3, 2, 15,  38,  25),
        ($1::text || '4', 4, 2, 15,  37,  25),
        ($1::text || '5', 5, 2, 15,  37,  25)
)
INSERT INTO rooms (id, tenant_id, name, created_by_actor_id)
SELECT format('rm_%s_%s_%s', $2::text, ts.t_idx, g), ts.tid, format('Room %s', g), format('hum_%s_%s_1', $2::text, ts.t_idx)
FROM tenant_specs ts, generate_series(1, ts.n_rooms) g`, tenPrefix, suffix)

	exec(`
INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
SELECT r.id, r.tenant_id, r.created_by_actor_id, 'owner', r.created_by_actor_id
FROM rooms r WHERE r.tenant_id LIKE $1::text`, tenPrefix+"%")

	exec(`
WITH tenant_specs(tid, t_idx, n_humans, n_agents, n_rooms, n_tasks) AS (
    VALUES
        ($1::text || '1', 1, 4, 40, 300, 100),
        ($1::text || '2', 2, 2, 15,  38,  25),
        ($1::text || '3', 3, 2, 15,  38,  25),
        ($1::text || '4', 4, 2, 15,  37,  25),
        ($1::text || '5', 5, 2, 15,  37,  25)
)
INSERT INTO work_items (
    id, tenant_id, number, kind, title, description, priority, state, version,
    created_by_actor_id, updated_by_actor_id
)
SELECT format('wi_%s_%s_%s', $2::text, ts.t_idx, g), ts.tid, g, 'task', format('Task %s', g), '',
       'medium', 'in_progress', 1, format('hum_%s_%s_1', $2::text, ts.t_idx), format('hum_%s_%s_1', $2::text, ts.t_idx)
FROM tenant_specs ts, generate_series(1, ts.n_tasks) g`, tenPrefix, suffix)

	exec(`
WITH meta_pairs AS (
    SELECT ($1::text || '1')::text AS tid,
           format('agt_%s_1_%s', $2::text, a) AS agent_id,
           format('rm_%s_1_%s', $2::text, ((a * 7 + r) % 300) + 1) AS room_id
    FROM generate_series(1, 40) a, generate_series(1, 50) r
    UNION ALL
    SELECT ($1::text || ts.t_idx::text)::text AS tid,
           format('agt_%s_%s_%s', $2::text, ts.t_idx, a) AS agent_id,
           format('rm_%s_%s_%s', $2::text, ts.t_idx, ((a * 3 + r) % ts.n_rooms) + 1) AS room_id
    FROM (VALUES (2, 38), (3, 38), (4, 37), (5, 37)) AS ts(t_idx, n_rooms),
         generate_series(1, 15) a, generate_series(1, 17) r
    WHERE (a - 1) * 17 + r <= 250
)
INSERT INTO agent_execution_contexts (
    context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
    target_residency, room_id, room_kind, membership_epoch_id
)
SELECT format('%smeta_%s_%s', $3::text, agent_id, room_id), tid, agent_id, agent_id,
       'meta', 'active', room_id, 'collaboration', format('ep_%s_%s', agent_id, room_id)
FROM meta_pairs
ON CONFLICT DO NOTHING`, tenPrefix, suffix, ctxPrefix)

	exec(`
WITH task_pairs AS (
    SELECT ($1::text || '1')::text AS tid,
           format('agt_%s_1_%s', $2::text, ((g - 1) % 40) + 1) AS agent_id,
           format('wi_%s_1_%s', $2::text, ((g - 1) % 100) + 1) AS task_id
    FROM generate_series(1, 250) g
    UNION ALL
    SELECT ($1::text || ts.t_idx::text)::text AS tid,
           format('agt_%s_%s_%s', $2::text, ts.t_idx, ((g - 1) % 15) + 1) AS agent_id,
           format('wi_%s_%s_%s', $2::text, ts.t_idx, ((g - 1) % 25) + 1) AS task_id
    FROM (VALUES (2), (3), (4), (5)) AS ts(t_idx), generate_series(1, 50) g
)
INSERT INTO agent_execution_contexts (
    context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
    target_residency, task_id
)
SELECT format('%stask_%s_%s', $3::text, agent_id, task_id), tid, agent_id, agent_id,
       'alter_ego', 'active', task_id
FROM task_pairs
ON CONFLICT DO NOTHING`, tenPrefix, suffix, ctxPrefix)

	exec(`
WITH numbered_ctx AS (
    SELECT context_key, tenant_id, room_id,
           row_number() OVER (ORDER BY context_key) AS rn,
           count(*) OVER () AS total_ctx
    FROM agent_execution_contexts
    WHERE context_key LIKE $1::text
),
run_specs AS (
    SELECT g,
           CASE
               WHEN g <= 25 THEN 'running'
               WHEN g <= 60 THEN 'queued'
               WHEN g % 10 = 0 THEN 'failed'
               WHEN g % 25 = 0 THEN 'canceled'
               ELSE 'succeeded'
           END AS status,
           CASE
               WHEN g <= 60 THEN g
               WHEN g <= 2060 THEN ((g - 61) % 80) + 1
               ELSE ((g - 1) % (SELECT total_ctx FROM numbered_ctx LIMIT 1)) + 1
           END AS ctx_rn,
           CASE
               WHEN g <= 25 THEN now() - (g * interval '10 seconds')
               WHEN g <= 60 THEN now() - (g * interval '15 seconds')
               WHEN g <= 660 THEN now() - (((g - 60) * 140) * interval '1 second')
               ELSE now() - interval '25 hours' - (((g - 660) * 200) * interval '1 second')
           END AS base_ts
    FROM generate_series(1, 12000) g
)
INSERT INTO agent_local_runs (
    run_id, context_key, status, terminal, created_at, updated_at,
    started_at, finished_at, status_room_id, visibility_title
)
SELECT format('run_%s_%06s', $2::text, rs.g),
       nc.context_key,
       rs.status,
       CASE
           WHEN rs.status IN ('succeeded', 'failed', 'canceled') THEN '{}'::jsonb
           ELSE NULL
       END,
       rs.base_ts - interval '5 seconds',
       rs.base_ts,
       CASE WHEN rs.status <> 'queued' THEN rs.base_ts - interval '3 seconds' ELSE NULL END,
       CASE WHEN rs.status IN ('succeeded', 'failed', 'canceled') THEN rs.base_ts ELSE NULL END,
       CASE
           WHEN nc.room_id IS NOT NULL AND rs.g % 3 = 0 THEN nc.room_id
           ELSE NULL
       END,
       format('Run %s', rs.g)
FROM run_specs rs
JOIN numbered_ctx nc ON nc.rn = rs.ctx_rn`, ctxPrefix+"%", suffix)

	exec(`ANALYZE agent_execution_contexts, agent_local_runs, agent_runtime_inputs, agent_local_run_inputs`)

	ten1 := tenPrefix + "1"
	ten2 := tenPrefix + "2"
	agt1 := fmt.Sprintf("agt_%s_1_1", suffix)
	agt2 := fmt.Sprintf("agt_%s_2_1", suffix)
	hum1 := fmt.Sprintf("hum_%s_1_1", suffix)
	hum2 := fmt.Sprintf("hum_%s_2_1", suffix)
	rm1 := fmt.Sprintf("rm_%s_1_1", suffix)

	t1Agents := make([]string, 10)
	for i := range t1Agents {
		t1Agents[i] = fmt.Sprintf("agt_%s_1_%d", suffix, i+1)
	}
	t1Rooms := make([]string, 30)
	for i := range t1Rooms {
		t1Rooms[i] = fmt.Sprintf("rm_%s_1_%d", suffix, i+1)
	}
	t2Agents := make([]string, 5)
	for i := range t2Agents {
		t2Agents[i] = fmt.Sprintf("agt_%s_2_%d", suffix, i+1)
	}
	t2Rooms := make([]string, 10)
	for i := range t2Rooms {
		t2Rooms[i] = fmt.Sprintf("rm_%s_2_%d", suffix, i+1)
	}

	now := time.Now().UTC()
	cutoff := now.Add(-24 * time.Hour)
	reader := newPostgresReader(pool, nil, nil)

	// 1. Verify full-scale row-by-row equivalence on seeded 12,000-run dataset.
	for _, pair := range []struct {
		tenant  string
		agentID string
	}{
		{ten1, agt1},
		{ten2, agt2},
	} {
		want, err := runBaselineLatestSettledAgentRun(ctx, pool, pair.tenant, pair.agentID)
		if err != nil {
			t.Fatalf("baseline LatestSettledAgentRun(%s,%s): %v", pair.tenant, pair.agentID, err)
		}
		got, err := reader.LatestSettledAgentRun(ctx, pair.tenant, pair.agentID)
		if err != nil {
			t.Fatalf("LatestSettledAgentRun(%s,%s): %v", pair.tenant, pair.agentID, err)
		}
		sort.Strings(got.SourceMessageIDs)
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("scale LatestSettledAgentRun(%s,%s) mismatch:\n got: %+v\nwant: %+v", pair.tenant, pair.agentID, got, want)
		}
	}

	for _, sc := range []struct {
		name   string
		scope  Scope
		agents []string
		rooms  []string
	}{
		{"ten1_10x30", Scope{TenantID: ten1, AccountID: hum1, HumanActorID: hum1}, t1Agents, t1Rooms},
		{"ten2_5x10", Scope{TenantID: ten2, AccountID: hum2, HumanActorID: hum2}, t2Agents, t2Rooms},
	} {
		want, err := runBaselineLoadRecentRuns(ctx, pool, sc.scope, sc.agents, sc.rooms, sc.agents, now)
		if err != nil {
			t.Fatalf("baseline loadRecentRuns(%s): %v", sc.name, err)
		}
		got, err := reader.loadRecentRuns(ctx, sc.scope, sc.agents, sc.rooms, sc.agents, now)
		if err != nil {
			t.Fatalf("loadRecentRuns(%s): %v", sc.name, err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("scale loadRecentRuns(%s) mismatch: got=%d want=%d", sc.name, len(got), len(want))
		}
	}

	// 2. Verify PostgreSQL EXPLAIN plans avoid Seq Scan on agent_local_runs and
	// agent_execution_contexts across all four refactored queries.
	for _, tc := range []struct {
		name string
		sql  string
		args []any
	}{
		{
			name: "LatestSettledAgentRun_ten1",
			sql:  latestSettledAgentRunQuery,
			args: []any{ten1, agt1},
		},
		{
			name: "LatestSettledAgentRun_ten2",
			sql:  latestSettledAgentRunQuery,
			args: []any{ten2, agt2},
		},
		{
			name: "loadRecentRuns_ten1_10x30",
			sql:  loadRecentRunsQuery(),
			args: []any{ten1, t1Agents, t1Rooms, hum1, cutoff, t1Agents},
		},
		{
			name: "loadRecentRuns_ten2_5x10",
			sql:  loadRecentRunsQuery(),
			args: []any{ten2, t2Agents, t2Rooms, hum2, cutoff, t2Agents},
		},
		{
			name: "NodeSucceeded_agent",
			sql:  nodeSucceededAgentQuery,
			args: []any{ten1, agt1},
		},
		{
			name: "CountLiveRunningOnTarget_room",
			sql:  countLiveRunningOnRoomQuery,
			args: []any{ten1, rm1},
		},
		{
			name: "CountLiveRunningOnTarget_agent",
			sql:  countLiveRunningOnAgentQuery,
			args: []any{ten1, agt1},
		},
	} {
		t.Run("EXPLAIN/"+tc.name, func(t *testing.T) {
			for _, mode := range []string{"", "force_generic_plan"} {
				env, err := runExplainJSONWithPlanCacheMode(ctx, pool, mode, tc.sql, tc.args...)
				if err != nil {
					t.Fatalf("EXPLAIN %s (mode=%q): %v", tc.name, mode, err)
				}
				var seqScans []string
				collectSeqScanRelations(env.Plan, &seqScans)
				for _, rel := range seqScans {
					if rel == "agent_local_runs" || rel == "agent_execution_contexts" {
						planJSON, _ := json.MarshalIndent(env.Plan, "", "  ")
						t.Fatalf("%s (mode=%q) performed forbidden Seq Scan on %s (all seq scans: %s, exec=%.3fms, hits=%d)\nplan:\n%s",
							tc.name, mode, rel, strings.Join(seqScans, ","), env.ExecutionTime, env.Plan.SharedHit, string(planJSON))
					}
				}
			}
		})
	}
}
