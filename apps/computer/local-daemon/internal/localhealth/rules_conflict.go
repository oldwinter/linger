package localhealth

import (
	"cmp"
	"slices"
	"strconv"
	"strings"
)

func severityRank(sev string) int {
	if sev == FindingSeverityCritical {
		return 2
	}
	return 1
}

func impactRank(cat string) int {
	switch cat {
	case ImpactStability:
		return 5
	case ImpactReliability:
		return 4
	case ImpactLatency:
		return 3
	case ImpactMemory:
		return 2
	case ImpactQualityUpgrade:
		return 1
	default:
		return 0
	}
}

func confidenceRank(conf string) int {
	if conf == ConfidenceHigh {
		return 2
	}
	return 1
}

func sortPlannedFindings(list []plannedFinding) {
	slices.SortFunc(list, func(a, b plannedFinding) int {
		if c := cmp.Compare(severityRank(b.finding.Severity), severityRank(a.finding.Severity)); c != 0 {
			return c
		}
		if c := cmp.Compare(impactRank(b.finding.ImpactCategory), impactRank(a.finding.ImpactCategory)); c != 0 {
			return c
		}
		if c := cmp.Compare(confidenceRank(b.finding.Confidence), confidenceRank(a.finding.Confidence)); c != 0 {
			return c
		}
		if c := cmp.Compare(rulePriorityRank(a.finding.RuleID), rulePriorityRank(b.finding.RuleID)); c != 0 {
			return c
		}
		return strings.Compare(a.finding.ModelID, b.finding.ModelID)
	})
}

// resolveRuleConflicts applies the deterministic mutual-exclusion matrix and
// conservative same-knob convergence pipeline described in Audit Section 4.3.
func resolveRuleConflicts(candidates []plannedFinding, in EvalInput) []plannedFinding {
	if len(candidates) == 0 {
		return nil
	}

	hasRule := func(id string) bool {
		for _, c := range candidates {
			if c.finding.RuleID == id {
				return true
			}
		}
		return false
	}

	hasOOMOrMem := hasRule(RuleR01OOMStepdown) || hasRule(RuleR08TTLTooLongMemPressure)
	hasR06 := hasRule(RuleR06ReasoningBloat)
	fastDecode := in.Window7d.Metrics.DecodeTokSP50 != nil && *in.Window7d.Metrics.DecodeTokSP50 >= 20.0
	hasAnyPathology := false
	for _, c := range candidates {
		if c.finding.RuleID != RuleR12HeadroomUpgradeOpportunity {
			hasAnyPathology = true
			break
		}
	}

	filtered := make([]plannedFinding, 0, len(candidates))
	for _, c := range candidates {
		switch c.finding.RuleID {
		case RuleR07TTLTooShortColdChurn:
			if hasOOMOrMem {
				continue
			}
		case RuleR05DecodeTooSlowForTier:
			if hasR06 && fastDecode {
				continue
			}
		case RuleR12HeadroomUpgradeOpportunity:
			if hasAnyPathology {
				continue
			}
		}
		filtered = append(filtered, c)
	}

	sortPlannedFindings(filtered)

	// Conservative convergence across overlapping knob keys.
	knobOwnerIdx := make(map[string]int)
	out := make([]plannedFinding, 0, len(filtered))
	for _, cand := range filtered {
		var keptDiffs []ParamDiff
		var keptSteps []MutationStep
		stepByKnob := make(map[string]MutationStep, len(cand.steps))
		for _, st := range cand.steps {
			stepByKnob[st.KnobKey] = st
		}

		for _, d := range cand.finding.ParamDiffs {
			ownerIdx, exists := knobOwnerIdx[d.KnobKey]
			if !exists {
				keptDiffs = append(keptDiffs, d)
				if st, ok := stepByKnob[d.KnobKey]; ok {
					keptSteps = append(keptSteps, st)
				}
				continue
			}
			// Converge conservatively into the higher-priority owner.
			convergeKnobInto(&out[ownerIdx], d, stepByKnob[d.KnobKey], cand.finding.RuleID)
		}

		if len(keptDiffs) == 0 && len(cand.finding.ManualCommands) == 0 && len(cand.finding.ExternalHolders) == 0 {
			continue
		}
		cand.finding.ParamDiffs = keptDiffs
		cand.steps = keptSteps
		idx := len(out)
		for _, d := range keptDiffs {
			knobOwnerIdx[d.KnobKey] = idx
		}
		out = append(out, cand)
	}

	return out
}

func convergeKnobInto(owner *plannedFinding, incomingDiff ParamDiff, incomingStep MutationStep, incomingRuleID string) {
	if !slices.Contains(owner.finding.EvidenceRuleIDs, incomingRuleID) {
		owner.finding.EvidenceRuleIDs = append(owner.finding.EvidenceRuleIDs, incomingRuleID)
	}
	for i := range owner.finding.ParamDiffs {
		if owner.finding.ParamDiffs[i].KnobKey != incomingDiff.KnobKey {
			continue
		}
		chosen, changed := pickConservativeValue(incomingDiff.KnobKey, owner.finding.ParamDiffs[i].AfterValue, incomingDiff.AfterValue)
		if changed {
			owner.finding.ParamDiffs[i].AfterValue = chosen
			for j := range owner.steps {
				if owner.steps[j].KnobKey == incomingDiff.KnobKey {
					owner.steps[j].AfterValue = chosen
					if len(incomingStep.Payload) > 0 {
						owner.steps[j].Payload = incomingStep.Payload
					}
					break
				}
			}
		}
		break
	}
}

func pickConservativeValue(knobKey, existing, incoming string) (string, bool) {
	switch {
	case knobKey == KnobForegroundQuietMs:
		a, errA := strconv.ParseInt(existing, 10, 64)
		b, errB := strconv.ParseInt(incoming, 10, 64)
		if errA == nil && errB == nil && b > a {
			return incoming, true
		}
	case strings.HasPrefix(knobKey, KnobMaxConcurrencyPrefix),
		knobKey == KnobOMLXMaxConcurrentReqs,
		knobKey == KnobOMLXMaxContextTokens,
		knobKey == KnobOMLXMemoryGuardGB,
		knobKey == KnobIdleUnloadTTLSec:
		a, errA := strconv.ParseInt(existing, 10, 64)
		b, errB := strconv.ParseInt(incoming, 10, 64)
		if errA == nil && errB == nil && b < a {
			return incoming, true
		}
	case strings.HasPrefix(knobKey, KnobTeamHubAgentEffortPrefix):
		if effortRank(incoming) < effortRank(existing) {
			return incoming, true
		}
	}
	return existing, false
}

func splitAndAssignFindingIDs(resolved []plannedFinding, computerID string) (top []plannedFinding, secondary []plannedFinding) {
	for i := range resolved {
		f := &resolved[i].finding
		primaryKnob := ""
		primaryVal := ""
		if len(f.ParamDiffs) > 0 {
			primaryKnob = f.ParamDiffs[0].KnobKey
			primaryVal = f.ParamDiffs[0].AfterValue
		}
		f.DedupFingerprint = ComputeDedupFingerprint(computerID, f.RuleID, f.ModelID, primaryKnob, primaryVal)
		f.FindingID = "f_" + strconv.Itoa(i+1)
		for sIdx := range resolved[i].steps {
			resolved[i].steps[sIdx].StepIndex = sIdx
		}
	}
	if len(resolved) <= 3 {
		return resolved, nil
	}
	return resolved[:3], resolved[3:]
}
