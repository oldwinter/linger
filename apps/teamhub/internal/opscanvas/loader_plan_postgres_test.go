package opscanvas

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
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
	ActualRows   float64           `json:"Actual Rows,omitempty"`
	SharedHit    int64             `json:"Shared Hit Blocks,omitempty"`
	Plans        []explainPlanNode `json:"Plans,omitempty"`
}

type preparedPlanStats struct {
	Envelope     explainPlanEnvelope
	GenericPlans int64
	CustomPlans  int64
}

func collectSeqScanRelations(node explainPlanNode, out *[]string) {
	if node.NodeType == "Seq Scan" && node.RelationName != "" {
		*out = append(*out, node.RelationName)
	}
	for _, child := range node.Plans {
		collectSeqScanRelations(child, out)
	}
}

func formatSQLExecuteLiteral(arg any) (string, error) {
	switch v := arg.(type) {
	case string:
		return "'" + strings.ReplaceAll(v, "'", "''") + "'::text", nil
	case []string:
		elems := make([]string, len(v))
		for i, s := range v {
			escaped := strings.ReplaceAll(s, `\`, `\\`)
			escaped = strings.ReplaceAll(escaped, `"`, `\"`)
			elems[i] = `"` + escaped + `"`
		}
		arrLit := "{" + strings.Join(elems, ",") + "}"
		return "'" + strings.ReplaceAll(arrLit, "'", "''") + "'::text[]", nil
	case time.Time:
		return "'" + v.UTC().Format(time.RFC3339Nano) + "'::timestamptz", nil
	default:
		return "", fmt.Errorf("unsupported EXECUTE argument type %T", arg)
	}
}

// runPreparedExplainJSON prepares selectSQL on a single dedicated connection
// under the requested plan_cache_mode, runs EXPLAIN (ANALYZE, BUFFERS, FORMAT
// JSON) EXECUTE on that same connection, reads pg_prepared_statements counters
// to prove whether PostgreSQL truly used a generic or custom plan, and cleans
// up the prepared statement and session setting before releasing the connection.
func runPreparedExplainJSON(
	ctx context.Context,
	pool *pgxpool.Pool,
	mode, stmtName, paramTypes, selectSQL string,
	args ...any,
) (stats preparedPlanStats, retErr error) {
	formattedArgs := make([]string, len(args))
	for i, arg := range args {
		lit, err := formatSQLExecuteLiteral(arg)
		if err != nil {
			return preparedPlanStats{}, err
		}
		formattedArgs[i] = lit
	}

	conn, err := pool.Acquire(ctx)
	if err != nil {
		return preparedPlanStats{}, err
	}
	defer conn.Release()

	if _, err := conn.Exec(ctx, "SET plan_cache_mode = "+mode, pgx.QueryExecModeSimpleProtocol); err != nil {
		return preparedPlanStats{}, fmt.Errorf("set plan_cache_mode=%s: %w", mode, err)
	}
	defer func() {
		if _, resetErr := conn.Exec(ctx, "RESET plan_cache_mode", pgx.QueryExecModeSimpleProtocol); resetErr != nil && retErr == nil {
			retErr = fmt.Errorf("reset plan_cache_mode: %w", resetErr)
		}
	}()

	prepIdent := pgx.Identifier{stmtName}.Sanitize()
	prepSQL := fmt.Sprintf("PREPARE %s (%s) AS %s", prepIdent, paramTypes, selectSQL)
	if _, err := conn.Exec(ctx, prepSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
		return preparedPlanStats{}, fmt.Errorf("prepare %s: %w", stmtName, err)
	}
	defer func() {
		if _, deallocErr := conn.Exec(ctx, "DEALLOCATE "+prepIdent, pgx.QueryExecModeSimpleProtocol); deallocErr != nil && retErr == nil {
			retErr = fmt.Errorf("deallocate %s: %w", stmtName, deallocErr)
		}
	}()

	execSQL := fmt.Sprintf("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE %s(%s)", prepIdent, strings.Join(formattedArgs, ", "))
	var raw []byte
	if err := conn.QueryRow(ctx, execSQL, pgx.QueryExecModeSimpleProtocol).Scan(&raw); err != nil {
		return preparedPlanStats{}, fmt.Errorf("explain execute %s: %w", stmtName, err)
	}

	var plans []explainPlanEnvelope
	if err := json.Unmarshal(raw, &plans); err != nil {
		return preparedPlanStats{}, err
	}
	if len(plans) == 0 {
		return preparedPlanStats{}, fmt.Errorf("empty EXPLAIN JSON result")
	}

	var genericPlans, customPlans int64
	if err := conn.QueryRow(
		ctx,
		"SELECT generic_plans, custom_plans FROM pg_prepared_statements WHERE name = $1",
		stmtName,
	).Scan(&genericPlans, &customPlans); err != nil {
		return preparedPlanStats{}, fmt.Errorf("inspect pg_prepared_statements(%s): %w", stmtName, err)
	}

	return preparedPlanStats{
		Envelope:     plans[0],
		GenericPlans: genericPlans,
		CustomPlans:  customPlans,
	}, nil
}

// TestLoaderQueriesPostgresPlanAvoidsFullScans seeds realistic multi-tenant
// scale (450 rooms including soft-deleted rooms, 200 work items including
// archived tasks, 100 documents, ~3,550 execution contexts across meta,
// alter_ego, and document kinds including terminated contexts, and 12,000+
// local runs distributed across all tenants and scopes) inside an isolated
// database.Suite clone. It verifies exact baseline equivalence on non-empty
// matched scopes and asserts via prepared-statement EXPLAIN (ANALYZE, BUFFERS,
// FORMAT JSON) under both force_custom_plan and force_generic_plan (verified
// via pg_prepared_statements.generic_plans > 0) that all loader queries avoid
// Seq Scan on agent_local_runs and agent_execution_contexts.
func TestLoaderQueriesPostgresPlanAvoidsFullScans(t *testing.T) {
	pool := loaderPostgresSuite.Pool(t)
	ctx := t.Context()

	suffix := fmt.Sprintf("p%012x", time.Now().UnixNano()&0xffffffffffff)
	tenPrefix := "ten_" + suffix + "_"
	ctxPrefix := "ctx_" + suffix + "_"

	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec failed: %v", err)
		}
	}

	// Seed 5 tenants, 450 rooms (with soft-deleted rooms), 200 work items
	// (with archived tasks + room links), 100 documents, ~3,550 contexts, and
	// 12,000+ local runs distributed across all tenants and context kinds.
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

	// Mark the highest-numbered rooms in each tenant as soft-deleted to exercise
	// deleted-room task links and terminated-context filtering.
	exec(`
WITH tenant_specs(tid, t_idx, n_humans, n_agents, n_rooms, n_tasks) AS (
    VALUES
        ($1::text || '1', 1, 4, 40, 300, 100),
        ($1::text || '2', 2, 2, 15,  38,  25),
        ($1::text || '3', 3, 2, 15,  38,  25),
        ($1::text || '4', 4, 2, 15,  37,  25),
        ($1::text || '5', 5, 2, 15,  37,  25)
)
INSERT INTO rooms (
    id, tenant_id, name, created_by_actor_id,
    deletion_started_at, deletion_started_by_actor_id, deleted_at, deleted_by_actor_id
)
SELECT format('rm_%s_%s_%s', $2::text, ts.t_idx, g),
       ts.tid,
       format('Room %s', g),
       format('hum_%s_%s_1', $2::text, ts.t_idx),
       CASE WHEN g > ts.n_rooms - 5 THEN now() - interval '2 hours' ELSE NULL END,
       CASE WHEN g > ts.n_rooms - 5 THEN format('hum_%s_%s_1', $2::text, ts.t_idx) ELSE NULL END,
       CASE WHEN g > ts.n_rooms - 5 THEN now() - interval '1 hour' ELSE NULL END,
       CASE WHEN g > ts.n_rooms - 5 THEN format('hum_%s_%s_1', $2::text, ts.t_idx) ELSE NULL END
FROM tenant_specs ts, generate_series(1, ts.n_rooms) g`, tenPrefix, suffix)

	exec(`
INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
SELECT r.id, r.tenant_id, r.created_by_actor_id, 'owner', r.created_by_actor_id
FROM rooms r WHERE r.tenant_id LIKE $1::text`, tenPrefix+"%")

	// Mark every 5th task as archived to exercise archived_at IS NULL filtering.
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
    created_by_actor_id, updated_by_actor_id, archived_at
)
SELECT format('wi_%s_%s_%s', $2::text, ts.t_idx, g), ts.tid, g, 'task', format('Task %s', g), '',
       'medium', 'in_progress', 1, format('hum_%s_%s_1', $2::text, ts.t_idx), format('hum_%s_%s_1', $2::text, ts.t_idx),
       CASE WHEN g % 5 = 0 THEN now() - interval '2 hours' ELSE NULL END
