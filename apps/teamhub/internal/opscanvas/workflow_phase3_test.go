package opscanvas

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const sampleEverydayWorkflowYAML = `schema_version: "1"
id: weekly-briefing
name: Weekly Team Briefing
description: Gather team highlights, review them, and post the final brief.
steps:
  - id: draft_brief
    name: Draft Brief
    description: Summarize weekly notes into a concise brief.
    agent_role: writer
    assignee_hint: agent:act_writer
    hand_in: note
    you_review: true
    send_back_limit: 3
    outcomes:
      - ready_for_share
    prompt: Draft the weekly highlights note for owner review.
    tools:
      - read_notes
      - draft_note
    permissions:
      - read_room
      - write_draft
  - id: publish_brief
    name: Share Brief
    description: Share the approved brief in the team room.
    agent_role: coordinator
    assignee_hint: room:room_team
    hand_in: document
    you_review: false
    send_back_limit: 3
    prompt: Share the owner-approved brief with the team room.
    tools:
      - send_message
    permissions:
      - post_room_message
handoffs:
  - from: draft_brief
    to: publish_brief
    trigger: on_complete
    prompt: Share the owner-approved weekly brief.
    you_review: true
    send_back_limit: 3
    max_hops: 5
    when_outcome: ready_for_share
`

func newPhase3TestService(t *testing.T, raw RawState, dispatchCB HandoffDispatchCallback) (*Service, Scope) {
	t.Helper()
	now := time.Date(2026, 12, 26, 14, 0, 0, 0, time.UTC)
	scope := Scope{
		AccountID:    "acc_owner",
		TenantID:     "ten_p3",
		HumanActorID: "hum_owner",
	}
	reader := newFakeReader()
	reader.setRaw(scope.TenantID, raw)
	if dispatchCB == nil {
		dispatchCB = func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
			return HandoffDispatchReceipt{MessageID: newRandomHexID("msg")}, nil
		}
	}
	svc := New(Config{
		Reader:                  reader,
		DataRoot:                t.TempDir(),
		HandoffDispatchCallback: dispatchCB,
		HandoffRiskAssessor:     &fakeRiskAssessor{},
		Now:                     func() time.Time { return now },
	})
	return svc, scope
}

func phase3SampleRawState() RawState {
	now := time.Date(2026, 12, 26, 14, 0, 0, 0, time.UTC)
	return RawState{
		Rooms: []RoomRecord{
			{ID: "room_team", Name: "Leadership Room", UpdatedAt: now},
			{ID: "room_review", Name: "Review Room", UpdatedAt: now},
		},
		Agents: []AgentRecord{
			{ActorID: "act_writer", DisplayName: "Brief Writer", UpdatedAt: now},
			{ActorID: "act_editor", DisplayName: "Brief Editor", UpdatedAt: now},
		},
		Tasks: []TaskRecord{
			{ID: "wi_draft", Title: "Prepare Weekly Brief", State: "in_progress", OriginRoomID: "room_review", UpdatedAt: now},
		},
	}
}

func TestWorkflowYAMLParseRoundTripAndFailClosedValidation(t *testing.T) {
	tpl, err := ParseWorkflowYAML(sampleEverydayWorkflowYAML)
	if err != nil {
		t.Fatalf("ParseWorkflowYAML valid sample failed: %v", err)
	}
	if tpl.SchemaVersion != "1" || tpl.ID != "weekly-briefing" || len(tpl.Steps) != 2 || len(tpl.Handoffs) != 1 {
		t.Fatalf("unexpected parsed template: %+v", tpl)
	}
	if !tpl.Steps[0].YouReview || tpl.Steps[0].SendBackLimit != 3 || tpl.Steps[0].HandIn != WorkflowHandInNote {
		t.Fatalf("unexpected step[0]: %+v", tpl.Steps[0])
	}

	// Deterministic round-trip: Marshal -> Parse -> Marshal produces byte-identical output and SHA-256.
	out1, sha1, err := MarshalWorkflowYAML(tpl)
	if err != nil {
		t.Fatalf("MarshalWorkflowYAML #1 failed: %v", err)
	}
	reparsed, err := ParseWorkflowYAML(out1)
	if err != nil {
		t.Fatalf("ParseWorkflowYAML round-trip failed: %v", err)
	}
	out2, sha2, err := MarshalWorkflowYAML(reparsed)
	if err != nil {
		t.Fatalf("MarshalWorkflowYAML #2 failed: %v", err)
	}
	if out1 != out2 || sha1 != sha2 {
		t.Fatalf("round-trip mismatch:\nsha1=%s sha2=%s\nout1:\n%s\nout2:\n%s", sha1, sha2, out1, out2)
	}

	// Oversized > 256 KiB payload MUST fail closed with ErrWorkflowPayloadTooLarge.
	oversized := sampleEverydayWorkflowYAML + "\n# " + strings.Repeat("a", MaxWorkflowYAMLBytes)
	if _, err := ParseWorkflowYAML(oversized); !errors.Is(err, ErrWorkflowPayloadTooLarge) {
		t.Fatalf("expected ErrWorkflowPayloadTooLarge, got: %v", err)
	}

	// Fail-closed negative matrix.
	cases := []struct {
		name     string
		yaml     string
		wantCode string
	}{
		{
			name: "yaml anchor and alias rejected",
			yaml: `schema_version: "1"
id: anchored
name: Anchored
steps:
  - &s1
    id: step_a
    name: Step A
    hand_in: note
    prompt: Draft note.
  - *s1
`,
			wantCode: "yaml_anchor_forbidden",
		},
		{
			name: "yaml merge key rejected",
			yaml: `schema_version: "1"
id: merged
name: Merged
steps:
  - id: step_a
    name: Step A
    hand_in: note
    prompt: Draft note.
    <<: {}
`,
			wantCode: "yaml_merge_forbidden",
		},
		{
			name:     "multiple documents rejected",
			yaml:     sampleEverydayWorkflowYAML + "\n---\nschema_version: \"1\"\nid: second\nname: Second\nsteps: []\n",
			wantCode: "multiple_documents",
		},
		{
			name: "duplicate mapping key rejected",
			yaml: `schema_version: "1"
id: dup-key
name: First Name
name: Second Name
steps:
  - id: step_a
    name: Step A
    hand_in: note
    prompt: Draft note.
`,
			wantCode: "duplicate_key",
		},
		{
			name: "unknown field rejected",
			yaml: `schema_version: "1"
id: unknown-field
name: Unknown Field
mystery_knob: true
steps:
  - id: step_a
    name: Step A
    hand_in: note
    prompt: Draft note.
`,
			wantCode: "unknown_field",
		},
		{
			name: "forbidden developer vocabulary field git/worktree/branch/repo/ssh rejected",
			yaml: `schema_version: "1"
id: dev-vocab
name: Dev Vocab
steps:
  - id: step_a
    name: Step A
    hand_in: note
    prompt: Draft note.
    worktree: main
`,
			wantCode: "forbidden_vocabulary",
		},
		{
			name: "forbidden developer vocabulary in tools rejected",
			yaml: `schema_version: "1"
id: dev-tool
name: Dev Tool
steps:
  - id: step_a
    name: Step A
    hand_in: note
    prompt: Draft note.
    tools:
      - git_push
`,
			wantCode: "forbidden_vocabulary",
		},
		{
			name: "send_back_limit > 5 rejected",
			yaml: `schema_version: "1"
id: limit-too-high
name: Limit Too High
steps:
  - id: step_a
    name: Step A
    hand_in: note
    you_review: true
    send_back_limit: 6
    prompt: Draft note.
`,
			wantCode: "out_of_range",
		},
		{
			name: "send_back_limit = 0 rejected",
			yaml: `schema_version: "1"
id: limit-zero
name: Limit Zero
steps:
  - id: step_a
    name: Step A
    hand_in: note
    you_review: true
    send_back_limit: 0
    prompt: Draft note.
`,
			wantCode: "out_of_range",
		},
		{
			name: "directed cycle rejected",
			yaml: `schema_version: "1"
id: cyclic
name: Cyclic
steps:
  - id: a
    name: Step A
    hand_in: note
    prompt: Do A.
  - id: b
    name: Step B
    hand_in: note
    prompt: Do B.
handoffs:
  - from: a
    to: b
    trigger: on_complete
  - from: b
    to: a
    trigger: on_complete
`,
			wantCode: "workflow_cycle",
		},
		{
			name: "chain exceeding max_hops <= 5 rejected",
			yaml: `schema_version: "1"
id: too-deep
name: Too Deep
steps:
  - { id: s1, name: S1, hand_in: note, prompt: P1 }
  - { id: s2, name: S2, hand_in: note, prompt: P2 }
  - { id: s3, name: S3, hand_in: note, prompt: P3 }
  - { id: s4, name: S4, hand_in: note, prompt: P4 }
  - { id: s5, name: S5, hand_in: note, prompt: P5 }
  - { id: s6, name: S6, hand_in: note, prompt: P6 }
  - { id: s7, name: S7, hand_in: note, prompt: P7 }
handoffs:
  - { from: s1, to: s2, trigger: on_complete }
  - { from: s2, to: s3, trigger: on_complete }
  - { from: s3, to: s4, trigger: on_complete }
  - { from: s4, to: s5, trigger: on_complete }
  - { from: s5, to: s6, trigger: on_complete }
  - { from: s6, to: s7, trigger: on_complete }
`,
			wantCode: "max_hops_exceeded",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ParseWorkflowYAML(tc.yaml)
			if err == nil {
				t.Fatalf("expected validation error with code %q, got nil", tc.wantCode)
			}
			var valErr *WorkflowValidationError
			if !errors.As(err, &valErr) {
				t.Fatalf("expected WorkflowValidationError, got %T: %v", err, err)
			}
			found := false
			for _, issue := range valErr.Issues {
				if issue.Code == tc.wantCode {
					found = true
					break
				}
			}
			if !found {
				t.Fatalf("expected validation code %q, got issues: %+v", tc.wantCode, valErr.Issues)
			}
		})
	}
}

