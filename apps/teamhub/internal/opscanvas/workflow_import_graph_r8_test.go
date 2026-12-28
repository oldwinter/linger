package opscanvas

import (
	"context"
	"errors"
	"fmt"
	"strings"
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
