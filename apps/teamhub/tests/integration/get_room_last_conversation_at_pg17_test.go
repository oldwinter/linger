package integration_test

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// legacyGetRoomLastConversationAtSQL preserves the pre-optimization query
// verbatim as a differential oracle for semantic parity and PG17 structural
// plan/buffer regression verification.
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

func quietWakeQuoteLiteral(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}

func quietWakeTimestamptzEqual(a, b pgtype.Timestamptz) bool {
	if a.Valid != b.Valid || a.InfinityModifier != b.InfinityModifier {
		return false
	}
	if !a.Valid || a.InfinityModifier != pgtype.Finite {
		return true
	}
	return a.Time.Equal(b.Time)
}

func quietWakeFormatTimestamptz(ts pgtype.Timestamptz) string {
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

func quietWakeOpenIsolatedPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	// Plain Go development tests may run offline. Once a database runner is
	// selected, losing its URL must fail before requireTestDatabase can skip.
	if testControlDatabaseURL() == "" && (os.Getenv("TEAMHUB_TEST_DATABASE") == "isolated" ||
		os.Getenv("TEAMHUB_TEST_RUN_TOKEN") != "" || os.Getenv("TEAMHUB_ALLOW_EXTERNAL_TEST_DATABASE") == "1") {
		t.Fatal("managed quiet-wake tests require TEST_DATABASE_URL")
	}
	databaseURL := newIntegrationDatabaseWithoutSkills(t)
	pool, err := pgxpool.New(t.Context(), databaseURL)
	if err != nil {
		t.Fatalf("connect isolated integration db: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func quietWakeQueryPrepared(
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

	rows, err := conn.Query(ctx, fmt.Sprintf("EXECUTE %s(%s)", stmtName, quietWakeQuoteLiteral(roomID)), pgx.QueryExecModeSimpleProtocol)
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

type quietWakePGExplainEnvelope struct {
	Plan          quietWakePGPlanNode `json:"Plan"`
	PlanningTime  float64             `json:"Planning Time"`
	ExecutionTime float64             `json:"Execution Time"`
}

type quietWakePGPlanNode struct {
	NodeType                  string                `json:"Node Type"`
	ScanDirection             string                `json:"Scan Direction"`
	RelationName              string                `json:"Relation Name"`
	IndexName                 string                `json:"Index Name"`
	SubplanName               string                `json:"Subplan Name"`
	ActualRows                float64               `json:"Actual Rows"`
	ActualLoops               float64               `json:"Actual Loops"`
	RowsRemovedByFilter       float64               `json:"Rows Removed by Filter"`
	RowsRemovedByJoinFilter   float64               `json:"Rows Removed by Join Filter"`
	RowsRemovedByIndexRecheck float64               `json:"Rows Removed by Index Recheck"`
	SharedHitBlks             int64                 `json:"Shared Hit Blocks"`
	SharedReadBlks            int64                 `json:"Shared Read Blocks"`
	TempReadBlks              int64                 `json:"Temp Read Blocks"`
	TempWrittenBlks           int64                 `json:"Temp Written Blocks"`
	PeakMemoryUsageKB         int64                 `json:"Peak Memory Usage"`
	SortSpaceUsedKB           int64                 `json:"Sort Space Used"`
	SortSpaceType             string                `json:"Sort Space Type"`
	Plans                     []quietWakePGPlanNode `json:"Plans"`
}

type quietWakePGExplainResult struct {
	Envelope     quietWakePGExplainEnvelope
	RawJSON      string
	GenericPlans int64
	CustomPlans  int64
}

type quietWakePGVisitStats struct {
	TotalVisits   float64
	JoinRows      float64
	MaxLoops      float64
	WakeVisits    float64
	MaxNodeVisits float64
	MaxNodeLabel  string
	// MaxNodeMemKB is the highest per-node EXPLAIN memory metric
	// (Peak Memory Usage or in-memory Sort Space Used), not whole-statement peak memory.
	MaxNodeMemKB       int64
	MaxNodeTempWritten int64
}

func quietWakeCollectPGStats(node quietWakePGPlanNode) quietWakePGVisitStats {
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
	nodeMem := node.PeakMemoryUsageKB
	if node.SortSpaceType == "Memory" && node.SortSpaceUsedKB > nodeMem {
		nodeMem = node.SortSpaceUsedKB
	}
	stats := quietWakePGVisitStats{
		TotalVisits:        nodeVisits,
		MaxLoops:           node.ActualLoops,
		MaxNodeVisits:      nodeVisits,
		MaxNodeLabel:       label,
		MaxNodeMemKB:       nodeMem,
		MaxNodeTempWritten: node.TempWrittenBlks,
	}
	if node.NodeType == "Nested Loop" || strings.HasSuffix(node.NodeType, " Join") {
		stats.JoinRows = node.ActualRows * node.ActualLoops
	}
	if node.RelationName == "proactive_pending_wakes" {
		stats.WakeVisits = nodeVisits
	}
	for _, child := range node.Plans {
		cs := quietWakeCollectPGStats(child)
		stats.TotalVisits += cs.TotalVisits
		stats.JoinRows += cs.JoinRows
		stats.MaxLoops = max(stats.MaxLoops, cs.MaxLoops)
		stats.WakeVisits += cs.WakeVisits
		if cs.MaxNodeVisits > stats.MaxNodeVisits {
			stats.MaxNodeVisits = cs.MaxNodeVisits
			stats.MaxNodeLabel = cs.MaxNodeLabel
		}
		if cs.MaxNodeMemKB > stats.MaxNodeMemKB {
			stats.MaxNodeMemKB = cs.MaxNodeMemKB
		}
		if cs.MaxNodeTempWritten > stats.MaxNodeTempWritten {
			stats.MaxNodeTempWritten = cs.MaxNodeTempWritten
		}
	}
	return stats
}

func quietWakeFindPGSeqScans(node quietWakePGPlanNode, relation string, executedOnly bool) []string {
	var hits []string
	if node.NodeType == "Seq Scan" && node.RelationName == relation && (!executedOnly || node.ActualLoops > 0) {
		label := node.NodeType + " on " + node.RelationName
		if node.SubplanName != "" {
			label += " (" + node.SubplanName + ")"
		}
		hits = append(hits, label)
	}
	for _, child := range node.Plans {
		hits = append(hits, quietWakeFindPGSeqScans(child, relation, executedOnly)...)
	}
	return hits
}

func quietWakeFindPGSubplanNodes(node quietWakePGPlanNode, inSubplan bool, pred func(quietWakePGPlanNode) bool) []string {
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
		hits = append(hits, quietWakeFindPGSubplanNodes(child, underSub, pred)...)
	}
	return hits
}

func quietWakeFindPGCTELoops(node quietWakePGPlanNode, cteSubplanName string) (float64, bool) {
	if node.SubplanName == cteSubplanName {
		return node.ActualLoops, true
	}
	for _, child := range node.Plans {
		if loops, ok := quietWakeFindPGCTELoops(child, cteSubplanName); ok {
			return loops, true
		}
	}
	return 0, false
}

func quietWakeExplainPreparedJSON(
	ctx context.Context,
	conn *pgxpool.Conn,
	planCacheMode string,
	stmtName string,
	querySQL string,
	roomID string,
) (quietWakePGExplainResult, error) {
	if _, err := conn.Exec(ctx, "SET plan_cache_mode = "+planCacheMode, pgx.QueryExecModeSimpleProtocol); err != nil {
		return quietWakePGExplainResult{}, fmt.Errorf("set plan_cache_mode=%s: %w", planCacheMode, err)
	}
	if _, err := conn.Exec(ctx, fmt.Sprintf("PREPARE %s(text) AS %s", stmtName, querySQL), pgx.QueryExecModeSimpleProtocol); err != nil {
		return quietWakePGExplainResult{}, fmt.Errorf("prepare %s: %w", stmtName, err)
	}
	defer func() {
		_, _ = conn.Exec(ctx, "DEALLOCATE "+stmtName, pgx.QueryExecModeSimpleProtocol)
	}()

	var raw []byte
	execSQL := fmt.Sprintf("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE %s(%s)",
		stmtName, quietWakeQuoteLiteral(roomID))
	if err := conn.QueryRow(ctx, execSQL, pgx.QueryExecModeSimpleProtocol).Scan(&raw); err != nil {
		return quietWakePGExplainResult{}, fmt.Errorf("explain %s (%s): %w", stmtName, planCacheMode, err)
	}
	var envelopes []quietWakePGExplainEnvelope
	if err := json.Unmarshal(raw, &envelopes); err != nil {
		return quietWakePGExplainResult{}, fmt.Errorf("unmarshal explain json: %w", err)
	}
	if len(envelopes) == 0 {
		return quietWakePGExplainResult{}, fmt.Errorf("empty explain json")
	}

	var genericPlans, customPlans int64
	statsSQL := fmt.Sprintf("SELECT generic_plans, custom_plans FROM pg_prepared_statements WHERE name = %s", quietWakeQuoteLiteral(stmtName))
	if err := conn.QueryRow(ctx, statsSQL, pgx.QueryExecModeSimpleProtocol).Scan(&genericPlans, &customPlans); err != nil {
		return quietWakePGExplainResult{}, fmt.Errorf("query pg_prepared_statements for %s: %w", stmtName, err)
	}

	return quietWakePGExplainResult{
		Envelope:     envelopes[0],
		RawJSON:      string(raw),
		GenericPlans: genericPlans,
		CustomPlans:  customPlans,
	}, nil
}

// TestGetRoomLastConversationAtParityPostgres proves row-for-row semantic
// equivalence against the legacy GetRoomLastConversationAt query across 48
// edge-case rooms (empty/nonexistent single-row -infinity, wake attribution,
// 0/sparse/dense delivered wakes, direct source and head/tail/missing array
// human refs of length 8/9/40/120/2000, duplicates and non-strings, human steer
// <= boundaries, multi-reply monotonicity, cross-room isolation, split nested
// vs scalar JSONB containment, special characters, duplicate wakes, identical
// timestamps, and Stage 1 LIMIT 32 fallback) in store.Queries,
// force_custom_plan, and force_generic_plan modes.
func TestGetRoomLastConversationAtParityPostgres(t *testing.T) {
	allowParallelIntegrationTest(t)
	pool := quietWakeOpenIsolatedPool(t)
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
  ('rm_empty',                        'tenant_a', 'Empty', 'actor_human_a'),
  ('rm_only_nonconv',                 'tenant_a', 'Only Non-Conversation', 'actor_human_a'),
  ('rm_all_excluded',                 'tenant_a', 'All Excluded', 'actor_human_a'),
  ('rm_human_in_wake_run',            'tenant_a', 'Human In Wake Run', 'actor_human_a'),
  ('rm_null_run_agent',               'tenant_a', 'Null Run Agent', 'actor_human_a'),
  ('rm_ordinary_run_agent',           'tenant_a', 'Ordinary Run Agent', 'actor_human_a'),
  ('rm_wake_direct_excluded',         'tenant_a', 'Wake Direct Excluded', 'actor_human_a'),
  ('rm_wake_array_excluded',          'tenant_a', 'Wake Array Excluded', 'actor_human_a'),
  ('rm_wake_undelivered',             'tenant_a', 'Wake Undelivered', 'actor_human_a'),
  ('rm_wake_null_msg_id',             'tenant_a', 'Wake Null Msg ID', 'actor_human_a'),
  ('rm_wake_other_agent',             'tenant_a', 'Wake Other Agent', 'actor_human_a'),
  ('rm_wake_cross_room_src',          'tenant_a', 'Wake Cross Room Src', 'actor_human_a'),
  ('rm_wake_cross_room_dst',          'tenant_a', 'Wake Cross Room Dst', 'actor_human_a'),
  ('rm_wake_steered_only',            'tenant_a', 'Wake Steered Only', 'actor_human_a'),
  ('rm_wake_human_steer_before',      'tenant_a', 'Wake Human Steer Before', 'actor_human_a'),
  ('rm_wake_human_steer_equal',       'tenant_a', 'Wake Human Steer Equal', 'actor_human_a'),
  ('rm_wake_human_steer_after',       'tenant_a', 'Wake Human Steer After', 'actor_human_a'),
  ('rm_wake_human_steer_direct',      'tenant_a', 'Wake Human Steer Direct', 'actor_human_a'),
  ('rm_wake_nonconv_steer',           'tenant_a', 'Wake Nonconv Steer', 'actor_human_a'),
  ('rm_wake_other_room_human',        'tenant_a', 'Wake Other Room Human', 'actor_human_a'),
  ('rm_wake_mixed_initial',           'tenant_a', 'Wake Mixed Initial', 'actor_human_a'),
  ('rm_wake_weird_jsonb_nested',      'tenant_a', 'Wake Weird JSONB Nested', 'actor_human_a'),
  ('rm_wake_weird_jsonb_scalar',      'tenant_a', 'Wake Weird JSONB Scalar', 'actor_human_a'),
  ('rm_wake_weird_jsonb_human_steer', 'tenant_a', 'Wake Weird JSONB Human Steer', 'actor_human_a'),
  ('rm_wake_special_chars_dup',       'tenant_a', 'Wake Special Chars & Dup', 'actor_human_a'),
  ('rm_tie_excl_hi_qual_lo',          'tenant_a', 'Tie Excl Hi Qual Lo', 'actor_human_a'),
  ('rm_tie_qual_hi_excl_lo',          'tenant_a', 'Tie Qual Hi Excl Lo', 'actor_human_a'),
  ('rm_tie_both_excl',                'tenant_a', 'Tie Both Excl', 'actor_human_a'),
  ('rm_tie_nonconv_hi_qual_lo',       'tenant_a', 'Tie Nonconv Hi Qual Lo', 'actor_human_a'),
  ('rm_multi_reply_partial_steer',    'tenant_a', 'Multi Reply Partial Steer', 'actor_human_a'),
  ('rm_multi_reply_late_steer',       'tenant_a', 'Multi Reply Late Steer', 'actor_human_a'),
  ('rm_p1_parity_120_refs',           'tenant_a', 'P1 Parity 120 Refs x 12', 'actor_human_a'),
  ('rm_p1_parity_zero_wake_array',    'tenant_a', 'P1 Parity Zero Wake Array', 'actor_human_a'),
  ('rm_sparse_deliv_direct_human',    'tenant_a', 'Sparse Deliv Direct Human', 'actor_human_a'),
  ('rm_sparse_deliv_excluded',        'tenant_a', 'Sparse Deliv Excluded', 'actor_human_a'),
  ('rm_arr_human_tail_8refs',         'tenant_a', 'Arr Human Tail 8 Refs', 'actor_human_a'),
  ('rm_arr_human_tail_9refs',         'tenant_a', 'Arr Human Tail 9 Refs', 'actor_human_a'),
  ('rm_arr_human_tail_40refs',        'tenant_a', 'Arr Human Tail 40 Refs', 'actor_human_a'),
  ('rm_arr_human_head_9refs',         'tenant_a', 'Arr Human Head 9 Refs', 'actor_human_a'),
  ('rm_arr_human_missing_9refs',      'tenant_a', 'Arr Human Missing 9 Refs', 'actor_human_a'),
  ('rm_arr_human_missing_40refs',     'tenant_a', 'Arr Human Missing 40 Refs', 'actor_human_a'),
  ('rm_arr_dup_nonstr_tail_human',    'tenant_a', 'Arr Dup NonStr Tail Human', 'actor_human_a'),
  ('rm_arr_dup_nonstr_missing_human', 'tenant_a', 'Arr Dup NonStr Missing Human', 'actor_human_a'),
  ('rm_arr_cross_room_human_9refs',   'tenant_a', 'Arr Cross Room Human 9 Refs', 'actor_human_a'),
  ('rm_arr_9refs_steer_equal',        'tenant_a', 'Arr 9 Refs Steer Equal', 'actor_human_a'),
  ('rm_arr_9refs_steer_after',        'tenant_a', 'Arr 9 Refs Steer After', 'actor_human_a'),
  ('rm_multi_reply_9refs_tail_steer', 'tenant_a', 'Multi Reply 9 Refs Tail Steer', 'actor_human_a'),
  ('rm_over32_rt_above_9refs_human',  'tenant_a', 'Over 32 RT Above 9 Refs Human', 'actor_human_a');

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

INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id) VALUES
  ('run_all_ex_1',       'ctx_rm_all_excluded',                 'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_all_excluded'),
  ('run_all_ex_2',       'ctx_rm_all_excluded',                 'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:02:00+00', '2026-12-20 10:03:00+00', '2026-12-20 10:02:00+00', '2026-12-20 10:03:00+00', 1, 'rm_all_excluded'),
  ('run_human_in_wake',  'ctx_rm_human_in_wake_run',            'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_human_in_wake_run'),
  ('run_ordinary',       'ctx_rm_ordinary_run_agent',           'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_ordinary_run_agent'),
  ('run_wake_direct',    'ctx_rm_wake_direct_excluded',         'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_direct_excluded'),
  ('run_wake_array',     'ctx_rm_wake_array_excluded',          'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_array_excluded'),
  ('run_wake_undeliv',   'ctx_rm_wake_undelivered',             'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_undelivered'),
  ('run_wake_nullmsg',   'ctx_rm_wake_null_msg_id',             'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_null_msg_id'),
  ('run_wake_other_ag',  'ctx_a2_rm_wake_other_agent',          'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_other_agent'),
  ('run_wake_cross_rm',  'ctx_rm_wake_cross_room_dst',          'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_cross_room_dst'),
  ('run_wake_steer',     'ctx_rm_wake_steered_only',            'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_steered_only'),
  ('run_steer_before',   'ctx_rm_wake_human_steer_before',      'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_human_steer_before'),
  ('run_steer_equal',    'ctx_rm_wake_human_steer_equal',       'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_human_steer_equal'),
  ('run_steer_after',    'ctx_rm_wake_human_steer_after',       'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_human_steer_after'),
  ('run_steer_direct',   'ctx_rm_wake_human_steer_direct',      'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_human_steer_direct'),
  ('run_nonconv_steer',  'ctx_rm_wake_nonconv_steer',           'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_nonconv_steer'),
  ('run_other_rm_human', 'ctx_rm_wake_other_room_human',        'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_other_room_human'),
  ('run_mixed_initial',  'ctx_rm_wake_mixed_initial',           'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_mixed_initial'),
  ('run_weird_nested',   'ctx_rm_wake_weird_jsonb_nested',      'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_weird_jsonb_nested'),
  ('run_weird_scalar',   'ctx_rm_wake_weird_jsonb_scalar',      'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:02:00+00', '2026-12-20 10:03:00+00', '2026-12-20 10:02:00+00', '2026-12-20 10:03:00+00', 1, 'rm_wake_weird_jsonb_scalar'),
  ('run_weird_hsteer',   'ctx_rm_wake_weird_jsonb_human_steer', 'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_weird_jsonb_human_steer'),
  ('run_special_dup',    'ctx_rm_wake_special_chars_dup',       'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_wake_special_chars_dup'),
  ('run_tie_1',          'ctx_rm_tie_excl_hi_qual_lo',          'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_tie_excl_hi_qual_lo'),
  ('run_tie_2',          'ctx_rm_tie_qual_hi_excl_lo',          'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_tie_qual_hi_excl_lo'),
  ('run_tie_3a',         'ctx_rm_tie_both_excl',                'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_tie_both_excl'),
  ('run_tie_3b',         'ctx_rm_tie_both_excl',                'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_tie_both_excl'),
  ('run_multi_partial',  'ctx_rm_multi_reply_partial_steer',    'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:30:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:30:00+00', 1, 'rm_multi_reply_partial_steer'),
  ('run_multi_late',     'ctx_rm_multi_reply_late_steer',       'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:30:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:30:00+00', 1, 'rm_multi_reply_late_steer'),
  ('run_p1_par_120',     'ctx_rm_p1_parity_120_refs',           'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_p1_parity_120_refs'),
  ('run_p1_par_0w',      'ctx_rm_p1_parity_zero_wake_array',    'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_p1_parity_zero_wake_array'),
  ('run_sp_dir_h',       'ctx_rm_sparse_deliv_direct_human',    'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_sparse_deliv_direct_human'),
  ('run_sp_excl',        'ctx_rm_sparse_deliv_excluded',        'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_sparse_deliv_excluded'),
  ('run_arr_t8',         'ctx_rm_arr_human_tail_8refs',         'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_arr_human_tail_8refs'),
  ('run_arr_t9',         'ctx_rm_arr_human_tail_9refs',         'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_arr_human_tail_9refs'),
  ('run_arr_t40',        'ctx_rm_arr_human_tail_40refs',        'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_arr_human_tail_40refs'),
  ('run_arr_h9',         'ctx_rm_arr_human_head_9refs',         'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_arr_human_head_9refs'),
  ('run_arr_m9',         'ctx_rm_arr_human_missing_9refs',      'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_arr_human_missing_9refs'),
  ('run_arr_m40',        'ctx_rm_arr_human_missing_40refs',     'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_arr_human_missing_40refs'),
  ('run_arr_dup_h',      'ctx_rm_arr_dup_nonstr_tail_human',    'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_arr_dup_nonstr_tail_human'),
  ('run_arr_dup_m',      'ctx_rm_arr_dup_nonstr_missing_human', 'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_arr_dup_nonstr_missing_human'),
  ('run_arr_xrm9',       'ctx_rm_arr_cross_room_human_9refs',   'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_arr_cross_room_human_9refs'),
  ('run_arr_seq',        'ctx_rm_arr_9refs_steer_equal',        'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_arr_9refs_steer_equal'),
  ('run_arr_saft',       'ctx_rm_arr_9refs_steer_after',        'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'rm_arr_9refs_steer_after'),
  ('run_mr_9t',          'ctx_rm_multi_reply_9refs_tail_steer', 'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:45:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:45:00+00', 1, 'rm_multi_reply_9refs_tail_steer'),
  ('run_over32_9h',      'ctx_rm_over32_rt_above_9refs_human',  'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:45:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:45:00+00', 1, 'rm_over32_rt_above_9refs_human');

-- 1) rm_only_nonconv -> -infinity
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, notice, created_at) VALUES
  ('msg_nc_1', 'tenant_a', 'rm_only_nonconv', 'actor_human_a', 'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:01:00+00'),
  ('msg_nc_2', 'tenant_a', 'rm_only_nonconv', 'actor_agent_a1', 'term', '[{"type":"text","content":"term"}]'::jsonb, 'task_terminal_notice', NULL, '2026-12-20 10:02:00+00'),
  ('msg_nc_3', 'tenant_a', 'rm_only_nonconv', 'actor_human_a', 'notice', '[{"type":"text","content":"notice"}]'::jsonb, 'room_notice', '{"type":"agent_created"}'::jsonb, '2026-12-20 10:03:00+00');

-- 2) rm_all_excluded -> -infinity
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