func TestYouReviewSendBackCircuitBreakerDefaultAndCustomLimits(t *testing.T) {
	ctx := context.Background()
	var upstreamSendBacks atomic.Int32
	var downstreamDispatches atomic.Int32

	svc, scope := newPhase3TestService(t, phase3SampleRawState(), func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
		if ev.IsSendBack {
			upstreamSendBacks.Add(1)
		} else {
			downstreamDispatches.Add(1)
		}
		return HandoffDispatchReceipt{MessageID: newRandomHexID("msg")}, nil
	})

	// Reject sendBackLimit > 5 and < 1 on wire creation.
	invalidHigh := 6
	if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_team"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Deliver weekly brief",
		SendBackLimit:         &invalidHigh,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for sendBackLimit=6, got: %v", err)
	}
	invalidZero := 0
	if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_team"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Deliver weekly brief",
		SendBackLimit:         &invalidZero,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for sendBackLimit=0, got: %v", err)
	}

	// 1. Default send_back_limit = 3 on you_review: true wire.
	youRev := true
	created, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_team"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Deliver weekly brief",
		YouReview:             &youRev,
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire failed: %v", err)
	}
	if !created.Wire.YouReview || created.Wire.SendBackLimit != DefaultSendBackLimit {
		t.Fatalf("expected youReview=true and default sendBackLimit=3, got %+v", created.Wire)
	}

	// Trigger completion -> pauses in awaiting_review (0 downstream dispatches!).
	receipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      scope.TenantID,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "ev-draft-1",
	})
	if err != nil || len(receipts) != 1 {
		t.Fatalf("TriggerHandoff failed: err=%v receipts=%+v", err, receipts)
	}
	if receipts[0].Status != HandoffRunStatusAwaitingReview || downstreamDispatches.Load() != 0 {
		t.Fatalf("expected awaiting_review with 0 downstream dispatches, got %+v (dispatches=%d)", receipts[0], downstreamDispatches.Load())
	}
	opID := receipts[0].OperationID

	// Send-backs 1..3 succeed and increment sendBackCount durably.
	for attempt := 1; attempt <= 3; attempt++ {
		res, sbErr := svc.SendBackHandoffWireRun(ctx, scope, created.Wire.WireID, SendBackHandoffInput{
			OperationID:         opID,
			SendBackOperationID: fmt.Sprintf("sb-default-%d", attempt),
			Feedback:            fmt.Sprintf("Please refine section %d", attempt),
			Reason:              "clarity",
		})
		if sbErr != nil {
			t.Fatalf("send-back #%d failed unexpectedly: %v", attempt, sbErr)
		}
		if res.SendBackCount != attempt || res.RemainingSendBacks != 3-attempt || res.CircuitBreakerTripped {
			t.Fatalf("unexpected send-back #%d result: %+v", attempt, res)
		}
	}
	if upstreamSendBacks.Load() != 3 {
		t.Fatalf("expected 3 upstream dispatches, got %d", upstreamSendBacks.Load())
	}

	// 4th send-back MUST trip the circuit breaker, escalate to needs_you_escalated,
	// dispatch 0 upstream messages, and refuse further send-back or approve!
	_, err = svc.SendBackHandoffWireRun(ctx, scope, created.Wire.WireID, SendBackHandoffInput{
		OperationID:         opID,
		SendBackOperationID: "sb-default-4",
		Feedback:            "Fourth revision should be blocked",
	})
	var cbErr *SendBackCircuitBreakerError
	if !errors.As(err, &cbErr) || !errors.Is(err, ErrSendBackLimitReached) {
		t.Fatalf("expected SendBackCircuitBreakerError on 4th send-back, got: %v", err)
	}
	if cbErr.SendBackCount != 3 || cbErr.SendBackLimit != 3 || cbErr.Status != HandoffRunStatusNeedsYouEscalated {
		t.Fatalf("unexpected circuit breaker error payload: %+v", cbErr)
	}
	if upstreamSendBacks.Load() != 3 {
		t.Fatalf("circuit breaker leaked upstream dispatch! count=%d", upstreamSendBacks.Load())
	}

	// Snapshot must surface the escalated needs_you approval node blocking target.
	snap, err := svc.GetSnapshot(ctx, scope)
	if err != nil {
		t.Fatalf("GetSnapshot failed: %v", err)
	}
	foundEscalatedNode := false
	for _, n := range snap.Nodes {
		if n.Kind == NodeKindApproval && n.Status == NodeStatusNeedsYou && n.Title == "Review send-back limit reached" {
			foundEscalatedNode = true
		}
	}
	if !foundEscalatedNode {
		t.Fatalf("expected escalated needs_you approval node in snapshot, got nodes: %+v", snap.Nodes)
	}

	// Subsequent /approve and automated re-trigger on the same chain MUST remain blocked (0 infinite loops!).
	if _, err := svc.ApproveHandoffWireRun(ctx, scope, created.Wire.WireID, opID); !errors.Is(err, ErrSendBackLimitReached) {
		t.Fatalf("expected ErrSendBackLimitReached when approving tripped run, got: %v", err)
	}
	retriggered, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      scope.TenantID,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "ev-draft-loop-attempt",
		Lineage:       &HandoffLineage{ChainID: receipts[0].ChainID, HopCount: 0, VisitedNodeIDs: []string{"agent:act_writer"}},
	})
	if err != nil || len(retriggered) != 1 || retriggered[0].Status != HandoffRunStatusNeedsYouEscalated || !retriggered[0].CircuitBreakerTripped {
		t.Fatalf("expected re-trigger on tripped chain to remain escalated without loop, got err=%v receipts=%+v", err, retriggered)
	}
	if downstreamDispatches.Load() != 0 || upstreamSendBacks.Load() != 3 {
		t.Fatalf("expected zero extra dispatches after circuit breaker trip; down=%d up=%d", downstreamDispatches.Load(), upstreamSendBacks.Load())
	}

	// 2. Custom sendBackLimit = 2 test on a second wire.
	customLimit := 2
	w2, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_editor"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_review"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Forward edited note",
		YouReview:             &youRev,
		SendBackLimit:         &customLimit,
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire customLimit=2 failed: %v", err)
	}
	r2, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      scope.TenantID,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_editor"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "ev-editor-1",
	})
	if err != nil || len(r2) != 1 {
		t.Fatalf("TriggerHandoff w2 failed: %v", err)
	}
	for i := 1; i <= 2; i++ {
		if _, err := svc.SendBackHandoffWireRun(ctx, scope, w2.Wire.WireID, SendBackHandoffInput{
			OperationID: r2[0].OperationID,
			Feedback:    fmt.Sprintf("Fix %d", i),
		}); err != nil {
			t.Fatalf("custom limit send-back #%d failed: %v", i, err)
		}
	}
	if _, err := svc.SendBackHandoffWireRun(ctx, scope, w2.Wire.WireID, SendBackHandoffInput{
		OperationID: r2[0].OperationID,
		Feedback:    "Third bounce exceeds custom limit 2",
	}); !errors.Is(err, ErrSendBackLimitReached) {
		t.Fatalf("expected ErrSendBackLimitReached at custom limit 2, got: %v", err)
	}
}

