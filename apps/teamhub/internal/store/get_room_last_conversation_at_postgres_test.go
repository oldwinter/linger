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
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

// legacyGetRoomLastConversationAtBenchSQL preserves the pre-optimization query
// verbatim for explicit benchmark comparison in BenchmarkGetRoomLastConversationAtPostgres.
const legacyGetRoomLastConversationAtBenchSQL = `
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

type quietWakeDummyRow struct{}

func (quietWakeDummyRow) Scan(...any) error { return nil }

type quietWakeSQLSpy struct {
	sql  string
	args []any
}

func (s *quietWakeSQLSpy) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("unexpected Exec")
}

func (s *quietWakeSQLSpy) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return nil, errors.New("unexpected Query")
}

func (s *quietWakeSQLSpy) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	s.sql = sql
	s.args = args
	return quietWakeDummyRow{}
}

// quietWakePlanNode models the PostgreSQL 17 EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
// node fields checked by both the unit guard tests here and the live PG17
// integration suite in apps/teamhub/tests/integration/get_room_last_conversation_at_pg17_test.go.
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
	TempWrittenBlks           int64               `json:"Temp Written Blocks"`
	PeakMemoryUsageKB         int64               `json:"Peak Memory Usage"`
	Plans                     []quietWakePlanNode `json:"Plans"`
}

type quietWakePlanBudget struct {
	Mode              string
	RoomID            string
	MaxBuffers        int64
	MaxTotalVisits    float64
	MaxNodeMemKB      int64
	MaxTempWritten    int64
	CheckTempWritten  bool
	ExpectCTEUnused   string
	ForbidSeqScanRels []string
	GenericPlans      int64
	CustomPlans       int64
}

func quietWakeCollectVisits(node quietWakePlanNode) (total float64, maxPeakMemKB int64) {
	total = (node.ActualRows +
		node.RowsRemovedByFilter +
		node.RowsRemovedByJoinFilter +
		node.RowsRemovedByIndexRecheck) * node.ActualLoops
	maxPeakMemKB = node.PeakMemoryUsageKB
	for _, child := range node.Plans {
		ct, cm := quietWakeCollectVisits(child)
		total += ct
		if cm > maxPeakMemKB {
			maxPeakMemKB = cm
		}
	}
	return total, maxPeakMemKB
}

func quietWakeFindSeqScans(node quietWakePlanNode, relSet map[string]bool) []string {
	var hits []string
	if node.NodeType == "Seq Scan" && relSet[node.RelationName] {
		hits = append(hits, node.RelationName)
	}
	for _, child := range node.Plans {
		hits = append(hits, quietWakeFindSeqScans(child, relSet)...)
	}
	return hits
}

func quietWakeFindSubplanMessageScans(node quietWakePlanNode, underSub bool) []string {
	inSub := underSub || strings.HasPrefix(node.SubplanName, "SubPlan") || strings.HasPrefix(node.SubplanName, "InitPlan")
	var hits []string
	if inSub && node.RelationName == "messages" && (node.NodeType == "Bitmap Heap Scan" || node.NodeType == "Seq Scan") {
		hits = append(hits, node.NodeType+" on messages")
	}
	for _, child := range node.Plans {
		hits = append(hits, quietWakeFindSubplanMessageScans(child, inSub)...)
	}
	return hits
}

func quietWakeFindCTELoops(node quietWakePlanNode, cteSubplanName string) (float64, bool) {
	if node.SubplanName == cteSubplanName {
		return node.ActualLoops, true
	}
	for _, child := range node.Plans {
		if loops, ok := quietWakeFindCTELoops(child, cteSubplanName); ok {
			return loops, true
		}
	}
	return 0, false
}

func evaluateQuietWakePlan(root quietWakePlanNode, rawJSON string, budget quietWakePlanBudget) error {
	if int(root.ActualRows) != 1 {
		return fmt.Errorf("actual rows = %.0f, want 1", root.ActualRows)
	}
	switch budget.Mode {
	case "force_generic_plan":
		if budget.GenericPlans < 1 || budget.CustomPlans != 0 {
			return fmt.Errorf("expected generic plan execution, got generic=%d custom=%d", budget.GenericPlans, budget.CustomPlans)
		}
		if !strings.Contains(rawJSON, "$1") {
			return errors.New("generic plan JSON missing $1 parameter placeholder")
		}
		if budget.RoomID != "" && strings.Contains(rawJSON, budget.RoomID) {
			return fmt.Errorf("generic plan JSON folded literal room_id %q", budget.RoomID)
		}
	case "force_custom_plan":
		if budget.CustomPlans < 1 || budget.GenericPlans != 0 {
			return fmt.Errorf("expected custom plan execution, got generic=%d custom=%d", budget.GenericPlans, budget.CustomPlans)
		}
	}
	if len(budget.ForbidSeqScanRels) > 0 {
		relSet := make(map[string]bool, len(budget.ForbidSeqScanRels))
		for _, r := range budget.ForbidSeqScanRels {
			relSet[r] = true
		}
		if hits := quietWakeFindSeqScans(root, relSet); len(hits) > 0 {
			return fmt.Errorf("forbidden Seq Scan on %v", hits)
		}
	}
	if hits := quietWakeFindSubplanMessageScans(root, false); len(hits) > 0 {
		return fmt.Errorf("subplan scanned room message history: %v", hits)
	}
	if budget.ExpectCTEUnused != "" {
		if loops, ok := quietWakeFindCTELoops(root, budget.ExpectCTEUnused); ok && loops != 0 {
			return fmt.Errorf("expected %s to stay unexecuted, got loops=%.0f", budget.ExpectCTEUnused, loops)
		}
	}
	totalBuf := root.SharedHitBlks + root.SharedReadBlks
	if budget.MaxBuffers > 0 && totalBuf > budget.MaxBuffers {
		return fmt.Errorf("shared buffers %d exceeded budget %d", totalBuf, budget.MaxBuffers)
	}
	totalVisits, maxNodeMemKB := quietWakeCollectVisits(root)
	if budget.MaxTotalVisits > 0 && totalVisits > budget.MaxTotalVisits {
		return fmt.Errorf("total row visits %.0f exceeded budget %.0f", totalVisits, budget.MaxTotalVisits)
	}
	if budget.MaxNodeMemKB > 0 && maxNodeMemKB > budget.MaxNodeMemKB {
		return fmt.Errorf("EXPLAIN node peak memory %d kB exceeded budget %d kB", maxNodeMemKB, budget.MaxNodeMemKB)
	}
	if budget.CheckTempWritten && root.TempWrittenBlks > budget.MaxTempWritten {
		return fmt.Errorf("temp written blocks %d exceeded budget %d", root.TempWrittenBlks, budget.MaxTempWritten)
	}
	return nil
}

// TestGetRoomLastConversationAtQueryContractGuard runs without a database in
// make check-teamhub-test (CI check (teamhub)). It validates the sqlc Go
// signature and static query invariants as a fast complement to (not a
// replacement for) the live PostgreSQL 17 parity, EXPLAIN ANALYZE BUFFERS, and
// memory-bound tests in apps/teamhub/tests/integration/get_room_last_conversation_at_pg17_test.go.
func TestGetRoomLastConversationAtQueryContractGuard(t *testing.T) {
	t.Parallel()

	method, ok := reflect.TypeOf(&store.Queries{}).MethodByName("GetRoomLastConversationAt")
	if !ok {
		t.Fatal("store.Queries missing GetRoomLastConversationAt method")
	}
	wantType := reflect.TypeOf(func(*store.Queries, context.Context, string) (pgtype.Timestamptz, error) {
		return pgtype.Timestamptz{}, nil
	})
	if method.Type != wantType {
		t.Fatalf("GetRoomLastConversationAt signature = %v, want %v", method.Type, wantType)
	}

	spy := &quietWakeSQLSpy{}
	if _, err := store.New(spy).GetRoomLastConversationAt(t.Context(), "room_contract_probe"); err != nil {
		t.Fatalf("spy GetRoomLastConversationAt: %v", err)
	}
	if len(spy.args) != 1 || spy.args[0] != "room_contract_probe" {
		t.Fatalf("unexpected bound args: %#v", spy.args)
	}
	lowerSQL := strings.ToLower(spy.sql)
	if !strings.Contains(lowerSQL, "'-infinity'::timestamptz") || !strings.Contains(lowerSQL, "coalesce(") {
		t.Fatalf("query must preserve single-row coalesce(..., '-infinity'::timestamptz) contract:\n%s", spy.sql)
	}
	if strings.Contains(lowerSQL, "jsonb_object_agg") {
		t.Fatalf("query must not materialize unbounded room-wide jsonb_object_agg:\n%s", spy.sql)
	}
	if strings.Contains(lowerSQL, "jsonb_array_length") {
		t.Fatalf("query must not gate tip human checks behind an arbitrary invocationMessageIds length threshold:\n%s", spy.sql)
	}
	if strings.Contains(lowerSQL, "delivered_wakes as") {
		t.Fatalf("query must not eagerly materialize all room delivered wakes into a CTE:\n%s", spy.sql)
	}
	if !strings.Contains(lowerSQL, "order by m.created_at desc, m.id desc") || !strings.Contains(lowerSQL, "limit 32") {
		t.Fatalf("query missing bounded tip probe on messages_room_created_idx:\n%s", spy.sql)
	}
	tipIdx := strings.Index(lowerSQL, "tip_result as")
	srcIdx := strings.Index(lowerSQL, "human_input.source_message_id")
	wakeIdx := strings.Index(lowerSQL, "from proactive_pending_wakes")
	if tipIdx < 0 || srcIdx < tipIdx || wakeIdx < 0 || srcIdx > wakeIdx {
		t.Fatalf("tip_result must check direct human source_message_id before probing proactive_pending_wakes (tip=%d src=%d wake=%d):\n%s",
			tipIdx, srcIdx, wakeIdx, spy.sql)
	}
}

// TestQuietWakeExplainInvariantsCatchRegressions always executes in
// make check-teamhub-test (without TEST_DATABASE_URL) and proves that the
// structural EXPLAIN JSON verifier fails on legacy O(M^2) plans and every R1
// counterexample (P1 InitPlan/1440 lookups, P2#1 5809kB single-batch aggregate,
// P2#2 7152-block interleaved backward index scan, generic Seq Scan) while
// accepting the R2 plan shapes.
func TestQuietWakeExplainInvariantsCatchRegressions(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name      string
		planJSON  string
		budget    quietWakePlanBudget
		wantErr   bool
		errSubstr string
	}{
		{
			name: "rejects legacy SubPlan Bitmap Heap Scan on messages",
			planJSON: `{
				"Node Type": "Aggregate",
				"Actual Rows": 1, "Actual Loops": 1,
				"Shared Hit Blocks": 179695,
				"Plans": [{
					"Node Type": "Bitmap Heap Scan",
					"Relation Name": "messages",
					"Subplan Name": "SubPlan 2",
					"Actual Rows": 120, "Actual Loops": 120
				}]
			}`,
			budget: quietWakePlanBudget{
				Mode: "force_generic_plan", RoomID: "room_long_human_tip",
				MaxBuffers: 50, GenericPlans: 1,
			},
			wantErr:   true,
			errSubstr: "generic plan JSON missing $1",
		},
		{
			name: "rejects legacy SubPlan Bitmap Heap Scan even with $1 placeholder",
			planJSON: `{
				"Node Type": "Aggregate",
				"Filter": "(room_id = $1)",
				"Actual Rows": 1, "Actual Loops": 1,
				"Shared Hit Blocks": 40,
				"Plans": [{
					"Node Type": "Bitmap Heap Scan",
					"Relation Name": "messages",
					"Subplan Name": "SubPlan 2",
					"Actual Rows": 50, "Actual Loops": 10
				}]
			}`,
			budget: quietWakePlanBudget{
				Mode: "force_generic_plan", RoomID: "room_long_human_tip",
				MaxBuffers: 500, GenericPlans: 1,
			},
			wantErr:   true,
			errSubstr: "subplan scanned room message history",
		},
		{
			name: "rejects R1 P1a per-reply 1440-lookup buffer blowup (5982 buffers)",
			planJSON: `{
				"Node Type": "Result",
				"Index Cond": "(room_id = $1)",
				"Actual Rows": 1, "Actual Loops": 1,
				"Shared Hit Blocks": 5982,
				"Plans": [{
					"Node Type": "Index Scan",
					"Relation Name": "messages",
					"Index Name": "messages_pkey",
					"Subplan Name": "InitPlan 2",
					"Actual Rows": 1, "Actual Loops": 1440
				}]
			}`,
			budget: quietWakePlanBudget{
				Mode: "force_generic_plan", RoomID: "room_p1_120_refs_12_replies",
				MaxBuffers: 250, MaxTotalVisits: 4000, GenericPlans: 1,
			},
			wantErr:   true,
			errSubstr: "shared buffers 5982 exceeded budget 250",
		},
		{
			name: "rejects R1 P1b zero-wake 2000-ref expansion (8026 buffers)",
			planJSON: `{
				"Node Type": "Result",
				"Index Cond": "(room_id = $1)",
				"Actual Rows": 1, "Actual Loops": 1,
				"Shared Hit Blocks": 8026
			}`,
			budget: quietWakePlanBudget{
				Mode: "force_generic_plan", RoomID: "room_p1_zero_wake_2000_refs",
				MaxBuffers: 40, GenericPlans: 1,
			},
			wantErr:   true,
			errSubstr: "shared buffers 8026 exceeded budget 40",
		},
		{
			name: "rejects R1 P2#1 unbounded jsonb_object_agg single-batch memory (5809 kB)",
			planJSON: `{
				"Node Type": "Result",
				"Index Cond": "(room_id = $1)",
				"Actual Rows": 1, "Actual Loops": 1,
				"Shared Hit Blocks": 1784,
				"Plans": [{
					"Node Type": "Aggregate",
					"Subplan Name": "CTE delivered_wakes",
					"Actual Rows": 1, "Actual Loops": 1,
					"Peak Memory Usage": 5809
				}]
			}`,
			budget: quietWakePlanBudget{
				Mode: "force_generic_plan", RoomID: "rm_p2_50k_same_key",
				MaxNodeMemKB: 512, GenericPlans: 1,
			},
			wantErr:   true,
			errSubstr: "EXPLAIN node peak memory 5809 kB exceeded budget 512 kB",
		},
		{
			name: "rejects R2 P2#1 interleaved 50000 undelivered wakes backward scan (51035 buffers)",
			planJSON: `{
				"Node Type": "Result",
				"Index Cond": "(room_id = $1)",
				"Actual Rows": 1, "Actual Loops": 1,
				"Shared Hit Blocks": 51035,
				"Plans": [{
					"Node Type": "Index Scan",
					"Scan Direction": "Backward",
					"Relation Name": "proactive_pending_wakes",
					"Index Name": "proactive_pending_wakes_room_idx",
					"Actual Rows": 0, "Actual Loops": 1,
					"Rows Removed by Filter": 50000
				}]
			}`,
			budget: quietWakePlanBudget{
				Mode: "force_generic_plan", RoomID: "room_p2_1_50k_intlv_undeliv",
				MaxBuffers: 40, GenericPlans: 1,
			},
			wantErr:   true,
			errSubstr: "shared buffers 51035 exceeded budget 40",
		},
		{
			name: "rejects R2 P2#2 9-ref human input triggering temp spill (1127 temp written blocks)",
			planJSON: `{
				"Node Type": "Result",
				"Index Cond": "(room_id = $1)",
				"Actual Rows": 1, "Actual Loops": 1,
				"Shared Hit Blocks": 6519,
				"Temp Written Blocks": 1127
			}`,
			budget: quietWakePlanBudget{
				Mode: "force_generic_plan", RoomID: "room_mem_50k_9refs_tail_human",
				MaxTempWritten: 0, CheckTempWritten: true, GenericPlans: 1,
			},
			wantErr:   true,
			errSubstr: "temp written blocks 1127 exceeded budget 0",
		},
		{
			name: "rejects R1 P2#2 interleaved 7000 agent_runtime backward scan (7152 buffers)",
			planJSON: `{
				"Node Type": "Result",
				"Index Cond": "(room_id = $1)",
				"Actual Rows": 1, "Actual Loops": 1,
				"Shared Hit Blocks": 7152,
				"Plans": [{
					"Node Type": "Index Scan",
					"Scan Direction": "Backward",
					"Relation Name": "messages",
					"Index Name": "messages_room_created_idx",
					"Actual Rows": 0, "Actual Loops": 1,
					"Rows Removed by Filter": 7000
				}]
			}`,
			budget: quietWakePlanBudget{
				Mode: "force_generic_plan", RoomID: "room_p2_7000_interleaved_runtime",
				MaxBuffers: 600, GenericPlans: 1,
			},
			wantErr:   true,
			errSubstr: "shared buffers 7152 exceeded budget 600",
		},
		{
			name: "rejects Seq Scan on proactive_pending_wakes in generic plan",
			planJSON: `{
				"Node Type": "Result",
				"Filter": "(room_id = $1)",
				"Actual Rows": 1, "Actual Loops": 1,
				"Shared Hit Blocks": 1071,
				"Plans": [{
					"Node Type": "Seq Scan",
					"Relation Name": "proactive_pending_wakes",
					"Actual Rows": 0, "Actual Loops": 1,
					"Rows Removed by Filter": 51885
				}]
			}`,
			budget: quietWakePlanBudget{
				Mode: "force_generic_plan", RoomID: "room_small",
				MaxBuffers:        2000,
				ForbidSeqScanRels: []string{"messages", "proactive_pending_wakes", "agent_local_run_inputs", "agent_runtime_inputs"},
				GenericPlans:      1,
			},
			wantErr:   true,
			errSubstr: "forbidden Seq Scan on [proactive_pending_wakes]",
		},
		{
			name: "rejects eager Stage 2 CTE execution on fast tip room",
			planJSON: `{
				"Node Type": "Result",
				"Index Cond": "(room_id = $1)",
				"Actual Rows": 1, "Actual Loops": 1,
				"Shared Hit Blocks": 12,
				"Plans": [{
					"Node Type": "Hash Join",
					"Subplan Name": "CTE room_conv",
					"Actual Rows": 3000, "Actual Loops": 1
				}]
			}`,
			budget: quietWakePlanBudget{
				Mode: "force_generic_plan", RoomID: "room_long_human_tip",
				MaxBuffers: 50, ExpectCTEUnused: "CTE room_conv", GenericPlans: 1,
			},
			wantErr:   true,
			errSubstr: "expected CTE room_conv to stay unexecuted",
		},
		{
			name: "accepts R3 bounded generic plan with lazy Stage 2 CTE, bounded node memory, and zero temp writes",
			planJSON: `{
				"Node Type": "Result",
				"Index Cond": "(room_id = $1)",
				"Actual Rows": 1, "Actual Loops": 1,
				"Shared Hit Blocks": 17,
				"Temp Written Blocks": 0,
				"Plans": [
					{
						"Node Type": "Hash Join",
						"Subplan Name": "CTE room_conv",
						"Actual Rows": 0, "Actual Loops": 0
					},
					{
						"Node Type": "Index Scan",
						"Scan Direction": "Backward",
						"Relation Name": "messages",
						"Index Name": "messages_room_created_idx",
						"Actual Rows": 1, "Actual Loops": 1,
						"Peak Memory Usage": 12
					}
				]
			}`,
			budget: quietWakePlanBudget{
				Mode: "force_generic_plan", RoomID: "room_long_human_tip",
				MaxBuffers: 40, MaxTotalVisits: 250, MaxNodeMemKB: 512,
				MaxTempWritten: 0, CheckTempWritten: true,
				ExpectCTEUnused:   "CTE room_conv",
				ForbidSeqScanRels: []string{"messages", "proactive_pending_wakes", "agent_local_run_inputs", "agent_runtime_inputs"},
				GenericPlans:      1,
			},
			wantErr: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var root quietWakePlanNode
			if err := json.Unmarshal([]byte(tc.planJSON), &root); err != nil {
				t.Fatalf("unmarshal plan JSON: %v", err)
			}
			err := evaluateQuietWakePlan(root, tc.planJSON, tc.budget)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error containing %q, got nil", tc.errSubstr)
				}
				if tc.errSubstr != "" && !strings.Contains(err.Error(), tc.errSubstr) {
					t.Fatalf("error = %q, want substring %q", err.Error(), tc.errSubstr)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
		})
	}
}

// TestQuietWakeDatabaseSafetyGuardRejectsUnsafeConfig verifies that the
// isolated benchmark helper enforces tests/testsupport/database.ControlConfig
// and refuses empty URLs, missing sentinel run tokens, malformed URLs, or
// non-control database names before issuing CREATE/DROP DATABASE.
func TestQuietWakeDatabaseSafetyGuardRejectsUnsafeConfig(t *testing.T) {
	cases := []struct {
		name       string
		url        string
		token      string
		wantSubstr string
	}{
		{
			name:       "rejects empty TEST_DATABASE_URL",
			url:        "",
			token:      "teamhub-test-token",
			wantSubstr: "TEST_DATABASE_URL is required",
		},
		{
			name:       "rejects missing TEAMHUB_TEST_RUN_TOKEN",
			url:        "postgres://teamhub:teamhub@127.0.0.1:5432/teamhub_test_control?sslmode=disable",
			token:      "",
			wantSubstr: "TEAMHUB_TEST_RUN_TOKEN is required",
		},
		{
			name:       "rejects non-control database name",
			url:        "postgres://teamhub:teamhub@127.0.0.1:5432/linger_dev?sslmode=disable",
			token:      "teamhub-test-token",
			wantSubstr: `refusing non-test control database "linger_dev"`,
		},
		{
			name:       "rejects default postgres database name",
			url:        "postgres://teamhub:teamhub@127.0.0.1:5432/postgres?sslmode=disable",
			token:      "teamhub-test-token",
			wantSubstr: `refusing non-test control database "postgres"`,
		},
		{
			name:       "rejects malformed URL",
			url:        "://bad-url",
			token:      "teamhub-test-token",
			wantSubstr: "parse test control database URL",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("TEST_DATABASE_URL", tc.url)
			t.Setenv("TEAMHUB_TEST_RUN_TOKEN", tc.token)
			_, err := testdb.ControlConfig(t.Context())
			if err == nil {
				t.Fatalf("ControlConfig succeeded for %s, want error containing %q", tc.name, tc.wantSubstr)
			}
			if !strings.Contains(err.Error(), tc.wantSubstr) {
				t.Fatalf("ControlConfig error = %q, want substring %q", err.Error(), tc.wantSubstr)
			}
		})
	}
}

// setupIsolatedQuietWakeBenchPool provisions a disposable database only inside
// a sentinel-verified teamhub_test_control instance and fails the benchmark if
// cleanup fails.
func setupIsolatedQuietWakeBenchPool(b *testing.B) *pgxpool.Pool {
	b.Helper()
	if strings.TrimSpace(os.Getenv("TEST_DATABASE_URL")) == "" {
		b.Skip("TEST_DATABASE_URL not set; run via ./scripts/with-test-database.sh")
	}
	ctx := b.Context()
	controlConfig, err := testdb.ControlConfig(ctx)
	if err != nil {
		b.Fatalf("validate test control database: %v", err)
	}
	controlURL := controlConfig.ConnString()
	controlPool, err := pgxpool.New(ctx, controlURL)
	if err != nil {
		b.Fatalf("connect control db: %v", err)
	}
	b.Cleanup(controlPool.Close)

	var randBuf [8]byte
	if _, err := rand.Read(randBuf[:]); err != nil {
		b.Fatalf("rand db suffix: %v", err)
	}
	dbName := "teamhub_test_quiet_wake_" + hex.EncodeToString(randBuf[:])
	if _, err := controlPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		b.Fatalf("create isolated test db %s: %v", dbName, err)
	}
	b.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if _, err := controlPool.Exec(dropCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)"); err != nil {
			b.Errorf("drop isolated test db %s: %v", dbName, err)
		}
	})

	testDBURL, err := testdb.WithDatabase(controlURL, dbName)
	if err != nil {
		b.Fatalf("testdb.WithDatabase(%s): %v", dbName, err)
	}
	if err := migrations.Up(ctx, testDBURL); err != nil {
		b.Fatalf("migrations.Up(%s): %v", dbName, err)
	}
	pool, err := pgxpool.New(ctx, testDBURL)
	if err != nil {
		b.Fatalf("connect isolated test db: %v", err)
	}
	b.Cleanup(pool.Close)
	return pool
}

const quietWakeBenchmarkSeedSQL = `
BEGIN;

