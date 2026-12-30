package typedcard

import (
	"encoding/json"
	"fmt"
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
	if result.Status != "succeeded" {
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
	if result.Data != nil {
		raw, err := json.Marshal(result.Data)
		if err == nil {
			_ = json.Unmarshal(raw, &fields)
		}
	}
	if (fields.Applied != nil && *fields.Applied) || (fields.Changed != nil && *fields.Changed) {
		if result.OutcomeCode == OutcomeCodeApprovedNoOp {
			result.OutcomeCode, result.OutcomeReasonCode = "", ""
		}
		return result
	}
	reason := strings.TrimSpace(result.OutcomeReasonCode)
	if _, ok := approvedNoOpReasons[reason]; !ok {
		reason = strings.TrimSpace(fields.OutcomeReasonCode)
	}
	if reason == "" {
		reason = strings.TrimSpace(fields.ReasonCode)
	}
	if result.OutcomeCode == OutcomeCodeApprovedNoOp {
		if _, ok := approvedNoOpReasons[reason]; !ok {
			reason = OutcomeReasonNoChangesNeeded
		}
	} else if _, ok := approvedNoOpReasons[reason]; !ok {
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

func approvedNoOpReason(result decisionStoredResult) (string, bool) {
	if result.OutcomeCode != OutcomeCodeApprovedNoOp {
		return "", false
	}
	reason := strings.TrimSpace(result.OutcomeReasonCode)
	if _, ok := approvedNoOpReasons[reason]; !ok {
		reason = OutcomeReasonNoChangesNeeded
	}
	return reason, true
}

func approvedNoOpNoticeText(decisionID, status string, result decisionStoredResult) (string, bool) {
	if status != "succeeded" {
		return "", false
	}
	reason, ok := approvedNoOpReason(result)
	if !ok {
		return "", false
	}
	return fmt.Sprintf("Decision %s was approved, but no changes were made (reason: %s).", decisionID, reason), true
}

func approvedNoOpNoticeOrFallback(decisionID, status string, result decisionStoredResult, fallback string) string {
	if text, ok := approvedNoOpNoticeText(decisionID, status, result); ok {
		return text
	}
	return fallback
}