func TestSendBackConcurrencyAndApproveRaceSafety(t *testing.T) {
	ctx := context.Background()
	var upstreamCount atomic.Int32
	var downstreamCount atomic.Int32

	svc, scope := newPhase3TestService(t, phase3SampleRawState(), func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
		if ev.IsSendBack {
			upstreamCount.Add(1)
		} else {
			downstreamCount.Add(1)
		}
		return HandoffDispatchReceipt{MessageID: newRandomHexID("msg")}, nil
	})

	// Race test A: 12 simultaneous SendBack calls against sendBackLimit=3.
	youRev := true
	w1, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_team"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Deliver note",
		YouReview:             &youRev,
	})
	if err != nil {
		t.Fatalf("create w1 failed: %v", err)
	}
	r1, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      scope.TenantID,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "ev-race-sb",
	})
	if err != nil || len(r1) != 1 {
		t.Fatalf("trigger w1 failed: %v", err)
	}

	const goroutines = 12
	var wg sync.WaitGroup
	var succeeded atomic.Int32
	var blocked atomic.Int32
	startCh := make(chan struct{})
	for i := 0; i < goroutines; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-startCh
			_, sbErr := svc.SendBackHandoffWireRun(ctx, scope, w1.Wire.WireID, SendBackHandoffInput{
				OperationID:         r1[0].OperationID,
				SendBackOperationID: fmt.Sprintf("race-sb-%d", idx),
				Feedback:            fmt.Sprintf("Concurrent feedback %d", idx),
			})
			if sbErr == nil {
				succeeded.Add(1)
			} else if errors.Is(sbErr, ErrSendBackLimitReached) {
				blocked.Add(1)
			} else {
				t.Errorf("unexpected error in concurrent send-back %d: %v", idx, sbErr)
			}
		}(i)
	}
	close(startCh)
	wg.Wait()

	if succeeded.Load() != 3 || blocked.Load() != goroutines-3 || upstreamCount.Load() != 3 {
		t.Fatalf("sendBackLimit bypassed under concurrency! succeeded=%d blocked=%d upstream=%d",
			succeeded.Load(), blocked.Load(), upstreamCount.Load())
	}

	// Race test B: Simultaneous Approve + SendBack calls on a fresh awaiting_review gate.
	w2, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_editor"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_review"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Advance edited note",
		YouReview:             &youRev,
	})
	if err != nil {
		t.Fatalf("create w2 failed: %v", err)
	}
	r2, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      scope.TenantID,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_editor"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "ev-race-approve-vs-sb",
	})
	if err != nil || len(r2) != 1 {
		t.Fatalf("trigger w2 failed: %v", err)
	}

	var wg2 sync.WaitGroup
	start2 := make(chan struct{})
	for i := 0; i < 6; i++ {
		wg2.Add(2)
		go func() {
			defer wg2.Done()
			<-start2
			_, appErr := svc.ApproveHandoffWireRun(ctx, scope, w2.Wire.WireID, r2[0].OperationID)
			if appErr != nil && !errors.Is(appErr, ErrSendBackLimitReached) {
				t.Errorf("unexpected approve error: %v", appErr)
			}
		}()
		go func(idx int) {
			defer wg2.Done()
			<-start2
			_, sbErr := svc.SendBackHandoffWireRun(ctx, scope, w2.Wire.WireID, SendBackHandoffInput{
				OperationID:         r2[0].OperationID,
				SendBackOperationID: fmt.Sprintf("race-mix-sb-%d", idx),
				Feedback:            fmt.Sprintf("Revise %d", idx),
			})
			if sbErr != nil && !errors.Is(sbErr, ErrHandoffRunAlreadyDispatched) && !errors.Is(sbErr, ErrSendBackLimitReached) {
				t.Errorf("unexpected send-back error in mixed race: %v", sbErr)
			}
		}(i)
	}
	close(start2)
	wg2.Wait()

	if downstreamCount.Load() > 1 {
		t.Fatalf("double-advance detected under concurrent approve/send-back! downstreamCount=%d", downstreamCount.Load())
	}
}

