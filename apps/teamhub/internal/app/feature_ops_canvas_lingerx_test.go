package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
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

// TestOpsCanvasLayoutConditionalPutOptimisticConcurrencyAndRace proves [P2-01]:
//  1. GET /snapshot emits a strong CORS-exposed ETag concurrency token.
//  2. Matching expectedConcurrencyToken in JSON body saves layout (200 OK) and rotates ETag.
//  3. Pure work-item status ticks (in_progress -> waiting) on already-visible nodes keep ETag
//     identical so conditional PUT with the original token still succeeds (200 OK).
//  4. Concurrent remote layout change (width 440 -> 580) causes stale token PUTs (both JSON body
//     expectedConcurrencyToken and If-Match header) to fail 409 OPS_CANVAS_LAYOUT_CONFLICT with
//     fresh ETag while leaving width 580 untouched.
//  5. Late task re-entry (aged-out >30m task with saved geometry (140, 90) & grp_saved reappearing)
//     causes stale pre-reentry token PUT to fail 409 and preserves saved (140, 90) & grp_saved.
//  6. Omitted token preserves backward-compatible unconditional 200 OK save.
//  7. Concurrent conditional PUT goroutines sharing a starting token serialize cleanly under -race:
//     exactly 1 succeeds (200 OK) and competitors receive 409 Conflict.
func TestOpsCanvasLayoutConditionalPutOptimisticConcurrencyAndRace(t *testing.T) {
	t.Parallel()

	baseTime := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)
	var curNowUnix atomic.Int64
	curNowUnix.Store(baseTime.Unix())
	nowFn := func() time.Time { return time.Unix(curNowUnix.Load(), 0).UTC() }

	reader := &audienceScopedOpsCanvasReader{
		byActor: map[string]opscanvas.RawState{
			"ten_occ": {
				Rooms: []opscanvas.RoomRecord{
					{ID: "room_1", Name: "Ops Room", UpdatedAt: baseTime},
				},
				Tasks: []opscanvas.TaskRecord{
					{
						ID:           "t_live",
						Title:        "Visible Task",
						OriginRoomID: "room_1",
						State:        "in_progress",
						UpdatedAt:    baseTime,
					},
					{
						ID:           "t_reopened",
						Title:        "Aged Out Task",
						OriginRoomID: "room_1",
						State:        "resolved",
						UpdatedAt:    baseTime.Add(-45 * time.Minute),
					},
				},
			},
		},
		done: map[string]bool{},
	}

	dataRoot := t.TempDir()
	a := &App{
		logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		broker: realtime.NewBroker(32),
	}
	baseSvc := opscanvas.New(opscanvas.Config{
		Reader:         reader,
		DataRoot:       dataRoot,
		EventPublisher: a.publishOpsCanvasInvalidation,
		Logger:         a.logger,
		Now:            nowFn,
	})
	a.opsCanvas = baseSvc
	a.attachOpsCanvasTracker(dataRoot, nowFn)

	session := localAiTestSessionFor("acc_occ", "human_occ", "ten_occ")
	params := gin.Params{{Key: "tenantId", Value: "ten_occ"}}

	doGet := func() (int, string, map[string]any) {
		c, rec := opsCanvasTestContext(http.MethodGet, "/v0/tenants/ten_occ/ops-canvas/snapshot", nil, params, session)
		a.getOpsCanvasSnapshot(c)
		var decoded map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &decoded)
		return rec.Code, rec.Header().Get("ETag"), decoded
	}

	doPutWithHeaders := func(target *App, body map[string]any, ifMatchValues []string, setIfMatch bool) (int, string, map[string]any) {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal put body: %v", err)
		}
		c, rec := opsCanvasTestContext(http.MethodPut, "/v0/tenants/ten_occ/ops-canvas/layout", raw, params, session)
		if setIfMatch {
			c.Request.Header["If-Match"] = append([]string(nil), ifMatchValues...)
		}
		target.putOpsCanvasLayout(c)
		var decoded map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &decoded)
		return rec.Code, rec.Header().Get("ETag"), decoded
	}

	doPut := func(body map[string]any, ifMatch string) (int, string, map[string]any) {
		if ifMatch != "" {
			return doPutWithHeaders(a, body, []string{ifMatch}, true)
		}
		return doPutWithHeaders(a, body, nil, false)
	}

	extractDigest := func(etag string) string {
		d, weak, invalid := parseOpsCanvasIfMatchHeader([]string{etag}, true)
		if weak || invalid || d == "" {
			t.Fatalf("expected strong 64-hex ETag, got %q (weak=%t invalid=%t)", etag, weak, invalid)
		}
		return d
	}

	// Seed initial layout including saved geometry for aged-out t_reopened + grp_saved + grp_zone(width 440).
	code, etag0, _ := doGet()
	if code != http.StatusOK || etag0 == "" {
		t.Fatalf("initial GET expected 200 + ETag, got status=%d etag=%q", code, etag0)
	}
	tok0 := extractDigest(etag0)

	initialBody := map[string]any{
		"version":                  1,
		"viewMode":                 "topology",
		"expectedConcurrencyToken": tok0,
		"nodes": map[string]any{
			"task:t_live":     map[string]any{"x": 100, "y": 80, "width": 300, "height": 144},
			"task:t_reopened": map[string]any{"x": 140, "y": 90, "width": 300, "height": 144},
		},
		"groups": []any{
			map[string]any{"id": "grp_zone", "label": "Zone", "x": 40, "y": 40, "width": 440, "height": 260, "nodeIds": []string{"room:room_1"}},
			map[string]any{"id": "grp_saved", "label": "Saved", "x": 80, "y": 40, "width": 360, "height": 260, "nodeIds": []string{"task:t_reopened"}},
		},
	}
	code, etag1, _ := doPut(initialBody, "")
	if code != http.StatusOK || etag1 == "" || etag1 == etag0 {
		t.Fatalf("matching conditional PUT expected 200 + rotated ETag, got status=%d etag1=%q etag0=%q", code, etag1, etag0)
	}
	// [P2-02] Verify post-save ETag matches a follow-up GET ETag byte-for-byte!
	_, etag1Get, _ := doGet()
	if etag1 != etag1Get {
		t.Fatalf("PUT 200 ETag MUST equal follow-up GET ETag: put=%q get=%q", etag1, etag1Get)
	}
	tok1 := extractDigest(etag1)

	// [P2-01] Strict presence-aware precondition parsing & strong ETag comparison:
	// NEVER degrade supplied malformed/empty/null/weak/wildcard/list preconditions into unconditional writes!
	baseValidLayout := map[string]any{
		"version":  1,
		"viewMode": "topology",
		"nodes": map[string]any{
			"task:t_live": map[string]any{"x": 777, "y": 80, "width": 300, "height": 144},
		},
		"groups": initialBody["groups"],
	}
	bad400Cases := []struct {
		name          string
		bodyPatch     map[string]any
		ifMatchValues []string
		setIfMatch    bool
	}{
		{name: "empty If-Match", ifMatchValues: []string{""}, setIfMatch: true},
		{name: "malformed W/", ifMatchValues: []string{"W/"}, setIfMatch: true},
		{name: "malformed weak W/\"a b\" with whitespace", ifMatchValues: []string{`W/"a b"`}, setIfMatch: true},
		{name: "malformed weak W/ non-hex", ifMatchValues: []string{`W/"not-a-64-hex-digest"`}, setIfMatch: true},
		{
			name:          "weak If-Match digest A vs JSON digest B disagreement takes precedence over 412",
			bodyPatch:     map[string]any{"expectedConcurrencyToken": tok0},
			ifMatchValues: []string{"W/" + etag1},
			setIfMatch:    true,
		},
		{name: "wildcard *", ifMatchValues: []string{"*"}, setIfMatch: true},
		{name: "ETag list", ifMatchValues: []string{etag1 + ", " + etag0}, setIfMatch: true},
		{name: "multiple If-Match headers", ifMatchValues: []string{etag1, etag1}, setIfMatch: true},
		{name: "unquoted digest If-Match", ifMatchValues: []string{tok1}, setIfMatch: true},
		{name: "empty JSON token", bodyPatch: map[string]any{"expectedConcurrencyToken": ""}},
		{name: "null JSON token", bodyPatch: map[string]any{"expectedConcurrencyToken": nil}},
		{name: "numeric JSON token", bodyPatch: map[string]any{"expectedConcurrencyToken": 123}},
		{name: "non-hex JSON token", bodyPatch: map[string]any{"expectedConcurrencyToken": "not-a-64-hex-digest"}},
		{name: "[R20 P3-01] knownNodeIds with null element", bodyPatch: map[string]any{"knownNodeIds": []any{nil}}},
		{name: "[R20 P3-01] knownGroupIds with null element", bodyPatch: map[string]any{"knownGroupIds": []any{nil}}},
		{name: "[R20 P3-01] knownNodeIds with numeric element", bodyPatch: map[string]any{"knownNodeIds": []any{123}}},
		{name: "[R20 P3-01] knownGroupIds with object element", bodyPatch: map[string]any{"knownGroupIds": []any{map[string]any{"id": "g1"}}}},
		{
			name:          "[R21 P3-1] weak If-Match + knownNodeIds with null element must return 400 before 412",
			ifMatchValues: []string{"W/" + etag1},
			setIfMatch:    true,
			bodyPatch:     map[string]any{"knownNodeIds": []any{nil}},
		},
		{
			name:          "[R21 P3-1] weak If-Match + knownGroupIds with blank element must return 400 before 412",
			ifMatchValues: []string{"W/" + etag1},
			setIfMatch:    true,
			bodyPatch:     map[string]any{"knownGroupIds": []any{"   "}},
		},
	}
	for _, tc := range bad400Cases {
		body := make(map[string]any, len(baseValidLayout)+1)
		for k, v := range baseValidLayout {
			body[k] = v
		}
		for k, v := range tc.bodyPatch {
			body[k] = v
		}
		st, _, resp := doPutWithHeaders(a, body, tc.ifMatchValues, tc.setIfMatch)
		errObj, _ := resp["error"].(map[string]any)
		if st != http.StatusBadRequest || errObj["code"] != "OPS_CANVAS_INVALID_PRECONDITION" {
			t.Fatalf("[P2-1] %s expected 400 OPS_CANVAS_INVALID_PRECONDITION, got status=%d resp=%+v", tc.name, st, resp)
		}
	}
	// Syntactically valid weak validator W/"<matching>" (both alone and paired with matching JSON token)
	// MUST be rejected with 412 OPS_CANVAS_PRECONDITION_FAILED + fresh strong ETag!
	stWeak, weakRespETag, weakResp := doPutWithHeaders(a, baseValidLayout, []string{"W/" + etag1}, true)
	weakErrObj, _ := weakResp["error"].(map[string]any)
	if stWeak != http.StatusPreconditionFailed || weakErrObj["code"] != "OPS_CANVAS_PRECONDITION_FAILED" || weakRespETag != etag1 {
		t.Fatalf("[P2-1] weak If-Match expected 412 OPS_CANVAS_PRECONDITION_FAILED + fresh ETag %q, got status=%d etag=%q resp=%+v",
			etag1, stWeak, weakRespETag, weakResp)
	}
	matchingWeakBody := make(map[string]any, len(baseValidLayout)+1)
	for k, v := range baseValidLayout {
		matchingWeakBody[k] = v
	}
	matchingWeakBody["expectedConcurrencyToken"] = tok1
	stWeakDual, weakDualETag, weakDualResp := doPutWithHeaders(a, matchingWeakBody, []string{"W/" + etag1}, true)
	weakDualErrObj, _ := weakDualResp["error"].(map[string]any)
	if stWeakDual != http.StatusPreconditionFailed || weakDualErrObj["code"] != "OPS_CANVAS_PRECONDITION_FAILED" || weakDualETag != etag1 {
		t.Fatalf("[P2-1] matching weak If-Match + matching JSON token expected 412 + fresh ETag %q, got status=%d etag=%q resp=%+v",
			etag1, stWeakDual, weakDualETag, weakDualResp)
	}
	// [R20 P3-05] Direct HTTP 413 OPS_CANVAS_PAYLOAD_TOO_LARGE regression on oversized layout payload!
	oversizedNodes := make(map[string]any, 4096)
	for i := 0; i < 4096; i++ {
		key := fmt.Sprintf("task:oversized_node_payload_padding_%06d_%s", i, strings.Repeat("x", 96))
		oversizedNodes[key] = map[string]any{"x": 10, "y": 20, "width": 300, "height": 144}
	}
	st413, _, resp413 := doPutWithHeaders(a, map[string]any{
		"version":  1,
		"viewMode": "topology",
		"nodes":    oversizedNodes,
	}, nil, false)
	err413Obj, _ := resp413["error"].(map[string]any)
	if st413 != http.StatusRequestEntityTooLarge || err413Obj["code"] != "OPS_CANVAS_PAYLOAD_TOO_LARGE" {
		t.Fatalf("[R20 P3-05] oversized layout PUT expected 413 OPS_CANVAS_PAYLOAD_TOO_LARGE, got status=%d resp=%+v", st413, resp413)
	}

	// Verify none of the rejected preconditions overwrote x=100!
	snapAfterBad, err := a.opsCanvas.GetSnapshot(context.Background(), opscanvas.Scope{TenantID: "ten_occ", AccountID: "acc_occ", HumanActorID: "human_occ"})
	if err != nil || snapAfterBad.Layout.Nodes["task:t_live"].X != 100 {
		t.Fatalf("[P2-01] rejected precondition mutated persisted layout: err=%v geom=%+v", err, snapAfterBad.Layout.Nodes["task:t_live"])
	}

	// 2. Pure status tick on already-visible t_live MUST keep ETag identical & allow PUT with tok1!
	reader.mu.Lock()
	rawState := reader.byActor["ten_occ"]
	rawState.Tasks[0].State = "waiting"
	rawState.Tasks[0].UpdatedAt = baseTime.Add(5 * time.Second)
	reader.byActor["ten_occ"] = rawState
	reader.mu.Unlock()

	_, etagAfterTick, _ := doGet()
	if etagAfterTick != etag1 {
		t.Fatalf("pure status tick must not change concurrency ETag: before=%q after=%q", etag1, etagAfterTick)
	}
	tickPutBody := map[string]any{
		"version":                  1,
		"viewMode":                 "topology",
		"expectedConcurrencyToken": tok1,
		"nodes": map[string]any{
			"task:t_live":     map[string]any{"x": 200, "y": 80, "width": 300, "height": 144},
			"task:t_reopened": map[string]any{"x": 140, "y": 90, "width": 300, "height": 144},
		},
		"groups": initialBody["groups"],
	}
	code, etag2, _ := doPut(tickPutBody, "")
	if code != http.StatusOK || etag2 == "" {
		t.Fatalf("conditional PUT after pure status tick expected 200, got status=%d etag=%q", code, etag2)
	}
	tok2 := extractDigest(etag2)

	// 3. Remote client updates grp_zone width 440 -> 580; stale tok2 PUT MUST fail 409 & preserve 580!
	remoteBody := map[string]any{
		"version":                  1,
		"viewMode":                 "topology",
		"expectedConcurrencyToken": tok2,
		"nodes":                    tickPutBody["nodes"],
		"groups": []any{
			map[string]any{"id": "grp_zone", "label": "Zone", "x": 40, "y": 40, "width": 580, "height": 260, "nodeIds": []string{"room:room_1"}},
			map[string]any{"id": "grp_saved", "label": "Saved", "x": 80, "y": 40, "width": 360, "height": 260, "nodeIds": []string{"task:t_reopened"}},
		},
	}
	code, etag580, _ := doPut(remoteBody, "")
	if code != http.StatusOK || etag580 == "" {
		t.Fatalf("remote 580 PUT expected 200, got status=%d", code)
	}

	staleBody := map[string]any{
		"version":                  1,
		"viewMode":                 "topology",
		"expectedConcurrencyToken": tok2,
		"nodes": map[string]any{
			"task:t_live": map[string]any{"x": 950, "y": 80, "width": 300, "height": 144},
		},
		"groups": []any{
			map[string]any{"id": "grp_zone", "label": "Zone", "x": 40, "y": 40, "width": 440, "height": 260, "nodeIds": []string{"room:room_1"}},
		},
	}
	code, conflictETag, conflictResp := doPut(staleBody, "")
	if code != http.StatusConflict {
		t.Fatalf("stale tok2 JSON-body PUT expected 409 Conflict, got %d body=%+v", code, conflictResp)
	}
	if conflictETag != etag580 {
		t.Fatalf("409 response ETag mismatch: got %q want %q", conflictETag, etag580)
	}
	errObj, _ := conflictResp["error"].(map[string]any)
	if errObj["code"] != "OPS_CANVAS_LAYOUT_CONFLICT" {
		t.Fatalf("409 response error code mismatch: got %+v", conflictResp)
	}

	// Same stale token via If-Match header also returns 409 Conflict!
	delete(staleBody, "expectedConcurrencyToken")
	code, conflictHeaderETag, _ := doPut(staleBody, etag2)
	if code != http.StatusConflict || conflictHeaderETag != etag580 {
		t.Fatalf("stale If-Match PUT expected 409 + fresh ETag, got status=%d etag=%q", code, conflictHeaderETag)
	}

	// Mismatched If-Match vs expectedConcurrencyToken returns 400 OPS_CANVAS_INVALID_PRECONDITION!
	staleBody["expectedConcurrencyToken"] = tok2
	code, _, mismatchResp := doPut(staleBody, etag580)
	mismatchErrObj, _ := mismatchResp["error"].(map[string]any)
	if code != http.StatusBadRequest || mismatchErrObj["code"] != "OPS_CANVAS_INVALID_PRECONDITION" {
		t.Fatalf("mismatched If-Match vs body token expected 400 OPS_CANVAS_INVALID_PRECONDITION, got %d resp=%+v", code, mismatchResp)
	}

	// Confirm remote width 580 and grp_saved were NEVER overwritten!
	snapAfter409, err := a.opsCanvas.GetSnapshot(context.Background(), opscanvas.Scope{TenantID: "ten_occ", AccountID: "acc_occ", HumanActorID: "human_occ"})
	if err != nil {
		t.Fatalf("GetSnapshot after 409: %v", err)
	}
	var gotZoneWidth float64
	for _, g := range snapAfter409.Layout.Groups {
		if g.ID == "grp_zone" {
			gotZoneWidth = g.Width
		}
	}
	if gotZoneWidth != 580 {
		t.Fatalf("409 stale PUT overwrote remote grp_zone width: got %v want 580", gotZoneWidth)
	}

	// 4. [P2-2 & P2-3] Late task re-entry with knownNodeIds non-destructive preservation:
	//    t_reopened reopens while a client that only knew [room:room_1, task:t_live] saves task:t_live x=999.
	//    Because persisted-layout CAS is pure layout + non-destructive unseen preservation, the save commits
	//    x=999 while atomically preserving task:t_reopened (140, 90) AND grp_saved [task:t_reopened] on disk,
	//    and returns exact post-save ETag == follow-up GET ETag!
	tok580 := extractDigest(etag580)
	reader.mu.Lock()
	rawState = reader.byActor["ten_occ"]
	rawState.Tasks[1].State = "in_progress"
	rawState.Tasks[1].UpdatedAt = baseTime.Add(1 * time.Minute)
	reader.byActor["ten_occ"] = rawState
	reader.mu.Unlock()

	reentryBody := map[string]any{
		"version":                  1,
		"viewMode":                 "topology",
		"expectedConcurrencyToken": tok580,
		"knownNodeIds":             []string{"room:room_1", "task:t_live"},
		"knownGroupIds":            []string{"grp_zone", "grp_saved"},
		"nodes": map[string]any{
			"task:t_live": map[string]any{"x": 999, "y": 80, "width": 300, "height": 144},
		},
		"groups": []any{
			map[string]any{"id": "grp_zone", "label": "Zone", "x": 40, "y": 40, "width": 580, "height": 260, "nodeIds": []string{"room:room_1"}},
			map[string]any{"id": "grp_saved", "label": "Saved", "x": 80, "y": 40, "width": 360, "height": 260, "nodeIds": []string{}},
		},
	}
	code, reentrySavedETag, _ := doPut(reentryBody, "")
	if code != http.StatusOK || reentrySavedETag == "" {
		t.Fatalf("[P2-2] mid-flight re-entry PUT with knownNodeIds expected 200 + ETag, got status=%d etag=%q", code, reentrySavedETag)
	}
	_, etagAfterReentryGet, _ := doGet()
	if reentrySavedETag != etagAfterReentryGet {
		t.Fatalf("[P2-3] re-entry PUT 200 ETag != follow-up GET ETag: put=%q get=%q", reentrySavedETag, etagAfterReentryGet)
	}
	snapAfterReentry, err := a.opsCanvas.GetSnapshot(context.Background(), opscanvas.Scope{TenantID: "ten_occ", AccountID: "acc_occ", HumanActorID: "human_occ"})
	if err != nil {
		t.Fatalf("GetSnapshot after re-entry save: %v", err)
	}
	if snapAfterReentry.Layout.Nodes["task:t_live"].X != 999 {
		t.Fatalf("expected caller edit task:t_live x=999 to persist, got %+v", snapAfterReentry.Layout.Nodes["task:t_live"])
	}
	savedReopenedGeom, ok := snapAfterReentry.Layout.Nodes["task:t_reopened"]
	if !ok || savedReopenedGeom.X != 140 || savedReopenedGeom.Y != 90 {
		t.Fatalf("[P2-2] re-entry save lost preserved task:t_reopened geometry: %+v", savedReopenedGeom)
	}
	var savedGroup *opscanvas.GroupGeometry
	for i := range snapAfterReentry.Layout.Groups {
		if snapAfterReentry.Layout.Groups[i].ID == "grp_saved" {
			savedGroup = &snapAfterReentry.Layout.Groups[i]
		}
	}
	if savedGroup == nil || len(savedGroup.NodeIDs) != 1 || savedGroup.NodeIDs[0] != "task:t_reopened" {
		t.Fatalf("[P2-2] re-entry save lost exact preserved grp_saved member IDs [task:t_reopened]: %+v", savedGroup)
	}

	// 5. Omitted token (no expectedConcurrencyToken and no If-Match) stays backward-compatible 200 OK!
	uncondBody := map[string]any{
		"version":  1,
		"viewMode": "topology",
		"nodes": map[string]any{
			"task:t_live":     map[string]any{"x": 250, "y": 80, "width": 300, "height": 144},
			"task:t_reopened": map[string]any{"x": 140, "y": 90, "width": 300, "height": 144},
		},
		"groups": remoteBody["groups"],
	}
	code, etagUncond, _ := doPut(uncondBody, "")
	if code != http.StatusOK || etagUncond == "" {
		t.Fatalf("backward-compatible unconditional PUT expected 200 + ETag, got status=%d etag=%q", code, etagUncond)
	}

	// 6. [P2-02 & P3-03] Two SEPARATE *App instances sharing the same dataRoot & reader:
	//    concurrent multi-goroutine conditional PUTs sharing the same starting token serialize
	//    via the shared storage file lock -> exact 1 succeeds (200 OK with exact post-save ETag
	//    matching a subsequent GET!) and exact 1 receives 409 Conflict with fresh ETag!
	appB := &App{
		logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		broker: realtime.NewBroker(32),
	}
	appB.opsCanvas = opscanvas.New(opscanvas.Config{
		Reader:         reader,
		DataRoot:       dataRoot,
		EventPublisher: appB.publishOpsCanvasInvalidation,
		Logger:         appB.logger,
		Now:            nowFn,
	})
	appB.attachOpsCanvasTracker(dataRoot, nowFn)

	sharedTok := extractDigest(etagUncond)
	var okCount atomic.Int32
	var conflictCount atomic.Int32
	var winningETag atomic.Value
	var conflictSeenETag atomic.Value
	var wg sync.WaitGroup
	contenders := []struct {
		app *App
		x   int
	}{
		{app: a, x: 310},
		{app: appB, x: 420},
	}
	for _, contender := range contenders {
		targetApp := contender.app
		targetX := contender.x
		wg.Add(1)
		go func() {
			defer wg.Done()
			raceBody := map[string]any{
				"version":                  1,
				"viewMode":                 "topology",
				"expectedConcurrencyToken": sharedTok,
				"nodes": map[string]any{
					"task:t_live":     map[string]any{"x": targetX, "y": 80, "width": 300, "height": 144},
					"task:t_reopened": map[string]any{"x": 140, "y": 90, "width": 300, "height": 144},
				},
				"groups": remoteBody["groups"],
			}
			st, respETag, _ := doPutWithHeaders(targetApp, raceBody, nil, false)
			switch st {
			case http.StatusOK:
				okCount.Add(1)
				winningETag.Store(respETag)
			case http.StatusConflict:
				conflictCount.Add(1)
				conflictSeenETag.Store(respETag)
			default:
				t.Errorf("two-App concurrent conditional PUT unexpected status %d", st)
			}
		}()
	}
	wg.Wait()
	if okCount.Load() != 1 || conflictCount.Load() != 1 {
		t.Fatalf("two-App concurrent conditional PUT expected 1x200 + 1x409, got ok=%d conflict=%d",
			okCount.Load(), conflictCount.Load())
	}
	_, liveETagAfterTwoApp, _ := doGet()
	if winningETag.Load().(string) != liveETagAfterTwoApp {
		t.Fatalf("two-App winner ETag != follow-up GET ETag: win=%q live=%q", winningETag.Load(), liveETagAfterTwoApp)
	}
	if conflictSeenETag.Load().(string) != liveETagAfterTwoApp {
		t.Fatalf("two-App 409 ETag != follow-up GET ETag: conflict=%q live=%q", conflictSeenETag.Load(), liveETagAfterTwoApp)
	}
}
