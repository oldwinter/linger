package typedcard

import (
	"encoding/json"
	"strings"
)

var approvedNoOpReasons = map[string]struct{}{
	OutcomeReasonNoChangesNeeded:     {},
	OutcomeReasonPreconditionSkipped: {},
	OutcomeReasonDryRunOnly:          {},
	OutcomeReasonAbortedBeforeApply:  {},
}

// NormalizeApprovedNoOp converts an explicit structured executor result into
// the card's no-op outcome. It deliberately ignores prose and unknown fields.
func NormalizeApprovedNoOp(result DecisionResult) DecisionResult {
	if result.Status != "succeeded" || result.OutcomeCode != "" || result.Data == nil {
		return result
	}
	raw, err := json.Marshal(result.Data)
	if err != nil {
		return result
	}
	var fields struct {
		Applied             *bool  `json:"applied"`
		Changed             *bool  `json:"changed"`
		DryRun              bool   `json:"dry_run"`
		PreconditionSkipped bool   `json:"precondition_skipped"`
		AbortedBeforeApply  bool   `json:"aborted_before_apply"`
		ReasonCode          string `json:"reason_code"`
		OutcomeReasonCode   string `json:"outcome_reason_code"`
	}
	if json.Unmarshal(raw, &fields) != nil {
		return result
	}
	reason := strings.TrimSpace(fields.OutcomeReasonCode)
	if reason == "" {
		reason = strings.TrimSpace(fields.ReasonCode)
	}
	if _, ok := approvedNoOpReasons[reason]; !ok {
		switch {
		case fields.DryRun:
			reason = OutcomeReasonDryRunOnly
		case fields.PreconditionSkipped:
			reason = OutcomeReasonPreconditionSkipped
		case fields.AbortedBeforeApply:
			reason = OutcomeReasonAbortedBeforeApply
		case fields.Applied != nil && !*fields.Applied:
			reason = OutcomeReasonNoChangesNeeded
		case fields.Changed != nil && !*fields.Changed:
			reason = OutcomeReasonNoChangesNeeded
		}
	}
	if _, ok := approvedNoOpReasons[reason]; !ok {
		return result
	}
	result.OutcomeCode = OutcomeCodeApprovedNoOp
	result.OutcomeReasonCode = reason
	return result
}