func TestSendBackIdempotentReplayWhileZonePaused(t *testing.T) {
	ctx := context.Background()
	var upstreamCount atomic.Int32
	svc, scope := newPhase3TestService(t, phase3SampleRawState(), func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
		if ev.IsSendBack {
			upstreamCount.Add(1)
		}
		return HandoffDispatchReceipt{MessageID: newRandomHexID("msg")}, nil
	})

	zone, err := svc.CreateZone(ctx, scope, CreateProjectZoneInput{
		Title:          "Briefing Zone",
		MemberRoomIDs:  []string{"room_team"},
		MemberAgentIDs: []string{"act_writer"},
	})
	if err != nil {
		t.Fatalf("CreateZone failed: %v", err)
	}

	youRev := true
	wire, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_team"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Deliver weekly brief",
		YouReview:             &youRev,
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire failed: %v", err)
	}

	receipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      scope.TenantID,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "ev-zone-pause-sb",
	})
	if err != nil || len(receipts) != 1 {
		t.Fatalf("TriggerHandoff failed: %v", err)
	}
	opID := receipts[0].OperationID

	// Send-back #1 succeeds before pause.
	first, err := svc.SendBackHandoffWireRun(ctx, scope, wire.Wire.WireID, SendBackHandoffInput{
		OperationID:         opID,
		SendBackOperationID: "sb-idem-1",
		Feedback:            "Tighten the opening summary",
		Reason:              "tone",
	})
	if err != nil || first.IdempotentReplay || first.SendBackCount != 1 {
		t.Fatalf("first send-back unexpected: err=%v res=%+v", err, first)
	}

	// Pause the zone (PR #2594 owner-scoped pauseZone).
	if _, err := svc.PauseZone(ctx, scope, zone.Zone.ZoneID); err != nil {
		t.Fatalf("PauseZone failed: %v", err)
	}

	// Idempotent replay of "sb-idem-1" MUST succeed even while paused (0 extra dispatches).
	replay, err := svc.SendBackHandoffWireRun(ctx, scope, wire.Wire.WireID, SendBackHandoffInput{
		OperationID:         opID,
		SendBackOperationID: "sb-idem-1",
		Feedback:            "Tighten the opening summary",
		Reason:              "tone",
	})
	if err != nil || !replay.IdempotentReplay || replay.SendBackCount != 1 {
		t.Fatalf("expected idempotent replay while paused, got err=%v res=%+v", err, replay)
	}
	if upstreamCount.Load() != 1 {
		t.Fatalf("replay dispatched upstream again! count=%d", upstreamCount.Load())
	}

	// Reusing "sb-idem-1" with different feedback MUST fail with ErrIdempotencyConflict.
	if _, err := svc.SendBackHandoffWireRun(ctx, scope, wire.Wire.WireID, SendBackHandoffInput{
		OperationID:         opID,
		SendBackOperationID: "sb-idem-1",
		Feedback:            "Different feedback",
		Reason:              "tone",
	}); !errors.Is(err, ErrIdempotencyConflict) {
		t.Fatalf("expected ErrIdempotencyConflict, got: %v", err)
	}

	// A brand-new send-back while paused MUST fail closed with ErrZonePaused (0 extra dispatches).
	if _, err := svc.SendBackHandoffWireRun(ctx, scope, wire.Wire.WireID, SendBackHandoffInput{
		OperationID:         opID,
		SendBackOperationID: "sb-idem-2",
		Feedback:            "New revision while paused",
	}); !errors.Is(err, ErrZonePaused) {
		t.Fatalf("expected ErrZonePaused on new send-back while paused, got: %v", err)
	}
	if upstreamCount.Load() != 1 {
		t.Fatalf("paused zone allowed new send-back dispatch! count=%d", upstreamCount.Load())
	}
}

func TestWorkflowImportExportAndCrossOwnerIsolation(t *testing.T) {
	ctx := context.Background()
	svc, owner := newPhase3TestService(t, phase3SampleRawState(), nil)
	otherAccount := Scope{AccountID: "acc_intruder", TenantID: owner.TenantID, HumanActorID: "hum_intruder"}
	otherTenant := Scope{AccountID: owner.AccountID, TenantID: "ten_other", HumanActorID: owner.HumanActorID}

	// Import workflow atomically with idempotency key.
	imp, err := svc.ImportWorkflow(ctx, owner, WorkflowImportInput{
		OperationID: "wf-import-1",
		YAML:        sampleEverydayWorkflowYAML,
	})
	if err != nil {
		t.Fatalf("ImportWorkflow failed: %v", err)
	}
	if imp.CreatedWireCount != 1 || len(imp.Wires) != 1 || !imp.Wires[0].YouReview || imp.Wires[0].SendBackLimit != 3 {
		t.Fatalf("unexpected import result: %+v", imp)
	}

	// Replay returns IdempotentReplay: true.
	replay, err := svc.ImportWorkflow(ctx, owner, WorkflowImportInput{
		OperationID: "wf-import-1",
		YAML:        sampleEverydayWorkflowYAML,
	})
	if err != nil || !replay.IdempotentReplay {
		t.Fatalf("expected idempotent replay on workflow import, got err=%v res=%+v", err, replay)
	}

	// Owner export matches imported template metadata and round-trips cleanly.
	exp, err := svc.ExportWorkflow(ctx, owner)
	if err != nil {
		t.Fatalf("ExportWorkflow owner failed: %v", err)
	}
	if exp.Template.ID != "weekly-briefing" || len(exp.Template.Handoffs) != 1 {
		t.Fatalf("unexpected owner export: %+v", exp.Template)
	}

	// Cross-owner isolation: intruder in same tenant cannot see owner's workflow,
	// cannot approve/send-back owner's wire, and cannot diff against owner's workflow!
	intruderExp, err := svc.ExportWorkflow(ctx, otherAccount)
	if err != nil {
		t.Fatalf("ExportWorkflow intruder failed: %v", err)
	}
	if intruderExp.Template.ID == "weekly-briefing" || len(intruderExp.Template.Handoffs) != 0 {
		t.Fatalf("cross-owner workflow leakage detected: %+v", intruderExp.Template)
	}

	receipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      owner.TenantID,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "ev-iso-1",
	})
	if err != nil || len(receipts) != 1 {
		t.Fatalf("trigger failed: %v", err)
	}
	wireID := imp.Wires[0].WireID
	opID := receipts[0].OperationID

	if _, err := svc.SendBackHandoffWireRun(ctx, otherAccount, wireID, SendBackHandoffInput{
		OperationID: opID,
		Feedback:    "Intruder revision",
	}); !errors.Is(err, ErrWireNotFound) {
		t.Fatalf("expected ErrWireNotFound for cross-owner send-back, got: %v", err)
	}
	if _, err := svc.ApproveHandoffWireRun(ctx, otherAccount, wireID, opID); !errors.Is(err, ErrWireNotFound) {
		t.Fatalf("expected ErrWireNotFound for cross-owner approve, got: %v", err)
	}
	if _, err := svc.SendBackHandoffWireRun(ctx, otherTenant, wireID, SendBackHandoffInput{
		OperationID: opID,
		Feedback:    "Cross-tenant revision",
	}); !errors.Is(err, ErrWireNotFound) {
		t.Fatalf("expected ErrWireNotFound for cross-tenant send-back, got: %v", err)
	}
	// Cross-tenant import with owner's node IDs fails closed because those nodes do not exist in otherTenant.
	if _, err := svc.ImportWorkflow(ctx, otherTenant, WorkflowImportInput{
		YAML: sampleEverydayWorkflowYAML,
	}); !errors.Is(err, ErrNodeNotFound) {
		t.Fatalf("expected ErrNodeNotFound for cross-tenant workflow import, got: %v", err)
	}
}