-- 3) rm_human_in_wake_run
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_hw_w', 'tenant_a', 'rm_human_in_wake_run', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_hw_h', 'tenant_a', 'rm_human_in_wake_run', 'actor_human_a', 'got it', '[{"type":"text","content":"got it"}]'::jsonb, 'conversation', 'run_human_in_wake', '2026-12-20 10:05:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_hw', 'tenant_a', 'rm_human_in_wake_run', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', 'msg_hw_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_human_in_wake_run', 'inp_hw', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_hw_w', 'handled', 'run_human_in_wake');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_human_in_wake', 'ctx_rm_human_in_wake_run', 'inp_hw', 'initial', 0, '2026-12-20 10:00:00+00');

-- 4) rm_null_run_agent
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_nr_h', 'tenant_a', 'rm_null_run_agent', 'actor_human_a', 'hi', '[{"type":"text","content":"hi"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:00:00+00'),
  ('msg_nr_a', 'tenant_a', 'rm_null_run_agent', 'actor_agent_a1', 'reply', '[{"type":"text","content":"reply"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:06:00+00');

-- 5) rm_ordinary_run_agent
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_ord_h', 'tenant_a', 'rm_ordinary_run_agent', 'actor_human_a', 'q', '[{"type":"text","content":"q"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:00:00+00'),
  ('msg_ord_a', 'tenant_a', 'rm_ordinary_run_agent', 'actor_agent_a1', 'ans', '[{"type":"text","content":"ans"}]'::jsonb, 'conversation', 'run_ordinary', '2026-12-20 10:07:00+00');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_ordinary_run_agent', 'inp_ord', 1, '{"invocationMessageIds":["msg_ord_h"]}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_ord_h', 'handled', 'run_ordinary');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_ordinary', 'ctx_rm_ordinary_run_agent', 'inp_ord', 'initial', 0, '2026-12-20 10:00:00+00');

-- 6) rm_wake_direct_excluded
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

-- 7) rm_wake_array_excluded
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

-- 8) rm_wake_undelivered
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_wu_w', 'tenant_a', 'rm_wake_undelivered', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_wu_a', 'tenant_a', 'rm_wake_undelivered', 'actor_agent_a1', 'ans', '[{"type":"text","content":"ans"}]'::jsonb, 'conversation', 'run_wake_undeliv', '2026-12-20 10:10:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_wu', 'tenant_a', 'rm_wake_undelivered', 'actor_human_a', 'actor_agent_a1', 'w', 'review', NULL, 'msg_wu_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_wake_undelivered', 'inp_wu', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_wu_w', 'handled', 'run_wake_undeliv');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_wake_undeliv', 'ctx_rm_wake_undelivered', 'inp_wu', 'initial', 0, '2026-12-20 10:00:00+00');

-- 9) rm_wake_null_msg_id
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_wn_a', 'tenant_a', 'rm_wake_null_msg_id', 'actor_agent_a1', 'ans', '[{"type":"text","content":"ans"}]'::jsonb, 'conversation', 'run_wake_nullmsg', '2026-12-20 10:11:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_wn', 'tenant_a', 'rm_wake_null_msg_id', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', NULL);
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_wake_null_msg_id', 'inp_wn', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_wake_nullmsg');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_wake_nullmsg', 'ctx_rm_wake_null_msg_id', 'inp_wn', 'initial', 0, '2026-12-20 10:00:00+00');

-- 10) rm_wake_other_agent
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_woa_w', 'tenant_a', 'rm_wake_other_agent', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_woa_a', 'tenant_a', 'rm_wake_other_agent', 'actor_agent_a2', 'a2 ans', '[{"type":"text","content":"a2 ans"}]'::jsonb, 'conversation', 'run_wake_other_ag', '2026-12-20 10:12:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_woa', 'tenant_a', 'rm_wake_other_agent', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', 'msg_woa_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_a2_rm_wake_other_agent', 'inp_woa', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_woa_w', 'handled', 'run_wake_other_ag');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_wake_other_ag', 'ctx_a2_rm_wake_other_agent', 'inp_woa', 'initial', 0, '2026-12-20 10:00:00+00');

-- 11) rm_wake_cross_room_dst
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_wcr_w', 'tenant_a', 'rm_wake_cross_room_src', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_wcr_a', 'tenant_a', 'rm_wake_cross_room_dst', 'actor_agent_a1', 'ans', '[{"type":"text","content":"ans"}]'::jsonb, 'conversation', 'run_wake_cross_rm', '2026-12-20 10:13:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_wcr', 'tenant_a', 'rm_wake_cross_room_src', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', 'msg_wcr_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_wake_cross_room_dst', 'inp_wcr', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_wcr_w', 'handled', 'run_wake_cross_rm');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_wake_cross_rm', 'ctx_rm_wake_cross_room_dst', 'inp_wcr', 'initial', 0, '2026-12-20 10:00:00+00');

-- 12) rm_wake_steered_only
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_ws_w', 'tenant_a', 'rm_wake_steered_only', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_ws_a', 'tenant_a', 'rm_wake_steered_only', 'actor_agent_a1', 'ans', '[{"type":"text","content":"ans"}]'::jsonb, 'conversation', 'run_wake_steer', '2026-12-20 10:14:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_ws', 'tenant_a', 'rm_wake_steered_only', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', 'msg_ws_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_wake_steered_only', 'inp_ws', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_ws_w', 'handled', 'run_wake_steer');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_wake_steer', 'ctx_rm_wake_steered_only', 'inp_ws', 'steer', 0, '2026-12-20 10:00:00+00');

-- 13) rm_wake_human_steer_before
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

-- 14) rm_wake_human_steer_equal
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

-- 15) rm_wake_human_steer_after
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

-- 16) rm_wake_human_steer_direct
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

-- 17) rm_wake_nonconv_steer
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

-- 18) rm_wake_other_room_human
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

-- 19) rm_wake_mixed_initial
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

-- 20a) rm_wake_weird_jsonb_nested: asserted in its own room so 10:23 scalar cannot shadow 10:22
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('123',       'tenant_a', 'rm_wake_weird_jsonb_nested', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_wj_a1', 'tenant_a', 'rm_wake_weird_jsonb_nested', 'actor_agent_a1', 'nested', '[{"type":"text","content":"nested"}]'::jsonb, 'conversation', 'run_weird_nested', '2026-12-20 10:22:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_wj_nested', 'tenant_a', 'rm_wake_weird_jsonb_nested', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', '123');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_wake_weird_jsonb_nested', 'inp_wj_1', 1, '{"invocationMessageIds":[null,123,true,["123"],{"id":"123"}]}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_weird_nested');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_weird_nested', 'ctx_rm_wake_weird_jsonb_nested', 'inp_wj_1', 'initial', 0, '2026-12-20 10:00:00+00');

-- 20b) rm_wake_weird_jsonb_scalar: asserted in its own room at 10:23
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('124',       'tenant_a', 'rm_wake_weird_jsonb_scalar', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_wj_a2', 'tenant_a', 'rm_wake_weird_jsonb_scalar', 'actor_agent_a1', 'scalar', '[{"type":"text","content":"scalar"}]'::jsonb, 'conversation', 'run_weird_scalar', '2026-12-20 10:23:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_wj_scalar', 'tenant_a', 'rm_wake_weird_jsonb_scalar', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', '124');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_wake_weird_jsonb_scalar', 'inp_wj_2', 1, '{"invocationMessageIds":"124"}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_weird_scalar');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_weird_scalar', 'ctx_rm_wake_weird_jsonb_scalar', 'inp_wj_2', 'initial', 0, '2026-12-20 10:02:00+00');

-- 20c) rm_wake_weird_jsonb_human_steer: nested/numeric/scalar JSONB on human steer must NOT override wake exclusion
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('456',        'tenant_a', 'rm_wake_weird_jsonb_human_steer', 'actor_human_a', 'h', '[{"type":"text","content":"h"}]'::jsonb, 'conversation', NULL, '2026-12-20 09:53:00+00'),
  ('msg_wjh_w',  'tenant_a', 'rm_wake_weird_jsonb_human_steer', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_wjh_a',  'tenant_a', 'rm_wake_weird_jsonb_human_steer', 'actor_agent_a1', 'a', '[{"type":"text","content":"a"}]'::jsonb, 'conversation', 'run_weird_hsteer', '2026-12-20 10:23:30+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_wjh', 'tenant_a', 'rm_wake_weird_jsonb_human_steer', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', 'msg_wjh_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_wake_weird_jsonb_human_steer', 'inp_wjh_w', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_wjh_w', 'handled', 'run_weird_hsteer'),
  ('ctx_rm_wake_weird_jsonb_human_steer', 'inp_wjh_h', 2, '{"invocationMessageIds":[null,456,true,["456"],{"id":"456"}]}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_weird_hsteer');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_weird_hsteer', 'ctx_rm_wake_weird_jsonb_human_steer', 'inp_wjh_w', 'initial', 0, '2026-12-20 10:00:00+00'),
  ('run_weird_hsteer', 'ctx_rm_wake_weird_jsonb_human_steer', 'inp_wjh_h', 'steer', 0, '2026-12-20 10:05:00+00');

-- 21) rm_wake_special_chars_dup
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

-- 22) rm_tie_excl_hi_qual_lo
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

-- 23) rm_tie_qual_hi_excl_lo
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

-- 24) rm_tie_both_excl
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