INSERT INTO accounts(id, email, password_hash)
SELECT format('acct_%s', g), format('user%s@bench.test', g), 'hash'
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
       'active', 'Bench agent', 'local/qwen',
       format('actor_human_%s', g),
       'anotherme', format('actor_human_%s', g), 'comp_1', 'pi', 'grant_1'
FROM generate_series(1, 15) g;

INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES
  ('room_small',                  'tenant_1', 'Small Room',                'actor_human_1'),
  ('room_long_human_tip',         'tenant_1', 'Long Human Tip',            'actor_human_1'),
  ('room_long_agent_tip',         'tenant_1', 'Long Ordinary Agent Tip',   'actor_human_1'),
  ('room_filtered_tail_50',       'tenant_1', 'Filtered Tail 50',          'actor_human_1'),
  ('room_filtered_tail_worst',    'tenant_1', 'Filtered Tail Worst',       'actor_human_1'),
  ('room_empty',                  'tenant_1', 'Empty Room',                'actor_human_1'),
  ('room_p1_120_refs_12_replies',  'tenant_1', 'P1 120 Refs x 12 Replies',      'actor_human_1'),
  ('room_p1_zero_wake_2000_refs',  'tenant_1', 'P1 Zero Wake 2000 Refs',        'actor_human_1'),
  ('room_p2_7000_interleaved_rt',  'tenant_1', 'P2 7000 Interleaved RT',        'actor_human_1'),
  ('room_p2_1_50k_intlv_undeliv',  'tenant_1', 'R2 P2#1 50k Intlv Undeliv',     'actor_human_1'),
  ('room_p2_2_50k_deliv_9refs',    'tenant_1', 'R2 P2#2 50k Deliv 9 Refs',      'actor_human_1');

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
  FROM bg_rooms b CROSS JOIN generate_series(1, 200) i
  RETURNING run_id, context_key, status_room_id
)
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('msg_%s_%s', b.room_id, lpad(i::text, 4, '0')),
       b.tenant_id, b.room_id,
       CASE WHEN i % 2 = 1 THEN b.human_id ELSE b.agent_id END,
       'bg message ' || i,
       '[{"type":"text","content":"bg"}]'::jsonb,
       CASE WHEN i % 10 = 0 THEN 'agent_runtime' ELSE 'conversation' END,
       CASE WHEN i % 2 = 0 AND i <= 400 THEN format('run_%s_%s', b.room_id, lpad((i/2)::text, 4, '0')) ELSE NULL END,
       '2026-12-01 00:00:00+00'::timestamptz + (i * interval '30 seconds')
