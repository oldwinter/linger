package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/opscanvas"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

type audienceScopedOpsCanvasReader struct {
	mu      sync.RWMutex
	byActor map[string]opscanvas.RawState
	done    map[string]bool
}

// LoadRawState mirrors opscanvas/loader.go's 30-minute resolved task visibility
// cutoff and top-200 `ORDER BY updated_at DESC, id DESC` cap per audience scope.
func (r *audienceScopedOpsCanvasReader) LoadRawState(_ context.Context, scope opscanvas.Scope, now time.Time) (opscanvas.RawState, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	raw, ok := r.byActor[scope.TenantID+"\x00"+scope.HumanActorID]
	if !ok {
		raw = r.byActor[scope.TenantID]
	}

	const maxLoadedTasks = 200
	recentCutoff := now.Add(-30 * time.Minute)
	filtered := make([]opscanvas.TaskRecord, 0, len(raw.Tasks))
	for _, task := range raw.Tasks {
		st := strings.ToLower(strings.TrimSpace(task.State))
		if st == "open" || st == "in_progress" || st == "waiting" ||
			(st == "resolved" && !task.UpdatedAt.Before(recentCutoff)) {
			filtered = append(filtered, task)
		}
	}
	sort.Slice(filtered, func(i, j int) bool {
		if !filtered[i].UpdatedAt.Equal(filtered[j].UpdatedAt) {
			return filtered[i].UpdatedAt.After(filtered[j].UpdatedAt)
		}
		return filtered[i].ID > filtered[j].ID
	})
	if len(filtered) > maxLoadedTasks {
		filtered = filtered[:maxLoadedTasks]
	}
	raw.Tasks = filtered
	return raw, nil
}

func (r *audienceScopedOpsCanvasReader) NodeSucceeded(_ context.Context, tenantID, nodeID string) (bool, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.done[tenantID+"\x00"+nodeID], nil
}

