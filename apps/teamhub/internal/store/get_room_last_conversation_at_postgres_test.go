package store_test

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

// legacyGetRoomLastConversationAtSQL preserves the pre-optimization query
// verbatim as a differential oracle for semantic parity and PG17 plan/buffer
// regression measurements.
const legacyGetRoomLastConversationAtSQL = `
SELECT coalesce(max(m.created_at), '-infinity'::timestamptz)::timestamptz
FROM messages m
JOIN actors author ON author.id=m.author_actor_id
WHERE m.room_id=$1::text AND m.message_kind='conversation'
  AND (author.kind='human' OR NOT EXISTS (
    SELECT 1 FROM agent_local_run_inputs relation
    JOIN agent_runtime_inputs input
      ON input.context_key=relation.context_key AND input.input_id=relation.input_id
    JOIN proactive_pending_wakes wake
      ON wake.room_id=m.room_id AND wake.agent_actor_id=m.author_actor_id
     AND wake.delivered_at IS NOT NULL AND wake.message_id IS NOT NULL
     AND (input.source_message_id=wake.message_id
          OR jsonb_typeof(input.payload->'invocationMessageIds')='array'
             AND input.payload->'invocationMessageIds' @> to_jsonb(wake.message_id))
    WHERE relation.run_id=m.local_run_id AND relation.relation='initial'
      AND NOT EXISTS (
        SELECT 1 FROM agent_local_run_inputs human_relation
        JOIN agent_runtime_inputs human_input
          ON human_input.context_key=human_relation.context_key
         AND human_input.input_id=human_relation.input_id
        JOIN messages human_message ON human_message.room_id=m.room_id
         AND (human_input.source_message_id=human_message.id
              OR jsonb_typeof(human_input.payload->'invocationMessageIds')='array'
                 AND human_input.payload->'invocationMessageIds' @> to_jsonb(human_message.id))
        JOIN actors human_author ON human_author.id=human_message.author_actor_id
        WHERE human_relation.run_id=m.local_run_id
          AND human_relation.created_at <= m.created_at
          AND human_message.message_kind='conversation' AND human_author.kind='human'
      )
  ))`

func setupIsolatedQuietWakePool(tb testing.TB, prefix string) *pgxpool.Pool {
	tb.Helper()
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		tb.Skip("TEST_DATABASE_URL not set")
	}
	ctx := tb.Context()
	controlPool, err := pgxpool.New(ctx, controlURL)
	if err != nil {
		tb.Fatalf("connect control db: %v", err)
	}
	tb.Cleanup(controlPool.Close)

	var randBuf [6]byte
	if _, err := rand.Read(randBuf[:]); err != nil {
		tb.Fatalf("rand db suffix: %v", err)
	}
	dbName := prefix + "_" + hex.EncodeToString(randBuf[:])
	if _, err := controlPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		tb.Fatalf("create isolated test db %s: %v", dbName, err)
	}
	tb.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, _ = controlPool.Exec(dropCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)")
	})

	testDBURL, err := testdb.WithDatabase(controlURL, dbName)
	if err != nil {
		tb.Fatalf("testdb.WithDatabase(%s): %v", dbName, err)
	}
	if err := migrations.Up(ctx, testDBURL); err != nil {
		tb.Fatalf("migrations.Up(%s): %v", dbName, err)
	}
	pool, err := pgxpool.New(ctx, testDBURL)
	if err != nil {
		tb.Fatalf("connect isolated test db: %v", err)
	}
	tb.Cleanup(pool.Close)
	return pool
}

func timestamptzEqual(a, b pgtype.Timestamptz) bool {
	if a.Valid != b.Valid || a.InfinityModifier != b.InfinityModifier {
		return false
	}
	if !a.Valid || a.InfinityModifier != pgtype.Finite {
		return true
	}
	return a.Time.Equal(b.Time)
}

func formatTimestamptz(ts pgtype.Timestamptz) string {
	if !ts.Valid {
		return "NULL"
	}
	switch ts.InfinityModifier {
	case pgtype.NegativeInfinity:
		return "-infinity"
	case pgtype.Infinity:
		return "infinity"
	default:
		return ts.Time.UTC().Format(time.RFC3339Nano)
	}
}

func queryPreparedLastConversationAt(
	ctx context.Context,
	conn *pgxpool.Conn,
	planCacheMode string,
	stmtName string,
	querySQL string,
	roomID string,
) (pgtype.Timestamptz, int, error) {
	if _, err := conn.Exec(ctx, "SET plan_cache_mode = "+planCacheMode, pgx.QueryExecModeSimpleProtocol); err != nil {
		return pgtype.Timestamptz{}, 0, fmt.Errorf("set plan_cache_mode=%s: %w", planCacheMode, err)
	}
	if _, err := conn.Exec(ctx, fmt.Sprintf("PREPARE %s(text) AS %s", stmtName, querySQL), pgx.QueryExecModeSimpleProtocol); err != nil {
		return pgtype.Timestamptz{}, 0, fmt.Errorf("prepare %s: %w", stmtName, err)
	}
	defer func() {
		_, _ = conn.Exec(ctx, "DEALLOCATE "+stmtName, pgx.QueryExecModeSimpleProtocol)
	}()

	rows, err := conn.Query(ctx, fmt.Sprintf("EXECUTE %s(%s)", stmtName, quoteLiteral(roomID)), pgx.QueryExecModeSimpleProtocol)
	if err != nil {
		return pgtype.Timestamptz{}, 0, fmt.Errorf("execute %s(%s): %w", stmtName, roomID, err)
	}
	defer rows.Close()

	var result pgtype.Timestamptz
	rowCount := 0
	for rows.Next() {
		rowCount++
		if err := rows.Scan(&result); err != nil {
			return pgtype.Timestamptz{}, rowCount, fmt.Errorf("scan %s(%s): %w", stmtName, roomID, err)
		}
	}
	if err := rows.Err(); err != nil {
		return pgtype.Timestamptz{}, rowCount, err
	}
	return result, rowCount, nil
}

type quietWakeExplainEnvelope struct {
	Plan          quietWakePlanNode `json:"Plan"`
	PlanningTime  float64           `json:"Planning Time"`
	ExecutionTime float64           `json:"Execution Time"`
}

type quietWakePlanNode struct {
	NodeType                  string              `json:"Node Type"`
	ScanDirection             string              `json:"Scan Direction"`
	RelationName              string              `json:"Relation Name"`
	IndexName                 string              `json:"Index Name"`
	SubplanName               string              `json:"Subplan Name"`
	ActualRows                float64             `json:"Actual Rows"`
	ActualLoops               float64             `json:"Actual Loops"`
	RowsRemovedByFilter       float64             `json:"Rows Removed by Filter"`
	RowsRemovedByJoinFilter   float64             `json:"Rows Removed by Join Filter"`
	RowsRemovedByIndexRecheck float64             `json:"Rows Removed by Index Recheck"`
	SharedHitBlks             int64               `json:"Shared Hit Blocks"`
	SharedReadBlks            int64               `json:"Shared Read Blocks"`
	Plans                     []quietWakePlanNode `json:"Plans"`
}

type quietWakeExplainResult struct {
	Envelope     quietWakeExplainEnvelope
	RawJSON      string
	GenericPlans int64
	CustomPlans  int64
}

func collectQuietWakeRowVisitStats(node quietWakePlanNode) explainRowVisitStats {
	nodeVisits := (node.ActualRows +
		node.RowsRemovedByFilter +
		node.RowsRemovedByJoinFilter +
		node.RowsRemovedByIndexRecheck) * node.ActualLoops
	label := node.NodeType
	if node.RelationName != "" {
		label += " on " + node.RelationName
	}
	if node.IndexName != "" {
		label += " using " + node.IndexName
	}
	if node.SubplanName != "" {
		label += " (" + node.SubplanName + ")"
	}
	stats := explainRowVisitStats{
		TotalVisits:   nodeVisits,
		MaxNodeVisits: nodeVisits,
		MaxNodeLabel:  label,
	}
	for _, child := range node.Plans {
		childStats := collectQuietWakeRowVisitStats(child)
		stats.TotalVisits += childStats.TotalVisits
		if childStats.MaxNodeVisits > stats.MaxNodeVisits {
			stats.MaxNodeVisits = childStats.MaxNodeVisits
			stats.MaxNodeLabel = childStats.MaxNodeLabel
		}
	}
	return stats
}

func findQuietWakeSeqScans(node quietWakePlanNode, relation string) []string {
	var hits []string
	if node.NodeType == "Seq Scan" && node.RelationName == relation {
		label := node.NodeType + " on " + node.RelationName
		if node.SubplanName != "" {
			label += " (" + node.SubplanName + ")"
		}
		hits = append(hits, label)
	}
	for _, child := range node.Plans {
		hits = append(hits, findQuietWakeSeqScans(child, relation)...)
	}
	return hits
}

func explainPreparedRoomJSON(
	ctx context.Context,
	conn *pgxpool.Conn,
	planCacheMode string,
	stmtName string,
	querySQL string,
	roomID string,
) (quietWakeExplainResult, error) {
	if _, err := conn.Exec(ctx, "SET plan_cache_mode = "+planCacheMode, pgx.QueryExecModeSimpleProtocol); err != nil {
		return quietWakeExplainResult{}, fmt.Errorf("set plan_cache_mode=%s: %w", planCacheMode, err)
	}
	if _, err := conn.Exec(ctx, fmt.Sprintf("PREPARE %s(text) AS %s", stmtName, querySQL), pgx.QueryExecModeSimpleProtocol); err != nil {
		return quietWakeExplainResult{}, fmt.Errorf("prepare %s: %w", stmtName, err)
	}
	defer func() {
		_, _ = conn.Exec(ctx, "DEALLOCATE "+stmtName, pgx.QueryExecModeSimpleProtocol)
	}()

	var raw []byte
	execSQL := fmt.Sprintf("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE %s(%s)",
		stmtName, quoteLiteral(roomID))
	if err := conn.QueryRow(ctx, execSQL, pgx.QueryExecModeSimpleProtocol).Scan(&raw); err != nil {
		return quietWakeExplainResult{}, fmt.Errorf("explain %s (%s): %w", stmtName, planCacheMode, err)
	}
	var envelopes []quietWakeExplainEnvelope
	if err := json.Unmarshal(raw, &envelopes); err != nil {
		return quietWakeExplainResult{}, fmt.Errorf("unmarshal explain json: %w", err)
	}
	if len(envelopes) == 0 {
		return quietWakeExplainResult{}, fmt.Errorf("empty explain json")
	}

	var genericPlans, customPlans int64
	statsSQL := fmt.Sprintf("SELECT generic_plans, custom_plans FROM pg_prepared_statements WHERE name = %s", quoteLiteral(stmtName))
	if err := conn.QueryRow(ctx, statsSQL, pgx.QueryExecModeSimpleProtocol).Scan(&genericPlans, &customPlans); err != nil {
		return quietWakeExplainResult{}, fmt.Errorf("query pg_prepared_statements for %s: %w", stmtName, err)
	}

	return quietWakeExplainResult{
		Envelope:     envelopes[0],
		RawJSON:      string(raw),
		GenericPlans: genericPlans,
		CustomPlans:  customPlans,
	}, nil
}

