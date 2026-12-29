package opscanvas

import (
	"fmt"
	"sort"
	"strings"
	"time"
)

type candidateWireSpec struct {
	handoff       WorkflowHandoff
	source        HandoffEndpoint
	target        HandoffEndpoint
	prompt        string
	youReview     bool
	sendBackLimit int
	maxHops       int
	handIn        string
}

type workflowWireReconcileResult struct {
	nextWires    []persistedHandoffWire
	tombstones   []persistedDeletedWire
	createdCount int
	updatedCount int
	removedCount int
	touchedIDs   []string
}

// validateUniqueCandidateWireSpecs rejects any import batch where two logical
// handoffs resolve to the same live (source, target, trigger) tuple before any
// wire state mutates, eliminating order-dependent overwrites and invalidations.
func validateUniqueCandidateWireSpecs(specs []candidateWireSpec) error {
	seen := make(map[string]candidateWireSpec, len(specs))
	for _, sp := range specs {
		epKey := wireEndpointTriggerKey(sp.source, sp.target, sp.handoff.Trigger)
		if first, dup := seen[epKey]; dup {
			return fmt.Errorf(
				"%w: handoffs %s->%s and %s->%s both resolve to %s -> %s (%s)",
				ErrDuplicateHandoffWire,
				first.handoff.From, first.handoff.To,
				sp.handoff.From, sp.handoff.To,
				sp.source.CanonicalNodeID(), sp.target.CanonicalNodeID(),
				sp.handoff.Trigger,
			)
		}
		seen[epKey] = sp
	}
	return nil
}