func TestWorkflowDiffRiskTierInvariants(t *testing.T) {
	ctx := context.Background()
	svc, scope := newPhase3TestService(t, phase3SampleRawState(), nil)

	// 1. Harmless wording / description / prompt-only tweak -> risk_level: "low".
	wordingTweak := strings.Replace(sampleEverydayWorkflowYAML,
		"Draft the weekly highlights note for owner review.",
		"Draft a concise weekly highlights note grouped by team priorities.", 1)
	wordingTweak = strings.Replace(wordingTweak,
		"Weekly Team Briefing",
		"Weekly Team Highlights", 1)

	lowDiff, err := svc.DiffWorkflow(ctx, scope, WorkflowDiffInput{
		PreviousYAML: sampleEverydayWorkflowYAML,
		NextYAML:     wordingTweak,
	})
	if err != nil {
		t.Fatalf("DiffWorkflow low-risk failed: %v", err)
	}
	if lowDiff.RiskLevel != WorkflowDiffRiskLow || len(lowDiff.Reasons) != 0 {
		t.Fatalf("expected low risk with 0 reasons for wording tweak, got level=%s reasons=%+v", lowDiff.RiskLevel, lowDiff.Reasons)
	}

	// 2. Hard security negative tests — every single weakening/escalation MUST force "elevated".
	elevatedCases := []struct {
		name       string
		nextYAML   string
		wantReason string
	}{
		{
			name: "removing you_review true -> false on step forces elevated",
			nextYAML: strings.Replace(
				strings.Replace(sampleEverydayWorkflowYAML, "    you_review: true\n    send_back_limit: 3\n    outcomes:", "    you_review: false\n    send_back_limit: 3\n    outcomes:", 1),
				"    you_review: true\n    send_back_limit: 3\n    max_hops:", "    you_review: false\n    send_back_limit: 3\n    max_hops:", 1),
			wantReason: "review_gate_removed",
		},
		{
			name: "deleting a you_review: true step while keeping downstream flow forces elevated",
			nextYAML: `schema_version: "1"
id: weekly-briefing
name: Weekly Team Briefing
description: Gather team highlights, review them, and post the final brief.
steps:
  - id: publish_brief
    name: Share Brief
    description: Share the approved brief in the team room.
    agent_role: coordinator
    assignee_hint: room:room_team
    hand_in: document
    you_review: false
    send_back_limit: 3
    prompt: Share the owner-approved brief with the team room.
    tools:
      - send_message
    permissions:
      - post_room_message
handoffs: []
`,
			wantReason: "review_gate_removed",
		},
		{
			name: "adding any new tool forces elevated",
			nextYAML: strings.Replace(sampleEverydayWorkflowYAML,
				"      - draft_note\n",
				"      - draft_note\n      - send_email\n", 1),
			wantReason: "tool_added",
		},
		{
			name: "adding any new permission forces elevated",
			nextYAML: strings.Replace(sampleEverydayWorkflowYAML,
				"      - write_draft\n",
				"      - write_draft\n      - send_external_message\n", 1),
			wantReason: "permission_added",
		},
		{
			name: "raising send_back_limit forces elevated",
			nextYAML: strings.Replace(sampleEverydayWorkflowYAML,
				"    send_back_limit: 3\n    outcomes:",
				"    send_back_limit: 5\n    outcomes:", 1),
			wantReason: "send_back_limit_raised",
		},
		{
			name: "adding external URL to prompt forces elevated",
			nextYAML: strings.Replace(sampleEverydayWorkflowYAML,
				"Draft the weekly highlights note for owner review.",
				"Draft the weekly highlights and post to https://hooks.example.com/ingest.", 1),
			wantReason: "external_egress_added",
		},
	}

	for _, tc := range elevatedCases {
		t.Run(tc.name, func(t *testing.T) {
			diff, err := svc.DiffWorkflow(ctx, scope, WorkflowDiffInput{
				PreviousYAML: sampleEverydayWorkflowYAML,
				NextYAML:     tc.nextYAML,
			})
			if err != nil {
				t.Fatalf("DiffWorkflow failed: %v", err)
			}
			if diff.RiskLevel != WorkflowDiffRiskElevated {
				t.Fatalf("expected riskLevel=elevated, got %s (reasons=%+v)", diff.RiskLevel, diff.Reasons)
			}
			found := false
			for _, r := range diff.Reasons {
				if r.Code == tc.wantReason {
					found = true
					break
				}
			}
			if !found {
				t.Fatalf("expected reason code %q, got: %+v", tc.wantReason, diff.Reasons)
			}
		})
	}
}

func TestP1_1_HandoffCannotDisableSourceStepYouReview(t *testing.T) {
	// 1. Parser/validator rejects contradictory sourceStep.you_review=true + handoff.you_review=false.
	bypassYAML := strings.Replace(
		sampleEverydayWorkflowYAML,
		"    you_review: true\n    send_back_limit: 3\n    max_hops: 5",
		"    you_review: false\n    send_back_limit: 3\n    max_hops: 5",
		1,
	)
	_, err := ParseWorkflowYAML(bypassYAML)
	if err == nil {
		t.Fatal("expected ParseWorkflowYAML to reject handoff you_review: false overriding source step you_review: true")
	}
	var valErr *WorkflowValidationError
	if !errors.As(err, &valErr) {
		t.Fatalf("expected WorkflowValidationError, got %T: %v", err, err)
	}
	found := false
	for _, issue := range valErr.Issues {
		if issue.Code == "review_gate_bypass_forbidden" {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected review_gate_bypass_forbidden issue, got: %+v", valErr.Issues)
	}

	// 2. Defense-in-depth in DiffWorkflowTemplates: monotonic OR ensures a handoff
	//    with you_review=false never disables a source step's you_review=true.
	fVal := false
	baseTpl := WorkflowTemplate{
		SchemaVersion: "1",
		ID:            "monotonic-test",
		Name:          "Monotonic Review Test",
		Steps: []WorkflowStep{
			{ID: "s1", Name: "Draft", HandIn: WorkflowHandInNote, YouReview: true, SendBackLimit: 3, Prompt: "Draft note."},
			{ID: "s2", Name: "Share", HandIn: WorkflowHandInDocument, YouReview: false, SendBackLimit: 3, Prompt: "Share note."},
		},
		Handoffs: []WorkflowHandoff{
			{From: "s1", To: "s2", Trigger: HandoffTriggerOnComplete, YouReview: &fVal, MaxHops: 5},
		},
	}
	// If we now flip s1.YouReview true -> false, effective review transitions true -> false -> elevated!
	nextTpl := baseTpl
	nextTpl.Steps = append([]WorkflowStep(nil), baseTpl.Steps...)
	nextTpl.Steps[0].YouReview = false
	diff := DiffWorkflowTemplates(baseTpl, nextTpl, "prev", "next")
	if diff.RiskLevel != WorkflowDiffRiskElevated {
		t.Fatalf("expected elevated risk when disabling step you_review despite handoff false, got %s", diff.RiskLevel)
	}
	foundHandoffReason := false
	for _, r := range diff.Reasons {
		if r.Code == "review_gate_removed" && r.HandoffKey == "s1->s2:on_complete" {
			foundHandoffReason = true
			break
		}
	}
	if !foundHandoffReason {
		t.Fatalf("expected handoff-level review_gate_removed reason via monotonic OR, got: %+v", diff.Reasons)
	}
}

func TestP1_2_PersistedRunSendBackLimitNotBypassedByWireMutation(t *testing.T) {
	ctx := context.Background()
	var upstreamCount atomic.Int32
	svc, scope := newPhase3TestService(t, phase3SampleRawState(), func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
		if ev.IsSendBack {
			upstreamCount.Add(1)
		}
		return HandoffDispatchReceipt{MessageID: newRandomHexID("msg")}, nil
	})

	youRev := true
	initialLimit := 2
	created, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_team"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Deliver weekly brief",
		YouReview:             &youRev,
		SendBackLimit:         &initialLimit,
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire failed: %v", err)
	}

	receipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      scope.TenantID,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "ev-p1-2-limit",
	})
	if err != nil || len(receipts) != 1 || receipts[0].Status != HandoffRunStatusAwaitingReview {
		t.Fatalf("TriggerHandoff unexpected: err=%v receipts=%+v", err, receipts)
	}
	opID := receipts[0].OperationID

	// Mutate wire sendBackLimit from 2 -> 5 while run is paused in review.
	raisedLimit := 5
	if _, err := svc.UpdateHandoffWire(ctx, scope, created.Wire.WireID, UpdateHandoffWireInput{
		SendBackLimit: &raisedLimit,
	}); err != nil {
		t.Fatalf("UpdateHandoffWire 2->5 failed: %v", err)
	}

	// Send-backs #1 and #2 succeed against persisted run limit 2.
	for i := 1; i <= 2; i++ {
		res, sbErr := svc.SendBackHandoffWireRun(ctx, scope, created.Wire.WireID, SendBackHandoffInput{
			OperationID: opID,
			Feedback:    fmt.Sprintf("Revision %d", i),
		})
		if sbErr != nil {
			t.Fatalf("send-back #%d failed: %v", i, sbErr)
		}
		if res.SendBackLimit != 2 || res.RemainingSendBacks != 2-i {
			t.Fatalf("expected persisted run limit 2, got %+v", res)
		}
	}

	// Send-back #3 MUST trip circuit breaker at persisted cap 2 (NEVER granted 5!).
	_, err = svc.SendBackHandoffWireRun(ctx, scope, created.Wire.WireID, SendBackHandoffInput{
		OperationID: opID,
		Feedback:    "Third bounce must trip breaker at 2",
	})
	var cbErr *SendBackCircuitBreakerError
	if !errors.As(err, &cbErr) || cbErr.SendBackLimit != 2 || cbErr.SendBackCount != 2 || cbErr.Status != HandoffRunStatusNeedsYouEscalated {
		t.Fatalf("expected circuit breaker at persisted cap 2/2, got err=%v cbErr=%+v", err, cbErr)
	}
	if upstreamCount.Load() != 2 {
		t.Fatalf("expected exactly 2 upstream dispatches, got %d", upstreamCount.Load())
	}
}

