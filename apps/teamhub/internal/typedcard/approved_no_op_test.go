package typedcard

import (
	"encoding/json"
	"testing"
)

func TestNormalizeApprovedNoOpUsesStructuredReasonCodes(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name   string
		data   map[string]any
		reason string
	}{
		{name: "unchanged", data: map[string]any{"applied": false}, reason: OutcomeReasonNoChangesNeeded},
		{name: "precondition", data: map[string]any{"precondition_skipped": true}, reason: OutcomeReasonPreconditionSkipped},
		{name: "dry run", data: map[string]any{"dry_run": true}, reason: OutcomeReasonDryRunOnly},
		{name: "aborted", data: map[string]any{"aborted_before_apply": true}, reason: OutcomeReasonAbortedBeforeApply},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got := NormalizeApprovedNoOp(DecisionResult{Status: "succeeded", Data: test.data})
			if got.OutcomeCode != OutcomeCodeApprovedNoOp || got.OutcomeReasonCode != test.reason {
				t.Fatalf("got code=%q reason=%q", got.OutcomeCode, got.OutcomeReasonCode)
			}
		})
	}
}

func TestNormalizeApprovedNoOpLeavesAppliedResultsUnchanged(t *testing.T) {
	t.Parallel()
	result := DecisionResult{Status: "succeeded", Outcome: "applied", Data: map[string]any{"applied": true}}
	got := NormalizeApprovedNoOp(result)
	if got.OutcomeCode != "" || got.OutcomeReasonCode != "" {
		t.Fatalf("applied result changed: %+v", got)
	}
}

func TestEncodeDecisionStoredResultIncludesNoOpReason(t *testing.T) {
	t.Parallel()
	raw, err := encodeDecisionStoredResult(DecisionResult{
		Status: "succeeded", OutcomeCode: OutcomeCodeApprovedNoOp,
		OutcomeReasonCode: OutcomeReasonPreconditionSkipped,
	})
	if err != nil {
		t.Fatal(err)
	}
	var result map[string]any
	if err := json.Unmarshal(raw, &result); err != nil {
		t.Fatal(err)
	}
	if result["outcome_code"] != OutcomeCodeApprovedNoOp || result["outcome_reason_code"] != OutcomeReasonPreconditionSkipped {
		t.Fatalf("encoded result=%s", raw)
	}
}