// reconcileWorkflowImportWires computes the complete candidate wire state and
// tombstones for a workflow import on a cloned slice so callers can validate
// final-graph DAG acyclicity and commit atomically or abort with zero side
// effects.
//
// Matching runs in three deterministic stages:
//  1. Exact (source, target, trigger) match across the caller's wires.
//  2. Same-template exact-trigger step-pair match (templateId, from, to, trigger).
//  3. Same-template unique 1-to-1 trigger-agnostic step-pair match
//     (templateId, from, to) so changing a unique step pair's trigger updates
//     its wire in place and invalidates pending runs while preserving explicit
//     dual-trigger templates.
//
// Any remaining unmatched wire owned by this template (or any unmatched caller
// wire when replaceExisting is true) is retired with a cut tombstone before
// final-graph cycle validation so superseded template edges never stay active
// or trigger false cycles. Unrelated non-template wires stay untouched unless
// replaceExisting is true.
func reconcileWorkflowImportWires(
	scope Scope,
	templateID string,
	specs []candidateWireSpec,
	existingWires []persistedHandoffWire,
	existingTombstones []persistedDeletedWire,
	replaceExisting bool,
	now time.Time,
) (workflowWireReconcileResult, error) {
	working := make([]persistedHandoffWire, len(existingWires))
	for i, w := range existingWires {
		w.Runs = append([]persistedHandoffRun(nil), w.Runs...)
		working[i] = w
	}
	tombstones := append([]persistedDeletedWire(nil), existingTombstones...)

	specToWireIdx := make([]int, len(specs))
	for k := range specToWireIdx {
		specToWireIdx[k] = -1
	}
	matchedWire := make([]bool, len(working))

	// Stage 1: Exact (source, target, trigger) match across caller's wires.
	for k, sp := range specs {
		for i := range working {
			if matchedWire[i] {
				continue
			}
			w := working[i]
			if w.AccountID == scope.AccountID &&
				w.Source.Normalize() == sp.source &&
				w.Target.Normalize() == sp.target &&
				w.Trigger == sp.handoff.Trigger {
				specToWireIdx[k] = i
				matchedWire[i] = true
				break
			}
		}
	}

	// Stage 2a: Same-template exact-trigger step-pair match.
	if templateID != "" {
		for k, sp := range specs {
			if specToWireIdx[k] >= 0 || sp.handoff.From == "" || sp.handoff.To == "" {
				continue
			}
			for i := range working {
				if matchedWire[i] {
					continue
				}
				w := working[i]
				if w.AccountID == scope.AccountID &&
					w.WorkflowTemplateID == templateID &&
					w.SourceStepID == sp.handoff.From &&
					w.TargetStepID == sp.handoff.To &&
					w.Trigger == sp.handoff.Trigger {
					specToWireIdx[k] = i
					matchedWire[i] = true
					break
				}
			}
		}

		// Stage 2b: Unique 1-to-1 trigger-agnostic fallback on same (from, to).
		unmatchedSpecsByPair := make(map[string][]int)
		for k, sp := range specs {
			if specToWireIdx[k] >= 0 || sp.handoff.From == "" || sp.handoff.To == "" {
				continue
			}
			pairKey := wireStepPairKey(sp.handoff.From, sp.handoff.To)
			unmatchedSpecsByPair[pairKey] = append(unmatchedSpecsByPair[pairKey], k)
		}
		unmatchedWiresByPair := make(map[string][]int)
		for i, w := range working {
			if matchedWire[i] || w.AccountID != scope.AccountID || w.WorkflowTemplateID != templateID || w.SourceStepID == "" || w.TargetStepID == "" {
				continue
			}
			pairKey := wireStepPairKey(w.SourceStepID, w.TargetStepID)
			unmatchedWiresByPair[pairKey] = append(unmatchedWiresByPair[pairKey], i)
		}
		pairKeys := make([]string, 0, len(unmatchedSpecsByPair))
		for pk := range unmatchedSpecsByPair {
			pairKeys = append(pairKeys, pk)
		}
		sort.Strings(pairKeys)
		for _, pk := range pairKeys {
			specList := unmatchedSpecsByPair[pk]
			wireList := unmatchedWiresByPair[pk]
			if len(specList) == 1 && len(wireList) == 1 {
				specToWireIdx[specList[0]] = wireList[0]
				matchedWire[wireList[0]] = true
			}
		}
	}

	var (
		createdCount int
		updatedCount int
		removedCount int
		touchedIDs   = make([]string, 0, len(specs))
	)

	// Apply matched in-place updates on working wires.
	for k, sp := range specs {
		idx := specToWireIdx[k]
		if idx < 0 {
			continue
		}
		w := working[idx]
		changedPolicyFields, wireChanged := applyCandidateSpecToWire(&w, templateID, sp)
		if w.ConfigRevision == 0 {
			w.ConfigRevision = 1
		}
		if wireChanged {
			w.ConfigRevision++
		}
		if len(changedPolicyFields) > 0 {
			invalidateWorkflowAwaitingRuns(&w, now, changedPolicyFields)
			w.Runs = trimPersistedHandoffRuns(w.Runs, MaxTerminalHandoffRunsRetained)
		}
		w.UpdatedAt = now
		working[idx] = w
		updatedCount++
		touchedIDs = append(touchedIDs, w.WireID)
	}

	// Retire unmatched wires owned by this template (or all unmatched caller
	// wires when replaceExisting is true) before creating new wires and running
	// final-graph DAG cycle validation.
	nextWires := make([]persistedHandoffWire, 0, len(working)+len(specs))
	for i, w := range working {
		if !matchedWire[i] && w.AccountID == scope.AccountID && (replaceExisting || (templateID != "" && w.WorkflowTemplateID == templateID)) {
			cutWirePendingRuns(&w, 0, now)
			tombstones = append(tombstones, persistedDeletedWire{
				WireID:         w.WireID,
				AccountID:      w.AccountID,
				DeletedAt:      now,
				LastRunReceipt: cloneHandoffRunReceipt(w.LastRunReceipt),
			})
			removedCount++
			continue
		}
		nextWires = append(nextWires, w)
	}

	// Create new wires for unmatched incoming specs.
	for k, sp := range specs {
		if specToWireIdx[k] >= 0 {
			continue
		}
		if len(nextWires) >= MaxHandoffWiresPerTenant {
			return workflowWireReconcileResult{}, fmt.Errorf("%w: tenant handoff wire cap (%d) reached", ErrWireLimitExceeded, MaxHandoffWiresPerTenant)
		}
		created := persistedHandoffWire{
			WireID:                newRandomHexID("hwire"),
			AccountID:             scope.AccountID,
			HumanActorID:          scope.HumanActorID,
			ConfigRevision:        1,
			Source:                sp.source,
			Target:                sp.target,
			Trigger:               sp.handoff.Trigger,
			HandoffPromptTemplate: sp.prompt,
			RequireOwnerApproval:  sp.youReview,
			YouReview:             sp.youReview,
			SendBackLimit:         sp.sendBackLimit,
			WorkflowTemplateID:    templateID,
			SourceStepID:          sp.handoff.From,
			TargetStepID:          sp.handoff.To,
			HandIn:                sp.handIn,
			Enabled:               true,
			MaxHops:               sp.maxHops,
			CreatedAt:             now,
			UpdatedAt:             now,
		}
		nextWires = append(nextWires, created)
		createdCount++
		touchedIDs = append(touchedIDs, created.WireID)
	}

	return workflowWireReconcileResult{
		nextWires:    nextWires,
		tombstones:   tombstones,
		createdCount: createdCount,
		updatedCount: updatedCount,
		removedCount: removedCount,
		touchedIDs:   touchedIDs,
	}, nil
}

