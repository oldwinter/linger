package app

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"sync"
	"sync/atomic"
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

	var clockMu sync.Mutex
	curNow := time.Date(2026, 12, 26, 13, 0, 0, 0, time.UTC)
	nowFn := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return curNow
	}
	advanceClock := func(d time.Duration) {
		clockMu.Lock()
		curNow = curNow.Add(d)
		clockMu.Unlock()
	}

	dataRoot := t.TempDir()
	broker := realtime.NewBroker(64)
	var wakeCalls atomic.Int32
	var failWake atomic.Bool

	a := &App{
		logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		broker: broker,
	}
	reader := &opsCanvasHandlerTestReader{
		raw: map[string]opscanvas.RawState{
			"ten_1": {
				Rooms: []opscanvas.RoomRecord{
					{ID: "room_1", Name: "Ops Room", UpdatedAt: curNow},
					{ID: "room_2", Name: "Review Room", UpdatedAt: curNow},
				},
				Agents: []opscanvas.AgentRecord{
					{ActorID: "agent_1", DisplayName: "Builder", ActiveRunRoomID: "room_1", ActiveRunStatus: "running", UpdatedAt: curNow},
				},
				Tasks: []opscanvas.TaskRecord{
					{ID: "wi_plain", Title: "Plain status task", OriginRoomID: "room_1", State: "in_progress", UpdatedAt: curNow},
					{ID: "wi_archive", Title: "Archivable task", OriginRoomID: "room_1", State: "open", UpdatedAt: curNow},
					{ID: "wi_handoff_src", Title: "Handoff source", OriginRoomID: "room_1", State: "in_progress", UpdatedAt: curNow},
					{ID: "wi_queue_up", Title: "Queue upstream", OriginRoomID: "room_1", State: "in_progress", UpdatedAt: curNow},
					{ID: "wi_queue_down", Title: "Queue downstream", OriginRoomID: "room_1", State: "waiting", UpdatedAt: curNow},
					{ID: "wi_fail_up", Title: "Retry fail upstream", OriginRoomID: "room_1", State: "in_progress", UpdatedAt: curNow},
					{ID: "wi_fail_down", Title: "Retry fail downstream", OriginRoomID: "room_1", State: "waiting", UpdatedAt: curNow},
				},
				Automations: []opscanvas.AutomationRecord{
					{ID: "routine_1", Name: "Nightly check", RoomID: "room_1", Enabled: true, UpdatedAt: curNow},
				},
			},
		},
	}

	rawSvc := opscanvas.New(opscanvas.Config{
		Reader:   reader,
		DataRoot: dataRoot,
		WakeCallback: wrapOpsCanvasWakeCallback(func(_ context.Context, _ opscanvas.WakeEvent) error {
			wakeCalls.Add(1)
			if failWake.Load() {
				return errors.New("downstream wake target temporarily unavailable")
			}
			return nil
		}),
		EventPublisher: a.publishOpsCanvasInvalidation,
		Logger:         a.logger,
		Now:            nowFn,
	})
	a.opsCanvas = rawSvc
	tracker := a.attachOpsCanvasTracker(dataRoot, nowFn)

	scope := opscanvas.Scope{TenantID: "ten_1", AccountID: "acc_1", HumanActorID: "human_1"}
	ctx := context.Background()

	// Seed visible tasks via GetSnapshot (matching real client bootstrap).
	if _, err := a.opsCanvas.GetSnapshot(ctx, scope); err != nil {
		t.Fatalf("GetSnapshot(seed): %v", err)
	}

	// Seed an approval-gated handoff wire: completing wi_handoff_src creates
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

	// Seed a queue-after rule that will succeed cleanly when wi_queue_up resolves.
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

	// 1. Pure non-layout status changes on already-visible active task -> `work-items`.
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_plain", "in_progress", "", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(plain): %v", err)
	}
	expectNextHint("pure work_item status", realtime.InvalidateWorkItems)

	if err := a.onOpsCanvasTaskSettled(ctx, "ten_1", "wi_plain", "waiting", ""); err != nil {
		t.Fatalf("onOpsCanvasTaskSettled(waiting): %v", err)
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

	// 2. [R13-01] Aged-out (>30m) resolved task reopen MUST emit `ops-canvas`
	//    (both during active traffic AND after silent >30m window!).
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_plain", "resolved", "completed", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(resolve wi_plain): %v", err)
	}
	expectNextHint("visible task resolves", realtime.InvalidateWorkItems)

	advanceClock(31 * time.Minute)
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_plain", "open", "", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(reopen aged-out): %v", err)
	}
	expectNextHint("R13-01 aged-out >30m resolved task reopen", realtime.InvalidateOpsCanvas)

	// 3. [R13-01] Beyond-top-200 unseen task entering projection MUST emit `ops-canvas`.
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_beyond_top_200", "in_progress", "", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(beyond-top-200): %v", err)
	}
	expectNextHint("R13-01 unseen beyond-top-200 task", realtime.InvalidateOpsCanvas)

	// 4. Archive & unarchive (both tracked and cold-restart SetArchivedForHuman) -> `ops-canvas`.
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_archive", "resolved", "accepted", true); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(archive): %v", err)
	}
	expectNextHint("work_item archive", realtime.InvalidateOpsCanvas)

	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_archive", "open", "", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(unarchive tracked): %v", err)
	}
	expectNextHint("work_item unarchive (tracked)", realtime.InvalidateOpsCanvas)

	if err := (fakeSetArchivedCaller{}).SetArchivedForHuman(a, ctx, "ten_1", "wi_cold_unarchived"); err != nil {
		t.Fatalf("SetArchivedForHuman(cold unarchive): %v", err)
	}
	expectNextHint("work_item unarchive (SetArchivedForHuman cold restart)", realtime.InvalidateOpsCanvas)

	// 5. Resolving wi_handoff_src triggers approval-gated handoff wire -> `ops-canvas`.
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

	// 6. Resolving wi_queue_up dispatches the queue-after rule (removing edge) -> `ops-canvas`.
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_queue_up", "resolved", "completed", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(queue dispatch): %v", err)
	}
	expectNextHint("queue dispatch removes queued edge", realtime.InvalidateOpsCanvas)
	if wakeCalls.Load() != 1 {
		t.Fatalf("expected queue wake callback count=1, got %d", wakeCalls.Load())
	}

	// 7. [R13-03] Persistent wake failure MUST NOT repeatedly re-arm `ops-canvas`
	//    on unrelated status traffic while the ready rule & queued edge are unchanged,
	//    and MUST immediately emit `ops-canvas` once wake delivery later succeeds!
	if _, err := a.opsCanvas.CreateQueueAfter(ctx, scope, opscanvas.CreateQueueAfterInput{
		OperationID:   "op-queue-fail-retry",
		WaitForNodeID: "task:wi_fail_up",
		QueuedNodeID:  "task:wi_fail_down",
	}); err != nil {
		t.Fatalf("CreateQueueAfter(fail retry): %v", err)
	}
	expectNextHint("CreateQueueAfter(fail retry)", realtime.InvalidateOpsCanvas)

	failWake.Store(true)
	// Upstream resolves -> transitions rule queued->ready (first wake fails) -> `ops-canvas`.
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_fail_up", "resolved", "completed", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(wi_fail_up): %v", err)
	}
	expectNextHint("initial failed wake transition queued->ready", realtime.InvalidateOpsCanvas)

	// Re-seed wi_plain as active visible task, then emit 12 consecutive unrelated
	// status ticks while wake keeps failing -> EVERY retry MUST downgrade to `work-items`!
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_plain", "in_progress", "", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(wi_plain active): %v", err)
	}
	expectNextHint("R13-03 failed wake retry #1 stays work-items", realtime.InvalidateWorkItems)

	for i := 0; i < 12; i += 1 {
		nextState := "waiting"
		if i%2 == 1 {
			nextState = "in_progress"
		}
		if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_plain", nextState, "", false); err != nil {
			t.Fatalf("onOpsCanvasWorkItemSettled(R13-03 loop %d): %v", i, err)
		}
		expectNextHint("R13-03 repeated failed wake retry stays work-items", realtime.InvalidateWorkItems)
	}

	// Downstream recovers -> next settlement succeeds wake & removes queued edge -> `ops-canvas`!
	failWake.Store(false)
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_plain", "waiting", "", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(R13-03 wake recovery): %v", err)
	}
	expectNextHint("R13-03 recovered wake removes queued edge", realtime.InvalidateOpsCanvas)

	// 8. [R13-02] Canceled request ctx MUST flush captured committed notifications
	//    using a bounded non-canceled detached context (ctx.Err() == nil + deadline).
	var observedErr error
	var observedHasDeadline bool
	tracker.notifyObserver = func(notifyCtx context.Context, _, _ string) {
		observedErr = notifyCtx.Err()
		_, observedHasDeadline = notifyCtx.Deadline()
	}
	canceledCtx, cancelFn := context.WithCancel(ctx)
	cancelFn()
	if err := a.onOpsCanvasDecisionSettled(canceledCtx, typedcard.DecisionSettledEvent{
		TenantID:           "ten_1",
		DecisionID:         "dec_canceled_req",
		RoomID:             "room_1",
		RequestedByActorID: "agent_1",
		Decision:           "approve",
		Status:             "resolved",
	}); err != nil {
		t.Fatalf("onOpsCanvasDecisionSettled(canceledCtx): %v", err)
	}
	expectNextHint("R13-02 canceled ctx decision settled", realtime.InvalidateOpsCanvas)
	if observedErr != nil || !observedHasDeadline {
		t.Fatalf("R13-02 expected detached non-canceled notify context with deadline, got err=%v hasDeadline=%t",
			observedErr, observedHasDeadline)
	}
	tracker.notifyObserver = nil

	// 9. Direct layout save emits layout-critical `ops-canvas` with pure ID="ten_1".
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

	// 10. Status (`work-items`) and layout (`ops-canvas`) hints remain distinct
	//     across classifyHumanWakes & SSE framing with pure unmodified `id === tenantID`.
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
