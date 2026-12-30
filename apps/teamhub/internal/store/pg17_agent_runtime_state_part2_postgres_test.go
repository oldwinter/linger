package store_test

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

// Verbatim pre-rewrite BASE_SHA SQL oracles for oldwinter/linger#2813 Part 2.
const (
	p2BaseListRuntimePresentationRunsForAccountByRoomSQL = `
WITH latest AS (
  SELECT run.run_id,run.status,run.created_at,run.updated_at,run.finished_at,run.attempt_count,run.terminal,run.usage,
         context.tenant_id,context.agent_actor_id,
         COALESCE(CASE WHEN run.status='canceled' THEN left(run.terminal->>'reason',1000) END,'')::text AS stop_reason,
         coalesce(agent_local_run_effective_visibility_kind(run.run_id,run.visibility_kind),'')::text AS visibility_kind,
         coalesce(agent_local_run_queue_ahead(run.run_id),-1)::integer AS queue_ahead,
         coalesce(run.visibility_title,'')::text AS visibility_title
  FROM rooms room
  JOIN actors caller ON caller.tenant_id=room.tenant_id AND caller.account_id=$1::text AND caller.kind='human'
  JOIN active_room_members membership
    ON membership.room_id=collaboration_membership_room_id(room.id) AND membership.actor_id=caller.id
   AND room_actor_participating(room.id,caller.id)
  JOIN agent_execution_contexts context ON context.tenant_id=room.tenant_id
  JOIN agent_local_runs run ON run.context_key=context.context_key
   AND (run.status_room_id=room.id
        OR ($2::text<>'' AND run.status_room_id IS NULL AND context.context_kind='meta' AND context.room_id=room.id))
  WHERE room.id=$3::text
    AND ($2::text='' OR run.run_id=$2::text)
    AND ($2::text<>'' OR run.status IN ('queued','running')
      OR EXISTS (SELECT 1 FROM agent_local_run_inputs relation
        JOIN agent_runtime_inputs input ON input.context_key=relation.context_key AND input.input_id=relation.input_id
        JOIN messages source ON (source.id=input.source_message_id
              OR (input.source_kind='inbox' AND (input.payload->'invocationMessageIds') ? source.id))
         AND source.room_id=room.id AND source.tenant_id=room.tenant_id
        WHERE relation.run_id=run.run_id AND source.id=ANY($4::text[]))
      OR EXISTS (SELECT 1 FROM messages message
        WHERE message.local_run_id=run.run_id AND message.tenant_id=room.tenant_id AND message.room_id=room.id
          AND message.author_actor_id=context.agent_actor_id AND message.id=ANY($4::text[])))
  ORDER BY (run.status IN ('queued','running')) DESC,run.created_at DESC,run.run_id DESC
  LIMIT 100
)
SELECT latest.run_id,latest.status,latest.created_at,latest.updated_at,latest.finished_at,latest.attempt_count,latest.terminal,latest.usage,latest.agent_actor_id,latest.stop_reason,
       actor.kind AS agent_kind,actor.display_name AS agent_display_name,
       coalesce((SELECT max(event.event_ordinal) FROM agent_runtime_status_events event WHERE event.local_run_id=latest.run_id),0)::bigint AS event_ordinal,
       agent_local_run_replied(latest.run_id)::boolean AS replied,
       latest.visibility_kind,latest.queue_ahead,latest.visibility_title
FROM latest
JOIN actors actor ON actor.id=latest.agent_actor_id AND actor.tenant_id=latest.tenant_id
ORDER BY latest.created_at,latest.run_id`

	p2BaseListMessagesRoutineModelOverridesSQL = `
SELECT m.id AS message_id,
       coalesce(m.fired_routine_id, '')::text AS fired_routine_id,
       coalesce(rr.model_override, '')::text AS model_override,
       coalesce(rr.reasoning_effort_override, '')::text AS reasoning_effort_override,
       coalesce(rr.runs_in_mode, 'room')::text AS runs_in_mode,
       coalesce(run_snap.results_to_mode,
           CASE WHEN rr.results_to_mode IN ('room', 'thread', 'none') THEN rr.results_to_mode ELSE 'room' END,
           'room')::text AS results_to_mode
FROM messages m
LEFT JOIN room_reminders rr ON rr.id = m.fired_routine_id AND rr.tenant_id = m.tenant_id
LEFT JOIN LATERAL (
  SELECT rrun.results_to_mode FROM routine_runs rrun
  WHERE rrun.tenant_id = m.tenant_id
    AND (rrun.message_id = m.id OR EXISTS (
        SELECT 1 FROM routine_run_messages rrm
        WHERE rrm.routine_run_id = rrun.id AND rrm.tenant_id = rrun.tenant_id AND rrm.message_id = m.id))
  ORDER BY rrun.started_at DESC, rrun.id DESC
  LIMIT 1
) run_snap ON true
WHERE m.tenant_id = $1::text AND m.id = ANY($2::text[])`
)

type p2SpyRow struct{}

func (p2SpyRow) Scan(...any) error { return pgx.ErrNoRows }

type p2SQLSpy struct {
	sql  string
	args []any
}

func (s *p2SQLSpy) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	s.sql, s.args = sql, args
	return pgconn.CommandTag{}, errors.New("spy")
}
func (s *p2SQLSpy) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	s.sql, s.args = sql, args
	return nil, errors.New("spy")
}
func (s *p2SQLSpy) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	s.sql, s.args = sql, args
	return p2SpyRow{}
}

func p2SpySQL(fn func(*store.Queries)) (string, []any) {
	spy := &p2SQLSpy{}
	fn(store.New(spy))
	return spy.sql, spy.args
}

type p2PlanNode struct {
	NodeType        string       `json:"Node Type"`
	RelationName    string       `json:"Relation Name"`
	ActualLoops     float64      `json:"Actual Loops"`
	SharedHitBlocks int64        `json:"Shared Hit Blocks"`
	SharedReadBlks  int64        `json:"Shared Read Blocks"`
	Plans           []p2PlanNode `json:"Plans"`
}

type p2PlanEnvelope struct {
	Plan          p2PlanNode `json:"Plan"`
	ExecutionTime float64    `json:"Execution Time"`
}

type p2ExplainStats struct {
	Buffers, GenericPlans, CustomPlans int64
	ExecMS                             float64
	Root                               p2PlanNode
}