func hasNodeMatching(node quietWakePlanNode, pred func(quietWakePlanNode) bool) bool {
	if pred(node) {
		return true
	}
	for _, child := range node.Plans {
		if hasNodeMatching(child, pred) {
			return true
		}
	}
	return false
}

func findSubplanNodes(node quietWakePlanNode, inSubplan bool, pred func(quietWakePlanNode) bool) []string {
	underSub := inSubplan || strings.HasPrefix(node.SubplanName, "SubPlan") || strings.HasPrefix(node.SubplanName, "InitPlan")
	var hits []string
	if underSub && pred(node) {
		label := node.NodeType
		if node.RelationName != "" {
			label += " on " + node.RelationName
		}
		if node.IndexName != "" {
			label += " using " + node.IndexName
		}
		if node.SubplanName != "" {
			label += " (" + node.SubplanName + ")"
		}
		hits = append(hits, label)
	}
	for _, child := range node.Plans {
		hits = append(hits, findSubplanNodes(child, underSub, pred)...)
	}
	return hits
}

func findCTELoops(node quietWakePlanNode, cteSubplanName string) (float64, bool) {
	if node.SubplanName == cteSubplanName {
		return node.ActualLoops, true
	}
	for _, child := range node.Plans {
		if loops, ok := findCTELoops(child, cteSubplanName); ok {
			return loops, true
		}
	}
	return 0, false
}

