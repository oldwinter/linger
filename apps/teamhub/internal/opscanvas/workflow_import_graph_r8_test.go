package opscanvas

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func r8GraphRawState() RawState {
	now := time.Date(2026, 12, 28, 13, 0, 0, 0, time.UTC)
	return RawState{
		Rooms: []RoomRecord{
			{ID: "room_a", Name: "Room Alpha", UpdatedAt: now},
			{ID: "room_b", Name: "Room Bravo", UpdatedAt: now},
			{ID: "room_c", Name: "Room Charlie", UpdatedAt: now},
			{ID: "room_d", Name: "Room Delta", UpdatedAt: now},
		},
	}
}

func buildChainWorkflowYAML(id, s1Room, s2Room, s3Room string, reverseHandoffOrder bool) string {
	h1 := `  - from: step_1
    to: step_2
    trigger: on_complete
    prompt: Forward step one deliverable.
    you_review: true
    send_back_limit: 2
    max_hops: 3`
	h2 := `  - from: step_2
    to: step_3
    trigger: on_complete
    prompt: Forward step two deliverable.
    you_review: true
    send_back_limit: 2
    max_hops: 3`
	handoffs := h1 + "\n" + h2
	if reverseHandoffOrder {
		handoffs = h2 + "\n" + h1
	}
	return fmt.Sprintf(`schema_version: "1"
id: %s
name: Three Step Chain
steps:
  - id: step_1
    name: Step One
    assignee_hint: room:%s
    hand_in: note
    you_review: true
    send_back_limit: 2
    prompt: Complete step one.
  - id: step_2
    name: Step Two
    assignee_hint: room:%s
    hand_in: note
    you_review: true
    send_back_limit: 2
    prompt: Complete step two.
  - id: step_3
    name: Step Three
    assignee_hint: room:%s
    hand_in: document
    you_review: false
    send_back_limit: 2
    prompt: Complete step three.
handoffs:
%s
`, id, s1Room, s2Room, s3Room, handoffs)
}

func assertWireEdgeSet(t *testing.T, wires []HandoffWire, wantEdges map[string]bool) {
	t.Helper()
	if len(wires) != len(wantEdges) {
		t.Fatalf("expected %d wires, got %d: %+v", len(wantEdges), len(wires), wires)
	}
	got := make(map[string]bool, len(wires))
	for _, w := range wires {
		edge := w.Source.CanonicalNodeID() + "->" + w.Target.CanonicalNodeID()
		got[edge] = true
	}
	for edge := range wantEdges {
		if !got[edge] {
			t.Fatalf("missing expected wire edge %s in %+v", edge, got)
		}
	}
}

