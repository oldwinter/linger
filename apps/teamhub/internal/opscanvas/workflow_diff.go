package opscanvas

import (
	"fmt"
	"sort"
	"strings"
)

// DiffWorkflowTemplates compares two validated WorkflowTemplates and computes a
// deterministic risk-tiered diff.
//
// Hard security invariants:
//   - Removing ANY you_review: true gate (changing true -> false on a step or
//     handoff, or deleting a step with you_review: true) ALWAYS yields "elevated".
//   - Adding ANY new tool or permission, or expanding privilege tier scope,
//     ALWAYS yields "elevated".
//   - Redirecting a step's assignee_hint or adding a step targeting a new live
//     endpoint via assignee_hint ALWAYS yields "elevated".
//   - Raising send_back_limit or max_hops, adding a step or handoff whose
//     send_back_limit or max_hops exceeds defaults or the previous workflow's
//     hop cap, adding an unreviewed handoff, or introducing an external URI
//     reference in a prompt ALWAYS yields "elevated".
//   - Wording, description, or prompt-only edits with intact review gates,
//     unchanged tools/permissions/targets, and non-increased limits yield "low".
func DiffWorkflowTemplates(prev, next WorkflowTemplate, prevSHA, nextSHA string) WorkflowDiffResult {
	result := WorkflowDiffResult{
		RiskLevel:      WorkflowDiffRiskLow,
		PreviousSHA256: prevSHA,
		NextSHA256:     nextSHA,
		Reasons:        []WorkflowDiffReason{},
		Changes:        []WorkflowDiffChange{},
	}

	addReason := func(code, stepID, handoffKey, field, msg string) {
		result.RiskLevel = WorkflowDiffRiskElevated
		result.Reasons = append(result.Reasons, WorkflowDiffReason{
			Code:       code,
			Severity:   WorkflowDiffRiskElevated,
			StepID:     stepID,
			HandoffKey: handoffKey,
			Field:      field,
			Message:    SanitizeSingleLine(msg, MaxSummaryRunes),
		})
	}
	addChange := func(ch WorkflowDiffChange) {
		ch.Message = SanitizeSingleLine(ch.Message, MaxSummaryRunes)
		result.Changes = append(result.Changes, ch)
	}

	// 1. Metadata diffs (wording-only -> low risk).
	if prev.Name != next.Name {
		addChange(WorkflowDiffChange{
			Kind:        "metadata_modified",
			Field:       "name",
			BeforeValue: prev.Name,
			AfterValue:  next.Name,
			RiskImpact:  WorkflowDiffRiskLow,
			Message:     fmt.Sprintf("Workflow name changed from %q to %q", prev.Name, next.Name),
		})
	}
	if prev.Description != next.Description {
		addChange(WorkflowDiffChange{
			Kind:        "metadata_modified",
			Field:       "description",
			BeforeValue: prev.Description,
			AfterValue:  next.Description,
			RiskImpact:  WorkflowDiffRiskLow,
			Message:     "Workflow description updated",
		})
	}

	// 2. Step diffs.
	prevSteps := make(map[string]WorkflowStep, len(prev.Steps))
	prevAssignedEndpoints := make(map[string]struct{}, len(prev.Steps))
	for _, s := range prev.Steps {
		prevSteps[s.ID] = s
		if ep, ok := parseEndpointFromAssigneeHint(s.AssigneeHint); ok {
			prevAssignedEndpoints[ep.CanonicalNodeID()] = struct{}{}
		}
	}
	nextSteps := make(map[string]WorkflowStep, len(next.Steps))
	for _, s := range next.Steps {
		nextSteps[s.ID] = s
	}

	allStepIDs := make([]string, 0, len(prevSteps)+len(nextSteps))
	seenStepIDs := make(map[string]struct{}, len(prevSteps)+len(nextSteps))
	for id := range prevSteps {
		seenStepIDs[id] = struct{}{}
		allStepIDs = append(allStepIDs, id)
	}
	for id := range nextSteps {
		if _, ok := seenStepIDs[id]; !ok {
			allStepIDs = append(allStepIDs, id)
		}
	}
	sort.Strings(allStepIDs)

	prevMaxTier := maxTemplatePrivilegeTier(prev)
	nextMaxTier := maxTemplatePrivilegeTier(next)

	for _, id := range allStepIDs {
		oldStep, inPrev := prevSteps[id]
		newStep, inNext := nextSteps[id]

		switch {
		case !inPrev && inNext:
			result.Summary.StepsAdded++
			impact := WorkflowDiffRiskLow
			if len(newStep.Tools) > 0 {
				impact = WorkflowDiffRiskElevated
				addReason(
					"tool_added",
					id,
					"",
					"tools",
					fmt.Sprintf("New step %q introduces tool(s): %s", id, strings.Join(newStep.Tools, ", ")),
				)
			}
			if len(newStep.Permissions) > 0 {
				impact = WorkflowDiffRiskElevated
				addReason(
					"permission_added",
					id,
					"",
					"permissions",
					fmt.Sprintf("New step %q introduces permission(s): %s", id, strings.Join(newStep.Permissions, ", ")),
				)
			}
			if ep, ok := parseEndpointFromAssigneeHint(newStep.AssigneeHint); ok {
				if _, existed := prevAssignedEndpoints[ep.CanonicalNodeID()]; !existed {
					impact = WorkflowDiffRiskElevated
					addReason(
						"assignee_hint_added",
						id,
						"",
						"assignee_hint",
						fmt.Sprintf("New step %q targets new assignee_hint %q", id, ep.CanonicalNodeID()),
					)
				}
			} else if structuralExternalURIPattern.MatchString(newStep.AssigneeHint) {
				impact = WorkflowDiffRiskElevated
				addReason(
					"external_egress_added",
					id,
					"",
					"assignee_hint",
					fmt.Sprintf("New step %q assignee_hint references an external URI", id),
				)
			}
			if newStepLimit := effectiveRawSendBackLimit(newStep.SendBackLimit); newStepLimit > DefaultSendBackLimit {
				impact = WorkflowDiffRiskElevated
				addReason(
					"send_back_limit_raised",
					id,
					"",
					"send_back_limit",
					fmt.Sprintf("New step %q sets send_back_limit %d above default %d", id, newStepLimit, DefaultSendBackLimit),
				)
			}
			if structuralExternalURIPattern.MatchString(newStep.Prompt) {
				impact = WorkflowDiffRiskElevated
				addReason(
					"external_egress_added",
					id,
					"",
					"prompt",
					fmt.Sprintf("New step %q prompt references an external URI", id),
				)
			}
			addChange(WorkflowDiffChange{
				Kind:       "step_added",
				StepID:     id,
				AfterValue: newStep.Name,
				RiskImpact: impact,
				Message:    fmt.Sprintf("Added step %q (%s)", id, newStep.Name),
			})

		case inPrev && !inNext:
			result.Summary.StepsRemoved++
			impact := WorkflowDiffRiskLow
			if oldStep.YouReview {
				impact = WorkflowDiffRiskElevated
				addReason(
					"review_gate_removed",
					id,
					"",
					"you_review",
					fmt.Sprintf("Removed step %q that enforced a you_review gate", id),
				)
			}
			addChange(WorkflowDiffChange{
				Kind:        "step_removed",
				StepID:      id,
				BeforeValue: oldStep.Name,
				RiskImpact:  impact,
				Message:     fmt.Sprintf("Removed step %q (%s)", id, oldStep.Name),
			})

		case inPrev && inNext:
			modified := false
			recordStepField := func(field, beforeVal, afterVal string, impact WorkflowDiffRiskLevel, msg string) {
				modified = true
				addChange(WorkflowDiffChange{
					Kind:        "step_modified",
					StepID:      id,
					Field:       field,
					BeforeValue: beforeVal,
					AfterValue:  afterVal,
					RiskImpact:  impact,
					Message:     msg,
				})
			}

			if oldStep.Name != newStep.Name {
				recordStepField("name", oldStep.Name, newStep.Name, WorkflowDiffRiskLow,
					fmt.Sprintf("Step %q renamed from %q to %q", id, oldStep.Name, newStep.Name))
			}
			if oldStep.Description != newStep.Description {
				recordStepField("description", oldStep.Description, newStep.Description, WorkflowDiffRiskLow,
					fmt.Sprintf("Step %q description updated", id))
			}
			if oldStep.AgentRole != newStep.AgentRole {
				recordStepField("agent_role", oldStep.AgentRole, newStep.AgentRole, WorkflowDiffRiskLow,
					fmt.Sprintf("Step %q agent_role changed from %q to %q", id, oldStep.AgentRole, newStep.AgentRole))
			}
			if oldStep.AssigneeHint != newStep.AssigneeHint {
				addReason(
					"assignee_hint_changed",
					id,
					"",
					"assignee_hint",
					fmt.Sprintf("Step %q redirected assignee_hint from %q to %q", id, oldStep.AssigneeHint, newStep.AssigneeHint),
				)
				recordStepField("assignee_hint", oldStep.AssigneeHint, newStep.AssigneeHint, WorkflowDiffRiskElevated,
					fmt.Sprintf("Step %q assignee_hint changed from %q to %q", id, oldStep.AssigneeHint, newStep.AssigneeHint))
			}
			if oldStep.HandIn != newStep.HandIn {
				recordStepField("hand_in", string(oldStep.HandIn), string(newStep.HandIn), WorkflowDiffRiskLow,
					fmt.Sprintf("Step %q hand_in changed from %s to %s", id, oldStep.HandIn, newStep.HandIn))
			}
			if !equalStringSlices(oldStep.Outcomes, newStep.Outcomes) {
				recordStepField("outcomes", strings.Join(oldStep.Outcomes, ", "), strings.Join(newStep.Outcomes, ", "), WorkflowDiffRiskLow,
					fmt.Sprintf("Step %q outcomes updated", id))
			}
			if oldStep.Prompt != newStep.Prompt {
				impact := WorkflowDiffRiskLow
				if hasNewExternalURI(oldStep.Prompt, newStep.Prompt) {
					impact = WorkflowDiffRiskElevated
					addReason("external_egress_added", id, "", "prompt",
						fmt.Sprintf("Step %q prompt introduces an external URI reference", id))
				}
				recordStepField("prompt", truncateRunes(oldStep.Prompt, 120), truncateRunes(newStep.Prompt, 120), impact,
					fmt.Sprintf("Step %q prompt wording updated", id))
			}

			// Hard invariant: removing you_review: true -> ALWAYS elevated.
			if oldStep.YouReview != newStep.YouReview {
				impact := WorkflowDiffRiskLow
				if oldStep.YouReview && !newStep.YouReview {
					impact = WorkflowDiffRiskElevated
					addReason("review_gate_removed", id, "", "you_review",
						fmt.Sprintf("Step %q disabled you_review gate (true -> false)", id))
				}
				recordStepField("you_review", fmt.Sprintf("%t", oldStep.YouReview), fmt.Sprintf("%t", newStep.YouReview), impact,
					fmt.Sprintf("Step %q you_review changed from %t to %t", id, oldStep.YouReview, newStep.YouReview))
			}

			// Hard invariant: raising send_back_limit -> ALWAYS elevated.
			oldLimit := effectiveRawSendBackLimit(oldStep.SendBackLimit)
			newLimit := effectiveRawSendBackLimit(newStep.SendBackLimit)
			if oldLimit != newLimit {
				impact := WorkflowDiffRiskLow
				if newLimit > oldLimit {
					impact = WorkflowDiffRiskElevated
					addReason("send_back_limit_raised", id, "", "send_back_limit",
						fmt.Sprintf("Step %q raised send_back_limit from %d to %d", id, oldLimit, newLimit))
				}
				recordStepField("send_back_limit", fmt.Sprintf("%d", oldLimit), fmt.Sprintf("%d", newLimit), impact,
					fmt.Sprintf("Step %q send_back_limit changed from %d to %d", id, oldLimit, newLimit))
			}

			// Hard invariant: adding ANY tool -> ALWAYS elevated.
			addedTools, removedTools := diffStringSets(oldStep.Tools, newStep.Tools)
			if len(addedTools) > 0 || len(removedTools) > 0 {
				impact := WorkflowDiffRiskLow
				if len(addedTools) > 0 {
					impact = WorkflowDiffRiskElevated
					addReason("tool_added", id, "", "tools",
						fmt.Sprintf("Step %q added tool(s): %s", id, strings.Join(addedTools, ", ")))
				}
				recordStepField("tools", strings.Join(oldStep.Tools, ", "), strings.Join(newStep.Tools, ", "), impact,
					fmt.Sprintf("Step %q tools updated (added: %d, removed: %d)", id, len(addedTools), len(removedTools)))
			}

			// Hard invariant: adding ANY permission -> ALWAYS elevated.
			addedPerms, removedPerms := diffStringSets(oldStep.Permissions, newStep.Permissions)
			if len(addedPerms) > 0 || len(removedPerms) > 0 {
				impact := WorkflowDiffRiskLow
				if len(addedPerms) > 0 {
					impact = WorkflowDiffRiskElevated
					addReason("permission_added", id, "", "permissions",
						fmt.Sprintf("Step %q added permission(s): %s", id, strings.Join(addedPerms, ", ")))
				}
				recordStepField("permissions", strings.Join(oldStep.Permissions, ", "), strings.Join(newStep.Permissions, ", "), impact,
					fmt.Sprintf("Step %q permissions updated (added: %d, removed: %d)", id, len(addedPerms), len(removedPerms)))
			}

			oldStepTier := maxStepPrivilegeTier(oldStep)
			newStepTier := maxStepPrivilegeTier(newStep)
			if newStepTier > oldStepTier {
				addReason("privilege_scope_expanded", id, "", "permissions",
					fmt.Sprintf("Step %q expanded privilege tier from %d to %d", id, oldStepTier, newStepTier))
			}

			if modified {
				result.Summary.StepsModified++
			}
		}
	}

	if nextMaxTier > prevMaxTier {
		addReason("privilege_scope_expanded", "", "", "permissions",
			fmt.Sprintf("Workflow maximum privilege tier increased from %d to %d", prevMaxTier, nextMaxTier))
	}

	// 3. Handoff diffs.
	handoffKey := func(h WorkflowHandoff) string {
		tr := h.Trigger
		if tr == "" {
			tr = HandoffTriggerOnComplete
		}
		return fmt.Sprintf("%s->%s:%s", h.From, h.To, tr)
	}
	// Monotonic review gate: a handoff may add you_review: true, never disable
	// a source step's you_review: true.
	effectiveHandoffReview := func(h WorkflowHandoff, stepMap map[string]WorkflowStep) bool {
		stepRev := false
		if s, ok := stepMap[h.From]; ok {
			stepRev = s.YouReview
		}
		return stepRev || (h.YouReview != nil && *h.YouReview)
	}
	effectiveHandoffSendBack := func(h WorkflowHandoff, stepMap map[string]WorkflowStep) int {
		if h.SendBackLimit != nil {
			return effectiveRawSendBackLimit(*h.SendBackLimit)
		}
		if s, ok := stepMap[h.From]; ok {
			return effectiveRawSendBackLimit(s.SendBackLimit)
		}
		return DefaultSendBackLimit
	}

	hasPrevHandoffs := len(prev.Handoffs) > 0
	prevMaxHops := DefaultHandoffHops
	if hasPrevHandoffs {
		prevMaxHops = 0
		for _, h := range prev.Handoffs {
			if hops := effectiveRawHandoffHops(h.MaxHops); hops > prevMaxHops {
				prevMaxHops = hops
			}
		}
	}

	prevHandoffs := make(map[string]WorkflowHandoff, len(prev.Handoffs))
	for _, h := range prev.Handoffs {
		prevHandoffs[handoffKey(h)] = h
	}
	nextHandoffs := make(map[string]WorkflowHandoff, len(next.Handoffs))
	for _, h := range next.Handoffs {
		nextHandoffs[handoffKey(h)] = h
	}

	allHandoffKeys := make([]string, 0, len(prevHandoffs)+len(nextHandoffs))
	seenHKeys := make(map[string]struct{}, len(prevHandoffs)+len(nextHandoffs))
	for k := range prevHandoffs {
		seenHKeys[k] = struct{}{}
		allHandoffKeys = append(allHandoffKeys, k)
	}
	for k := range nextHandoffs {
		if _, ok := seenHKeys[k]; !ok {
			allHandoffKeys = append(allHandoffKeys, k)
		}
	}
	sort.Strings(allHandoffKeys)

	for _, key := range allHandoffKeys {
		oldH, inPrev := prevHandoffs[key]
		newH, inNext := nextHandoffs[key]

		switch {
		case !inPrev && inNext:
			result.Summary.HandoffsAdded++
			impact := WorkflowDiffRiskLow
			if !effectiveHandoffReview(newH, nextSteps) {
				impact = WorkflowDiffRiskElevated
				addReason("unreviewed_handoff_added", newH.From, key, "you_review",
					fmt.Sprintf("Added handoff %s without a you_review gate", key))
			}
			if newSB := effectiveHandoffSendBack(newH, nextSteps); newSB > DefaultSendBackLimit {
				impact = WorkflowDiffRiskElevated
				addReason("send_back_limit_raised", newH.From, key, "send_back_limit",
					fmt.Sprintf("Added handoff %s with send_back_limit %d above default %d", key, newSB, DefaultSendBackLimit))
			}
			newHops := effectiveRawHandoffHops(newH.MaxHops)
			hopsBaseline := DefaultHandoffHops
			if hasPrevHandoffs && prevMaxHops < hopsBaseline {
				hopsBaseline = prevMaxHops
			}
			if newHops > DefaultHandoffHops {
				impact = WorkflowDiffRiskElevated
				addReason("max_hops_raised", newH.From, key, "max_hops",
					fmt.Sprintf("Added handoff %s with max_hops %d above default %d", key, newHops, DefaultHandoffHops))
			} else if newHops > hopsBaseline {
				impact = WorkflowDiffRiskElevated
				addReason("max_hops_raised", newH.From, key, "max_hops",
					fmt.Sprintf("Added handoff %s with max_hops %d above previous workflow maximum %d", key, newHops, hopsBaseline))
			}
			if structuralExternalURIPattern.MatchString(newH.Prompt) {
				impact = WorkflowDiffRiskElevated
				addReason("external_egress_added", newH.From, key, "prompt",
					fmt.Sprintf("Added handoff %s with an external URI in prompt", key))
			}
			addChange(WorkflowDiffChange{
				Kind:       "handoff_added",
				StepID:     newH.From,
				HandoffKey: key,
				AfterValue: key,
				RiskImpact: impact,
				Message:    fmt.Sprintf("Added handoff %s", key),
			})

		case inPrev && !inNext:
			result.Summary.HandoffsRemoved++
			impact := WorkflowDiffRiskLow
			if effectiveHandoffReview(oldH, prevSteps) {
				impact = WorkflowDiffRiskElevated
				addReason("review_gate_removed", oldH.From, key, "you_review",
					fmt.Sprintf("Removed handoff %s that enforced a you_review gate", key))
			}
			addChange(WorkflowDiffChange{
				Kind:        "handoff_removed",
				StepID:      oldH.From,
				HandoffKey:  key,
				BeforeValue: key,
				RiskImpact:  impact,
				Message:     fmt.Sprintf("Removed handoff %s", key),
			})

		case inPrev && inNext:
			modified := false
			recordHandoffField := func(field, beforeVal, afterVal string, impact WorkflowDiffRiskLevel, msg string) {
				modified = true
				addChange(WorkflowDiffChange{
					Kind:        "handoff_modified",
					StepID:      newH.From,
					HandoffKey:  key,
					Field:       field,
					BeforeValue: beforeVal,
					AfterValue:  afterVal,
					RiskImpact:  impact,
					Message:     msg,
				})
			}

			oldRev := effectiveHandoffReview(oldH, prevSteps)
			newRev := effectiveHandoffReview(newH, nextSteps)
			if oldRev != newRev {
				impact := WorkflowDiffRiskLow
				if oldRev && !newRev {
					impact = WorkflowDiffRiskElevated
					addReason("review_gate_removed", newH.From, key, "you_review",
						fmt.Sprintf("Handoff %s removed you_review gate (true -> false)", key))
				}
				recordHandoffField("you_review", fmt.Sprintf("%t", oldRev), fmt.Sprintf("%t", newRev), impact,
					fmt.Sprintf("Handoff %s effective you_review changed from %t to %t", key, oldRev, newRev))
			}

			oldSB := effectiveHandoffSendBack(oldH, prevSteps)
			newSB := effectiveHandoffSendBack(newH, nextSteps)
			if oldSB != newSB {
				impact := WorkflowDiffRiskLow
				if newSB > oldSB {
					impact = WorkflowDiffRiskElevated
					addReason("send_back_limit_raised", newH.From, key, "send_back_limit",
						fmt.Sprintf("Handoff %s raised send_back_limit from %d to %d", key, oldSB, newSB))
				}
				recordHandoffField("send_back_limit", fmt.Sprintf("%d", oldSB), fmt.Sprintf("%d", newSB), impact,
					fmt.Sprintf("Handoff %s send_back_limit changed from %d to %d", key, oldSB, newSB))
			}

			oldHops := effectiveRawHandoffHops(oldH.MaxHops)
			newHops := effectiveRawHandoffHops(newH.MaxHops)
			if oldHops != newHops {
				impact := WorkflowDiffRiskLow
				if newHops > oldHops {
					impact = WorkflowDiffRiskElevated
					addReason("max_hops_raised", newH.From, key, "max_hops",
						fmt.Sprintf("Handoff %s raised max_hops from %d to %d", key, oldHops, newHops))
				}
				recordHandoffField("max_hops", fmt.Sprintf("%d", oldHops), fmt.Sprintf("%d", newHops), impact,
					fmt.Sprintf("Handoff %s max_hops changed from %d to %d", key, oldHops, newHops))
			}

			if oldH.WhenOutcome != newH.WhenOutcome {
				recordHandoffField("when_outcome", oldH.WhenOutcome, newH.WhenOutcome, WorkflowDiffRiskLow,
					fmt.Sprintf("Handoff %s when_outcome changed from %q to %q", key, oldH.WhenOutcome, newH.WhenOutcome))
			}
			if oldH.Prompt != newH.Prompt {
				impact := WorkflowDiffRiskLow
				if hasNewExternalURI(oldH.Prompt, newH.Prompt) {
					impact = WorkflowDiffRiskElevated
					addReason("external_egress_added", newH.From, key, "prompt",
						fmt.Sprintf("Handoff %s prompt introduces an external URI reference", key))
				}
				recordHandoffField("prompt", truncateRunes(oldH.Prompt, 120), truncateRunes(newH.Prompt, 120), impact,
					fmt.Sprintf("Handoff %s prompt updated", key))
			}

			if modified {
				result.Summary.HandoffsModified++
			}
		}
	}

	result.Summary.ElevatedReasonCount = len(result.Reasons)
	return result
}

