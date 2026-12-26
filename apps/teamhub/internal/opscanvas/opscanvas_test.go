package opscanvas

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeReader struct {
	mu          sync.RWMutex
	rawByTenant map[string]RawState
	doneNodes   map[string]map[string]bool
}

func newFakeReader() *fakeReader {
	return &fakeReader{
		rawByTenant: make(map[string]RawState),
		doneNodes:   make(map[string]map[string]bool),
	}
}

func (f *fakeReader) setRaw(tenantID string, raw RawState) {
	f.mu.Lock()
	f.rawByTenant[tenantID] = raw
	f.mu.Unlock()
}

func (f *fakeReader) setDone(tenantID, nodeID string, done bool) {
	f.mu.Lock()
	if f.doneNodes[tenantID] == nil {
		f.doneNodes[tenantID] = make(map[string]bool)
	}
	f.doneNodes[tenantID][nodeID] = done
	f.mu.Unlock()
}

func (f *fakeReader) LoadRawState(_ context.Context, scope Scope, _ time.Time) (RawState, error) {
	f.mu.RLock()
	defer f.mu.RUnlock()
	return f.rawByTenant[scope.TenantID], nil
}

func (f *fakeReader) NodeSucceeded(_ context.Context, tenantID, nodeID string) (bool, error) {
	f.mu.RLock()
	defer f.mu.RUnlock()
	return f.doneNodes[tenantID][nodeID], nil
}

func TestSnapshotProjectionAndHonestEmptyConflicts(t *testing.T) {
	now := time.Date(2026, 12, 26, 9, 0, 0, 0, time.UTC)
	reader := newFakeReader()
	reader.setRaw("ten_1", RawState{
		Rooms: []RoomRecord{
			{
				ID:             "room_main",
				Name:           "Release War Room",
				ActiveRunCount: 1,
				ActiveRunID:    "th_run_01",
				ActiveRunTitle: "Verify deploy checks",
				UpdatedAt:      now.Add(-2 * time.Minute),
			},
			{
				ID:               "room_side_1",
				Name:             "Hotfix Side Chat",
				SideChatOfRoomID: "room_main",
				SideChatKind:     "standard",
				UpdatedAt:        now.Add(-1 * time.Minute),
			},
		},
		Agents: []AgentRecord{
			{
				ActorID:          "agent_1",
				DisplayName:      "Builder Alpha",
				ComputerID:       "comp_1",
				WorkspaceGrantID: "ws_1",
				WorkspacePath:    "/workspace/linger",
				ActiveRunID:      "th_run_01",
				ActiveRunRoomID:  "room_main",
				ActiveRunTaskID:  "task_1",
				ActiveRunStatus:  "running",
				ActiveRunTitle:   "Implement track B1",
				UpdatedAt:        now,
			},
			{
				ActorID:          "agent_2",
				DisplayName:      "Reviewer Beta",
				ComputerID:       "comp_1",
				WorkspaceGrantID: "ws_1",
				WorkspacePath:    "/workspace/linger",
				ActiveRunStatus:  "succeeded",
				UpdatedAt:        now.Add(-5 * time.Minute),
			},
		},
		Tasks: []TaskRecord{
			{
				ID:               "task_1",
				Number:           101,
				Title:            "Build Ops Canvas API",
				State:            "in_progress",
				OriginRoomID:     "room_main",
				AssigneeActorIDs: []string{"agent_1"},
				ActiveRunID:      "th_run_01",
				ActiveRunStatus:  "running",
				WorktreeEnabled:  true,
				WorktreeRef:      "wt-track-b1",
				BranchRef:        "oldwinter/lx-ops-canvas-b1",
				UpdatedAt:        now,
			},
			{
				ID:               "task_2",
				Number:           102,
				Title:            "Review release notes",
				State:            "waiting",
				OriginRoomID:     "room_main",
				AssigneeActorIDs: []string{"agent_2"},
				UpdatedAt:        now.Add(-3 * time.Minute),
			},
		},
		Approvals: []ApprovalRecord{
			{
				DecisionID: "dec_1",
				Title:      "Approve staging deploy",
				Summary:    "Confirm rollout to staging cluster",
				RoomID:     "room_main",
				TaskID:     "task_2",
				AgentID:    "agent_2",
				CreatedAt:  now.Add(-30 * time.Second),
			},
		},
		Automations: []AutomationRecord{
			{
				ID:              "routine_1",
				Name:            "Nightly CI Digest",
				RoomID:          "room_main",
				Enabled:         true,
				CadenceKind:     "daily",
				MentionAgentID:  "agent_1",
				ResultsToMode:   "room",
				ResultsToTarget: "room_main",
				LatestRunStatus: "succeeded",
				UpdatedAt:       now.Add(-10 * time.Minute),
			},
		},
	})

	svc := New(Config{
		Reader:   reader,
		DataRoot: t.TempDir(),
		Now:      func() time.Time { return now },
	})
	scope := Scope{AccountID: "acc_1", TenantID: "ten_1", HumanActorID: "human_1"}
	snap, err := svc.GetSnapshot(context.Background(), scope)
	if err != nil {
		t.Fatalf("GetSnapshot: %v", err)
	}

	if snap.Revision == "" || !strings.HasPrefix(snap.Revision, "rev_") {
		t.Fatalf("unexpected revision: %q", snap.Revision)
	}
	// Honest Conflict Radar: agent_1 & task_1 are the SAME execution; agent_2 & task_2 are NOT active.
	if snap.Conflicts == nil || len(snap.Conflicts) != 0 {
		t.Fatalf("expected honest empty conflicts [], got %+v", snap.Conflicts)
	}
	if len(snap.Nodes) != 8 {
		t.Fatalf("nodes count = %d, want 8 (1 room, 1 side_chat, 2 agents, 2 tasks, 1 automation, 1 approval)", len(snap.Nodes))
	}

	byID := make(map[string]Node, len(snap.Nodes))
	kinds := make(map[NodeKind]int)
	for _, n := range snap.Nodes {
		byID[n.ID] = n
		kinds[n.Kind]++
		if n.BlockedBy == nil {
			t.Fatalf("node %s has nil BlockedBy", n.ID)
		}
		if n.Triggers == nil {
			t.Fatalf("node %s has nil Triggers", n.ID)
		}
	}
	for _, k := range []NodeKind{NodeKindRoom, NodeKindSideChat, NodeKindAgent, NodeKindTask, NodeKindAutomation, NodeKindApproval} {
		if kinds[k] == 0 {
			t.Fatalf("missing node kind %q in snapshot", k)
		}
	}
	if byID[TaskNodeID("task_1")].Status != NodeStatusWorking {
		t.Fatalf("task_1 status = %q, want working", byID[TaskNodeID("task_1")].Status)
	}
	if byID[TaskNodeID("task_2")].Status != NodeStatusNeedsYou {
		t.Fatalf("task_2 status = %q, want needs_you (blocked by approval dec_1)", byID[TaskNodeID("task_2")].Status)
	}
	if !slices.Contains(byID[TaskNodeID("task_2")].BlockedBy, ApprovalNodeID("dec_1")) {
		t.Fatalf("task_2 blockedBy = %v, want %s", byID[TaskNodeID("task_2")].BlockedBy, ApprovalNodeID("dec_1"))
	}
	autoNode := byID[AutomationNodeID("routine_1")]
	if len(autoNode.Triggers) != 1 || autoNode.Triggers[0].Source != "schedule:daily" || autoNode.Triggers[0].TargetRoomID != "room_main" || autoNode.Triggers[0].TargetAgentID != "agent_1" {
		t.Fatalf("unexpected automation triggers: %+v", autoNode.Triggers)
	}
}