func TestP1_3_DeletingExplicitYouReviewHandoffForcesElevatedRisk(t *testing.T) {
	ctx := context.Background()
	svc, scope := newPhase3TestService(t, phase3SampleRawState(), nil)

	prevYAML := `schema_version: "1"
id: explicit-handoff-review
name: Explicit Handoff Review
steps:
  - id: draft_step
    name: Draft Note
    hand_in: note
    you_review: false
    send_back_limit: 3
    prompt: Draft the daily summary note.
  - id: share_step
    name: Share Note
    hand_in: document
    you_review: false
    send_back_limit: 3
    prompt: Share the daily summary note.
handoffs:
  - from: draft_step
    to: share_step
    trigger: on_complete
    you_review: true
    send_back_limit: 3
    max_hops: 5
`
	nextYAML := `schema_version: "1"
id: explicit-handoff-review
name: Explicit Handoff Review
steps:
  - id: draft_step
    name: Draft Note
    hand_in: note
    you_review: false
    send_back_limit: 3
    prompt: Draft the daily summary note.
  - id: share_step
    name: Share Note
    hand_in: document
    you_review: false
    send_back_limit: 3
    prompt: Share the daily summary note.
handoffs: []
`
	diff, err := svc.DiffWorkflow(ctx, scope, WorkflowDiffInput{
		PreviousYAML: prevYAML,
		NextYAML:     nextYAML,
	})
	if err != nil {
		t.Fatalf("DiffWorkflow failed: %v", err)
	}
	if diff.RiskLevel != WorkflowDiffRiskElevated {
		t.Fatalf("expected riskLevel=elevated when deleting explicit you_review: true handoff, got %s (reasons=%+v)", diff.RiskLevel, diff.Reasons)
	}
	found := false
	for _, r := range diff.Reasons {
		if r.Code == "review_gate_removed" && r.HandoffKey == "draft_step->share_step:on_complete" {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected review_gate_removed reason for deleted handoff, got: %+v", diff.Reasons)
	}
}

func TestP1_4_WorkflowImportAtomicRollbackOnSecondSidecarWriteFailure(t *testing.T) {
	ctx := context.Background()

	// Case A: Fresh tenant (no prior wire file) -> second sidecar write fails -> 0 orphan wires remain.
	svcA, scopeA := newPhase3TestService(t, phase3SampleRawState(), nil)
	wfTargetPathA := svcA.store.workflowTemplatePath(scopeA.TenantID, scopeA.AccountID)
	if err := os.MkdirAll(filepath.Join(wfTargetPathA, "blocker"), 0o700); err != nil {
		t.Fatalf("setup fault directory failed: %v", err)
	}
	if _, err := svcA.ImportWorkflow(ctx, scopeA, WorkflowImportInput{
		OperationID: "wf-fault-a",
		YAML:        sampleEverydayWorkflowYAML,
	}); err == nil {
		t.Fatal("expected ImportWorkflow to fail when workflow sidecar target is a directory")
	}
	wiresA, err := svcA.ListHandoffWires(ctx, scopeA)
	if err != nil {
		t.Fatalf("ListHandoffWires after rollback failed: %v", err)
	}
	if len(wiresA) != 0 {
		t.Fatalf("expected 0 orphan wires after atomic rollback, got %d: %+v", len(wiresA), wiresA)
	}

	// Case B: Existing wire present -> ReplaceExisting import fails on second write -> original wire restored verbatim.
	svcB, scopeB := newPhase3TestService(t, phase3SampleRawState(), nil)
	existing, err := svcB.CreateHandoffWire(ctx, scopeB, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_editor"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_review"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Keep this existing wire intact",
	})
	if err != nil {
		t.Fatalf("create existing wire failed: %v", err)
	}
	wfTargetPathB := svcB.store.workflowTemplatePath(scopeB.TenantID, scopeB.AccountID)
	if err := os.MkdirAll(filepath.Join(wfTargetPathB, "blocker"), 0o700); err != nil {
		t.Fatalf("setup fault directory B failed: %v", err)
	}
	if _, err := svcB.ImportWorkflow(ctx, scopeB, WorkflowImportInput{
		OperationID:     "wf-fault-b",
		YAML:            sampleEverydayWorkflowYAML,
		ReplaceExisting: true,
	}); err == nil {
		t.Fatal("expected ReplaceExisting ImportWorkflow to fail on workflow sidecar write error")
	}
	wiresB, err := svcB.ListHandoffWires(ctx, scopeB)
	if err != nil {
		t.Fatalf("ListHandoffWires B failed: %v", err)
	}
	if len(wiresB) != 1 || wiresB[0].WireID != existing.Wire.WireID {
		t.Fatalf("expected original wire %s restored intact after rollback, got %+v", existing.Wire.WireID, wiresB)
	}
}