func maxTemplatePrivilegeTier(tpl WorkflowTemplate) int {
	best := 0
	for _, s := range tpl.Steps {
		if tier := maxStepPrivilegeTier(s); tier > best {
			best = tier
		}
	}
	return best
}

func maxStepPrivilegeTier(s WorkflowStep) int {
	best := 0
	for _, t := range s.Tools {
		if tier := allowedWorkflowTools[t]; tier > best {
			best = tier
		}
	}
	for _, p := range s.Permissions {
		if tier := allowedWorkflowPermissions[p]; tier > best {
			best = tier
		}
	}
	return best
}

func diffStringSets(prev, next []string) (added, removed []string) {
	prevSet := make(map[string]struct{}, len(prev))
	for _, v := range prev {
		prevSet[v] = struct{}{}
	}
	nextSet := make(map[string]struct{}, len(next))
	for _, v := range next {
		nextSet[v] = struct{}{}
		if _, ok := prevSet[v]; !ok {
			added = append(added, v)
		}
	}
	for _, v := range prev {
		if _, ok := nextSet[v]; !ok {
			removed = append(removed, v)
		}
	}
	sort.Strings(added)
	sort.Strings(removed)
	return added, removed
}

func equalStringSlices(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func hasNewExternalURI(before, after string) bool {
	afterURIs := structuralExternalURIPattern.FindAllString(after, -1)
	if len(afterURIs) == 0 {
		return false
	}
	beforeSet := make(map[string]struct{})
	for _, u := range structuralExternalURIPattern.FindAllString(before, -1) {
		beforeSet[strings.ToLower(u)] = struct{}{}
	}
	for _, u := range afterURIs {
		if _, existed := beforeSet[strings.ToLower(u)]; !existed {
			return true
		}
	}
	return false
}

func effectiveRawSendBackLimit(v int) int {
	if v > MaxSendBackLimit {
		return v
	}
	return clampSendBackLimit(v)
}

func effectiveRawHandoffHops(v int) int {
	if v > MaxHandoffHops {
		return v
	}
	return clampHandoffHops(v)
}