func TestConflictRadarDetectsRealOverlapsOnly(t *testing.T) {
	// 1. Isolated distinct worktrees on same workspace grant => ZERO conflicts.
	isolated := DetectConflicts([]OccupancySignal{
		{
			NodeID:           "task:t1",
			NodeKind:         NodeKindTask,
			Active:           true,
			TaskID:           "t1",
			AgentID:          "a1",
			ComputerID:       "comp_1",
			WorkspaceGrantID: "ws_1",
			WorkspacePath:    "/repo",
			WorktreeIsolated: true,
			WorktreeRef:      "wt-1",
			BranchRef:        "feat/branch-1",
		},
		{
			NodeID:           "task:t2",
			NodeKind:         NodeKindTask,
			Active:           true,
			TaskID:           "t2",
			AgentID:          "a2",
			ComputerID:       "comp_1",
			WorkspaceGrantID: "ws_1",
			WorkspacePath:    "/repo",
			WorktreeIsolated: true,
			WorktreeRef:      "wt-2",
			BranchRef:        "feat/branch-2",
		},
	})
	if len(isolated) != 0 {
		t.Fatalf("isolated distinct worktrees must produce 0 conflicts, got %+v", isolated)
	}

	// 2. Real workspace path overlap (ancestor/descendant), shared worktree, shared branch, and explicit lock.
	detected := DetectConflicts([]OccupancySignal{
		{
			NodeID:           "task:t1",
			NodeKind:         NodeKindTask,
			Active:           true,
			TaskID:           "t1",
			AgentID:          "a1",
			ComputerID:       "comp_1",
			WorkspaceGrantID: "ws_1",
			WorkspacePath:    "/repo/linger",
			WorktreeRef:      "wt-shared",
			BranchRef:        "main",
			ResourceLocks:    []string{"lock-deploy-prod"},
		},
		{
			NodeID:           "task:t2",
			NodeKind:         NodeKindTask,
			Active:           true,
			TaskID:           "t2",
			AgentID:          "a2",
			ComputerID:       "comp_1",
			WorkspaceGrantID: "ws_1",
			WorkspacePath:    "/repo/linger/apps/teamhub",
			WorktreeRef:      "wt-shared",
			BranchRef:        "main",
			ResourceLocks:    []string{"lock-deploy-prod"},
		},
		{
			// Inactive node sharing everything must NOT produce any conflict.
			NodeID:           "task:t3",
			NodeKind:         NodeKindTask,
			Active:           false,
			TaskID:           "t3",
			AgentID:          "a3",
			ComputerID:       "comp_1",
			WorkspaceGrantID: "ws_1",
			WorkspacePath:    "/repo/linger",
			WorktreeRef:      "wt-shared",
			BranchRef:        "main",
			ResourceLocks:    []string{"lock-deploy-prod"},
		},
	})

	reasons := make(map[ConflictReasonKind]Conflict)
	for _, c := range detected {
		if c.NodeA != "task:t1" || c.NodeB != "task:t2" {
			t.Fatalf("unexpected conflict pair: %+v", c)
		}
		reasons[c.ReasonKind] = c
	}
	for _, want := range []ConflictReasonKind{
		ConflictReasonWorkspaceOverlap,
		ConflictReasonWorktreeOverlap,
		ConflictReasonBranchOverlap,
		ConflictReasonResourceLock,
	} {
		c, ok := reasons[want]
		if !ok {
			t.Fatalf("missing expected conflict reason %q; got %+v", want, detected)
		}
		if c.ConflictID == "" || c.ResourceKey == "" {
			t.Fatalf("conflict %q missing id or resourceKey: %+v", want, c)
		}
	}
	if reasons[ConflictReasonBranchOverlap].Severity != ConflictSeverityCritical {
		t.Fatalf("branch overlap severity = %q, want critical", reasons[ConflictReasonBranchOverlap].Severity)
	}
	if reasons[ConflictReasonWorkspaceOverlap].Severity != ConflictSeverityWarning {
		t.Fatalf("workspace overlap severity = %q, want warning", reasons[ConflictReasonWorkspaceOverlap].Severity)
	}
}

