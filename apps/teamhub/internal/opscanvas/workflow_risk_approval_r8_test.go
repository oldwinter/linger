package opscanvas

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func r8RiskApprovalRawState() RawState {
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	return RawState{
		Rooms: []RoomRecord{
			{ID: "room_internal", Name: "Internal Review Room", UpdatedAt: now},
			{ID: "room_external_broadcast", Name: "External Broadcast Room", UpdatedAt: now},
			{ID: "room_archive", Name: "Archive Room", UpdatedAt: now},
		},
		Agents: []AgentRecord{
			{ActorID: "act_writer", DisplayName: "Brief Writer", UpdatedAt: now},
			{ActorID: "act_reviewer", DisplayName: "Brief Reviewer", UpdatedAt: now},
		},
		Tasks: []TaskRecord{
			{ID: "wi_draft", Title: "Prepare Weekly Brief", State: "in_progress", OriginRoomID: "room_internal", UpdatedAt: now},
		},
	}
}

const r8BaseWorkflowYAML = `schema_version: "1"
id: internal-briefing
name: Internal Team Briefing
description: Gather team highlights, review them, and post internally.
steps:
  - id: draft_brief
    name: Draft Brief
    description: Summarize weekly notes into a concise brief.
    agent_role: writer
    assignee_hint: agent:act_writer
    hand_in: note
    you_review: true
    send_back_limit: 2
    prompt: Draft the weekly highlights note for owner review.
  - id: publish_brief
    name: Share Brief
    description: Share the approved brief in the internal room.
    agent_role: coordinator
    assignee_hint: room:room_internal
    hand_in: document
    you_review: false
    send_back_limit: 2
    prompt: Share the owner-approved brief in the internal room.
handoffs:
  - from: draft_brief
    to: publish_brief
    trigger: on_complete
    prompt: Share the owner-approved weekly brief.
    you_review: true
    send_back_limit: 2
    max_hops: 2
`

const r8DefaultBoundsWorkflowYAML = `schema_version: "1"
id: default-bounds-briefing
name: Default Bounds Briefing
description: Gather team highlights, review them, and post internally.
steps:
  - id: draft_brief
    name: Draft Brief
    agent_role: writer
    assignee_hint: agent:act_writer
    hand_in: note
    you_review: true
    send_back_limit: 3
    prompt: Draft the weekly highlights note for owner review.
  - id: publish_brief
    name: Share Brief
    agent_role: coordinator
    assignee_hint: room:room_internal
    hand_in: document
    you_review: false
    send_back_limit: 3
    prompt: Share the owner-approved brief in the internal room.
handoffs:
  - from: draft_brief
    to: publish_brief
    trigger: on_complete
    prompt: Share the owner-approved weekly brief.
    you_review: true
    send_back_limit: 3
    max_hops: 5
`

func hasDiffReason(reasons []WorkflowDiffReason, code, stepID, handoffKey, field string) bool {
	for _, r := range reasons {
		if r.Code != code {
			continue
		}
		if stepID != "" && r.StepID != stepID {
			continue
		}
		if handoffKey != "" && r.HandoffKey != handoffKey {
			continue
		}
		if field != "" && r.Field != field {
			continue
		}
		if r.Severity == WorkflowDiffRiskElevated && strings.TrimSpace(r.Message) != "" {
			return true
		}
	}
	return false
}

func hasDiffChangeImpact(changes []WorkflowDiffChange, kind, stepID, handoffKey, field string, want WorkflowDiffRiskLevel) bool {
	for _, ch := range changes {
		if ch.Kind != kind {
			continue
		}
		if stepID != "" && ch.StepID != stepID {
			continue
		}
		if handoffKey != "" && ch.HandoffKey != handoffKey {
			continue
		}
		if field != "" && ch.Field != field {
			continue
		}
		if ch.RiskImpact == want {
			return true
		}
	}
	return false
}