FROM tenant_specs ts, generate_series(1, ts.n_tasks) g`, tenPrefix, suffix)

	// Link half of the tasks to active rooms and a slice to deleted rooms so
	// taskVisibilitySQL evaluates origin_room.deleted_at IS NULL on real rows.
	exec(`
WITH tenant_specs(tid, t_idx, n_rooms, n_tasks) AS (
    VALUES
        ($1::text || '1', 1, 300, 100),
        ($1::text || '2', 2,  38,  25),
        ($1::text || '3', 3,  38,  25),
        ($1::text || '4', 4,  37,  25),
        ($1::text || '5', 5,  37,  25)
)
INSERT INTO work_item_room_links (work_item_id, tenant_id, room_id, link_type, linked_by_actor_id)
SELECT format('wi_%s_%s_%s', $2::text, ts.t_idx, g),
       ts.tid,
       CASE
           WHEN g % 4 = 0 THEN format('rm_%s_%s_%s', $2::text, ts.t_idx, ts.n_rooms)
           ELSE format('rm_%s_%s_%s', $2::text, ts.t_idx, ((g - 1) % 10) + 1)
       END,
       'origin',
       format('hum_%s_%s_1', $2::text, ts.t_idx)
FROM tenant_specs ts, generate_series(1, ts.n_tasks) g
WHERE g % 2 = 0`, tenPrefix, suffix)

	exec(`
