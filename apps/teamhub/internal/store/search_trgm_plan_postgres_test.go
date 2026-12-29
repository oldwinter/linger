package store_test

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type searchExplainEnvelope struct {
	Plan          searchExplainNode `json:"Plan"`
	ExecutionTime float64           `json:"Execution Time"`
}

type searchExplainNode struct {
	NodeType             string              `json:"Node Type"`
	RelationName         string              `json:"Relation Name,omitempty"`
	IndexName            string              `json:"Index Name,omitempty"`
	ScanDirection        string              `json:"Scan Direction,omitempty"`
	IndexCond            string              `json:"Index Cond,omitempty"`
	CTEName              string              `json:"CTE Name,omitempty"`
	ActualLoops          float64             `json:"Actual Loops,omitempty"`
	ActualRows           float64             `json:"Actual Rows,omitempty"`
	RowsRemovedByFilter  float64             `json:"Rows Removed by Filter,omitempty"`
	RowsRemovedByRecheck float64             `json:"Rows Removed by Index Recheck,omitempty"`
	SharedHit            int64               `json:"Shared Hit Blocks,omitempty"`
	SharedRead           int64               `json:"Shared Read Blocks,omitempty"`
	Plans                []searchExplainNode `json:"Plans,omitempty"`
}

type searchExplainStats struct {
	Envelope     searchExplainEnvelope
	GenericPlans int64
	CustomPlans  int64
}

type executedMessageScan struct {
	NodeType      string
	IndexName     string
	ScanDirection string
	IndexCond     string
	Loops         float64
	Rows          float64
	Removed       float64
	RecheckDrop   float64
	SharedHit     int64
	SharedRead    int64
}

type searchPlanSummary struct {
	MessageScans   []executedMessageScan
	CTEScans       map[string]float64
	TrgmScans      []executedMessageScan
	RoomIdxScans   []executedMessageScan
	MessageSeqScan int
}

func inspectExecutedPlan(node searchExplainNode, out *searchPlanSummary) {
	if node.ActualLoops > 0 {
		if node.CTEName != "" {
			if out.CTEScans == nil {
				out.CTEScans = make(map[string]float64)
			}
			out.CTEScans[node.CTEName] += node.ActualLoops
		}
		if node.RelationName == "messages" || node.IndexName == "messages_conversation_body_trgm_idx" || node.IndexName == "messages_room_created_idx" {
			scan := executedMessageScan{
				NodeType:      node.NodeType,
				IndexName:     node.IndexName,
				ScanDirection: node.ScanDirection,
				IndexCond:     node.IndexCond,
				Loops:         node.ActualLoops,
				Rows:          node.ActualRows,
				Removed:       node.RowsRemovedByFilter,
				RecheckDrop:   node.RowsRemovedByRecheck,
				SharedHit:     node.SharedHit,
				SharedRead:    node.SharedRead,
			}
			out.MessageScans = append(out.MessageScans, scan)
			if node.NodeType == "Seq Scan" && node.RelationName == "messages" {
				out.MessageSeqScan++
			}
			if node.IndexName == "messages_conversation_body_trgm_idx" {
				out.TrgmScans = append(out.TrgmScans, scan)
			}
			if node.IndexName == "messages_room_created_idx" {
				out.RoomIdxScans = append(out.RoomIdxScans, scan)
			}
		}
	}
	for _, child := range node.Plans {
		inspectExecutedPlan(child, out)
	}
}

func formatMessageScans(scans []executedMessageScan) string {
	parts := make([]string, 0, len(scans))
	for _, s := range scans {
		idx := s.IndexName
		if idx == "" {
			idx = "messages"
		}
		dir := ""
		if s.ScanDirection != "" {
			dir = " dir=" + s.ScanDirection
		}
		parts = append(parts, fmt.Sprintf("%s(%s%s loops=%.0f rows=%.0f total_rows=%.0f filtered=%.0f total_filtered=%.0f recheck=%.0f hit=%d read=%d)",
			s.NodeType, idx, dir, s.Loops, s.Rows, s.Rows*s.Loops, s.Removed, s.Removed*s.Loops, s.RecheckDrop*s.Loops, s.SharedHit, s.SharedRead))
	}
	if len(parts) == 0 {
		return "none"
	}
	return strings.Join(parts, "; ")
}