func TestImportWorkflowRewireOrderIndependentCycleValidation(t *testing.T) {
	ctx := context.Background()

	t.Run("rewiring A->B->C to C->B->D succeeds in both handoff declaration orders", func(t *testing.T) {
		for _, tc := range []struct {
			name    string
			reverse bool
		}{
			{name: "C->B declared before B->D", reverse: false},
			{name: "B->D declared before C->B", reverse: true},
		} {
			t.Run(tc.name, func(t *testing.T) {
				svc, scope := newPhase3TestService(t, r8GraphRawState(), nil)
				initialYAML := buildChainWorkflowYAML("chain-rewire", "room_a", "room_b", "room_c", false)
				if _, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: initialYAML}); err != nil {
					t.Fatalf("initial A->B->C import failed: %v", err)
				}

				updatedYAML := buildChainWorkflowYAML("chain-rewire", "room_c", "room_b", "room_d", tc.reverse)
				if _, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: updatedYAML}); err != nil {
					t.Fatalf("valid acyclic rewire C->B->D (%s) failed unexpectedly: %v", tc.name, err)
				}

				wires, err := svc.ListHandoffWires(ctx, scope)
				if err != nil {
					t.Fatalf("ListHandoffWires failed: %v", err)
				}
				assertWireEdgeSet(t, wires, map[string]bool{
					"room:room_c->room:room_b": true,
					"room:room_b->room:room_d": true,
				})
			})
		}
	})

	t.Run("full chain reversal A->B->C to C->B->A succeeds in both declaration orders", func(t *testing.T) {
		for _, reverse := range []bool{false, true} {
			svc, scope := newPhase3TestService(t, r8GraphRawState(), nil)
			initialYAML := buildChainWorkflowYAML("chain-reverse", "room_a", "room_b", "room_c", false)
			if _, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: initialYAML}); err != nil {
				t.Fatalf("initial import failed: %v", err)
			}
			reversedYAML := buildChainWorkflowYAML("chain-reverse", "room_c", "room_b", "room_a", reverse)
			if _, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: reversedYAML}); err != nil {
				t.Fatalf("valid acyclic reversal C->B->A (reverse=%t) failed unexpectedly: %v", reverse, err)
			}
			wires, err := svc.ListHandoffWires(ctx, scope)
			if err != nil {
				t.Fatalf("ListHandoffWires failed: %v", err)
			}
			assertWireEdgeSet(t, wires, map[string]bool{
				"room:room_c->room:room_b": true,
				"room:room_b->room:room_a": true,
			})
		}
	})

	t.Run("genuine final-graph cycles with pre-existing wires still fail closed atomically", func(t *testing.T) {
		// 1. Two-node cycle: existing B->A + imported A->B.
		svc2, scope2 := newPhase3TestService(t, r8GraphRawState(), nil)
		if _, err := svc2.CreateHandoffWire(ctx, scope2, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_b"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_a"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Existing B->A wire.",
		}); err != nil {
			t.Fatalf("create B->A failed: %v", err)
		}
		twoStepYAML := `schema_version: "1"
id: cycle-two
name: Two Step Cycle Check
steps:
  - id: step_1
    name: Step One
    assignee_hint: room:room_a
    hand_in: note
    you_review: true
    prompt: Complete step one.
  - id: step_2
    name: Step Two
    assignee_hint: room:room_b
    hand_in: note
    you_review: false
    prompt: Complete step two.
handoffs:
  - from: step_1
    to: step_2
    trigger: on_complete
`
		if _, err := svc2.ImportWorkflow(ctx, scope2, WorkflowImportInput{YAML: twoStepYAML}); !errors.Is(err, ErrWireCycle) {
			t.Fatalf("expected ErrWireCycle for A->B->A final cycle, got %v", err)
		}

		// 2. Three-node cycle via rewire: existing D->C + rewire A->B->C to C->B->D forms C->B->D->C.
		svc3, scope3 := newPhase3TestService(t, r8GraphRawState(), nil)
		if _, err := svc3.ImportWorkflow(ctx, scope3, WorkflowImportInput{
			YAML: buildChainWorkflowYAML("chain-cycle", "room_a", "room_b", "room_c", false),
		}); err != nil {
			t.Fatalf("initial A->B->C import failed: %v", err)
		}
		if _, err := svc3.CreateHandoffWire(ctx, scope3, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_d"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_c"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Existing D->C wire.",
		}); err != nil {
			t.Fatalf("create D->C failed: %v", err)
		}
		if _, err := svc3.ImportWorkflow(ctx, scope3, WorkflowImportInput{
			YAML: buildChainWorkflowYAML("chain-cycle", "room_c", "room_b", "room_d", false),
		}); !errors.Is(err, ErrWireCycle) {
			t.Fatalf("expected ErrWireCycle for C->B->D->C final cycle, got %v", err)
		}
		// Original wires must remain intact after failed atomic cycle check.
		wires, err := svc3.ListHandoffWires(ctx, scope3)
		if err != nil {
			t.Fatalf("ListHandoffWires failed: %v", err)
		}
		assertWireEdgeSet(t, wires, map[string]bool{
			"room:room_a->room:room_b": true,
			"room:room_b->room:room_c": true,
			"room:room_d->room:room_c": true,
		})
	})
}