func TestWorkflowDiffAssigneeHintRedirectionForcesElevatedRisk(t *testing.T) {
	ctx := context.Background()
	svc, scope := newPhase3TestService(t, r8RiskApprovalRawState(), nil)

	t.Run("cross-room assignee_hint redirection room_internal to room_external_broadcast", func(t *testing.T) {
		nextYAML := strings.Replace(
			r8BaseWorkflowYAML,
			"assignee_hint: room:room_internal",
			"assignee_hint: room:room_external_broadcast",
			1,
		)
		diff, err := svc.DiffWorkflow(ctx, scope, WorkflowDiffInput{
			PreviousYAML: r8BaseWorkflowYAML,
			NextYAML:     nextYAML,
		})
		if err != nil {
			t.Fatalf("DiffWorkflow failed: %v", err)
		}
		if diff.RiskLevel != WorkflowDiffRiskElevated {
			t.Fatalf("expected elevated risk on assignee_hint redirection, got %s (reasons=%+v)", diff.RiskLevel, diff.Reasons)
		}
		if len(diff.Reasons) == 0 || diff.Summary.ElevatedReasonCount != len(diff.Reasons) {
			t.Fatalf("expected non-empty reasons matching ElevatedReasonCount, got count=%d reasons=%+v", diff.Summary.ElevatedReasonCount, diff.Reasons)
		}
		if !hasDiffReason(diff.Reasons, "assignee_hint_changed", "publish_brief", "", "assignee_hint") {
			t.Fatalf("expected assignee_hint_changed reason on publish_brief, got %+v", diff.Reasons)
		}
		if !hasDiffChangeImpact(diff.Changes, "step_modified", "publish_brief", "", "assignee_hint", WorkflowDiffRiskElevated) {
			t.Fatalf("expected elevated step_modified change for assignee_hint, got %+v", diff.Changes)
		}
	})

	t.Run("agent to room target redirection forces elevated risk", func(t *testing.T) {
		nextYAML := strings.Replace(
			r8BaseWorkflowYAML,
			"assignee_hint: agent:act_writer",
			"assignee_hint: room:room_external_broadcast",
			1,
		)
		diff, err := svc.DiffWorkflow(ctx, scope, WorkflowDiffInput{
			PreviousYAML: r8BaseWorkflowYAML,
			NextYAML:     nextYAML,
		})
		if err != nil {
			t.Fatalf("DiffWorkflow failed: %v", err)
		}
		if diff.RiskLevel != WorkflowDiffRiskElevated {
			t.Fatalf("expected elevated risk when redirecting agent to room, got %s", diff.RiskLevel)
		}
		if !hasDiffReason(diff.Reasons, "assignee_hint_changed", "draft_brief", "", "assignee_hint") {
			t.Fatalf("expected assignee_hint_changed reason on draft_brief, got %+v", diff.Reasons)
		}
	})

	t.Run("clearing or introducing assignee_hint on existing step forces elevated risk", func(t *testing.T) {
		clearedYAML := strings.Replace(r8BaseWorkflowYAML, "    assignee_hint: room:room_internal\n", "", 1)
		diffClear, err := svc.DiffWorkflow(ctx, scope, WorkflowDiffInput{
			PreviousYAML: r8BaseWorkflowYAML,
			NextYAML:     clearedYAML,
		})
		if err != nil {
			t.Fatalf("DiffWorkflow clear failed: %v", err)
		}
		if diffClear.RiskLevel != WorkflowDiffRiskElevated || !hasDiffReason(diffClear.Reasons, "assignee_hint_changed", "publish_brief", "", "assignee_hint") {
			t.Fatalf("expected elevated risk when clearing assignee_hint, got level=%s reasons=%+v", diffClear.RiskLevel, diffClear.Reasons)
		}

		boundYAML := strings.Replace(
			clearedYAML,
			"    hand_in: document\n",
			"    assignee_hint: room:room_external_broadcast\n    hand_in: document\n",
			1,
		)
		diffBind, err := svc.DiffWorkflow(ctx, scope, WorkflowDiffInput{
			PreviousYAML: clearedYAML,
			NextYAML:     boundYAML,
		})
		if err != nil {
			t.Fatalf("DiffWorkflow bind failed: %v", err)
		}
		if diffBind.RiskLevel != WorkflowDiffRiskElevated || !hasDiffReason(diffBind.Reasons, "assignee_hint_changed", "publish_brief", "", "assignee_hint") {
			t.Fatalf("expected elevated risk when binding empty assignee_hint, got level=%s reasons=%+v", diffBind.RiskLevel, diffBind.Reasons)
		}
	})

	t.Run("step_added introducing new live room assignee_hint forces elevated risk", func(t *testing.T) {
		nextYAML := strings.Replace(
			r8DefaultBoundsWorkflowYAML,
			"handoffs:\n",
			`  - id: broadcast_brief
    name: Broadcast Brief
    agent_role: coordinator
    assignee_hint: room:room_external_broadcast
    hand_in: note
    you_review: false
    send_back_limit: 3
    prompt: Share the brief externally.
handoffs:
`,
			1,
		) + `  - from: publish_brief
    to: broadcast_brief
    trigger: on_complete
    prompt: Forward approved brief.
    you_review: true
    send_back_limit: 3
    max_hops: 5
`
		diff, err := svc.DiffWorkflow(ctx, scope, WorkflowDiffInput{
			PreviousYAML: r8DefaultBoundsWorkflowYAML,
			NextYAML:     nextYAML,
		})
		if err != nil {
			t.Fatalf("DiffWorkflow failed: %v", err)
		}
		if diff.RiskLevel != WorkflowDiffRiskElevated {
			t.Fatalf("expected elevated risk when step_added introduces new room target, got %s (reasons=%+v)", diff.RiskLevel, diff.Reasons)
		}
		if !hasDiffReason(diff.Reasons, "assignee_hint_added", "broadcast_brief", "", "assignee_hint") {
			t.Fatalf("expected assignee_hint_added reason for broadcast_brief, got %+v", diff.Reasons)
		}
		if !hasDiffChangeImpact(diff.Changes, "step_added", "broadcast_brief", "", "", WorkflowDiffRiskElevated) {
			t.Fatalf("expected elevated step_added change for broadcast_brief, got %+v", diff.Changes)
		}
	})

	t.Run("step_added reusing existing endpoint with default bounds stays low", func(t *testing.T) {
		nextYAML := strings.Replace(
			r8DefaultBoundsWorkflowYAML,
			"handoffs:\n",
			`  - id: archive_brief
    name: Archive Brief
    agent_role: coordinator
    assignee_hint: room:room_internal
    hand_in: note
    you_review: false
    send_back_limit: 3
    prompt: Record the approved brief in the same internal room.
handoffs:
`,
			1,
		) + `  - from: publish_brief
    to: archive_brief
    trigger: on_complete
    prompt: Archive the approved brief.
    you_review: true
    send_back_limit: 3
    max_hops: 5
`
		diff, err := svc.DiffWorkflow(ctx, scope, WorkflowDiffInput{
			PreviousYAML: r8DefaultBoundsWorkflowYAML,
			NextYAML:     nextYAML,
		})
		if err != nil {
			t.Fatalf("DiffWorkflow failed: %v", err)
		}
		if diff.RiskLevel != WorkflowDiffRiskLow || len(diff.Reasons) != 0 {
			t.Fatalf("expected low risk when reusing existing endpoint with default bounds, got level=%s reasons=%+v", diff.RiskLevel, diff.Reasons)
		}
	})
}