func TestGetRoomLastConversationAtParityPostgres(t *testing.T) {
	pool := setupIsolatedQuietWakePool(t, "quiet_wake_parity")
	ctx := t.Context()

	seedSQL := `
BEGIN;

INSERT INTO accounts(id, email, password_hash) VALUES
  ('acct_qw_1', 'qw1@parity.test', 'hash'),
  ('acct_qw_2', 'qw2@parity.test', 'hash');

INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
  ('actor_human_a', 'tenant_a', 'human', 'Alice', 'acct_qw_1', NULL),
  ('actor_agent_a1', 'tenant_a', 'agent', 'AnotherMe A1', NULL, 'am_a1'),
  ('actor_agent_a2', 'tenant_a', 'agent', 'Helper A2', NULL, 'helper_a2'),
  ('actor_human_b', 'tenant_b', 'human', 'Bob', 'acct_qw_2', NULL),
  ('actor_agent_b1', 'tenant_b', 'agent', 'AnotherMe B1', NULL, 'am_b1');

INSERT INTO agent_registrations(
  actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
  created_by_actor_id, agent_type, represented_human_actor_id, computer_id, local_runtime_type, workspace_grant_id
) VALUES
  ('actor_agent_a1', 'tenant_a', 'agm_a1', 'active', 'A1', 'local/qwen', 'actor_human_a', 'anotherme', 'actor_human_a', 'comp_1', 'pi', 'grant_1'),
  ('actor_agent_a2', 'tenant_a', 'agm_a2', 'active', 'A2', 'local/qwen', 'actor_human_a', 'general', NULL, 'comp_1', 'pi', 'grant_1'),
  ('actor_agent_b1', 'tenant_b', 'agm_b1', 'active', 'B1', 'local/qwen', 'actor_human_b', 'anotherme', 'actor_human_b', 'comp_1', 'pi', 'grant_1');

INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES
  ('rm_empty',                   'tenant_a', 'Empty', 'actor_human_a'),
  ('rm_only_nonconv',            'tenant_a', 'Only Non-Conversation', 'actor_human_a'),
  ('rm_all_excluded',            'tenant_a', 'All Excluded', 'actor_human_a'),
  ('rm_human_in_wake_run',       'tenant_a', 'Human In Wake Run', 'actor_human_a'),
  ('rm_null_run_agent',          'tenant_a', 'Null Run Agent', 'actor_human_a'),
  ('rm_ordinary_run_agent',      'tenant_a', 'Ordinary Run Agent', 'actor_human_a'),
  ('rm_wake_direct_excluded',    'tenant_a', 'Wake Direct Excluded', 'actor_human_a'),
  ('rm_wake_array_excluded',     'tenant_a', 'Wake Array Excluded', 'actor_human_a'),
  ('rm_wake_undelivered',        'tenant_a', 'Wake Undelivered', 'actor_human_a'),
  ('rm_wake_null_msg_id',        'tenant_a', 'Wake Null Msg ID', 'actor_human_a'),
  ('rm_wake_other_agent',        'tenant_a', 'Wake Other Agent', 'actor_human_a'),
  ('rm_wake_cross_room_src',     'tenant_a', 'Wake Cross Room Src', 'actor_human_a'),
  ('rm_wake_cross_room_dst',     'tenant_a', 'Wake Cross Room Dst', 'actor_human_a'),
  ('rm_wake_steered_only',       'tenant_a', 'Wake Steered Only', 'actor_human_a'),
  ('rm_wake_human_steer_before', 'tenant_a', 'Wake Human Steer Before', 'actor_human_a'),
  ('rm_wake_human_steer_equal',  'tenant_a', 'Wake Human Steer Equal', 'actor_human_a'),
  ('rm_wake_human_steer_after',  'tenant_a', 'Wake Human Steer After', 'actor_human_a'),
  ('rm_wake_human_steer_direct', 'tenant_a', 'Wake Human Steer Direct', 'actor_human_a'),
  ('rm_wake_nonconv_steer',      'tenant_a', 'Wake Nonconv Steer', 'actor_human_a'),
  ('rm_wake_other_room_human',   'tenant_a', 'Wake Other Room Human', 'actor_human_a'),
  ('rm_wake_mixed_initial',      'tenant_a', 'Wake Mixed Initial', 'actor_human_a'),
  ('rm_wake_weird_jsonb',        'tenant_a', 'Wake Weird JSONB', 'actor_human_a'),
  ('rm_wake_special_chars_dup',  'tenant_a', 'Wake Special Chars & Dup', 'actor_human_a'),
  ('rm_tie_excl_hi_qual_lo',     'tenant_a', 'Tie Excl Hi Qual Lo', 'actor_human_a'),
  ('rm_tie_qual_hi_excl_lo',     'tenant_a', 'Tie Qual Hi Excl Lo', 'actor_human_a'),
  ('rm_tie_both_excl',           'tenant_a', 'Tie Both Excl', 'actor_human_a'),
  ('rm_tie_nonconv_hi_qual_lo',  'tenant_a', 'Tie Nonconv Hi Qual Lo', 'actor_human_a');

INSERT INTO agent_execution_contexts(
  context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
  target_residency, room_id, membership_epoch_id, room_kind
)
SELECT 'ctx_' || r.id, r.tenant_id, 'actor_agent_a1', 'agm_a1', 'meta', 'active', r.id, 'ep_' || r.id, 'direct'
FROM rooms r WHERE r.tenant_id = 'tenant_a';

INSERT INTO agent_execution_contexts(
  context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
  target_residency, room_id, membership_epoch_id, room_kind
) VALUES
  ('ctx_a2_rm_wake_other_agent', 'tenant_a', 'actor_agent_a2', 'agm_a2', 'meta', 'active', 'rm_wake_other_agent', 'ep_a2', 'collaboration');

-- Helper to create succeeded runs across all parity rooms
INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id) VALUES
  ('run_all_ex_1',       'ctx_rm_all_excluded',            'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_all_excluded'),
  ('run_all_ex_2',       'ctx_rm_all_excluded',            'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:02:00+00', '2026-12-20 10:03:00+00', '2026-12-20 10:02:00+00', '2026-12-20 10:03:00+00', 1, 'rm_all_excluded'),
  ('run_human_in_wake',  'ctx_rm_human_in_wake_run',       'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_human_in_wake_run'),
  ('run_ordinary',       'ctx_rm_ordinary_run_agent',      'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_ordinary_run_agent'),
  ('run_wake_direct',    'ctx_rm_wake_direct_excluded',    'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_direct_excluded'),
  ('run_wake_array',     'ctx_rm_wake_array_excluded',     'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_array_excluded'),
  ('run_wake_undeliv',   'ctx_rm_wake_undelivered',        'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_undelivered'),
  ('run_wake_nullmsg',   'ctx_rm_wake_null_msg_id',        'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_null_msg_id'),
  ('run_wake_other_ag',  'ctx_a2_rm_wake_other_agent',     'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_other_agent'),
  ('run_wake_cross_rm',  'ctx_rm_wake_cross_room_dst',     'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_cross_room_dst'),
  ('run_wake_steer',     'ctx_rm_wake_steered_only',       'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_steered_only'),
  ('run_steer_before',   'ctx_rm_wake_human_steer_before', 'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_human_steer_before'),
  ('run_steer_equal',    'ctx_rm_wake_human_steer_equal',  'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_human_steer_equal'),
  ('run_steer_after',    'ctx_rm_wake_human_steer_after',  'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_human_steer_after'),
  ('run_steer_direct',   'ctx_rm_wake_human_steer_direct', 'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_human_steer_direct'),
  ('run_nonconv_steer',  'ctx_rm_wake_nonconv_steer',      'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_nonconv_steer'),
  ('run_other_rm_human', 'ctx_rm_wake_other_room_human',   'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_other_room_human'),
  ('run_mixed_initial',  'ctx_rm_wake_mixed_initial',      'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_mixed_initial'),
  ('run_weird_nested',   'ctx_rm_wake_weird_jsonb',        'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_weird_jsonb'),
  ('run_weird_scalar',   'ctx_rm_wake_weird_jsonb',        'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:02:00+00', '2026-12-20 10:03:00+00', '2026-12-20 10:02:00+00', '2026-12-20 10:03:00+00', 1, 'rm_wake_weird_jsonb'),
  ('run_special_dup',    'ctx_rm_wake_special_chars_dup',  'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_special_chars_dup'),
  ('run_tie_1',          'ctx_rm_tie_excl_hi_qual_lo',     'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_tie_excl_hi_qual_lo'),
  ('run_tie_2',          'ctx_rm_tie_qual_hi_excl_lo',     'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_tie_qual_hi_excl_lo'),
  ('run_tie_3a',         'ctx_rm_tie_both_excl',           'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_tie_both_excl'),
  ('run_tie_3b',         'ctx_rm_tie_both_excl',           'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_tie_both_excl');

-- 1) rm_only_nonconv: agent_runtime + task_terminal_notice + room_notice -> -infinity
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, notice, created_at) VALUES
  ('msg_nc_1', 'tenant_a', 'rm_only_nonconv', 'actor_human_a', 'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:01:00+00'),
  ('msg_nc_2', 'tenant_a', 'rm_only_nonconv', 'actor_agent_a1', 'term', '[{"type":"text","content":"term"}]'::jsonb, 'task_terminal_notice', NULL, '2026-12-20 10:02:00+00'),
  ('msg_nc_3', 'tenant_a', 'rm_only_nonconv', 'actor_human_a', 'notice', '[{"type":"text","content":"notice"}]'::jsonb, 'room_notice', '{"type":"agent_created"}'::jsonb, '2026-12-20 10:03:00+00');

-- 2) rm_all_excluded: only excluded wake answers (direct + array) -> -infinity
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_allex_w1', 'tenant_a', 'rm_all_excluded', 'actor_human_a', 'w1', '[{"type":"text","content":"w1"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_allex_a1', 'tenant_a', 'rm_all_excluded', 'actor_agent_a1', 'a1', '[{"type":"text","content":"a1"}]'::jsonb, 'conversation', 'run_all_ex_1', '2026-12-20 10:01:00+00'),
  ('msg_allex_w2', 'tenant_a', 'rm_all_excluded', 'actor_human_a', 'w2', '[{"type":"text","content":"w2"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:02:00+00'),
  ('msg_allex_a2', 'tenant_a', 'rm_all_excluded', 'actor_agent_a1', 'a2', '[{"type":"text","content":"a2"}]'::jsonb, 'conversation', 'run_all_ex_2', '2026-12-20 10:03:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_allex_1', 'tenant_a', 'rm_all_excluded', 'actor_human_a', 'actor_agent_a1', 'w1', 'review', '2026-12-20 10:00:00+00', 'msg_allex_w1'),
  ('wake_allex_2', 'tenant_a', 'rm_all_excluded', 'actor_human_a', 'actor_agent_a1', 'w2', 'review', '2026-12-20 10:02:00+00', 'msg_allex_w2');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_all_excluded', 'inp_allex_1', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_allex_w1', 'handled', 'run_all_ex_1'),
  ('ctx_rm_all_excluded', 'inp_allex_2', 2, '{"invocationMessageIds":["msg_allex_w2"]}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_all_ex_2');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_all_ex_1', 'ctx_rm_all_excluded', 'inp_allex_1', 'initial', 0, '2026-12-20 10:00:00+00'),
  ('run_all_ex_2', 'ctx_rm_all_excluded', 'inp_allex_2', 'initial', 0, '2026-12-20 10:02:00+00');

-- 3) rm_human_in_wake_run: human conversation message carrying wake run_id still qualifies
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_hw_w', 'tenant_a', 'rm_human_in_wake_run', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_hw_h', 'tenant_a', 'rm_human_in_wake_run', 'actor_human_a', 'got it', '[{"type":"text","content":"got it"}]'::jsonb, 'conversation', 'run_human_in_wake', '2026-12-20 10:05:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_hw', 'tenant_a', 'rm_human_in_wake_run', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', 'msg_hw_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_human_in_wake_run', 'inp_hw', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_hw_w', 'handled', 'run_human_in_wake');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_human_in_wake', 'ctx_rm_human_in_wake_run', 'inp_hw', 'initial', 0, '2026-12-20 10:00:00+00');

-- 4) rm_null_run_agent: agent message with local_run_id IS NULL qualifies
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_nr_h', 'tenant_a', 'rm_null_run_agent', 'actor_human_a', 'hi', '[{"type":"text","content":"hi"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:00:00+00'),
  ('msg_nr_a', 'tenant_a', 'rm_null_run_agent', 'actor_agent_a1', 'reply', '[{"type":"text","content":"reply"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:06:00+00');

-- 5) rm_ordinary_run_agent: ordinary agent reply from human-started run qualifies
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_ord_h', 'tenant_a', 'rm_ordinary_run_agent', 'actor_human_a', 'q', '[{"type":"text","content":"q"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:00:00+00'),
  ('msg_ord_a', 'tenant_a', 'rm_ordinary_run_agent', 'actor_agent_a1', 'ans', '[{"type":"text","content":"ans"}]'::jsonb, 'conversation', 'run_ordinary', '2026-12-20 10:07:00+00');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_ordinary_run_agent', 'inp_ord', 1, '{"invocationMessageIds":["msg_ord_h"]}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_ord_h', 'handled', 'run_ordinary');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_ordinary', 'ctx_rm_ordinary_run_agent', 'inp_ord', 'initial', 0, '2026-12-20 10:00:00+00');

-- 6) rm_wake_direct_excluded: direct source_message_id wake answer excluded -> returns earlier human
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_wd_h', 'tenant_a', 'rm_wake_direct_excluded', 'actor_human_a', 'earlier', '[{"type":"text","content":"earlier"}]'::jsonb, 'conversation', NULL, '2026-12-20 09:50:00+00'),
  ('msg_wd_w', 'tenant_a', 'rm_wake_direct_excluded', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_wd_a', 'tenant_a', 'rm_wake_direct_excluded', 'actor_agent_a1', 'wake ans', '[{"type":"text","content":"wake ans"}]'::jsonb, 'conversation', 'run_wake_direct', '2026-12-20 10:08:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_wd', 'tenant_a', 'rm_wake_direct_excluded', 'actor_human_a', 'actor_agent_a1', 'w', 'routine', '2026-12-20 10:00:00+00', 'msg_wd_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_wake_direct_excluded', 'inp_wd', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_wd_w', 'handled', 'run_wake_direct');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_wake_direct', 'ctx_rm_wake_direct_excluded', 'inp_wd', 'initial', 0, '2026-12-20 10:00:00+00');

-- 7) rm_wake_array_excluded: invocationMessageIds array wake answer excluded -> returns earlier human
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_wa_h', 'tenant_a', 'rm_wake_array_excluded', 'actor_human_a', 'earlier', '[{"type":"text","content":"earlier"}]'::jsonb, 'conversation', NULL, '2026-12-20 09:51:00+00'),
  ('msg_wa_w', 'tenant_a', 'rm_wake_array_excluded', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_wa_a', 'tenant_a', 'rm_wake_array_excluded', 'actor_agent_a1', 'wake ans', '[{"type":"text","content":"wake ans"}]'::jsonb, 'conversation', 'run_wake_array', '2026-12-20 10:09:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_wa', 'tenant_a', 'rm_wake_array_excluded', 'actor_human_a', 'actor_agent_a1', 'w', 'event', '2026-12-20 10:00:00+00', 'msg_wa_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_wake_array_excluded', 'inp_wa', 1, '{"invocationMessageIds":["other_id","msg_wa_w"]}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_wake_array');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_wake_array', 'ctx_rm_wake_array_excluded', 'inp_wa', 'initial', 0, '2026-12-20 10:00:00+00');

-- 8) rm_wake_undelivered: delivered_at IS NULL -> NOT excluded
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_wu_w', 'tenant_a', 'rm_wake_undelivered', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_wu_a', 'tenant_a', 'rm_wake_undelivered', 'actor_agent_a1', 'ans', '[{"type":"text","content":"ans"}]'::jsonb, 'conversation', 'run_wake_undeliv', '2026-12-20 10:10:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_wu', 'tenant_a', 'rm_wake_undelivered', 'actor_human_a', 'actor_agent_a1', 'w', 'review', NULL, 'msg_wu_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_wake_undelivered', 'inp_wu', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_wu_w', 'handled', 'run_wake_undeliv');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_wake_undeliv', 'ctx_rm_wake_undelivered', 'inp_wu', 'initial', 0, '2026-12-20 10:00:00+00');

-- 9) rm_wake_null_msg_id: wake.message_id IS NULL -> NOT excluded
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_wn_a', 'tenant_a', 'rm_wake_null_msg_id', 'actor_agent_a1', 'ans', '[{"type":"text","content":"ans"}]'::jsonb, 'conversation', 'run_wake_nullmsg', '2026-12-20 10:11:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_wn', 'tenant_a', 'rm_wake_null_msg_id', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', NULL);
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_wake_null_msg_id', 'inp_wn', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_wake_nullmsg');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_wake_nullmsg', 'ctx_rm_wake_null_msg_id', 'inp_wn', 'initial', 0, '2026-12-20 10:00:00+00');

-- 10) rm_wake_other_agent: wake belongs to actor_agent_a1, reply authored by actor_agent_a2 -> NOT excluded
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_woa_w', 'tenant_a', 'rm_wake_other_agent', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_woa_a', 'tenant_a', 'rm_wake_other_agent', 'actor_agent_a2', 'a2 ans', '[{"type":"text","content":"a2 ans"}]'::jsonb, 'conversation', 'run_wake_other_ag', '2026-12-20 10:12:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_woa', 'tenant_a', 'rm_wake_other_agent', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', 'msg_woa_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_a2_rm_wake_other_agent', 'inp_woa', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_woa_w', 'handled', 'run_wake_other_ag');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_wake_other_ag', 'ctx_a2_rm_wake_other_agent', 'inp_woa', 'initial', 0, '2026-12-20 10:00:00+00');

-- 11) rm_wake_cross_room_dst: wake delivered in rm_wake_cross_room_src does NOT exclude reply in rm_wake_cross_room_dst
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_wcr_w', 'tenant_a', 'rm_wake_cross_room_src', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_wcr_a', 'tenant_a', 'rm_wake_cross_room_dst', 'actor_agent_a1', 'ans', '[{"type":"text","content":"ans"}]'::jsonb, 'conversation', 'run_wake_cross_rm', '2026-12-20 10:13:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_wcr', 'tenant_a', 'rm_wake_cross_room_src', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', 'msg_wcr_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_wake_cross_room_dst', 'inp_wcr', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_wcr_w', 'handled', 'run_wake_cross_rm');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_wake_cross_rm', 'ctx_rm_wake_cross_room_dst', 'inp_wcr', 'initial', 0, '2026-12-20 10:00:00+00');

-- 12) rm_wake_steered_only: wake only steered (relation='steer'), NOT initial -> NOT excluded
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_ws_w', 'tenant_a', 'rm_wake_steered_only', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_ws_a', 'tenant_a', 'rm_wake_steered_only', 'actor_agent_a1', 'ans', '[{"type":"text","content":"ans"}]'::jsonb, 'conversation', 'run_wake_steer', '2026-12-20 10:14:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_ws', 'tenant_a', 'rm_wake_steered_only', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', 'msg_ws_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_wake_steered_only', 'inp_ws', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_ws_w', 'handled', 'run_wake_steer');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_wake_steer', 'ctx_rm_wake_steered_only', 'inp_ws', 'steer', 0, '2026-12-20 10:00:00+00');

-- 13) rm_wake_human_steer_before: wake run steered by human conversation msg BEFORE m.created_at -> NOT excluded
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_sb_h', 'tenant_a', 'rm_wake_human_steer_before', 'actor_human_a', 'steer me', '[{"type":"text","content":"steer"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:02:00+00'),
  ('msg_sb_w', 'tenant_a', 'rm_wake_human_steer_before', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_sb_a', 'tenant_a', 'rm_wake_human_steer_before', 'actor_agent_a1', 'followup', '[{"type":"text","content":"followup"}]'::jsonb, 'conversation', 'run_steer_before', '2026-12-20 10:15:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_sb', 'tenant_a', 'rm_wake_human_steer_before', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', 'msg_sb_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_wake_human_steer_before', 'inp_sb_w', 1, '{"invocationMessageIds":["msg_sb_w"]}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_steer_before'),
  ('ctx_rm_wake_human_steer_before', 'inp_sb_h', 2, '{"invocationMessageIds":["msg_sb_h"]}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_steer_before');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_steer_before', 'ctx_rm_wake_human_steer_before', 'inp_sb_w', 'initial', 0, '2026-12-20 10:00:00+00'),
  ('run_steer_before', 'ctx_rm_wake_human_steer_before', 'inp_sb_h', 'steer', 0, '2026-12-20 10:14:59+00');

-- 14) rm_wake_human_steer_equal: human_relation.created_at == m.created_at -> NOT excluded (<= boundary)
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_se_h', 'tenant_a', 'rm_wake_human_steer_equal', 'actor_human_a', 'steer eq', '[{"type":"text","content":"steer"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:02:00+00'),
  ('msg_se_w', 'tenant_a', 'rm_wake_human_steer_equal', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_se_a', 'tenant_a', 'rm_wake_human_steer_equal', 'actor_agent_a1', 'followup', '[{"type":"text","content":"followup"}]'::jsonb, 'conversation', 'run_steer_equal', '2026-12-20 10:16:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_se', 'tenant_a', 'rm_wake_human_steer_equal', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', 'msg_se_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_wake_human_steer_equal', 'inp_se_w', 1, '{"invocationMessageIds":["msg_se_w"]}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_steer_equal'),
  ('ctx_rm_wake_human_steer_equal', 'inp_se_h', 2, '{"invocationMessageIds":["msg_se_h"]}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_steer_equal');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_steer_equal', 'ctx_rm_wake_human_steer_equal', 'inp_se_w', 'initial', 0, '2026-12-20 10:00:00+00'),
  ('run_steer_equal', 'ctx_rm_wake_human_steer_equal', 'inp_se_h', 'steer', 0, '2026-12-20 10:16:00+00');

-- 15) rm_wake_human_steer_after: human_relation.created_at > m.created_at -> STILL EXCLUDED (returns msg_sa_h at 10:02)
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_sa_h', 'tenant_a', 'rm_wake_human_steer_after', 'actor_human_a', 'late steer', '[{"type":"text","content":"steer"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:02:00+00'),
  ('msg_sa_w', 'tenant_a', 'rm_wake_human_steer_after', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_sa_a', 'tenant_a', 'rm_wake_human_steer_after', 'actor_agent_a1', 'wake ans', '[{"type":"text","content":"ans"}]'::jsonb, 'conversation', 'run_steer_after', '2026-12-20 10:17:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_sa', 'tenant_a', 'rm_wake_human_steer_after', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', 'msg_sa_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_wake_human_steer_after', 'inp_sa_w', 1, '{"invocationMessageIds":["msg_sa_w"]}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_steer_after'),
  ('ctx_rm_wake_human_steer_after', 'inp_sa_h', 2, '{"invocationMessageIds":["msg_sa_h"]}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_steer_after');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_steer_after', 'ctx_rm_wake_human_steer_after', 'inp_sa_w', 'initial', 0, '2026-12-20 10:00:00+00'),
  ('run_steer_after', 'ctx_rm_wake_human_steer_after', 'inp_sa_h', 'steer', 0, '2026-12-20 10:17:00.000001+00');

-- 16) rm_wake_human_steer_direct: human message attached via source_message_id (no invocationMessageIds) -> NOT excluded
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_sd_h', 'tenant_a', 'rm_wake_human_steer_direct', 'actor_human_a', 'direct', '[{"type":"text","content":"direct"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:02:00+00'),
  ('msg_sd_w', 'tenant_a', 'rm_wake_human_steer_direct', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_sd_a', 'tenant_a', 'rm_wake_human_steer_direct', 'actor_agent_a1', 'followup', '[{"type":"text","content":"followup"}]'::jsonb, 'conversation', 'run_steer_direct', '2026-12-20 10:18:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_sd', 'tenant_a', 'rm_wake_human_steer_direct', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', 'msg_sd_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_wake_human_steer_direct', 'inp_sd_w', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_sd_w', 'handled', 'run_steer_direct'),
  ('ctx_rm_wake_human_steer_direct', 'inp_sd_h', 2, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_sd_h', 'handled', 'run_steer_direct');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_steer_direct', 'ctx_rm_wake_human_steer_direct', 'inp_sd_w', 'initial', 0, '2026-12-20 10:00:00+00'),
  ('run_steer_direct', 'ctx_rm_wake_human_steer_direct', 'inp_sd_h', 'steer', 0, '2026-12-20 10:03:00+00');

-- 17) rm_wake_nonconv_steer: wake run steered only by a human agent_runtime msg -> STILL EXCLUDED (returns -infinity)
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_ncs_w', 'tenant_a', 'rm_wake_nonconv_steer', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_ncs_rt', 'tenant_a', 'rm_wake_nonconv_steer', 'actor_human_a', 'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:01:00+00'),
  ('msg_ncs_a', 'tenant_a', 'rm_wake_nonconv_steer', 'actor_agent_a1', 'wake ans', '[{"type":"text","content":"ans"}]'::jsonb, 'conversation', 'run_nonconv_steer', '2026-12-20 10:19:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_ncs', 'tenant_a', 'rm_wake_nonconv_steer', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', 'msg_ncs_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_wake_nonconv_steer', 'inp_ncs_w', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_ncs_w', 'handled', 'run_nonconv_steer'),
  ('ctx_rm_wake_nonconv_steer', 'inp_ncs_rt', 2, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_ncs_rt', 'handled', 'run_nonconv_steer');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_nonconv_steer', 'ctx_rm_wake_nonconv_steer', 'inp_ncs_w', 'initial', 0, '2026-12-20 10:00:00+00'),
  ('run_nonconv_steer', 'ctx_rm_wake_nonconv_steer', 'inp_ncs_rt', 'steer', 0, '2026-12-20 10:01:00+00');

-- 18) rm_wake_other_room_human: wake run steered by human conversation msg from ANOTHER room -> STILL EXCLUDED (-infinity)
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_orh_w', 'tenant_a', 'rm_wake_other_room_human', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_orh_a', 'tenant_a', 'rm_wake_other_room_human', 'actor_agent_a1', 'wake ans', '[{"type":"text","content":"ans"}]'::jsonb, 'conversation', 'run_other_rm_human', '2026-12-20 10:20:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_orh', 'tenant_a', 'rm_wake_other_room_human', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', 'msg_orh_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_wake_other_room_human', 'inp_orh_w', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_orh_w', 'handled', 'run_other_rm_human'),
  ('ctx_rm_wake_other_room_human', 'inp_orh_h', 2, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_ord_h', 'handled', 'run_other_rm_human');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_other_rm_human', 'ctx_rm_wake_other_room_human', 'inp_orh_w', 'initial', 0, '2026-12-20 10:00:00+00'),
  ('run_other_rm_human', 'ctx_rm_wake_other_room_human', 'inp_orh_h', 'steer', 0, '2026-12-20 10:01:00+00');

-- 19) rm_wake_mixed_initial: initial input has BOTH human conversation msg AND wake msg -> NOT excluded
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_mi_h', 'tenant_a', 'rm_wake_mixed_initial', 'actor_human_a', 'ask', '[{"type":"text","content":"ask"}]'::jsonb, 'conversation', NULL, '2026-12-20 09:55:00+00'),
  ('msg_mi_w', 'tenant_a', 'rm_wake_mixed_initial', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_mi_a', 'tenant_a', 'rm_wake_mixed_initial', 'actor_agent_a1', 'mixed ans', '[{"type":"text","content":"mixed"}]'::jsonb, 'conversation', 'run_mixed_initial', '2026-12-20 10:21:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_mi', 'tenant_a', 'rm_wake_mixed_initial', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', 'msg_mi_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_wake_mixed_initial', 'inp_mi', 1, '{"invocationMessageIds":["msg_mi_h","msg_mi_w"]}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_mixed_initial');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_mixed_initial', 'ctx_rm_wake_mixed_initial', 'inp_mi', 'initial', 0, '2026-12-20 10:00:00+00');

-- 20) rm_wake_weird_jsonb: nested array [["123"]], numeric [123], non-array scalar "123" must NOT match string message_id "123"
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('123',        'tenant_a', 'rm_wake_weird_jsonb', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_wj_a1',  'tenant_a', 'rm_wake_weird_jsonb', 'actor_agent_a1', 'nested', '[{"type":"text","content":"nested"}]'::jsonb, 'conversation', 'run_weird_nested', '2026-12-20 10:22:00+00'),
  ('msg_wj_a2',  'tenant_a', 'rm_wake_weird_jsonb', 'actor_agent_a1', 'scalar', '[{"type":"text","content":"scalar"}]'::jsonb, 'conversation', 'run_weird_scalar', '2026-12-20 10:23:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_wj', 'tenant_a', 'rm_wake_weird_jsonb', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', '123');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_wake_weird_jsonb', 'inp_wj_1', 1, '{"invocationMessageIds":[null,123,true,["123"],{"id":"123"}]}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_weird_nested'),
  ('ctx_rm_wake_weird_jsonb', 'inp_wj_2', 2, '{"invocationMessageIds":"123"}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_weird_scalar');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_weird_nested', 'ctx_rm_wake_weird_jsonb', 'inp_wj_1', 'initial', 0, '2026-12-20 10:00:00+00'),
  ('run_weird_scalar', 'ctx_rm_wake_weird_jsonb', 'inp_wj_2', 'initial', 0, '2026-12-20 10:02:00+00');

-- 21) rm_wake_special_chars_dup: message_id with quotes/backslashes/spaces + duplicate delivered wake rows -> EXCLUDED (returns 09:52)
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_sp_h', 'tenant_a', 'rm_wake_special_chars_dup', 'actor_human_a', 'prev', '[{"type":"text","content":"prev"}]'::jsonb, 'conversation', NULL, '2026-12-20 09:52:00+00'),
  ('msg "sp"\id', 'tenant_a', 'rm_wake_special_chars_dup', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_sp_a', 'tenant_a', 'rm_wake_special_chars_dup', 'actor_agent_a1', 'ans', '[{"type":"text","content":"ans"}]'::jsonb, 'conversation', 'run_special_dup', '2026-12-20 10:24:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_sp_1', 'tenant_a', 'rm_wake_special_chars_dup', 'actor_human_a', 'actor_agent_a1', 'w1', 'review', '2026-12-20 10:00:00+00', 'msg "sp"\id'),
  ('wake_sp_2', 'tenant_a', 'rm_wake_special_chars_dup', 'actor_human_a', 'actor_agent_a1', 'w2', 'review', '2026-12-20 10:00:05+00', 'msg "sp"\id');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_wake_special_chars_dup', 'inp_sp', 1, jsonb_build_object('invocationMessageIds', jsonb_build_array('msg "sp"\id')), decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_special_dup');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_special_dup', 'ctx_rm_wake_special_chars_dup', 'inp_sp', 'initial', 0, '2026-12-20 10:00:00+00');

-- 22) rm_tie_excl_hi_qual_lo: IDENTICAL timestamp 10:30:00 where excluded wake answer has higher ID ('msg_tie1_z') and qualifying human has lower ID ('msg_tie1_a')
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_tie1_w', 'tenant_a', 'rm_tie_excl_hi_qual_lo', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_tie1_a', 'tenant_a', 'rm_tie_excl_hi_qual_lo', 'actor_human_a', 'qual', '[{"type":"text","content":"qual"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:30:00+00'),
  ('msg_tie1_z', 'tenant_a', 'rm_tie_excl_hi_qual_lo', 'actor_agent_a1', 'excl', '[{"type":"text","content":"excl"}]'::jsonb, 'conversation', 'run_tie_1', '2026-12-20 10:30:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_tie1', 'tenant_a', 'rm_tie_excl_hi_qual_lo', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', 'msg_tie1_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_tie_excl_hi_qual_lo', 'inp_tie1', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_tie1_w', 'handled', 'run_tie_1');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_tie_1', 'ctx_rm_tie_excl_hi_qual_lo', 'inp_tie1', 'initial', 0, '2026-12-20 10:00:00+00');

-- 23) rm_tie_qual_hi_excl_lo: IDENTICAL timestamp 10:31:00 where qualifying human has higher ID ('msg_tie2_z') and excluded wake answer has lower ID ('msg_tie2_a')
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_tie2_w', 'tenant_a', 'rm_tie_qual_hi_excl_lo', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_tie2_a', 'tenant_a', 'rm_tie_qual_hi_excl_lo', 'actor_agent_a1', 'excl', '[{"type":"text","content":"excl"}]'::jsonb, 'conversation', 'run_tie_2', '2026-12-20 10:31:00+00'),
  ('msg_tie2_z', 'tenant_a', 'rm_tie_qual_hi_excl_lo', 'actor_human_a', 'qual', '[{"type":"text","content":"qual"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:31:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_tie2', 'tenant_a', 'rm_tie_qual_hi_excl_lo', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', 'msg_tie2_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_tie_qual_hi_excl_lo', 'inp_tie2', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_tie2_w', 'handled', 'run_tie_2');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_tie_2', 'ctx_rm_tie_qual_hi_excl_lo', 'inp_tie2', 'initial', 0, '2026-12-20 10:00:00+00');

-- 24) rm_tie_both_excl: TWO excluded wake answers at identical 10:32:00 -> falls back to earlier qualifying 10:25:00
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_tie3_prev', 'tenant_a', 'rm_tie_both_excl', 'actor_human_a', 'prev', '[{"type":"text","content":"prev"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:25:00+00'),
  ('msg_tie3_w',    'tenant_a', 'rm_tie_both_excl', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_tie3_a',    'tenant_a', 'rm_tie_both_excl', 'actor_agent_a1', 'excl1', '[{"type":"text","content":"e1"}]'::jsonb, 'conversation', 'run_tie_3a', '2026-12-20 10:32:00+00'),
  ('msg_tie3_b',    'tenant_a', 'rm_tie_both_excl', 'actor_agent_a1', 'excl2', '[{"type":"text","content":"e2"}]'::jsonb, 'conversation', 'run_tie_3b', '2026-12-20 10:32:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_tie3', 'tenant_a', 'rm_tie_both_excl', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', 'msg_tie3_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_tie_both_excl', 'inp_tie3a', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_tie3_w', 'handled', 'run_tie_3a'),
  ('ctx_rm_tie_both_excl', 'inp_tie3b', 2, '{"invocationMessageIds":["msg_tie3_w"]}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_tie_3b');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_tie_3a', 'ctx_rm_tie_both_excl', 'inp_tie3a', 'initial', 0, '2026-12-20 10:00:00+00'),
  ('run_tie_3b', 'ctx_rm_tie_both_excl', 'inp_tie3b', 'initial', 0, '2026-12-20 10:00:00+00');

-- 25) rm_tie_nonconv_hi_qual_lo: non-conversation msg at 10:33:00 (higher ID) + qualifying conversation msg at 10:33:00 (lower ID)
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_tie4_a', 'tenant_a', 'rm_tie_nonconv_hi_qual_lo', 'actor_human_a', 'qual', '[{"type":"text","content":"qual"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:33:00+00'),
  ('msg_tie4_z', 'tenant_a', 'rm_tie_nonconv_hi_qual_lo', 'actor_human_a', 'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:33:00+00');

COMMIT;
`
	if _, err := pool.Exec(ctx, seedSQL); err != nil {
		t.Fatalf("seed parity dataset: %v", err)
	}

	mustTime := func(raw string) pgtype.Timestamptz {
		t.Helper()
		parsed, err := time.Parse(time.RFC3339Nano, raw)
		if err != nil {
			t.Fatalf("parse %q: %v", raw, err)
		}
		return pgtype.Timestamptz{Time: parsed, Valid: true, InfinityModifier: pgtype.Finite}
	}
	negInf := pgtype.Timestamptz{Valid: true, InfinityModifier: pgtype.NegativeInfinity}

	cases := []struct {
		name   string
		roomID string
		want   pgtype.Timestamptz
	}{
		{name: "empty room returns single row -infinity", roomID: "rm_empty", want: negInf},
		{name: "nonexistent room returns single row -infinity", roomID: "rm_does_not_exist", want: negInf},
		{name: "only non-conversation messages returns -infinity", roomID: "rm_only_nonconv", want: negInf},
		{name: "all excluded wake answers returns -infinity", roomID: "rm_all_excluded", want: negInf},
		{name: "human conversation message carrying wake run_id qualifies", roomID: "rm_human_in_wake_run", want: mustTime("2026-12-20T10:05:00Z")},
		{name: "agent conversation message with NULL local_run_id qualifies", roomID: "rm_null_run_agent", want: mustTime("2026-12-20T10:06:00Z")},
		{name: "ordinary agent reply from human-started run qualifies", roomID: "rm_ordinary_run_agent", want: mustTime("2026-12-20T10:07:00Z")},
		{name: "direct source_message_id wake answer is excluded", roomID: "rm_wake_direct_excluded", want: mustTime("2026-12-20T09:50:00Z")},
		{name: "invocationMessageIds array wake answer is excluded", roomID: "rm_wake_array_excluded", want: mustTime("2026-12-20T09:51:00Z")},
		{name: "undelivered wake does not exclude agent reply", roomID: "rm_wake_undelivered", want: mustTime("2026-12-20T10:10:00Z")},
		{name: "wake with NULL message_id does not exclude agent reply", roomID: "rm_wake_null_msg_id", want: mustTime("2026-12-20T10:11:00Z")},
		{name: "wake belonging to another agent does not exclude reply", roomID: "rm_wake_other_agent", want: mustTime("2026-12-20T10:12:00Z")},
		{name: "wake delivered in another room does not exclude reply", roomID: "rm_wake_cross_room_dst", want: mustTime("2026-12-20T10:13:00Z")},
		{name: "wake steered into run (not initial) does not exclude reply", roomID: "rm_wake_steered_only", want: mustTime("2026-12-20T10:14:00Z")},
		{name: "wake run steered by human before reply resets quiet", roomID: "rm_wake_human_steer_before", want: mustTime("2026-12-20T10:15:00Z")},
		{name: "wake run steered by human at exact reply timestamp resets quiet", roomID: "rm_wake_human_steer_equal", want: mustTime("2026-12-20T10:16:00Z")},
		{name: "wake run steered by human strictly after reply remains excluded", roomID: "rm_wake_human_steer_after", want: mustTime("2026-12-20T10:02:00Z")},
		{name: "wake run steered by directly attached human message resets quiet", roomID: "rm_wake_human_steer_direct", want: mustTime("2026-12-20T10:18:00Z")},
		{name: "wake run steered only by non-conversation message remains excluded", roomID: "rm_wake_nonconv_steer", want: negInf},
		{name: "wake run steered by human message from another room remains excluded", roomID: "rm_wake_other_room_human", want: negInf},
		{name: "mixed human and wake initial input resets quiet", roomID: "rm_wake_mixed_initial", want: mustTime("2026-12-20T10:21:00Z")},
		{name: "nested/non-string/non-array invocationMessageIds do not falsely exclude", roomID: "rm_wake_weird_jsonb", want: mustTime("2026-12-20T10:23:00Z")},
		{name: "special-char message_id and duplicate delivered wakes remain excluded", roomID: "rm_wake_special_chars_dup", want: mustTime("2026-12-20T09:52:00Z")},
		{name: "identical timestamp with excluded high ID and qualifying low ID", roomID: "rm_tie_excl_hi_qual_lo", want: mustTime("2026-12-20T10:30:00Z")},
		{name: "identical timestamp with qualifying high ID and excluded low ID", roomID: "rm_tie_qual_hi_excl_lo", want: mustTime("2026-12-20T10:31:00Z")},
		{name: "identical timestamp with two excluded wake answers falls back", roomID: "rm_tie_both_excl", want: mustTime("2026-12-20T10:25:00Z")},
		{name: "identical timestamp with non-conversation high ID and qualifying low ID", roomID: "rm_tie_nonconv_hi_qual_lo", want: mustTime("2026-12-20T10:33:00Z")},
	}

	// Capture live SQL emitted by store.Queries.
	capture := &sqlCaptureDB{pool: pool}
	queries := store.New(capture)
	if _, err := queries.GetRoomLastConversationAt(ctx, "rm_empty"); err != nil {
		t.Fatalf("capture live SQL: %v", err)
	}
	liveSQL := capture.lastSQL

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer func() {
		_, _ = conn.Exec(ctx, "SET plan_cache_mode = default", pgx.QueryExecModeSimpleProtocol)
		conn.Release()
	}()

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gotStore, err := queries.GetRoomLastConversationAt(ctx, tc.roomID)
			if err != nil {
				t.Fatalf("store.GetRoomLastConversationAt(%s): %v", tc.roomID, err)
			}
			if !timestamptzEqual(gotStore, tc.want) {
				t.Fatalf("store result = %s, want %s", formatTimestamptz(gotStore), formatTimestamptz(tc.want))
			}

			for _, mode := range []string{"force_custom_plan", "force_generic_plan"} {
				gotNew, newRows, err := queryPreparedLastConversationAt(ctx, conn, mode, "qw_parity_new", liveSQL, tc.roomID)
				if err != nil {
					t.Fatalf("prepared new (%s, %s): %v", tc.roomID, mode, err)
				}
				gotLegacy, legacyRows, err := queryPreparedLastConversationAt(ctx, conn, mode, "qw_parity_old", legacyGetRoomLastConversationAtSQL, tc.roomID)
				if err != nil {
					t.Fatalf("prepared legacy (%s, %s): %v", tc.roomID, mode, err)
				}
				if newRows != 1 || legacyRows != 1 {
					t.Fatalf("row count mismatch (%s, %s): new=%d legacy=%d, want 1", tc.roomID, mode, newRows, legacyRows)
				}
				if !timestamptzEqual(gotNew, gotLegacy) {
					t.Fatalf("differential mismatch vs legacy oracle (%s, %s): new=%s legacy=%s",
						tc.roomID, mode, formatTimestamptz(gotNew), formatTimestamptz(gotLegacy))
				}
				if !timestamptzEqual(gotNew, tc.want) {
					t.Fatalf("prepared new (%s, %s) = %s, want %s",
						tc.roomID, mode, formatTimestamptz(gotNew), formatTimestamptz(tc.want))
				}
			}
		})
	}
}

