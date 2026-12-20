package taskexecution

import (
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestTaskBudgetUsage(t *testing.T) {
	rows := []store.ListTaskBudgetUsageRow{
		{ID: "parent", RunID: "r1", RunStatus: "running", ElapsedMs: 1999, Usage: []byte(`{"one":[{"input":3,"cache_read":2,"output":4,"reasoning":3,"last":{"output":3}}],"two":[]}`), Estimate: []byte(`{"total_estimated_tokens":6000,"estimated":true}`)},
		{ID: "child", RunID: "r2", RunStatus: "succeeded", ElapsedMs: 2001, Usage: []byte(`{"two":[{"cache_write":4},{"input":3}]}`)},
		{ID: "child", RunID: "r3", RunStatus: "failed", Usage: []byte(`{}`)},
	}
	b := store.TaskBudget{Revision: 1, Unit: "tokens", Ceiling: 20}
	v, err := summarizeBudget(b, rows)
	if err != nil || v.Used != 16 || v.State != "near_limit" || v.Remaining != 4 || v.Sources[0].InFlight != 1 || v.Sources[0].EstimatedTokens != 6000 || v.Sources[1].Unmetered != 1 {
		t.Fatalf("usage=%+v err=%v", v, err)
	}
	b.Unit = "seconds"
	b.Ceiling = 4
	if v, err = summarizeBudget(b, rows); err != nil || v.Used != 4 || v.State != "exhausted" {
		t.Fatalf("elapsed=%+v err=%v", v, err)
	}
	if budgetSum(20, 1<<63-1) != 1<<53-1 {
		t.Fatal("usage wrapped")
	}
}