func formatSearchSQLLiteral(arg any) (string, error) {
	switch v := arg.(type) {
	case string:
		return "'" + strings.ReplaceAll(v, "'", "''") + "'::text", nil
	case int32:
		return fmt.Sprintf("%d::int", v), nil
	default:
		return "", fmt.Errorf("unsupported EXECUTE arg type %T", arg)
	}
}

func runPreparedSearchExplain(
	ctx context.Context,
	pool *pgxpool.Pool,
	mode, stmtName, selectSQL string,
	warmupRuns int,
	args ...any,
) (stats searchExplainStats, retErr error) {
	formatted := make([]string, len(args))
	for i, arg := range args {
		lit, err := formatSearchSQLLiteral(arg)
		if err != nil {
			return searchExplainStats{}, err
		}
		formatted[i] = lit
	}

	conn, err := pool.Acquire(ctx)
	if err != nil {
		return searchExplainStats{}, err
	}
	defer conn.Release()

	if _, err := conn.Exec(ctx, "SET plan_cache_mode = "+mode, pgx.QueryExecModeSimpleProtocol); err != nil {
		return searchExplainStats{}, fmt.Errorf("set plan_cache_mode=%s: %w", mode, err)
	}
	defer func() {
		if _, resetErr := conn.Exec(ctx, "RESET plan_cache_mode", pgx.QueryExecModeSimpleProtocol); resetErr != nil && retErr == nil {
			retErr = fmt.Errorf("reset plan_cache_mode: %w", resetErr)
		}
	}()

	prepIdent := pgx.Identifier{stmtName}.Sanitize()
	prepSQL := fmt.Sprintf("PREPARE %s (text, text, text, text, text, int) AS %s", prepIdent, selectSQL)
	if _, err := conn.Exec(ctx, prepSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
		return searchExplainStats{}, fmt.Errorf("prepare %s: %w", stmtName, err)
	}
	defer func() {
		if _, deallocErr := conn.Exec(ctx, "DEALLOCATE "+prepIdent, pgx.QueryExecModeSimpleProtocol); deallocErr != nil && retErr == nil {
			retErr = fmt.Errorf("deallocate %s: %w", stmtName, deallocErr)
		}
	}()

	argList := strings.Join(formatted, ", ")
	for range warmupRuns {
		if _, err := conn.Exec(ctx, fmt.Sprintf("EXECUTE %s(%s)", prepIdent, argList), pgx.QueryExecModeSimpleProtocol); err != nil {
			return searchExplainStats{}, fmt.Errorf("warmup execute %s: %w", stmtName, err)
		}
	}

	execSQL := fmt.Sprintf("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE %s(%s)", prepIdent, argList)
	var raw []byte
	if err := conn.QueryRow(ctx, execSQL, pgx.QueryExecModeSimpleProtocol).Scan(&raw); err != nil {
		return searchExplainStats{}, fmt.Errorf("explain execute %s: %w", stmtName, err)
	}
	var plans []searchExplainEnvelope
	if err := json.Unmarshal(raw, &plans); err != nil {
		return searchExplainStats{}, err
	}
	if len(plans) == 0 {
		return searchExplainStats{}, fmt.Errorf("empty EXPLAIN JSON result")
	}

	var genericPlans, customPlans int64
	if err := conn.QueryRow(
		ctx,
		"SELECT generic_plans, custom_plans FROM pg_prepared_statements WHERE name = $1",
		stmtName,
	).Scan(&genericPlans, &customPlans); err != nil {
		return searchExplainStats{}, fmt.Errorf("inspect pg_prepared_statements(%s): %w", stmtName, err)
	}

	return searchExplainStats{
		Envelope:     plans[0],
		GenericPlans: genericPlans,
		CustomPlans:  customPlans,
	}, nil
}