const quietWakeBenchSeedSQL = `
BEGIN;

INSERT INTO accounts(id, email, password_hash)
SELECT format('acct_%s', g), format('user%s@bench.test', g), 'hash'
FROM generate_series(1, 30) g;

INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
SELECT format('actor_human_%s', g),
       format('tenant_%s', ((g - 1) % 3) + 1),
       'human',
       format('Human %s', g),
       format('acct_%s', g),
       NULL
FROM generate_series(1, 30) g;

INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
SELECT format('actor_agent_%s', g),
       format('tenant_%s', ((g - 1) % 3) + 1),
       'agent',
       format('Agent %s', g),
       NULL,
       format('agent_%s', g)
FROM generate_series(1, 30) g;

INSERT INTO agent_registrations(
  actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
  created_by_actor_id, agent_type, represented_human_actor_id, computer_id, local_runtime_type, workspace_grant_id
)
SELECT format('actor_agent_%s', g),
       format('tenant_%s', ((g - 1) % 3) + 1),
       format('agm_%s', g),
       'active', 'Bench agent', 'local/qwen',
       format('actor_human_%s', g),
       'anotherme', format('actor_human_%s', g), 'comp_1', 'pi', 'grant_1'
FROM generate_series(1, 30) g;

INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES
  ('room_small',               'tenant_1', 'Small Room',                'actor_human_1'),
  ('room_long_human_tip',      'tenant_1', 'Long Human Tip',            'actor_human_1'),
  ('room_long_agent_tip',      'tenant_1', 'Long Ordinary Agent Tip',   'actor_human_1'),
  ('room_filtered_tail_50',    'tenant_1', 'Filtered Tail 50',          'actor_human_1'),
  ('room_filtered_tail_worst', 'tenant_1', 'Filtered Tail 300 Worst',   'actor_human_1'),
  ('room_empty',               'tenant_1', 'Empty Room',                'actor_human_1'),
  ('room_only_runtime',        'tenant_1', 'Only Runtime Msgs',         'actor_human_1'),
  ('room_all_excluded_worst',  'tenant_1', 'All Excluded 300 Worst',    'actor_human_1');

INSERT INTO rooms(id, tenant_id, name, created_by_actor_id)
SELECT format('room_bg_%s', lpad(g::text, 2, '0')),
       format('tenant_%s', ((g - 1) % 3) + 1),
       format('BG Room %s', g),
       format('actor_human_%s', g)
FROM generate_series(9, 30) g;

INSERT INTO agent_execution_contexts(
  context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
  target_residency, room_id, membership_epoch_id, room_kind
)
SELECT 'ctx_' || r.id, r.tenant_id,
       replace(r.created_by_actor_id, 'human', 'agent'),
       'agm_' || split_part(r.created_by_actor_id, '_', 3),
       'meta', 'active', r.id, 'ep_' || r.id, 'direct'
FROM rooms r;

WITH bg_rooms AS (
  SELECT r.id AS room_id, r.tenant_id,
         r.created_by_actor_id AS human_id,
         replace(r.created_by_actor_id, 'human', 'agent') AS agent_id,
         'ctx_' || r.id AS context_key
  FROM rooms r WHERE r.id LIKE 'room_bg_%'
),
bg_runs AS (
  INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
  SELECT format('run_%s_%s', b.room_id, lpad(i::text, 4, '0')),
         b.context_key, 'succeeded', '{"type":"succeeded"}'::jsonb,
         '2026-12-01 00:00:00+00'::timestamptz + (i * interval '1 minute'),
         '2026-12-01 00:00:00+00'::timestamptz + (i * interval '1 minute'),
         '2026-12-01 00:00:00+00'::timestamptz + (i * interval '1 minute'),
         '2026-12-01 00:00:00+00'::timestamptz + (i * interval '1 minute'),
         1, b.room_id
  FROM bg_rooms b CROSS JOIN generate_series(1, 500) i
  RETURNING run_id, context_key, status_room_id
)
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('msg_%s_%s', b.room_id, lpad(i::text, 4, '0')),
       b.tenant_id, b.room_id,
       CASE WHEN i % 2 = 1 THEN b.human_id ELSE b.agent_id END,
       'bg message ' || i,
       '[{"type":"text","content":"bg"}]'::jsonb,
       CASE WHEN i % 10 = 0 THEN 'agent_runtime' ELSE 'conversation' END,
       CASE WHEN i % 2 = 0 AND i <= 1000 THEN format('run_%s_%s', b.room_id, lpad((i/2)::text, 4, '0')) ELSE NULL END,
       '2026-12-01 00:00:00+00'::timestamptz + (i * interval '30 seconds')
FROM bg_rooms b CROSS JOIN generate_series(1, 1200) i;

INSERT INTO proactive_pending_wakes(
  id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at
)
SELECT format('wake_%s_%s', r.id, lpad(k::text, 3, '0')),
       r.tenant_id, r.id, r.created_by_actor_id, replace(r.created_by_actor_id, 'human', 'agent'),
       'bg wake ' || k, 'routine',
       '2026-12-01 00:00:00+00'::timestamptz + (k * interval '5 minutes'),
       format('msg_%s_%s', r.id, lpad((k * 10)::text, 4, '0')),
       '2026-12-01 00:00:00+00'::timestamptz + (k * interval '5 minutes')
FROM rooms r CROSS JOIN generate_series(1, 30) k
WHERE r.id LIKE 'room_bg_%';

INSERT INTO agent_runtime_inputs(
  context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id
)
SELECT 'ctx_' || r.id,
       format('inp_%s_%s', r.id, lpad(k::text, 4, '0')),
       k,
       jsonb_build_object('invocationMessageIds', jsonb_build_array(format('msg_%s_%s', r.id, lpad((k * 2)::text, 4, '0')))),
       decode(repeat('a', 64), 'hex'),
       'inbox',
       CASE WHEN k % 2 = 0 THEN format('msg_%s_%s', r.id, lpad((k * 2)::text, 4, '0')) ELSE NULL END,
       'handled',
       format('run_%s_%s', r.id, lpad(k::text, 4, '0'))
FROM rooms r CROSS JOIN generate_series(1, 500) k
WHERE r.id LIKE 'room_bg_%';

INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
SELECT format('run_%s_%s', r.id, lpad(k::text, 4, '0')),
       'ctx_' || r.id,
       format('inp_%s_%s', r.id, lpad(k::text, 4, '0')),
       'initial', 0,
       '2026-12-01 00:00:00+00'::timestamptz + (k * interval '1 minute')
FROM rooms r CROSS JOIN generate_series(1, 500) k
WHERE r.id LIKE 'room_bg_%';

INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
SELECT format('run_small_%s', i), 'ctx_room_small', 'succeeded', '{"type":"succeeded"}'::jsonb,
       '2026-12-20 00:00:00+00'::timestamptz + (i * interval '1 minute'),
       '2026-12-20 00:00:00+00'::timestamptz + (i * interval '1 minute'),
       '2026-12-20 00:00:00+00'::timestamptz + (i * interval '1 minute'),
       '2026-12-20 00:00:00+00'::timestamptz + (i * interval '1 minute'),
       1, 'room_small'
FROM generate_series(1, 6) i;

INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('msg_small_%s', lpad(i::text, 2, '0')), 'tenant_1', 'room_small',
       CASE WHEN i % 2 = 1 THEN 'actor_human_1' ELSE 'actor_agent_1' END,
       'small ' || i, '[{"type":"text","content":"small"}]'::jsonb, 'conversation',
       CASE WHEN i % 2 = 0 THEN format('run_small_%s', i / 2) ELSE NULL END,
       '2026-12-20 00:00:00+00'::timestamptz + (i * interval '1 minute')
FROM generate_series(1, 12) i;

DO $$
DECLARE
  rm text;
  hist_n int;
  wake_n int;
BEGIN
  FOREACH rm IN ARRAY ARRAY['room_long_human_tip', 'room_long_agent_tip'] LOOP
    INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
    SELECT format('run_%s_ord_%s', rm, g), 'ctx_' || rm, 'succeeded', '{"type":"succeeded"}'::jsonb,
           '2026-12-10 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           '2026-12-10 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           '2026-12-10 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           '2026-12-10 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           1, rm
    FROM generate_series(1, 1200) g;

    INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
    SELECT format('msg_%s_ord_%s', rm, lpad(g::text, 4, '0')), 'tenant_1', rm,
           CASE WHEN g % 2 = 1 THEN 'actor_human_1' ELSE 'actor_agent_1' END,
           'ord ' || g, '[{"type":"text","content":"ord"}]'::jsonb, 'conversation',
           CASE WHEN g % 2 = 0 THEN format('run_%s_ord_%s', rm, g / 2) ELSE NULL END,
           '2026-12-10 00:00:00+00'::timestamptz + (g * interval '1 minute')
    FROM generate_series(1, 2400) g;

    INSERT INTO agent_runtime_inputs(
      context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id
    )
    SELECT 'ctx_' || rm, format('inp_%s_ord_%s', rm, g), g,
           jsonb_build_object('invocationMessageIds', jsonb_build_array(format('msg_%s_ord_%s', rm, lpad((2*g - 1)::text, 4, '0')))),
           decode(repeat('b', 64), 'hex'), 'inbox',
           format('msg_%s_ord_%s', rm, lpad((2*g - 1)::text, 4, '0')), 'handled',
           format('run_%s_ord_%s', rm, g)
    FROM generate_series(1, 1200) g;

    INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
    SELECT format('run_%s_ord_%s', rm, g), 'ctx_' || rm, format('inp_%s_ord_%s', rm, g), 'initial', 0,
           '2026-12-10 00:00:00+00'::timestamptz + ((2*g - 1) * interval '1 minute')
    FROM generate_series(1, 1200) g;

    INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
    SELECT format('run_%s_wake_%s', rm, g), 'ctx_' || rm, 'succeeded', '{"type":"succeeded"}'::jsonb,
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           1, rm
    FROM generate_series(1, 300) g;

    INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
    SELECT format('msg_%s_wtrig_%s', rm, lpad(g::text, 4, '0')), 'tenant_1', rm, 'actor_human_1',
           'wake trigger ' || g, '[{"type":"text","content":"wake"}]'::jsonb, 'agent_runtime', NULL,
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes')
    FROM generate_series(1, 300) g;

    INSERT INTO proactive_pending_wakes(
      id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at
    )
    SELECT format('wake_%s_%s', rm, lpad(g::text, 4, '0')), 'tenant_1', rm, 'actor_human_1', 'actor_agent_1',
           'wake ' || g, 'routine',
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           format('msg_%s_wtrig_%s', rm, lpad(g::text, 4, '0')),
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes')
    FROM generate_series(1, 300) g;

    INSERT INTO agent_runtime_inputs(
      context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id
    )
    SELECT 'ctx_' || rm, format('inp_%s_wake_%s', rm, g), 2000 + g,
           jsonb_build_object('invocationMessageIds', jsonb_build_array(format('msg_%s_wtrig_%s', rm, lpad(g::text, 4, '0')))),
           decode(repeat('c', 64), 'hex'), 'inbox',
           NULL, 'handled',
           format('run_%s_wake_%s', rm, g)
    FROM generate_series(1, 300) g;

    INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
    SELECT format('run_%s_wake_%s', rm, g), 'ctx_' || rm, format('inp_%s_wake_%s', rm, g), 'initial', 0,
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes')
    FROM generate_series(1, 300) g;

    INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
    SELECT format('msg_%s_wans_%s', rm, lpad(g::text, 4, '0')), 'tenant_1', rm, 'actor_agent_1',
           'wake answer ' || g, '[{"type":"text","content":"wans"}]'::jsonb, 'conversation',
           format('run_%s_wake_%s', rm, g),
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes') + interval '5 seconds'
    FROM generate_series(1, 300) g;

    IF rm = 'room_long_human_tip' THEN
      INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
      VALUES ('msg_' || rm || '_tip', 'tenant_1', rm, 'actor_human_1', 'latest human', '[{"type":"text","content":"hi"}]'::jsonb, 'conversation', NULL, '2026-12-25 12:00:00+00');
    ELSE
      INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
      VALUES ('run_' || rm || '_tip', 'ctx_' || rm, 'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-25 11:59:00+00', '2026-12-25 12:00:00+00', '2026-12-25 11:59:00+00', '2026-12-25 12:00:00+00', 1, rm);
      INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
      VALUES ('ctx_' || rm, 'inp_' || rm || '_tip', 5000, jsonb_build_object('invocationMessageIds', jsonb_build_array('msg_' || rm || '_ord_2399')), decode(repeat('d', 64), 'hex'), 'inbox', 'msg_' || rm || '_ord_2399', 'handled', 'run_' || rm || '_tip');
      INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
      VALUES ('run_' || rm || '_tip', 'ctx_' || rm, 'inp_' || rm || '_tip', 'initial', 0, '2026-12-25 11:59:00+00');
      INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
      VALUES ('msg_' || rm || '_tip', 'tenant_1', rm, 'actor_agent_1', 'latest ordinary agent', '[{"type":"text","content":"done"}]'::jsonb, 'conversation', 'run_' || rm || '_tip', '2026-12-25 12:00:00+00');
    END IF;
  END LOOP;

  FOREACH rm IN ARRAY ARRAY['room_filtered_tail_50', 'room_filtered_tail_worst'] LOOP
    hist_n := CASE WHEN rm = 'room_filtered_tail_50' THEN 2900 ELSE 2400 END;
    wake_n := CASE WHEN rm = 'room_filtered_tail_50' THEN 25 ELSE 300 END;

    INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
    SELECT format('msg_%s_h_%s', rm, lpad(g::text, 4, '0')), 'tenant_1', rm,
           CASE WHEN g % 2 = 1 THEN 'actor_human_1' ELSE 'actor_agent_1' END,
           'hist ' || g, '[{"type":"text","content":"hist"}]'::jsonb, 'conversation', NULL,
           '2026-12-10 00:00:00+00'::timestamptz + (g * interval '1 minute')
    FROM generate_series(1, hist_n) g;

    INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
    SELECT format('run_%s_tw_%s', rm, g), 'ctx_' || rm, 'succeeded', '{"type":"succeeded"}'::jsonb,
           '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           1, rm
    FROM generate_series(1, wake_n) g;

    INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
    SELECT format('msg_%s_twtrig_%s', rm, lpad(g::text, 4, '0')), 'tenant_1', rm, 'actor_human_1',
           'tail wake trig ' || g, '[{"type":"text","content":"wt"}]'::jsonb, 'agent_runtime', NULL,
           '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes')
    FROM generate_series(1, wake_n) g;

    INSERT INTO proactive_pending_wakes(
      id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at
    )
    SELECT format('wake_%s_tw_%s', rm, lpad(g::text, 4, '0')), 'tenant_1', rm, 'actor_human_1', 'actor_agent_1',
           'tail wake ' || g, 'routine',
           '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           format('msg_%s_twtrig_%s', rm, lpad(g::text, 4, '0')),
           '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes')
    FROM generate_series(1, wake_n) g;

    INSERT INTO agent_runtime_inputs(
      context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id
    )
    SELECT 'ctx_' || rm, format('inp_%s_tw_%s', rm, g), g,
           jsonb_build_object('invocationMessageIds', jsonb_build_array(format('msg_%s_twtrig_%s', rm, lpad(g::text, 4, '0')))),
           decode(repeat('e', 64), 'hex'), 'inbox',
           NULL, 'handled',
           format('run_%s_tw_%s', rm, g)
    FROM generate_series(1, wake_n) g;

    INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
    SELECT format('run_%s_tw_%s', rm, g), 'ctx_' || rm, format('inp_%s_tw_%s', rm, g), 'initial', 0,
           '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes')
    FROM generate_series(1, wake_n) g;

    INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
    SELECT format('msg_%s_twans_%s', rm, lpad(g::text, 4, '0')), 'tenant_1', rm, 'actor_agent_1',
           'tail wake ans ' || g, '[{"type":"text","content":"wa"}]'::jsonb, 'conversation',
           format('run_%s_tw_%s', rm, g),
           '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes') + interval '10 seconds'
    FROM generate_series(1, wake_n) g;
  END LOOP;

  INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
  SELECT format('msg_only_rt_%s', lpad(g::text, 4, '0')), 'tenant_1', 'room_only_runtime', 'actor_human_1',
         'rt ' || g, '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL,
         '2026-12-20 00:00:00+00'::timestamptz + (g * interval '1 minute')
  FROM generate_series(1, 200) g;

  INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
  SELECT format('run_allex_%s', g), 'ctx_room_all_excluded_worst', 'succeeded', '{"type":"succeeded"}'::jsonb,
         '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
         '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
         '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
         '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
         1, 'room_all_excluded_worst'
  FROM generate_series(1, 300) g;

  INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
  SELECT format('msg_allex_trig_%s', lpad(g::text, 4, '0')), 'tenant_1', 'room_all_excluded_worst', 'actor_human_1',
         'allex trig ' || g, '[{"type":"text","content":"at"}]'::jsonb, 'agent_runtime', NULL,
         '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes')
  FROM generate_series(1, 300) g;

  INSERT INTO proactive_pending_wakes(
    id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at
  )
  SELECT format('wake_allex_%s', lpad(g::text, 4, '0')), 'tenant_1', 'room_all_excluded_worst', 'actor_human_1', 'actor_agent_1',
         'allex wake ' || g, 'routine',
         '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
         format('msg_allex_trig_%s', lpad(g::text, 4, '0')),
         '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes')
  FROM generate_series(1, 300) g;

  INSERT INTO agent_runtime_inputs(
    context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id
  )
  SELECT 'ctx_room_all_excluded_worst', format('inp_allex_%s', g), g,
         jsonb_build_object('invocationMessageIds', jsonb_build_array(format('msg_allex_trig_%s', lpad(g::text, 4, '0')))),
         decode(repeat('f', 64), 'hex'), 'inbox',
         NULL, 'handled',
         format('run_allex_%s', g)
  FROM generate_series(1, 300) g;

  INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
  SELECT format('run_allex_%s', g), 'ctx_room_all_excluded_worst', format('inp_allex_%s', g), 'initial', 0,
         '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes')
  FROM generate_series(1, 300) g;

  INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
  SELECT format('msg_allex_ans_%s', lpad(g::text, 4, '0')), 'tenant_1', 'room_all_excluded_worst', 'actor_agent_1',
         'allex ans ' || g, '[{"type":"text","content":"aa"}]'::jsonb, 'conversation',
         format('run_allex_%s', g),
         '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes') + interval '10 seconds'
  FROM generate_series(1, 300) g;
END $$;

COMMIT;
`