func (r *audienceScopedOpsCanvasReader) updateTask(key, taskID string, mutate func(*opscanvas.TaskRecord)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	raw := r.byActor[key]
	for i := range raw.Tasks {
		if raw.Tasks[i].ID == taskID {
			mutate(&raw.Tasks[i])
			break
		}
	}
	r.byActor[key] = raw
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
	broker := realtime.NewBroker(128)
	var wakeCalls atomic.Int32
	var failWake atomic.Bool

	// Build a 201-task fixture where wi_top_001 is newest and wi_top_201 is
	// displaced beyond the 200-task projection cap.
	tasks201 := make([]opscanvas.TaskRecord, 0, 201)
	for i := 1; i <= 201; i++ {
		tasks201 = append(tasks201, opscanvas.TaskRecord{
			ID:           fmt.Sprintf("wi_top_%03d", i),
			Title:        fmt.Sprintf("Top task %03d", i),
			OriginRoomID: "room_1",
			State:        "in_progress",
			UpdatedAt:    curNow.Add(-time.Duration(i) * time.Second),
		})
	}

	workflowTasks := []opscanvas.TaskRecord{
		{ID: "wi_failed_managed", Title: "Failed managed task", OriginRoomID: "room_1", State: "resolved", Resolution: "failed", UpdatedAt: curNow},
		{ID: "wi_archive", Title: "Archivable task", OriginRoomID: "room_1", State: "in_progress", UpdatedAt: curNow},
		{ID: "wi_handoff_src", Title: "Handoff source", OriginRoomID: "room_1", State: "in_progress", UpdatedAt: curNow},
		{ID: "wi_queue_up", Title: "Queue upstream", OriginRoomID: "room_1", State: "in_progress", UpdatedAt: curNow},
		{ID: "wi_queue_down", Title: "Queue downstream", OriginRoomID: "room_1", State: "waiting", UpdatedAt: curNow},
		{ID: "wi_fail_up", Title: "Retry fail upstream", OriginRoomID: "room_1", State: "in_progress", UpdatedAt: curNow},
		{ID: "wi_fail_down", Title: "Retry fail downstream", OriginRoomID: "room_1", State: "waiting", UpdatedAt: curNow},
	}

	roomBTasks := []opscanvas.TaskRecord{
		{ID: "wi_room_b_only", Title: "Room B private task", OriginRoomID: "room_2", State: "in_progress", UpdatedAt: curNow},
	}

	reader := &audienceScopedOpsCanvasReader{
		byActor: map[string]opscanvas.RawState{
			"ten_1": {
				Rooms: []opscanvas.RoomRecord{
					{ID: "room_1", Name: "Ops Room", UpdatedAt: curNow},
					{ID: "room_2", Name: "Review Room", UpdatedAt: curNow},
				},
				Agents: []opscanvas.AgentRecord{
					{ActorID: "agent_1", DisplayName: "Builder", ActiveRunRoomID: "room_1", ActiveRunStatus: "running", UpdatedAt: curNow},
				},
				Tasks: workflowTasks,
				Automations: []opscanvas.AutomationRecord{
					{ID: "routine_1", Name: "Nightly check", RoomID: "room_1", Enabled: true, UpdatedAt: curNow},
				},
			},
			"ten_1\x00human_a": {
				Rooms: []opscanvas.RoomRecord{{ID: "room_1", Name: "Ops Room", UpdatedAt: curNow}},
				Tasks: tasks201,
			},
			"ten_1\x00human_b": {
				Rooms: []opscanvas.RoomRecord{{ID: "room_2", Name: "Review Room", UpdatedAt: curNow}},
				Tasks: roomBTasks,
			},
		},
	}

	newReplicaApp := func() (*App, *opsCanvasSettlementTracker) {
		app := &App{
			logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
			broker: broker,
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
			EventPublisher: app.publishOpsCanvasInvalidation,
			Logger:         app.logger,
			Now:            nowFn,
		})
		app.opsCanvas = rawSvc
		return app, app.attachOpsCanvasTracker(dataRoot, nowFn)
	}

	a, tracker := newReplicaApp()
	replicaB, _ := newReplicaApp()

	scopeA := opscanvas.Scope{TenantID: "ten_1", AccountID: "acc_1", HumanActorID: "human_a"}
	scopeB := opscanvas.Scope{TenantID: "ten_1", AccountID: "acc_2", HumanActorID: "human_b"}
	scopeAll := opscanvas.Scope{TenantID: "ten_1", AccountID: "acc_1", HumanActorID: "human_1"}
	ctx := context.Background()

	// Seed an approval-gated handoff wire & queue-after rule.
	requireApproval := true
	if _, err := a.opsCanvas.CreateHandoffWire(ctx, scopeAll, opscanvas.CreateHandoffWireInput{
		OperationID:           "op-handoff-approval",
		Source:                opscanvas.HandoffEndpoint{Kind: opscanvas.HandoffEndpointKindTask, ID: "wi_handoff_src"},
		Target:                opscanvas.HandoffEndpoint{Kind: opscanvas.HandoffEndpointKindRoom, ID: "room_2"},
		Trigger:               opscanvas.HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Review completed deliverable",
		RequireOwnerApproval:  &requireApproval,
	}); err != nil {
		t.Fatalf("CreateHandoffWire: %v", err)
	}
	if _, err := a.opsCanvas.CreateQueueAfter(ctx, scopeAll, opscanvas.CreateQueueAfterInput{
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

	expectNoHint := func(label string) {
		t.Helper()
		select {
		case ev := <-sub.Events():
			t.Fatalf("%s: expected no invalidation, got %+v", label, ev)
		case <-time.After(40 * time.Millisecond):
		}
	}

	hasNode := func(snap opscanvas.Snapshot, id string) (opscanvas.Node, bool) {
		for _, n := range snap.Nodes {
			if n.ID == id {
				return n, true
			}
		}
		return opscanvas.Node{}, false
	}

	// 1. Pure agent work & routine run status updates -> `work-items` (pure ID="ten_1").
	if err := a.onOpsCanvasAgentWorkSettled(ctx, "ten_1", "agent_1"); err != nil {
		t.Fatalf("onOpsCanvasAgentWorkSettled: %v", err)
	}
	expectNextHint("pure agent work status", realtime.InvalidateWorkItems)

	if err := a.onOpsCanvasRoutineRunSettled(ctx, "ten_1", "routine_1", "succeeded"); err != nil {
		t.Fatalf("onOpsCanvasRoutineRunSettled: %v", err)
	}
	expectNextHint("pure routine run status", realtime.InvalidateWorkItems)

	// 1b. [R15-02] Non-publishing no-op settlement (empty workItemID) emits zero hints.
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "", "in_progress", "", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(empty no-op): %v", err)
	}
	expectNoHint("R15-02 non-publishing no-op settlement")

	// 2. [R14-01 & R15-03 Fixture 1] Failed managed task lifecycle:
	//    min 0 fails -> min 29 projects as `error` -> min 31 ABSENT (past 30m cutoff) ->
	//    min 32 direct reopen to `in_progress` REAPPEARS in snapshot & emits `ops-canvas`
	//    on BOTH primary replica and fresh replica B!
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_failed_managed", "resolved", "failed", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(failed at min 0): %v", err)
	}
	expectNextHint("R14-01 failed managed task settles at min 0", realtime.InvalidateOpsCanvas)

	advanceClock(29 * time.Minute)
	snapMin29, err := a.opsCanvas.GetSnapshot(ctx, scopeAll)
	if err != nil {
		t.Fatalf("GetSnapshot(min 29): %v", err)
	}
	if node29, ok := hasNode(snapMin29, "task:wi_failed_managed"); !ok || node29.Status != opscanvas.NodeStatusError {
		t.Fatalf("expected task:wi_failed_managed as error at min 29, got ok=%t status=%q", ok, node29.Status)
	}

	// Min 31: aged out past 30-minute resolved cutoff -> MUST be absent from projection!
	advanceClock(2 * time.Minute)
	snapMin31, err := a.opsCanvas.GetSnapshot(ctx, scopeAll)
	if err != nil {
		t.Fatalf("GetSnapshot(min 31): %v", err)
	}
	if _, ok := hasNode(snapMin31, "task:wi_failed_managed"); ok {
		t.Fatalf("expected task:wi_failed_managed to age out and be absent at min 31")
	}

	// Min 32: human reopens directly to `in_progress` -> reappears & emits `ops-canvas`!
	advanceClock(1 * time.Minute)
	reader.updateTask("ten_1", "wi_failed_managed", func(task *opscanvas.TaskRecord) {
		task.State = "in_progress"
		task.Resolution = ""
		task.UpdatedAt = nowFn()
	})
	snapMin32, err := a.opsCanvas.GetSnapshot(ctx, scopeAll)
	if err != nil {
		t.Fatalf("GetSnapshot(min 32): %v", err)
	}
	if _, ok := hasNode(snapMin32, "task:wi_failed_managed"); !ok {
		t.Fatalf("expected reopened task:wi_failed_managed to reappear in projection at min 32")
	}
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_failed_managed", "in_progress", "", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(reopen failed->in_progress at min 32): %v", err)
	}
	expectNextHint("R14-01 failed managed task reopened directly to in_progress (primary)", realtime.InvalidateOpsCanvas)

	if err := replicaB.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_failed_managed", "in_progress", "", false); err != nil {
		t.Fatalf("replicaB.onOpsCanvasWorkItemSettled(reopen): %v", err)
	}
	expectNextHint("R14-01 failed managed task reopened directly to in_progress (replica B)", realtime.InvalidateOpsCanvas)

	// 3. [R14-01 & R15-03 Fixture 2] Actual 201-task displacement:
	//    Verify wi_top_201 is EXCLUDED from the 200-task snapshot, then updating &
	//    settling it causes wi_top_201 to RE-ENTER top-200 (displacing wi_top_200)
	//    AND emits `ops-canvas`!
	snap200Before, err := a.opsCanvas.GetSnapshot(ctx, scopeA)
	if err != nil {
		t.Fatalf("GetSnapshot(201 tasks before): %v", err)
	}
	taskCountBefore := 0
	for _, n := range snap200Before.Nodes {
		if n.Kind == opscanvas.NodeKindTask {
			taskCountBefore++
		}
	}
	if taskCountBefore != 200 {
		t.Fatalf("expected exactly 200 projected tasks under top-200 cap, got %d", taskCountBefore)
	}
	if _, ok := hasNode(snap200Before, "task:wi_top_201"); ok {
		t.Fatalf("expected displaced task:wi_top_201 to be excluded from initial 200-task snapshot")
	}
	reader.updateTask("ten_1\x00human_a", "wi_top_201", func(task *opscanvas.TaskRecord) {
		task.UpdatedAt = nowFn()
	})
	snap200After, err := a.opsCanvas.GetSnapshot(ctx, scopeA)
	if err != nil {
		t.Fatalf("GetSnapshot(201 tasks after): %v", err)
	}
	if _, ok := hasNode(snap200After, "task:wi_top_201"); !ok {
		t.Fatalf("expected updated task:wi_top_201 to re-enter top-200 projection")
	}
	if _, ok := hasNode(snap200After, "task:wi_top_200"); ok {
		t.Fatalf("expected task:wi_top_200 to be displaced out of top-200 projection")
	}
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_top_201", "in_progress", "", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(201st task): %v", err)
	}
	expectNextHint("R14-01 actual 201-task displacement", realtime.InvalidateOpsCanvas)

	// 4. [R14-01 & R15-03 Fixture 3] Differing human audiences:
	//    Assert scopeA and scopeB project distinct rooms/tasks AND settling
	//    human_b's private task emits `ops-canvas`.
	snapAudienceA, err := a.opsCanvas.GetSnapshot(ctx, scopeA)
	if err != nil {
		t.Fatalf("GetSnapshot(scopeA): %v", err)
	}
	snapAudienceB, err := a.opsCanvas.GetSnapshot(ctx, scopeB)
	if err != nil {
		t.Fatalf("GetSnapshot(scopeB): %v", err)
	}
	if _, ok := hasNode(snapAudienceA, "room:room_1"); !ok {
		t.Fatalf("expected scopeA to see room:room_1")
	}
	if _, ok := hasNode(snapAudienceA, "task:wi_room_b_only"); ok {
		t.Fatalf("expected scopeA NOT to see task:wi_room_b_only")
	}
	if _, ok := hasNode(snapAudienceB, "task:wi_room_b_only"); !ok {
		t.Fatalf("expected scopeB to see task:wi_room_b_only")
	}
	if _, ok := hasNode(snapAudienceB, "room:room_1"); ok {
		t.Fatalf("expected scopeB NOT to see room:room_1")
	}
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_room_b_only", "in_progress", "", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(room B task): %v", err)
	}
	expectNextHint("R14-01 differing human audience task settlement", realtime.InvalidateOpsCanvas)

	// 5. [R14-03 Fixture 4] Archive then unarchive directly to `in_progress` (NOT `open`!)
	//    -> MUST emit `ops-canvas`.
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_archive", "resolved", "accepted", true); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(archive): %v", err)
	}
	expectNextHint("R14-03 work_item archive", realtime.InvalidateOpsCanvas)

	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_archive", "in_progress", "", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(unarchive directly to in_progress): %v", err)
	}
	expectNextHint("R14-03 work_item unarchive directly to in_progress", realtime.InvalidateOpsCanvas)

	if err := a.onOpsCanvasTaskSettled(ctx, "ten_1", "wi_archive", "waiting", ""); err != nil {
		t.Fatalf("onOpsCanvasTaskSettled: %v", err)
	}
	expectNextHint("task execution settlement conservative ops-canvas", realtime.InvalidateOpsCanvas)

	// 6. Approval-gated handoff wire creates NodeKindApproval + 2 edges -> `ops-canvas`.
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_handoff_src", "resolved", "completed", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(handoff approval): %v", err)
	}
	expectNextHint("handoff approval node + edges created", realtime.InvalidateOpsCanvas)

	snapAfterHandoff, err := a.opsCanvas.GetSnapshot(ctx, scopeAll)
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

	// 7. Queue dispatch succeeds (removing queued edge) -> `ops-canvas`.
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_queue_up", "resolved", "completed", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(queue dispatch): %v", err)
	}
	expectNextHint("queue dispatch removes queued edge", realtime.InvalidateOpsCanvas)
	if wakeCalls.Load() != 1 {
		t.Fatalf("expected queue wake callback count=1, got %d", wakeCalls.Load())
	}

	// 8. [R13-03 & R15-03] Persistent wake failure across 33 consecutive unrelated
	//    agent/routine ticks MUST invoke WakeCallback all 33 times while downgrading
	//    all 33 retries to `work-items`, then emit `ops-canvas` on recovery (#34)!
	if _, err := a.opsCanvas.CreateQueueAfter(ctx, scopeAll, opscanvas.CreateQueueAfterInput{
		OperationID:   "op-queue-fail-retry",
		WaitForNodeID: "task:wi_fail_up",
		QueuedNodeID:  "task:wi_fail_down",
	}); err != nil {
		t.Fatalf("CreateQueueAfter(fail retry): %v", err)
	}
	expectNextHint("CreateQueueAfter(fail retry)", realtime.InvalidateOpsCanvas)

	failWake.Store(true)
	if err := a.onOpsCanvasWorkItemSettled(ctx, "ten_1", "wi_fail_up", "resolved", "completed", false); err != nil {
		t.Fatalf("onOpsCanvasWorkItemSettled(wi_fail_up): %v", err)
	}
	expectNextHint("initial failed wake transition queued->ready", realtime.InvalidateOpsCanvas)

	wakesBeforeRetryBurst := wakeCalls.Load()
	for i := 0; i < 33; i += 1 {
		if i%2 == 0 {
			if err := a.onOpsCanvasAgentWorkSettled(ctx, "ten_1", "agent_1"); err != nil {
				t.Fatalf("onOpsCanvasAgentWorkSettled(R13-03 loop %d): %v", i, err)
			}
		} else {
			if err := a.onOpsCanvasRoutineRunSettled(ctx, "ten_1", "routine_1", "succeeded"); err != nil {
				t.Fatalf("onOpsCanvasRoutineRunSettled(R13-03 loop %d): %v", i, err)
			}
		}
		expectNextHint("R13-03 persistent failed wake retry stays work-items", realtime.InvalidateWorkItems)
	}
	if got := wakeCalls.Load() - wakesBeforeRetryBurst; got != 33 {
		t.Fatalf("R15-03 expected 33 wake retry attempts during 33-tick burst, got %d", got)
	}

	// Downstream recovers -> 34th wake succeeds & removes queued edge -> `ops-canvas`!
	failWake.Store(false)
	if err := a.onOpsCanvasAgentWorkSettled(ctx, "ten_1", "agent_1"); err != nil {
		t.Fatalf("onOpsCanvasAgentWorkSettled(R13-03 wake recovery): %v", err)
	}
	expectNextHint("R13-03 recovered wake removes queued edge", realtime.InvalidateOpsCanvas)
	if got := wakeCalls.Load() - wakesBeforeRetryBurst; got != 34 {
		t.Fatalf("R15-03 expected 34th wake attempt on recovery, got %d", got)
	}

	// 9. [R13-02] Canceled request ctx MUST flush captured committed notifications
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

	// 10. Direct layout save emits layout-critical `ops-canvas` with pure ID="ten_1".
	if _, err := a.opsCanvas.SaveLayout(ctx, scopeAll, opscanvas.Layout{
		Version:  1,
		ViewMode: opscanvas.ViewModeTopology,
		Nodes: map[string]opscanvas.NodeGeometry{
			"room:room_1": {X: 120, Y: 140, Width: 300, Height: 144},
		},
	}); err != nil {
		t.Fatalf("SaveLayout: %v", err)
	}
	expectNextHint("SaveLayout", realtime.InvalidateOpsCanvas)

	// 11. Status (`work-items`) and layout (`ops-canvas`) hints remain distinct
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