func TestWorkflowDiffAddedHandoffExceedingBoundsForcesElevatedRisk(t *testing.T) {
	ctx := context.Background()
	svc, scope := newPhase3TestService(t, r8RiskApprovalRawState(), nil)

	appendStepAndHandoff := func(baseYAML, stepBlock, handoffBlock string) string {
		withStep := strings.Replace(baseYAML, "handoffs:\n", stepBlock+"handoffs:\n", 1)
		return withStep + handoffBlock
	}

	t.Run("added step and handoff with you_review=true send_back_limit=5 max_hops=5 elevates", func(t *testing.T) {
		nextYAML := appendStepAndHandoff(
			r8BaseWorkflowYAML,
			`  - id: follow_up
    name: Follow Up
    agent_role: coordinator
    hand_in: note
    you_review: true
    send_back_limit: 5
    prompt: Prepare follow-up actions.
`,
			`  - from: publish_brief
    to: follow_up
    trigger: on_complete
    prompt: Forward brief for follow-up.
    you_review: true
    send_back_limit: 5
    max_hops: 5
`,
		)
		diff, err := svc.DiffWorkflow(ctx, scope, WorkflowDiffInput{
			PreviousYAML: r8BaseWorkflowYAML,
			NextYAML:     nextYAML,
		})
		if err != nil {
			t.Fatalf("DiffWorkflow failed: %v", err)
		}
		if diff.RiskLevel != WorkflowDiffRiskElevated {
			t.Fatalf("expected elevated risk for added handoff with send_back_limit=5 max_hops=5, got %s (reasons=%+v)", diff.RiskLevel, diff.Reasons)
		}
		const hKey = "publish_brief->follow_up:on_complete"
		if !hasDiffReason(diff.Reasons, "send_back_limit_raised", "publish_brief", hKey, "send_back_limit") {
			t.Fatalf("expected send_back_limit_raised reason on added handoff, got %+v", diff.Reasons)
		}
		if !hasDiffReason(diff.Reasons, "max_hops_raised", "publish_brief", hKey, "max_hops") {
			t.Fatalf("expected max_hops_raised reason on added handoff, got %+v", diff.Reasons)
		}
		if !hasDiffChangeImpact(diff.Changes, "handoff_added", "publish_brief", hKey, "", WorkflowDiffRiskElevated) {
			t.Fatalf("expected elevated handoff_added change, got %+v", diff.Changes)
		}
	})

	t.Run("send_back_limit above DefaultSendBackLimit alone elevates", func(t *testing.T) {
		nextYAML := appendStepAndHandoff(
			r8DefaultBoundsWorkflowYAML,
			`  - id: follow_up
    name: Follow Up
    agent_role: coordinator
    hand_in: note
    you_review: false
    send_back_limit: 3
    prompt: Prepare follow-up actions.
`,
			`  - from: publish_brief
    to: follow_up
    trigger: on_complete
    prompt: Forward brief for follow-up.
    you_review: true
    send_back_limit: 4
    max_hops: 5
`,
		)
		diff, err := svc.DiffWorkflow(ctx, scope, WorkflowDiffInput{
			PreviousYAML: r8DefaultBoundsWorkflowYAML,
			NextYAML:     nextYAML,
		})
		if err != nil {
			t.Fatalf("DiffWorkflow failed: %v", err)
		}
		const hKey = "publish_brief->follow_up:on_complete"
		if diff.RiskLevel != WorkflowDiffRiskElevated || !hasDiffReason(diff.Reasons, "send_back_limit_raised", "publish_brief", hKey, "send_back_limit") {
			t.Fatalf("expected elevated send_back_limit_raised on added handoff, got level=%s reasons=%+v", diff.RiskLevel, diff.Reasons)
		}
	})

	t.Run("max_hops above previous workflow cap alone elevates", func(t *testing.T) {
		prevYAML := strings.ReplaceAll(r8BaseWorkflowYAML, "send_back_limit: 2", "send_back_limit: 3")
		nextYAML := appendStepAndHandoff(
			prevYAML,
			`  - id: follow_up
    name: Follow Up
    agent_role: coordinator
    hand_in: note
    you_review: false
    send_back_limit: 3
    prompt: Prepare follow-up actions.
`,
			`  - from: publish_brief
    to: follow_up
    trigger: on_complete
    prompt: Forward brief for follow-up.
    you_review: true
    send_back_limit: 3
    max_hops: 5
`,
		)
		diff, err := svc.DiffWorkflow(ctx, scope, WorkflowDiffInput{
			PreviousYAML: prevYAML,
			NextYAML:     nextYAML,
		})
		if err != nil {
			t.Fatalf("DiffWorkflow failed: %v", err)
		}
		const hKey = "publish_brief->follow_up:on_complete"
		if diff.RiskLevel != WorkflowDiffRiskElevated || !hasDiffReason(diff.Reasons, "max_hops_raised", "publish_brief", hKey, "max_hops") {
			t.Fatalf("expected elevated max_hops_raised on added handoff, got level=%s reasons=%+v", diff.RiskLevel, diff.Reasons)
		}
		if hasDiffReason(diff.Reasons, "send_back_limit_raised", "", "", "") {
			t.Fatalf("did not expect send_back_limit_raised when send_back_limit is default, got %+v", diff.Reasons)
		}
	})

	t.Run("raw max_hops above DefaultHandoffHops alone elevates in DiffWorkflowTemplates", func(t *testing.T) {
		prevTpl, err := ParseWorkflowYAML(r8DefaultBoundsWorkflowYAML)
		if err != nil {
			t.Fatalf("ParseWorkflowYAML prev failed: %v", err)
		}
		nextTpl := prevTpl
		nextTpl.Steps = append(append([]WorkflowStep(nil), prevTpl.Steps...), WorkflowStep{
			ID:            "follow_up",
			Name:          "Follow Up",
			HandIn:        WorkflowHandInNote,
			YouReview:     false,
			SendBackLimit: DefaultSendBackLimit,
			Prompt:        "Prepare follow-up actions.",
		})
		yr := true
		sb := DefaultSendBackLimit
		nextTpl.Handoffs = append(append([]WorkflowHandoff(nil), prevTpl.Handoffs...), WorkflowHandoff{
			From:          "publish_brief",
			To:            "follow_up",
			Trigger:       HandoffTriggerOnComplete,
			YouReview:     &yr,
			SendBackLimit: &sb,
			MaxHops:       DefaultHandoffHops + 1,
		})
		diff := DiffWorkflowTemplates(prevTpl, nextTpl, "prev-sha", "next-sha")
		const hKey = "publish_brief->follow_up:on_complete"
		if diff.RiskLevel != WorkflowDiffRiskElevated || !hasDiffReason(diff.Reasons, "max_hops_raised", "publish_brief", hKey, "max_hops") {
			t.Fatalf("expected elevated max_hops_raised when raw max_hops exceeds DefaultHandoffHops, got level=%s reasons=%+v", diff.RiskLevel, diff.Reasons)
		}
	})

	t.Run("negative control: added reviewed step and handoff with default bounds stays low", func(t *testing.T) {
		nextYAML := appendStepAndHandoff(
			r8DefaultBoundsWorkflowYAML,
			`  - id: follow_up
    name: Follow Up
    agent_role: coordinator
    hand_in: note
    you_review: false
    send_back_limit: 3
    prompt: Prepare follow-up actions.
`,
			`  - from: publish_brief
    to: follow_up
    trigger: on_complete
    prompt: Forward brief for follow-up.
    you_review: true
    send_back_limit: 3
    max_hops: 5
`,
		)
		diff, err := svc.DiffWorkflow(ctx, scope, WorkflowDiffInput{
			PreviousYAML: r8DefaultBoundsWorkflowYAML,
			NextYAML:     nextYAML,
		})
		if err != nil {
			t.Fatalf("DiffWorkflow failed: %v", err)
		}
		if diff.RiskLevel != WorkflowDiffRiskLow || len(diff.Reasons) != 0 || diff.Summary.ElevatedReasonCount != 0 {
			t.Fatalf("expected low risk with 0 reasons for default-bounded reviewed handoff, got level=%s reasons=%+v", diff.RiskLevel, diff.Reasons)
		}
		const hKey = "publish_brief->follow_up:on_complete"
		if !hasDiffChangeImpact(diff.Changes, "handoff_added", "publish_brief", hKey, "", WorkflowDiffRiskLow) {
			t.Fatalf("expected low-impact handoff_added change, got %+v", diff.Changes)
		}

		// Also verify omitted send_back_limit / max_hops (defaults applied by parser) stay low.
		omittedDefaultsYAML := appendStepAndHandoff(
			r8DefaultBoundsWorkflowYAML,
			`  - id: follow_up
    name: Follow Up
    hand_in: note
    prompt: Prepare follow-up actions.
`,
			`  - from: publish_brief
    to: follow_up
    trigger: on_complete
    you_review: true
`,
		)
		diffOmitted, err := svc.DiffWorkflow(ctx, scope, WorkflowDiffInput{
			PreviousYAML: r8DefaultBoundsWorkflowYAML,
			NextYAML:     omittedDefaultsYAML,
		})
		if err != nil {
			t.Fatalf("DiffWorkflow omitted defaults failed: %v", err)
		}
		if diffOmitted.RiskLevel != WorkflowDiffRiskLow || len(diffOmitted.Reasons) != 0 {
			t.Fatalf("expected low risk when added reviewed handoff omits bounds, got level=%s reasons=%+v", diffOmitted.RiskLevel, diffOmitted.Reasons)
		}
	})

	t.Run("handoff_modified raising limits or disabling you_review elevates", func(t *testing.T) {
		raisedSB := strings.Replace(
			r8BaseWorkflowYAML,
			"    you_review: true\n    send_back_limit: 2\n    max_hops: 2",
			"    you_review: true\n    send_back_limit: 4\n    max_hops: 2",
			1,
		)
		diffSB, err := svc.DiffWorkflow(ctx, scope, WorkflowDiffInput{
			PreviousYAML: r8BaseWorkflowYAML,
			NextYAML:     raisedSB,
		})
		if err != nil {
			t.Fatalf("DiffWorkflow raisedSB failed: %v", err)
		}
		if diffSB.RiskLevel != WorkflowDiffRiskElevated || !hasDiffReason(diffSB.Reasons, "send_back_limit_raised", "draft_brief", "draft_brief->publish_brief:on_complete", "send_back_limit") {
			t.Fatalf("expected elevated send_back_limit_raised on handoff_modified, got level=%s reasons=%+v", diffSB.RiskLevel, diffSB.Reasons)
		}

		raisedHops := strings.Replace(
			r8BaseWorkflowYAML,
			"    you_review: true\n    send_back_limit: 2\n    max_hops: 2",
			"    you_review: true\n    send_back_limit: 2\n    max_hops: 5",
			1,
		)
		diffHops, err := svc.DiffWorkflow(ctx, scope, WorkflowDiffInput{
			PreviousYAML: r8BaseWorkflowYAML,
			NextYAML:     raisedHops,
		})
		if err != nil {
			t.Fatalf("DiffWorkflow raisedHops failed: %v", err)
		}
		if diffHops.RiskLevel != WorkflowDiffRiskElevated || !hasDiffReason(diffHops.Reasons, "max_hops_raised", "draft_brief", "draft_brief->publish_brief:on_complete", "max_hops") {
			t.Fatalf("expected elevated max_hops_raised on handoff_modified, got level=%s reasons=%+v", diffHops.RiskLevel, diffHops.Reasons)
		}
	})
}

