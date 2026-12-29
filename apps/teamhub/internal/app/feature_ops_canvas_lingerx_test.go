package app

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/opscanvas"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

type fakeSetArchivedCaller struct{}

// SetArchivedForHuman mirrors workitem.(*Service).SetArchivedForHuman on the
// call stack so we prove restart-safe unarchive detection without DB fixtures.
func (fakeSetArchivedCaller) SetArchivedForHuman(
	a *App,
	ctx context.Context,
	tenantID, workItemID string,
) error {
	return a.onOpsCanvasWorkItemSettled(ctx, tenantID, workItemID, "open", "", false)
}

func TestOpsCanvasSettlementClassificationWithPopulatedFixtures(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 26, 13, 0, 0, 0, time.UTC)
	a, broker, wakeCalls := newOpsCanvasTestApp(t, map[string]opscanvas.RawState{
		"ten_1": {
			Rooms: []opscanvas.RoomRecord{
				{ID: "room_1", Name: "Ops Room", UpdatedAt: now},
				{ID: "room_2", Name: "Review Room", UpdatedAt: now},
			},
			Agents: []opscanvas.AgentRecord{
				{ActorID: "agent_1", DisplayName: "Builder", ActiveRunRoomID: "room_1", ActiveRunStatus: "running", UpdatedAt: now},
			},
			Tasks: []opscanvas.TaskRecord{
				{ID: "wi_plain", Title: "Plain status task", OriginRoomID: "room_1", State: "in_progress", UpdatedAt: now},
				{ID: "wi_archive", Title: "Archivable task", OriginRoomID: "room_1", State: "open", UpdatedAt: now},
				{ID: "wi_handoff_src", Title: "Handoff source", OriginRoomID: "room_1", State: "in_progress", UpdatedAt: now},
				{ID: "wi_queue_up", Title: "Queue upstream", OriginRoomID: "room_1", State: "in_progress", UpdatedAt: now},
				{ID: "wi_queue_down", Title: "Queue downstream", OriginRoomID: "room_1", State: "waiting", UpdatedAt: now},
			},
			Automations: []opscanvas.AutomationRecord{
				{ID: "routine_1", Name: "Nightly check", RoomID: "room_1", Enabled: true, UpdatedAt: now},
			},
		},
	})

	scope := opscanvas.Scope{TenantID: "ten_1", AccountID: "acc_1", HumanActorID: "human_1"}
	ctx := context.Background()

	// Seed a real approval-gated handoff wire: completing wi_handoff_src creates
	// a pending NodeKindApproval node + 2 edges in the Ops Canvas graph.
	requireApproval := true
	if _, err := a.opsCanvas.CreateHandoffWire(ctx, scope, opscanvas.CreateHandoffWireInput{
		OperationID: "op-handoff-approval",
		Source: opscanvas.HandoffEndpoint{
			Kind: opscanvas.HandoffEndpointKindTask,
			ID:   "wi_handoff_src",
		},
		Target: opscanvas.HandoffEndpoint{
			Kind: opscanvas.HandoffEndpointKindRoom,
			ID:   "room_2",
		},
		Trigger:               opscanvas.HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Review completed deliverable",
		RequireOwnerApproval:  &requireApproval,
	}); err != nil {
		t.Fatalf("CreateHandoffWire: %v", err)
	}

	// Seed a real queue-after rule: completing wi_queue_up dispatches the rule
	// and removes the queued_after edge from the canvas graph.
	if _, err := a.opsCanvas.CreateQueueAfter(ctx, scope, opscanvas.CreateQueueAfterInput{
		OperationID:   "op-queue-after",
		WaitForNodeID: "task:wi_queue_up",
		QueuedNodeID:  "task:wi_queue_down",
	}); err != nil {
		t.Fatalf("CreateQueueAfter: %v", err)
	}

	sub := broker.Subscribe(realtime.TenantTopic("ten_1"))
	defer sub.Close()

	expectNextHint := func(label, wantResource string) {
		t.Helper()
		select {
		case ev := <-sub.Events():
			hint, ok := realtime.InvalidationFromEvent(ev)
			if !ok || hint.Resource != wantResource || hint.TenantID != "ten_1" || hint.ID != "ten_1" {
				t.Fatalf("%s: got event=%+v (hint=%+v, ok=%t), want resource=%q tenant=%q id=%q",
					label, ev, hint, ok, wantResource, "ten_1", "ten_1")
			}
		case <-time.After(time.Second):
			t.Fatalf("%s: timed out waiting for %q invalidation", label, wantResource)
		}
	}

	// 1. Pure non-layout work-item status change (no archive/unarchive, no handoff,
	//    no queue dispatch) -> status-only `work-items` hint with pure ID="ten_1".
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_plain", "in_progress", "", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(plain): %v", err)
	}
	expectNextHint("pure work_item status", realtime.InvalidateWorkItems)

	// 2. Pure task / agent / routine status settlements with no triggered rules
	//    emit `work-items` with pure ID="ten_1".
	if err := a.onOpsCanvasTaskSettled(ctx, "ten_1", "wi_plain", "resolved", "accepted"); err != nil {
		t.Fatalf("onOpsCanvasTaskSettled(plain): %v", err)
	}
	expectNextHint("pure task status", realtime.InvalidateWorkItems)

	if err := a.onOpsCanvasAgentWorkSettled(ctx, "ten_1", "agent_1"); err != nil {
		t.Fatalf("onOpsCanvasAgentWorkSettled(plain): %v", err)
	}
	expectNextHint("pure agent status", realtime.InvalidateWorkItems)

	if err := a.onOpsCanvasRoutineRunSettled(ctx, "ten_1", "routine_1", "succeeded"); err != nil {
		t.Fatalf("onOpsCanvasRoutineRunSettled(plain): %v", err)
	}
	expectNextHint("pure routine status", realtime.InvalidateWorkItems)

	// 3. Archiving a work item removes its task node -> layout-critical `ops-canvas`.
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_archive", "resolved", "accepted", true); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(archive): %v", err)
	}
	expectNextHint("work_item archive", realtime.InvalidateOpsCanvas)

	// 4a. Unarchiving a previously archived work item restores its task node ->
	//     MUST emit layout-critical `ops-canvas` (never status-only).
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_archive", "open", "", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(unarchive tracked): %v", err)
	}
	expectNextHint("work_item unarchive (tracked)", realtime.InvalidateOpsCanvas)

	// 4b. Unarchiving via SetArchivedForHuman after a cold restart (untracked ID) ->
	//     MUST STILL emit layout-critical `ops-canvas`.
	if err := (fakeSetArchivedCaller{}).SetArchivedForHuman(a, ctx, "ten_1", "wi_cold_unarchived"); err != nil {
		t.Fatalf("SetArchivedForHuman(cold unarchive): %v", err)
	}
	expectNextHint("work_item unarchive (SetArchivedForHuman cold restart)", realtime.InvalidateOpsCanvas)

	// 5. Resolving wi_handoff_src triggers the approval-gated handoff wire,
	//    creating a pending NodeKindApproval node + 2 edges -> MUST emit `ops-canvas`.
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_handoff_src", "resolved", "completed", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(handoff approval): %v", err)
	}
	expectNextHint("handoff approval node + edges created", realtime.InvalidateOpsCanvas)

	snapAfterHandoff, err := a.opsCanvas.GetSnapshot(ctx, scope)
	if err != nil {
		t.Fatalf("GetSnapshot after handoff: %v", err)
	}
	foundApprovalNode := false
	for _, n := range snapAfterHandoff.Nodes {
		if n.Kind == opscanvas.NodeKindApproval {
			foundApprovalNode = true
			break
		}
	}
	if !foundApprovalNode {
		t.Fatalf("expected approval-gated handoff to materialize a NodeKindApproval node in snapshot")
	}

	// 6. Resolving wi_queue_up dispatches the queue-after rule (removing the
	//    queued_after edge) -> MUST emit `ops-canvas` and invoke WakeCallback.
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_queue_up", "resolved", "completed", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(queue dispatch): %v", err)
	}
	expectNextHint("queue dispatch removes queued edge", realtime.InvalidateOpsCanvas)
	if wakeCalls.Load() != 1 {
		t.Fatalf("expected queue wake callback count=1, got %d", wakeCalls.Load())
	}

	// 7. Settling a human decision removes an approval node + edges -> `ops-canvas`.
	if err := a.onOpsCanvasDecisionSettled(ctx, typedcard.DecisionSettledEvent{
		TenantID:           "ten_1",
		DecisionID:         "dec_1",
		RoomID:             "room_1",
		RequestedByActorID: "agent_1",
		Decision:           "approve",
		Status:             "resolved",
	}); err != nil {
		t.Fatalf("onOpsCanvasDecisionSettled: %v", err)
	}
	expectNextHint("decision settled removes approval node", realtime.InvalidateOpsCanvas)

	// 8. Direct layout save emits layout-critical `ops-canvas` with pure ID="ten_1".
	if _, err := a.opsCanvas.SaveLayout(ctx, scope, opscanvas.Layout{
		Version:  1,
		ViewMode: opscanvas.ViewModeTopology,
		Nodes: map[string]opscanvas.NodeGeometry{
			"room:room_1": {X: 120, Y: 140, Width: 300, Height: 144},
		},
	}); err != nil {
		t.Fatalf("SaveLayout: %v", err)
	}
	expectNextHint("SaveLayout", realtime.InvalidateOpsCanvas)

	// 9. Status (`work-items`) and layout (`ops-canvas`) hints remain distinct
	//    across classifyHumanWakes & SSE framing with pure unmodified `id === tenantID`
	//    so a status hint in the same burst NEVER shadows a layout hint.
	burst := classifyHumanWakes([]realtime.Event{
		{
			Topic:      realtime.TenantTopic("ten_1"),
			Kind:       realtime.InvalidationKindPrefix + realtime.InvalidateWorkItems,
			ResourceID: "ten_1",
		},
		{
			Topic:      realtime.TenantTopic("ten_1"),
			Kind:       realtime.InvalidationKindPrefix + realtime.InvalidateOpsCanvas,
			ResourceID: "ten_1",
		},
		{
			Topic:      realtime.TenantTopic("ten_1"),
			Kind:       realtime.InvalidationKindPrefix + realtime.InvalidateWorkItems,
			ResourceID: "ten_1",
		},
	}, nil)
	if len(burst.hints) != 2 {
		t.Fatalf("classifyHumanWakes coalesced status and layout hints: got %+v", burst.hints)
	}

	writer := &recordingSSEWriter{}
	stream := &humanEventStream{tenantID: "ten_1", writer: writer}
	for _, hint := range burst.hints {
		if !stream.writeInvalidation(hint) {
			t.Fatalf("writeInvalidation closed stream for %+v", hint)
		}
	}
	frames := parseSSEFrames(writer.buf.String())
	if len(frames) != 2 {
		t.Fatalf("expected 2 SSE frames, got %d: %+v", len(frames), frames)
	}
	seenResources := map[string]bool{}
	for _, f := range frames {
		if f.event != "resource.invalidated" {
			t.Fatalf("unexpected frame event %q", f.event)
		}
		var payload resourceInvalidatedEvent
		if err := json.Unmarshal([]byte(f.data), &payload); err != nil {
			t.Fatalf("unmarshal frame: %v", err)
		}
		if payload.TenantID != "ten_1" || payload.ID != "ten_1" {
			t.Fatalf("wire contract violation: want tenant_id=id=ten_1, got %+v", payload)
		}
		seenResources[payload.Resource] = true
	}
	if !seenResources[realtime.InvalidateWorkItems] || !seenResources[realtime.InvalidateOpsCanvas] {
		t.Fatalf("missing expected distinct resources in SSE frames: %+v", seenResources)
	}
}