WITH tenant_specs(tid, t_idx, n_docs) AS (
    VALUES
        ($1::text || '1', 1, 40),
        ($1::text || '2', 2, 15),
        ($1::text || '3', 3, 15),
        ($1::text || '4', 4, 15),
        ($1::text || '5', 5, 15)
)
INSERT INTO documents (
    id, tenant_id, title, format, owner_actor_id, owner_actor_kind,
    creator_actor_id, creator_actor_kind, status
)
SELECT format('doc_%s_%s_%s', $2::text, ts.t_idx, g), ts.tid, format('Doc %s', g), 'markdown',
       format('hum_%s_%s_1', $2::text, ts.t_idx), 'human',
       format('hum_%s_%s_1', $2::text, ts.t_idx), 'human', 'active'
FROM tenant_specs ts, generate_series(1, ts.n_docs) g`, tenPrefix, suffix)

	// Seed 3,000 meta contexts (marking those on soft-deleted rooms terminated).
	exec(`
WITH meta_pairs AS (
    SELECT ($1::text || '1')::text AS tid,
           format('agt_%s_1_%s', $2::text, a) AS agent_id,
           format('rm_%s_1_%s', $2::text, ((a * 7 + r) % 300) + 1) AS room_id,
           (((a * 7 + r) % 300) + 1 > 295) AS is_deleted
    FROM generate_series(1, 40) a, generate_series(1, 50) r
    UNION ALL
    SELECT ($1::text || ts.t_idx::text)::text AS tid,
           format('agt_%s_%s_%s', $2::text, ts.t_idx, a) AS agent_id,
           format('rm_%s_%s_%s', $2::text, ts.t_idx, ((a * 3 + r) % ts.n_rooms) + 1) AS room_id,
           (((a * 3 + r) % ts.n_rooms) + 1 > ts.n_rooms - 5) AS is_deleted
    FROM (VALUES (2, 38), (3, 38), (4, 37), (5, 37)) AS ts(t_idx, n_rooms),
         generate_series(1, 15) a, generate_series(1, 17) r
    WHERE (a - 1) * 17 + r <= 250
)
INSERT INTO agent_execution_contexts (
    context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
    target_residency, room_id, room_kind, membership_epoch_id, terminal_reason, terminated_at
)
SELECT format('%smeta_%s_%s', $3::text, agent_id, room_id), tid, agent_id, agent_id,
       'meta', 'active', room_id, 'collaboration', format('ep_%s_%s', agent_id, room_id),
       CASE WHEN is_deleted THEN 'room_deleted' ELSE NULL END,
       CASE WHEN is_deleted THEN now() - interval '1 hour' ELSE NULL END