FROM bg_rooms b CROSS JOIN generate_series(1, 500) i;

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
    FROM generate_series(1, 600) g;

    INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
    SELECT format('msg_%s_ord_%s', rm, lpad(g::text, 4, '0')), 'tenant_1', rm,
           CASE WHEN g % 2 = 1 THEN 'actor_human_1' ELSE 'actor_agent_1' END,
           'ord ' || g, '[{"type":"text","content":"ord"}]'::jsonb, 'conversation',
           CASE WHEN g % 2 = 0 THEN format('run_%s_ord_%s', rm, g / 2) ELSE NULL END,
           '2026-12-10 00:00:00+00'::timestamptz + (g * interval '1 minute')
    FROM generate_series(1, 1200) g;

    INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
    SELECT 'ctx_' || rm, format('inp_%s_ord_%s', rm, g), g,
           jsonb_build_object('invocationMessageIds', jsonb_build_array(format('msg_%s_ord_%s', rm, lpad((2*g - 1)::text, 4, '0')))),
           decode(repeat('b', 64), 'hex'), 'inbox',
           format('msg_%s_ord_%s', rm, lpad((2*g - 1)::text, 4, '0')), 'handled',
           format('run_%s_ord_%s', rm, g)
    FROM generate_series(1, 600) g;

    INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
    SELECT format('run_%s_ord_%s', rm, g), 'ctx_' || rm, format('inp_%s_ord_%s', rm, g), 'initial', 0,
           '2026-12-10 00:00:00+00'::timestamptz + ((2*g - 1) * interval '1 minute')
    FROM generate_series(1, 600) g;

    INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
    SELECT format('run_%s_wake_%s', rm, g), 'ctx_' || rm, 'succeeded', '{"type":"succeeded"}'::jsonb,
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           1, rm
    FROM generate_series(1, 200) g;

    INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
    SELECT format('msg_%s_wtrig_%s', rm, lpad(g::text, 4, '0')), 'tenant_1', rm, 'actor_human_1',
           'wake trigger ' || g, '[{"type":"text","content":"wake"}]'::jsonb, 'agent_runtime', NULL,
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes')
    FROM generate_series(1, 200) g;

    INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at)
    SELECT format('wake_%s_%s', rm, lpad(g::text, 4, '0')), 'tenant_1', rm, 'actor_human_1', 'actor_agent_1',
           'wake ' || g, 'routine',
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes'),
           format('msg_%s_wtrig_%s', rm, lpad(g::text, 4, '0')),
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes')
    FROM generate_series(1, 200) g;

    INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
    SELECT 'ctx_' || rm, format('inp_%s_wake_%s', rm, g), 2000 + g,
           jsonb_build_object('invocationMessageIds', jsonb_build_array(format('msg_%s_wtrig_%s', rm, lpad(g::text, 4, '0')))),
           decode(repeat('c', 64), 'hex'), 'inbox', NULL, 'handled', format('run_%s_wake_%s', rm, g)
    FROM generate_series(1, 200) g;

    INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
    SELECT format('run_%s_wake_%s', rm, g), 'ctx_' || rm, format('inp_%s_wake_%s', rm, g), 'initial', 0,
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes')
    FROM generate_series(1, 200) g;

    INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
    SELECT format('msg_%s_wans_%s', rm, lpad(g::text, 4, '0')), 'tenant_1', rm, 'actor_agent_1',
           'wake answer ' || g, '[{"type":"text","content":"wans"}]'::jsonb, 'conversation',
           format('run_%s_wake_%s', rm, g),
           '2026-12-12 00:00:00+00'::timestamptz + (g * interval '2 minutes') + interval '5 seconds'
    FROM generate_series(1, 200) g;

    IF rm = 'room_long_human_tip' THEN
      INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
      VALUES ('msg_' || rm || '_tip', 'tenant_1', rm, 'actor_human_1', 'latest human', '[{"type":"text","content":"hi"}]'::jsonb, 'conversation', NULL, '2026-12-25 12:00:00+00');
    ELSE
      INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
      VALUES ('run_' || rm || '_tip', 'ctx_' || rm, 'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-25 11:59:00+00', '2026-12-25 12:00:00+00', '2026-12-25 11:59:00+00', '2026-12-25 12:00:00+00', 1, rm);
      INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
      VALUES ('ctx_' || rm, 'inp_' || rm || '_tip', 5000, jsonb_build_object('invocationMessageIds', jsonb_build_array('msg_' || rm || '_ord_1199')), decode(repeat('d', 64), 'hex'), 'inbox', 'msg_' || rm || '_ord_1199', 'handled', 'run_' || rm || '_tip');
      INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
      VALUES ('run_' || rm || '_tip', 'ctx_' || rm, 'inp_' || rm || '_tip', 'initial', 0, '2026-12-25 11:59:00+00');
      INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
      VALUES ('msg_' || rm || '_tip', 'tenant_1', rm, 'actor_agent_1', 'latest ordinary agent', '[{"type":"text","content":"done"}]'::jsonb, 'conversation', 'run_' || rm || '_tip', '2026-12-25 12:00:00+00');
    END IF;
  END LOOP;

  FOREACH rm IN ARRAY ARRAY['room_filtered_tail_50', 'room_filtered_tail_worst'] LOOP
    hist_n := 1200;
    wake_n := CASE WHEN rm = 'room_filtered_tail_50' THEN 25 ELSE 150 END;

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
END $$;

INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('msg_p1a_rt_%s', lpad(g::text, 3, '0')), 'tenant_1', 'room_p1_120_refs_12_replies', 'actor_human_1',
       'rt ' || g, '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL,
       '2026-12-20 09:00:00+00'::timestamptz + (g * interval '1 second')
FROM generate_series(1, 120) g;
INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
VALUES ('run_p1a', 'ctx_room_p1_120_refs_12_replies', 'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'room_p1_120_refs_12_replies');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id)
VALUES ('wake_p1a', 'tenant_1', 'room_p1_120_refs_12_replies', 'actor_human_1', 'actor_agent_1', 'w', 'routine', '2026-12-20 09:00:01+00', 'msg_p1a_rt_001');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
VALUES ('ctx_room_p1_120_refs_12_replies', 'inp_p1a', 1,
  jsonb_build_object('invocationMessageIds', (SELECT jsonb_agg(format('msg_p1a_rt_%s', lpad(g::text, 3, '0'))) FROM generate_series(1, 120) g)),
  decode(repeat('a', 64), 'hex'), 'inbox', 'msg_p1a_rt_001', 'handled', 'run_p1a');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
VALUES ('run_p1a', 'ctx_room_p1_120_refs_12_replies', 'inp_p1a', 'initial', 0, '2026-12-20 10:00:00+00');
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('msg_p1a_ans_%s', lpad(g::text, 2, '0')), 'tenant_1', 'room_p1_120_refs_12_replies', 'actor_agent_1',
       'ans ' || g, '[{"type":"text","content":"ans"}]'::jsonb, 'conversation', 'run_p1a',
       '2026-12-20 10:01:00+00'::timestamptz + (g * interval '1 second')
FROM generate_series(1, 12) g;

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

INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('msg_p22_%s', lpad(i::text, 4, '0')), 'tenant_1', 'room_p2_7000_interleaved_rt', 'actor_human_1',
       'rt ' || i, '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL,
       '2026-12-20 00:00:00+00'::timestamptz + (((i * 7919) % 7000) * interval '1 second')
FROM generate_series(1, 7000) i;

-- R2 P2#1: 50,000 interleaved undelivered wakes + ordinary agent reply directly triggered by human source_message_id
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
VALUES ('msg_p21_h', 'tenant_1', 'room_p2_1_50k_intlv_undeliv', 'actor_human_1', 'hi', '[{"type":"text","content":"hi"}]'::jsonb, 'conversation', NULL, '2026-12-20 10:00:00+00');
INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
VALUES ('run_p21', 'ctx_room_p2_1_50k_intlv_undeliv', 'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:01+00', '2026-12-20 10:00:02+00', '2026-12-20 10:00:01+00', '2026-12-20 10:00:02+00', 1, 'room_p2_1_50k_intlv_undeliv');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
VALUES ('ctx_room_p2_1_50k_intlv_undeliv', 'inp_p21', 1, '{}'::jsonb, decode(repeat('a', 64), 'hex'), 'inbox', 'msg_p21_h', 'handled', 'run_p21');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
VALUES ('run_p21', 'ctx_room_p2_1_50k_intlv_undeliv', 'inp_p21', 'initial', 0, '2026-12-20 10:00:01+00');
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
VALUES ('msg_p21_a', 'tenant_1', 'room_p2_1_50k_intlv_undeliv', 'actor_agent_1', 'reply', '[{"type":"text","content":"reply"}]'::jsonb, 'conversation', 'run_p21', '2026-12-20 10:00:05+00');
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at)
SELECT format('wake_p21_%s', i), 'tenant_1', 'room_p2_1_50k_intlv_undeliv', 'actor_human_1', 'actor_agent_1', 'u', 'routine', NULL, NULL,
       '2026-12-19 00:00:00+00'::timestamptz + (((i * 7919) % 50000) * interval '1 second')