func TestImportWorkflowInvalidationMessageAccuratelyReflectsChangedFields(t *testing.T) {
	ctx := context.Background()

	cases := []struct {
		name         string
		transform    func(string) string
		wantContains []string
		wantAbsent   []string
	}{
		{
			name: "max_hops 2 to 3 only",
			transform: func(y string) string {
				return strings.Replace(y, "max_hops: 2", "max_hops: 3", 1)
			},
			wantContains: []string{"max_hops"},
			wantAbsent:   []string{"source", "target", "endpoint", "trigger", "prompt"},
		},
		{
			name: "send_back_limit 2 to 4 only",
			transform: func(y string) string {
				return strings.Replace(
					y,
					"    you_review: true\n    send_back_limit: 2\n    max_hops: 2",
					"    you_review: true\n    send_back_limit: 4\n    max_hops: 2",
					1,
				)
			},
			wantContains: []string{"send_back_limit"},
			wantAbsent:   []string{"source", "target", "endpoint", "trigger", "prompt"},
		},
		{
			name: "you_review true to false only",
			transform: func(y string) string {
				return strings.ReplaceAll(y, "you_review: true", "you_review: false")
			},
			wantContains: []string{"you_review"},
			wantAbsent:   []string{"source", "target", "endpoint", "trigger", "prompt"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			svc, scope := newPhase3TestService(t, r8RiskApprovalRawState(), nil)
			imp, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: r8BaseWorkflowYAML})
			if err != nil || len(imp.Wires) != 1 {
				t.Fatalf("initial ImportWorkflow failed: err=%v wires=%+v", err, imp.Wires)
			}
			wire := imp.Wires[0]
			recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
				TenantID:      scope.TenantID,
				Source:        wire.Source,
				Trigger:       wire.Trigger,
				SourceEventID: "ev-msg-" + tc.name,
			})
			if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusAwaitingReview {
				t.Fatalf("TriggerHandoff failed: err=%v recs=%+v", err, recs)
			}

			if _, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: tc.transform(r8BaseWorkflowYAML)}); err != nil {
				t.Fatalf("updated ImportWorkflow failed: %v", err)
			}

			wires, err := svc.ListHandoffWires(ctx, scope)
			if err != nil || len(wires) != 1 || wires[0].LastRunReceipt == nil {
				t.Fatalf("ListHandoffWires unexpected: err=%v wires=%+v", err, wires)
			}
			rec := wires[0].LastRunReceipt
			if rec.Status != HandoffRunStatusCancelled || rec.ReasonCode != "wire_config_changed" {
				t.Fatalf("expected cancelled wire_config_changed receipt, got %+v", rec)
			}
			lowerMsg := strings.ToLower(rec.Message)
			for _, want := range tc.wantContains {
				if !strings.Contains(lowerMsg, want) {
					t.Fatalf("expected invalidation message %q to contain %q", rec.Message, want)
				}
			}
			for _, forbid := range tc.wantAbsent {
				if strings.Contains(lowerMsg, forbid) {
					t.Fatalf("invalidation message %q falsely claimed %q changed", rec.Message, forbid)
				}
			}
		})
	}
}