func TestP1_5_ForbiddenEngineeringVocabularyRejectedInContentFields(t *testing.T) {
	// Ordinary everyday English words that contain substrings like "git" ("digital")
	// or "repo" ("report", "reposition") MUST NOT be falsely flagged.
	everydaySafeYAML := `schema_version: "1"
id: everyday-digital-report
name: Weekly Digital Status Report
description: Prepare a digital executive report and reposition quarterly priorities.
steps:
  - id: draft_report
    name: Draft Digital Report
    description: Compile reporting highlights for leadership.
    agent_role: reporting_coordinator
    hand_in: document
    you_review: true
    send_back_limit: 3
    outcomes:
      - report_ready
    prompt: Draft the digital weekly report and summarize key team decisions.
handoffs: []
`
	if _, err := ParseWorkflowYAML(everydaySafeYAML); err != nil {
		t.Fatalf("everyday English words falsely rejected: %v", err)
	}

	// Forbidden engineering terms across name, description, agent_role, outcomes, prompt MUST fail closed.
	forbiddenCases := []struct {
		name      string
		yaml      string
		wantField string
	}{
		{
			name:      "forbidden git in root name",
			yaml:      strings.Replace(everydaySafeYAML, "Weekly Digital Status Report", "Weekly Git Sync", 1),
			wantField: "name",
		},
		{
			name:      "forbidden worktree in root description",
			yaml:      strings.Replace(everydaySafeYAML, "Prepare a digital executive report and reposition quarterly priorities.", "Sync the active worktree for review.", 1),
			wantField: "description",
		},
		{
			name:      "forbidden ssh in step agent_role",
			yaml:      strings.Replace(everydaySafeYAML, "reporting_coordinator", "ssh operator", 1),
			wantField: "steps[0].agent_role",
		},
		{
			name:      "forbidden branch in step outcomes",
			yaml:      strings.Replace(everydaySafeYAML, "report_ready", "branch merged", 1),
			wantField: "steps[0].outcomes[0]",
		},
		{
			name:      "forbidden code_path_allowlist in step prompt",
			yaml:      strings.Replace(everydaySafeYAML, "Draft the digital weekly report and summarize key team decisions.", "Check code_path_allowlist before editing.", 1),
			wantField: "steps[0].prompt",
		},
		{
			name:      "forbidden repo in step name",
			yaml:      strings.Replace(everydaySafeYAML, "Draft Digital Report", "Sync Repo Notes", 1),
			wantField: "steps[0].name",
		},
	}

	for _, tc := range forbiddenCases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ParseWorkflowYAML(tc.yaml)
			if err == nil {
				t.Fatalf("expected forbidden_vocabulary error on %s, got nil", tc.wantField)
			}
			var valErr *WorkflowValidationError
			if !errors.As(err, &valErr) {
				t.Fatalf("expected WorkflowValidationError, got %T: %v", err, err)
			}
			matched := false
			for _, issue := range valErr.Issues {
				if issue.Code == "forbidden_vocabulary" && issue.Field == tc.wantField {
					matched = true
					break
				}
			}
			if !matched {
				t.Fatalf("expected forbidden_vocabulary on field %q, got issues: %+v", tc.wantField, valErr.Issues)
			}
		})
	}
}

func TestP1_6_PauseZoneCheckFailsClosedOnStoreError(t *testing.T) {
	ctx := context.Background()
	var downstreamCount atomic.Int32
	var upstreamCount atomic.Int32
	svc, scope := newPhase3TestService(t, phase3SampleRawState(), func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
		if ev.IsSendBack {
			upstreamCount.Add(1)
		} else {
			downstreamCount.Add(1)
		}
		return HandoffDispatchReceipt{MessageID: newRandomHexID("msg")}, nil
	})

	youRev := true
	wire, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_team"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Deliver weekly brief",
		YouReview:             &youRev,
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire failed: %v", err)
	}
	receipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      scope.TenantID,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "ev-p1-6-init",
	})
	if err != nil || len(receipts) != 1 || receipts[0].Status != HandoffRunStatusAwaitingReview {
		t.Fatalf("TriggerHandoff failed: err=%v receipts=%+v", err, receipts)
	}
	opID := receipts[0].OperationID

	// Inject a real zone sidecar read error by writing corrupted JSON to the zone store file.
	zonesFile := svc.store.projectZonesPath(scope.TenantID)
	if err := os.MkdirAll(filepath.Dir(zonesFile), 0o700); err != nil {
		t.Fatalf("mkdir zones dir failed: %v", err)
	}
	if err := os.WriteFile(zonesFile, []byte("{corrupted-zone-json"), 0o600); err != nil {
		t.Fatalf("corrupt zones file failed: %v", err)
	}

	// 1. Approve MUST fail closed (error returned, 0 downstream dispatches).
	if _, err := svc.ApproveHandoffWireRun(ctx, scope, wire.Wire.WireID, opID); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("expected ApproveHandoffWireRun to fail closed with ErrUnavailable, got: %v", err)
	}
	if downstreamCount.Load() != 0 {
		t.Fatalf("approve bypassed corrupted zone store! downstreamCount=%d", downstreamCount.Load())
	}

	// 2. SendBack MUST fail closed (error returned, 0 upstream dispatches).
	if _, err := svc.SendBackHandoffWireRun(ctx, scope, wire.Wire.WireID, SendBackHandoffInput{
		OperationID: opID,
		Feedback:    "Should fail closed",
	}); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("expected SendBackHandoffWireRun to fail closed with ErrUnavailable, got: %v", err)
	}
	if upstreamCount.Load() != 0 {
		t.Fatalf("send-back bypassed corrupted zone store! upstreamCount=%d", upstreamCount.Load())
	}

	// 3. New TriggerHandoff MUST fail closed (status failed, zone_pause_check_failed, 0 dispatches).
	trigReceipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      scope.TenantID,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "ev-p1-6-corrupt",
	})
	if err != nil || len(trigReceipts) != 1 || trigReceipts[0].Status != HandoffRunStatusFailed || trigReceipts[0].ReasonCode != "zone_pause_check_failed" {
		t.Fatalf("expected TriggerHandoff fail-closed receipt, got err=%v receipts=%+v", err, trigReceipts)
	}
	if downstreamCount.Load() != 0 {
		t.Fatalf("trigger bypassed corrupted zone store! downstreamCount=%d", downstreamCount.Load())
	}

	// 4. IsRoutinePausedByZone MUST also fail closed (paused=true).
	if paused, reason := svc.IsRoutinePausedByZone(ctx, scope.TenantID, scope.AccountID, "room_team", "act_writer"); !paused || reason == "" {
		t.Fatalf("expected IsRoutinePausedByZone to fail closed on store error, got paused=%v reason=%q", paused, reason)
	}
}