func TestGetRoomLastConversationAtExplainPlanRegressionPostgres(t *testing.T) {
	pool := setupIsolatedQuietWakePool(t, "quiet_wake_explain")
	ctx := t.Context()

	if _, err := pool.Exec(ctx, quietWakeBenchSeedSQL); err != nil {
		t.Fatalf("seed multi-tenant quiet_wake dataset: %v", err)
	}
	if _, err := pool.Exec(ctx, "VACUUM ANALYZE"); err != nil {
		t.Fatalf("VACUUM ANALYZE: %v", err)
	}

	capture := &sqlCaptureDB{pool: pool}
	capturedQueries := store.New(capture)
	if _, err := capturedQueries.GetRoomLastConversationAt(ctx, "room_long_human_tip"); err != nil {
		t.Fatalf("capture live SQL: %v", err)
	}
	liveSQL := capture.lastSQL

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer func() {
		_, _ = conn.Exec(ctx, "SET plan_cache_mode = default", pgx.QueryExecModeSimpleProtocol)
		conn.Release()
	}()

	type roomSpec struct {
		roomID             string
		maxBuffers         int64
		maxTotalVisits     float64
		minBufferReduction float64
		expectCTEUnused    bool
	}
	specs := []roomSpec{
		{roomID: "room_small", maxBuffers: 100, maxTotalVisits: 400, minBufferReduction: 0},
		{roomID: "room_long_human_tip", maxBuffers: 50, maxTotalVisits: 50, minBufferReduction: 1000, expectCTEUnused: true},
		{roomID: "room_long_agent_tip", maxBuffers: 100, maxTotalVisits: 100, minBufferReduction: 500, expectCTEUnused: true},
		{roomID: "room_filtered_tail_50", maxBuffers: 1200, maxTotalVisits: 3000, minBufferReduction: 5},
		{roomID: "room_filtered_tail_worst", maxBuffers: 12000, maxTotalVisits: 25000, minBufferReduction: 5},
		{roomID: "room_empty", maxBuffers: 20, maxTotalVisits: 20, minBufferReduction: 0, expectCTEUnused: true},
		{roomID: "room_only_runtime", maxBuffers: 100, maxTotalVisits: 400, minBufferReduction: 0, expectCTEUnused: true},
		{roomID: "room_all_excluded_worst", maxBuffers: 12000, maxTotalVisits: 25000, minBufferReduction: 2},
	}

	// Verify differential parity across all 8 benchmark distributions first.
	for _, sp := range specs {
		gotNew, err := capturedQueries.GetRoomLastConversationAt(ctx, sp.roomID)
		if err != nil {
			t.Fatalf("live query %s: %v", sp.roomID, err)
		}
		gotOld, oldRows, err := queryPreparedLastConversationAt(ctx, conn, "force_custom_plan", "qw_bench_old_check", legacyGetRoomLastConversationAtSQL, sp.roomID)
		if err != nil {
			t.Fatalf("legacy query %s: %v", sp.roomID, err)
		}
		if oldRows != 1 || !timestamptzEqual(gotNew, gotOld) {
			t.Fatalf("benchmark room %s parity mismatch: new=%s old=%s (oldRows=%d)",
				sp.roomID, formatTimestamptz(gotNew), formatTimestamptz(gotOld), oldRows)
		}
	}

	// Structural plan assertions and before-vs-after buffer/visit checks under
	// both force_custom_plan and true prepared force_generic_plan modes.
	for _, sp := range specs {
		for _, mode := range []string{"force_custom_plan", "force_generic_plan"} {
			resNew, err := explainPreparedRoomJSON(ctx, conn, mode, "qw_plan_new", liveSQL, sp.roomID)
			if err != nil {
				t.Fatalf("explain live SQL (%s, %s): %v", sp.roomID, mode, err)
			}
			if int(resNew.Envelope.Plan.ActualRows) != 1 {
				t.Fatalf("explain (%s, %s) actual rows = %.0f, want 1", sp.roomID, mode, resNew.Envelope.Plan.ActualRows)
			}

			// Verify actual prepared plan cache mode used by PostgreSQL.
			if mode == "force_generic_plan" {
				if resNew.GenericPlans != 1 || resNew.CustomPlans != 0 {
					t.Fatalf("expected generic plan execution (%s, %s): generic=%d custom=%d",
						sp.roomID, mode, resNew.GenericPlans, resNew.CustomPlans)
				}
				if !strings.Contains(resNew.RawJSON, "$1") {
					t.Fatalf("generic plan JSON missing $1 parameter placeholder (%s, %s):\n%s",
						sp.roomID, mode, resNew.RawJSON)
				}
				if strings.Contains(resNew.RawJSON, sp.roomID) {
					t.Fatalf("generic plan JSON folded literal room_id (%s, %s):\n%s",
						sp.roomID, mode, resNew.RawJSON)
				}
			} else if resNew.CustomPlans != 1 || resNew.GenericPlans != 0 {
				t.Fatalf("expected custom plan execution (%s, %s): generic=%d custom=%d",
					sp.roomID, mode, resNew.GenericPlans, resNew.CustomPlans)
			}

			// Assert ZERO Seq Scan on large transactional tables.
			for _, rel := range []string{"messages", "agent_local_run_inputs", "agent_runtime_inputs"} {
				if seqScans := findQuietWakeSeqScans(resNew.Envelope.Plan, rel); len(seqScans) > 0 {
					t.Fatalf("unexpected Seq Scan on %s (%s, %s): %v\nplan=%s",
						rel, sp.roomID, mode, seqScans, resNew.RawJSON)
				}
			}

			// Assert outer query uses a Backward Index Scan on messages_room_created_idx
			// and NO SubPlan/InitPlan performs a Bitmap/Seq scan over messages.
			if !hasNodeMatching(resNew.Envelope.Plan, func(n quietWakePlanNode) bool {
				return n.NodeType == "Index Scan" &&
					n.ScanDirection == "Backward" &&
					n.RelationName == "messages" &&
					n.IndexName == "messages_room_created_idx"
			}) {
				t.Fatalf("expected Backward Index Scan on messages_room_created_idx (%s, %s)\nplan=%s",
					sp.roomID, mode, resNew.RawJSON)
			}
			if badSubplanScans := findSubplanNodes(resNew.Envelope.Plan, false, func(n quietWakePlanNode) bool {
				return n.RelationName == "messages" && (n.NodeType == "Bitmap Heap Scan" || n.NodeType == "Seq Scan")
			}); len(badSubplanScans) > 0 {
				t.Fatalf("regression: SubPlan/InitPlan scanned messages room history (%s, %s): %v\nplan=%s",
					sp.roomID, mode, badSubplanScans, resNew.RawJSON)
			}

			if sp.expectCTEUnused {
				if loops, ok := findCTELoops(resNew.Envelope.Plan, "CTE delivered_wakes"); ok && loops != 0 {
					t.Fatalf("expected CTE delivered_wakes to stay unexecuted on %s (%s), got loops=%.0f",
						sp.roomID, mode, loops)
				}
			}

			newBuf := resNew.Envelope.Plan.SharedHitBlks + resNew.Envelope.Plan.SharedReadBlks
			newVisits := collectQuietWakeRowVisitStats(resNew.Envelope.Plan)
			if newBuf > sp.maxBuffers {
				t.Fatalf("shared buffers exceeded budget (%s, %s): %d > %d\nplan=%s",
					sp.roomID, mode, newBuf, sp.maxBuffers, resNew.RawJSON)
			}
			if newVisits.TotalVisits > sp.maxTotalVisits {
				t.Fatalf("total row visits exceeded budget (%s, %s): %.0f > %.0f (max node %.0f on %s)\nplan=%s",
					sp.roomID, mode, newVisits.TotalVisits, sp.maxTotalVisits,
					newVisits.MaxNodeVisits, newVisits.MaxNodeLabel, resNew.RawJSON)
			}

			// Measure BEFORE vs AFTER across 5 alternating runs (after 1 warmup)
			// and verify deterministic buffer reduction without wall-clock flakes.
			if _, err := explainPreparedRoomJSON(ctx, conn, mode, "qw_cmp_old", legacyGetRoomLastConversationAtSQL, sp.roomID); err != nil {
				t.Fatalf("warmup old (%s, %s): %v", sp.roomID, mode, err)
			}
			if _, err := explainPreparedRoomJSON(ctx, conn, mode, "qw_cmp_new", liveSQL, sp.roomID); err != nil {
				t.Fatalf("warmup new (%s, %s): %v", sp.roomID, mode, err)
			}

			var oldMs, newMs []float64
			var lastOld, lastNew quietWakeExplainEnvelope
			for range 5 {
				ro, err := explainPreparedRoomJSON(ctx, conn, mode, "qw_cmp_old", legacyGetRoomLastConversationAtSQL, sp.roomID)
				if err != nil {
					t.Fatalf("cmp old (%s, %s): %v", sp.roomID, mode, err)
				}
				rn, err := explainPreparedRoomJSON(ctx, conn, mode, "qw_cmp_new", liveSQL, sp.roomID)
				if err != nil {
					t.Fatalf("cmp new (%s, %s): %v", sp.roomID, mode, err)
				}
				oldMs = append(oldMs, ro.Envelope.ExecutionTime)
				newMs = append(newMs, rn.Envelope.ExecutionTime)
				lastOld = ro.Envelope
				lastNew = rn.Envelope
			}
			slices.Sort(oldMs)
			slices.Sort(newMs)
			oldMed := oldMs[len(oldMs)/2]
			newMed := newMs[len(newMs)/2]
			oldBuf := lastOld.Plan.SharedHitBlks + lastOld.Plan.SharedReadBlks
			afterBuf := max(int64(1), lastNew.Plan.SharedHitBlks+lastNew.Plan.SharedReadBlks)
			oldVisits := collectQuietWakeRowVisitStats(lastOld.Plan).TotalVisits
			afterVisits := collectQuietWakeRowVisitStats(lastNew.Plan).TotalVisits
			bufRatio := float64(oldBuf) / float64(afterBuf)

			t.Logf("room=%-24s mode=%-18s | BEFORE med=%8.3fms (%.3f..%.3f) buf=%6d visits=%7.0f | AFTER med=%6.3fms (%.3f..%.3f) buf=%5d visits=%5.0f | %.1fx latency, %.1fx buf",
				sp.roomID, mode,
				oldMed, oldMs[0], oldMs[len(oldMs)-1], oldBuf, oldVisits,
				newMed, newMs[0], newMs[len(newMs)-1], afterBuf, afterVisits,
				oldMed/max(0.001, newMed), bufRatio)

			if sp.minBufferReduction > 0 && bufRatio < sp.minBufferReduction {
				t.Fatalf("buffer reduction below floor for room=%s mode=%s: got %.1fx, want >= %.1fx (old=%d new=%d)",
					sp.roomID, mode, bufRatio, sp.minBufferReduction, oldBuf, afterBuf)
			}
		}
	}

	// Verify pgx's real extended-protocol prepared statement transitions to a
	// generic plan on a single connection after 6 executions under default auto
	// plan_cache_mode and continues to match the legacy oracle.
	if _, err := conn.Exec(ctx, "SET plan_cache_mode = auto", pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatalf("reset plan_cache_mode=auto: %v", err)
	}
	connQueries := store.New(conn)
	for _, roomID := range []string{
		"room_small",
		"room_long_human_tip",
		"room_long_agent_tip",
		"room_filtered_tail_50",
		"room_empty",
		"room_long_human_tip",
		"room_long_agent_tip",
	} {
		got, err := connQueries.GetRoomLastConversationAt(ctx, roomID)
		if err != nil {
			t.Fatalf("pgx extended auto query %s: %v", roomID, err)
		}
		if !got.Valid {
			t.Fatalf("pgx extended auto query %s returned NULL timestamptz", roomID)
		}
	}
	var pgxGenericPlans, pgxCustomPlans int64
	if err := conn.QueryRow(ctx, `
		SELECT COALESCE(sum(generic_plans), 0), COALESCE(sum(custom_plans), 0)
		FROM pg_prepared_statements
		WHERE statement LIKE '%GetRoomLastConversationAt%'
	`, pgx.QueryExecModeSimpleProtocol).Scan(&pgxGenericPlans, &pgxCustomPlans); err != nil {
		t.Fatalf("inspect pgx pg_prepared_statements: %v", err)
	}
	t.Logf("pgx auto extended-protocol prepared statement stats: generic_plans=%d custom_plans=%d", pgxGenericPlans, pgxCustomPlans)
	if pgxGenericPlans < 1 {
		t.Fatalf("expected pgx prepared statement to execute generic plan after 6+ calls, got generic_plans=%d custom_plans=%d",
			pgxGenericPlans, pgxCustomPlans)
	}
}

