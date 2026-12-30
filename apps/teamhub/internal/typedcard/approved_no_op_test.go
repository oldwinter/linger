package typedcard

import (
	"encoding/json"
	"strings"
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

func TestNormalizeApprovedNoOpPreservesExplicitReasonForNonObjectData(t *testing.T) {
	t.Parallel()
	for _, data := range []any{nil, []any{"dry-run"}, "dry-run", true} {
		got := NormalizeApprovedNoOp(DecisionResult{
			Status: "succeeded", OutcomeCode: OutcomeCodeApprovedNoOp,
			OutcomeReasonCode: OutcomeReasonDryRunOnly, Data: data,
		})
		if got.OutcomeCode != OutcomeCodeApprovedNoOp || got.OutcomeReasonCode != OutcomeReasonDryRunOnly {
			t.Fatalf("data=%#v got code=%q reason=%q", data, got.OutcomeCode, got.OutcomeReasonCode)
		}
	}
}

func TestNormalizeApprovedNoOpAppliedAndChangedTakePriority(t *testing.T) {
	t.Parallel()
	for _, key := range []string{"applied", "changed"} {
		got := NormalizeApprovedNoOp(DecisionResult{
			Status: "succeeded", OutcomeCode: OutcomeCodeApprovedNoOp,
			OutcomeReasonCode: OutcomeReasonDryRunOnly,
			Data:              map[string]any{key: true},
		})
		if got.OutcomeCode != "" || got.OutcomeReasonCode != "" {
			t.Fatalf("key=%q got code=%q reason=%q", key, got.OutcomeCode, got.OutcomeReasonCode)
		}
	}
}

func TestNormalizeApprovedNoOpInvalidExplicitReasonFallsBack(t *testing.T) {
	t.Parallel()
	got := NormalizeApprovedNoOp(DecisionResult{
		Status: "succeeded", OutcomeCode: OutcomeCodeApprovedNoOp,
		OutcomeReasonCode: "untrusted_reason", Data: []any{"ignored"},
	})
	if got.OutcomeReasonCode != OutcomeReasonNoChangesNeeded {
		t.Fatalf("got reason=%q", got.OutcomeReasonCode)
	}
}

func TestDecisionNoticeTextKeepsCliActionCodeAndSilentKinds(t *testing.T) {
	t.Parallel()
	view, err := json.Marshal(CliActionConfirmationView{ActionCode: "privacy.policy_downgrade"})
	if err != nil {
		t.Fatal(err)
	}
	text, err := decisionNoticeText("decision_cli", decisionRecord{
		Kind: DecisionKindCliActionConfirmation, Status: "succeeded", View: view,
		Result: []byte(`{"outcome_code":"approved_no_op","outcome_reason_code":"dry_run_only"}`),
	})
	if err != nil || !strings.Contains(text, "privacy.policy_downgrade") || !strings.Contains(text, "dry_run_only") {
		t.Fatalf("cli notice=%q err=%v", text, err)
	}
	for _, kind := range []string{DecisionKindRoomCreation, DecisionKindExternalAccessRequest} {
		text, err := decisionNoticeText("decision_silent", decisionRecord{
			Kind: kind, Status: "succeeded",
			Result: []byte(`{"outcome_code":"approved_no_op","outcome_reason_code":"no_changes_needed"}`),
		})
		if err != nil || text != "" {
			t.Fatalf("kind=%q text=%q err=%v", kind, text, err)
		}
	}
}