func TestQueueAfterIdempotencyCycleGuardWakeOnceAndCancel(t *testing.T) {
	now := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	reader := newFakeReader()
	reader.setRaw("ten_1", RawState{
		Tasks: []TaskRecord{
			{ID: "a", Title: "Step A", State: "in_progress", UpdatedAt: now},
			{ID: "b", Title: "Step B", State: "waiting", UpdatedAt: now},
			{ID: "c", Title: "Step C", State: "waiting", UpdatedAt: now},
			{ID: "d", Title: "Step D", State: "waiting", UpdatedAt: now},
		},
	})

	var (
		mu             sync.Mutex
		wakeEvents     []WakeEvent
		publishedCount atomic.Int32
	)
	dataRoot := t.TempDir()
	svc := New(Config{
		Reader:   reader,
		DataRoot: dataRoot,
		WakeCallback: func(_ context.Context, ev WakeEvent) {
			mu.Lock()
			wakeEvents = append(wakeEvents, ev)
			mu.Unlock()
		},
		EventPublisher: func(_ context.Context, _ string) {
			publishedCount.Add(1)
		},
		Now: func() time.Time { return now },
	})

	scope := Scope{AccountID: "acc_1", TenantID: "ten_1", HumanActorID: "human_1"}
	ctx := context.Background()

	// 1. Self-dependency rejected.
	if _, err := svc.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
		OperationID:   "op-self",
		WaitForNodeID: "task:a",
		QueuedNodeID:  "task:a",
	}); !errors.Is(err, ErrSelfDependency) {
		t.Fatalf("self-dependency err = %v, want ErrSelfDependency", err)
	}

	// 2. Unknown / invisible node rejected.
	if _, err := svc.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
		OperationID:   "op-missing",
		WaitForNodeID: "task:a",
		QueuedNodeID:  "task:nonexistent",
	}); !errors.Is(err, ErrNodeNotFound) {
		t.Fatalf("missing node err = %v, want ErrNodeNotFound", err)
	}

	// 3. Create A -> B and verify idempotent replay on (tenantId, operationId).
	res1, err := svc.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
		OperationID:   "op-ab",
		WaitForNodeID: "task:a",
		QueuedNodeID:  "task:b",
		Note:          "Start B after A completes",
	})
	if err != nil {
		t.Fatalf("CreateQueueAfter A->B: %v", err)
	}
	if res1.IdempotentReplay || res1.Rule.Status != QueueRuleStatusQueued {
		t.Fatalf("unexpected initial rule result: %+v", res1)
	}

	resReplay, err := svc.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
		OperationID:   "op-ab",
		WaitForNodeID: "task:a",
		QueuedNodeID:  "task:b",
	})
	if err != nil {
		t.Fatalf("idempotent replay failed: %v", err)
	}
	if !resReplay.IdempotentReplay || resReplay.Rule.RuleID != res1.Rule.RuleID {
		t.Fatalf("expected idempotent replay with ruleId=%s, got %+v", res1.Rule.RuleID, resReplay)
	}

	// Reusing operationId with different nodes returns ErrIdempotencyConflict.
	if _, err := svc.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
		OperationID:   "op-ab",
		WaitForNodeID: "task:b",
		QueuedNodeID:  "task:c",
	}); !errors.Is(err, ErrIdempotencyConflict) {
		t.Fatalf("conflicting operationId err = %v, want ErrIdempotencyConflict", err)
	}

	// 4. Add B -> C, then attempt C -> A (3-hop cycle A -> B -> C -> A) -> rejected!
	if _, err := svc.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
		OperationID:   "op-bc",
		WaitForNodeID: "task:b",
		QueuedNodeID:  "task:c",
	}); err != nil {
		t.Fatalf("CreateQueueAfter B->C: %v", err)
	}
	_, cycleErr := svc.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
		OperationID:   "op-ca",
		WaitForNodeID: "task:c",
		QueuedNodeID:  "task:a",
	})
	var ce *CycleError
	if !errors.As(cycleErr, &ce) || !errors.Is(cycleErr, ErrDependencyCycle) {
		t.Fatalf("expected CycleError wrapping ErrDependencyCycle, got %v", cycleErr)
	}
	wantCycle := []string{"task:c", "task:a", "task:b", "task:c"}
	if !slices.Equal(ce.Path, wantCycle) {
		t.Fatalf("cycle path = %v, want %v", ce.Path, wantCycle)
	}

	// 5. Add A -> D then cancel it BEFORE A finishes; verify cancelled rule NEVER fires.
	resAD, err := svc.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
		OperationID:   "op-ad",
		WaitForNodeID: "task:a",
		QueuedNodeID:  "task:d",
	})
	if err != nil {
		t.Fatalf("CreateQueueAfter A->D: %v", err)
	}
	cancelled, err := svc.CancelQueueAfter(ctx, scope, resAD.Rule.RuleID)
	if err != nil {
		t.Fatalf("CancelQueueAfter: %v", err)
	}
	if cancelled.Status != QueueRuleStatusCancelled || cancelled.CancelledAt == nil {
		t.Fatalf("cancelled rule = %+v, want status=cancelled with cancelledAt", cancelled)
	}
	// Cross-tenant cancellation must fail with ErrRuleNotFound.
	if _, err := svc.CancelQueueAfter(ctx, Scope{AccountID: "acc_2", TenantID: "ten_2", HumanActorID: "human_2"}, res1.Rule.RuleID); !errors.Is(err, ErrRuleNotFound) {
		t.Fatalf("cross-tenant cancel err = %v, want ErrRuleNotFound", err)
	}

	// 6. Non-terminal statuses never wake B.
	for _, st := range []NodeStatus{NodeStatusWorking, NodeStatusWaiting, NodeStatusNeedsYou, NodeStatusError} {
		wakes, obsErr := svc.ObserveNodeState(ctx, "ten_1", "task:a", st)
		if obsErr != nil || len(wakes) != 0 {
			t.Fatalf("status %q unexpectedly woke %+v (err=%v)", st, wakes, obsErr)
		}
	}

	// 7. Concurrent terminal Done observations on A wake B EXACTLY ONCE and NEVER wake cancelled D.
	var wg sync.WaitGroup
	for range 16 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = svc.ObserveNodeState(ctx, "ten_1", "task:a", NodeStatusDone)
		}()
	}
	wg.Wait()

	mu.Lock()
	gotWakes := append([]WakeEvent(nil), wakeEvents...)
	mu.Unlock()
	if len(gotWakes) != 1 {
		t.Fatalf("expected exactly 1 wake event under concurrency, got %d: %+v", len(gotWakes), gotWakes)
	}
	if gotWakes[0].WaitForNodeID != "task:a" || gotWakes[0].QueuedNodeID != "task:b" || gotWakes[0].RuleID != res1.Rule.RuleID {
		t.Fatalf("unexpected wake event: %+v", gotWakes[0])
	}

	// Cancelling already-dispatched rule A->B fails cleanly.
	if _, err := svc.CancelQueueAfter(ctx, scope, res1.Rule.RuleID); !errors.Is(err, ErrRuleAlreadyDispatched) {
		t.Fatalf("cancel dispatched err = %v, want ErrRuleAlreadyDispatched", err)
	}

	// 8. Event-driven OnAgentWorkSettled wakes C when B reports succeeded in Reader.
	reader.setDone("ten_1", "task:b", true)
	if err := svc.OnAgentWorkSettled(ctx, "ten_1", "agent_1"); err != nil {
		t.Fatalf("OnAgentWorkSettled: %v", err)
	}
	// Calling OnAgentWorkSettled a second time must not double-wake C.
	if err := svc.OnAgentWorkSettled(ctx, "ten_1", "agent_1"); err != nil {
		t.Fatalf("second OnAgentWorkSettled: %v", err)
	}
	mu.Lock()
	gotWakes = append([]WakeEvent(nil), wakeEvents...)
	mu.Unlock()
	if len(gotWakes) != 2 || gotWakes[1].QueuedNodeID != "task:c" {
		t.Fatalf("expected second wake for task:c only once, got %+v", gotWakes)
	}
	if publishedCount.Load() == 0 {
		t.Fatal("expected realtime invalidations to be published")
	}
}