func TestImportWorkflowTriggerChangeInvalidatesAndRetiresOldTrigger(t *testing.T) {
	ctx := context.Background()

	for _, tc := range []struct {
		name        string
		fromTrigger HandoffTrigger
		toTrigger   HandoffTrigger
	}{
		{name: "on_complete to on_approval", fromTrigger: HandoffTriggerOnComplete, toTrigger: HandoffTriggerOnApproval},
		{name: "on_approval to on_complete", fromTrigger: HandoffTriggerOnApproval, toTrigger: HandoffTriggerOnComplete},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var dispatches atomic.Int32
			svc, scope := newPhase3TestService(t, r8RiskApprovalRawState(), func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				dispatches.Add(1)
				return HandoffDispatchReceipt{MessageID: newRandomHexID("msg")}, nil
			})
			initialYAML := strings.Replace(r8BaseWorkflowYAML, "trigger: on_complete", "trigger: "+string(tc.fromTrigger), 1)
			imp1, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: initialYAML})
			if err != nil || len(imp1.Wires) != 1 {
				t.Fatalf("initial import failed: err=%v wires=%+v", err, imp1.Wires)
			}
			wire := imp1.Wires[0]
			recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
				TenantID:      scope.TenantID,
				Source:        wire.Source,
				Trigger:       tc.fromTrigger,
				SourceEventID: "ev-trig-" + string(tc.fromTrigger),
			})
			if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusAwaitingReview {
				t.Fatalf("TriggerHandoff failed: err=%v recs=%+v", err, recs)
			}
			opID := recs[0].OperationID

			updatedYAML := strings.Replace(r8BaseWorkflowYAML, "trigger: on_complete", "trigger: "+string(tc.toTrigger), 1)
			imp2, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: updatedYAML})
			if err != nil {
				t.Fatalf("updated trigger import failed: %v", err)
			}
			if imp2.UpdatedWireCount != 1 || imp2.CreatedWireCount != 0 || imp2.RemovedWireCount != 0 {
				t.Fatalf("expected updated=1 created=0 removed=0 on unique step-pair trigger change, got updated=%d created=%d removed=%d",
					imp2.UpdatedWireCount, imp2.CreatedWireCount, imp2.RemovedWireCount)
			}

			wires, err := svc.ListHandoffWires(ctx, scope)
			if err != nil || len(wires) != 1 {
				t.Fatalf("expected strictly 1 active wire after trigger change, got err=%v wires=%+v", err, wires)
			}
			if wires[0].WireID != wire.WireID || wires[0].Trigger != tc.toTrigger {
				t.Fatalf("expected wire %s updated in place to trigger %s, got %+v", wire.WireID, tc.toTrigger, wires[0])
			}
			if len(wires[0].PendingRuns) != 0 {
				t.Fatalf("expected 0 pending runs after trigger change, got %+v", wires[0].PendingRuns)
			}
			rec := wires[0].LastRunReceipt
			if rec == nil || rec.OperationID != opID || rec.Status != HandoffRunStatusCancelled || rec.ReasonCode != "wire_config_changed" {
				t.Fatalf("expected cancelled wire_config_changed receipt for %s, got %+v", opID, rec)
			}
			lowerMsg := strings.ToLower(rec.Message)
			if !strings.Contains(lowerMsg, "trigger") || strings.Contains(lowerMsg, "prompt") || strings.Contains(lowerMsg, "source") || strings.Contains(lowerMsg, "target") {
				t.Fatalf("expected trigger-specific invalidation message, got %q", rec.Message)
			}
			if _, err := svc.ApproveHandoffWireRun(ctx, scope, wire.WireID, opID); !errors.Is(err, ErrWireCut) {
				t.Fatalf("expected stale approve to fail closed with ErrWireCut, got %v", err)
			}
			if dispatches.Load() != 0 {
				t.Fatalf("stale approve dispatched %d execution(s), want 0", dispatches.Load())
			}
		})
	}

	t.Run("explicit dual-trigger template preserves both on_complete and on_approval wires", func(t *testing.T) {
		svc, scope := newPhase3TestService(t, r8RiskApprovalRawState(), nil)
		dualYAML := r8BaseWorkflowYAML + `  - from: draft_brief
    to: publish_brief
    trigger: on_approval
    prompt: Share the owner-approved weekly brief on approval.
    you_review: true
    send_back_limit: 2
    max_hops: 2
`
		imp1, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: dualYAML})
		if err != nil {
			t.Fatalf("dual-trigger import failed: %v", err)
		}
		if imp1.CreatedWireCount != 2 || len(imp1.Wires) != 2 {
			t.Fatalf("expected 2 created wires for dual-trigger template, got created=%d wires=%+v", imp1.CreatedWireCount, imp1.Wires)
		}
		imp2, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: dualYAML})
		if err != nil {
			t.Fatalf("dual-trigger re-import failed: %v", err)
		}
		if imp2.UpdatedWireCount != 2 || imp2.CreatedWireCount != 0 || imp2.RemovedWireCount != 0 {
			t.Fatalf("expected idempotent dual-trigger update (2/0/0), got updated=%d created=%d removed=%d",
				imp2.UpdatedWireCount, imp2.CreatedWireCount, imp2.RemovedWireCount)
		}
		wires, err := svc.ListHandoffWires(ctx, scope)
		if err != nil || len(wires) != 2 {
			t.Fatalf("expected 2 distinct wires for dual-trigger template, got err=%v wires=%+v", err, wires)
		}
	})
}