func applyCandidateSpecToWire(w *persistedHandoffWire, templateID string, sp candidateWireSpec) ([]string, bool) {
	prevSource := w.Source.Normalize()
	prevTarget := w.Target.Normalize()
	prevTrigger := w.Trigger
	prevPrompt := w.HandoffPromptTemplate
	prevYouReview := w.YouReview
	prevRequireOwnerApproval := w.RequireOwnerApproval
	prevSendBackLimit := clampSendBackLimit(w.SendBackLimit)
	prevMaxHops := clampHandoffHops(w.MaxHops)
	prevEnabled := w.Enabled
	prevTemplateID := w.WorkflowTemplateID
	prevSourceStepID := w.SourceStepID
	prevTargetStepID := w.TargetStepID
	prevHandIn := w.HandIn

	w.Source = sp.source
	w.Target = sp.target
	w.Trigger = sp.handoff.Trigger
	w.HandoffPromptTemplate = sp.prompt
	w.YouReview = sp.youReview
	w.SendBackLimit = sp.sendBackLimit
	w.RequireOwnerApproval = sp.youReview
	w.MaxHops = sp.maxHops
	w.WorkflowTemplateID = templateID
	w.SourceStepID = sp.handoff.From
	w.TargetStepID = sp.handoff.To
	w.HandIn = sp.handIn
	w.Enabled = true

	stepBindingChanged := prevTemplateID != "" &&
		prevTemplateID == templateID &&
		((prevSourceStepID != "" && prevSourceStepID != sp.handoff.From) ||
			(prevTargetStepID != "" && prevTargetStepID != sp.handoff.To))

	changedPolicyFields := make([]string, 0, 4)
	if prevSource != sp.source {
		changedPolicyFields = append(changedPolicyFields, "source")
	}
	if prevTarget != sp.target {
		changedPolicyFields = append(changedPolicyFields, "target")
	}
	if prevTrigger != sp.handoff.Trigger {
		changedPolicyFields = append(changedPolicyFields, "trigger")
	}
	if prevPrompt != sp.prompt {
		changedPolicyFields = append(changedPolicyFields, "prompt")
	}
	if prevYouReview != sp.youReview {
		changedPolicyFields = append(changedPolicyFields, "you_review")
	}
	if prevRequireOwnerApproval != sp.youReview {
		changedPolicyFields = append(changedPolicyFields, "require_owner_approval")
	}
	if prevSendBackLimit != sp.sendBackLimit {
		changedPolicyFields = append(changedPolicyFields, "send_back_limit")
	}
	if prevMaxHops != sp.maxHops {
		changedPolicyFields = append(changedPolicyFields, "max_hops")
	}
	if stepBindingChanged {
		changedPolicyFields = append(changedPolicyFields, "step_binding")
	}

	wireChanged := len(changedPolicyFields) > 0 ||
		!prevEnabled ||
		prevTemplateID != templateID ||
		prevSourceStepID != sp.handoff.From ||
		prevTargetStepID != sp.handoff.To ||
		prevHandIn != sp.handIn
	return changedPolicyFields, wireChanged
}

func invalidateWorkflowAwaitingRuns(wire *persistedHandoffWire, now time.Time, changedFields []string) int {
	msg := "Cancelled because workflow handoff configuration changed while awaiting approval"
	if len(changedFields) > 0 {
		msg = fmt.Sprintf("Cancelled because workflow handoff %s changed while awaiting approval", strings.Join(changedFields, ", "))
	}
	var (
		cancelled      int
		lastRec        *HandoffRunReceipt
		cancelledOpIDs []string
	)
	for i := range wire.Runs {
		r := &wire.Runs[i]
		if r.Status != HandoffRunStatusAwaitingApproval && r.Status != HandoffRunStatusAwaitingReview {
			continue
		}
		r.Status = HandoffRunStatusCancelled
		r.ReasonCode = "wire_config_changed"
		r.Message = SanitizeSingleLine(msg, MaxSummaryRunes)
		r.CancelledAt = &now
		r.UpdatedAt = now
		clearQueuedRunMetadata(r)
		rec := r.toReceipt()
		lastRec = &rec
		cancelledOpIDs = append(cancelledOpIDs, r.OperationID)
		cancelled++
	}
	for _, opID := range cancelledOpIDs {
		wire.Runs = stripQueuedLeaseSupersededSentinels(wire.Runs, opID)
	}
	if lastRec != nil {
		wire.LastRunReceipt = lastRec
	}
	return cancelled
}

func wireEndpointTriggerKey(src, dst HandoffEndpoint, trigger HandoffTrigger) string {
	return src.Normalize().CanonicalNodeID() + "\x00" + dst.Normalize().CanonicalNodeID() + "\x00" + string(trigger)
}

func wireStepPairKey(fromStep, toStep string) string {
	return fromStep + "\x00" + toStep
}