FROM meta_pairs
ON CONFLICT DO NOTHING`, tenPrefix, suffix, ctxPrefix)

	// Seed 450 distinct alter_ego task contexts (using coprime strides so all
	// 250 ten_1 pairs and 4x50 ten_2..5 pairs are unique without conflict loss).
	exec(`
WITH task_pairs AS (
    SELECT ($1::text || '1')::text AS tid,
           format('agt_%s_1_%s', $2::text, ((g - 1) % 40) + 1) AS agent_id,
           format('wi_%s_1_%s', $2::text, ((((g - 1) / 40) * 13 + (g - 1)) % 100) + 1) AS task_id
    FROM generate_series(1, 250) g
    UNION ALL
    SELECT ($1::text || ts.t_idx::text)::text AS tid,
           format('agt_%s_%s_%s', $2::text, ts.t_idx, ((g - 1) % 15) + 1) AS agent_id,
           format('wi_%s_%s_%s', $2::text, ts.t_idx, ((((g - 1) / 15) * 7 + (g - 1)) % 25) + 1) AS task_id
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

	// Seed 100 document execution contexts across all 5 tenants.
	exec(`
WITH doc_pairs AS (
    SELECT ($1::text || '1')::text AS tid,
           format('agt_%s_1_%s', $2::text, g) AS agent_id,
           format('doc_%s_1_%s', $2::text, g) AS doc_id
    FROM generate_series(1, 40) g
    UNION ALL
    SELECT ($1::text || ts.t_idx::text)::text AS tid,
           format('agt_%s_%s_%s', $2::text, ts.t_idx, g) AS agent_id,
           format('doc_%s_%s_%s', $2::text, ts.t_idx, g) AS doc_id
    FROM (VALUES (2), (3), (4), (5)) AS ts(t_idx), generate_series(1, 15) g
)
INSERT INTO agent_execution_contexts (
    context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
    target_residency, document_id
)
SELECT format('%sdoc_%s_%s', $3::text, agent_id, doc_id), tid, agent_id, agent_id,
       'document', 'active', doc_id
FROM doc_pairs
ON CONFLICT DO NOTHING`, tenPrefix, suffix, ctxPrefix)

	// Ensure deterministic meta contexts exist for (agt_1_1, rm_1_1) and
	// (agt_2_1, rm_2_1) regardless of modular stride so target probes always match.
	exec(`
INSERT INTO agent_execution_contexts (
    context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
    target_residency, room_id, room_kind, membership_epoch_id
) VALUES
    ($1::text || 'pin_t1_r1', $2::text || '1', format('agt_%s_1_1', $3::text), format('agt_%s_1_1', $3::text), 'meta', 'active', format('rm_%s_1_1', $3::text), 'collaboration', 'ep_pin_1'),
    ($1::text || 'pin_t2_r1', $2::text || '2', format('agt_%s_2_1', $3::text), format('agt_%s_2_1', $3::text), 'meta', 'active', format('rm_%s_2_1', $3::text), 'collaboration', 'ep_pin_2')
ON CONFLICT DO NOTHING`, ctxPrefix, tenPrefix, suffix)

	// Distribute 12,000 runs across ALL contexts using a coprime stride (137) so
	// active and recent (<24h) runs land across every tenant, context kind
	// (meta, alter_ego, document), archived task, and soft-deleted room even
	// under C collation.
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
           (((g - 1) * 137) % (SELECT total_ctx FROM numbered_ctx LIMIT 1)) + 1 AS ctx_rn,
           CASE
               WHEN g <= 25 THEN now() - (g * interval '10 seconds')
               WHEN g <= 60 THEN now() - (g * interval '15 seconds')
               WHEN g <= 1060 THEN now() - (((g - 60) * 80) * interval '1 second')
               ELSE now() - interval '25 hours' - (((g - 1060) * 200) * interval '1 second')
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

	// Guarantee active running + recent settled runs on pinned (ten_1, agt_1_1,
	// rm_1_1) and (ten_2, agt_2_1, rm_2_1) contexts, plus recent runs on an
	// archived task and a deleted-room task so every scope and EXPLAIN target is
	// guaranteed non-empty and exercises archived/deleted filtering.
	exec(`
WITH pinned AS (
    SELECT context_key, tenant_id, agent_actor_id, room_id, task_id, context_kind
    FROM agent_execution_contexts
    WHERE context_key LIKE $1::text
)
INSERT INTO agent_local_runs (
    run_id, context_key, status, terminal, created_at, updated_at,
    started_at, finished_at, status_room_id, visibility_title
)
SELECT 'run_pin_t1_running_' || $2::text, p.context_key, 'running', NULL,
       now() - interval '2 minutes', now() - interval '1 minute', now() - interval '2 minutes', NULL,
       p.room_id, 'Pinned T1 running'
FROM pinned p
WHERE p.tenant_id = $3::text || '1' AND p.agent_actor_id = format('agt_%s_1_1', $2::text) AND p.room_id = format('rm_%s_1_1', $2::text)
  AND NOT EXISTS (SELECT 1 FROM agent_local_runs r WHERE r.context_key = p.context_key AND r.status = 'running')
LIMIT 1`, ctxPrefix+"%", suffix, tenPrefix)

	exec(`
INSERT INTO agent_local_runs (
    run_id, context_key, status, terminal, created_at, updated_at,
    started_at, finished_at, status_room_id, visibility_title
)
SELECT format('run_pin_recent_%s_%s', $1::text, row_number() OVER ()),
       c.context_key, 'succeeded', '{}'::jsonb,
       now() - interval '10 minutes', now() - interval '9 minutes',
       now() - interval '10 minutes', now() - interval '9 minutes',
       NULL, 'Pinned recent ' || c.context_kind
FROM (
    (SELECT context_key, context_kind FROM agent_execution_contexts
     WHERE tenant_id = $2::text || '2' AND agent_actor_id = format('agt_%s_2_1', $1::text) AND room_id = format('rm_%s_2_1', $1::text) LIMIT 1)
    UNION ALL
    (SELECT c.context_key, c.context_kind FROM agent_execution_contexts c
     JOIN work_items wi ON wi.id = c.task_id AND wi.tenant_id = c.tenant_id
     WHERE c.tenant_id = $2::text || '1' AND c.context_kind = 'alter_ego' AND wi.archived_at IS NOT NULL LIMIT 2)
    UNION ALL
    (SELECT c.context_key, c.context_kind FROM agent_execution_contexts c
     JOIN work_items wi ON wi.id = c.task_id AND wi.tenant_id = c.tenant_id
     WHERE c.tenant_id = $2::text || '2' AND c.context_kind = 'alter_ego' AND wi.archived_at IS NOT NULL LIMIT 2)
    UNION ALL
    (SELECT c.context_key, c.context_kind FROM agent_execution_contexts c
     JOIN work_items wi ON wi.id = c.task_id AND wi.tenant_id = c.tenant_id
     JOIN work_item_room_links l ON l.work_item_id = wi.id AND l.tenant_id = wi.tenant_id AND l.link_type = 'origin'
     JOIN rooms r ON r.id = l.room_id AND r.tenant_id = l.tenant_id
     WHERE c.tenant_id = $2::text || '1' AND c.context_kind = 'alter_ego' AND wi.archived_at IS NULL AND r.deleted_at IS NOT NULL LIMIT 2)
    UNION ALL
    (SELECT c.context_key, c.context_kind FROM agent_execution_contexts c
     JOIN work_items wi ON wi.id = c.task_id AND wi.tenant_id = c.tenant_id
     JOIN work_item_room_links l ON l.work_item_id = wi.id AND l.tenant_id = wi.tenant_id AND l.link_type = 'origin'
     JOIN rooms r ON r.id = l.room_id AND r.tenant_id = l.tenant_id
     WHERE c.tenant_id = $2::text || '2' AND c.context_kind = 'alter_ego' AND wi.archived_at IS NULL AND r.deleted_at IS NOT NULL LIMIT 2)
    UNION ALL
    (SELECT context_key, context_kind FROM agent_execution_contexts
     WHERE tenant_id = $2::text || '2' AND context_kind = 'document' AND agent_actor_id = format('agt_%s_2_1', $1::text) LIMIT 1)
) c`, suffix, tenPrefix)

	exec(`ANALYZE agent_execution_contexts, agent_local_runs, agent_runtime_inputs, agent_local_run_inputs, work_items, work_item_room_links, rooms`)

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

	// 1. Verify full-scale row-by-row equivalence AND non-empty matched scopes
	// on the 12,000-run dataset.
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
		if got.RunID == "" {
			t.Fatalf("expected non-empty LatestSettledAgentRun for (%s,%s)", pair.tenant, pair.agentID)
		}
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
		if len(got) == 0 {
			t.Fatalf("expected non-empty loadRecentRuns(%s) result set under C collation", sc.name)
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("scale loadRecentRuns(%s) mismatch: got=%d want=%d", sc.name, len(got), len(want))
		}
		t.Logf("scale loadRecentRuns(%s): matched %d rows (exact parity with baseline)", sc.name, len(got))
	}

	roomLive, err := reader.CountLiveRunningOnTarget(ctx, ten1, HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: rm1})
	if err != nil {
		t.Fatalf("CountLiveRunningOnTarget(room): %v", err)
	}
	wantRoomLive, err := runBaselineCountLiveRunningRoom(ctx, pool, ten1, rm1)
	if err != nil {
		t.Fatalf("baseline CountLiveRunningOnTarget(room): %v", err)
	}
	if roomLive == 0 || roomLive != wantRoomLive {
		t.Fatalf("CountLiveRunningOnTarget(room) got=%d want=%d (must be > 0)", roomLive, wantRoomLive)
	}

	agentLive, err := reader.CountLiveRunningOnTarget(ctx, ten1, HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: agt1})
	if err != nil {
		t.Fatalf("CountLiveRunningOnTarget(agent): %v", err)
	}
	wantAgentLive, err := runBaselineCountLiveRunningAgent(ctx, pool, ten1, agt1)
	if err != nil {
		t.Fatalf("baseline CountLiveRunningOnTarget(agent): %v", err)
	}
	if agentLive == 0 || agentLive != wantAgentLive {
		t.Fatalf("CountLiveRunningOnTarget(agent) got=%d want=%d (must be > 0)", agentLive, wantAgentLive)
	}

	// 2. Verify PostgreSQL prepared-statement EXPLAIN plans avoid Seq Scan on
	// agent_local_runs and agent_execution_contexts under BOTH custom and true
	// generic planning (proven via pg_prepared_statements.generic_plans > 0).
	for i, tc := range []struct {
		name       string
		paramTypes string
		sql        string
		args       []any
	}{
		{
			name:       "LatestSettledAgentRun_ten1",
			paramTypes: "text, text",
			sql:        latestSettledAgentRunQuery,
			args:       []any{ten1, agt1},
		},
		{
			name:       "LatestSettledAgentRun_ten2",
			paramTypes: "text, text",
			sql:        latestSettledAgentRunQuery,
			args:       []any{ten2, agt2},
		},
		{
			name:       "loadRecentRuns_ten1_10x30",
			paramTypes: "text, text[], text[], text, timestamptz, text[]",
			sql:        loadRecentRunsQuery(),
			args:       []any{ten1, t1Agents, t1Rooms, hum1, cutoff, t1Agents},
		},
		{
			name:       "loadRecentRuns_ten2_5x10",
			paramTypes: "text, text[], text[], text, timestamptz, text[]",
			sql:        loadRecentRunsQuery(),
			args:       []any{ten2, t2Agents, t2Rooms, hum2, cutoff, t2Agents},
		},
		{
			name:       "NodeSucceeded_agent",
			paramTypes: "text, text",
			sql:        nodeSucceededAgentQuery,
			args:       []any{ten1, agt1},
		},
		{
			name:       "CountLiveRunningOnTarget_room",
			paramTypes: "text, text",
			sql:        countLiveRunningOnRoomQuery,
			args:       []any{ten1, rm1},
		},
		{
			name:       "CountLiveRunningOnTarget_agent",
			paramTypes: "text, text",
			sql:        countLiveRunningOnAgentQuery,
			args:       []any{ten1, agt1},
		},
	} {
		t.Run("EXPLAIN/"+tc.name, func(t *testing.T) {
			for mIdx, mode := range []string{"force_custom_plan", "force_generic_plan"} {
				stmtName := fmt.Sprintf("opscanvas_plan_%d_%d", i, mIdx)
				stats, err := runPreparedExplainJSON(ctx, pool, mode, stmtName, tc.paramTypes, tc.sql, tc.args...)
				if err != nil {
					t.Fatalf("EXPLAIN %s (mode=%s): %v", tc.name, mode, err)
				}
				if mode == "force_generic_plan" && (stats.GenericPlans <= 0 || stats.CustomPlans != 0) {
					t.Fatalf("%s (mode=%s): expected generic_plans > 0 and custom_plans == 0, got generic=%d custom=%d",
						tc.name, mode, stats.GenericPlans, stats.CustomPlans)
				}
				if mode == "force_custom_plan" && (stats.CustomPlans <= 0 || stats.GenericPlans != 0) {
					t.Fatalf("%s (mode=%s): expected custom_plans > 0 and generic_plans == 0, got generic=%d custom=%d",
						tc.name, mode, stats.GenericPlans, stats.CustomPlans)
				}
				if stats.Envelope.Plan.ActualRows <= 0 {
					t.Fatalf("%s (mode=%s): expected ActualRows > 0, got %.0f",
						tc.name, mode, stats.Envelope.Plan.ActualRows)
				}
				t.Logf("%s [%s]: generic_plans=%d custom_plans=%d actual_rows=%.0f exec=%.3fms hits=%d",
					tc.name, mode, stats.GenericPlans, stats.CustomPlans,
					stats.Envelope.Plan.ActualRows, stats.Envelope.ExecutionTime, stats.Envelope.Plan.SharedHit)
				var seqScans []string
				collectSeqScanRelations(stats.Envelope.Plan, &seqScans)
				for _, rel := range seqScans {
					if rel == "agent_local_runs" || rel == "agent_execution_contexts" {
						planJSON, _ := json.MarshalIndent(stats.Envelope.Plan, "", "  ")
						t.Fatalf("%s (mode=%s, generic_plans=%d, custom_plans=%d) performed forbidden Seq Scan on %s (all seq scans: %s, exec=%.3fms, hits=%d)\nplan:\n%s",
							tc.name, mode, stats.GenericPlans, stats.CustomPlans, rel, strings.Join(seqScans, ","),
							stats.Envelope.ExecutionTime, stats.Envelope.Plan.SharedHit, string(planJSON))
					}
				}
			}
		})
	}
}