func TestImportWorkflowAll48ThreeEdgePermutationsAndExternalWireIsolation(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 28, 14, 0, 0, 0, time.UTC)
	baseRaw := func() RawState {
		return RawState{
			Rooms: []RoomRecord{
				{ID: "room_a", Name: "Room Alpha", UpdatedAt: now},
				{ID: "room_b", Name: "Room Bravo", UpdatedAt: now},
				{ID: "room_c", Name: "Room Charlie", UpdatedAt: now},
				{ID: "room_d", Name: "Room Delta", UpdatedAt: now},
				{ID: "room_ext_src", Name: "External Source Room", UpdatedAt: now},
				{ID: "room_ext_dst", Name: "External Target Room", UpdatedAt: now},
			},
		}
	}

	rooms := []string{"room_a", "room_b", "room_c", "room_d"}
	permCount := 0
	for _, x := range rooms {
		for _, y := range rooms {
			if y == x {
				continue
			}
			for _, z := range rooms {
				if z == x || z == y {
					continue
				}
				for _, reverse := range []bool{false, true} {
					permCount++
					name := fmt.Sprintf("%s->%s->%s_rev=%t", x, y, z, reverse)
					t.Run(name, func(t *testing.T) {
						var dispatches atomic.Int32
						svc, scope := newPhase3TestService(t, baseRaw(), func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
							dispatches.Add(1)
							return HandoffDispatchReceipt{MessageID: newRandomHexID("msg")}, nil
						})
						// Pre-create an unrelated non-template wire that must remain intact.
						extWire, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
							Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_ext_src"},
							Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_ext_dst"},
							Trigger:               HandoffTriggerOnComplete,
							HandoffPromptTemplate: "Independent manual wire.",
						})
						if err != nil {
							t.Fatalf("create external wire failed: %v", err)
						}
						initialYAML := buildChainWorkflowYAML("chain-perm", "room_a", "room_b", "room_c", false)
						if _, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: initialYAML}); err != nil {
							t.Fatalf("initial A->B->C import failed: %v", err)
						}
						// Seed a pending awaiting_review run on room_a -> room_b.
						recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
							TenantID:      scope.TenantID,
							Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_a"},
							Trigger:       HandoffTriggerOnComplete,
							SourceEventID: "ev-perm-" + name,
						})
						if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusAwaitingReview {
							t.Fatalf("seed trigger failed: err=%v recs=%+v", err, recs)
						}

						nextYAML := buildChainWorkflowYAML("chain-perm", x, y, z, reverse)
						if _, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: nextYAML}); err != nil {
							t.Fatalf("re-import %s failed unexpectedly: %v", name, err)
						}

						wires, err := svc.ListHandoffWires(ctx, scope)
						if err != nil {
							t.Fatalf("ListHandoffWires failed: %v", err)
						}
						assertWireEdgeSet(t, wires, map[string]bool{
							"room:" + x + "->room:" + y:            true,
							"room:" + y + "->room:" + z:            true,
							"room:room_ext_src->room:room_ext_dst": true,
						})
						foundExt := false
						for _, w := range wires {
							if w.WireID == extWire.Wire.WireID {
								foundExt = true
								if !w.Enabled || w.WorkflowTemplateID != "" {
									t.Fatalf("unrelated external wire was altered: %+v", w)
								}
							}
						}
						if !foundExt {
							t.Fatalf("unrelated external wire %s was dropped", extWire.Wire.WireID)
						}
					})
				}
			}
		}
	}
	if permCount != 48 {
		t.Fatalf("expected 48 permutations, tested %d", permCount)
	}

	t.Run("genuine cycle with external wire rolls back sidecar byte-for-byte", func(t *testing.T) {
		svc, scope := newPhase3TestService(t, baseRaw(), nil)
		if _, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{
			YAML: buildChainWorkflowYAML("chain-rollback", "room_a", "room_b", "room_c", false),
		}); err != nil {
			t.Fatalf("initial import failed: %v", err)
		}
		if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_d"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_b"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "External D->B wire.",
		}); err != nil {
			t.Fatalf("create external D->B failed: %v", err)
		}

		wirePath := svc.store.handoffWiresPath(scope.TenantID)
		wfPath := svc.store.workflowTemplatePath(scope.TenantID, scope.AccountID)
		beforeWires, err := os.ReadFile(wirePath)
		if err != nil {
			t.Fatalf("read before wires failed: %v", err)
		}
		beforeWF, err := os.ReadFile(wfPath)
		if err != nil {
			t.Fatalf("read before workflow failed: %v", err)
		}

		// Re-importing as B->C->D closes cycle B->C->D->B with external wire D->B.
		if _, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{
			YAML: buildChainWorkflowYAML("chain-rollback", "room_b", "room_c", "room_d", false),
		}); !errors.Is(err, ErrWireCycle) {
			t.Fatalf("expected ErrWireCycle for B->C->D->B cycle, got %v", err)
		}

		afterWires, err := os.ReadFile(wirePath)
		if err != nil {
			t.Fatalf("read after wires failed: %v", err)
		}
		afterWF, err := os.ReadFile(wfPath)
		if err != nil {
			t.Fatalf("read after workflow failed: %v", err)
		}
		if !bytes.Equal(beforeWires, afterWires) || !bytes.Equal(beforeWF, afterWF) {
			t.Fatalf("failed cycle import mutated persisted sidecar state")
		}
	})

	t.Run("template shrinking retires dropped wires while preserving external wire", func(t *testing.T) {
		svc, scope := newPhase3TestService(t, baseRaw(), nil)
		extWire, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_ext_src"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_ext_dst"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Independent manual wire.",
		})
		if err != nil {
			t.Fatalf("create external wire failed: %v", err)
		}
		if _, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{
			YAML: buildChainWorkflowYAML("chain-shrink", "room_a", "room_b", "room_c", false),
		}); err != nil {
			t.Fatalf("initial import failed: %v", err)
		}

		// Shrink from 2 handoffs (A->B, B->C) down to 1 handoff (B->C).
		oneHandoffYAML := `schema_version: "1"
id: chain-shrink
name: Three Step Chain
steps:
  - id: step_2
    name: Step Two
    assignee_hint: room:room_b
    hand_in: note
    you_review: true
    send_back_limit: 2
    prompt: Complete step two.
  - id: step_3
    name: Step Three
    assignee_hint: room:room_c
    hand_in: document
    you_review: false
    send_back_limit: 2
    prompt: Complete step three.
handoffs:
  - from: step_2
    to: step_3
    trigger: on_complete
    prompt: Forward step two deliverable.
    you_review: true
    send_back_limit: 2
    max_hops: 3
`
		impShrink, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: oneHandoffYAML})
		if err != nil || impShrink.RemovedWireCount != 1 {
			t.Fatalf("shrink import unexpected: err=%v removed=%d", err, impShrink.RemovedWireCount)
		}
		wires, err := svc.ListHandoffWires(ctx, scope)
		if err != nil {
			t.Fatalf("ListHandoffWires failed: %v", err)
		}
		assertWireEdgeSet(t, wires, map[string]bool{
			"room:room_b->room:room_c":             true,
			"room:room_ext_src->room:room_ext_dst": true,
		})

		// Shrink to 0 handoffs: remaining template wire retires, external wire stays.
		zeroHandoffYAML := `schema_version: "1"
id: chain-shrink
name: Three Step Chain
steps:
  - id: step_2
    name: Step Two
    assignee_hint: room:room_b
    hand_in: note
    you_review: true
    send_back_limit: 2
    prompt: Complete step two.
handoffs: []
`
		impZero, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: zeroHandoffYAML})
		if err != nil || impZero.RemovedWireCount != 1 {
			t.Fatalf("zero-handoff import unexpected: err=%v removed=%d", err, impZero.RemovedWireCount)
		}
		wiresAfterZero, err := svc.ListHandoffWires(ctx, scope)
		if err != nil || len(wiresAfterZero) != 1 || wiresAfterZero[0].WireID != extWire.Wire.WireID {
			t.Fatalf("expected only unrelated external wire %s remaining, got err=%v wires=%+v", extWire.Wire.WireID, err, wiresAfterZero)
		}
	})
}