func p2SetupIsolatedPool(t *testing.T, prefix string) *pgxpool.Pool {
	t.Helper()
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx := t.Context()
	if strings.TrimSpace(os.Getenv("TEAMHUB_TEST_RUN_TOKEN")) != "" {
		cfg, err := testdb.ControlConfig(ctx)
		if err != nil {
			t.Fatalf("validate managed test control database: %v", err)
		}
		controlURL = cfg.ConnString()
	}
	controlPool, err := pgxpool.New(ctx, controlURL)
	if err != nil {
		t.Fatalf("connect test control database: %v", err)
	}
	t.Cleanup(controlPool.Close)
	var rnd [6]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		t.Fatalf("generate db suffix: %v", err)
	}
	dbName := prefix + "_" + hex.EncodeToString(rnd[:])
	if _, err := controlPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		t.Fatalf("create isolated db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, _ = controlPool.Exec(dropCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)")
	})
	testURL, err := testdb.WithDatabase(controlURL, dbName)
	if err != nil {
		t.Fatalf("build isolated db URL: %v", err)
	}
	if err := migrations.Up(ctx, testURL); err != nil {
		t.Fatalf("migrate isolated db %s: %v", dbName, err)
	}
	pool, err := pgxpool.New(ctx, testURL)
	if err != nil {
		t.Fatalf("connect isolated db %s: %v", dbName, err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func p2QuoteLit(s string) string { return "'" + strings.ReplaceAll(s, "'", "''") + "'" }

func p2FormatArgList(args []any) (string, error) {
	parts := make([]string, len(args))
	for i, a := range args {
		switch x := a.(type) {
		case string:
			parts[i] = p2QuoteLit(x) + "::text"
		case []string:
			if len(x) == 0 {
				parts[i] = "ARRAY[]::text[]"
			} else {
				elems := make([]string, len(x))
				for j, s := range x {
					elems[j] = p2QuoteLit(s)
				}
				parts[i] = "ARRAY[" + strings.Join(elems, ",") + "]::text[]"
			}
		default:
			return "", fmt.Errorf("unsupported arg type %T", a)
		}
	}
	return strings.Join(parts, ", "), nil
}

func p2NormVal(v any) string {
	if v == nil {
		return "<nil>"
	}
	switch x := v.(type) {
	case time.Time:
		return "T:" + x.UTC().Format(time.RFC3339Nano)
	case []byte:
		return "B:" + string(x)
	default:
		if b, err := json.Marshal(x); err == nil {
			return "J:" + string(b)
		}
		return fmt.Sprintf("%T:%v", x, x)
	}
}

func p2WithPrepared(
	ctx context.Context, conn *pgxpool.Conn, mode, stmtName string,
	paramTypes []string, querySQL string, args []any, warmup int, measure func(execSQL string) error,
) (int64, int64, error) {
	if _, err := conn.Exec(ctx, "SET plan_cache_mode = "+mode, pgx.QueryExecModeSimpleProtocol); err != nil {
		return 0, 0, err
	}
	prepSQL := fmt.Sprintf("PREPARE %s(%s) AS %s", stmtName, strings.Join(paramTypes, ", "), querySQL)
	if _, err := conn.Exec(ctx, prepSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
		return 0, 0, fmt.Errorf("prepare %s: %w", stmtName, err)
	}
	defer func() { _, _ = conn.Exec(ctx, "DEALLOCATE "+stmtName, pgx.QueryExecModeSimpleProtocol) }()
	litList, err := p2FormatArgList(args)
	if err != nil {
		return 0, 0, err
	}
	execSQL := fmt.Sprintf("EXECUTE %s(%s)", stmtName, litList)
	for range warmup {
		rows, err := conn.Query(ctx, execSQL, pgx.QueryExecModeSimpleProtocol)
		if err != nil {
			return 0, 0, err
		}
		for rows.Next() {
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return 0, 0, err
		}
		rows.Close()
	}
	if err := measure(execSQL); err != nil {
		return 0, 0, err
	}
	var genPlans, custPlans int64
	statSQL := "SELECT generic_plans, custom_plans FROM pg_prepared_statements WHERE name = " + p2QuoteLit(stmtName)
	if err := conn.QueryRow(ctx, statSQL, pgx.QueryExecModeSimpleProtocol).Scan(&genPlans, &custPlans); err != nil {
		return 0, 0, err
	}
	return genPlans, custPlans, nil
}

func p2ExecPreparedRows(
	ctx context.Context, conn *pgxpool.Conn, mode, stmtName string,
	paramTypes []string, querySQL string, args []any, warmup int,
) ([]string, [][]string, int64, int64, error) {
	var cols []string
	var out [][]string
	genPlans, custPlans, err := p2WithPrepared(ctx, conn, mode, stmtName, paramTypes, querySQL, args, warmup, func(execSQL string) error {
		rows, err := conn.Query(ctx, execSQL, pgx.QueryExecModeSimpleProtocol)
		if err != nil {
			return err
		}
		defer rows.Close()
		fds := rows.FieldDescriptions()
		cols = make([]string, len(fds))
		for i, fd := range fds {
			cols[i] = fd.Name
		}
		for rows.Next() {
			vals, err := rows.Values()
			if err != nil {
				return err
			}
			row := make([]string, len(vals))
			for i, v := range vals {
				row[i] = p2NormVal(v)
			}
			out = append(out, row)
		}
		return rows.Err()
	})
	return cols, out, genPlans, custPlans, err
}

func p2ExplainPrepared(
	ctx context.Context, conn *pgxpool.Conn, mode, stmtName string,
	paramTypes []string, querySQL string, args []any, warmup int,
) (p2ExplainStats, error) {
	var env []p2PlanEnvelope
	genPlans, custPlans, err := p2WithPrepared(ctx, conn, mode, stmtName, paramTypes, querySQL, args, warmup, func(execSQL string) error {
		var raw []byte
		if err := conn.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+execSQL, pgx.QueryExecModeSimpleProtocol).Scan(&raw); err != nil {
			return err
		}
		if err := json.Unmarshal(raw, &env); err != nil || len(env) == 0 {
			return fmt.Errorf("decode explain json: %w", err)
		}
		return nil
	})
	if err != nil {
		return p2ExplainStats{}, err
	}
	return p2ExplainStats{
		Buffers: env[0].Plan.SharedHitBlocks + env[0].Plan.SharedReadBlks, ExecMS: env[0].ExecutionTime,
		GenericPlans: genPlans, CustomPlans: custPlans, Root: env[0].Plan,
	}, nil
}

func p2HasExecutedSeqScan(node p2PlanNode, rel string) bool {
	if node.NodeType == "Seq Scan" && node.RelationName == rel && node.ActualLoops > 0 {
		return true
	}
	for _, ch := range node.Plans {
		if p2HasExecutedSeqScan(ch, rel) {
			return true
		}
	}
	return false
}

func p2SortRows(rows [][]string) [][]string {
	cp := make([][]string, len(rows))
	copy(cp, rows)
	sort.Slice(cp, func(i, j int) bool {
		for k := 0; k < len(cp[i]) && k < len(cp[j]); k++ {
			if cp[i][k] != cp[j][k] {
				return cp[i][k] < cp[j][k]
			}
		}
		return len(cp[i]) < len(cp[j])
	})
	return cp
}

func p2AssertParityAllModes(
	t *testing.T, conn *pgxpool.Conn, label string, paramTypes []string,
	baseSQL, liveSQL string, args []any, ordered, expectNonEmpty bool,
) (int, int) {
	t.Helper()
	ctx := t.Context()
	baseCols, baseRows, _, _, err := p2ExecPreparedRows(ctx, conn, "force_custom_plan", "p2_b_ref", paramTypes, baseSQL, args, 0)
	if err != nil {
		t.Fatalf("%s baseline exec failed: %v", label, err)
	}
	if expectNonEmpty && len(baseRows) == 0 {
		t.Fatalf("%s: expected non-empty baseline rows", label)
	}
	wantRows := baseRows
	if !ordered {
		wantRows = p2SortRows(baseRows)
	}
	checks := 0
	for _, m := range []struct {
		name   string
		warmup int
	}{{"force_custom_plan", 0}, {"force_generic_plan", 0}, {"auto", 6}} {
		gotCols, gotRows, genPlans, custPlans, err := p2ExecPreparedRows(ctx, conn, m.name, "p2_c_"+m.name, paramTypes, liveSQL, args, m.warmup)
		if err != nil {
			t.Fatalf("%s (%s) live exec failed: %v", label, m.name, err)
		}
		if (m.name == "force_custom_plan" && (custPlans < 1 || genPlans != 0)) ||
			(m.name == "force_generic_plan" && (genPlans < 1 || custPlans != 0)) ||
			(m.name == "auto" && custPlans+genPlans < 7) {
			t.Fatalf("%s (%s): unexpected plan counts gen=%d cust=%d", label, m.name, genPlans, custPlans)
		}
		if !reflect.DeepEqual(gotCols, baseCols) {
			t.Fatalf("%s (%s): cols got=%v want=%v", label, m.name, gotCols, baseCols)
		}
		cmpGot := gotRows
		if !ordered {
			cmpGot = p2SortRows(gotRows)
		}
		if !reflect.DeepEqual(cmpGot, wantRows) {
			t.Fatalf("%s (%s): row mismatch\n  got(%d):  %v\n  want(%d): %v", label, m.name, len(cmpGot), cmpGot, len(wantRows), wantRows)
		}
		checks++
	}
	return checks, len(baseRows)
}

func TestPG17AgentRuntimeStatePart2DifferentialParity(t *testing.T) {
	pool := p2SetupIsolatedPool(t, "ars_p2_parity")
	ctx := t.Context()

	// Verify both live queries are 100% clock-independent (no wall-clock functions).
	livePresSQL, _ := p2SpySQL(func(sq *store.Queries) {
		_, _ = sq.ListRuntimePresentationRunsForAccountByRoom(ctx, store.ListRuntimePresentationRunsForAccountByRoomParams{
			AccountID: "a", RunID: "", RoomID: "r", MessageIds: []string{"m"},
		})
	})
	liveRMOSQL, _ := p2SpySQL(func(sq *store.Queries) {
		_, _ = sq.ListMessagesRoutineModelOverrides(ctx, store.ListMessagesRoutineModelOverridesParams{
			TenantID: "t", MessageIds: []string{"m"},
		})
	})
	for name, sqlText := range map[string]string{
		"ListRuntimePresentationRunsForAccountByRoom": livePresSQL,
		"ListMessagesRoutineModelOverrides":           liveRMOSQL,
	} {
		lower := strings.ToLower(sqlText)
		if strings.Contains(lower, "now()") || strings.Contains(lower, "clock_timestamp()") || strings.Contains(lower, "current_timestamp") {
			t.Fatalf("%s unexpectedly references wall-clock function", name)
		}
	}

	// Deterministic fixed-timestamp seed (zero now()/clock_timestamp()).
	seedSQL := `
BEGIN;
SET LOCAL session_replication_role = replica;
INSERT INTO accounts(id, email, password_hash, created_at) VALUES
  ('acct_owner','owner@p2.invalid','h',timestamptz '2026-06-01T00:00:00Z'),
  ('acct_left','left@p2.invalid','h',timestamptz '2026-06-01T00:00:00Z'),
  ('acct_outsider','out@p2.invalid','h',timestamptz '2026-06-01T00:00:00Z'),
  ('acct_tenant_b','tb@p2.invalid','h',timestamptz '2026-06-01T00:00:00Z');
INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle, created_at) VALUES
  ('h_owner','tenant_a','human','Owner Human','acct_owner',NULL,timestamptz '2026-06-01T00:00:00Z'),
  ('h_left','tenant_a','human','Departed Human','acct_left',NULL,timestamptz '2026-06-01T00:00:00Z'),
  ('h_outsider','tenant_a','human','Outsider Human','acct_outsider',NULL,timestamptz '2026-06-01T00:00:00Z'),
  ('h_tb','tenant_b','human','Tenant B Human','acct_tenant_b',NULL,timestamptz '2026-06-01T00:00:00Z'),
  ('ag_main','tenant_a','agent','Main Agent',NULL,'ag_main',timestamptz '2026-06-01T00:00:00Z'),
  ('ag_second','tenant_a','agent','Second Agent',NULL,'ag_second',timestamptz '2026-06-01T00:00:00Z'),
  ('ag_anotherme','tenant_a','agent','Linger AnotherMe',NULL,'ag_am',timestamptz '2026-06-01T00:00:00Z'),
  ('ag_tb','tenant_b','agent','Tenant B Agent',NULL,'ag_tb',timestamptz '2026-06-01T00:00:00Z');
INSERT INTO agent_registrations(actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,agent_type,created_by_actor_id,represented_human_actor_id,user_artifact_owner_actor_id,computer_id,local_runtime_type,workspace_grant_id,created_at,updated_at) VALUES
  ('ag_main','tenant_a','agm_main','active','inst','local/qwen','general','h_owner',NULL,NULL,'comp_1','pi','wg_1',timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('ag_second','tenant_a','agm_second','active','inst','local/qwen','general','h_owner',NULL,NULL,'comp_1','pi','wg_1',timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('ag_anotherme','tenant_a','agm_am','active','inst','local/qwen','anotherme','h_outsider','h_owner','h_owner','comp_1','pi','wg_1',timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('ag_tb','tenant_b','agm_tb','active','inst','local/qwen','anotherme','h_tb','h_tb','h_tb','comp_b','pi','wg_b',timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z');
INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,direct_human_actor_id,direct_agent_actor_id,parent_room_id,root_message_id,created_at,updated_at) VALUES
  ('room_main','tenant_a','Main Room','h_owner',NULL,NULL,NULL,NULL,timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('room_thread','tenant_a','Main Thread','h_owner',NULL,NULL,'room_main','msg_thread_root',timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('room_other','tenant_a','Other Room','h_owner',NULL,NULL,NULL,NULL,timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('room_direct_am','tenant_a','Direct AnotherMe','h_owner','h_owner','ag_anotherme',NULL,NULL,timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('room_cap','tenant_a','Limit 100 Room','h_owner',NULL,NULL,NULL,NULL,timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('room_tb','tenant_b','Tenant B Room','h_tb','h_tb','ag_tb',NULL,NULL,timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z');
INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id,membership_epoch_id,joined_at,updated_at) VALUES
  ('room_main','tenant_a','h_owner','owner','h_owner','ep_ho_main',timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('room_main','tenant_a','h_left','member','h_owner','ep_hl_main',timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('room_main','tenant_a','ag_main','member','h_owner','ep_am_main',timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('room_main','tenant_a','ag_second','member','h_owner','ep_as_main',timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('room_other','tenant_a','h_owner','owner','h_owner','ep_ho_other',timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('room_other','tenant_a','ag_main','member','h_owner','ep_am_other',timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('room_direct_am','tenant_a','h_owner','owner','h_owner','ep_ho_am',timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('room_direct_am','tenant_a','ag_anotherme','member','h_owner','ep_ag_am',timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('room_cap','tenant_a','h_owner','owner','h_owner','ep_ho_cap',timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('room_cap','tenant_a','ag_main','member','h_owner','ep_am_cap',timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('room_tb','tenant_b','h_tb','owner','h_tb','ep_htb',timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('room_tb','tenant_b','ag_tb','member','h_tb','ep_agtb',timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z');
INSERT INTO room_member_states(room_id,actor_id,participation_epoch_id,left_at) VALUES
  ('room_main','h_left','ep_hl_main',timestamptz '2026-06-01T00:05:00Z');
INSERT INTO agent_execution_contexts(context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,room_id,membership_epoch_id,room_kind,task_id,created_at,updated_at) VALUES
  ('ctx_main_ag1','tenant_a','ag_main','agm_main','meta','active','room_main','ep_am_main','collaboration',NULL,timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('ctx_main_ag2','tenant_a','ag_second','agm_second','meta','active','room_main','ep_as_main','collaboration',NULL,timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('ctx_task_ag1','tenant_a','ag_main','agm_main','alter_ego','active',NULL,NULL,NULL,'wi_1',timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('ctx_other_ag1','tenant_a','ag_main','agm_main','meta','active','room_other','ep_am_other','collaboration',NULL,timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('ctx_direct_am','tenant_a','ag_anotherme','agm_am','meta','active','room_direct_am','ep_ag_am','direct',NULL,timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('ctx_cap_ag1','tenant_a','ag_main','agm_main','meta','active','room_cap','ep_am_cap','collaboration',NULL,timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('ctx_tb','tenant_b','ag_tb','agm_tb','meta','active','room_tb','ep_agtb','direct',NULL,timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z');
INSERT INTO agent_local_runs(run_id,context_key,status,terminal,usage,visibility_kind,visibility_title,attempt_count,status_room_id,created_at,updated_at,started_at,finished_at) VALUES
  ('run_m_running','ctx_main_ag1','running',NULL,'{"op1":{"input_tokens":12}}'::jsonb,'starting','Working on it',1,'room_main',timestamptz '2026-06-01T01:00:00Z',timestamptz '2026-06-01T01:00:10Z',timestamptz '2026-06-01T01:00:01Z',NULL),
  ('run_m_queued_1','ctx_main_ag1','queued',NULL,'{}'::jsonb,'starting','Queued first',0,'room_main',timestamptz '2026-06-01T01:01:00Z',timestamptz '2026-06-01T01:01:00Z',NULL,NULL),
  ('run_m_task_queued','ctx_task_ag1','queued',NULL,'{}'::jsonb,'foreground','Task queued',0,'room_main',timestamptz '2026-06-01T01:01:00Z',timestamptz '2026-06-01T01:01:00Z',NULL,NULL),
  ('run_m_src_msg','ctx_main_ag1','succeeded','{"type":"succeeded"}'::jsonb,'{}'::jsonb,'foreground',NULL,1,'room_main',timestamptz '2026-06-01T00:10:00Z',timestamptz '2026-06-01T00:10:05Z',timestamptz '2026-06-01T00:10:01Z',timestamptz '2026-06-01T00:10:05Z'),
  ('run_m_invoc_arr','ctx_main_ag1','failed','{"type":"failed","reason":"ignored_for_failed"}'::jsonb,'{}'::jsonb,'foreground',NULL,2,'room_main',timestamptz '2026-06-01T00:20:00Z',timestamptz '2026-06-01T00:20:05Z',timestamptz '2026-06-01T00:20:01Z',timestamptz '2026-06-01T00:20:05Z'),
  ('run_m_published','ctx_main_ag2','canceled',jsonb_build_object('type','canceled','reason',repeat('x',1200)),'{}'::jsonb,'background_routine','Canceled run',1,'room_main',timestamptz '2026-06-01T00:20:00Z',timestamptz '2026-06-01T00:20:09Z',timestamptz '2026-06-01T00:20:01Z',timestamptz '2026-06-01T00:20:09Z'),
  ('run_m_noninbox_excl','ctx_main_ag1','succeeded','{"type":"succeeded"}'::jsonb,'{}'::jsonb,'foreground',NULL,1,'room_main',timestamptz '2026-06-01T00:30:00Z',timestamptz '2026-06-01T00:30:05Z',timestamptz '2026-06-01T00:30:01Z',timestamptz '2026-06-01T00:30:05Z'),
  ('run_m_wrong_author','ctx_main_ag2','succeeded','{"type":"succeeded"}'::jsonb,'{}'::jsonb,'foreground',NULL,1,'room_main',timestamptz '2026-06-01T00:31:00Z',timestamptz '2026-06-01T00:31:05Z',timestamptz '2026-06-01T00:31:01Z',timestamptz '2026-06-01T00:31:05Z'),
  ('run_m_withdrawn','ctx_main_ag1','succeeded','{"type":"succeeded"}'::jsonb,'{}'::jsonb,'foreground',NULL,1,'room_main',timestamptz '2026-06-01T00:35:00Z',timestamptz '2026-06-01T00:35:05Z',timestamptz '2026-06-01T00:35:01Z',timestamptz '2026-06-01T00:35:05Z'),
  ('run_m_early_null','ctx_main_ag1','failed','{"type":"failed"}'::jsonb,'{}'::jsonb,'starting',NULL,1,NULL,timestamptz '2026-06-01T00:40:00Z',timestamptz '2026-06-01T00:40:05Z',timestamptz '2026-06-01T00:40:01Z',timestamptz '2026-06-01T00:40:05Z'),
  ('run_m_task_null','ctx_task_ag1','failed','{"type":"failed"}'::jsonb,'{}'::jsonb,'starting',NULL,1,NULL,timestamptz '2026-06-01T00:41:00Z',timestamptz '2026-06-01T00:41:05Z',timestamptz '2026-06-01T00:41:01Z',timestamptz '2026-06-01T00:41:05Z'),
  ('run_thread_done','ctx_main_ag1','succeeded','{"type":"succeeded"}'::jsonb,'{}'::jsonb,'foreground',NULL,1,'room_thread',timestamptz '2026-06-01T00:50:00Z',timestamptz '2026-06-01T00:50:05Z',timestamptz '2026-06-01T00:50:01Z',timestamptz '2026-06-01T00:50:05Z'),
  ('run_other_running','ctx_other_ag1','running',NULL,'{}'::jsonb,'foreground',NULL,1,'room_other',timestamptz '2026-06-01T01:02:00Z',timestamptz '2026-06-01T01:02:05Z',timestamptz '2026-06-01T01:02:01Z',NULL),
  ('run_am_running','ctx_direct_am','running',NULL,'{}'::jsonb,'foreground','AnotherMe run',1,'room_direct_am',timestamptz '2026-06-01T01:03:00Z',timestamptz '2026-06-01T01:03:05Z',timestamptz '2026-06-01T01:03:01Z',NULL),
  ('run_tb_running','ctx_tb','running',NULL,'{}'::jsonb,'foreground',NULL,1,'room_tb',timestamptz '2026-06-01T01:04:00Z',timestamptz '2026-06-01T01:04:05Z',timestamptz '2026-06-01T01:04:01Z',NULL),
  ('run_cap_q_old','ctx_cap_ag1','queued',NULL,'{}'::jsonb,'foreground',NULL,0,'room_cap',timestamptz '2026-05-01T00:00:01Z',timestamptz '2026-05-01T00:00:01Z',NULL,NULL),
  ('run_cap_r_old','ctx_cap_ag1','running',NULL,'{}'::jsonb,'foreground',NULL,1,'room_cap',timestamptz '2026-05-01T00:00:02Z',timestamptz '2026-05-01T00:00:02Z',timestamptz '2026-05-01T00:00:02Z',NULL);
INSERT INTO agent_local_runs(run_id,context_key,status,terminal,created_at,updated_at,started_at,finished_at,attempt_count,status_room_id)
SELECT format('run_cap_done_%s',lpad(g::text,3,'0')),'ctx_cap_ag1','succeeded','{"type":"succeeded"}'::jsonb,
       timestamptz '2026-06-01T02:00:00Z'+make_interval(secs=>g),timestamptz '2026-06-01T02:00:00Z'+make_interval(secs=>g+1),
       timestamptz '2026-06-01T02:00:00Z'+make_interval(secs=>g),timestamptz '2026-06-01T02:00:00Z'+make_interval(secs=>g+1),1,'room_cap'
FROM generate_series(1,103) g;
INSERT INTO agent_runtime_status_events(local_run_id,event_ordinal,command_id,segment_id,event_type,payload,created_at) VALUES
  ('run_m_running',5,'cmd_p2_1','seg_1','presentation.output_created','{"output_id":"out_1","continues":false}'::jsonb,timestamptz '2026-06-01T01:00:05Z');
INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,local_run_id,created_at) VALUES
  ('msg_thread_root','tenant_a','room_main','h_owner','root','[{"type":"text","content":"r"}]'::jsonb,'conversation',NULL,timestamptz '2026-06-01T00:01:00Z'),
  ('msg_src_direct','tenant_a','room_main','h_owner','direct','[{"type":"text","content":"d"}]'::jsonb,'conversation',NULL,timestamptz '2026-06-01T00:09:00Z'),
  ('msg_invoc_arr','tenant_a','room_main','h_owner','invoc','[{"type":"text","content":"i"}]'::jsonb,'conversation',NULL,timestamptz '2026-06-01T00:19:00Z'),
  ('msg_pub_ag2','tenant_a','room_main','ag_second','pub','[{"type":"text","content":"p"}]'::jsonb,'conversation','run_m_published',timestamptz '2026-06-01T00:20:02Z'),
  ('msg_multi_dedup','tenant_a','room_main','ag_main','dedup','[{"type":"text","content":"m"}]'::jsonb,'conversation','run_m_running',timestamptz '2026-06-01T01:00:02Z'),
  ('msg_noninbox_excl','tenant_a','room_main','h_owner','excl','[{"type":"text","content":"e"}]'::jsonb,'conversation',NULL,timestamptz '2026-06-01T00:29:00Z'),
  ('msg_wrong_author','tenant_a','room_main','ag_main','wrong','[{"type":"text","content":"w"}]'::jsonb,'conversation','run_m_wrong_author',timestamptz '2026-06-01T00:31:02Z'),
  ('msg_withdrawn','tenant_a','room_main','h_owner','withdrawn','[{"type":"text","content":"q"}]'::jsonb,'conversation',NULL,timestamptz '2026-06-01T00:34:00Z'),
  ('msg_early_null','tenant_a','room_main','h_owner','early','[{"type":"text","content":"n"}]'::jsonb,'conversation',NULL,timestamptz '2026-06-01T00:39:00Z'),
  ('msg_thread_1','tenant_a','room_thread','h_owner','th','[{"type":"text","content":"t"}]'::jsonb,'conversation',NULL,timestamptz '2026-06-01T00:49:00Z'),
  ('msg_other_room','tenant_a','room_other','h_owner','oth','[{"type":"text","content":"o"}]'::jsonb,'conversation',NULL,timestamptz '2026-06-01T01:01:00Z');
INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,local_run_id,created_at)
SELECT format('msg_cap_%s',lpad(g::text,3,'0')),'tenant_a','room_cap','ag_main','cap','[{"type":"text","content":"c"}]'::jsonb,
       'conversation',format('run_cap_done_%s',lpad(g::text,3,'0')),timestamptz '2026-06-01T02:00:00Z'+make_interval(secs=>g)
FROM generate_series(1,103) g;
INSERT INTO agent_runtime_inputs(context_key,input_id,input_sequence,payload,payload_hash,source_kind,source_message_id,source_inbox_id,status,selection_result,created_at,updated_at) VALUES
  ('ctx_main_ag1','inp_src_direct',1,'{}'::jsonb,decode(repeat('11',32),'hex'),'trusted_turn','msg_src_direct',NULL,'handled',NULL,timestamptz '2026-06-01T00:09:30Z',timestamptz '2026-06-01T00:09:30Z'),
  ('ctx_main_ag1','inp_invoc_arr',2,'{"invocationMessageIds":["unrelated","msg_invoc_arr"]}'::jsonb,decode(repeat('22',32),'hex'),'inbox',NULL,'room:room_main','handled',NULL,timestamptz '2026-06-01T00:19:30Z',timestamptz '2026-06-01T00:19:30Z'),
  ('ctx_main_ag1','inp_multi_dedup',3,'{"invocationMessageIds":["msg_multi_dedup"]}'::jsonb,decode(repeat('33',32),'hex'),'inbox','msg_multi_dedup','room:room_main','handled',NULL,timestamptz '2026-06-01T01:00:00Z',timestamptz '2026-06-01T01:00:00Z'),
  ('ctx_main_ag1','inp_noninbox',4,'{"invocationMessageIds":["msg_noninbox_excl"]}'::jsonb,decode(repeat('44',32),'hex'),'trusted_turn',NULL,NULL,'handled',NULL,timestamptz '2026-06-01T00:29:30Z',timestamptz '2026-06-01T00:29:30Z'),
  ('ctx_main_ag1','inp_withdrawn',5,'{"invocationMessageIds":["msg_withdrawn"]}'::jsonb,decode(repeat('55',32),'hex'),'inbox','msg_withdrawn','room:room_main','handled','{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb,timestamptz '2026-06-01T00:34:30Z',timestamptz '2026-06-01T00:34:30Z'),
  ('ctx_main_ag1','inp_early_null',6,'{"invocationMessageIds":["msg_early_null"]}'::jsonb,decode(repeat('66',32),'hex'),'inbox','msg_early_null','room:room_main','handled',NULL,timestamptz '2026-06-01T00:39:30Z',timestamptz '2026-06-01T00:39:30Z'),
  ('ctx_main_ag1','inp_thread_1',7,'{"invocationMessageIds":["msg_thread_1"]}'::jsonb,decode(repeat('77',32),'hex'),'inbox','msg_thread_1','thread:room_thread','handled',NULL,timestamptz '2026-06-01T00:49:30Z',timestamptz '2026-06-01T00:49:30Z');
INSERT INTO agent_local_run_inputs(run_id,context_key,input_id,relation,ordinal,created_at) VALUES
  ('run_m_src_msg','ctx_main_ag1','inp_src_direct','initial',1,timestamptz '2026-06-01T00:10:00Z'),
  ('run_m_invoc_arr','ctx_main_ag1','inp_invoc_arr','initial',1,timestamptz '2026-06-01T00:20:00Z'),
  ('run_m_running','ctx_main_ag1','inp_multi_dedup','initial',1,timestamptz '2026-06-01T01:00:00Z'),
  ('run_m_noninbox_excl','ctx_main_ag1','inp_noninbox','initial',1,timestamptz '2026-06-01T00:30:00Z'),
  ('run_m_withdrawn','ctx_main_ag1','inp_withdrawn','initial',1,timestamptz '2026-06-01T00:35:00Z'),
  ('run_m_early_null','ctx_main_ag1','inp_early_null','initial',1,timestamptz '2026-06-01T00:40:00Z'),
  ('run_thread_done','ctx_main_ag1','inp_thread_1','initial',1,timestamptz '2026-06-01T00:50:00Z');
INSERT INTO room_reminders(id,tenant_id,room_id,created_by_actor_id,instruction,mention_actor_id,cadence_kind,timezone,hour,minute,enabled,next_run_at,name,model_override,reasoning_effort_override,runs_in_mode,results_to_mode,results_to_target,results_to_owner_actor_id,results_to_binding_snapshot,created_at,updated_at) VALUES
  ('rem_none','tenant_a','room_main','h_owner','Quiet','ag_main','daily','UTC',9,0,true,timestamptz '2026-06-02T09:00:00Z','R None','openai/gpt-5','high','fresh_session','none',NULL,NULL,NULL,timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('rem_thread','tenant_a','room_main','h_owner','Thread','ag_main','daily','UTC',9,0,true,timestamptz '2026-06-02T09:00:00Z','R Thread',NULL,NULL,'room','thread',NULL,NULL,NULL,timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('rem_ext','tenant_a','room_main','h_owner','Ext','ag_main','daily','UTC',9,0,true,timestamptz '2026-06-02T09:00:00Z','R Ext','anthropic/claude','medium','fresh_session','external_channel','channel:C1','h_owner','{"provider":"slack"}'::jsonb,timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'),
  ('rem_tb','tenant_b','room_tb','h_tb','TB','ag_tb','daily','UTC',9,0,true,timestamptz '2026-06-02T09:00:00Z','R TB','tb/model','low','fresh_session','thread',NULL,NULL,NULL,timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z');
INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,fired_routine_id,fired_routine_instruction,created_at) VALUES
  ('msg_rmo_direct','tenant_a','room_main','h_owner','r1','[{"type":"text","content":"1"}]'::jsonb,'agent_runtime','rem_none','Quiet',timestamptz '2026-06-01T03:00:00Z'),
  ('msg_rmo_rrm_only','tenant_a','room_main','h_owner','r2','[{"type":"text","content":"2"}]'::jsonb,'agent_runtime','rem_thread','Thread',timestamptz '2026-06-01T03:01:00Z'),
  ('msg_rmo_both_rrm_wins','tenant_a','room_main','h_owner','r3','[{"type":"text","content":"3"}]'::jsonb,'agent_runtime','rem_none','Quiet',timestamptz '2026-06-01T03:02:00Z'),
  ('msg_rmo_both_dir_wins','tenant_a','room_main','h_owner','r4','[{"type":"text","content":"4"}]'::jsonb,'agent_runtime','rem_none','Quiet',timestamptz '2026-06-01T03:03:00Z'),
  ('msg_rmo_tie','tenant_a','room_main','h_owner','r5','[{"type":"text","content":"5"}]'::jsonb,'agent_runtime','rem_none','Quiet',timestamptz '2026-06-01T03:04:00Z'),
  ('msg_rmo_dup_same_run','tenant_a','room_main','h_owner','r6','[{"type":"text","content":"6"}]'::jsonb,'agent_runtime','rem_none','Quiet',timestamptz '2026-06-01T03:05:00Z'),
  ('msg_rmo_null_fallback_none','tenant_a','room_main','h_owner','r7','[{"type":"text","content":"7"}]'::jsonb,'agent_runtime','rem_none','Quiet',timestamptz '2026-06-01T03:06:00Z'),
  ('msg_rmo_null_fallback_ext','tenant_a','room_main','h_owner','r8','[{"type":"text","content":"8"}]'::jsonb,'agent_runtime','rem_ext','Ext',timestamptz '2026-06-01T03:07:00Z'),
  ('msg_rmo_null_beats_older','tenant_a','room_main','h_owner','r9','[{"type":"text","content":"9"}]'::jsonb,'agent_runtime','rem_none','Quiet',timestamptz '2026-06-01T03:08:00Z'),
  ('msg_rmo_plain','tenant_a','room_main','h_owner','plain','[{"type":"text","content":"p"}]'::jsonb,'conversation',NULL,NULL,timestamptz '2026-06-01T03:09:00Z'),
  ('msg_rmo_tb','tenant_b','room_tb','h_tb','tb','[{"type":"text","content":"b"}]'::jsonb,'agent_runtime','rem_tb','TB',timestamptz '2026-06-01T03:10:00Z');
INSERT INTO routine_runs(id,tenant_id,room_id,routine_id,trigger_kind,status,started_at,finished_at,message_id,results_to_mode,results_to_target,results_to_owner_actor_id,results_to_binding_snapshot,created_at,updated_at) VALUES
  ('rr_dir_1','tenant_a','room_main','rem_none','scheduled','succeeded',timestamptz '2026-06-01T03:00:00Z',timestamptz '2026-06-01T03:00:10Z','msg_rmo_direct','linear_issue','ENG-42','h_owner','{"provider":"linear"}'::jsonb,timestamptz '2026-06-01T03:00:00Z',timestamptz '2026-06-01T03:00:10Z'),
  ('rr_rrm_only','tenant_a','room_main','rem_thread','app_listener','succeeded',timestamptz '2026-06-01T03:01:00Z',timestamptz '2026-06-01T03:01:10Z',NULL,'external_channel','channel:C1','h_owner','{"provider":"slack"}'::jsonb,timestamptz '2026-06-01T03:01:00Z',timestamptz '2026-06-01T03:01:10Z'),
  ('rr_both_old_dir','tenant_a','room_main','rem_none','scheduled','succeeded',timestamptz '2026-06-01T03:02:00Z',timestamptz '2026-06-01T03:02:10Z','msg_rmo_both_rrm_wins','room',NULL,NULL,NULL,timestamptz '2026-06-01T03:02:00Z',timestamptz '2026-06-01T03:02:10Z'),
  ('rr_both_new_rrm','tenant_a','room_main','rem_none','app_listener','succeeded',timestamptz '2026-06-01T03:02:30Z',timestamptz '2026-06-01T03:02:40Z',NULL,'thread',NULL,NULL,NULL,timestamptz '2026-06-01T03:02:30Z',timestamptz '2026-06-01T03:02:40Z'),
  ('rr_both_old_rrm','tenant_a','room_main','rem_none','app_listener','succeeded',timestamptz '2026-06-01T03:03:00Z',timestamptz '2026-06-01T03:03:10Z',NULL,'thread',NULL,NULL,NULL,timestamptz '2026-06-01T03:03:00Z',timestamptz '2026-06-01T03:03:10Z'),
  ('rr_both_new_dir','tenant_a','room_main','rem_none','scheduled','succeeded',timestamptz '2026-06-01T03:03:30Z',timestamptz '2026-06-01T03:03:40Z','msg_rmo_both_dir_wins','external_channel','channel:C2','h_owner','{"provider":"slack"}'::jsonb,timestamptz '2026-06-01T03:03:30Z',timestamptz '2026-06-01T03:03:40Z'),
  ('rr_tie_a','tenant_a','room_main','rem_none','scheduled','succeeded',timestamptz '2026-06-01T03:04:00Z',timestamptz '2026-06-01T03:04:10Z','msg_rmo_tie','room',NULL,NULL,NULL,timestamptz '2026-06-01T03:04:00Z',timestamptz '2026-06-01T03:04:10Z'),
  ('rr_tie_z','tenant_a','room_main','rem_none','app_listener','succeeded',timestamptz '2026-06-01T03:04:00Z',timestamptz '2026-06-01T03:04:10Z',NULL,'thread',NULL,NULL,NULL,timestamptz '2026-06-01T03:04:00Z',timestamptz '2026-06-01T03:04:10Z'),
  ('rr_dup_same','tenant_a','room_main','rem_none','scheduled','succeeded',timestamptz '2026-06-01T03:05:00Z',timestamptz '2026-06-01T03:05:10Z','msg_rmo_dup_same_run','thread',NULL,NULL,NULL,timestamptz '2026-06-01T03:05:00Z',timestamptz '2026-06-01T03:05:10Z'),
  ('rr_null_none','tenant_a','room_main','rem_none','scheduled','running',timestamptz '2026-06-01T03:06:00Z',NULL,'msg_rmo_null_fallback_none',NULL,NULL,NULL,NULL,timestamptz '2026-06-01T03:06:00Z',timestamptz '2026-06-01T03:06:00Z'),
  ('rr_null_ext','tenant_a','room_main','rem_ext','scheduled','running',timestamptz '2026-06-01T03:07:00Z',NULL,'msg_rmo_null_fallback_ext',NULL,NULL,NULL,NULL,timestamptz '2026-06-01T03:07:00Z',timestamptz '2026-06-01T03:07:00Z'),
  ('rr_older_nonnull','tenant_a','room_main','rem_none','scheduled','succeeded',timestamptz '2026-06-01T03:08:00Z',timestamptz '2026-06-01T03:08:05Z','msg_rmo_null_beats_older','thread',NULL,NULL,NULL,timestamptz '2026-06-01T03:08:00Z',timestamptz '2026-06-01T03:08:05Z'),
  ('rr_newer_null','tenant_a','room_main','rem_none','app_listener','running',timestamptz '2026-06-01T03:08:30Z',NULL,NULL,NULL,NULL,NULL,NULL,timestamptz '2026-06-01T03:08:30Z',timestamptz '2026-06-01T03:08:30Z'),
  ('rr_tb_1','tenant_b','room_tb','rem_tb','scheduled','succeeded',timestamptz '2026-06-01T03:10:00Z',timestamptz '2026-06-01T03:10:10Z','msg_rmo_tb','none',NULL,NULL,NULL,timestamptz '2026-06-01T03:10:00Z',timestamptz '2026-06-01T03:10:10Z'),
  ('rr_tb_decoy','tenant_b','room_tb','rem_tb','scheduled','succeeded',timestamptz '2026-06-01T09:00:00Z',timestamptz '2026-06-01T09:00:10Z','msg_rmo_direct','room',NULL,NULL,NULL,timestamptz '2026-06-01T09:00:00Z',timestamptz '2026-06-01T09:00:10Z');
INSERT INTO routine_run_messages(routine_run_id,tenant_id,message_id,created_at) VALUES
  ('rr_rrm_only','tenant_a','msg_rmo_rrm_only',timestamptz '2026-06-01T03:01:00Z'),
  ('rr_both_new_rrm','tenant_a','msg_rmo_both_rrm_wins',timestamptz '2026-06-01T03:02:30Z'),
  ('rr_both_old_rrm','tenant_a','msg_rmo_both_dir_wins',timestamptz '2026-06-01T03:03:00Z'),
  ('rr_tie_z','tenant_a','msg_rmo_tie',timestamptz '2026-06-01T03:04:00Z'),
  ('rr_dup_same','tenant_a','msg_rmo_dup_same_run',timestamptz '2026-06-01T03:05:00Z'),
  ('rr_newer_null','tenant_a','msg_rmo_null_beats_older',timestamptz '2026-06-01T03:08:30Z');
COMMIT;
ANALYZE;`
	if _, err := pool.Exec(ctx, seedSQL); err != nil {
		t.Fatalf("seed parity dataset: %v", err)
	}
	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer conn.Release()

	q := store.New(pool)
	totalChecks := 0
	allMainMsgs := []string{
		"msg_src_direct", "msg_invoc_arr", "msg_pub_ag2", "msg_multi_dedup", "msg_multi_dedup",
		"msg_noninbox_excl", "msg_wrong_author", "msg_withdrawn", "msg_early_null", "msg_other_room", "msg_missing",
	}
	capMsgs := make([]string, 0, 103)
	for i := 1; i <= 103; i++ {
		capMsgs = append(capMsgs, fmt.Sprintf("msg_cap_%03d", i))
	}

	presTypes := []string{"text", "text", "text", "text[]"}
	type presP = store.ListRuntimePresentationRunsForAccountByRoomParams
	presCases := []struct {
		name     string
		p        presP
		nonEmpty bool
		wantN    int
	}{
		{"main_all_branches_and_dedup", presP{AccountID: "acct_owner", RoomID: "room_main", MessageIds: allMainMsgs}, true, 7},
		{"main_empty_msgs_unfinished_only", presP{AccountID: "acct_owner", RoomID: "room_main", MessageIds: []string{}}, true, 3},
		{"main_unrelated_msgs_unfinished_only", presP{AccountID: "acct_owner", RoomID: "room_main", MessageIds: []string{"msg_missing"}}, true, 3},
		{"main_explicit_run_id_finished", presP{AccountID: "acct_owner", RoomID: "room_main", RunID: "run_m_published"}, true, 1},
		{"main_explicit_run_id_early_null_meta", presP{AccountID: "acct_owner", RoomID: "room_main", RunID: "run_m_early_null"}, true, 1},
		{"main_explicit_run_id_null_nonmeta_excluded", presP{AccountID: "acct_owner", RoomID: "room_main", RunID: "run_m_task_null"}, false, 0},
		{"main_explicit_run_id_other_room_excluded", presP{AccountID: "acct_owner", RoomID: "room_main", RunID: "run_other_running"}, false, 0},
		{"main_explicit_run_id_missing", presP{AccountID: "acct_owner", RoomID: "room_main", RunID: "run_does_not_exist"}, false, 0},
		{"thread_room_owner_visible", presP{AccountID: "acct_owner", RoomID: "room_thread", MessageIds: []string{"msg_thread_1"}}, true, 1},
		{"thread_room_departed_excluded", presP{AccountID: "acct_left", RoomID: "room_thread", MessageIds: []string{"msg_thread_1"}}, false, 0},
		{"main_departed_member_excluded", presP{AccountID: "acct_left", RoomID: "room_main", MessageIds: allMainMsgs}, false, 0},
		{"main_outsider_excluded", presP{AccountID: "acct_outsider", RoomID: "room_main", MessageIds: allMainMsgs}, false, 0},
		{"main_cross_tenant_excluded", presP{AccountID: "acct_tenant_b", RoomID: "room_main", MessageIds: allMainMsgs}, false, 0},
		{"direct_anotherme_owner_visible", presP{AccountID: "acct_owner", RoomID: "room_direct_am"}, true, 1},
		{"direct_anotherme_outsider_excluded", presP{AccountID: "acct_outsider", RoomID: "room_direct_am"}, false, 0},
		{"tenant_b_isolated", presP{AccountID: "acct_tenant_b", RoomID: "room_tb"}, true, 1},
		{"limit_100_prioritizes_unfinished", presP{AccountID: "acct_owner", RoomID: "room_cap", MessageIds: capMsgs}, true, 100},
	}
	for _, tc := range presCases {
		sqlText, args := p2SpySQL(func(sq *store.Queries) { _, _ = sq.ListRuntimePresentationRunsForAccountByRoom(ctx, tc.p) })
		checks, nRows := p2AssertParityAllModes(t, conn, "Pres/"+tc.name, presTypes, p2BaseListRuntimePresentationRunsForAccountByRoomSQL, sqlText, args, true, tc.nonEmpty)
		totalChecks += checks
		if nRows != tc.wantN {
			t.Fatalf("Pres/%s: row count=%d, want %d", tc.name, nRows, tc.wantN)
		}
		got, err := q.ListRuntimePresentationRunsForAccountByRoom(ctx, tc.p)
		if err != nil || len(got) != tc.wantN {
			t.Fatalf("Pres/%s direct call len=%d want=%d err=%v", tc.name, len(got), tc.wantN, err)
		}
	}

	rmoTypes := []string{"text", "text[]"}
	type rmoP = store.ListMessagesRoutineModelOverridesParams
	allRMOMsgs := []string{
		"msg_rmo_direct", "msg_rmo_rrm_only", "msg_rmo_both_rrm_wins", "msg_rmo_both_dir_wins",
		"msg_rmo_tie", "msg_rmo_dup_same_run", "msg_rmo_null_fallback_none", "msg_rmo_null_fallback_ext",
		"msg_rmo_null_beats_older", "msg_rmo_plain", "msg_rmo_tb", "msg_rmo_direct", "msg_missing",
	}
	rmoCases := []struct {
		name     string
		p        rmoP
		nonEmpty bool
		wantN    int
	}{
		{"all_cases_batch_with_dups_and_cross_tenant", rmoP{TenantID: "tenant_a", MessageIds: allRMOMsgs}, true, 10},
		{"single_direct", rmoP{TenantID: "tenant_a", MessageIds: []string{"msg_rmo_direct"}}, true, 1},
		{"single_rrm_only", rmoP{TenantID: "tenant_a", MessageIds: []string{"msg_rmo_rrm_only"}}, true, 1},
		{"single_tie_break", rmoP{TenantID: "tenant_a", MessageIds: []string{"msg_rmo_tie"}}, true, 1},
		{"single_dup_same_run", rmoP{TenantID: "tenant_a", MessageIds: []string{"msg_rmo_dup_same_run"}}, true, 1},
		{"single_null_fallback_none", rmoP{TenantID: "tenant_a", MessageIds: []string{"msg_rmo_null_fallback_none"}}, true, 1},
		{"single_null_fallback_ext", rmoP{TenantID: "tenant_a", MessageIds: []string{"msg_rmo_null_fallback_ext"}}, true, 1},
		{"single_null_beats_older", rmoP{TenantID: "tenant_a", MessageIds: []string{"msg_rmo_null_beats_older"}}, true, 1},
		{"single_plain_no_routine", rmoP{TenantID: "tenant_a", MessageIds: []string{"msg_rmo_plain"}}, true, 1},
		{"empty_message_ids", rmoP{TenantID: "tenant_a", MessageIds: []string{}}, false, 0},
		{"unknown_message_ids", rmoP{TenantID: "tenant_a", MessageIds: []string{"msg_missing"}}, false, 0},
		{"tenant_b_isolated", rmoP{TenantID: "tenant_b", MessageIds: []string{"msg_rmo_tb", "msg_rmo_direct"}}, true, 1},
	}
	for _, tc := range rmoCases {
		sqlText, args := p2SpySQL(func(sq *store.Queries) { _, _ = sq.ListMessagesRoutineModelOverrides(ctx, tc.p) })
		checks, nRows := p2AssertParityAllModes(t, conn, "RMO/"+tc.name, rmoTypes, p2BaseListMessagesRoutineModelOverridesSQL, sqlText, args, false, tc.nonEmpty)
		totalChecks += checks
		if nRows != tc.wantN {
			t.Fatalf("RMO/%s: row count=%d, want %d", tc.name, nRows, tc.wantN)
		}
		got, err := q.ListMessagesRoutineModelOverrides(ctx, tc.p)
		if err != nil || len(got) != tc.wantN {
			t.Fatalf("RMO/%s direct call len=%d want=%d err=%v", tc.name, len(got), tc.wantN, err)
		}
	}
	t.Logf("Part 2 differential parity passed: %d mode-case comparisons across %d cases (custom + generic + auto 7x)", totalChecks, len(presCases)+len(rmoCases))
}

func TestPG17AgentRuntimeStatePart2SkewAndPlanBenchmarks(t *testing.T) {
	pool := p2SetupIsolatedPool(t, "ars_p2_skew")
	ctx := t.Context()

	// Deterministic multi-tenant skew dataset (zero wall-clock dependence):
	// 10 tenants, 100 rooms, 22k runs (2k dead + 3 active in room_1; 20k across 99 other rooms),
	// 26.5k messages (2.5k in room_1), 22k runtime inputs, 15k routine_runs + 10k routine_run_messages.
	seedSkewSQL := `
BEGIN;
INSERT INTO accounts(id,email,password_hash,created_at)
SELECT format('acct_%s',g),format('u_%s@skew.invalid',g),'h',timestamptz '2026-06-01T00:00:00Z' FROM generate_series(1,50) g;
INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle,created_at)
SELECT format('actor_h_%s',g),format('tenant_%s',((g-1)%10)+1),'human',format('Human %s',g),format('acct_%s',g),NULL,timestamptz '2026-06-01T00:00:00Z' FROM generate_series(1,50) g;
INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle,created_at)
SELECT format('actor_a_%s',g),format('tenant_%s',((g-1)%10)+1),'agent',format('Agent %s',g),NULL,format('ag_%s',g),timestamptz '2026-06-01T00:00:00Z' FROM generate_series(1,30) g;
INSERT INTO agent_registrations(actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,agent_type,computer_id,local_runtime_type,workspace_grant_id,created_at,updated_at)
SELECT format('actor_a_%s',g),format('tenant_%s',((g-1)%10)+1),format('agm_%s',g),'active','Skew agent','local/qwen',format('actor_h_%s',((g-1)%10)+1),'general','comp_1','pi','wg_1',timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z' FROM generate_series(1,30) g;
INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,created_at,updated_at)
SELECT format('room_%s',g),format('tenant_%s',((g-1)%10)+1),format('Room %s',g),format('actor_h_%s',((g-1)%10)+1),timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z' FROM generate_series(1,100) g;
INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id,membership_epoch_id,joined_at,updated_at)
SELECT format('room_%s',g),format('tenant_%s',((g-1)%10)+1),format('actor_h_%s',((g-1)%10)+1),'owner',format('actor_h_%s',((g-1)%10)+1),format('ep_h_%s',g),timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z' FROM generate_series(1,100) g;
INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id,membership_epoch_id,joined_at,updated_at)
SELECT format('room_%s',g),format('tenant_%s',((g-1)%10)+1),format('actor_a_%s',((g-1)%10)+1),'member',format('actor_h_%s',((g-1)%10)+1),format('ep_a_%s',g),timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z' FROM generate_series(1,100) g;
INSERT INTO agent_execution_contexts(context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,room_id,membership_epoch_id,room_kind,created_at,updated_at)
SELECT format('ctx_%s',g),format('tenant_%s',((g-1)%10)+1),format('actor_a_%s',((g-1)%10)+1),format('agm_%s',((g-1)%10)+1),'meta','active',format('room_%s',g),format('ep_a_%s',g),'collaboration',timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z' FROM generate_series(1,100) g;
INSERT INTO agent_local_runs(run_id,context_key,status,terminal,created_at,updated_at,started_at,finished_at,attempt_count,status_room_id)
SELECT format('run_r1_dead_%s',lpad(g::text,5,'0')),'ctx_1',
       CASE WHEN g%10=0 THEN 'failed' WHEN g%25=0 THEN 'canceled' ELSE 'succeeded' END,'{"type":"succeeded"}'::jsonb,
       timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g),timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g+5),
       timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g+1),timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g+5),1,'room_1'
FROM generate_series(1,2000) g;
INSERT INTO agent_local_runs(run_id,context_key,status,terminal,created_at,updated_at,started_at,finished_at,attempt_count,status_room_id) VALUES
  ('run_r1_running','ctx_1','running',NULL,timestamptz '2026-06-01T00:00:01Z',timestamptz '2026-06-01T00:00:02Z',timestamptz '2026-06-01T00:00:01Z',NULL,1,'room_1'),
  ('run_r1_queued_1','ctx_1','queued',NULL,timestamptz '2026-06-01T00:00:03Z',timestamptz '2026-06-01T00:00:03Z',NULL,NULL,0,'room_1'),
  ('run_r1_queued_2','ctx_1','queued',NULL,timestamptz '2026-06-01T00:00:04Z',timestamptz '2026-06-01T00:00:04Z',NULL,NULL,0,'room_1'),
  ('run_r1_early_fail_null','ctx_1','failed','{"type":"failed"}'::jsonb,timestamptz '2026-06-01T00:00:05Z',timestamptz '2026-06-01T00:00:06Z',timestamptz '2026-06-01T00:00:05Z',timestamptz '2026-06-01T00:00:06Z',1,NULL);
INSERT INTO agent_local_runs(run_id,context_key,status,terminal,created_at,updated_at,started_at,finished_at,attempt_count,status_room_id)
SELECT format('run_other_%s',lpad(g::text,5,'0')),format('ctx_%s',((g-1)%99)+2),
       CASE WHEN g<=10 THEN 'running' WHEN g<=30 THEN 'queued' ELSE 'succeeded' END,
       CASE WHEN g<=30 THEN NULL ELSE '{"type":"succeeded"}'::jsonb END,
       timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g),timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g+5),
       CASE WHEN g<=30 AND g>10 THEN NULL ELSE timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g+1) END,
       CASE WHEN g<=30 THEN NULL ELSE timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g+5) END,1,format('room_%s',((g-1)%99)+2)
FROM generate_series(1,20000) g;
INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,local_run_id,created_at)
SELECT format('msg_r1_%s',lpad(g::text,5,'0')),'tenant_1','room_1',CASE WHEN g%2=0 THEN 'actor_a_1' ELSE 'actor_h_1' END,
       format('Room 1 message %s',g),'[{"type":"text","content":"m"}]'::jsonb,'conversation',
       CASE WHEN g%2=0 AND g<=2000 THEN format('run_r1_dead_%s',lpad(g::text,5,'0')) ELSE NULL END,
       timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g)
FROM generate_series(1,2500) g;
INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,local_run_id,created_at)
SELECT format('msg_other_%s',lpad(g::text,5,'0')),r.tenant_id,r.id,r.created_by_actor_id,
       format('Other message %s',g),'[{"type":"text","content":"m"}]'::jsonb,'conversation',NULL,
       timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g)
FROM generate_series(1,24000) g JOIN rooms r ON r.id=format('room_%s',((g-1)%99)+2);
INSERT INTO agent_runtime_inputs(context_key,input_id,input_sequence,payload,payload_hash,source_kind,source_message_id,source_inbox_id,status,created_at,updated_at)
SELECT 'ctx_1',format('inp_r1_%s',lpad(g::text,5,'0')),g,
       CASE WHEN g%3=0 THEN jsonb_build_object('invocationMessageIds',jsonb_build_array(format('msg_r1_%s',lpad(g::text,5,'0')))) ELSE '{}'::jsonb END,
       decode(repeat('ab',32),'hex'),'inbox',
       CASE WHEN g%3<>0 THEN format('msg_r1_%s',lpad(g::text,5,'0')) ELSE NULL END,'room:room_1','handled',
       timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g),timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g)
FROM generate_series(1,2000) g;
INSERT INTO agent_local_run_inputs(run_id,context_key,input_id,relation,ordinal,created_at)
SELECT format('run_r1_dead_%s',lpad(g::text,5,'0')),'ctx_1',format('inp_r1_%s',lpad(g::text,5,'0')),'initial',1,
       timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g)
FROM generate_series(1,2000) g;
INSERT INTO agent_runtime_inputs(context_key,input_id,input_sequence,payload,payload_hash,source_kind,source_message_id,source_inbox_id,status,created_at,updated_at)
SELECT format('ctx_%s',((g-1)%99)+2),format('inp_oth_%s',lpad(g::text,5,'0')),g,
       jsonb_build_object('invocationMessageIds',jsonb_build_array(format('msg_other_%s',lpad(g::text,5,'0')))),
       decode(repeat('cd',32),'hex'),'inbox',format('msg_other_%s',lpad(g::text,5,'0')),format('room:room_%s',((g-1)%99)+2),'handled',
       timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g),timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g)
FROM generate_series(1,20000) g;
INSERT INTO agent_local_run_inputs(run_id,context_key,input_id,relation,ordinal,created_at)
SELECT format('run_other_%s',lpad(g::text,5,'0')),format('ctx_%s',((g-1)%99)+2),format('inp_oth_%s',lpad(g::text,5,'0')),'initial',1,
       timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g)
FROM generate_series(1,20000) g;
INSERT INTO room_reminders(id,tenant_id,room_id,created_by_actor_id,instruction,mention_actor_id,cadence_kind,timezone,hour,minute,enabled,next_run_at,name,model_override,reasoning_effort_override,runs_in_mode,results_to_mode,created_at,updated_at)
SELECT format('rem_%s',g),format('tenant_%s',((g-1)%10)+1),format('room_%s',((g-1)%100)+1),format('actor_h_%s',((g-1)%10)+1),
       'Check status',format('actor_a_%s',((g-1)%10)+1),'daily','UTC',9,0,true,timestamptz '2026-06-02T09:00:00Z',
       format('Routine %s',g),'openai/gpt-5','high','fresh_session','none',timestamptz '2026-06-01T00:00:00Z',timestamptz '2026-06-01T00:00:00Z'
FROM generate_series(1,100) g;
UPDATE messages SET message_kind='agent_runtime',fired_routine_id='rem_1',fired_routine_instruction='Check status'
WHERE id IN (SELECT format('msg_r1_%s',lpad(g::text,5,'0')) FROM generate_series(1,1000) g);
INSERT INTO routine_runs(id,tenant_id,room_id,routine_id,trigger_kind,status,started_at,finished_at,message_id,results_to_mode,created_at,updated_at)
SELECT format('rrun_t1_%s',lpad(g::text,5,'0')),'tenant_1','room_1','rem_1','scheduled','succeeded',
       timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g),timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g+10),
       CASE WHEN g<=1000 THEN format('msg_r1_%s',lpad(g::text,5,'0')) ELSE NULL END,
       CASE WHEN g%4=0 THEN 'thread' WHEN g%4=1 THEN 'none' WHEN g%4=2 THEN 'room' ELSE NULL END,
       timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g),timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g+10)
FROM generate_series(1,5000) g;
INSERT INTO routine_runs(id,tenant_id,room_id,routine_id,trigger_kind,status,started_at,finished_at,message_id,results_to_mode,created_at,updated_at)
SELECT format('rrun_oth_%s',lpad(g::text,5,'0')),format('tenant_%s',((g-1)%9)+2),format('room_%s',((g-1)%9)+2),format('rem_%s',((g-1)%9)+2),
       'scheduled','succeeded',timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g),timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g+10),
       NULL,'room',timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g),timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g+10)
FROM generate_series(1,10000) g;
INSERT INTO routine_run_messages(routine_run_id,tenant_id,message_id,created_at)
SELECT format('rrun_t1_%s',lpad((g+1000)::text,5,'0')),'tenant_1',format('msg_r1_%s',lpad((g+1000)::text,5,'0')),
       timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g)
FROM generate_series(1,1500) g;
INSERT INTO routine_run_messages(routine_run_id,tenant_id,message_id,created_at)
SELECT format('rrun_oth_%s',lpad(g::text,5,'0')),r.tenant_id,m.id,timestamptz '2026-05-01T00:00:00Z'+make_interval(secs=>g)
FROM generate_series(1,8500) g JOIN messages m ON m.id=format('msg_other_%s',lpad(g::text,5,'0')) JOIN routine_runs r ON r.id=format('rrun_oth_%s',lpad(g::text,5,'0'));
COMMIT;`
	if _, err := pool.Exec(ctx, seedSkewSQL); err != nil {
		t.Fatalf("seed skew dataset: %v", err)
	}
	if _, err := pool.Exec(ctx, "VACUUM ANALYZE"); err != nil {
		t.Fatalf("vacuum analyze skew dataset: %v", err)
	}
	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer conn.Release()

	msgBatch20 := make([]string, 0, 20)
	for i := 1981; i <= 2000; i++ {
		msgBatch20 = append(msgBatch20, fmt.Sprintf("msg_r1_%05d", i))
	}
	rmoBatch10 := []string{
		"msg_r1_00001", "msg_r1_00002", "msg_r1_00003", "msg_r1_00004", "msg_r1_00005",
		"msg_r1_01001", "msg_r1_01002", "msg_r1_01003", "msg_r1_01004", "msg_r1_01005",
	}

	presLiveSQL, presArgs20 := p2SpySQL(func(sq *store.Queries) {
		_, _ = sq.ListRuntimePresentationRunsForAccountByRoom(ctx, store.ListRuntimePresentationRunsForAccountByRoomParams{
			AccountID: "acct_1", RunID: "", RoomID: "room_1", MessageIds: msgBatch20,
		})
	})
	_, presArgsEmpty := p2SpySQL(func(sq *store.Queries) {
		_, _ = sq.ListRuntimePresentationRunsForAccountByRoom(ctx, store.ListRuntimePresentationRunsForAccountByRoomParams{
			AccountID: "acct_1", RunID: "", RoomID: "room_1", MessageIds: []string{},
		})
	})
	_, presArgsExplicit := p2SpySQL(func(sq *store.Queries) {
		_, _ = sq.ListRuntimePresentationRunsForAccountByRoom(ctx, store.ListRuntimePresentationRunsForAccountByRoomParams{
			AccountID: "acct_1", RunID: "run_r1_early_fail_null", RoomID: "room_1", MessageIds: []string{},
		})
	})
	_, presArgsUnauth := p2SpySQL(func(sq *store.Queries) {
		_, _ = sq.ListRuntimePresentationRunsForAccountByRoom(ctx, store.ListRuntimePresentationRunsForAccountByRoomParams{
			AccountID: "acct_2", RunID: "", RoomID: "room_1", MessageIds: msgBatch20,
		})
	})
	rmoLiveSQL, rmoArgs10 := p2SpySQL(func(sq *store.Queries) {
		_, _ = sq.ListMessagesRoutineModelOverrides(ctx, store.ListMessagesRoutineModelOverridesParams{
			TenantID: "tenant_1", MessageIds: rmoBatch10,
		})
	})

	type benchCase struct {
		name           string
		paramTypes     []string
		baseSQL        string
		liveSQL        string
		args           []any
		ordered        bool
		expectNonEmpty bool
		forbidSeqRels  []string
		maxBuf         int64
		measureBase    bool
		minReduction   int64
		requireAutoGen bool
	}

	runCases := func(phase string, cases []benchCase) {
		t.Helper()
		for _, bc := range cases {
			p2AssertParityAllModes(t, conn, phase+"/"+bc.name, bc.paramTypes, bc.baseSQL, bc.liveSQL, bc.args, bc.ordered, bc.expectNonEmpty)
			var baseCust, baseGen p2ExplainStats
			if bc.measureBase {
				var err error
				baseCust, err = p2ExplainPrepared(ctx, conn, "force_custom_plan", "p2_base_c", bc.paramTypes, bc.baseSQL, bc.args, 0)
				if err != nil {
					t.Fatalf("%s/%s base custom explain: %v", phase, bc.name, err)
				}
				baseGen, err = p2ExplainPrepared(ctx, conn, "force_generic_plan", "p2_base_g", bc.paramTypes, bc.baseSQL, bc.args, 0)
				if err != nil {
					t.Fatalf("%s/%s base generic explain: %v", phase, bc.name, err)
				}
			}
			liveCust, err := p2ExplainPrepared(ctx, conn, "force_custom_plan", "p2_live_c", bc.paramTypes, bc.liveSQL, bc.args, 0)
			if err != nil {
				t.Fatalf("%s/%s live custom explain: %v", phase, bc.name, err)
			}
			liveGen, err := p2ExplainPrepared(ctx, conn, "force_generic_plan", "p2_live_g", bc.paramTypes, bc.liveSQL, bc.args, 0)
			if err != nil {
				t.Fatalf("%s/%s live generic explain: %v", phase, bc.name, err)
			}
			liveAuto, err := p2ExplainPrepared(ctx, conn, "auto", "p2_live_a", bc.paramTypes, bc.liveSQL, bc.args, 6)
			if err != nil {
				t.Fatalf("%s/%s live auto(7x) explain: %v", phase, bc.name, err)
			}
			if liveAuto.CustomPlans+liveAuto.GenericPlans < 7 || (bc.requireAutoGen && liveAuto.GenericPlans < 1) {
				t.Fatalf("%s/%s auto(7x): unexpected plan counts gen=%d cust=%d requireGen=%v", phase, bc.name, liveAuto.GenericPlans, liveAuto.CustomPlans, bc.requireAutoGen)
			}
			for modeName, st := range map[string]p2ExplainStats{"custom": liveCust, "generic": liveGen, "auto7x": liveAuto} {
				if st.Buffers > bc.maxBuf {
					t.Fatalf("%s/%s (%s): buffers=%d exceeds cap=%d", phase, bc.name, modeName, st.Buffers, bc.maxBuf)
				}
				for _, rel := range bc.forbidSeqRels {
					if p2HasExecutedSeqScan(st.Root, rel) {
						t.Fatalf("%s/%s (%s): unexpected executed Seq Scan on %s", phase, bc.name, modeName, rel)
					}
				}
			}
			if bc.measureBase {
				if bc.minReduction > 1 {
					if baseCust.Buffers < liveCust.Buffers*bc.minReduction {
						t.Fatalf("%s/%s custom reduction too small: before=%d after=%d want>=%dx", phase, bc.name, baseCust.Buffers, liveCust.Buffers, bc.minReduction)
					}
					if baseGen.Buffers < liveGen.Buffers*bc.minReduction {
						t.Fatalf("%s/%s generic reduction too small: before=%d after=%d want>=%dx", phase, bc.name, baseGen.Buffers, liveGen.Buffers, bc.minReduction)
					}
				}
				t.Logf("[%s/%s] BEFORE custom=%d buf (%.2f ms) generic=%d buf (%.2f ms) -> AFTER custom=%d buf (%.2f ms) generic=%d buf (%.2f ms) auto7x=%d buf (%.2f ms, gen=%d cust=%d)",
					phase, bc.name, baseCust.Buffers, baseCust.ExecMS, baseGen.Buffers, baseGen.ExecMS,
					liveCust.Buffers, liveCust.ExecMS, liveGen.Buffers, liveGen.ExecMS,
					liveAuto.Buffers, liveAuto.ExecMS, liveAuto.GenericPlans, liveAuto.CustomPlans)
			} else {
				t.Logf("[%s/%s] AFTER custom=%d buf (%.2f ms) generic=%d buf (%.2f ms) auto7x=%d buf (%.2f ms, gen=%d cust=%d)",
					phase, bc.name, liveCust.Buffers, liveCust.ExecMS, liveGen.Buffers, liveGen.ExecMS,
					liveAuto.Buffers, liveAuto.ExecMS, liveAuto.GenericPlans, liveAuto.CustomPlans)
			}
		}
	}

	presTypes := []string{"text", "text", "text", "text[]"}
	rmoTypes := []string{"text", "text[]"}
	presForbid := []string{"agent_local_runs", "messages", "agent_runtime_inputs", "agent_local_run_inputs"}
	rmoForbid := []string{"routine_runs", "routine_run_messages", "messages"}

	runCases("phase1_base_skew", []benchCase{
		{
			name: "pres_room1_20msgs", paramTypes: presTypes,
			baseSQL: p2BaseListRuntimePresentationRunsForAccountByRoomSQL, liveSQL: presLiveSQL,
			args: presArgs20, ordered: true, expectNonEmpty: true,
			forbidSeqRels: presForbid, maxBuf: 1500, measureBase: true, minReduction: 20, requireAutoGen: true,
		},
		{
			name: "pres_room1_empty_msgs", paramTypes: presTypes,
			baseSQL: p2BaseListRuntimePresentationRunsForAccountByRoomSQL, liveSQL: presLiveSQL,
			args: presArgsEmpty, ordered: true, expectNonEmpty: true,
			forbidSeqRels: presForbid, maxBuf: 450, measureBase: true, minReduction: 3, requireAutoGen: true,
		},
		{
			name: "pres_room1_explicit_early_null", paramTypes: presTypes,
			baseSQL: p2BaseListRuntimePresentationRunsForAccountByRoomSQL, liveSQL: presLiveSQL,
			args: presArgsExplicit, ordered: true, expectNonEmpty: true,
			forbidSeqRels: presForbid, maxBuf: 250, measureBase: true, minReduction: 1, requireAutoGen: false,
		},
		{
			name: "pres_room1_unauthorized", paramTypes: presTypes,
			baseSQL: p2BaseListRuntimePresentationRunsForAccountByRoomSQL, liveSQL: presLiveSQL,
			args: presArgsUnauth, ordered: true, expectNonEmpty: false,
			forbidSeqRels: presForbid, maxBuf: 120, measureBase: false, requireAutoGen: true,
		},
		{
			name: "rmo_tenant1_10msgs", paramTypes: rmoTypes,
			baseSQL: p2BaseListMessagesRoutineModelOverridesSQL, liveSQL: rmoLiveSQL,
			args: rmoArgs10, ordered: false, expectNonEmpty: true,
			forbidSeqRels: rmoForbid, maxBuf: 180, measureBase: true, minReduction: 8, requireAutoGen: true,
		},
	})

	// Phase 2: inject cross-tenant backlog storm (+1,000 queued runs in other rooms).
	stormSQL := `
INSERT INTO agent_local_runs(run_id,context_key,status,terminal,created_at,updated_at,started_at,finished_at,attempt_count,status_room_id)
SELECT format('run_storm_q_%s',lpad(g::text,4,'0')),format('ctx_%s',((g-1)%99)+2),'queued',NULL,
       timestamptz '2026-06-01T05:00:00Z'+make_interval(secs=>g),timestamptz '2026-06-01T05:00:00Z'+make_interval(secs=>g),
       NULL,NULL,0,format('room_%s',((g-1)%99)+2)
FROM generate_series(1,1000) g;`
	if _, err := pool.Exec(ctx, stormSQL); err != nil {
		t.Fatalf("seed phase2 queue storm: %v", err)
	}
	if _, err := pool.Exec(ctx, "VACUUM ANALYZE agent_local_runs"); err != nil {
		t.Fatalf("vacuum analyze phase2: %v", err)
	}

	runCases("phase2_queue_storm", []benchCase{
		{
			name: "pres_room1_20msgs_under_queue_storm", paramTypes: presTypes,
			baseSQL: p2BaseListRuntimePresentationRunsForAccountByRoomSQL, liveSQL: presLiveSQL,
			args: presArgs20, ordered: true, expectNonEmpty: true,
			forbidSeqRels: presForbid, maxBuf: 1500, measureBase: false, requireAutoGen: true,
		},
		{
			name: "pres_room1_empty_msgs_under_queue_storm", paramTypes: presTypes,
			baseSQL: p2BaseListRuntimePresentationRunsForAccountByRoomSQL, liveSQL: presLiveSQL,
			args: presArgsEmpty, ordered: true, expectNonEmpty: true,
			forbidSeqRels: presForbid, maxBuf: 450, measureBase: false, requireAutoGen: true,
		},
	})
}