FROM generate_series(1, 50000) i;

-- R2 P2#2: 50,000 distinct delivered wakes + matching runtime rows + 8 runtime refs and 1 trailing human ref (9 total)
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
SELECT format('aaa_p22b_rt_%s', lpad(g::text, 5, '0')), 'tenant_1', 'room_p2_2_50k_deliv_9refs', 'actor_human_1',
       'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime', NULL,
       '2026-12-18 00:00:00+00'::timestamptz + (g * interval '1 second')
FROM generate_series(1, 50000) g;
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at)
SELECT format('wake_p22b_%s', g), 'tenant_1', 'room_p2_2_50k_deliv_9refs', 'actor_human_1', 'actor_agent_1', 'w', 'routine',
       '2026-12-18 00:00:00+00'::timestamptz + (g * interval '1 second'),
       format('aaa_p22b_rt_%s', lpad(g::text, 5, '0')),
       '2026-12-18 00:00:00+00'::timestamptz + (g * interval '1 second')
FROM generate_series(1, 50000) g;
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
VALUES ('zzz_p22b_human', 'tenant_1', 'room_p2_2_50k_deliv_9refs', 'actor_human_1', 'hi', '[{"type":"text","content":"hi"}]'::jsonb, 'conversation', NULL, '2026-12-20 09:00:00+00');
INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
VALUES ('run_p22b', 'ctx_room_p2_2_50k_deliv_9refs', 'succeeded', '{"type":"succeeded"}'::jsonb, '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', '2026-12-20 10:00:00+00', '2026-12-20 10:01:00+00', 1, 'room_p2_2_50k_deliv_9refs');
INSERT INTO agent_runtime_inputs(context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, status, local_run_id)
VALUES ('ctx_room_p2_2_50k_deliv_9refs', 'inp_p22b', 1,
  jsonb_build_object('invocationMessageIds',
    (SELECT jsonb_agg(format('aaa_p22b_rt_%s', lpad(g::text, 5, '0')) ORDER BY g) FROM generate_series(1, 8) g)
    || jsonb_build_array('zzz_p22b_human')),
  decode(repeat('c', 64), 'hex'), 'inbox', NULL, 'handled', 'run_p22b');
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
VALUES ('run_p22b', 'ctx_room_p2_2_50k_deliv_9refs', 'inp_p22b', 'initial', 0, '2026-12-20 10:00:00+00');
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
VALUES ('msg_p22b_ans', 'tenant_1', 'room_p2_2_50k_deliv_9refs', 'actor_agent_1', 'ans', '[{"type":"text","content":"ans"}]'::jsonb, 'conversation', 'run_p22b', '2026-12-20 10:01:00+00');