func TestImportWorkflowDuplicateResolvedEndpointMappingFailsClosed(t *testing.T) {
	ctx := context.Background()

	buildDuplicateMappingYAML := func(firstMaxHops, secondMaxHops int) string {
		return fmt.Sprintf(`schema_version: "1"
id: dup-endpoint-wf
name: Duplicate Endpoint Mapping
steps:
  - id: s1
    name: Step One
    assignee_hint: room:room_a
    hand_in: note
    you_review: true
    send_back_limit: 2
    prompt: Draft note one.
  - id: s2
    name: Step Two
    assignee_hint: room:room_b
    hand_in: note
    you_review: false
    send_back_limit: 2
    prompt: Share note one.
  - id: s3
    name: Step Three
    assignee_hint: room:room_a
    hand_in: note
    you_review: true
    send_back_limit: 2
    prompt: Draft note two.
  - id: s4
    name: Step Four
    assignee_hint: room:room_b
    hand_in: note
    you_review: false
    send_back_limit: 2
    prompt: Share note two.
handoffs:
  - from: s1
    to: s2
    trigger: on_complete
    prompt: Forward brief.
    you_review: true
    send_back_limit: 2
    max_hops: %d
  - from: s3
    to: s4
    trigger: on_complete
    prompt: Forward brief.
    you_review: true
    send_back_limit: 2
    max_hops: %d
`, firstMaxHops, secondMaxHops)
	}

	singleCleanYAML := `schema_version: "1"
id: dup-endpoint-wf
name: Duplicate Endpoint Mapping
steps:
  - id: s1
    name: Step One
    assignee_hint: room:room_a
    hand_in: note
    you_review: true
    send_back_limit: 2
    prompt: Draft note one.
  - id: s2
    name: Step Two
    assignee_hint: room:room_b
    hand_in: note
    you_review: false
    send_back_limit: 2
    prompt: Share note one.
handoffs:
  - from: s1
    to: s2
    trigger: on_complete
    prompt: Forward brief.
    you_review: true
    send_back_limit: 2
    max_hops: 2
`

	for _, tc := range []struct {
		name   string
		first  int
		second int
	}{
		{name: "conflicting max_hops 2 then 3", first: 2, second: 3},
		{name: "conflicting max_hops 3 then 2", first: 3, second: 2},
		{name: "identical duplicate max_hops 2 then 2", first: 2, second: 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc, scope := newPhase3TestService(t, r8GraphRawState(), nil)
			imp, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: singleCleanYAML})
			if err != nil || len(imp.Wires) != 1 {
				t.Fatalf("seed import failed: err=%v wires=%+v", err, imp.Wires)
			}
			recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
				TenantID:      scope.TenantID,
				Source:        imp.Wires[0].Source,
				Trigger:       HandoffTriggerOnComplete,
				SourceEventID: "ev-dup-" + tc.name,
			})
			if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusAwaitingReview {
				t.Fatalf("seed trigger failed: err=%v recs=%+v", err, recs)
			}
			opID := recs[0].OperationID

			if _, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{
				YAML: buildDuplicateMappingYAML(tc.first, tc.second),
			}); !errors.Is(err, ErrDuplicateHandoffWire) {
				t.Fatalf("expected ErrDuplicateHandoffWire for duplicate resolved (from,to,trigger), got %v", err)
			}

			wires, err := svc.ListHandoffWires(ctx, scope)
			if err != nil || len(wires) != 1 {
				t.Fatalf("expected existing wire preserved intact, got err=%v wires=%+v", err, wires)
			}
			if wires[0].MaxHops != 2 || len(wires[0].PendingRuns) != 1 || wires[0].PendingRuns[0].OperationID != opID {
				t.Fatalf("failed duplicate import mutated wire or invalidated pending run: %+v", wires[0])
			}
		})
	}

	t.Run("clean 2 to 2 identical re-import emits zero invalidation", func(t *testing.T) {
		svc, scope := newPhase3TestService(t, r8GraphRawState(), nil)
		imp, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: singleCleanYAML})
		if err != nil || len(imp.Wires) != 1 {
			t.Fatalf("seed import failed: err=%v wires=%+v", err, imp.Wires)
		}
		recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      scope.TenantID,
			Source:        imp.Wires[0].Source,
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "ev-noop-2-to-2",
		})
		if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusAwaitingReview {
			t.Fatalf("seed trigger failed: err=%v recs=%+v", err, recs)
		}
		if _, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: singleCleanYAML}); err != nil {
			t.Fatalf("identical re-import failed: %v", err)
		}
		wires, err := svc.ListHandoffWires(ctx, scope)
		if err != nil || len(wires) != 1 || len(wires[0].PendingRuns) != 1 || wires[0].PendingRuns[0].OperationID != recs[0].OperationID {
			t.Fatalf("identical 2->2 re-import spuriously invalidated pending run: err=%v wires=%+v", err, wires)
		}
	})
}
