package opscanvas

import (
	"context"
	"errors"
	"fmt"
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