// TestSearchTenantMessagesForAccountPreparedExplainSplitAndTrgm seeds #2720
// scale with one 5,000-message hot room plus 449 additional rooms (27,450
// tenant conversation messages plus non-conversation, card-context, and
// cross-tenant decoys). It verifies under auto, force_custom_plan, and
// force_generic_plan:
//  1. Single-room common short queries ("ok", "note") with deep cursor walk
//     only messages_room_created_idx backward with early LIMIT stop and NEVER
//     materialize the tenant-wide matched CTE or scan messages_conversation_body_trgm_idx.
//  2. Unauthorized single-room queries perform zero scans on messages.
//  3. Cross-room selective long queries use messages_conversation_body_trgm_idx
//     once (loops=1, 0 Seq Scan on messages) and stay exact when pg_trgm is absent.
func TestSearchTenantMessagesForAccountPreparedExplainSplitAndTrgm(t *testing.T) {
	pool := searchPostgresSuite.Pool(t)
	ctx := t.Context()

	exec := func(sqlText string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sqlText, args...); err != nil {
			t.Fatalf("exec failed: %v", err)
		}
	}

	exec(`INSERT INTO accounts (id, email, password_hash) VALUES ('acc_plan_1', 'plan1@example.com', 'x'), ('acc_plan_2', 'plan2@example.com', 'x'), ('acc_plan_3', 'plan3@example.com', 'x')`)
	exec(`
INSERT INTO actors (id, tenant_id, kind, account_id, display_name, handle) VALUES
  ('act_plan_1', 'ten_plan_1', 'human', 'acc_plan_1', 'Alice Plan', NULL),
  ('act_plan_1_bob', 'ten_plan_1', 'human', 'acc_plan_3', 'Bob Tenant1', NULL),
  ('act_plan_2', 'ten_plan_2', 'human', 'acc_plan_2', 'Bob Tenant2', NULL)`)
	exec(`
INSERT INTO rooms (id, tenant_id, name, created_by_actor_id)
SELECT 'room_plan_1_' || g, 'ten_plan_1', 'Room ' || g, 'act_plan_1'
FROM generate_series(1, 450) g`)
	exec(`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES ('room_plan_1_bob', 'ten_plan_1', 'Bob Private', 'act_plan_1_bob')`)
	exec(`
INSERT INTO rooms (id, tenant_id, name, created_by_actor_id)
SELECT 'room_plan_2_' || g, 'ten_plan_2', 'Other Room ' || g, 'act_plan_2'
FROM generate_series(1, 50) g`)
	exec(`
INSERT INTO room_members (tenant_id, room_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT 'ten_plan_1', 'room_plan_1_' || g, 'act_plan_1', 'owner', 'act_plan_1', 'ep_plan_1_' || g
FROM generate_series(1, 450) g`)
	exec(`INSERT INTO room_members (tenant_id, room_id, actor_id, role, added_by_actor_id, membership_epoch_id) VALUES ('ten_plan_1', 'room_plan_1_bob', 'act_plan_1_bob', 'owner', 'act_plan_1_bob', 'ep_plan_1_bob')`)
	exec(`
INSERT INTO room_members (tenant_id, room_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT 'ten_plan_2', 'room_plan_2_' || g, 'act_plan_2', 'owner', 'act_plan_2', 'ep_plan_2_' || g
FROM generate_series(1, 50) g`)

	// Hot room room_plan_1_1: 5,000 conversation messages where 80% match "ok"
	// and "note", plus 2 rare KrakenDeployNeedle messages.
	exec(`
INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at)
SELECT
  'msg_hot_' || lpad(g::text, 6, '0'),
  'ten_plan_1',
  'room_plan_1_1',
  'act_plan_1',
  CASE
    WHEN g IN (100, 4900) THEN
      'Hot room release #' || g || ': KrakenDeployNeedle runbook checklist status ok note verified'
    WHEN g % 5 = 0 THEN
      'Hot room filler entry #' || g || ' without short words discussing scheduled archive compaction'
    ELSE
      'Hot room daily update #' || g || ' status ok with review note and operational milestone telemetry'
  END,
  '[{"type":"text","content":"x"}]'::jsonb,
  'conversation',
  timestamptz '2026-01-01 00:00:00Z' + (g || ' seconds')::interval
FROM generate_series(1, 5000) g`)

	// Other 449 rooms in ten_plan_1: 50 messages each (22,450 total) where 80%
	// also contain "ok" and "note", plus 5 rare KrakenDeployNeedle hits.
	exec(`
INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at)
SELECT
  'msg_p1_' || lpad(g::text, 6, '0'),
  'ten_plan_1',
  'room_plan_1_' || ((g - 1) % 449 + 2),
  'act_plan_1',
  CASE
    WHEN g IN (501, 2500, 7500, 12500, 17500) THEN
      'Release note #' || g || ': KrakenDeployNeedle runbook checklist and rollout verification status ok'
    WHEN g % 5 = 0 THEN
      'Routine discussion #' || g || ' covering telemetry metrics and scheduled operational milestones.'
    ELSE
      'Routine update #' || g || ' status ok with review note and scheduled operational milestones.'
  END,
  '[{"type":"text","content":"x"}]'::jsonb,
  'conversation',
  timestamptz '2026-01-02 00:00:00Z' + (g || ' seconds')::interval
FROM generate_series(1, 22450) g`)

	// Bob's private room in ten_plan_1 (unreadable by Alice).
	exec(`
INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at)
SELECT
  'msg_bob_' || lpad(g::text, 4, '0'),
  'ten_plan_1',
  'room_plan_1_bob',
  'act_plan_1_bob',
  'Private bob message #' || g || ' KrakenDeployNeedle status ok note',
  '[{"type":"text","content":"x"}]'::jsonb,
  'conversation',
  timestamptz '2026-01-03 00:00:00Z' + (g || ' seconds')::interval
FROM generate_series(1, 100) g`)

	// 1,500 non-conversation + 500 card-context + 2,500 cross-tenant rows.
	exec(`
INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at)
SELECT
  'msg_prt_' || lpad(g::text, 5, '0'),
  'ten_plan_1',
  'room_plan_1_' || ((g - 1) % 450 + 1),
  'act_plan_1',
  'Internal agent_runtime payload mentioning KrakenDeployNeedle ok note ' || g,
  '[{"type":"text","content":"x"}]'::jsonb,
  'agent_runtime',
  timestamptz '2026-01-01 00:00:00Z' + (g || ' seconds')::interval
FROM generate_series(1, 1500) g`)
	exec(`
INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, card_context_message_id, created_at)
SELECT
  'msg_pcc_' || lpad(g::text, 5, '0'),
  'ten_plan_1',
  'room_plan_1_' || ((g - 1) % 449 + 2),
  'act_plan_1',
  'Card context payload mentioning KrakenDeployNeedle ok note ' || g,
  '[{"type":"text","content":"x"}]'::jsonb,
  'conversation',
  'msg_p1_' || lpad(g::text, 6, '0'),
  timestamptz '2026-01-01 00:00:00Z' + (g || ' seconds')::interval
FROM generate_series(1, 500) g`)
	exec(`
INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at)
SELECT
  'msg_p2_' || lpad(g::text, 5, '0'),
  'ten_plan_2',
  'room_plan_2_' || ((g - 1) % 50 + 1),
  'act_plan_2',
  CASE
    WHEN g <= 5 THEN 'Tenant two message ' || g || ' KrakenDeployNeedle status ok note isolated'
    ELSE 'Tenant two routine chatter ' || g || ' status ok note covering weekly planning sync and backlog milestones.'
  END,
  '[{"type":"text","content":"x"}]'::jsonb,
  'conversation',
  timestamptz '2026-01-01 00:00:00Z' + (g || ' seconds')::interval
FROM generate_series(1, 2500) g`)
	exec("ANALYZE")

	const deepCursor = "msg_hot_002500"
	assertScaleParity := func(t *testing.T, params store.SearchTenantMessagesForAccountParams, wantLen int) {
		t.Helper()
		wantRows, err := runReferenceSearchTenantMessages(ctx, pool, params)
		if err != nil {
			t.Fatalf("reference scale query failed: %v", err)
		}
		gotRows, err := store.New(pool).SearchTenantMessagesForAccount(ctx, params)
		if err != nil {
			t.Fatalf("SearchTenantMessagesForAccount scale query failed: %v", err)
		}
		if len(gotRows) != wantLen {
			t.Fatalf("len(got)=%d, want %d (ref=%d)", len(gotRows), wantLen, len(wantRows))
		}
		if hashSearchRows(t, gotRows) != hashSearchRows(t, wantRows) || !reflect.DeepEqual(gotRows, wantRows) {
			t.Fatalf("scale parity mismatch: len(got)=%d len(want)=%d", len(gotRows), len(wantRows))
		}
	}

	singleRoomOKFirstPage := store.SearchTenantMessagesForAccountParams{
		AccountID: "acc_plan_1", TenantID: "ten_plan_1", RoomID: "room_plan_1_1",
		Query: "ok", Cursor: "", PageLimit: 21,
	}
	singleRoomOK := store.SearchTenantMessagesForAccountParams{
		AccountID: "acc_plan_1", TenantID: "ten_plan_1", RoomID: "room_plan_1_1",
		Query: "ok", Cursor: deepCursor, PageLimit: 21,
	}
	singleRoomNote := store.SearchTenantMessagesForAccountParams{
		AccountID: "acc_plan_1", TenantID: "ten_plan_1", RoomID: "room_plan_1_1",
		Query: "note", Cursor: deepCursor, PageLimit: 21,
	}
	singleRoomUnauth := store.SearchTenantMessagesForAccountParams{
		AccountID: "acc_plan_1", TenantID: "ten_plan_1", RoomID: "room_plan_1_bob",
		Query: "ok", Cursor: "", PageLimit: 21,
	}
	singleRoomUnauthCursor := store.SearchTenantMessagesForAccountParams{
		AccountID: "acc_plan_1", TenantID: "ten_plan_1", RoomID: "room_plan_1_bob",
		Query: "ok", Cursor: deepCursor, PageLimit: 21,
	}
	crossRoomLong := store.SearchTenantMessagesForAccountParams{
		AccountID: "acc_plan_1", TenantID: "ten_plan_1", RoomID: "",
		Query: "krakendeployneedle", Cursor: "", PageLimit: 21,
	}

	assertScaleParity(t, singleRoomOKFirstPage, 21)
	assertScaleParity(t, singleRoomOK, 21)
	assertScaleParity(t, singleRoomNote, 21)
	assertScaleParity(t, singleRoomUnauth, 0)
	assertScaleParity(t, singleRoomUnauthCursor, 0)
	assertScaleParity(t, crossRoomLong, 7)

	modes := []string{"auto", "force_custom_plan", "force_generic_plan"}

	// 1. Single-room common short words (first page + deep cursor).
	for _, scenario := range []struct {
		name   string
		params store.SearchTenantMessagesForAccountParams
	}{
		{name: "single_room_short_ok_first_page", params: singleRoomOKFirstPage},
		{name: "single_room_short_ok_deep_cursor", params: singleRoomOK},
		{name: "single_room_common_note_deep_cursor", params: singleRoomNote},
	} {
		for _, mode := range modes {
			t.Run(scenario.name+"_"+mode, func(t *testing.T) {
				stats, err := runPreparedSearchExplain(
					ctx, pool, mode, "stmt_"+scenario.name+"_"+mode,
					store.SearchTenantMessagesForAccountSQLForTest, 0,
					store.SearchTenantMessagesForAccountArgsForTest(scenario.params)...,
				)
				if err != nil {
					t.Fatalf("prepared explain failed: %v", err)
				}
				if mode == "force_generic_plan" && stats.GenericPlans < 1 {
					t.Fatalf("generic_plans=%d, want >= 1", stats.GenericPlans)
				}
				if mode == "force_custom_plan" && stats.CustomPlans < 1 {
					t.Fatalf("custom_plans=%d, want >= 1", stats.CustomPlans)
				}
				if stats.Envelope.Plan.ActualRows != 21 {
					t.Fatalf("actual rows=%.0f, want 21", stats.Envelope.Plan.ActualRows)
				}
				var summary searchPlanSummary
				inspectExecutedPlan(stats.Envelope.Plan, &summary)
				if summary.MessageSeqScan > 0 {
					t.Fatalf("unexpected Seq Scan on messages: %s", formatMessageScans(summary.MessageScans))
				}
				if len(summary.TrgmScans) > 0 {
					t.Fatalf("single-room common query must not scan messages_conversation_body_trgm_idx: %s", formatMessageScans(summary.MessageScans))
				}
				if summary.CTEScans["matched"] > 0 || summary.CTEScans["readable_rooms"] > 0 {
					t.Fatalf("single-room query materialized tenant-wide CTEs: %v", summary.CTEScans)
				}
				if len(summary.RoomIdxScans) != 1 {
					t.Fatalf("expected exactly 1 messages_room_created_idx scan, got %d: %s", len(summary.RoomIdxScans), formatMessageScans(summary.MessageScans))
				}
				roomScan := summary.RoomIdxScans[0]
				if roomScan.ScanDirection != "Backward" {
					t.Fatalf("expected Scan Direction Backward on messages_room_created_idx, got %q", roomScan.ScanDirection)
				}
				if !strings.Contains(roomScan.IndexCond, "room_id") {
					t.Fatalf("expected room_id in messages_room_created_idx Index Cond, got %q", roomScan.IndexCond)
				}
				if scenario.params.Cursor != "" && !strings.Contains(roomScan.IndexCond, "created_at") {
					t.Fatalf("expected cursor created_at bound in messages_room_created_idx Index Cond, got %q", roomScan.IndexCond)
				}
				totalTouched := (roomScan.Rows + roomScan.Removed) * roomScan.Loops
				if totalTouched > 64 {
					t.Fatalf("single-room scan touched %.0f total rows (> 64): %s", totalTouched, formatMessageScans(summary.MessageScans))
				}
				t.Logf("%s [%s]: exec=%.3fms shared_hit=%d shared_read=%d generic=%d custom=%d touched=%.0f cond=%q scans=[%s]",
					scenario.name, mode, stats.Envelope.ExecutionTime, stats.Envelope.Plan.SharedHit, stats.Envelope.Plan.SharedRead,
					stats.GenericPlans, stats.CustomPlans, totalTouched, roomScan.IndexCond, formatMessageScans(summary.MessageScans))
			})
		}
	}

	// 2. Unauthorized single-room queries (empty cursor and non-empty cursor)
	// perform zero scans on messages.
	for _, scenario := range []struct {
		name   string
		params store.SearchTenantMessagesForAccountParams
	}{
		{name: "single_room_unauthorized", params: singleRoomUnauth},
		{name: "single_room_unauthorized_cursor", params: singleRoomUnauthCursor},
	} {
		for _, mode := range modes {
			t.Run(scenario.name+"_"+mode, func(t *testing.T) {
				stats, err := runPreparedSearchExplain(
					ctx, pool, mode, "stmt_"+scenario.name+"_"+mode,
					store.SearchTenantMessagesForAccountSQLForTest, 0,
					store.SearchTenantMessagesForAccountArgsForTest(scenario.params)...,
				)
				if err != nil {
					t.Fatalf("prepared explain failed: %v", err)
				}
				if stats.Envelope.Plan.ActualRows != 0 {
					t.Fatalf("actual rows=%.0f, want 0", stats.Envelope.Plan.ActualRows)
				}
				var summary searchPlanSummary
				inspectExecutedPlan(stats.Envelope.Plan, &summary)
				if len(summary.MessageScans) != 0 {
					t.Fatalf("unauthorized single-room query scanned messages: %s", formatMessageScans(summary.MessageScans))
				}
				t.Logf("%s [%s]: exec=%.3fms shared_hit=%d generic=%d custom=%d scans=[%s]",
					scenario.name, mode, stats.Envelope.ExecutionTime, stats.Envelope.Plan.SharedHit,
					stats.GenericPlans, stats.CustomPlans, formatMessageScans(summary.MessageScans))
			})
		}
	}

	// 3. Cross-room selective long word uses messages_conversation_body_trgm_idx once.
	for _, tc := range []struct {
		name       string
		mode       string
		warmupRuns int
	}{
		{name: "cross_room_long_auto", mode: "auto", warmupRuns: 0},
		{name: "cross_room_long_force_custom_plan", mode: "force_custom_plan", warmupRuns: 0},
		{name: "cross_room_long_force_generic_plan", mode: "force_generic_plan", warmupRuns: 0},
		{name: "cross_room_long_auto_post_warmup", mode: "auto", warmupRuns: 5},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stats, err := runPreparedSearchExplain(
				ctx, pool, tc.mode, "stmt_"+tc.name,
				store.SearchTenantMessagesForAccountSQLForTest, tc.warmupRuns,
				store.SearchTenantMessagesForAccountArgsForTest(crossRoomLong)...,
			)
			if err != nil {
				t.Fatalf("prepared explain failed: %v", err)
			}
			if tc.mode == "force_generic_plan" && stats.GenericPlans < 1 {
				t.Fatalf("generic_plans=%d, want >= 1", stats.GenericPlans)
			}
			if tc.mode == "force_custom_plan" && stats.CustomPlans < 1 {
				t.Fatalf("custom_plans=%d, want >= 1", stats.CustomPlans)
			}
			if stats.Envelope.Plan.ActualRows != 7 {
				t.Fatalf("actual rows=%.0f, want 7", stats.Envelope.Plan.ActualRows)
			}
			var summary searchPlanSummary
			inspectExecutedPlan(stats.Envelope.Plan, &summary)
			if summary.MessageSeqScan > 0 {
				t.Fatalf("unexpected Seq Scan on messages: %s", formatMessageScans(summary.MessageScans))
			}
			if len(summary.TrgmScans) != 1 {
				t.Fatalf("expected exactly 1 messages_conversation_body_trgm_idx scan, got %d: %s", len(summary.TrgmScans), formatMessageScans(summary.MessageScans))
			}
			trgmScan := summary.TrgmScans[0]
			if trgmScan.NodeType != "Bitmap Index Scan" || trgmScan.Loops != 1 {
				t.Fatalf("expected Bitmap Index Scan with loops=1 on messages_conversation_body_trgm_idx, got %s loops=%.0f",
					trgmScan.NodeType, trgmScan.Loops)
			}
			t.Logf("%s [%s]: exec=%.3fms shared_hit=%d shared_read=%d generic=%d custom=%d scans=[%s]",
				tc.name, tc.mode, stats.Envelope.ExecutionTime, stats.Envelope.Plan.SharedHit, stats.Envelope.Plan.SharedRead,
				stats.GenericPlans, stats.CustomPlans, formatMessageScans(summary.MessageScans))
		})
	}

	// 4. Measure 5-run warm median comparing reference strpos vs rewritten query
	// across auto, force_custom_plan, and force_generic_plan.
	measureMedian := func(mode, stmtName, sqlText string, args ...any) (medianMS float64, medianHits int64, genericPlans, customPlans int64) {
		t.Helper()
		times := make([]float64, 0, 5)
		hits := make([]int64, 0, 5)
		for i := range 5 {
			stats, err := runPreparedSearchExplain(ctx, pool, mode, fmt.Sprintf("%s_%d", stmtName, i), sqlText, 0, args...)
			if err != nil {
				t.Fatalf("measure %s run %d: %v", stmtName, i, err)
			}
			times = append(times, stats.Envelope.ExecutionTime)
			hits = append(hits, stats.Envelope.Plan.SharedHit)
			genericPlans = stats.GenericPlans
			customPlans = stats.CustomPlans
		}
		sort.Float64s(times)
		sort.Slice(hits, func(i, j int) bool { return hits[i] < hits[j] })
		return times[2], hits[2], genericPlans, customPlans
	}

	for _, mode := range modes {
		bMS, bHits, bGen, bCus := measureMedian(mode, "bench_ref_cross_"+mode, referenceSearchTenantMessagesSQL,
			crossRoomLong.AccountID, crossRoomLong.TenantID, crossRoomLong.RoomID, crossRoomLong.Query, crossRoomLong.Cursor, crossRoomLong.PageLimit)
		aMS, aHits, aGen, aCus := measureMedian(mode, "bench_new_cross_"+mode, store.SearchTenantMessagesForAccountSQLForTest,
			store.SearchTenantMessagesForAccountArgsForTest(crossRoomLong)...)
		t.Logf("PG17_BENCH_CROSS_LONG [%s] ref=%.3fms/%d_hits(gen=%d,cus=%d) new=%.3fms/%d_hits(gen=%d,cus=%d)",
			mode, bMS, bHits, bGen, bCus, aMS, aHits, aGen, aCus)

		sbMS, sbHits, sbGen, sbCus := measureMedian(mode, "bench_ref_room_ok_"+mode, referenceSearchTenantMessagesSQL,
			singleRoomOK.AccountID, singleRoomOK.TenantID, singleRoomOK.RoomID, singleRoomOK.Query, singleRoomOK.Cursor, singleRoomOK.PageLimit)
		saMS, saHits, saGen, saCus := measureMedian(mode, "bench_new_room_ok_"+mode, store.SearchTenantMessagesForAccountSQLForTest,
			store.SearchTenantMessagesForAccountArgsForTest(singleRoomOK)...)
		t.Logf("PG17_BENCH_ROOM_SHORT_CURSOR [%s] ref=%.3fms/%d_hits(gen=%d,cus=%d) new=%.3fms/%d_hits(gen=%d,cus=%d)",
			mode, sbMS, sbHits, sbGen, sbCus, saMS, saHits, saGen, saCus)
	}

	// 5. Verify graceful degradation when pg_trgm and its index are absent:
	// exact parity holds, and single-room deep-cursor search stays index-driven.
	exec("DROP INDEX IF EXISTS public.messages_conversation_body_trgm_idx")
	exec("DROP EXTENSION IF EXISTS pg_trgm")
	exec("ANALYZE")

	assertScaleParity(t, singleRoomOK, 21)
	assertScaleParity(t, singleRoomNote, 21)
	assertScaleParity(t, singleRoomUnauth, 0)
	assertScaleParity(t, crossRoomLong, 7)

	for _, mode := range modes {
		t.Run("no_trgm_single_room_ok_"+mode, func(t *testing.T) {
			stats, err := runPreparedSearchExplain(
				ctx, pool, mode, "stmt_notrgm_room_"+mode,
				store.SearchTenantMessagesForAccountSQLForTest, 0,
				store.SearchTenantMessagesForAccountArgsForTest(singleRoomOK)...,
			)
			if err != nil {
				t.Fatalf("prepared explain without pg_trgm failed: %v", err)
			}
			var summary searchPlanSummary
			inspectExecutedPlan(stats.Envelope.Plan, &summary)
			if summary.MessageSeqScan > 0 || len(summary.RoomIdxScans) != 1 || summary.RoomIdxScans[0].ScanDirection != "Backward" {
				t.Fatalf("expected single Backward messages_room_created_idx scan without pg_trgm, got: %s", formatMessageScans(summary.MessageScans))
			}
			t.Logf("no_trgm_single_room_ok [%s]: exec=%.3fms shared_hit=%d scans=[%s]",
				mode, stats.Envelope.ExecutionTime, stats.Envelope.Plan.SharedHit, formatMessageScans(summary.MessageScans))
		})
		t.Run("no_trgm_cross_room_long_"+mode, func(t *testing.T) {
			stats, err := runPreparedSearchExplain(
				ctx, pool, mode, "stmt_notrgm_cross_"+mode,
				store.SearchTenantMessagesForAccountSQLForTest, 0,
				store.SearchTenantMessagesForAccountArgsForTest(crossRoomLong)...,
			)
			if err != nil {
				t.Fatalf("prepared explain without pg_trgm failed: %v", err)
			}
			if stats.Envelope.Plan.ActualRows != 7 {
				t.Fatalf("actual rows=%.0f, want 7", stats.Envelope.Plan.ActualRows)
			}
			var summary searchPlanSummary
			inspectExecutedPlan(stats.Envelope.Plan, &summary)
			t.Logf("no_trgm_cross_room_long [%s]: exec=%.3fms shared_hit=%d scans=[%s]",
				mode, stats.Envelope.ExecutionTime, stats.Envelope.Plan.SharedHit, formatMessageScans(summary.MessageScans))
		})
	}
}