func TestLayoutPersistenceAtomic0600RestartAndValidation(t *testing.T) {
	now := time.Date(2026, 12, 26, 11, 0, 0, 0, time.UTC)
	dataRoot := t.TempDir()
	reader := newFakeReader()
	svc := New(Config{
		Reader:   reader,
		DataRoot: dataRoot,
		Now:      func() time.Time { return now },
	})

	scopeA := Scope{AccountID: "acc_1", TenantID: "ten_1", HumanActorID: "human_1"}
	scopeB := Scope{AccountID: "acc_2", TenantID: "ten_1", HumanActorID: "human_2"}

	input := Layout{
		Version:  2,
		ViewMode: ViewModeLanes,
		Nodes: map[string]NodeGeometry{
			"room:r1": {X: 120.5, Y: -40, Width: 340, Height: 180},
			"task:t1": {X: 520, Y: 80, Width: 320, Height: 160},
		},
		Groups: []GroupGeometry{
			{ID: "grp_1", Label: "Active Delivery", X: 80, Y: -90, Width: 820, Height: 420, Color: "5", NodeIDs: []string{"room:r1", "task:t1"}},
		},
		Viewport: &Viewport{X: -30, Y: 15, Zoom: 1.25},
	}

	saved, err := svc.SaveLayout(context.Background(), scopeA, input)
	if err != nil {
		t.Fatalf("SaveLayout: %v", err)
	}
	if saved.ViewMode != ViewModeLanes || len(saved.Nodes) != 2 || len(saved.Groups) != 1 {
		t.Fatalf("unexpected saved layout: %+v", saved)
	}

	// Verify 0600 file permissions and zero temp files left behind on Unix.
	layoutDir := filepath.Join(dataRoot, "layouts")
	entries, err := os.ReadDir(layoutDir)
	if err != nil {
		t.Fatalf("ReadDir layouts: %v", err)
	}
	if len(entries) != 1 {
		t.Fatalf("expected 1 persisted layout file, found %d", len(entries))
	}
	info, err := entries[0].Info()
	if err != nil {
		t.Fatalf("stat layout file: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("layout file permissions = %04o, want 0600", info.Mode().Perm())
	}

	// Verify restart persistence via a brand-new Service instance.
	restarted := New(Config{
		Reader:   reader,
		DataRoot: dataRoot,
		Now:      func() time.Time { return now.Add(time.Hour) },
	})
	snapA, err := restarted.GetSnapshot(context.Background(), scopeA)
	if err != nil {
		t.Fatalf("restarted GetSnapshot scopeA: %v", err)
	}
	if snapA.Layout.ViewMode != ViewModeLanes || snapA.Layout.Nodes["room:r1"].X != 120.5 || snapA.Layout.Viewport == nil || snapA.Layout.Viewport.Zoom != 1.25 {
		t.Fatalf("restarted layout mismatch: %+v", snapA.Layout)
	}
	// Verify account isolation inside same tenant.
	snapB, err := restarted.GetSnapshot(context.Background(), scopeB)
	if err != nil {
		t.Fatalf("restarted GetSnapshot scopeB: %v", err)
	}
	if len(snapB.Layout.Nodes) != 0 {
		t.Fatalf("account B leaked account A layout: %+v", snapB.Layout)
	}

	// Negative validation tests.
	if _, err := svc.SaveLayout(context.Background(), scopeA, Layout{
		Nodes: map[string]NodeGeometry{"room:r1": {X: math.NaN(), Y: 0, Width: 100, Height: 100}},
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("NaN x err = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.SaveLayout(context.Background(), scopeA, Layout{
		Nodes: map[string]NodeGeometry{"room:r1": {X: 0, Y: 0, Width: 10, Height: 100}},
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("too small width err = %v, want ErrInvalidInput", err)
	}
	tooMany := make(map[string]NodeGeometry, MaxLayoutNodes+1)
	for i := range MaxLayoutNodes + 1 {
		tooMany[fmt.Sprintf("task:%d", i)] = NodeGeometry{X: 0, Y: 0, Width: 100, Height: 100}
	}
	if _, err := svc.SaveLayout(context.Background(), scopeA, Layout{Nodes: tooMany}); !errors.Is(err, ErrLayoutLimitExceeded) {
		t.Fatalf("node limit exceeded err = %v, want ErrLayoutLimitExceeded", err)
	}
}

func TestJSONCanvasExportComplianceAndZeroSecretLeakage(t *testing.T) {
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)

	// Construct synthetic test credentials dynamically so static secret scanners
	// do not misclassify negative redaction fixtures as leaked credentials.
	openAIKey := "sk-" + "proj-OpenAISecretKey9876543210abcdef"
	anthropicKey := "sk-" + "ant-api03-AnthropicSecret9876543210"
	githubClassic := "ghp" + "_1234567890abcdef1234567890abcdef1234"
	githubFine := "github_" + "pat_11ABCDEF0123456789_SecretFineGrainedToken"
	slackBot := "xoxb" + "-123456789012-1234567890123-SlackSecretBotToken"
	jwtToken := "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9." + "eyJzdWIiOiIxMjM0NTY3ODkwIn0." + "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
	sessionCookieVal := "super_secret_session_cookie_9999"
	setCookieVal := "set_cookie_secret_val_7777"
	rsaBody := "MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC7SecretKeyBody"
	opensshBody := "OPENSSH_TRUNCATED_PRIVATE_KEY_BODY_XYZ"
	urlCreds := "deploy_user:" + "UltraSecretPass2026"
	awsKey := "AKIA" + "IOSFODNN7EXAMPLE"
	stripeKey := "sk_" + "live_51SecretStripeLiveKey9876543210"
	pemBegin := "-----BEGIN "
	pemEnd := "-----END "

	injectedSecrets := []string{
		openAIKey,
		anthropicKey,
		githubClassic,
		githubFine,
		slackBot,
		jwtToken,
		sessionCookieVal,
		setCookieVal,
		rsaBody,
		opensshBody,
		urlCreds,
		awsKey,
		stripeKey,
	}

	reader := newFakeReader()
	reader.setRaw("ten_sec", RawState{
		Rooms: []RoomRecord{
			{
				ID:             "r1",
				Name:           "Ops Room " + openAIKey,
				ActiveRunCount: 1,
				ActiveRunTitle: "Header Cookie: teamhub_session=" + sessionCookieVal,
				UpdatedAt:      now,
			},
		},
		Agents: []AgentRecord{
			{
				ActorID:         "ag1",
				DisplayName:     "Deploy Bot " + githubClassic,
				ActiveRunStatus: "failed",
				LastError:       "Bearer " + jwtToken + " failed for https://" + urlCreds + "@git.example.internal/repo.git",
				UpdatedAt:       now,
			},
		},
		Tasks: []TaskRecord{
			{
				ID:               "t1",
				Title:            "Rotate " + githubFine + " and " + slackBot,
				State:            "in_progress",
				OriginRoomID:     "r1",
				AssigneeActorIDs: []string{"ag1"},
				WaitReason:       "Set-Cookie: session=" + setCookieVal + "; HttpOnly",
				BranchRef:        "release/v1",
				ResourceLocks:    []string{"lock-" + awsKey},
				UpdatedAt:        now,
			},
			{
				ID:               "t2",
				Title:            "Verify PEM " + pemBegin + "RSA PRIVATE KEY-----\n" + rsaBody + "\n" + pemEnd + "RSA PRIVATE KEY-----",
				State:            "in_progress",
				OriginRoomID:     "r1",
				AssigneeActorIDs: []string{"ag1"},
				BranchRef:        "release/v1",
				ResourceLocks:    []string{"lock-" + awsKey},
				UpdatedAt:        now,
			},
		},
		Approvals: []ApprovalRecord{
			{
				DecisionID: "dec1",
				Title:      "Send " + anthropicKey,
				Summary:    "Key " + stripeKey + " and " + pemBegin + "OPENSSH PRIVATE KEY-----\n" + opensshBody,
				RoomID:     "r1",
				TaskID:     "t1",
				AgentID:    "ag1",
				CreatedAt:  now,
			},
		},
	})

	svc := New(Config{
		Reader:   reader,
		DataRoot: t.TempDir(),
		Now:      func() time.Time { return now },
	})
	scope := Scope{AccountID: "acc_1", TenantID: "ten_sec", HumanActorID: "human_1"}
	ctx := context.Background()

	// Save layout with a secret embedded in group label too.
	if _, err := svc.SaveLayout(ctx, scope, Layout{
		ViewMode: ViewModeTopology,
		Nodes: map[string]NodeGeometry{
			"room:r1": {X: 10, Y: 20, Width: 360, Height: 180},
		},
		Groups: []GroupGeometry{
			{
				ID:     "g1",
				Label:  "Secrets " + githubClassic + " Group",
				X:      0,
				Y:      0,
				Width:  900,
				Height: 500,
				Color:  "2",
			},
		},
	}); err != nil {
		t.Fatalf("SaveLayout: %v", err)
	}

	snap, err := svc.GetSnapshot(ctx, scope)
	if err != nil {
		t.Fatalf("GetSnapshot: %v", err)
	}
	snapBytes, err := json.Marshal(snap)
	if err != nil {
		t.Fatalf("marshal snapshot: %v", err)
	}

	doc, err := svc.ExportCanvas(ctx, scope)
	if err != nil {
		t.Fatalf("ExportCanvas: %v", err)
	}
	canvasBytes, err := json.Marshal(doc)
	if err != nil {
		t.Fatalf("marshal canvas: %v", err)
	}

	// 1. Zero plaintext leakage across BOTH snapshot JSON and .canvas export JSON.
	for _, secret := range injectedSecrets {
		if strings.Contains(string(snapBytes), secret) {
			t.Fatalf("snapshot leaked secret %q in payload: %s", secret, string(snapBytes))
		}
		if strings.Contains(string(canvasBytes), secret) {
			t.Fatalf(".canvas export leaked secret %q in payload: %s", secret, string(canvasBytes))
		}
	}

	// 2. Strict JSON Canvas 1.0 structure checks.
	if len(doc.Nodes) == 0 {
		t.Fatal("expected non-empty nodes in exported .canvas")
	}
	nodeIDs := make(map[string]struct{}, len(doc.Nodes))
	hasGroup := false
	hasText := false
	for _, n := range doc.Nodes {
		if n.ID == "" {
			t.Fatalf("canvas node missing id: %+v", n)
		}
		if _, dup := nodeIDs[n.ID]; dup {
			t.Fatalf("duplicate canvas node id %q", n.ID)
		}
		nodeIDs[n.ID] = struct{}{}
		if n.Width <= 0 || n.Height <= 0 {
			t.Fatalf("canvas node %q has non-positive dimensions: %dx%d", n.ID, n.Width, n.Height)
		}
		switch n.Type {
		case "group":
			hasGroup = true
			if n.Label == "" {
				t.Fatalf("group node %q missing label", n.ID)
			}
		case "text":
			hasText = true
			if n.Text == "" {
				t.Fatalf("text node %q missing text", n.ID)
			}
		default:
			t.Fatalf("unexpected JSON Canvas 1.0 node type %q", n.Type)
		}
	}
	if !hasGroup || !hasText {
		t.Fatalf("expected both group and text nodes in .canvas, got hasGroup=%t hasText=%t", hasGroup, hasText)
	}

	edgeIDs := make(map[string]struct{}, len(doc.Edges))
	for _, e := range doc.Edges {
		if e.ID == "" {
			t.Fatalf("canvas edge missing id: %+v", e)
		}
		if _, dup := edgeIDs[e.ID]; dup {
			t.Fatalf("duplicate canvas edge id %q", e.ID)
		}
		if _, dupNode := nodeIDs[e.ID]; dupNode {
			t.Fatalf("edge id %q collides with a node id", e.ID)
		}
		edgeIDs[e.ID] = struct{}{}
		if _, ok := nodeIDs[e.FromNode]; !ok {
			t.Fatalf("edge %q fromNode %q does not reference any exported node", e.ID, e.FromNode)
		}
		if _, ok := nodeIDs[e.ToNode]; !ok {
			t.Fatalf("edge %q toNode %q does not reference any exported node", e.ID, e.ToNode)
		}
	}
}

func TestLoaderMetadataHelpersAndSidecarRedaction(t *testing.T) {
	// 1. Workspace grant JSONB resolution.
	grantsJSON := []byte(`[
		{"grant_id":"wg_1","path":"/srv/repos/linger","label":"Primary Repo"},
		{"id":"wg_2","root_path":"/srv/repos/other","label":"Secondary"}
	]`)
	p1, l1 := resolveWorkspaceGrantMetadata(grantsJSON, "wg_1")
	if p1 != "/srv/repos/linger" || l1 != "Primary Repo" {
		t.Fatalf("grant wg_1 got (%q, %q)", p1, l1)
	}
	p2, l2 := resolveWorkspaceGrantMetadata(grantsJSON, "wg_2")
	if p2 != "/srv/repos/other" || l2 != "Secondary" {
		t.Fatalf("grant wg_2 got (%q, %q)", p2, l2)
	}

	// 2. Task occupancy metadata extraction from external_links + task spec JSON.
	rec := TaskRecord{ID: "t1"}
	specJSON := []byte(`{
		"worktree": {"enabled": true, "branch": "oldwinter/lx-ops-canvas-b1", "path": "/tmp/wt-b1"},
		"resource_locks": ["lock:deploy-prod"]
	}`)
	extractTaskOccupancyMetadata(&rec, nil, specJSON)
	if !rec.WorktreeEnabled || rec.WorktreeRef != "/tmp/wt-b1" || rec.BranchRef != "oldwinter/lx-ops-canvas-b1" {
		t.Fatalf("unexpected task worktree metadata: %+v", rec)
	}
	if !slices.Contains(rec.ResourceLocks, "lock:deploy-prod") {
		t.Fatalf("missing resource lock: %+v", rec.ResourceLocks)
	}

	// 3. Run terminal error extraction and run attachment precedence.
	if got := extractRunTerminalError([]byte(`{"error":"dial timeout"}`)); got != "dial timeout" {
		t.Fatalf("terminal error = %q, want dial timeout", got)
	}
	now := time.Date(2026, 12, 26, 14, 0, 0, 0, time.UTC)
	rooms := []RoomRecord{{ID: "r1", Name: "War Room", UpdatedAt: now.Add(-time.Hour)}}
	agents := []AgentRecord{{ActorID: "a1", DisplayName: "Alpha", UpdatedAt: now.Add(-time.Hour)}}
	tasks := []TaskRecord{{ID: "t1", Title: "Ship B1", State: "in_progress", UpdatedAt: now.Add(-time.Hour)}}
	attachRunsToEntities(rooms, agents, tasks, []loadedRunRow{
		{RunID: "th_run_active", AgentActorID: "a1", RoomID: "r1", TaskID: "t1", Status: "running", VisibilityTitle: "Running checks", UpdatedAt: now},
		{RunID: "th_run_old", AgentActorID: "a1", RoomID: "r1", TaskID: "t1", Status: "failed", ErrorMessage: "old error", UpdatedAt: now.Add(-10 * time.Minute)},
	})
	if rooms[0].ActiveRunCount != 1 || rooms[0].FailedRunCount != 1 || rooms[0].ActiveRunID != "th_run_active" {
		t.Fatalf("unexpected room run summary: %+v", rooms[0])
	}
	if agents[0].ActiveRunStatus != "running" || agents[0].ActiveRunID != "th_run_active" {
		t.Fatalf("expected active running status to take priority, got %+v", agents[0])
	}
	if tasks[0].ActiveRunID != "th_run_active" || tasks[0].ActiveRunStatus != "running" {
		t.Fatalf("unexpected task run attachment: %+v", tasks[0])
	}

	// 4. Verify sidecar files on disk redact secrets in notes and group labels.
	dataRoot := t.TempDir()
	reader := newFakeReader()
	reader.setRaw("ten_disk", RawState{
		Tasks: []TaskRecord{
			{ID: "a", Title: "A", State: "in_progress", UpdatedAt: now},
			{ID: "b", Title: "B", State: "waiting", UpdatedAt: now},
		},
	})
	svc := New(Config{Reader: reader, DataRoot: dataRoot, Now: func() time.Time { return now }})
	scope := Scope{AccountID: "acc_1", TenantID: "ten_disk", HumanActorID: "human_1"}
	secret := "sk-" + "proj-DiskLeakTestSecret1234567890"
	if _, err := svc.CreateQueueAfter(context.Background(), scope, CreateQueueAfterInput{
		OperationID:   "op-disk-redact",
		WaitForNodeID: "task:a",
		QueuedNodeID:  "task:b",
		Note:          "Use key " + secret,
	}); err != nil {
		t.Fatalf("CreateQueueAfter: %v", err)
	}
	if _, err := svc.SaveLayout(context.Background(), scope, Layout{
		Nodes:  map[string]NodeGeometry{},
		Groups: []GroupGeometry{{ID: "g1", Label: "Group " + secret, X: 0, Y: 0, Width: 200, Height: 200}},
	}); err != nil {
		t.Fatalf("SaveLayout: %v", err)
	}
	for _, sub := range []string{"queue-rules", "layouts"} {
		entries, err := os.ReadDir(filepath.Join(dataRoot, sub))
		if err != nil {
			t.Fatalf("ReadDir %s: %v", sub, err)
		}
		for _, entry := range entries {
			raw, err := os.ReadFile(filepath.Join(dataRoot, sub, entry.Name()))
			if err != nil {
				t.Fatalf("ReadFile %s: %v", entry.Name(), err)
			}
			if strings.Contains(string(raw), secret) {
				t.Fatalf("persisted sidecar %s/%s leaked secret", sub, entry.Name())
			}
			info, err := entry.Info()
			if err != nil {
				t.Fatalf("stat %s: %v", entry.Name(), err)
			}
			if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
				t.Fatalf("sidecar %s/%s mode = %04o, want 0600", sub, entry.Name(), info.Mode().Perm())
			}
		}
	}
}