func BenchmarkGetRoomLastConversationAtPostgres(b *testing.B) {
	pool := setupIsolatedQuietWakePool(b, "quiet_wake_bench")
	ctx := b.Context()

	if _, err := pool.Exec(ctx, quietWakeBenchSeedSQL); err != nil {
		b.Fatalf("seed benchmark dataset: %v", err)
	}
	if _, err := pool.Exec(ctx, "VACUUM ANALYZE"); err != nil {
		b.Fatalf("VACUUM ANALYZE: %v", err)
	}

	capture := &sqlCaptureDB{pool: pool}
	capturedQueries := store.New(capture)
	if _, err := capturedQueries.GetRoomLastConversationAt(ctx, "room_long_human_tip"); err != nil {
		b.Fatalf("capture live SQL: %v", err)
	}
	liveSQL := capture.lastSQL

	rooms := []string{
		"room_small",
		"room_long_human_tip",
		"room_long_agent_tip",
		"room_filtered_tail_50",
		"room_filtered_tail_worst",
		"room_empty",
		"room_all_excluded_worst",
	}
	modes := []string{"force_custom_plan", "force_generic_plan"}
	variants := []struct {
		name string
		sql  string
	}{
		{name: "legacy", sql: legacyGetRoomLastConversationAtSQL},
		{name: "optimized", sql: liveSQL},
	}

	for _, mode := range modes {
		for _, roomID := range rooms {
			for _, v := range variants {
				b.Run(fmt.Sprintf("%s/%s/%s", mode, roomID, v.name), func(b *testing.B) {
					conn, err := pool.Acquire(ctx)
					if err != nil {
						b.Fatalf("acquire conn: %v", err)
					}
					defer func() {
						_, _ = conn.Exec(ctx, "SET plan_cache_mode = default", pgx.QueryExecModeSimpleProtocol)
						conn.Release()
					}()

					if _, err := conn.Exec(ctx, "SET plan_cache_mode = "+mode, pgx.QueryExecModeSimpleProtocol); err != nil {
						b.Fatalf("set plan_cache_mode=%s: %v", mode, err)
					}
					const stmtName = "qw_go_bench_stmt"
					if _, err := conn.Exec(ctx, fmt.Sprintf("PREPARE %s(text) AS %s", stmtName, v.sql), pgx.QueryExecModeSimpleProtocol); err != nil {
						b.Fatalf("prepare: %v", err)
					}
					defer func() {
						_, _ = conn.Exec(ctx, "DEALLOCATE "+stmtName, pgx.QueryExecModeSimpleProtocol)
					}()

					execSQL := fmt.Sprintf("EXECUTE %s(%s)", stmtName, quoteLiteral(roomID))
					var ts pgtype.Timestamptz
					// Warmup
					if err := conn.QueryRow(ctx, execSQL, pgx.QueryExecModeSimpleProtocol).Scan(&ts); err != nil {
						b.Fatalf("warmup execute: %v", err)
					}

					b.ResetTimer()
					for range b.N {
						if err := conn.QueryRow(ctx, execSQL, pgx.QueryExecModeSimpleProtocol).Scan(&ts); err != nil {
							b.Fatalf("execute: %v", err)
						}
					}
				})
			}
		}
	}
}