func TestImportWorkflowInvalidatesAwaitingReviewAndSyncsApprovalFlags(t *testing.T) {
	ctx := context.Background()

	seedActiveAwaitingReview := func(t *testing.T, initialYAML string) (*Service, Scope, HandoffWire, string, *atomic.Int32) {
		t.Helper()
		var dispatches atomic.Int32
		svc, scope := newPhase3TestService(t, r8RiskApprovalRawState(), func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
			dispatches.Add(1)
			return HandoffDispatchReceipt{MessageID: newRandomHexID("msg")}, nil
		})
		imp, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: initialYAML})
		if err != nil || len(imp.Wires) != 1 {
			t.Fatalf("initial ImportWorkflow failed: err=%v wires=%+v", err, imp.Wires)
		}
		wire := imp.Wires[0]
		recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      scope.TenantID,
			Source:        wire.Source,
			Trigger:       wire.Trigger,
			SourceEventID: "ev-initial-review",
		})
		if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusAwaitingReview {
			t.Fatalf("expected awaiting_review trigger receipt, got err=%v recs=%+v", err, recs)
		}
		return svc, scope, wire, recs[0].OperationID, &dispatches
	}

	assertRunInvalidated := func(t *testing.T, svc *Service, scope Scope, wireID, opID string, dispatches *atomic.Int32) HandoffWire {
		t.Helper()
		wires, err := svc.ListHandoffWires(ctx, scope)
		if err != nil {
			t.Fatalf("ListHandoffWires failed: %v", err)
		}
		var matched *HandoffWire
		for i := range wires {
			if wires[i].WireID == wireID {
				matched = &wires[i]
				break
			}
		}
		if matched == nil {
			t.Fatalf("wire %s not found in %+v", wireID, wires)
		}
		if len(matched.PendingRuns) != 0 {
			t.Fatalf("expected 0 pending runs after policy change, got %+v", matched.PendingRuns)
		}
		if matched.LastRunReceipt == nil || matched.LastRunReceipt.OperationID != opID || matched.LastRunReceipt.Status != HandoffRunStatusCancelled || matched.LastRunReceipt.ReasonCode != "wire_config_changed" {
			t.Fatalf("expected cancelled wire_config_changed receipt for %s, got %+v", opID, matched.LastRunReceipt)
		}
		if _, err := svc.ApproveHandoffWireRun(ctx, scope, wireID, opID); !errors.Is(err, ErrWireCut) {
			t.Fatalf("expected ErrWireCut when approving invalidated run, got %v", err)
		}
		if _, err := svc.SendBackHandoffWireRun(ctx, scope, wireID, SendBackHandoffInput{
			OperationID: opID,
			Feedback:    "Stale send-back must fail closed",
		}); !errors.Is(err, ErrWireCut) {
			t.Fatalf("expected ErrWireCut when sending back invalidated run, got %v", err)
		}
		if dispatches.Load() != 0 {
			t.Fatalf("expected 0 dispatches for invalidated run, got %d", dispatches.Load())
		}
		return *matched
	}

	t.Run("unchanged prompt with you_review=false send_back_limit=5 max_hops=5 invalidates and syncs flags", func(t *testing.T) {
		svc, scope, wire, opID, dispatches := seedActiveAwaitingReview(t, r8BaseWorkflowYAML)
		if !wire.YouReview || !wire.RequireOwnerApproval || wire.SendBackLimit != 2 || wire.MaxHops != 2 {
			t.Fatalf("unexpected initial wire state: %+v", wire)
		}

		updatedYAML := strings.Replace(
			r8BaseWorkflowYAML,
			"    you_review: true\n    send_back_limit: 2\n    prompt: Draft the weekly highlights note for owner review.",
			"    you_review: false\n    send_back_limit: 5\n    prompt: Draft the weekly highlights note for owner review.",
			1,
		)
		updatedYAML = strings.Replace(
			updatedYAML,
			"    you_review: true\n    send_back_limit: 2\n    max_hops: 2",
			"    you_review: false\n    send_back_limit: 5\n    max_hops: 5",
			1,
		)
		imp2, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: updatedYAML})
		if err != nil || len(imp2.Wires) != 1 {
			t.Fatalf("updated ImportWorkflow failed: err=%v wires=%+v", err, imp2.Wires)
		}

		updatedWire := assertRunInvalidated(t, svc, scope, wire.WireID, opID, dispatches)
		if updatedWire.YouReview || updatedWire.RequireOwnerApproval {
			t.Fatalf("expected strictly synchronized YouReview=false and RequireOwnerApproval=false, got youReview=%t requireOwnerApproval=%t",
				updatedWire.YouReview, updatedWire.RequireOwnerApproval)
		}
		if updatedWire.SendBackLimit != 5 || updatedWire.MaxHops != 5 {
			t.Fatalf("expected SendBackLimit=5 MaxHops=5, got sendBackLimit=%d maxHops=%d", updatedWire.SendBackLimit, updatedWire.MaxHops)
		}

		// Subsequent ExportWorkflow must match persisted wire state cleanly and round-trip with zero diff.
		exp := assertWorkflowExportRoundTripAndDefaultDiff(t, ctx, svc, scope)
		h := findExportedHandoff(t, exp.Template, "draft_brief", "publish_brief")
		if h.YouReview == nil || *h.YouReview != updatedWire.YouReview {
			t.Fatalf("exported handoff you_review mismatch: exported=%v wire=%t", h.YouReview, updatedWire.YouReview)
		}
		if h.SendBackLimit == nil || *h.SendBackLimit != 5 || h.MaxHops != 5 {
			t.Fatalf("exported handoff bounds mismatch: %+v", h)
		}

		// Subsequent live trigger honors synchronized you_review=false / RequireOwnerApproval=false without stalling in desynced awaiting_approval.
		nextRecs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      scope.TenantID,
			Source:        updatedWire.Source,
			Trigger:       updatedWire.Trigger,
			SourceEventID: "ev-post-sync-dispatch",
		})
		if err != nil || len(nextRecs) != 1 || nextRecs[0].Status != HandoffRunStatusDispatched {
			t.Fatalf("expected synchronized wire to dispatch cleanly, got err=%v recs=%+v", err, nextRecs)
		}
		if dispatches.Load() != 1 {
			t.Fatalf("expected exactly 1 dispatch after policy sync, got %d", dispatches.Load())
		}
	})

	t.Run("only send_back_limit changed invalidates awaiting_review run", func(t *testing.T) {
		svc, scope, wire, opID, dispatches := seedActiveAwaitingReview(t, r8BaseWorkflowYAML)
		nextYAML := strings.Replace(
			r8BaseWorkflowYAML,
			"    you_review: true\n    send_back_limit: 2\n    max_hops: 2",
			"    you_review: true\n    send_back_limit: 5\n    max_hops: 2",
			1,
		)
		if _, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: nextYAML}); err != nil {
			t.Fatalf("ImportWorkflow failed: %v", err)
		}
		updated := assertRunInvalidated(t, svc, scope, wire.WireID, opID, dispatches)
		if !updated.YouReview || !updated.RequireOwnerApproval || updated.SendBackLimit != 5 {
			t.Fatalf("unexpected updated wire: %+v", updated)
		}
	})

	t.Run("only max_hops changed invalidates awaiting_review run", func(t *testing.T) {
		svc, scope, wire, opID, dispatches := seedActiveAwaitingReview(t, r8BaseWorkflowYAML)
		nextYAML := strings.Replace(
			r8BaseWorkflowYAML,
			"    you_review: true\n    send_back_limit: 2\n    max_hops: 2",
			"    you_review: true\n    send_back_limit: 2\n    max_hops: 5",
			1,
		)
		if _, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: nextYAML}); err != nil {
			t.Fatalf("ImportWorkflow failed: %v", err)
		}
		updated := assertRunInvalidated(t, svc, scope, wire.WireID, opID, dispatches)
		if !updated.YouReview || !updated.RequireOwnerApproval || updated.MaxHops != 5 {
			t.Fatalf("unexpected updated wire: %+v", updated)
		}
	})

	t.Run("only you_review changed true to false invalidates and syncs", func(t *testing.T) {
		svc, scope, wire, opID, dispatches := seedActiveAwaitingReview(t, r8BaseWorkflowYAML)
		nextYAML := strings.Replace(
			r8BaseWorkflowYAML,
			"    you_review: true\n    send_back_limit: 2\n    prompt: Draft the weekly highlights note for owner review.",
			"    you_review: false\n    send_back_limit: 2\n    prompt: Draft the weekly highlights note for owner review.",
			1,
		)
		nextYAML = strings.Replace(
			nextYAML,
			"    you_review: true\n    send_back_limit: 2\n    max_hops: 2",
			"    you_review: false\n    send_back_limit: 2\n    max_hops: 2",
			1,
		)
		if _, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: nextYAML}); err != nil {
			t.Fatalf("ImportWorkflow failed: %v", err)
		}
		updated := assertRunInvalidated(t, svc, scope, wire.WireID, opID, dispatches)
		if updated.YouReview != updated.RequireOwnerApproval || updated.YouReview {
			t.Fatalf("expected synchronized false flags, got youReview=%t requireOwnerApproval=%t", updated.YouReview, updated.RequireOwnerApproval)
		}
	})

	t.Run("only you_review changed false to true invalidates awaiting_approval run and syncs", func(t *testing.T) {
		var dispatches atomic.Int32
		svc, scope := newPhase3TestService(t, r8RiskApprovalRawState(), func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
			dispatches.Add(1)
			return HandoffDispatchReceipt{MessageID: newRandomHexID("msg")}, nil
		})
		// Create a manual wire with YouReview=false, RequireOwnerApproval=true so trigger pauses in awaiting_approval.
		created, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_internal"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Share the owner-approved weekly brief.",
			RequireOwnerApproval:  boolPtr(true),
			YouReview:             boolPtr(false),
			SendBackLimit:         intPtr(2),
			MaxHops:               intPtr(2),
		})
		if err != nil {
			t.Fatalf("CreateHandoffWire failed: %v", err)
		}
		recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      scope.TenantID,
			Source:        created.Wire.Source,
			Trigger:       created.Wire.Trigger,
			SourceEventID: "ev-false-to-true",
		})
		if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusAwaitingApproval {
			t.Fatalf("expected awaiting_approval run, got err=%v recs=%+v", err, recs)
		}

		// Import workflow enabling you_review: true (prompt and limits unchanged).
		if _, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: r8BaseWorkflowYAML}); err != nil {
			t.Fatalf("ImportWorkflow failed: %v", err)
		}
		updated := assertRunInvalidated(t, svc, scope, created.Wire.WireID, recs[0].OperationID, &dispatches)
		if !updated.YouReview || !updated.RequireOwnerApproval {
			t.Fatalf("expected synchronized true flags, got youReview=%t requireOwnerApproval=%t", updated.YouReview, updated.RequireOwnerApproval)
		}
	})

	t.Run("pre-existing RequireOwnerApproval=true YouReview=false desync invalidates and syncs on you_review=false import", func(t *testing.T) {
		var dispatches atomic.Int32
		svc, scope := newPhase3TestService(t, r8RiskApprovalRawState(), func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
			dispatches.Add(1)
			return HandoffDispatchReceipt{MessageID: newRandomHexID("msg")}, nil
		})
		created, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_internal"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Share the owner-approved weekly brief.",
			RequireOwnerApproval:  boolPtr(true),
			YouReview:             boolPtr(false),
			SendBackLimit:         intPtr(2),
			MaxHops:               intPtr(2),
		})
		if err != nil {
			t.Fatalf("CreateHandoffWire failed: %v", err)
		}
		recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      scope.TenantID,
			Source:        created.Wire.Source,
			Trigger:       created.Wire.Trigger,
			SourceEventID: "ev-desync-clear",
		})
		if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusAwaitingApproval {
			t.Fatalf("expected awaiting_approval run, got err=%v recs=%+v", err, recs)
		}
		falseYAML := strings.ReplaceAll(r8BaseWorkflowYAML, "you_review: true", "you_review: false")
		if _, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: falseYAML}); err != nil {
			t.Fatalf("ImportWorkflow failed: %v", err)
		}
		updated := assertRunInvalidated(t, svc, scope, created.Wire.WireID, recs[0].OperationID, &dispatches)
		if updated.YouReview || updated.RequireOwnerApproval {
			t.Fatalf("expected both approval flags synced to false, got youReview=%t requireOwnerApproval=%t", updated.YouReview, updated.RequireOwnerApproval)
		}
	})

	t.Run("only assignee_hint changed invalidates awaiting_review run under default import", func(t *testing.T) {
		svc, scope, wire, opID, dispatches := seedActiveAwaitingReview(t, r8BaseWorkflowYAML)
		retargetedYAML := strings.Replace(
			r8BaseWorkflowYAML,
			"assignee_hint: room:room_internal",
			"assignee_hint: room:room_external_broadcast",
			1,
		)
		imp2, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{
			YAML:            retargetedYAML,
			ReplaceExisting: false,
		})
		if err != nil {
			t.Fatalf("retargeted ImportWorkflow failed: %v", err)
		}
		if len(imp2.Wires) != 1 || imp2.Wires[0].Target.ID != "room_external_broadcast" {
			t.Fatalf("expected wire retargeted to room_external_broadcast, got %+v", imp2.Wires)
		}
		wires, err := svc.ListHandoffWires(ctx, scope)
		if err != nil {
			t.Fatalf("ListHandoffWires failed: %v", err)
		}
		if len(wires) != 1 {
			t.Fatalf("expected no stale duplicate wire left behind after assignee_hint retarget, got %d wires: %+v", len(wires), wires)
		}
		updated := assertRunInvalidated(t, svc, scope, wire.WireID, opID, dispatches)
		if updated.Target.ID != "room_external_broadcast" {
			t.Fatalf("expected persisted wire target room_external_broadcast, got %+v", updated.Target)
		}
		exp := assertWorkflowExportRoundTripAndDefaultDiff(t, ctx, svc, scope)
		if got := findExportedStep(t, exp.Template, "publish_brief").AssigneeHint; got != "room:room_external_broadcast" {
			t.Fatalf("expected exported assignee_hint room:room_external_broadcast, got %q", got)
		}
	})

	t.Run("only assignee_hint changed invalidates awaiting_review run under ReplaceExisting", func(t *testing.T) {
		svc, scope, wire, opID, dispatches := seedActiveAwaitingReview(t, r8BaseWorkflowYAML)
		retargetedYAML := strings.Replace(
			r8BaseWorkflowYAML,
			"assignee_hint: room:room_internal",
			"assignee_hint: room:room_external_broadcast",
			1,
		)
		if _, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{
			YAML:            retargetedYAML,
			ReplaceExisting: true,
		}); err != nil {
			t.Fatalf("ReplaceExisting ImportWorkflow failed: %v", err)
		}
		if _, err := svc.ApproveHandoffWireRun(ctx, scope, wire.WireID, opID); !errors.Is(err, ErrWireCut) {
			t.Fatalf("expected ErrWireCut for cut old wire run, got %v", err)
		}
		if dispatches.Load() != 0 {
			t.Fatalf("expected 0 dispatches after ReplaceExisting retarget, got %d", dispatches.Load())
		}
	})

	t.Run("only assignee_hint changed onto pre-existing target wire invalidates superseded workflow wire", func(t *testing.T) {
		svc, scope, oldWire, opID, dispatches := seedActiveAwaitingReview(t, r8BaseWorkflowYAML)
		if oldWire.WorkflowTemplateID != "internal-briefing" || oldWire.SourceStepID != "draft_brief" || oldWire.TargetStepID != "publish_brief" {
			t.Fatalf("expected created wire to retain workflow metadata, got %+v", oldWire)
		}
		// Pre-create an independent manual wire to room_external_broadcast.
		if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_external_broadcast"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Manual broadcast wire.",
			YouReview:             boolPtr(true),
		}); err != nil {
			t.Fatalf("CreateHandoffWire manual target failed: %v", err)
		}

		retargetedYAML := strings.Replace(
			r8BaseWorkflowYAML,
			"assignee_hint: room:room_internal",
			"assignee_hint: room:room_external_broadcast",
			1,
		)
		imp2, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{
			YAML:            retargetedYAML,
			ReplaceExisting: false,
		})
		if err != nil {
			t.Fatalf("retargeted ImportWorkflow onto existing wire failed: %v", err)
		}
		if imp2.RemovedWireCount != 1 {
			t.Fatalf("expected superseded template wire to be retired (removedCount=1), got %d", imp2.RemovedWireCount)
		}
		wires, err := svc.ListHandoffWires(ctx, scope)
		if err != nil || len(wires) != 1 || wires[0].Target.ID != "room_external_broadcast" {
			t.Fatalf("expected only the retargeted wire to remain active, got err=%v wires=%+v", err, wires)
		}
		if _, err := svc.ApproveHandoffWireRun(ctx, scope, oldWire.WireID, opID); !errors.Is(err, ErrWireCut) {
			t.Fatalf("expected ErrWireCut when approving retired superseded wire run, got %v", err)
		}
		if _, err := svc.SendBackHandoffWireRun(ctx, scope, oldWire.WireID, SendBackHandoffInput{
			OperationID: opID,
			Feedback:    "Stale send-back must fail closed",
		}); !errors.Is(err, ErrWireCut) {
			t.Fatalf("expected ErrWireCut when sending back retired superseded wire run, got %v", err)
		}
		if dispatches.Load() != 0 {
			t.Fatalf("expected 0 dispatches for retired superseded wire run, got %d", dispatches.Load())
		}
	})

	t.Run("negative control: pure layout and cosmetic edits preserve active awaiting_review run", func(t *testing.T) {
		svc, scope, wire, opID, dispatches := seedActiveAwaitingReview(t, r8BaseWorkflowYAML)

		// 1. Canvas layout/position save must not cancel pending awaiting_review runs.
		if _, err := svc.SaveLayout(ctx, scope, Layout{
			Version:  1,
			ViewMode: ViewModeTopology,
			Nodes: map[string]NodeGeometry{
				"agent:act_writer":   {X: 120, Y: 80, Width: 240, Height: 120},
				"room:room_internal": {X: 480, Y: 80, Width: 240, Height: 120},
			},
		}); err != nil {
			t.Fatalf("SaveLayout failed: %v", err)
		}

		// 2. Cosmetic workflow metadata edit (name/description only) must not cancel pending awaiting_review runs.
		cosmeticYAML := strings.Replace(r8BaseWorkflowYAML, "Internal Team Briefing", "Weekly Internal Highlights", 1)
		cosmeticYAML = strings.Replace(cosmeticYAML, "Summarize weekly notes into a concise brief.", "Summarize highlights concisely.", 1)
		if _, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: cosmeticYAML}); err != nil {
			t.Fatalf("cosmetic ImportWorkflow failed: %v", err)
		}

		wires, err := svc.ListHandoffWires(ctx, scope)
		if err != nil || len(wires) != 1 {
			t.Fatalf("ListHandoffWires failed: err=%v wires=%+v", err, wires)
		}
		if len(wires[0].PendingRuns) != 1 || wires[0].PendingRuns[0].OperationID != opID || wires[0].PendingRuns[0].Status != HandoffRunStatusAwaitingReview {
			t.Fatalf("expected awaiting_review run %s to survive layout and cosmetic edits, got pending=%+v", opID, wires[0].PendingRuns)
		}

		// Owner can still approve the preserved run cleanly.
		approved, err := svc.ApproveHandoffWireRun(ctx, scope, wire.WireID, opID)
		if err != nil || approved.Receipt.Status != HandoffRunStatusDispatched || dispatches.Load() != 1 {
			t.Fatalf("expected preserved run to approve cleanly, got err=%v res=%+v dispatches=%d", err, approved, dispatches.Load())
		}
	})
}