-- 25) rm_tie_nonconv_hi_qual_lo
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_tie4_a', 'tenant_a', 'rm_tie_nonconv_hi_qual_lo', 'actor_human_a', 'qual', '[{"type":"text","content":"qual"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:33:00+00'),
  ('msg_tie4_z', 'tenant_a', 'rm_tie_nonconv_hi_qual_lo', 'actor_human_a', 'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:33:00+00');

-- 26) rm_multi_reply_partial_steer: reply 1 at 10:26 (< steer 10:27), reply 2 at 10:28 (>= steer 10:27) -> 10:28
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_mrp_h',  'tenant_a', 'rm_multi_reply_partial_steer', 'actor_human_a', 'steer', '[{"type":"text","content":"steer"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:02:00+00'),
  ('msg_mrp_w',  'tenant_a', 'rm_multi_reply_partial_steer', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_mrp_a1', 'tenant_a', 'rm_multi_reply_partial_steer', 'actor_agent_a1', 'r1', '[{"type":"text","content":"r1"}]'::jsonb, 'conversation', 'run_multi_partial', '2026-12-20 10:26:00+00'),
  ('msg_mrp_a2', 'tenant_a', 'rm_multi_reply_partial_steer', 'actor_agent_a1', 'r2', '[{"type":"text","content":"r2"}]'::jsonb, 'conversation', 'run_multi_partial', '2026-12-20 10:28:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_mrp', 'tenant_a', 'rm_multi_reply_partial_steer', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', 'msg_mrp_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_multi_reply_partial_steer', 'inp_mrp_w', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_mrp_w', 'handled', 'run_multi_partial'),
  ('ctx_rm_multi_reply_partial_steer', 'inp_mrp_h', 2, '{"invocationMessageIds":["msg_mrp_h"]}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_multi_partial');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_multi_partial', 'ctx_rm_multi_reply_partial_steer', 'inp_mrp_w', 'initial', 0, '2026-12-20 10:00:00+00'),
  ('run_multi_partial', 'ctx_rm_multi_reply_partial_steer', 'inp_mrp_h', 'steer', 0, '2026-12-20 10:27:00+00');

-- 27) rm_multi_reply_late_steer: replies at 10:26 and 10:28, steer at 10:29 -> falls back to human at 10:02
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_mrl_h',  'tenant_a', 'rm_multi_reply_late_steer', 'actor_human_a', 'late', '[{"type":"text","content":"late"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:02:00+00'),
  ('msg_mrl_w',  'tenant_a', 'rm_multi_reply_late_steer', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_mrl_a1', 'tenant_a', 'rm_multi_reply_late_steer', 'actor_agent_a1', 'r1', '[{"type":"text","content":"r1"}]'::jsonb, 'conversation', 'run_multi_late', '2026-12-20 10:26:00+00'),
  ('msg_mrl_a2', 'tenant_a', 'rm_multi_reply_late_steer', 'actor_agent_a1', 'r2', '[{"type":"text","content":"r2"}]'::jsonb, 'conversation', 'run_multi_late', '2026-12-20 10:28:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id) VALUES
  ('wake_mrl', 'tenant_a', 'rm_multi_reply_late_steer', 'actor_human_a', 'actor_agent_a1', 'w', 'review', '2026-12-20 10:00:00+00', 'msg_mrl_w');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_multi_reply_late_steer', 'inp_mrl_w', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_mrl_w', 'handled', 'run_multi_late'),
  ('ctx_rm_multi_reply_late_steer', 'inp_mrl_h', 2, '{"invocationMessageIds":["msg_mrl_h"]}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_multi_late');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_multi_late', 'ctx_rm_multi_reply_late_steer', 'inp_mrl_w', 'initial', 0, '2026-12-20 10:00:00+00'),
  ('run_multi_late', 'ctx_rm_multi_reply_late_steer', 'inp_mrl_h', 'steer', 0, '2026-12-20 10:29:00+00');

-- 28) rm_p1_parity_120_refs: 120 agent_runtime refs, source = first ID matching wake, 12 replies all excluded -> -infinity
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('msg_p1p_rt_%s', lpad(g::text, 3, '0')), 'tenant_a', 'rm_p1_parity_120_refs', 'actor_human_a',
       'rt ' || g, '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL,
       '2026-12-20 09:00:00+00'::timestamptz + (g * interval '1 second')
FROM generate_series(1, 120) g;
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id)
VALUES ('wake_p1p', 'tenant_a', 'rm_p1_parity_120_refs', 'actor_human_a', 'actor_agent_a1', 'w', 'routine', '2026-12-20 09:00:01+00', 'msg_p1p_rt_001');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
VALUES ('ctx_rm_p1_parity_120_refs', 'inp_p1p', 1,
  jsonb_build_object('invocationMessageIds', (SELECT jsonb_agg(format('msg_p1p_rt_%s', lpad(g::text, 3, '0'))) FROM generate_series(1, 120) g)),
  decode(repeat('a',64),'hex'), 'inbox', 'msg_p1p_rt_001', 'handled', 'run_p1_par_120');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
VALUES ('run_p1_par_120', 'ctx_rm_p1_parity_120_refs', 'inp_p1p', 'initial', 0, '2026-12-20 10:00:00+00');
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('msg_p1p_ans_%s', lpad(g::text, 2, '0')), 'tenant_a', 'rm_p1_parity_120_refs', 'actor_agent_a1',
       'ans ' || g, '[{"type":"text","content":"ans"}]'::jsonb, 'conversation', 'run_p1_par_120',
       '2026-12-20 10:01:00+00'::timestamptz + (g * interval '1 second')
FROM generate_series(1, 12) g;

-- 29) rm_p1_parity_zero_wake_array: 0 delivered wakes + array with 20 non-human refs -> agent reply qualifies
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('msg_p1z_rt_%s', lpad(g::text, 2, '0')), 'tenant_a', 'rm_p1_parity_zero_wake_array', 'actor_human_a',
       'rt ' || g, '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL,
       '2026-12-20 09:00:00+00'::timestamptz + (g * interval '1 second')
FROM generate_series(1, 20) g;
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
VALUES ('ctx_rm_p1_parity_zero_wake_array', 'inp_p1z', 1,
  jsonb_build_object('invocationMessageIds', (SELECT jsonb_agg(format('msg_p1z_rt_%s', lpad(g::text, 2, '0'))) FROM generate_series(1, 20) g)),
  decode(repeat('b',64),'hex'), 'inbox', 'msg_p1z_rt_01', 'handled', 'run_p1_par_0w');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
VALUES ('run_p1_par_0w', 'ctx_rm_p1_parity_zero_wake_array', 'inp_p1z', 'initial', 0, '2026-12-20 10:00:00+00');
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
VALUES ('msg_p1z_ans', 'tenant_a', 'rm_p1_parity_zero_wake_array', 'actor_agent_a1', 'ans', '[{"type":"text","content":"ans"}]'::jsonb, 'conversation', 'run_p1_par_0w', '2026-12-20 10:34:00+00');

-- 30) rm_sparse_deliv_direct_human: 500 interleaved undelivered wakes + 1 delivered wake + direct human source -> qualifies (10:35)
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_sdh_w', 'tenant_a', 'rm_sparse_deliv_direct_human', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 09:00:00+00'),
  ('msg_sdh_h', 'tenant_a', 'rm_sparse_deliv_direct_human', 'actor_human_a', 'ask', '[{"type":"text","content":"ask"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:30:00+00'),
  ('msg_sdh_a', 'tenant_a', 'rm_sparse_deliv_direct_human', 'actor_agent_a1', 'ans', '[{"type":"text","content":"ans"}]'::jsonb, 'conversation', 'run_sp_dir_h', '2026-12-20 10:35:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at)
SELECT format('wake_sdh_%s', g), 'tenant_a', 'rm_sparse_deliv_direct_human', 'actor_human_a', 'actor_agent_a1', 'w', 'routine',
       CASE WHEN g = 1 THEN '2026-12-20 09:00:00+00'::timestamptz ELSE NULL END,
       CASE WHEN g = 1 THEN 'msg_sdh_w' ELSE NULL END,
       '2026-12-20 09:00:00+00'::timestamptz + (((g * 7919) % 500) * interval '1 second')
FROM generate_series(1, 501) g;
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
VALUES ('ctx_rm_sparse_deliv_direct_human', 'inp_sdh', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_sdh_h', 'handled', 'run_sp_dir_h');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
VALUES ('run_sp_dir_h', 'ctx_rm_sparse_deliv_direct_human', 'inp_sdh', 'initial', 0, '2026-12-20 10:30:00+00');

-- 31) rm_sparse_deliv_excluded: 500 interleaved undelivered wakes + 1 delivered wake matching initial input -> excluded (09:56)
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_sde_h', 'tenant_a', 'rm_sparse_deliv_excluded', 'actor_human_a', 'old', '[{"type":"text","content":"old"}]'::jsonb, 'conversation', NULL, '2026-12-20 09:56:00+00'),
  ('msg_sde_w', 'tenant_a', 'rm_sparse_deliv_excluded', 'actor_human_a', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:00:00+00'),
  ('msg_sde_a', 'tenant_a', 'rm_sparse_deliv_excluded', 'actor_agent_a1', 'ans', '[{"type":"text","content":"ans"}]'::jsonb, 'conversation', 'run_sp_excl', '2026-12-20 10:35:30+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at)
SELECT format('wake_sde_%s', g), 'tenant_a', 'rm_sparse_deliv_excluded', 'actor_human_a', 'actor_agent_a1', 'w', 'routine',
       CASE WHEN g = 1 THEN '2026-12-20 10:00:00+00'::timestamptz ELSE NULL END,
       CASE WHEN g = 1 THEN 'msg_sde_w' ELSE NULL END,
       '2026-12-20 10:00:00+00'::timestamptz + (((g * 7919) % 500) * interval '1 second')
FROM generate_series(1, 501) g;
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
VALUES ('ctx_rm_sparse_deliv_excluded', 'inp_sde', 1, '{"invocationMessageIds":["msg_sde_w"]}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'msg_sde_w', 'handled', 'run_sp_excl');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
VALUES ('run_sp_excl', 'ctx_rm_sparse_deliv_excluded', 'inp_sde', 'initial', 0, '2026-12-20 10:00:00+00');

-- 32) rm_arr_human_tail_8refs / 9refs / 40refs (zzz_ human ID sorts alphabetically last)
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('aaa_t8_rt_%s', lpad(g::text, 2, '0')), 'tenant_a', 'rm_arr_human_tail_8refs', 'actor_human_a',
       'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 09:00:00+00'::timestamptz + (g * interval '1 second')
FROM generate_series(1, 7) g;
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('zzz_t8_human', 'tenant_a', 'rm_arr_human_tail_8refs', 'actor_human_a', 'h', '[{"type":"text","content":"h"}]'::jsonb, 'conversation', NULL, '2026-12-20 09:50:00+00'),
  ('msg_t8_ans',   'tenant_a', 'rm_arr_human_tail_8refs', 'actor_agent_a1', 'a', '[{"type":"text","content":"a"}]'::jsonb, 'conversation', 'run_arr_t8', '2026-12-20 10:36:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id)
VALUES ('wake_t8', 'tenant_a', 'rm_arr_human_tail_8refs', 'actor_human_a', 'actor_agent_a1', 'w', 'routine', '2026-12-20 09:00:01+00', 'aaa_t8_rt_01');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
VALUES ('ctx_rm_arr_human_tail_8refs', 'inp_t8', 1,
  jsonb_build_object('invocationMessageIds', (SELECT jsonb_agg(format('aaa_t8_rt_%s', lpad(g::text, 2, '0'))) FROM generate_series(1, 7) g) || jsonb_build_array('zzz_t8_human')),
  decode(repeat('a',64),'hex'), 'inbox', 'aaa_t8_rt_01', 'handled', 'run_arr_t8');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
VALUES ('run_arr_t8', 'ctx_rm_arr_human_tail_8refs', 'inp_t8', 'initial', 0, '2026-12-20 10:00:00+00');

INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('aaa_t9_rt_%s', lpad(g::text, 2, '0')), 'tenant_a', 'rm_arr_human_tail_9refs', 'actor_human_a',
       'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 09:00:00+00'::timestamptz + (g * interval '1 second')
FROM generate_series(1, 8) g;
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('zzz_t9_human', 'tenant_a', 'rm_arr_human_tail_9refs', 'actor_human_a', 'h', '[{"type":"text","content":"h"}]'::jsonb, 'conversation', NULL, '2026-12-20 09:50:00+00'),
  ('msg_t9_ans',   'tenant_a', 'rm_arr_human_tail_9refs', 'actor_agent_a1', 'a', '[{"type":"text","content":"a"}]'::jsonb, 'conversation', 'run_arr_t9', '2026-12-20 10:37:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id)
VALUES ('wake_t9', 'tenant_a', 'rm_arr_human_tail_9refs', 'actor_human_a', 'actor_agent_a1', 'w', 'routine', '2026-12-20 09:00:01+00', 'aaa_t9_rt_01');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
VALUES ('ctx_rm_arr_human_tail_9refs', 'inp_t9', 1,
  jsonb_build_object('invocationMessageIds', (SELECT jsonb_agg(format('aaa_t9_rt_%s', lpad(g::text, 2, '0'))) FROM generate_series(1, 8) g) || jsonb_build_array('zzz_t9_human')),
  decode(repeat('a',64),'hex'), 'inbox', 'aaa_t9_rt_01', 'handled', 'run_arr_t9');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
VALUES ('run_arr_t9', 'ctx_rm_arr_human_tail_9refs', 'inp_t9', 'initial', 0, '2026-12-20 10:00:00+00');

INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('aaa_t40_rt_%s', lpad(g::text, 2, '0')), 'tenant_a', 'rm_arr_human_tail_40refs', 'actor_human_a',
       'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 09:00:00+00'::timestamptz + (g * interval '1 second')
FROM generate_series(1, 39) g;
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('zzz_t40_human', 'tenant_a', 'rm_arr_human_tail_40refs', 'actor_human_a', 'h', '[{"type":"text","content":"h"}]'::jsonb, 'conversation', NULL, '2026-12-20 09:50:00+00'),
  ('msg_t40_ans',   'tenant_a', 'rm_arr_human_tail_40refs', 'actor_agent_a1', 'a', '[{"type":"text","content":"a"}]'::jsonb, 'conversation', 'run_arr_t40', '2026-12-20 10:38:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id)
VALUES ('wake_t40', 'tenant_a', 'rm_arr_human_tail_40refs', 'actor_human_a', 'actor_agent_a1', 'w', 'routine', '2026-12-20 09:00:01+00', 'aaa_t40_rt_01');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
VALUES ('ctx_rm_arr_human_tail_40refs', 'inp_t40', 1,
  jsonb_build_object('invocationMessageIds', (SELECT jsonb_agg(format('aaa_t40_rt_%s', lpad(g::text, 2, '0'))) FROM generate_series(1, 39) g) || jsonb_build_array('zzz_t40_human')),
  decode(repeat('a',64),'hex'), 'inbox', 'aaa_t40_rt_01', 'handled', 'run_arr_t40');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
VALUES ('run_arr_t40', 'ctx_rm_arr_human_tail_40refs', 'inp_t40', 'initial', 0, '2026-12-20 10:00:00+00');

-- 33) rm_arr_human_head_9refs: human ref at head of 9-ref array -> qualifies (10:39)
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('aaa_h9_rt_%s', lpad(g::text, 2, '0')), 'tenant_a', 'rm_arr_human_head_9refs', 'actor_human_a',
       'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 09:00:00+00'::timestamptz + (g * interval '1 second')
FROM generate_series(1, 8) g;
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('zzz_h9_human', 'tenant_a', 'rm_arr_human_head_9refs', 'actor_human_a', 'h', '[{"type":"text","content":"h"}]'::jsonb, 'conversation', NULL, '2026-12-20 09:50:00+00'),
  ('msg_h9_ans',   'tenant_a', 'rm_arr_human_head_9refs', 'actor_agent_a1', 'a', '[{"type":"text","content":"a"}]'::jsonb, 'conversation', 'run_arr_h9', '2026-12-20 10:39:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id)
VALUES ('wake_h9', 'tenant_a', 'rm_arr_human_head_9refs', 'actor_human_a', 'actor_agent_a1', 'w', 'routine', '2026-12-20 09:00:01+00', 'aaa_h9_rt_01');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
VALUES ('ctx_rm_arr_human_head_9refs', 'inp_h9', 1,
  jsonb_build_object('invocationMessageIds', jsonb_build_array('zzz_h9_human') || (SELECT jsonb_agg(format('aaa_h9_rt_%s', lpad(g::text, 2, '0'))) FROM generate_series(1, 8) g)),
  decode(repeat('a',64),'hex'), 'inbox', 'aaa_h9_rt_01', 'handled', 'run_arr_h9');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
VALUES ('run_arr_h9', 'ctx_rm_arr_human_head_9refs', 'inp_h9', 'initial', 0, '2026-12-20 10:00:00+00');

-- 34) rm_arr_human_missing_9refs & 40refs: no human in array -> excluded, falls back to earlier human
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('aaa_m9_rt_%s', lpad(g::text, 2, '0')), 'tenant_a', 'rm_arr_human_missing_9refs', 'actor_human_a',
       'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 09:00:00+00'::timestamptz + (g * interval '1 second')
FROM generate_series(1, 9) g;
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_m9_oldh', 'tenant_a', 'rm_arr_human_missing_9refs', 'actor_human_a', 'h', '[{"type":"text","content":"h"}]'::jsonb, 'conversation', NULL, '2026-12-20 09:57:00+00'),
  ('msg_m9_ans',  'tenant_a', 'rm_arr_human_missing_9refs', 'actor_agent_a1', 'a', '[{"type":"text","content":"a"}]'::jsonb, 'conversation', 'run_arr_m9', '2026-12-20 10:39:10+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id)
VALUES ('wake_m9', 'tenant_a', 'rm_arr_human_missing_9refs', 'actor_human_a', 'actor_agent_a1', 'w', 'routine', '2026-12-20 09:00:01+00', 'aaa_m9_rt_01');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
VALUES ('ctx_rm_arr_human_missing_9refs', 'inp_m9', 1,
  jsonb_build_object('invocationMessageIds', (SELECT jsonb_agg(format('aaa_m9_rt_%s', lpad(g::text, 2, '0'))) FROM generate_series(1, 9) g)),
  decode(repeat('a',64),'hex'), 'inbox', 'aaa_m9_rt_01', 'handled', 'run_arr_m9');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
VALUES ('run_arr_m9', 'ctx_rm_arr_human_missing_9refs', 'inp_m9', 'initial', 0, '2026-12-20 10:00:00+00');

INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('aaa_m40_rt_%s', lpad(g::text, 2, '0')), 'tenant_a', 'rm_arr_human_missing_40refs', 'actor_human_a',
       'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 09:00:00+00'::timestamptz + (g * interval '1 second')
FROM generate_series(1, 40) g;
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_m40_oldh', 'tenant_a', 'rm_arr_human_missing_40refs', 'actor_human_a', 'h', '[{"type":"text","content":"h"}]'::jsonb, 'conversation', NULL, '2026-12-20 09:58:00+00'),
  ('msg_m40_ans',  'tenant_a', 'rm_arr_human_missing_40refs', 'actor_agent_a1', 'a', '[{"type":"text","content":"a"}]'::jsonb, 'conversation', 'run_arr_m40', '2026-12-20 10:39:20+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id)
VALUES ('wake_m40', 'tenant_a', 'rm_arr_human_missing_40refs', 'actor_human_a', 'actor_agent_a1', 'w', 'routine', '2026-12-20 09:00:01+00', 'aaa_m40_rt_01');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
VALUES ('ctx_rm_arr_human_missing_40refs', 'inp_m40', 1,
  jsonb_build_object('invocationMessageIds', (SELECT jsonb_agg(format('aaa_m40_rt_%s', lpad(g::text, 2, '0'))) FROM generate_series(1, 40) g)),
  decode(repeat('a',64),'hex'), 'inbox', 'aaa_m40_rt_01', 'handled', 'run_arr_m40');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
VALUES ('run_arr_m40', 'ctx_rm_arr_human_missing_40refs', 'inp_m40', 'initial', 0, '2026-12-20 10:00:00+00');

-- 35) rm_arr_dup_nonstr_tail_human & rm_arr_dup_nonstr_missing_human
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('aaa_duph_rt',   'tenant_a', 'rm_arr_dup_nonstr_tail_human', 'actor_human_a', 'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 09:00:00+00'),
  ('zzz_duph_h',    'tenant_a', 'rm_arr_dup_nonstr_tail_human', 'actor_human_a', 'h', '[{"type":"text","content":"h"}]'::jsonb, 'conversation', NULL, '2026-12-20 09:50:00+00'),
  ('msg_duph_ans',  'tenant_a', 'rm_arr_dup_nonstr_tail_human', 'actor_agent_a1', 'a', '[{"type":"text","content":"a"}]'::jsonb, 'conversation', 'run_arr_dup_h', '2026-12-20 10:40:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id)
VALUES ('wake_duph', 'tenant_a', 'rm_arr_dup_nonstr_tail_human', 'actor_human_a', 'actor_agent_a1', 'w', 'routine', '2026-12-20 09:00:00+00', 'aaa_duph_rt');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
VALUES ('ctx_rm_arr_dup_nonstr_tail_human', 'inp_duph', 1,
  jsonb_build_object('invocationMessageIds', (SELECT jsonb_agg('aaa_duph_rt'::text) FROM generate_series(1, 20)) || '[null, 123, true, ["zzz_duph_h"], {"id":"zzz_duph_h"}, "zzz_duph_h"]'::jsonb),
  decode(repeat('a',64),'hex'), 'inbox', 'aaa_duph_rt', 'handled', 'run_arr_dup_h');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
VALUES ('run_arr_dup_h', 'ctx_rm_arr_dup_nonstr_tail_human', 'inp_duph', 'initial', 0, '2026-12-20 10:00:00+00');

INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('aaa_dupm_rt',   'tenant_a', 'rm_arr_dup_nonstr_missing_human', 'actor_human_a', 'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 09:00:00+00'),
  ('789',           'tenant_a', 'rm_arr_dup_nonstr_missing_human', 'actor_human_a', 'h', '[{"type":"text","content":"h"}]'::jsonb, 'conversation', NULL, '2026-12-20 09:59:00+00'),
  ('msg_dupm_ans',  'tenant_a', 'rm_arr_dup_nonstr_missing_human', 'actor_agent_a1', 'a', '[{"type":"text","content":"a"}]'::jsonb, 'conversation', 'run_arr_dup_m', '2026-12-20 10:40:30+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id)
VALUES ('wake_dupm', 'tenant_a', 'rm_arr_dup_nonstr_missing_human', 'actor_human_a', 'actor_agent_a1', 'w', 'routine', '2026-12-20 09:00:00+00', 'aaa_dupm_rt');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
VALUES ('ctx_rm_arr_dup_nonstr_missing_human', 'inp_dupm', 1,
  jsonb_build_object('invocationMessageIds', (SELECT jsonb_agg('aaa_dupm_rt'::text) FROM generate_series(1, 9)) || '[null, 789, true, ["789"], {"id":"789"}]'::jsonb),
  decode(repeat('a',64),'hex'), 'inbox', 'aaa_dupm_rt', 'handled', 'run_arr_dup_m');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
VALUES ('run_arr_dup_m', 'ctx_rm_arr_dup_nonstr_missing_human', 'inp_dupm', 'initial', 0, '2026-12-20 10:00:00+00');

-- 36) rm_arr_cross_room_human_9refs: trailing human ID belongs to rm_ordinary_run_agent -> must remain excluded (-infinity)
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('aaa_xrm9_rt_%s', lpad(g::text, 2, '0')), 'tenant_a', 'rm_arr_cross_room_human_9refs', 'actor_human_a',
       'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 09:00:00+00'::timestamptz + (g * interval '1 second')
FROM generate_series(1, 8) g;
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
VALUES ('msg_xrm9_ans', 'tenant_a', 'rm_arr_cross_room_human_9refs', 'actor_agent_a1', 'a', '[{"type":"text","content":"a"}]'::jsonb, 'conversation', 'run_arr_xrm9', '2026-12-20 10:40:45+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id)
VALUES ('wake_xrm9', 'tenant_a', 'rm_arr_cross_room_human_9refs', 'actor_human_a', 'actor_agent_a1', 'w', 'routine', '2026-12-20 09:00:01+00', 'aaa_xrm9_rt_01');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
VALUES ('ctx_rm_arr_cross_room_human_9refs', 'inp_xrm9', 1,
  jsonb_build_object('invocationMessageIds', (SELECT jsonb_agg(format('aaa_xrm9_rt_%s', lpad(g::text, 2, '0'))) FROM generate_series(1, 8) g) || jsonb_build_array('msg_ord_h')),
  decode(repeat('a',64),'hex'), 'inbox', 'aaa_xrm9_rt_01', 'handled', 'run_arr_xrm9');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
VALUES ('run_arr_xrm9', 'ctx_rm_arr_cross_room_human_9refs', 'inp_xrm9', 'initial', 0, '2026-12-20 10:00:00+00');

-- 37) rm_arr_9refs_steer_equal (<= boundary qualifies at 10:41) & rm_arr_9refs_steer_after (> boundary excluded -> 10:02)
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('aaa_seq_rt_%s', lpad(g::text, 2, '0')), 'tenant_a', 'rm_arr_9refs_steer_equal', 'actor_human_a',
       'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 09:00:00+00'::timestamptz + (g * interval '1 second')
FROM generate_series(1, 8) g;
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('zzz_seq_h',   'tenant_a', 'rm_arr_9refs_steer_equal', 'actor_human_a', 'h', '[{"type":"text","content":"h"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:02:00+00'),
  ('msg_seq_ans', 'tenant_a', 'rm_arr_9refs_steer_equal', 'actor_agent_a1', 'a', '[{"type":"text","content":"a"}]'::jsonb, 'conversation', 'run_arr_seq', '2026-12-20 10:41:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id)
VALUES ('wake_seq', 'tenant_a', 'rm_arr_9refs_steer_equal', 'actor_human_a', 'actor_agent_a1', 'w', 'routine', '2026-12-20 09:00:01+00', 'aaa_seq_rt_01');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_arr_9refs_steer_equal', 'inp_seq_w', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'aaa_seq_rt_01', 'handled', 'run_arr_seq'),
  ('ctx_rm_arr_9refs_steer_equal', 'inp_seq_h', 2,
    jsonb_build_object('invocationMessageIds', (SELECT jsonb_agg(format('aaa_seq_rt_%s', lpad(g::text, 2, '0'))) FROM generate_series(1, 8) g) || jsonb_build_array('zzz_seq_h')),
    decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_arr_seq');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_arr_seq', 'ctx_rm_arr_9refs_steer_equal', 'inp_seq_w', 'initial', 0, '2026-12-20 10:00:00+00'),
  ('run_arr_seq', 'ctx_rm_arr_9refs_steer_equal', 'inp_seq_h', 'steer', 0, '2026-12-20 10:41:00+00');

INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('aaa_saft_rt_%s', lpad(g::text, 2, '0')), 'tenant_a', 'rm_arr_9refs_steer_after', 'actor_human_a',
       'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 09:00:00+00'::timestamptz + (g * interval '1 second')
FROM generate_series(1, 8) g;
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('zzz_saft_h',   'tenant_a', 'rm_arr_9refs_steer_after', 'actor_human_a', 'h', '[{"type":"text","content":"h"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:02:00+00'),
  ('msg_saft_ans', 'tenant_a', 'rm_arr_9refs_steer_after', 'actor_agent_a1', 'a', '[{"type":"text","content":"a"}]'::jsonb, 'conversation', 'run_arr_saft', '2026-12-20 10:41:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id)
VALUES ('wake_saft', 'tenant_a', 'rm_arr_9refs_steer_after', 'actor_human_a', 'actor_agent_a1', 'w', 'routine', '2026-12-20 09:00:01+00', 'aaa_saft_rt_01');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_arr_9refs_steer_after', 'inp_saft_w', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'aaa_saft_rt_01', 'handled', 'run_arr_saft'),
  ('ctx_rm_arr_9refs_steer_after', 'inp_saft_h', 2,
    jsonb_build_object('invocationMessageIds', (SELECT jsonb_agg(format('aaa_saft_rt_%s', lpad(g::text, 2, '0'))) FROM generate_series(1, 8) g) || jsonb_build_array('zzz_saft_h')),
    decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_arr_saft');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_arr_saft', 'ctx_rm_arr_9refs_steer_after', 'inp_saft_w', 'initial', 0, '2026-12-20 10:00:00+00'),
  ('run_arr_saft', 'ctx_rm_arr_9refs_steer_after', 'inp_saft_h', 'steer', 0, '2026-12-20 10:41:00.000001+00');

-- 38) rm_multi_reply_9refs_tail_steer: 2 replies in same run, 9-ref steer between replies -> qualifies at 10:44
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('aaa_mr9_rt_%s', lpad(g::text, 2, '0')), 'tenant_a', 'rm_multi_reply_9refs_tail_steer', 'actor_human_a',
       'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 09:00:00+00'::timestamptz + (g * interval '1 second')
FROM generate_series(1, 8) g;
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('zzz_mr9_h',  'tenant_a', 'rm_multi_reply_9refs_tail_steer', 'actor_human_a', 'h', '[{"type":"text","content":"h"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:02:00+00'),
  ('msg_mr9_a1', 'tenant_a', 'rm_multi_reply_9refs_tail_steer', 'actor_agent_a1', 'a1', '[{"type":"text","content":"a1"}]'::jsonb, 'conversation', 'run_mr_9t', '2026-12-20 10:42:00+00'),
  ('msg_mr9_a2', 'tenant_a', 'rm_multi_reply_9refs_tail_steer', 'actor_agent_a1', 'a2', '[{"type":"text","content":"a2"}]'::jsonb, 'conversation', 'run_mr_9t', '2026-12-20 10:44:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id)
VALUES ('wake_mr9', 'tenant_a', 'rm_multi_reply_9refs_tail_steer', 'actor_human_a', 'actor_agent_a1', 'w', 'routine', '2026-12-20 09:00:01+00', 'aaa_mr9_rt_01');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_rm_multi_reply_9refs_tail_steer', 'inp_mr9_w', 1, '{}'::jsonb, decode(repeat('a',64),'hex'), 'inbox', 'aaa_mr9_rt_01', 'handled', 'run_mr_9t'),
  ('ctx_rm_multi_reply_9refs_tail_steer', 'inp_mr9_h', 2,
    jsonb_build_object('invocationMessageIds', (SELECT jsonb_agg(format('aaa_mr9_rt_%s', lpad(g::text, 2, '0'))) FROM generate_series(1, 8) g) || jsonb_build_array('zzz_mr9_h')),
    decode(repeat('a',64),'hex'), 'inbox', NULL, 'handled', 'run_mr_9t');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_mr_9t', 'ctx_rm_multi_reply_9refs_tail_steer', 'inp_mr9_w', 'initial', 0, '2026-12-20 10:00:00+00'),
  ('run_mr_9t', 'ctx_rm_multi_reply_9refs_tail_steer', 'inp_mr9_h', 'steer', 0, '2026-12-20 10:43:00+00');

-- 39) rm_over32_rt_above_9refs_human: 40 newer agent_runtime rows force Stage 1 LIMIT 32 fallback -> Stage 2 human-first resolves 10:45
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('aaa_o32_rt_%s', lpad(g::text, 2, '0')), 'tenant_a', 'rm_over32_rt_above_9refs_human', 'actor_human_a',
       'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 09:00:00+00'::timestamptz + (g * interval '1 second')
FROM generate_series(1, 8) g;
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('zzz_o32_h',   'tenant_a', 'rm_over32_rt_above_9refs_human', 'actor_human_a', 'h', '[{"type":"text","content":"h"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:02:00+00'),
  ('msg_o32_ans', 'tenant_a', 'rm_over32_rt_above_9refs_human', 'actor_agent_a1', 'a', '[{"type":"text","content":"a"}]'::jsonb, 'conversation', 'run_over32_9h', '2026-12-20 10:45:00+00');
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('msg_o32_top_%s', lpad(g::text, 2, '0')), 'tenant_a', 'rm_over32_rt_above_9refs_human', 'actor_human_a',
       'top rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 10:46:00+00'::timestamptz + (g * interval '1 second')
FROM generate_series(1, 40) g;
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id)
VALUES ('wake_o32', 'tenant_a', 'rm_over32_rt_above_9refs_human', 'actor_human_a', 'actor_agent_a1', 'w', 'routine', '2026-12-20 09:00:01+00', 'aaa_o32_rt_01');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
VALUES ('ctx_rm_over32_rt_above_9refs_human', 'inp_o32', 1,
  jsonb_build_object('invocationMessageIds', (SELECT jsonb_agg(format('aaa_o32_rt_%s', lpad(g::text, 2, '0'))) FROM generate_series(1, 8) g) || jsonb_build_array('zzz_o32_h')),
  decode(repeat('a',64),'hex'), 'inbox', 'aaa_o32_rt_01', 'handled', 'run_over32_9h');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
VALUES ('run_over32_9h', 'ctx_rm_over32_rt_above_9refs_human', 'inp_o32', 'initial', 0, '2026-12-20 10:00:00+00');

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
		{name: "nested/non-string invocationMessageIds do not falsely exclude (10:22 isolated)", roomID: "rm_wake_weird_jsonb_nested", want: mustTime("2026-12-20T10:22:00Z")},
		{name: "non-array scalar invocationMessageIds does not falsely exclude (10:23 isolated)", roomID: "rm_wake_weird_jsonb_scalar", want: mustTime("2026-12-20T10:23:00Z")},
		{name: "nested/non-string invocationMessageIds on human steer does not override wake exclusion", roomID: "rm_wake_weird_jsonb_human_steer", want: mustTime("2026-12-20T09:53:00Z")},
		{name: "special-char message_id and duplicate delivered wakes remain excluded", roomID: "rm_wake_special_chars_dup", want: mustTime("2026-12-20T09:52:00Z")},
		{name: "identical timestamp with excluded high ID and qualifying low ID", roomID: "rm_tie_excl_hi_qual_lo", want: mustTime("2026-12-20T10:30:00Z")},
		{name: "identical timestamp with qualifying high ID and excluded low ID", roomID: "rm_tie_qual_hi_excl_lo", want: mustTime("2026-12-20T10:31:00Z")},
		{name: "identical timestamp with two excluded wake answers falls back", roomID: "rm_tie_both_excl", want: mustTime("2026-12-20T10:25:00Z")},
		{name: "identical timestamp with non-conversation high ID and qualifying low ID", roomID: "rm_tie_nonconv_hi_qual_lo", want: mustTime("2026-12-20T10:33:00Z")},
		{name: "multi-reply wake run steered between replies qualifies on latest reply", roomID: "rm_multi_reply_partial_steer", want: mustTime("2026-12-20T10:28:00Z")},
		{name: "multi-reply wake run steered strictly after all replies stays excluded", roomID: "rm_multi_reply_late_steer", want: mustTime("2026-12-20T10:02:00Z")},
		{name: "single wake run with 120 runtime refs and 12 replies all excluded", roomID: "rm_p1_parity_120_refs", want: negInf},
		{name: "zero delivered wakes with 20 non-human array refs qualifies", roomID: "rm_p1_parity_zero_wake_array", want: mustTime("2026-12-20T10:34:00Z")},
		{name: "sparse delivered wake with 500 interleaved undelivered wakes and direct human source qualifies", roomID: "rm_sparse_deliv_direct_human", want: mustTime("2026-12-20T10:35:00Z")},
		{name: "sparse delivered wake matching initial input remains excluded", roomID: "rm_sparse_deliv_excluded", want: mustTime("2026-12-20T09:56:00Z")},
		{name: "8-ref invocationMessageIds with trailing human ref qualifies", roomID: "rm_arr_human_tail_8refs", want: mustTime("2026-12-20T10:36:00Z")},
		{name: "9-ref invocationMessageIds with trailing human ref qualifies", roomID: "rm_arr_human_tail_9refs", want: mustTime("2026-12-20T10:37:00Z")},
		{name: "40-ref invocationMessageIds with trailing human ref qualifies", roomID: "rm_arr_human_tail_40refs", want: mustTime("2026-12-20T10:38:00Z")},
		{name: "9-ref invocationMessageIds with leading human ref qualifies", roomID: "rm_arr_human_head_9refs", want: mustTime("2026-12-20T10:39:00Z")},
		{name: "9-ref invocationMessageIds without human ref remains excluded", roomID: "rm_arr_human_missing_9refs", want: mustTime("2026-12-20T09:57:00Z")},
		{name: "40-ref invocationMessageIds without human ref remains excluded", roomID: "rm_arr_human_missing_40refs", want: mustTime("2026-12-20T09:58:00Z")},
		{name: "duplicate refs and non-strings with trailing human ref qualifies", roomID: "rm_arr_dup_nonstr_tail_human", want: mustTime("2026-12-20T10:40:00Z")},
		{name: "duplicate refs with non-string/nested human ID remains excluded", roomID: "rm_arr_dup_nonstr_missing_human", want: mustTime("2026-12-20T09:59:00Z")},
		{name: "9-ref invocationMessageIds with trailing cross-room human ref remains excluded", roomID: "rm_arr_cross_room_human_9refs", want: negInf},
		{name: "9-ref steer with trailing human at exact reply timestamp qualifies", roomID: "rm_arr_9refs_steer_equal", want: mustTime("2026-12-20T10:41:00Z")},
		{name: "9-ref steer with trailing human strictly after reply remains excluded", roomID: "rm_arr_9refs_steer_after", want: mustTime("2026-12-20T10:02:00Z")},
		{name: "same-run multi-reply with 9-ref tail-human steer between replies qualifies", roomID: "rm_multi_reply_9refs_tail_steer", want: mustTime("2026-12-20T10:44:00Z")},
		{name: "over 32 newer runtime messages above 9-ref tail-human reply falls back cleanly to Stage 2", roomID: "rm_over32_rt_above_9refs_human", want: mustTime("2026-12-20T10:45:00Z")},
	}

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
			if !quietWakeTimestamptzEqual(gotStore, tc.want) {
				t.Fatalf("store result = %s, want %s", quietWakeFormatTimestamptz(gotStore), quietWakeFormatTimestamptz(tc.want))
			}

			for _, mode := range []string{"force_custom_plan", "force_generic_plan"} {
				gotNew, newRows, err := quietWakeQueryPrepared(ctx, conn, mode, "qw_parity_new", liveSQL, tc.roomID)
				if err != nil {
					t.Fatalf("prepared new (%s, %s): %v", tc.roomID, mode, err)
				}
				gotLegacy, legacyRows, err := quietWakeQueryPrepared(ctx, conn, mode, "qw_parity_old", legacyGetRoomLastConversationAtSQL, tc.roomID)
				if err != nil {
					t.Fatalf("prepared legacy (%s, %s): %v", tc.roomID, mode, err)
				}
				if newRows != 1 || legacyRows != 1 {
					t.Fatalf("row count mismatch (%s, %s): new=%d legacy=%d, want 1", tc.roomID, mode, newRows, legacyRows)
				}
				if !quietWakeTimestamptzEqual(gotNew, gotLegacy) {
					t.Fatalf("differential mismatch vs legacy oracle (%s, %s): new=%s legacy=%s",
						tc.roomID, mode, quietWakeFormatTimestamptz(gotNew), quietWakeFormatTimestamptz(gotLegacy))
				}
				if !quietWakeTimestamptzEqual(gotNew, tc.want) {
					t.Fatalf("prepared new (%s, %s) = %s, want %s",
						tc.roomID, mode, quietWakeFormatTimestamptz(gotNew), quietWakeFormatTimestamptz(tc.want))
				}
			}
		})
	}
}

const quietWakePlanRegressionSeedSQL = `
BEGIN;

INSERT INTO accounts(id, email, password_hash)
SELECT format('acct_%s', g), format('user%s@plan.test', g), 'hash'
FROM generate_series(1, 15) g;

INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
SELECT format('actor_human_%s', g),
       format('tenant_%s', ((g - 1) % 3) + 1),
       'human',
       format('Human %s', g),
       format('acct_%s', g),
       NULL
FROM generate_series(1, 15) g;

INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
SELECT format('actor_agent_%s', g),
       format('tenant_%s', ((g - 1) % 3) + 1),
       'agent',
       format('Agent %s', g),
       NULL,
       format('agent_%s', g)
FROM generate_series(1, 15) g;

INSERT INTO agent_registrations(
  actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
  created_by_actor_id, agent_type, represented_human_actor_id, computer_id, local_runtime_type, workspace_grant_id
)
SELECT format('actor_agent_%s', g),
       format('tenant_%s', ((g - 1) % 3) + 1),
       format('agm_%s', g),
       'active', 'Plan agent', 'local/qwen',
       format('actor_human_%s', g),
       'anotherme', format('actor_human_%s', g), 'comp_1', 'pi', 'grant_1'
FROM generate_series(1, 15) g;

INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES
  ('room_small',                            'tenant_1', 'Small Room',                        'actor_human_1'),
  ('room_long_human_tip',                   'tenant_1', 'Long Human Tip',                    'actor_human_1'),
  ('room_long_agent_tip',                   'tenant_1', 'Long Ordinary Agent Tip',           'actor_human_1'),
  ('room_filtered_tail_50',                 'tenant_1', 'Filtered Tail 50',                  'actor_human_1'),
  ('room_filtered_tail_worst',              'tenant_1', 'Filtered Tail Worst',               'actor_human_1'),
  ('room_empty',                            'tenant_1', 'Empty Room',                        'actor_human_1'),
  ('room_only_runtime',                     'tenant_1', 'Only Runtime Msgs',                 'actor_human_1'),
  ('room_all_excluded_worst',               'tenant_1', 'All Excluded Worst',                'actor_human_1'),
  ('room_p1_120_refs_12_replies',           'tenant_1', 'P1 120 Refs x 12 Replies',          'actor_human_1'),
  ('room_p1_120_refs_12_replies_with_human','tenant_1', 'P1 120 Refs x 12 + Old Human',      'actor_human_1'),
  ('room_p1_zero_wake_2000_refs',           'tenant_1', 'P1 Zero Wake 2000 Refs',            'actor_human_1'),
  ('room_p2_7000_interleaved_runtime',      'tenant_1', 'P2 7000 Interleaved Runtime',       'actor_human_1'),
  ('room_p2_7000_interleaved_with_human',   'tenant_1', 'P2 7000 Interleaved + Old Human',   'actor_human_1'),
  ('room_p2_1_5k_seq_undeliv',              'tenant_1', 'R2 P2#1 5k Seq Undeliv',            'actor_human_1'),
  ('room_p2_1_5k_intlv_undeliv',            'tenant_1', 'R2 P2#1 5k Intlv Undeliv',          'actor_human_1'),
  ('room_p2_1_5k_sparse_deliv',             'tenant_1', 'R2 P2#1 5k Sparse Deliv',           'actor_human_1'),
  ('room_p2_1_5k_dense_deliv',              'tenant_1', 'R2 P2#1 5k Dense Deliv',            'actor_human_1'),
  ('room_p2_1_5k_undeliv_arr_human',        'tenant_1', 'R2 P2#1 5k Undeliv Arr Human',      'actor_human_1');

INSERT INTO rooms(id, tenant_id, name, created_by_actor_id)
SELECT format('room_bg_%s', lpad(g::text, 2, '0')),
       format('tenant_%s', ((g - 1) % 3) + 1),
       format('BG Room %s', g),
       format('actor_human_%s', g)
FROM generate_series(4, 15) g;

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
  FROM bg_rooms b CROSS JOIN generate_series(1, 120) i
  RETURNING run_id, context_key, status_room_id
)
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('msg_%s_%s', b.room_id, lpad(i::text, 4, '0')),
       b.tenant_id, b.room_id,
       CASE WHEN i % 2 = 1 THEN b.human_id ELSE b.agent_id END,
       'bg message ' || i,
       '[{"type":"text","content":"bg"}]'::jsonb,
       CASE WHEN i % 10 = 0 THEN 'agent_runtime' ELSE 'conversation' END,
       CASE WHEN i % 2 = 0 AND i <= 240 THEN format('run_%s_%s', b.room_id, lpad((i/2)::text, 4, '0')) ELSE NULL END,
       '2026-12-01 00:00:00+00'::timestamptz + (i * interval '30 seconds')
FROM bg_rooms b CROSS JOIN generate_series(1, 3500) i;

INSERT INTO proactive_pending_wakes(
  id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at
)
SELECT format('wake_%s_%s', r.id, lpad(k::text, 3, '0')),
       r.tenant_id, r.id, r.created_by_actor_id, replace(r.created_by_actor_id, 'human', 'agent'),
       'bg wake ' || k, 'routine',
       '2026-12-01 00:00:00+00'::timestamptz + (k * interval '5 minutes'),
       format('msg_%s_%s', r.id, lpad((((k - 1) % 30 + 1) * 10)::text, 4, '0')),
       '2026-12-01 00:00:00+00'::timestamptz + (k * interval '5 minutes')
FROM rooms r CROSS JOIN generate_series(1, 300) k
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
FROM rooms r CROSS JOIN generate_series(1, 120) k
WHERE r.id LIKE 'room_bg_%';

INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
SELECT format('run_%s_%s', r.id, lpad(k::text, 4, '0')),
       'ctx_' || r.id,
       format('inp_%s_%s', r.id, lpad(k::text, 4, '0')),
       'initial', 0,
       '2026-12-01 00:00:00+00'::timestamptz + (k * interval '1 minute')
FROM rooms r CROSS JOIN generate_series(1, 120) k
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
    FROM generate_series(1, 450) g;

    INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
    SELECT format('msg_%s_ord_%s', rm, lpad(g::text, 4, '0')), 'tenant_1', rm,
           CASE WHEN g % 2 = 1 THEN 'actor_human_1' ELSE 'actor_agent_1' END,
           'ord ' || g, '[{"type":"text","content":"ord"}]'::jsonb, 'conversation',
           CASE WHEN g % 2 = 0 THEN format('run_%s_ord_%s', rm, g / 2) ELSE NULL END,
           '2026-12-10 00:00:00+00'::timestamptz + (g * interval '1 minute')
    FROM generate_series(1, 900) g;

    INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
    SELECT 'ctx_' || rm, format('inp_%s_ord_%s', rm, g), g,
           jsonb_build_object('invocationMessageIds', jsonb_build_array(format('msg_%s_ord_%s', rm, lpad((2*g - 1)::text, 4, '0')))),
           decode(repeat('b', 64), 'hex'), 'inbox',
           format('msg_%s_ord_%s', rm, lpad((2*g - 1)::text, 4, '0')), 'handled',
           format('run_%s_ord_%s', rm, g)
    FROM generate_series(1, 450) g;

    INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
    SELECT format('run_%s_ord_%s', rm, g), 'ctx_' || rm, format('inp_%s_ord_%s', rm, g), 'initial', 0,
           '2026-12-10 00:00:00+00'::timestamptz + ((2*g - 1) * interval '1 minute')
    FROM generate_series(1, 450) g;

    INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
    SELECT format('run_%s_wake_%s', rm, g), 'ctx_' || rm, 'succeeded', '{"type":"succeeded"}'::jsonb,
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           1, rm
    FROM generate_series(1, 150) g;

    INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
    SELECT format('msg_%s_wtrig_%s', rm, lpad(g::text, 4, '0')), 'tenant_1', rm, 'actor_human_1',
           'wake trigger ' || g, '[{"type":"text","content":"wake"}]'::jsonb, 'agent_runtime', NULL,
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes')
    FROM generate_series(1, 150) g;

    INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at)
    SELECT format('wake_%s_%s', rm, lpad(g::text, 4, '0')), 'tenant_1', rm, 'actor_human_1', 'actor_agent_1',
           'wake ' || g, 'routine',
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           format('msg_%s_wtrig_%s', rm, lpad(g::text, 4, '0')),
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes')
    FROM generate_series(1, 150) g;

    INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
    SELECT 'ctx_' || rm, format('inp_%s_wake_%s', rm, g), 2000 + g,
           jsonb_build_object('invocationMessageIds', jsonb_build_array(format('msg_%s_wtrig_%s', rm, lpad(g::text, 4, '0')))),
           decode(repeat('c', 64), 'hex'), 'inbox', NULL, 'handled', format('run_%s_wake_%s', rm, g)
    FROM generate_series(1, 150) g;

    INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
    SELECT format('run_%s_wake_%s', rm, g), 'ctx_' || rm, format('inp_%s_wake_%s', rm, g), 'initial', 0,
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes')
    FROM generate_series(1, 150) g;

    INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
    SELECT format('msg_%s_wans_%s', rm, lpad(g::text, 4, '0')), 'tenant_1', rm, 'actor_agent_1',
           'wake answer ' || g, '[{"type":"text","content":"wans"}]'::jsonb, 'conversation',
           format('run_%s_wake_%s', rm, g),
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes') + interval '5 seconds'
    FROM generate_series(1, 150) g;

    IF rm = 'room_long_human_tip' THEN
      INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
      VALUES ('msg_' || rm || '_tip', 'tenant_1', rm, 'actor_human_1', 'latest human', '[{"type":"text","content":"hi"}]'::jsonb, 'conversation', NULL, '2026-12-25 12:00:00+00');
    ELSE
      INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
      VALUES ('run_' || rm || '_tip', 'ctx_' || rm, 'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-25 11:59:00+00', '2026-12-25 12:00:00+00', '2026-12-25 11:59:00+00', '2026-12-25 12:00:00+00', 1, rm);
      INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
      VALUES ('ctx_' || rm, 'inp_' || rm || '_tip', 5000, jsonb_build_object('invocationMessageIds', jsonb_build_array('msg_' || rm || '_ord_0899')), decode(repeat('d', 64), 'hex'), 'inbox', 'msg_' || rm || '_ord_0899', 'handled', 'run_' || rm || '_tip');
      INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
      VALUES ('run_' || rm || '_tip', 'ctx_' || rm, 'inp_' || rm || '_tip', 'initial', 0, '2026-12-25 11:59:00+00');
      INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
      VALUES ('msg_' || rm || '_tip', 'tenant_1', rm, 'actor_agent_1', 'latest ordinary agent', '[{"type":"text","content":"done"}]'::jsonb, 'conversation', 'run_' || rm || '_tip', '2026-12-25 12:00:00+00');
    END IF;
  END LOOP;

  FOREACH rm IN ARRAY ARRAY['room_filtered_tail_50', 'room_filtered_tail_worst'] LOOP
    hist_n := 600;
    wake_n := CASE WHEN rm = 'room_filtered_tail_50' THEN 25 ELSE 100 END;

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

    INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at)
    SELECT format('wake_%s_tw_%s', rm, lpad(g::text, 4, '0')), 'tenant_1', rm, 'actor_human_1', 'actor_agent_1',
           'tail wake ' || g, 'routine',
           '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           format('msg_%s_twtrig_%s', rm, lpad(g::text, 4, '0')),
           '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes')
    FROM generate_series(1, wake_n) g;

    INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
    SELECT 'ctx_' || rm, format('inp_%s_tw_%s', rm, g), g,
           jsonb_build_object('invocationMessageIds', jsonb_build_array(format('msg_%s_twtrig_%s', rm, lpad(g::text, 4, '0')))),
           decode(repeat('e', 64), 'hex'), 'inbox', NULL, 'handled', format('run_%s_tw_%s', rm, g)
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
  FROM generate_series(1, 100) g;

  INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
  SELECT format('msg_allex_trig_%s', lpad(g::text, 4, '0')), 'tenant_1', 'room_all_excluded_worst', 'actor_human_1',
         'allex trig ' || g, '[{"type":"text","content":"at"}]'::jsonb, 'agent_runtime', NULL,
         '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes')
  FROM generate_series(1, 100) g;

  INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at)
  SELECT format('wake_allex_%s', lpad(g::text, 4, '0')), 'tenant_1', 'room_all_excluded_worst', 'actor_human_1', 'actor_agent_1',
         'allex wake ' || g, 'routine',
         '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
         format('msg_allex_trig_%s', lpad(g::text, 4, '0')),
         '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes')
  FROM generate_series(1, 100) g;

  INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
  SELECT 'ctx_room_all_excluded_worst', format('inp_allex_%s', g), g,
         jsonb_build_object('invocationMessageIds', jsonb_build_array(format('msg_allex_trig_%s', lpad(g::text, 4, '0')))),
         decode(repeat('f', 64), 'hex'), 'inbox', NULL, 'handled', format('run_allex_%s', g)
  FROM generate_series(1, 100) g;

  INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
  SELECT format('run_allex_%s', g), 'ctx_room_all_excluded_worst', format('inp_allex_%s', g), 'initial', 0,
         '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes')
  FROM generate_series(1, 100) g;

  INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
  SELECT format('msg_allex_ans_%s', lpad(g::text, 4, '0')), 'tenant_1', 'room_all_excluded_worst', 'actor_agent_1',
         'allex ans ' || g, '[{"type":"text","content":"aa"}]'::jsonb, 'conversation',
         format('run_allex_%s', g),
         '2026-12-20 00:00:00+00'::timestamptz + (g * interval '2 minutes') + interval '10 seconds'
  FROM generate_series(1, 100) g;

  -- P1a counterexample: 120 existing agent_runtime IDs in initial input, source = first ID matching delivered wake, 12 agent replies all excluded
  FOREACH rm IN ARRAY ARRAY['room_p1_120_refs_12_replies', 'room_p1_120_refs_12_replies_with_human'] LOOP
    IF rm = 'room_p1_120_refs_12_replies_with_human' THEN
      INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
      VALUES ('msg_' || rm || '_oldh', 'tenant_1', rm, 'actor_human_1', 'old human', '[{"type":"text","content":"hi"}]'::jsonb, 'conversation', NULL, '2026-12-20 08:00:00+00');
    END IF;
    INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
    SELECT format('msg_%s_rt_%s', rm, lpad(g::text, 3, '0')), 'tenant_1', rm, 'actor_human_1',
           'rt ' || g, '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL,
           '2026-12-20 09:00:00+00'::timestamptz + (g * interval '1 second')
    FROM generate_series(1, 120) g;
    INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
    VALUES ('run_' || rm, 'ctx_' || rm, 'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, rm);
    INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id)
    VALUES ('wake_' || rm, 'tenant_1', rm, 'actor_human_1', 'actor_agent_1', 'w', 'routine', '2026-12-20 09:00:01+00', format('msg_%s_rt_001', rm));
    INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
    VALUES ('ctx_' || rm, 'inp_' || rm, 1,
      jsonb_build_object('invocationMessageIds', (SELECT jsonb_agg(format('msg_%s_rt_%s', rm, lpad(g::text, 3, '0'))) FROM generate_series(1, 120) g)),
      decode(repeat('a', 64), 'hex'), 'inbox', format('msg_%s_rt_001', rm), 'handled', 'run_' || rm);
    INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
    VALUES ('run_' || rm, 'ctx_' || rm, 'inp_' || rm, 'initial', 0, '2026-12-20 10:00:00+00');
    INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
    SELECT format('msg_%s_ans_%s', rm, lpad(g::text, 2, '0')), 'tenant_1', rm, 'actor_agent_1',
           'ans ' || g, '[{"type":"text","content":"ans"}]'::jsonb, 'conversation', 'run_' || rm,
           '2026-12-20 10:01:00+00'::timestamptz + (g * interval '1 second')
    FROM generate_series(1, 12) g;
  END LOOP;

  -- P1b counterexample: zero delivered wakes + 2000 message refs in invocationMessageIds
  INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
  SELECT format('msg_p1b_rt_%s', lpad(g::text, 4, '0')), 'tenant_1', 'room_p1_zero_wake_2000_refs', 'actor_human_1',
         'rt ' || g, '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL,
         '2026-12-20 09:00:00+00'::timestamptz + (g * interval '1 second')
  FROM generate_series(1, 2000) g;
  INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
  VALUES ('run_p1b', 'ctx_room_p1_zero_wake_2000_refs', 'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'room_p1_zero_wake_2000_refs');
  INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
  VALUES ('ctx_room_p1_zero_wake_2000_refs', 'inp_p1b', 1,
    jsonb_build_object('invocationMessageIds', (SELECT jsonb_agg(format('msg_p1b_rt_%s', lpad(g::text, 4, '0'))) FROM generate_series(1, 2000) g)),
    decode(repeat('b', 64), 'hex'), 'inbox', 'msg_p1b_rt_0001', 'handled', 'run_p1b');
  INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
  VALUES ('run_p1b', 'ctx_room_p1_zero_wake_2000_refs', 'inp_p1b', 'initial', 0, '2026-12-20 10:00:00+00');
  INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
  VALUES ('msg_p1b_ans', 'tenant_1', 'room_p1_zero_wake_2000_refs', 'actor_agent_1', 'ans', '[{"type":"text","content":"ans"}]'::jsonb, 'conversation', 'run_p1b', '2026-12-20 10:05:00+00');

  -- P2#2 counterexample: 7,000 agent_runtime messages with interleaved created_at (i*7919%7000)
  INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
  SELECT format('msg_p22_%s', lpad(i::text, 4, '0')), 'tenant_1', 'room_p2_7000_interleaved_runtime', 'actor_human_1',
         'rt ' || i, '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL,
         '2026-12-20 00:00:00+00'::timestamptz + (((i * 7919) % 7000) * interval '1 second')
  FROM generate_series(1, 7000) i;

  INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
  VALUES ('msg_p22h_old', 'tenant_1', 'room_p2_7000_interleaved_with_human', 'actor_human_1', 'old human', '[{"type":"text","content":"hi"}]'::jsonb, 'conversation', NULL, '2026-12-19 23:00:00+00');
  INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
  SELECT format('msg_p22h_%s', lpad(i::text, 4, '0')), 'tenant_1', 'room_p2_7000_interleaved_with_human', 'actor_human_1',
         'rt ' || i, '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL,
         '2026-12-20 00:00:00+00'::timestamptz + (((i * 7919) % 7000) * interval '1 second')
  FROM generate_series(1, 7000) i;

  -- R2 P2#1 counterexamples: ordinary agent reply directly triggered by a human
  -- message (or by a 9-ref invocationMessageIds array with trailing human) amid
  -- 5,000 sequential/interleaved undelivered, sparse delivered, or dense delivered wakes.
  FOREACH rm IN ARRAY ARRAY[
    'room_p2_1_5k_seq_undeliv',
    'room_p2_1_5k_intlv_undeliv',
    'room_p2_1_5k_sparse_deliv',
    'room_p2_1_5k_dense_deliv',
    'room_p2_1_5k_undeliv_arr_human'
  ] LOOP
    INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at)
    SELECT format('wake_%s_%s', rm, g), 'tenant_1', rm, 'actor_human_1', 'actor_agent_1', 'w', 'routine',
           CASE
             WHEN rm = 'room_p2_1_5k_dense_deliv' THEN '2026-12-20 00:00:00+00'::timestamptz + (g * interval '1 second')
             WHEN rm = 'room_p2_1_5k_sparse_deliv' AND g = 1 THEN '2026-12-20 00:00:00+00'::timestamptz
             ELSE NULL
           END,
           CASE
             WHEN rm = 'room_p2_1_5k_dense_deliv' THEN format('msg_%s_w_%s', rm, g)
             WHEN rm = 'room_p2_1_5k_sparse_deliv' AND g = 1 THEN format('msg_%s_w_1', rm)
             ELSE NULL
           END,
           CASE
             WHEN rm = 'room_p2_1_5k_seq_undeliv' THEN '2026-12-20 00:00:00+00'::timestamptz + (g * interval '1 second')
             ELSE '2026-12-20 00:00:00+00'::timestamptz + (((g * 7919) % 5000) * interval '1 second')
           END
    FROM generate_series(1, 5000) g;

    INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
    VALUES ('run_' || rm || '_tip', 'ctx_' || rm, 'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-25 11:59:00+00', '2026-12-25 12:00:00+00', '2026-12-25 11:59:00+00', '2026-12-25 12:00:00+00', 1, rm);

    INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
    VALUES ('zzz_' || rm || '_human', 'tenant_1', rm, 'actor_human_1', 'hello', '[{"type":"text","content":"hi"}]'::jsonb, 'conversation', NULL, '2026-12-25 11:58:00+00');

    IF rm = 'room_p2_1_5k_undeliv_arr_human' THEN
      INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
      SELECT format('aaa_%s_rt_%s', rm, lpad(g::text, 2, '0')), 'tenant_1', rm, 'actor_human_1',
             'rt ' || g, '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL,
             '2026-12-25 11:00:00+00'::timestamptz + (g * interval '1 second')
      FROM generate_series(1, 8) g;
      INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
      VALUES ('ctx_' || rm, 'inp_' || rm || '_tip', 1,
        jsonb_build_object('invocationMessageIds', (SELECT jsonb_agg(format('aaa_%s_rt_%s', rm, lpad(g::text, 2, '0'))) FROM generate_series(1, 8) g) || jsonb_build_array('zzz_' || rm || '_human')),
        decode(repeat('d', 64), 'hex'), 'inbox', NULL, 'handled', 'run_' || rm || '_tip');
    ELSE
      INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
      VALUES ('ctx_' || rm, 'inp_' || rm || '_tip', 1,
        jsonb_build_object('invocationMessageIds', jsonb_build_array('zzz_' || rm || '_human')),
        decode(repeat('d', 64), 'hex'), 'inbox', 'zzz_' || rm || '_human', 'handled', 'run_' || rm || '_tip');
    END IF;

    INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
    VALUES ('run_' || rm || '_tip', 'ctx_' || rm, 'inp_' || rm || '_tip', 'initial', 0, '2026-12-25 11:59:00+00');

    INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
    VALUES ('msg_' || rm || '_tip', 'tenant_1', rm, 'actor_agent_1', 'reply', '[{"type":"text","content":"done"}]'::jsonb, 'conversation', 'run_' || rm || '_tip', '2026-12-25 12:00:00+00');
  END LOOP;
END $$;

COMMIT;
`

// TestGetRoomLastConversationAtExplainPlanRegressionPostgres verifies real
// PostgreSQL 17 EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) plan invariants,
// bounded buffer/row-visit budgets, and pg_prepared_statements custom/generic
// transitions without wall-clock thresholds or repeated legacy timing loops.
func TestGetRoomLastConversationAtExplainPlanRegressionPostgres(t *testing.T) {
	allowParallelIntegrationTest(t)
	pool := quietWakeOpenIsolatedPool(t)
	ctx := t.Context()

	if _, err := pool.Exec(ctx, quietWakePlanRegressionSeedSQL); err != nil {
		t.Fatalf("seed plan-regression dataset: %v", err)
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
		_, _ = conn.Exec(ctx, "RESET random_page_cost; RESET seq_page_cost; SET plan_cache_mode = default;", pgx.QueryExecModeSimpleProtocol)
		conn.Release()
	}()
	// Pin session-local PostgreSQL default planner cost settings without altering
	// instance configuration so plan-shape guards stay deterministic across hosts
	// while the dedicated non_default_random_page_cost_1_1 subtest separately
	// measures SSD-tuned cost behavior.
	if _, err := conn.Exec(ctx, "SET random_page_cost = 4; SET seq_page_cost = 1;", pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatalf("set session-local default planner costs: %v", err)
	}

	type roomSpec struct {
		roomID                string
		maxBuffers            int64
		maxTotalVisits        float64
		expectStage2CTEUnused bool
		checkLegacyRatio      float64
	}
	specs := []roomSpec{
		{roomID: "room_small", maxBuffers: 40, maxTotalVisits: 250, expectStage2CTEUnused: true},
		{roomID: "room_long_human_tip", maxBuffers: 40, maxTotalVisits: 250, expectStage2CTEUnused: true, checkLegacyRatio: 500},
		{roomID: "room_long_agent_tip", maxBuffers: 80, maxTotalVisits: 300, expectStage2CTEUnused: true, checkLegacyRatio: 200},
		{roomID: "room_filtered_tail_50", maxBuffers: 550, maxTotalVisits: 8000, checkLegacyRatio: 4},
		{roomID: "room_filtered_tail_worst", maxBuffers: 1200, maxTotalVisits: 12000, checkLegacyRatio: 5},
		{roomID: "room_empty", maxBuffers: 20, maxTotalVisits: 250},
		{roomID: "room_only_runtime", maxBuffers: 60, maxTotalVisits: 1000},
		{roomID: "room_all_excluded_worst", maxBuffers: 1100, maxTotalVisits: 8000, checkLegacyRatio: 2},
		{roomID: "room_p1_120_refs_12_replies", maxBuffers: 750, maxTotalVisits: 3000},
		{roomID: "room_p1_120_refs_12_replies_with_human", maxBuffers: 750, maxTotalVisits: 3500},
		{roomID: "room_p1_zero_wake_2000_refs", maxBuffers: 40, maxTotalVisits: 250, expectStage2CTEUnused: true},
		{roomID: "room_p2_7000_interleaved_runtime", maxBuffers: 600, maxTotalVisits: 20000},
		{roomID: "room_p2_7000_interleaved_with_human", maxBuffers: 600, maxTotalVisits: 20000},
		{roomID: "room_p2_1_5k_seq_undeliv", maxBuffers: 40, maxTotalVisits: 250, expectStage2CTEUnused: true},
		{roomID: "room_p2_1_5k_intlv_undeliv", maxBuffers: 40, maxTotalVisits: 250, expectStage2CTEUnused: true},
		{roomID: "room_p2_1_5k_sparse_deliv", maxBuffers: 40, maxTotalVisits: 250, expectStage2CTEUnused: true},
		{roomID: "room_p2_1_5k_dense_deliv", maxBuffers: 40, maxTotalVisits: 250, expectStage2CTEUnused: true},
		{roomID: "room_p2_1_5k_undeliv_arr_human", maxBuffers: 80, maxTotalVisits: 350, expectStage2CTEUnused: true},
	}

	// Single-pass differential parity check against the legacy oracle across all
	// 18 plan-regression distributions.
	for _, sp := range specs {
		gotNew, err := capturedQueries.GetRoomLastConversationAt(ctx, sp.roomID)
		if err != nil {
			t.Fatalf("live query %s: %v", sp.roomID, err)
		}
		gotOld, oldRows, err := quietWakeQueryPrepared(ctx, conn, "force_custom_plan", "qw_plan_old_parity", legacyGetRoomLastConversationAtSQL, sp.roomID)
		if err != nil {
			t.Fatalf("legacy query %s: %v", sp.roomID, err)
		}
		if oldRows != 1 || !quietWakeTimestamptzEqual(gotNew, gotOld) {
			t.Fatalf("plan room %s parity mismatch: new=%s old=%s (oldRows=%d)",
				sp.roomID, quietWakeFormatTimestamptz(gotNew), quietWakeFormatTimestamptz(gotOld), oldRows)
		}
	}

	for _, sp := range specs {
		for _, mode := range []string{"force_custom_plan", "force_generic_plan"} {
			t.Run(sp.roomID+"/"+mode, func(t *testing.T) {
				resNew, err := quietWakeExplainPreparedJSON(ctx, conn, mode, "qw_plan_new", liveSQL, sp.roomID)
				if err != nil {
					t.Fatalf("explain live SQL (%s, %s): %v", sp.roomID, mode, err)
				}
				if int(resNew.Envelope.Plan.ActualRows) != 1 {
					t.Fatalf("explain (%s, %s) actual rows = %.0f, want 1", sp.roomID, mode, resNew.Envelope.Plan.ActualRows)
				}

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

				// Generic plans must avoid Seq Scan everywhere (including unexecuted Stage 2
				// branches). Custom plans for a room owning a large share of a small fixture
				// table may plan a Seq Scan inside an unexecuted Stage 2 CTE (Actual Loops = 0),
				// so forbid any executed Seq Scan in custom mode.
				executedOnly := mode == "force_custom_plan"
				for _, rel := range []string{"messages", "proactive_pending_wakes", "agent_local_run_inputs", "agent_runtime_inputs"} {
					if seqScans := quietWakeFindPGSeqScans(resNew.Envelope.Plan, rel, executedOnly); len(seqScans) > 0 {
						t.Fatalf("unexpected Seq Scan on %s (%s, %s): %v\nplan=%s",
							rel, sp.roomID, mode, seqScans, resNew.RawJSON)
					}
				}

				if badSubplanScans := quietWakeFindPGSubplanNodes(resNew.Envelope.Plan, false, func(n quietWakePGPlanNode) bool {
					return n.RelationName == "messages" && (n.NodeType == "Bitmap Heap Scan" || n.NodeType == "Seq Scan")
				}); len(badSubplanScans) > 0 {
					t.Fatalf("regression: SubPlan/InitPlan scanned messages room history (%s, %s): %v\nplan=%s",
						sp.roomID, mode, badSubplanScans, resNew.RawJSON)
				}

				if sp.expectStage2CTEUnused {
					if loops, ok := quietWakeFindPGCTELoops(resNew.Envelope.Plan, "CTE room_conv"); ok && loops != 0 {
						t.Fatalf("expected Stage 2 CTE room_conv to stay unexecuted on %s (%s), got loops=%.0f",
							sp.roomID, mode, loops)
					}
				}

				newBuf := resNew.Envelope.Plan.SharedHitBlks + resNew.Envelope.Plan.SharedReadBlks
				stats := quietWakeCollectPGStats(resNew.Envelope.Plan)
				tempW := max(resNew.Envelope.Plan.TempWrittenBlks, stats.MaxNodeTempWritten)
				if tempW != 0 {
					t.Fatalf("unexpected temp file spill (%s, %s): temp_written_blocks=%d\nplan=%s",
						sp.roomID, mode, tempW, resNew.RawJSON)
				}
				if newBuf > sp.maxBuffers {
					t.Fatalf("shared buffers exceeded budget (%s, %s): %d > %d\nplan=%s",
						sp.roomID, mode, newBuf, sp.maxBuffers, resNew.RawJSON)
				}
				if stats.TotalVisits > sp.maxTotalVisits {
					t.Fatalf("total row visits exceeded budget (%s, %s): %.0f > %.0f (max node %.0f on %s)\nplan=%s",
						sp.roomID, mode, stats.TotalVisits, sp.maxTotalVisits,
						stats.MaxNodeVisits, stats.MaxNodeLabel, resNew.RawJSON)
				}

				if sp.checkLegacyRatio > 0 && mode == "force_generic_plan" {
					resOld, err := quietWakeExplainPreparedJSON(ctx, conn, mode, "qw_plan_old", legacyGetRoomLastConversationAtSQL, sp.roomID)
					if err != nil {
						t.Fatalf("explain legacy SQL (%s, %s): %v", sp.roomID, mode, err)
					}
					oldBuf := resOld.Envelope.Plan.SharedHitBlks + resOld.Envelope.Plan.SharedReadBlks
					ratio := float64(oldBuf) / float64(max(int64(1), newBuf))
					t.Logf("room=%-38s mode=%-18s | old_buf=%6d new_buf=%5d (%.1fx) temp_w=%d visits=%.0f plan_ms=%.3f exec_ms=%.3f max_node_mem_kb=%d",
						sp.roomID, mode, oldBuf, newBuf, ratio, tempW, stats.TotalVisits,
						resNew.Envelope.PlanningTime, resNew.Envelope.ExecutionTime, stats.MaxNodeMemKB)
					if ratio < sp.checkLegacyRatio {
						t.Fatalf("buffer reduction below floor for room=%s mode=%s: got %.1fx, want >= %.1fx (old=%d new=%d)",
							sp.roomID, mode, ratio, sp.checkLegacyRatio, oldBuf, newBuf)
					}
				} else {
					t.Logf("room=%-38s mode=%-18s | new_buf=%5d temp_w=%d visits=%.0f plan_ms=%.3f exec_ms=%.3f max_node_mem_kb=%d max_node=%.0f (%s)",
						sp.roomID, mode, newBuf, tempW, stats.TotalVisits,
						resNew.Envelope.PlanningTime, resNew.Envelope.ExecutionTime, stats.MaxNodeMemKB,
						stats.MaxNodeVisits, stats.MaxNodeLabel)
				}
			})
		}
	}

	// Verify pgx's extended-protocol prepared statement transitions to a generic
	// plan on a single connection under default auto mode once generic cost beats
	// average custom cost (6+ calls starting with an above-average room, followed
	// by small/fast-tip/adversarial rooms reusing the cached generic plan).
	if err := conn.Conn().DeallocateAll(ctx); err != nil {
		t.Fatalf("deallocate prepared statements before auto check: %v", err)
	}
	if _, err := conn.Exec(ctx, "SET plan_cache_mode = auto", pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatalf("reset plan_cache_mode=auto: %v", err)
	}
	connQueries := store.New(conn)
	autoRooms := []string{
		"room_p2_7000_interleaved_runtime",
		"room_p2_7000_interleaved_runtime",
		"room_p2_7000_interleaved_runtime",
		"room_p2_7000_interleaved_runtime",
		"room_p2_7000_interleaved_runtime",
		"room_p2_7000_interleaved_runtime",
		"room_small",
		"room_long_human_tip",
		"room_p1_120_refs_12_replies",
		"room_p1_zero_wake_2000_refs",
	}
	for _, roomID := range autoRooms {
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
	if pgxGenericPlans < 1 || pgxCustomPlans+pgxGenericPlans != int64(len(autoRooms)) {
		t.Fatalf("expected pgx prepared statement to execute generic plan under auto mode (%d calls), got generic_plans=%d custom_plans=%d",
			len(autoRooms), pgxGenericPlans, pgxCustomPlans)
	}

	// Non-default SSD cost comparison: under session-local random_page_cost=1.1,
	// PG17 picks an index scan on interleaved 7,000 agent_runtime messages for
	// both Legacy and R3. Verify parity, zero temp writes, and that R3 adds only
	// bounded Stage 1 tip-probe overhead relative to Legacy without loosening the
	// default-cost 600-buffer guard above.
	t.Run("non_default_random_page_cost_1_1", func(t *testing.T) {
		ssdConn, err := pool.Acquire(ctx)
		if err != nil {
			t.Fatalf("acquire ssd cost conn: %v", err)
		}
		defer func() {
			_, _ = ssdConn.Exec(ctx, "RESET random_page_cost; RESET seq_page_cost; SET plan_cache_mode = default;", pgx.QueryExecModeSimpleProtocol)
			ssdConn.Release()
		}()
		if _, err := ssdConn.Exec(ctx, "SET random_page_cost = 1.1; SET seq_page_cost = 1;", pgx.QueryExecModeSimpleProtocol); err != nil {
			t.Fatalf("set random_page_cost=1.1: %v", err)
		}
		for _, roomID := range []string{"room_p2_7000_interleaved_runtime", "room_p2_7000_interleaved_with_human"} {
			for _, mode := range []string{"force_custom_plan", "force_generic_plan"} {
				gotNew, newRows, err := quietWakeQueryPrepared(ctx, ssdConn, mode, "qw_ssd_new", liveSQL, roomID)
				if err != nil {
					t.Fatalf("ssd query new (%s, %s): %v", roomID, mode, err)
				}
				gotOld, oldRows, err := quietWakeQueryPrepared(ctx, ssdConn, mode, "qw_ssd_old", legacyGetRoomLastConversationAtSQL, roomID)
				if err != nil {
					t.Fatalf("ssd query old (%s, %s): %v", roomID, mode, err)
				}
				if newRows != 1 || oldRows != 1 || !quietWakeTimestamptzEqual(gotNew, gotOld) {
					t.Fatalf("ssd parity mismatch (%s, %s): new=%s(%d) old=%s(%d)",
						roomID, mode, quietWakeFormatTimestamptz(gotNew), newRows, quietWakeFormatTimestamptz(gotOld), oldRows)
				}
				resOld, err := quietWakeExplainPreparedJSON(ctx, ssdConn, mode, "qw_ssd_exp_old", legacyGetRoomLastConversationAtSQL, roomID)
				if err != nil {
					t.Fatalf("ssd explain old (%s, %s): %v", roomID, mode, err)
				}
				resNew, err := quietWakeExplainPreparedJSON(ctx, ssdConn, mode, "qw_ssd_exp_new", liveSQL, roomID)
				if err != nil {
					t.Fatalf("ssd explain new (%s, %s): %v", roomID, mode, err)
				}
				oldBuf := resOld.Envelope.Plan.SharedHitBlks + resOld.Envelope.Plan.SharedReadBlks
				newBuf := resNew.Envelope.Plan.SharedHitBlks + resNew.Envelope.Plan.SharedReadBlks
				statsNew := quietWakeCollectPGStats(resNew.Envelope.Plan)
				tempW := max(resNew.Envelope.Plan.TempWrittenBlks, statsNew.MaxNodeTempWritten)
				t.Logf("random_page_cost=1.1 room=%-35s mode=%-18s | old_buf=%5d new_buf=%5d temp_w=%d visits=%.0f plan_ms=%.3f exec_ms=%.3f max_node_mem_kb=%d",
					roomID, mode, oldBuf, newBuf, tempW, statsNew.TotalVisits,
					resNew.Envelope.PlanningTime, resNew.Envelope.ExecutionTime, statsNew.MaxNodeMemKB)
				if tempW != 0 {
					t.Fatalf("unexpected temp spill under random_page_cost=1.1 (%s, %s): %d", roomID, mode, tempW)
				}
				if newBuf > oldBuf+100 {
					t.Fatalf("R3 exceeded Legacy by >100 buffers under random_page_cost=1.1 (%s, %s): new=%d old=%d",
						roomID, mode, newBuf, oldBuf)
				}
			}
		}
	})
}

const quietWakeWorkSeedSQL = `
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source)
VALUES ('pending_only', 'tenant_1', 'room_p1_zero_wake_2000_refs', 'actor_human_1', 'actor_agent_1', 'w', 'routine');

INSERT INTO rooms(id, tenant_id, name, created_by_actor_id)
SELECT id, 'tenant_1', id, 'actor_human_1'
FROM unnest(ARRAY['tail', 'tiny', 'big', 'many', 'unique_keys', 'same_key', 'large_refs']) id;
INSERT INTO agent_execution_contexts(context_key, tenant_id, agent_actor_id, agent_management_id,
 context_kind, target_residency, room_id, membership_epoch_id, room_kind)
SELECT 'ctx_'||id, tenant_id, 'actor_agent_1', 'agm_1', 'meta', 'active', id, 'ep_'||id, 'direct'
FROM rooms WHERE id IN ('many', 'unique_keys', 'same_key', 'large_refs');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source)
SELECT 'pending_'||id, tenant_id, id, 'actor_human_1', 'actor_agent_1', 'w', 'routine'
FROM rooms WHERE id IN ('tail', 'tiny', 'big', 'many', 'unique_keys', 'large_refs');
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at)
SELECT room||g, 'tenant_1', room, 'actor_human_1', 'h', '[{"type":"text","content":"h"}]',
 CASE WHEN room IN ('tail', 'big', 'tiny') THEN 'conversation' ELSE 'agent_runtime' END,
 '2026-01-01'::timestamptz+g*interval '1 second'
FROM (VALUES ('tail', 100001),('tiny', 1),('big', 20000),('many', 1),('same_key', 1),
             ('unique_keys', 49999),('large_refs', 20000)) AS spec(room, n)
CROSS JOIN LATERAL generate_series(1, n) g;
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at)
SELECT 'wake_'||room||g, 'tenant_1', room, 'actor_human_1', 'actor_agent_1', 'w', 'routine',
 '2026-01-02', room||CASE WHEN room='unique_keys' THEN g ELSE 1 END,
 '2026-01-01'::timestamptz+g*interval '1 second'
FROM (VALUES ('many', 5001),('same_key', 50000),('unique_keys', 49999)) AS spec(room, n)
CROSS JOIN LATERAL generate_series(1, n) g;
INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
SELECT 'run_'||room||g, 'ctx_'||room, 'succeeded', '{"type":"succeeded"}',
 '2026-01-02', '2026-01-02', '2026-01-02', '2026-01-02', 1, room
FROM (VALUES ('many', 128),('same_key', 1),('unique_keys', 1),('large_refs', 1)) AS spec(room, n)
CROSS JOIN LATERAL generate_series(1, n) g;
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
SELECT context_key, run_id, row_number() over (partition by context_key order by run_id),
 CASE WHEN status_room_id='large_refs' THEN jsonb_build_object('invocationMessageIds',
   (SELECT jsonb_agg('large_refs'||i) FROM generate_series(1, 20000) i)) ELSE '{}'::jsonb END,
 decode(repeat('a', 64), 'hex'), 'inbox', status_room_id||'1', 'handled', run_id
FROM agent_local_runs WHERE status_room_id IN ('many', 'same_key', 'unique_keys', 'large_refs');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
SELECT run_id, context_key, run_id, 'initial', 0, created_at
FROM agent_local_runs WHERE status_room_id IN ('many', 'same_key', 'unique_keys', 'large_refs');
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT 'reply_'||run_id, 'tenant_1', status_room_id, 'actor_agent_1', 'a', '[{"type":"text","content":"h"}]', 'conversation', run_id, '2026-01-03'
FROM agent_local_runs WHERE status_room_id IN ('many', 'same_key', 'unique_keys', 'large_refs');
`

// Run via make check-teamhub-integration. Exercise real prepared plans, including
// the pending queue that Deliver has already locked by the time it calls us.
func TestGetRoomLastConversationAtWorkPostgres(t *testing.T) {
	allowParallelIntegrationTest(t)
	pool := quietWakeOpenIsolatedPool(t)
	ctx := t.Context()
	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Release()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := conn.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("SET TIME ZONE 'UTC'; SET synchronize_seqscans=off; SET seq_page_cost=1")
	exec(quietWakePlanRegressionSeedSQL)
	exec(quietWakeWorkSeedSQL)
	exec("VACUUM ANALYZE")
	capture := &sqlCaptureDB{pool: pool}
	if _, err := store.New(capture).GetRoomLastConversationAt(ctx, "tiny"); err != nil {
		t.Fatal(err)
	}
	live := capture.lastSQL
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	at := func(seconds int) pgtype.Timestamptz {
		return pgtype.Timestamptz{Time: start.Add(time.Duration(seconds) * time.Second), Valid: true}
	}
	reply := at(2 * 86400)
	never := pgtype.Timestamptz{Valid: true, InfinityModifier: pgtype.NegativeInfinity}

	// Use work counts for pass/fail. Wall clock comparisons belong in benchmarks.
	type budget struct {
		buffers                     int64
		visits, joins, loops, wakes float64
	}
	check := func(name, room string, want pgtype.Timestamptz, limit budget) {
		for _, profile := range []struct{ name, settings string }{
			{"default", "SET work_mem='4MB'; SET hash_mem_multiplier=2; SET random_page_cost=4"},
			{"low", "SET work_mem='256kB'; SET hash_mem_multiplier=1; SET random_page_cost=4"},
			{"ssd", "SET work_mem='256kB'; SET hash_mem_multiplier=1; SET random_page_cost=1.1"},
		} {
			exec(profile.settings)
			for _, mode := range []string{"force_custom_plan", "force_generic_plan"} {
				t.Run(name+"/"+profile.name+"/"+mode, func(t *testing.T) {
					got, n, err := quietWakeQueryPrepared(ctx, conn, mode, "qw_result", live, room)
					if err != nil || n != 1 || !quietWakeTimestamptzEqual(got, want) {
						t.Fatalf("got %s (%d rows, %v), want one %s", quietWakeFormatTimestamptz(got), n, err, quietWakeFormatTimestamptz(want))
					}
					res, err := quietWakeExplainPreparedJSON(ctx, conn, mode, "qw_work", live, room)
					if err != nil {
						t.Fatal(err)
					}
					if res.GenericPlans+res.CustomPlans != 1 || (res.GenericPlans == 1) != (mode == "force_generic_plan") {
						t.Fatalf("wrong plan counts custom=%d generic=%d", res.CustomPlans, res.GenericPlans)
					}
					p := res.Envelope.Plan
					stats := quietWakeCollectPGStats(p)
					buffers := p.SharedHitBlks + p.SharedReadBlks
					t.Logf("plan=%.3f exec=%.3f buffers=%d temp=%d/%d visits=%.0f joins=%.0f max_loops=%.0f wakes=%.0f",
						res.Envelope.PlanningTime, res.Envelope.ExecutionTime, buffers, p.TempReadBlks, p.TempWrittenBlks,
						stats.TotalVisits, stats.JoinRows, stats.MaxLoops, stats.WakeVisits)
					if p.TempReadBlks != 0 || p.TempWrittenBlks != 0 || stats.MaxNodeTempWritten != 0 {
						t.Errorf("unexpected temporary I/O %d/%d", p.TempReadBlks, p.TempWrittenBlks)
					}
					if buffers > limit.buffers {
						t.Errorf("%d buffers > %d", buffers, limit.buffers)
					}
					if stats.TotalVisits > limit.visits || stats.JoinRows > limit.joins || stats.MaxLoops > limit.loops || stats.WakeVisits > limit.wakes {
						t.Errorf("plan work exceeded budget %+v", limit)
					}
				})
			}
		}
	}
	fast := budget{80, 500, 100, 8, 4}
	check("pending_2000", "room_p1_zero_wake_2000_refs", pgtype.Timestamptz{Time: time.Date(2026, 12, 20, 10, 5, 0, 0, time.UTC), Valid: true}, fast)
	check("pending_20000", "large_refs", reply, fast)
	check("same_50000", "same_key", never, fast)
	check("many_128x5001", "many", never, budget{1500, 10000, 2000, 160, 8})
	// Also force a miss in the ordered probe. The remaining 4,998 identical
	// keys must still be deduplicated before they reach the 128 Runs.
	exec("UPDATE proactive_pending_wakes SET message_id='unrelated' WHERE id IN ('wake_many1','wake_many2','wake_many3')")
	check("many_late_match", "many", never, budget{1500, 30000, 2000, 160, 5010})
	check("unique_first", "unique_keys", never, budget{2500, 110000, 100, 8, 4})
	for _, pos := range []string{"25000", "49999", "missing"} {
		exec("UPDATE agent_runtime_inputs SET source_message_id=$1 WHERE context_key='ctx_unique_keys'", "unique_keys"+pos)
		want := never
		if pos == "missing" {
			want = reply
		}
		check("unique_"+pos, "unique_keys", want, budget{5500, 220000, 100, 8, 50010})
	}
	// Only a top-level string is a reference. Neither scalar nor nested values
	// nor a pending entry can cause an exclusion.
	exec(`UPDATE agent_runtime_inputs SET source_message_id=NULL,
    payload='{"invocationMessageIds":[false,["unique_keys1"],null,{"id":"unique_keys1"},1]}'
    WHERE context_key='ctx_unique_keys'`)
	check("nested_miss", "unique_keys", reply, budget{5500, 220000, 100, 8, 50010})
	exec(`UPDATE agent_runtime_inputs SET payload='{"invocationMessageIds":[false,["nested"],"unique_keys1"]}'
    WHERE context_key='ctx_unique_keys'`)
	check("mixed_hit", "unique_keys", never, budget{2500, 110000, 100, 8, 4})

	exec(`INSERT INTO proactive_pending_wakes(id,tenant_id,room_id,author_actor_id,agent_actor_id,body,source,message_id,delivered_at,created_at)
    VALUES ('large_delivered','tenant_1','large_refs','actor_human_1','actor_agent_1','w','routine','large_refs1','2026-01-02','2026-01-02')`)
	large := budget{1500, 45000, 100, 8, 4}
	check("delivered_20000", "large_refs", never, large)
	exec("UPDATE proactive_pending_wakes SET message_id='missing' WHERE id='large_delivered'")
	check("miss_20000", "large_refs", reply, large)
	exec("UPDATE proactive_pending_wakes SET message_id='large_refs20000' WHERE id='large_delivered'")
	check("array_end_20000", "large_refs", never, large)
	exec("UPDATE messages SET message_kind='conversation' WHERE id='large_refs19999'")
	check("human_override_20000", "large_refs", reply, large)
	exec("UPDATE agent_runtime_inputs SET source_message_id='large_refs19999' WHERE context_key='ctx_large_refs'")
	check("direct_human_20000", "large_refs", reply, fast)

	prev := 0
	for _, size := range []int{0, 31, 32, 33, 128, 4096} {
		exec(`INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,created_at)
    SELECT 'hidden_'||g,'tenant_1','tail','actor_human_1','h','[{"type":"text","content":"h"}]','agent_runtime',
      '2026-01-04'::timestamptz+g*interval '1 second' FROM generate_series($1::int,$2::int) g`, prev+1, size)
		prev = size
		check(fmt.Sprintf("tail_%d", size), "tail", at(100001), budget{80 + int64(size)/8, 500 + float64(size)*2, 100, 8, 0})
	}

	// Exercise the actual extended protocol. Inspect all executions of this
	// query, even if the warm-up room makes PostgreSQL keep replanning it.
	exec("SET plan_cache_mode=auto; SET random_page_cost=4; SET work_mem='4MB'; SET hash_mem_multiplier=2")
	expected := map[string]pgtype.Timestamptz{"tiny": at(1), "big": at(20000), "many": never}
	for _, rooms := range [][2]string{{"big", "tiny"}, {"tiny", "big"}, {"many", "tiny"}} {
		t.Run("auto_"+rooms[0]+"_to_"+rooms[1], func(t *testing.T) {
			if err := conn.Conn().DeallocateAll(ctx); err != nil {
				t.Fatal(err)
			}
			queries := store.New(conn)
			for k := range 46 {
				room := rooms[0]
				if k >= 6 {
					room = rooms[1]
				}
				got, err := queries.GetRoomLastConversationAt(ctx, room)
				want := expected[room]
				if err != nil || !quietWakeTimestamptzEqual(got, want) {
					t.Fatalf("call %d room %s: %v %v", k, room, got, err)
				}
			}
			var custom, generic int
			if err := conn.QueryRow(ctx, `SELECT custom_plans,generic_plans FROM pg_prepared_statements WHERE statement=$1`, live).Scan(&custom, &generic); err != nil {
				t.Fatal(err)
			}
			t.Logf("custom=%d generic=%d", custom, generic)
			if custom+generic != 46 || generic < 40 {
				t.Errorf("expected cached plan after warm-up, custom=%d generic=%d", custom, generic)
			}
		})
	}
	exec("UPDATE messages SET message_kind='agent_runtime' WHERE room_id='tail' AND message_kind='conversation'")
	exec("VACUUM ANALYZE messages")
	check("tail_all_filtered", "tail", never, budget{12000, 220000, 100, 8, 0})
	// With parallel plans available a low-memory history lookup used to read
	// the entire messages table, even for an empty or runtime-only room.
	check("mixed_empty", "room_empty", never, budget{20, 250, 100, 8, 0})
	check("mixed_runtime_200", "room_only_runtime", never, budget{60, 1000, 100, 8, 0})
	check("mixed_runtime_7000", "room_p2_7000_interleaved_runtime", never, budget{7300, 20000, 100, 8, 0})

	// Use a separate 100,001-row room. Deleting the 4,096 newest rows from
	// tail leaves empty index pages that even a one-row lookup must traverse.
	exec(`INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at)
    SELECT 'sparse_'||id, tenant_id, 'room_empty', author_actor_id, body, segments, message_kind, created_at
    FROM messages WHERE room_id='tail' AND created_at<'2026-01-04'`)
	exec("VACUUM ANALYZE messages")
	sparse := budget{6000, 210000, 100, 8, 0}
	check("sparse_none", "room_empty", never, sparse)
	for _, pos := range []int{1, 50001, 100001} {
		id := fmt.Sprintf("sparse_tail%d", pos)
		exec("UPDATE messages SET message_kind='conversation' WHERE id=$1", id)
		limit := sparse
		if pos == 100001 {
			limit = budget{40, 250, 100, 8, 0}
		}
		check(id, "room_empty", at(pos), limit)
		exec("UPDATE messages SET message_kind='agent_runtime' WHERE id=$1", id)
	}
}

// TestGetRoomLastConversationAtMemoryBoundPostgres verifies R1 P2#1, R2 P2#1
// (50,000 interleaved undelivered/sparse wakes), and R2 P2#2 (50,000 distinct
// delivered wakes + matching agent_runtime messages with 8/9/40/duplicate refs
// and missing-human exclusion) under tight work_mem=256kB and
// hash_mem_multiplier=1: zero temp-file spills, bounded per-node EXPLAIN memory,
// and bounded buffers on every fast-path human-triggered room.
func TestGetRoomLastConversationAtMemoryBoundPostgres(t *testing.T) {
	allowParallelIntegrationTest(t)
	pool := quietWakeOpenIsolatedPool(t)
	ctx := t.Context()

	seedSQL := `
BEGIN;
INSERT INTO accounts(id, email, password_hash) VALUES ('acct_mem_1', 'mem1@plan.test', 'hash');
INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
  ('actor_mem_h1', 'tenant_mem', 'human', 'Mem H1', 'acct_mem_1', NULL),
  ('actor_mem_a1', 'tenant_mem', 'agent', 'Mem A1', NULL, 'mem_a1');
INSERT INTO agent_registrations(
  actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
  created_by_actor_id, agent_type, represented_human_actor_id, computer_id, local_runtime_type, workspace_grant_id
) VALUES
  ('actor_mem_a1', 'tenant_mem', 'agm_mem_1', 'active', 'Mem', 'local/qwen', 'actor_mem_h1', 'anotherme', 'actor_mem_h1', 'comp_1', 'pi', 'grant_1');
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES
  ('room_mem_50k_same_key',               'tenant_mem', '50k Same-Key Wakes',                'actor_mem_h1'),
  ('room_mem_50k_distinct',               'tenant_mem', '50k Distinct Wakes',                'actor_mem_h1'),
  ('room_mem_50k_intlv_undeliv',          'tenant_mem', '50k Intlv Undeliv Direct Human',    'actor_mem_h1'),
  ('room_mem_50k_sparse_deliv',           'tenant_mem', '50k Sparse Deliv Direct Human',     'actor_mem_h1'),
  ('room_mem_50k_undeliv_arr_human',      'tenant_mem', '50k Intlv Undeliv 9-Ref Human',     'actor_mem_h1'),
  ('room_mem_50k_8refs_tail_human',       'tenant_mem', '50k Deliv 8-Ref Tail Human',        'actor_mem_h1'),
  ('room_mem_50k_9refs_tail_human',       'tenant_mem', '50k Deliv 9-Ref Tail Human',        'actor_mem_h1'),
  ('room_mem_50k_40refs_tail_human',      'tenant_mem', '50k Deliv 40-Ref Tail Human',       'actor_mem_h1'),
  ('room_mem_50k_40refs_head_human',      'tenant_mem', '50k Deliv 40-Ref Head Human',       'actor_mem_h1'),
  ('room_mem_50k_dup_nonstr_tail_human',  'tenant_mem', '50k Deliv Dup NonStr Tail Human',   'actor_mem_h1'),
  ('room_mem_50k_9refs_missing_human',    'tenant_mem', '50k Deliv 9-Ref Missing Human',     'actor_mem_h1'),
  ('room_mem_50k_over32_rt_9refs_human',  'tenant_mem', '50k Deliv Over32 RT 9-Ref Human',   'actor_mem_h1');

INSERT INTO agent_execution_contexts(
  context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
  target_residency, room_id, membership_epoch_id, room_kind
)
SELECT 'ctx_' || r.id, r.tenant_id, 'actor_mem_a1', 'agm_mem_1', 'meta', 'active', r.id, 'ep_' || r.id, 'direct'
FROM rooms r;

INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
SELECT 'run_' || r.id, 'ctx_' || r.id, 'succeeded', '{"type":"succeeded"}'::jsonb,
       '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, r.id
FROM rooms r;

-- 1 & 2) R1 P2#1: 50,000 same-key and 50,000 distinct-key delivered wakes (excluded -> -infinity)
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at) VALUES
  ('msg_mem_same_w', 'tenant_mem', 'room_mem_50k_same_key', 'actor_mem_h1', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 09:00:00+00'),
  ('msg_mem_same_a', 'tenant_mem', 'room_mem_50k_same_key', 'actor_mem_a1', 'a', '[{"type":"text","content":"a"}]'::jsonb, 'conversation', 'run_room_mem_50k_same_key', '2026-12-20 10:00:00+00'),
  ('msg_mem_dist_w', 'tenant_mem', 'room_mem_50k_distinct', 'actor_mem_h1', 'w', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', NULL, '2026-12-20 09:00:00+00'),
  ('msg_mem_dist_a', 'tenant_mem', 'room_mem_50k_distinct', 'actor_mem_a1', 'a', '[{"type":"text","content":"a"}]'::jsonb, 'conversation', 'run_room_mem_50k_distinct', '2026-12-20 10:00:00+00');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id) VALUES
  ('ctx_room_mem_50k_same_key', 'inp_mem_same', 1, '{}'::jsonb, decode(repeat('a', 64), 'hex'), 'inbox', 'msg_mem_same_w', 'handled', 'run_room_mem_50k_same_key'),
  ('ctx_room_mem_50k_distinct', 'inp_mem_dist', 1, '{}'::jsonb, decode(repeat('b', 64), 'hex'), 'inbox', 'msg_mem_dist_w', 'handled', 'run_room_mem_50k_distinct');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at) VALUES
  ('run_room_mem_50k_same_key', 'ctx_room_mem_50k_same_key', 'inp_mem_same', 'initial', 0, '2026-12-20 09:59:00+00'),
  ('run_room_mem_50k_distinct', 'ctx_room_mem_50k_distinct', 'inp_mem_dist', 'initial', 0, '2026-12-20 09:59:00+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at)
SELECT format('wake_same_%s', g), 'tenant_mem', 'room_mem_50k_same_key', 'actor_mem_h1', 'actor_mem_a1', 'w', 'routine',
       '2026-12-20 09:00:00+00'::timestamptz + (g * interval '1 millisecond'), 'msg_mem_same_w',
       '2026-12-20 09:00:00+00'::timestamptz + (g * interval '1 millisecond')
FROM generate_series(1, 50000) g;
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at)
SELECT format('wake_dist_%s', g), 'tenant_mem', 'room_mem_50k_distinct', 'actor_mem_h1', 'actor_mem_a1', 'w', 'routine',
       '2026-12-20 09:00:00+00'::timestamptz + (g * interval '1 millisecond'),
       CASE WHEN g = 50000 THEN 'msg_mem_dist_w' ELSE format('msg_mem_dist_%s', g) END,
       '2026-12-20 09:00:00+00'::timestamptz + (g * interval '1 millisecond')
FROM generate_series(1, 50000) g;

-- 3, 4, 5) R2 P2#1 full 50,000 interleaved (i*7919%50000)s undelivered / sparse delivered wakes
DO $$
DECLARE
  rm text;
BEGIN
  FOREACH rm IN ARRAY ARRAY['room_mem_50k_intlv_undeliv', 'room_mem_50k_sparse_deliv', 'room_mem_50k_undeliv_arr_human'] LOOP
    INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at)
    SELECT format('wake_%s_%s', rm, i), 'tenant_mem', rm, 'actor_mem_h1', 'actor_mem_a1', 'w', 'routine',
           CASE WHEN rm = 'room_mem_50k_sparse_deliv' AND i = 1 THEN '2026-12-20 00:00:00+00'::timestamptz ELSE NULL END,
           CASE WHEN rm = 'room_mem_50k_sparse_deliv' AND i = 1 THEN format('msg_%s_w_1', rm) ELSE NULL END,
           '2026-12-20 00:00:00+00'::timestamptz + (((i * 7919) % 50000) * interval '1 second')
    FROM generate_series(1, 50000) i;

    INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
    VALUES ('zzz_' || rm || '_human', 'tenant_mem', rm, 'actor_mem_h1', 'hi', '[{"type":"text","content":"hi"}]'::jsonb, 'conversation', NULL, '2026-12-21 09:50:00+00');

    IF rm = 'room_mem_50k_undeliv_arr_human' THEN
      INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
      SELECT format('aaa_%s_rt_%s', rm, lpad(g::text, 2, '0')), 'tenant_mem', rm, 'actor_mem_h1', 'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL,
             '2026-12-21 09:00:00+00'::timestamptz + (g * interval '1 second')
      FROM generate_series(1, 8) g;
      INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
      VALUES ('ctx_' || rm, 'inp_' || rm, 1,
        jsonb_build_object('invocationMessageIds', (SELECT jsonb_agg(format('aaa_%s_rt_%s', rm, lpad(g::text, 2, '0'))) FROM generate_series(1, 8) g) || jsonb_build_array('zzz_' || rm || '_human')),
        decode(repeat('c', 64), 'hex'), 'inbox', NULL, 'handled', 'run_' || rm);
    ELSE
      INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
      VALUES ('ctx_' || rm, 'inp_' || rm, 1,
        jsonb_build_object('invocationMessageIds', jsonb_build_array('zzz_' || rm || '_human')),
        decode(repeat('c', 64), 'hex'), 'inbox', 'zzz_' || rm || '_human', 'handled', 'run_' || rm);
    END IF;

    INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
    VALUES ('run_' || rm, 'ctx_' || rm, 'inp_' || rm, 'initial', 0, '2026-12-21 09:55:00+00');
    INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
    VALUES ('msg_' || rm || '_ans', 'tenant_mem', rm, 'actor_mem_a1', 'reply', '[{"type":"text","content":"reply"}]'::jsonb, 'conversation', 'run_' || rm, '2026-12-21 10:00:00+00');
  END LOOP;

  -- 6..12) R2 P2#2: 50,000 distinct delivered wakes with matching agent_runtime rows
  -- (exact 50k runtime rows seeded for 9-ref tail human and 9-ref missing human;
  -- referenced runtime rows + 50k distinct delivered wakes for the remaining shapes).
  FOREACH rm IN ARRAY ARRAY[
    'room_mem_50k_8refs_tail_human',
    'room_mem_50k_9refs_tail_human',
    'room_mem_50k_40refs_tail_human',
    'room_mem_50k_40refs_head_human',
    'room_mem_50k_dup_nonstr_tail_human',
    'room_mem_50k_9refs_missing_human',
    'room_mem_50k_over32_rt_9refs_human'
  ] LOOP
    INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at)
    SELECT format('wake_%s_%s', rm, lpad(g::text, 5, '0')), 'tenant_mem', rm, 'actor_mem_h1', 'actor_mem_a1', 'w', 'routine',
           '2026-12-20 00:00:00+00'::timestamptz + (g * interval '1 millisecond'),
           format('aaa_%s_rt_%s', rm, lpad(g::text, 5, '0')),
           '2026-12-20 00:00:00+00'::timestamptz + (g * interval '1 millisecond')
    FROM generate_series(1, 50000) g;

    INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
    SELECT format('aaa_%s_rt_%s', rm, lpad(g::text, 5, '0')), 'tenant_mem', rm, 'actor_mem_h1', 'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL,
           '2026-12-20 00:00:00+00'::timestamptz + (g * interval '1 millisecond')
    FROM generate_series(
      1,
      CASE WHEN rm IN ('room_mem_50k_9refs_tail_human', 'room_mem_50k_9refs_missing_human') THEN 50000 ELSE 40 END
    ) g;

    INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
    VALUES ('zzz_' || rm || '_human', 'tenant_mem', rm, 'actor_mem_h1', 'hi', '[{"type":"text","content":"hi"}]'::jsonb, 'conversation', NULL, '2026-12-21 09:50:00+00');

    INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
    VALUES ('ctx_' || rm, 'inp_' || rm, 1,
      jsonb_build_object('invocationMessageIds',
        CASE rm
          WHEN 'room_mem_50k_8refs_tail_human' THEN
            (SELECT jsonb_agg(format('aaa_%s_rt_%s', rm, lpad(g::text, 5, '0'))) FROM generate_series(1, 7) g) || jsonb_build_array('zzz_' || rm || '_human')
          WHEN 'room_mem_50k_9refs_tail_human' THEN
            (SELECT jsonb_agg(format('aaa_%s_rt_%s', rm, lpad(g::text, 5, '0'))) FROM generate_series(1, 8) g) || jsonb_build_array('zzz_' || rm || '_human')
          WHEN 'room_mem_50k_40refs_tail_human' THEN
            (SELECT jsonb_agg(format('aaa_%s_rt_%s', rm, lpad(g::text, 5, '0'))) FROM generate_series(1, 39) g) || jsonb_build_array('zzz_' || rm || '_human')
          WHEN 'room_mem_50k_40refs_head_human' THEN
            jsonb_build_array('zzz_' || rm || '_human') || (SELECT jsonb_agg(format('aaa_%s_rt_%s', rm, lpad(g::text, 5, '0'))) FROM generate_series(1, 39) g)
          WHEN 'room_mem_50k_dup_nonstr_tail_human' THEN
            (SELECT jsonb_agg(format('aaa_%s_rt_00001', rm)) FROM generate_series(1, 100)) || '[null, 123, true, ["nested"], {"id":"x"}]'::jsonb || jsonb_build_array('zzz_' || rm || '_human')
          WHEN 'room_mem_50k_9refs_missing_human' THEN
            (SELECT jsonb_agg(format('aaa_%s_rt_%s', rm, lpad(g::text, 5, '0'))) FROM generate_series(1, 9) g)
          ELSE
            (SELECT jsonb_agg(format('aaa_%s_rt_%s', rm, lpad(g::text, 5, '0'))) FROM generate_series(1, 8) g) || jsonb_build_array('zzz_' || rm || '_human')
        END
      ),
      decode(repeat('d', 64), 'hex'), 'inbox', format('aaa_%s_rt_00001', rm), 'handled', 'run_' || rm);

    INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
    VALUES ('run_' || rm, 'ctx_' || rm, 'inp_' || rm, 'initial', 0, '2026-12-21 09:55:00+00');

    INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
    VALUES ('msg_' || rm || '_ans', 'tenant_mem', rm, 'actor_mem_a1', 'reply', '[{"type":"text","content":"reply"}]'::jsonb, 'conversation', 'run_' || rm, '2026-12-21 10:00:00+00');

    IF rm = 'room_mem_50k_over32_rt_9refs_human' THEN
      INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
      SELECT format('msg_%s_top_%s', rm, lpad(g::text, 2, '0')), 'tenant_mem', rm, 'actor_mem_h1', 'top', '[{"type":"text","content":"top"}]'::jsonb, 'agent_runtime', NULL,
             '2026-12-21 10:01:00+00'::timestamptz + (g * interval '1 second')
      FROM generate_series(1, 40) g;
    END IF;
  END LOOP;
END $$;
COMMIT;
`
	if _, err := pool.Exec(ctx, seedSQL); err != nil {
		t.Fatalf("seed 50k wakes dataset: %v", err)
	}
	if _, err := pool.Exec(ctx, "VACUUM ANALYZE"); err != nil {
		t.Fatalf("VACUUM ANALYZE: %v", err)
	}

	capture := &sqlCaptureDB{pool: pool}
	capturedQueries := store.New(capture)
	if _, err := capturedQueries.GetRoomLastConversationAt(ctx, "room_mem_50k_same_key"); err != nil {
		t.Fatalf("capture live SQL: %v", err)
	}
	liveSQL := capture.lastSQL

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer func() {
		_, _ = conn.Exec(ctx, "RESET work_mem; RESET hash_mem_multiplier; RESET random_page_cost; RESET seq_page_cost; SET plan_cache_mode = default;", pgx.QueryExecModeSimpleProtocol)
		conn.Release()
	}()
	if _, err := conn.Exec(ctx, "SET work_mem = '256kB'; SET hash_mem_multiplier = 1; SET random_page_cost = 4; SET seq_page_cost = 1;", pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatalf("configure tight work_mem and planner costs: %v", err)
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
	tsReply := mustTime("2026-12-21T10:00:00Z")
	tsHuman := mustTime("2026-12-21T09:50:00Z")

	type memSpec struct {
		roomID                string
		want                  pgtype.Timestamptz
		maxBuffers            int64 // 0 = no strict buffer cap (full 50k wake scan expected)
		maxNodeMemKB          int64
		expectStage2CTEUnused bool
		expectWakeScanUnused  bool
	}
	memSpecs := []memSpec{
		{roomID: "room_mem_50k_same_key", want: negInf, maxNodeMemKB: 512},
		{roomID: "room_mem_50k_distinct", want: negInf, maxNodeMemKB: 512},
		{roomID: "room_mem_50k_intlv_undeliv", want: tsReply, maxBuffers: 40, maxNodeMemKB: 512, expectStage2CTEUnused: true},
		{roomID: "room_mem_50k_sparse_deliv", want: tsReply, maxBuffers: 40, maxNodeMemKB: 512, expectStage2CTEUnused: true},
		{roomID: "room_mem_50k_undeliv_arr_human", want: tsReply, maxBuffers: 120, maxNodeMemKB: 512, expectStage2CTEUnused: true},
		{roomID: "room_mem_50k_8refs_tail_human", want: tsReply, maxBuffers: 120, maxNodeMemKB: 512, expectStage2CTEUnused: true},
		{roomID: "room_mem_50k_9refs_tail_human", want: tsReply, maxBuffers: 120, maxNodeMemKB: 512, expectStage2CTEUnused: true},
		{roomID: "room_mem_50k_40refs_tail_human", want: tsReply, maxBuffers: 300, maxNodeMemKB: 512, expectStage2CTEUnused: true},
		{roomID: "room_mem_50k_40refs_head_human", want: tsReply, maxBuffers: 300, maxNodeMemKB: 512, expectStage2CTEUnused: true},
		{roomID: "room_mem_50k_dup_nonstr_tail_human", want: tsReply, maxBuffers: 120, maxNodeMemKB: 512, expectStage2CTEUnused: true},
		{roomID: "room_mem_50k_9refs_missing_human", want: tsHuman, maxNodeMemKB: 512},
		{roomID: "room_mem_50k_over32_rt_9refs_human", want: tsReply, maxBuffers: 300, maxNodeMemKB: 512, expectWakeScanUnused: true},
	}

	for _, sp := range memSpecs {
		for _, mode := range []string{"force_custom_plan", "force_generic_plan"} {
			t.Run(sp.roomID+"/"+mode, func(t *testing.T) {
				gotNew, newRows, err := quietWakeQueryPrepared(ctx, conn, mode, "qw_mem_new", liveSQL, sp.roomID)
				if err != nil {
					t.Fatalf("execute new (%s, %s): %v", sp.roomID, mode, err)
				}
				gotOld, oldRows, err := quietWakeQueryPrepared(ctx, conn, mode, "qw_mem_old", legacyGetRoomLastConversationAtSQL, sp.roomID)
				if err != nil {
					t.Fatalf("execute legacy (%s, %s): %v", sp.roomID, mode, err)
				}
				if newRows != 1 || oldRows != 1 || !quietWakeTimestamptzEqual(gotNew, gotOld) || !quietWakeTimestamptzEqual(gotNew, sp.want) {
					t.Fatalf("memory room parity mismatch (%s, %s): new=%s(%d) old=%s(%d) want=%s",
						sp.roomID, mode, quietWakeFormatTimestamptz(gotNew), newRows, quietWakeFormatTimestamptz(gotOld), oldRows, quietWakeFormatTimestamptz(sp.want))
				}

				resNew, err := quietWakeExplainPreparedJSON(ctx, conn, mode, "qw_mem_explain", liveSQL, sp.roomID)
				if err != nil {
					t.Fatalf("explain new (%s, %s): %v", sp.roomID, mode, err)
				}
				stats := quietWakeCollectPGStats(resNew.Envelope.Plan)
				newBuf := resNew.Envelope.Plan.SharedHitBlks + resNew.Envelope.Plan.SharedReadBlks
				tempW := max(resNew.Envelope.Plan.TempWrittenBlks, stats.MaxNodeTempWritten)
				t.Logf("room=%-34s mode=%-18s | buf=%5d temp_w=%d visits=%.0f plan_ms=%.3f exec_ms=%.3f max_node_mem_kb=%d (limit=%d)",
					sp.roomID, mode, newBuf, tempW, stats.TotalVisits,
					resNew.Envelope.PlanningTime, resNew.Envelope.ExecutionTime, stats.MaxNodeMemKB, sp.maxNodeMemKB)

				if tempW != 0 {
					t.Fatalf("temp file spill exceeded zero bound (%s, %s): temp_written_blocks=%d\nplan=%s",
						sp.roomID, mode, tempW, resNew.RawJSON)
				}
				if stats.MaxNodeMemKB > sp.maxNodeMemKB {
					t.Fatalf("EXPLAIN node peak memory exceeded bound (%s, %s): %d kB > %d kB\nplan=%s",
						sp.roomID, mode, stats.MaxNodeMemKB, sp.maxNodeMemKB, resNew.RawJSON)
				}
				if sp.maxBuffers > 0 && newBuf > sp.maxBuffers {
					t.Fatalf("shared buffers exceeded budget (%s, %s): %d > %d\nplan=%s",
						sp.roomID, mode, newBuf, sp.maxBuffers, resNew.RawJSON)
				}
				if sp.expectStage2CTEUnused {
					if loops, ok := quietWakeFindPGCTELoops(resNew.Envelope.Plan, "CTE room_conv"); ok && loops != 0 {
						t.Fatalf("expected Stage 2 CTE room_conv to stay unexecuted on %s (%s), got loops=%.0f",
							sp.roomID, mode, loops)
					}
				}
				if sp.expectWakeScanUnused && stats.WakeVisits > 1 {
					t.Fatalf("expected at most one wake probe on %s (%s), got %.0f visits", sp.roomID, mode, stats.WakeVisits)
				}
			})
		}
	}
}

// TestGetRoomLastConversationAtHistoryPostgres grows unrelated rooms while
// keeping the buried conversation and its 100,001-row runtime tail fixed.
func TestGetRoomLastConversationAtHistoryPostgres(t *testing.T) {
	allowParallelIntegrationTest(t)
	pool := quietWakeOpenIsolatedPool(t)
	ctx := t.Context()
	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Release()
	exec := func(sql string) {
		t.Helper()
		if _, err := conn.Exec(ctx, sql, pgx.QueryExecModeSimpleProtocol); err != nil {
			t.Fatal(err)
		}
	}
	exec(`SET TIME ZONE 'UTC';
SET max_parallel_workers_per_gather=2;
SET random_page_cost=4;
SET seq_page_cost=1;
INSERT INTO accounts(id,email,password_hash) VALUES ('acct_1','history@plan.test','hash');
INSERT INTO actors(id,tenant_id,kind,display_name,account_id)
VALUES ('actor_human_1','tenant_1','human','Human','acct_1');
INSERT INTO rooms(id,tenant_id,name,created_by_actor_id)
SELECT r,'tenant_1',r,'actor_human_1'
FROM unnest(ARRAY['allfilt','humantip','noqual','hot','cold','tiny','chatter','noise']) t(r)`)
	seed := func(rooms string) {
		t.Helper()
		exec(`INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,created_at)
SELECT r||'_'||g,'tenant_1',r,'actor_human_1','hi','[{"type":"text","content":"hi"}]',
       CASE WHEN g=hit OR r='hot' THEN 'conversation' ELSE 'agent_runtime' END,
       '2026-01-01'::timestamptz+g*interval '1 second'
FROM (VALUES ` + rooms + `) rooms(r,n,hit)
CROSS JOIN LATERAL generate_series(1,n) g`)
		exec("VACUUM ANALYZE messages")
	}
	seed(`('hot',8000,1),('cold',120,1),('tiny',1,1),('chatter',36,3),('noise',8000,0),('allfilt',100002,1)`)
	capture := &sqlCaptureDB{pool: pool}
	if _, err := store.New(capture).GetRoomLastConversationAt(ctx, "tiny"); err != nil {
		t.Fatal(err)
	}
	at := func(seconds int) pgtype.Timestamptz {
		return pgtype.Timestamptz{Time: time.Date(2026, 1, 1, 0, 0, seconds, 0, time.UTC), Valid: true}
	}
	check := func(stage, room string, want pgtype.Timestamptz, maxVisits float64, maxBuffers int64) {
		t.Helper()
		for _, profile := range []struct{ name, settings string }{
			{"default", "SET work_mem='4MB'; SET hash_mem_multiplier=2"},
			{"low", "SET work_mem='256kB'; SET hash_mem_multiplier=1"},
		} {
			exec(profile.settings)
			for _, mode := range []string{"force_custom_plan", "force_generic_plan"} {
				t.Run(stage+"/"+room+"/"+profile.name+"/"+mode, func(t *testing.T) {
					got, rows, err := quietWakeQueryPrepared(ctx, conn, mode, "history_result", capture.lastSQL, room)
					if err != nil || rows != 1 || !quietWakeTimestamptzEqual(got, want) {
						t.Fatalf("got %s (%d rows, %v), want one %s", quietWakeFormatTimestamptz(got), rows, err, quietWakeFormatTimestamptz(want))
					}
					res, err := quietWakeExplainPreparedJSON(ctx, conn, mode, "history_plan", capture.lastSQL, room)
					if err != nil {
						t.Fatal(err)
					}
					p := res.Envelope.Plan
					stats := quietWakeCollectPGStats(p)
					buffers := p.SharedHitBlks + p.SharedReadBlks
					t.Logf("visits=%.0f buffers=%d temp=%d/%d max_loops=%.0f", stats.TotalVisits, buffers, p.TempReadBlks, p.TempWrittenBlks, stats.MaxLoops)
					if stats.TotalVisits > maxVisits || buffers > maxBuffers || p.TempReadBlks != 0 || p.TempWrittenBlks != 0 {
						t.Errorf("history exceeded %.0f visits, %d buffers or zero temporary blocks", maxVisits, maxBuffers)
					}
				})
			}
		}
	}
	// Allow one index entry and one heap visit per target message plus
	// bounded probes. A scan of all 316,161 rows cannot meet this budget.
	check("before", "allfilt", at(1), 220000, 5000)
	seed(`('humantip',100001,100001),('noqual',100001,0)`)
	check("after", "allfilt", at(1), 220000, 5000)
	check("after", "noqual", pgtype.Timestamptz{Valid: true, InfinityModifier: pgtype.NegativeInfinity}, 220000, 5000)
	check("after", "humantip", at(100001), 250, 40)
}