COMMIT;
`

// BenchmarkGetRoomLastConversationAtPostgres measures repeated PG17 execution
// latency of legacy vs optimized GetRoomLastConversationAt across normal and
// adversarial distributions in both force_custom_plan and force_generic_plan
// modes. Heavy repeated timing lives here instead of routine go test runs.
func BenchmarkGetRoomLastConversationAtPostgres(b *testing.B) {
	pool := setupIsolatedQuietWakeBenchPool(b)
	ctx := b.Context()

	if _, err := pool.Exec(ctx, quietWakeBenchmarkSeedSQL); err != nil {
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
		"room_p1_120_refs_12_replies",
		"room_p1_zero_wake_2000_refs",
		"room_p2_7000_interleaved_rt",
		"room_p2_1_50k_intlv_undeliv",
		"room_p2_2_50k_deliv_9refs",
	}
	modes := []string{"force_custom_plan", "force_generic_plan"}
	variants := []struct {
		name string
		sql  string
	}{
		{name: "legacy", sql: legacyGetRoomLastConversationAtBenchSQL},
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
						_, _ = conn.Exec(ctx, "RESET work_mem; RESET hash_mem_multiplier; SET plan_cache_mode = default", pgx.QueryExecModeSimpleProtocol)
						conn.Release()
					}()

					if roomID == "room_p2_2_50k_deliv_9refs" {
						if _, err := conn.Exec(ctx, "SET work_mem = '256kB'; SET hash_mem_multiplier = 1", pgx.QueryExecModeSimpleProtocol); err != nil {
							b.Fatalf("set low work_mem: %v", err)
						}
					}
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