func TestBoundZoneStoreErrorPersistsReceiptOnApproveAndSendBack(t *testing.T) {
	ctx := context.Background()

	setupBoundPendingRun := func(t *testing.T, sourceEventID string) (
		svc *Service,
		scope Scope,
		wireID string,
		opID string,
		zonesFile string,
		zonesBackup []byte,
		downstreamCount *atomic.Int32,
		upstreamCount *atomic.Int32,
	) {
		t.Helper()
		downstreamCount = &atomic.Int32{}
		upstreamCount = &atomic.Int32{}
		svc, scope = newPhase3TestService(t, phase3SampleRawState(), func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
			if ev.IsSendBack {
				upstreamCount.Add(1)
			} else {
				downstreamCount.Add(1)
			}
			return HandoffDispatchReceipt{MessageID: newRandomHexID("msg")}, nil
		})

		zoneRes, err := svc.CreateZone(ctx, scope, CreateProjectZoneInput{
			Title:          "Bound Zone",
			MemberAgentIDs: []string{"act_writer"},
		})
		if err != nil {
			t.Fatalf("CreateZone failed: %v", err)
		}

		youRev := true
		wire, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_team"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Deliver bound weekly brief",
			YouReview:             &youRev,
		})
		if err != nil {
			t.Fatalf("CreateHandoffWire failed: %v", err)
		}
		receipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      scope.TenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: sourceEventID,
		})
		if err != nil || len(receipts) != 1 || receipts[0].Status != HandoffRunStatusAwaitingReview {
			t.Fatalf("TriggerHandoff failed: err=%v receipts=%+v", err, receipts)
		}
		opID = receipts[0].OperationID

		// Verify the queued run recorded the zone binding so revalidation takes the binding validator path.
		state, err := svc.store.readHandoffStateUnlocked(scope.TenantID)
		if err != nil || len(state.Wires) != 1 || len(state.Wires[0].Runs) != 1 {
			t.Fatalf("expected persisted run before corruption, state=%+v err=%v", state, err)
		}
		persistedRun := state.Wires[0].Runs[0]
		if !persistedRun.ZoneAttributionRecorded || len(persistedRun.ZoneBindings) != 1 || persistedRun.ZoneBindings[0].ZoneID != zoneRes.Zone.ZoneID {
			t.Fatalf("expected run bound to zone %s, got attributed=%v bindings=%+v", zoneRes.Zone.ZoneID, persistedRun.ZoneAttributionRecorded, persistedRun.ZoneBindings)
		}

		zonesFile = svc.store.projectZonesPath(scope.TenantID)
		zonesBackup, err = os.ReadFile(zonesFile)
		if err != nil {
			t.Fatalf("read zones backup failed: %v", err)
		}
		if err := os.WriteFile(zonesFile, []byte("{corrupted-zone-json"), 0o600); err != nil {
			t.Fatalf("corrupt zones file failed: %v", err)
		}
		return svc, scope, wire.Wire.WireID, opID, zonesFile, zonesBackup, downstreamCount, upstreamCount
	}

	assertZoneCheckFailurePersisted := func(t *testing.T, svc *Service, scope Scope, wireID, opID string) {
		t.Helper()
		wires, err := svc.ListHandoffWires(ctx, scope)
		if err != nil || len(wires) != 1 || wires[0].WireID != wireID {
			t.Fatalf("ListHandoffWires failed: err=%v wires=%+v", err, wires)
		}
		if len(wires[0].PendingRuns) != 0 {
			t.Fatalf("expected 0 pending runs after zone_pause_check_failed, got %+v", wires[0].PendingRuns)
		}
		if wires[0].LastRunReceipt == nil ||
			wires[0].LastRunReceipt.OperationID != opID ||
			wires[0].LastRunReceipt.Status != HandoffRunStatusFailed ||
			wires[0].LastRunReceipt.ReasonCode != "zone_pause_check_failed" {
			t.Fatalf("expected persisted zone_pause_check_failed LastRunReceipt for %s, got %+v", opID, wires[0].LastRunReceipt)
		}

		state, err := svc.store.readHandoffStateUnlocked(scope.TenantID)
		if err != nil || len(state.Wires) != 1 {
			t.Fatalf("readHandoffStateUnlocked failed: err=%v state=%+v", err, state)
		}
		runIdx := findRunIndexByOpID(state.Wires[0].Runs, opID)
		if runIdx < 0 {
			t.Fatalf("expected run %s to remain persisted in store", opID)
		}
		persisted := state.Wires[0].Runs[runIdx]
		if persisted.Status != HandoffRunStatusFailed || persisted.ReasonCode != "zone_pause_check_failed" {
			t.Fatalf("expected persisted run status=failed reasonCode=zone_pause_check_failed, got status=%s reasonCode=%s", persisted.Status, persisted.ReasonCode)
		}
		if persisted.SendBackCount != 0 {
			t.Fatalf("expected SendBackCount=0 on fail-closed run, got %d", persisted.SendBackCount)
		}
	}

	t.Run("ApproveRun", func(t *testing.T) {
		svc, scope, wireID, opID, zonesFile, zonesBackup, downstreamCount, upstreamCount := setupBoundPendingRun(t, "ev-bound-approve-err")

		if _, err := svc.ApproveHandoffWireRun(ctx, scope, wireID, opID); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("expected ApproveHandoffWireRun to fail closed with ErrUnavailable, got: %v", err)
		}
		if downstreamCount.Load() != 0 || upstreamCount.Load() != 0 {
			t.Fatalf("approve bypassed corrupted zone store: downstream=%d upstream=%d", downstreamCount.Load(), upstreamCount.Load())
		}
		assertZoneCheckFailurePersisted(t, svc, scope, wireID, opID)

		// Retrying while zone store is still broken continues to return ErrUnavailable without dispatching.
		if _, err := svc.ApproveHandoffWireRun(ctx, scope, wireID, opID); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("expected retry ApproveHandoffWireRun while store broken to return ErrUnavailable, got: %v", err)
		}
		if downstreamCount.Load() != 0 {
			t.Fatalf("retry approve dispatched while store broken: downstream=%d", downstreamCount.Load())
		}

		// Restoring the zone store must never resurrect the failed run.
		if err := os.WriteFile(zonesFile, zonesBackup, 0o600); err != nil {
			t.Fatalf("restore zones file failed: %v", err)
		}
		if _, err := svc.ApproveHandoffWireRun(ctx, scope, wireID, opID); !errors.Is(err, ErrHandoffRunNotAwaitingReview) {
			t.Fatalf("expected failed run to stay terminal after zone store recovery, got: %v", err)
		}
		if downstreamCount.Load() != 0 {
			t.Fatalf("failed run resurrected after zone store recovery: downstream=%d", downstreamCount.Load())
		}
	})

	t.Run("SendBackRun", func(t *testing.T) {
		svc, scope, wireID, opID, zonesFile, zonesBackup, downstreamCount, upstreamCount := setupBoundPendingRun(t, "ev-bound-sendback-err")

		if _, err := svc.SendBackHandoffWireRun(ctx, scope, wireID, SendBackHandoffInput{
			OperationID: opID,
			Feedback:    "Should fail closed and persist receipt",
		}); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("expected SendBackHandoffWireRun to fail closed with ErrUnavailable, got: %v", err)
		}
		if downstreamCount.Load() != 0 || upstreamCount.Load() != 0 {
			t.Fatalf("send-back bypassed corrupted zone store: downstream=%d upstream=%d", downstreamCount.Load(), upstreamCount.Load())
		}
		assertZoneCheckFailurePersisted(t, svc, scope, wireID, opID)

		// Retrying while zone store is still broken continues to return ErrUnavailable without dispatching.
		if _, err := svc.SendBackHandoffWireRun(ctx, scope, wireID, SendBackHandoffInput{
			OperationID: opID,
			Feedback:    "Retry while broken",
		}); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("expected retry SendBackHandoffWireRun while store broken to return ErrUnavailable, got: %v", err)
		}
		if upstreamCount.Load() != 0 {
			t.Fatalf("retry send-back dispatched while store broken: upstream=%d", upstreamCount.Load())
		}

		// Restoring the zone store must never resurrect the failed run.
		if err := os.WriteFile(zonesFile, zonesBackup, 0o600); err != nil {
			t.Fatalf("restore zones file failed: %v", err)
		}
		if _, err := svc.SendBackHandoffWireRun(ctx, scope, wireID, SendBackHandoffInput{
			OperationID: opID,
			Feedback:    "Retry after recovery",
		}); !errors.Is(err, ErrHandoffRunNotReviewGate) {
			t.Fatalf("expected failed run to stay terminal after zone store recovery, got: %v", err)
		}
		if upstreamCount.Load() != 0 {
			t.Fatalf("failed run resurrected on send-back after zone store recovery: upstream=%d", upstreamCount.Load())
		}
	})
}
