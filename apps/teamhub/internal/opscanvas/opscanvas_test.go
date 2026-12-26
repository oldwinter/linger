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

	"github.com/simplexai-labs/linger/apps/teamhub/internal/needsyouinbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type fakeReader struct {
	mu           sync.RWMutex
	rawByTenant  map[string]RawState
	rawByAccount map[string]RawState // key: tenantID + "\x00" + accountID
	doneNodes    map[string]map[string]bool
}

func newFakeReader() *fakeReader {
	return &fakeReader{
		rawByTenant:  make(map[string]RawState),
		rawByAccount: make(map[string]RawState),
		doneNodes:    make(map[string]map[string]bool),
	}
}

func (f *fakeReader) setRaw(tenantID string, raw RawState) {
	f.mu.Lock()
	f.rawByTenant[tenantID] = raw
	f.mu.Unlock()
}

func (f *fakeReader) setRawForAccount(tenantID, accountID string, raw RawState) {
	f.mu.Lock()
	f.rawByAccount[tenantID+"\x00"+accountID] = raw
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
	if raw, ok := f.rawByAccount[scope.TenantID+"\x00"+scope.AccountID]; ok {
		return raw, nil
	}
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
				ActiveRunAgentID: "agent_1",
				ActiveRunStatus:  "running",
				WorktreeEnabled:  true,
				WorktreeRef:      "wt-track-b1",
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
				DecisionID:   "dec_1",
				DecisionKind: "cli_action_confirmation",
				Title:        "Approve staging deploy",
				Summary:      "Confirm rollout to staging cluster",
				RoomID:       "room_main",
				TaskID:       "task_2",
				AgentID:      "agent_2",
				CreatedAt:    now.Add(-30 * time.Second),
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
	if snap.Conflicts == nil || len(snap.Conflicts) != 0 {
		t.Fatalf("expected honest empty conflicts [], got %+v", snap.Conflicts)
	}
	if len(snap.Nodes) != 8 {
		t.Fatalf("nodes count = %d, want 8", len(snap.Nodes))
	}

	byID := make(map[string]Node, len(snap.Nodes))
	kinds := make(map[NodeKind]int)
	for _, n := range snap.Nodes {
		byID[n.ID] = n
		kinds[n.Kind]++
		if n.BlockedBy == nil || n.Triggers == nil {
			t.Fatalf("node %s has nil BlockedBy or Triggers", n.ID)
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
		t.Fatalf("task_2 status = %q, want needs_you", byID[TaskNodeID("task_2")].Status)
	}
	if !slices.Contains(byID[TaskNodeID("task_2")].BlockedBy, ApprovalNodeID("dec_1")) {
		t.Fatalf("task_2 blockedBy = %v, want %s", byID[TaskNodeID("task_2")].BlockedBy, ApprovalNodeID("dec_1"))
	}
	autoNode := byID[AutomationNodeID("routine_1")]
	if len(autoNode.Triggers) != 1 || autoNode.Triggers[0].Source != "schedule:daily" || autoNode.Triggers[0].TargetRoomID != "room_main" || autoNode.Triggers[0].TargetAgentID != "agent_1" {
		t.Fatalf("unexpected automation triggers: %+v", autoNode.Triggers)
	}
}

func TestConflictRadarIsolatedWorktreesBaseBranchZeroConflictsAndRealSignalsOnly(t *testing.T) {
	now := time.Date(2026, 12, 26, 9, 30, 0, 0, time.UTC)

	// P1-2: Two concurrent running tasks using REAL RunSpecV1 with isolated
	// worktrees sharing base_branch="main" on the same Computer + WorkspaceGrant
	// MUST produce ZERO conflicts (neither branch_overlap nor workspace_overlap).
	specBytes, err := json.Marshal(taskexecution.RunSpecV1{
		SchemaVersion:      1,
		ResultAgentActorID: "agent_1",
		Worktree: &taskexecution.TaskWorktreeSpec{
			Enabled:    true,
			BaseBranch: "main",
		},
	})
	if err != nil {
		t.Fatalf("marshal RunSpecV1: %v", err)
	}
	taskA := TaskRecord{
		ID:               "task_wt_1",
		Title:            "Feature A",
		State:            "in_progress",
		AssigneeActorIDs: []string{"agent_1"},
		ActiveRunID:      "th_run_1",
		ActiveRunAgentID: "agent_1",
		ActiveRunStatus:  "running",
		UpdatedAt:        now,
	}
	taskB := TaskRecord{
		ID:               "task_wt_2",
		Title:            "Feature B",
		State:            "in_progress",
		AssigneeActorIDs: []string{"agent_2"},
		ActiveRunID:      "th_run_2",
		ActiveRunAgentID: "agent_2",
		ActiveRunStatus:  "running",
		UpdatedAt:        now,
	}
	extractTaskOccupancyMetadata(&taskA, nil, specBytes)
	extractTaskOccupancyMetadata(&taskB, nil, specBytes)
	if !taskA.WorktreeEnabled || taskA.BranchRef != "" || !taskB.WorktreeEnabled || taskB.BranchRef != "" {
		t.Fatalf("base_branch must NEVER populate BranchRef: taskA=%+v taskB=%+v", taskA, taskB)
	}

	snapIsolated := BuildSnapshot(now, RawState{
		Agents: []AgentRecord{
			{ActorID: "agent_1", DisplayName: "A1", ComputerID: "comp_1", WorkspaceGrantID: "wg_1", ActiveRunID: "th_run_1", ActiveRunTaskID: "task_wt_1", ActiveRunStatus: "running", UpdatedAt: now},
			{ActorID: "agent_2", DisplayName: "A2", ComputerID: "comp_1", WorkspaceGrantID: "wg_1", ActiveRunID: "th_run_2", ActiveRunTaskID: "task_wt_2", ActiveRunStatus: "running", UpdatedAt: now},
		},
		Tasks: []TaskRecord{taskA, taskB},
	}, nil, DefaultLayout(now))
	if len(snapIsolated.Conflicts) != 0 {
		t.Fatalf("isolated worktrees with shared base_branch=main MUST yield 0 conflicts, got %+v", snapIsolated.Conflicts)
	}

	// P2-5: Queued-only runs and in_progress tasks without an active running run
	// MUST produce ZERO conflicts even when sharing ComputerID + WorkspaceGrantID.
	snapQueuedAndIdle := BuildSnapshot(now, RawState{
		Agents: []AgentRecord{
			{ActorID: "ag_q1", DisplayName: "Q1", ComputerID: "comp_1", WorkspaceGrantID: "wg_1", ActiveRunID: "run_q1", ActiveRunTaskID: "t_q1", ActiveRunStatus: "queued", UpdatedAt: now},
			{ActorID: "ag_q2", DisplayName: "Q2", ComputerID: "comp_1", WorkspaceGrantID: "wg_1", ActiveRunID: "run_q2", ActiveRunTaskID: "t_q2", ActiveRunStatus: "queued", UpdatedAt: now},
		},
		Tasks: []TaskRecord{
			{ID: "t_q1", Title: "Queued 1", State: "in_progress", AssigneeActorIDs: []string{"ag_q1"}, ActiveRunID: "run_q1", ActiveRunAgentID: "ag_q1", ActiveRunStatus: "queued", UpdatedAt: now},
			{ID: "t_q2", Title: "Queued 2", State: "in_progress", AssigneeActorIDs: []string{"ag_q2"}, ActiveRunID: "run_q2", ActiveRunAgentID: "ag_q2", ActiveRunStatus: "queued", UpdatedAt: now},
			{ID: "t_idle_ip", Title: "Manual in_progress", State: "in_progress", AssigneeActorIDs: []string{"ag_q1"}, UpdatedAt: now},
		},
	}, nil, DefaultLayout(now))
	if len(snapQueuedAndIdle.Conflicts) != 0 {
		t.Fatalf("queued-only and non-running in_progress tasks MUST yield 0 conflicts, got %+v", snapQueuedAndIdle.Conflicts)
	}

	// P2-5: Multi-assignee task must resolve occupancy from ActiveRunAgentID,
	// NOT blindly from AssigneeActorIDs[0].
	// Task M has assignees [ag_ws1, ag_ws2] and is actually running on ag_ws2 (wg_2).
	// Task R is running on ag_ws1_other (wg_1). If Task M wrongly attributed to
	// AssigneeActorIDs[0] (ag_ws1 / wg_1), a false workspace_overlap would fire!
	snapMultiAssignee := BuildSnapshot(now, RawState{
		Agents: []AgentRecord{
			{ActorID: "ag_ws1", DisplayName: "Idle WS1", ComputerID: "comp_1", WorkspaceGrantID: "wg_1", UpdatedAt: now},
			{ActorID: "ag_ws2", DisplayName: "Exec WS2", ComputerID: "comp_1", WorkspaceGrantID: "wg_2", ActiveRunID: "run_m", ActiveRunTaskID: "task_m", ActiveRunStatus: "running", UpdatedAt: now},
			{ActorID: "ag_ws1_other", DisplayName: "Other WS1", ComputerID: "comp_1", WorkspaceGrantID: "wg_1", ActiveRunID: "run_r", ActiveRunTaskID: "task_r", ActiveRunStatus: "running", UpdatedAt: now},
		},
		Tasks: []TaskRecord{
			{
				ID:               "task_m",
				Title:            "Multi-assignee task",
				State:            "in_progress",
				AssigneeActorIDs: []string{"ag_ws1", "ag_ws2"},
				ActiveRunID:      "run_m",
				ActiveRunAgentID: "ag_ws2",
				ActiveRunStatus:  "running",
				UpdatedAt:        now,
			},
			{
				ID:               "task_r",
				Title:            "Rival on WS1",
				State:            "in_progress",
				AssigneeActorIDs: []string{"ag_ws1_other"},
				ActiveRunID:      "run_r",
				ActiveRunAgentID: "ag_ws1_other",
				ActiveRunStatus:  "running",
				UpdatedAt:        now,
			},
		},
	}, nil, DefaultLayout(now))
	if len(snapMultiAssignee.Conflicts) != 0 {
		t.Fatalf("multi-assignee task executing on wg_2 must NOT conflict with wg_1, got %+v", snapMultiAssignee.Conflicts)
	}

	// P3-1: A task with a blocked herdr terminal (status=needs_you) still holds
	// its live Cwd and terminal handle and MUST detect overlap with another task
	// running in the same directory/terminal!
	snapBlockedTerminal := BuildSnapshot(now, RawState{
		Tasks: []TaskRecord{
			{ID: "t_term_1", Title: "Blocked terminal task", State: "in_progress", ActiveRunStatus: "running", UpdatedAt: now},
			{ID: "t_term_2", Title: "Second terminal task", State: "waiting", UpdatedAt: now},
		},
		Terminals: []TerminalAlertRecord{
			{ID: "comp_1/pane:1", ComputerID: "comp_1", Address: "pane:1", Cwd: "/srv/repos/linger", WorkItemID: "t_term_1", BlockReason: "confirm", UpdatedAt: now},
			{ID: "comp_1/pane:2", ComputerID: "comp_1", Address: "pane:2", Cwd: "/srv/repos/linger/apps/teamhub", WorkItemID: "t_term_2", BlockReason: "confirm", UpdatedAt: now},
		},
	}, nil, DefaultLayout(now))
	if len(snapBlockedTerminal.Conflicts) != 1 || snapBlockedTerminal.Conflicts[0].ReasonKind != ConflictReasonWorkspaceOverlap {
		t.Fatalf("expected 1 real workspace_overlap between live blocked terminals, got %+v", snapBlockedTerminal.Conflicts)
	}

	// P2-3: Managed tasks with ExecutionStatus="running" while their Local Run
	// is still "queued" MUST NOT fabricate workspace_overlap conflicts (and must
	// project as waiting, not working). Only when ActiveRunStatus="running" does
	// workspace_overlap fire.
	snapManagedQueued := BuildSnapshot(now, RawState{
		Agents: []AgentRecord{
			{ActorID: "ag_mq1", DisplayName: "MQ1", ComputerID: "comp_1", WorkspaceGrantID: "wg_1", ActiveRunID: "run_mq1", ActiveRunTaskID: "t_mq1", ActiveRunStatus: "queued", UpdatedAt: now},
			{ActorID: "ag_mq2", DisplayName: "MQ2", ComputerID: "comp_1", WorkspaceGrantID: "wg_1", ActiveRunID: "run_mq2", ActiveRunTaskID: "t_mq2", ActiveRunStatus: "queued", UpdatedAt: now},
		},
		Tasks: []TaskRecord{
			{ID: "t_mq1", Title: "Managed Queued 1", State: "in_progress", ExecutionStatus: "running", AssigneeActorIDs: []string{"ag_mq1"}, ActiveRunID: "run_mq1", ActiveRunAgentID: "ag_mq1", ActiveRunStatus: "queued", UpdatedAt: now},
			{ID: "t_mq2", Title: "Managed Queued 2", State: "in_progress", ExecutionStatus: "running", AssigneeActorIDs: []string{"ag_mq2"}, ActiveRunID: "run_mq2", ActiveRunAgentID: "ag_mq2", ActiveRunStatus: "queued", UpdatedAt: now},
		},
	}, nil, DefaultLayout(now))
	if len(snapManagedQueued.Conflicts) != 0 {
		t.Fatalf("managed tasks with ExecutionStatus=running and ActiveRunStatus=queued MUST yield 0 conflicts, got %+v", snapManagedQueued.Conflicts)
	}
	for _, n := range snapManagedQueued.Nodes {
		if n.Kind == NodeKindTask && n.Status != NodeStatusWaiting {
			t.Fatalf("queued managed task %s status = %q, want waiting", n.ID, n.Status)
		}
	}

	snapManagedRunning := BuildSnapshot(now, RawState{
		Agents: []AgentRecord{
			{ActorID: "ag_mr1", DisplayName: "MR1", ComputerID: "comp_1", WorkspaceGrantID: "wg_1", ActiveRunID: "run_mr1", ActiveRunTaskID: "t_mr1", ActiveRunStatus: "running", UpdatedAt: now},
			{ActorID: "ag_mr2", DisplayName: "MR2", ComputerID: "comp_1", WorkspaceGrantID: "wg_1", ActiveRunID: "run_mr2", ActiveRunTaskID: "t_mr2", ActiveRunStatus: "running", UpdatedAt: now},
		},
		Tasks: []TaskRecord{
			{ID: "t_mr1", Title: "Managed Running 1", State: "in_progress", ExecutionStatus: "running", AssigneeActorIDs: []string{"ag_mr1"}, ActiveRunID: "run_mr1", ActiveRunAgentID: "ag_mr1", ActiveRunStatus: "running", UpdatedAt: now},
			{ID: "t_mr2", Title: "Managed Running 2", State: "in_progress", ExecutionStatus: "running", AssigneeActorIDs: []string{"ag_mr2"}, ActiveRunID: "run_mr2", ActiveRunAgentID: "ag_mr2", ActiveRunStatus: "running", UpdatedAt: now},
		},
	}, nil, DefaultLayout(now))
	hasWSOverlap := false
	for _, c := range snapManagedRunning.Conflicts {
		if c.ReasonKind == ConflictReasonWorkspaceOverlap {
			hasWSOverlap = true
		}
	}
	if !hasWSOverlap {
		t.Fatalf("managed tasks with ActiveRunStatus=running on shared comp_1/wg_1 MUST trigger workspace_overlap, got %+v", snapManagedRunning.Conflicts)
	}

	// P3-5: Unknown empty ComputerID must NOT fabricate host-local branch/worktree/workspace conflicts.
	unknownHost := DetectConflicts([]OccupancySignal{
		{NodeID: "task:u1", NodeKind: NodeKindTask, Active: true, TaskID: "u1", WorktreeRef: "wt-1", BranchRef: "release/1", WorkspacePath: "/repo"},
		{NodeID: "task:u2", NodeKind: NodeKindTask, Active: true, TaskID: "u2", WorktreeRef: "wt-1", BranchRef: "release/1", WorkspacePath: "/repo"},
	})
	if len(unknownHost) != 0 {
		t.Fatalf("empty ComputerID signals must produce 0 ref/path conflicts, got %+v", unknownHost)
	}

	// Real overlap detection via DetectConflicts: workspace, worktree, branch, lock.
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
			BranchRef:        "release/v1",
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
			BranchRef:        "release/v1",
			ResourceLocks:    []string{"lock-deploy-prod"},
		},
		{
			NodeID:           "task:t3",
			NodeKind:         NodeKindTask,
			Active:           false,
			TaskID:           "t3",
			AgentID:          "a3",
			ComputerID:       "comp_1",
			WorkspaceGrantID: "ws_1",
			WorkspacePath:    "/repo/linger",
			WorktreeRef:      "wt-shared",
			BranchRef:        "release/v1",
			ResourceLocks:    []string{"lock-deploy-prod"},
		},
	})
	reasons := make(map[ConflictReasonKind]Conflict)
	for _, c := range detected {
		reasons[c.ReasonKind] = c
	}
	for _, want := range []ConflictReasonKind{
		ConflictReasonWorkspaceOverlap,
		ConflictReasonWorktreeOverlap,
		ConflictReasonBranchOverlap,
		ConflictReasonResourceLock,
	} {
		if _, ok := reasons[want]; !ok {
			t.Fatalf("missing expected conflict reason %q; got %+v", want, detected)
		}
	}
}

func TestQueueAfterIdempotencyCycleGuardWakeOnceCancelAndRetry(t *testing.T) {
	now := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	reader := newFakeReader()
	reader.setRaw("ten_1", RawState{
		Rooms: []RoomRecord{
			{ID: "r1", Name: "War Room", UpdatedAt: now},
			{ID: "sc1", Name: "Side Chat", SideChatOfRoomID: "r1", UpdatedAt: now},
		},
		Tasks: []TaskRecord{
			{ID: "a", Title: "Step A", State: "in_progress", UpdatedAt: now},
			{ID: "b", Title: "Step B", State: "waiting", UpdatedAt: now},
			{ID: "c", Title: "Step C", State: "waiting", UpdatedAt: now},
			{ID: "d", Title: "Step D", State: "waiting", UpdatedAt: now},
			{ID: "done_task", Title: "Already Done", State: "resolved", Resolution: "completed", UpdatedAt: now},
		},
		Approvals: []ApprovalRecord{
			{DecisionID: "dec1", DecisionKind: "cli_action_confirmation", RoomID: "r1", TaskID: "b", CreatedAt: now},
		},
		Automations: []AutomationRecord{
			{ID: "rtn1", Name: "Nightly", RoomID: "r1", Enabled: true, UpdatedAt: now},
		},
		Agents: []AgentRecord{
			{ActorID: "ag1", DisplayName: "Builder", ActiveRunStatus: "running", UpdatedAt: now},
		},
	})

	var (
		mu             sync.Mutex
		wakeEvents     []WakeEvent
		failNextWake   atomic.Bool
		publishedCount atomic.Int32
	)
	dataRoot := t.TempDir()
	svc := New(Config{
		Reader:   reader,
		DataRoot: dataRoot,
		WakeCallback: func(_ context.Context, ev WakeEvent) error {
			if failNextWake.Load() {
				return errors.New("transient wake transport error")
			}
			mu.Lock()
			wakeEvents = append(wakeEvents, ev)
			mu.Unlock()
			return nil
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

	// 2. P2-3: Non-completable waitForNodeId kinds (room, side_chat, approval) rejected 400.
	for _, badWait := range []string{"room:r1", "side_chat:sc1", "approval:dec1"} {
		if _, err := svc.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
			OperationID:   "op-bad-" + strings.ReplaceAll(badWait, ":", "-"),
			WaitForNodeID: badWait,
			QueuedNodeID:  "task:b",
		}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("non-completable waitForNodeId %q err = %v, want ErrInvalidInput", badWait, err)
		}
	}

	// 3. Unknown / invisible node rejected 404.
	if _, err := svc.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
		OperationID:   "op-missing",
		WaitForNodeID: "task:a",
		QueuedNodeID:  "task:nonexistent",
	}); !errors.Is(err, ErrNodeNotFound) {
		t.Fatalf("missing node err = %v, want ErrNodeNotFound", err)
	}

	// 4. P2-3: Creating rule waiting on ALREADY done node dispatches immediately once.
	resImmediate, err := svc.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
		OperationID:   "op-already-done",
		WaitForNodeID: "task:done_task",
		QueuedNodeID:  "task:d",
	})
	if err != nil {
		t.Fatalf("CreateQueueAfter already-done: %v", err)
	}
	if resImmediate.Rule.Status != QueueRuleStatusDispatched || resImmediate.Rule.TriggeredAt == nil {
		t.Fatalf("expected immediate dispatched rule, got %+v", resImmediate.Rule)
	}
	// Replay must NOT double-fire.
	resImmediateReplay, err := svc.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
		OperationID:   "op-already-done",
		WaitForNodeID: "task:done_task",
		QueuedNodeID:  "task:d",
	})
	if err != nil || !resImmediateReplay.IdempotentReplay || resImmediateReplay.Rule.RuleID != resImmediate.Rule.RuleID {
		t.Fatalf("immediate replay mismatch: res=%+v err=%v", resImmediateReplay, err)
	}
	mu.Lock()
	if len(wakeEvents) != 1 || wakeEvents[0].QueuedNodeID != "task:d" {
		t.Fatalf("expected 1 immediate wake for task:d, got %+v", wakeEvents)
	}
	wakeEvents = nil
	mu.Unlock()

	// 5. Create A -> B and verify idempotent replay + conflict.
	res1, err := svc.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
		OperationID:   "op-ab",
		WaitForNodeID: "task:a",
		QueuedNodeID:  "task:b",
		Note:          "Start B after A completes",
	})
	if err != nil || res1.IdempotentReplay || res1.Rule.Status != QueueRuleStatusQueued {
		t.Fatalf("CreateQueueAfter A->B: res=%+v err=%v", res1, err)
	}
	resReplay, err := svc.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
		OperationID:   "op-ab",
		WaitForNodeID: "task:a",
		QueuedNodeID:  "task:b",
	})
	if err != nil || !resReplay.IdempotentReplay || resReplay.Rule.RuleID != res1.Rule.RuleID {
		t.Fatalf("idempotent replay: res=%+v err=%v", resReplay, err)
	}
	if _, err := svc.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
		OperationID:   "op-ab",
		WaitForNodeID: "task:b",
		QueuedNodeID:  "task:c",
	}); !errors.Is(err, ErrIdempotencyConflict) {
		t.Fatalf("conflicting operationId err = %v, want ErrIdempotencyConflict", err)
	}

	// 6. Add B -> C, then attempt C -> A (3-hop cycle) -> CycleError!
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
		t.Fatalf("expected CycleError, got %v", cycleErr)
	}
	wantCycle := []string{"task:c", "task:a", "task:b", "task:c"}
	if !slices.Equal(ce.Path, wantCycle) {
		t.Fatalf("cycle path = %v, want %v", ce.Path, wantCycle)
	}

	// 7. Add A -> D then cancel it BEFORE A finishes; cancelled rule NEVER fires.
	resAD, err := svc.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
		OperationID:   "op-ad",
		WaitForNodeID: "task:a",
		QueuedNodeID:  "task:d",
	})
	if err != nil {
		t.Fatalf("CreateQueueAfter A->D: %v", err)
	}
	cancelled, err := svc.CancelQueueAfter(ctx, scope, resAD.Rule.RuleID)
	if err != nil || cancelled.Status != QueueRuleStatusCancelled || cancelled.CancelledAt == nil {
		t.Fatalf("CancelQueueAfter: rule=%+v err=%v", cancelled, err)
	}

	// 8. P1-1: Transient wake failure MUST leave rule in ready (NOT dispatched) and allow retry!
	failNextWake.Store(true)
	wakesOnFail, wakeErr := svc.ObserveNodeState(ctx, "ten_1", "task:a", NodeStatusDone)
	if wakeErr == nil || len(wakesOnFail) != 0 {
		t.Fatalf("expected wake delivery error with 0 dispatched wakes, got wakes=%+v err=%v", wakesOnFail, wakeErr)
	}
	snapAfterFail, err := svc.GetSnapshot(ctx, scope)
	if err != nil {
		t.Fatalf("GetSnapshot after failed wake: %v", err)
	}
	var ruleAB QueueRule
	for _, r := range snapAfterFail.QueueRules {
		if r.RuleID == res1.Rule.RuleID {
			ruleAB = r
		}
	}
	if ruleAB.Status != QueueRuleStatusReady {
		t.Fatalf("rule after failed wake = %q, want ready (must NOT be permanently dispatched)", ruleAB.Status)
	}

	// Recover wake delivery and trigger 16 concurrent retries -> fires EXACTLY ONCE!
	failNextWake.Store(false)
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
	if len(gotWakes) != 1 || gotWakes[0].RuleID != res1.Rule.RuleID || gotWakes[0].QueuedNodeID != "task:b" || gotWakes[0].AccountID != "acc_1" {
		t.Fatalf("expected exactly 1 recovered wake for task:b, got %+v", gotWakes)
	}

	// Cancelling already-dispatched rule A->B fails cleanly.
	if _, err := svc.CancelQueueAfter(ctx, scope, res1.Rule.RuleID); !errors.Is(err, ErrRuleAlreadyDispatched) {
		t.Fatalf("cancel dispatched err = %v, want ErrRuleAlreadyDispatched", err)
	}

	// 9. P2-3: Unified OnWorkItemSettled wakes C when B resolves (even if archived!).
	if err := svc.OnWorkItemSettled(ctx, "ten_1", "b", "resolved", "completed", true); err != nil {
		t.Fatalf("OnWorkItemSettled: %v", err)
	}
	// Duplicate call must not double-wake C.
	if err := svc.OnWorkItemSettled(ctx, "ten_1", "b", "resolved", "completed", true); err != nil {
		t.Fatalf("second OnWorkItemSettled: %v", err)
	}
	mu.Lock()
	gotWakes = append([]WakeEvent(nil), wakeEvents...)
	mu.Unlock()
	if len(gotWakes) != 2 || gotWakes[1].QueuedNodeID != "task:c" {
		t.Fatalf("expected second wake for task:c via OnWorkItemSettled, got %+v", gotWakes)
	}

	// 10. P2-3: OnRoutineRunSettled wakes rule waiting on automation:rtn1.
	if _, err := svc.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
		OperationID:   "op-rtn-d",
		WaitForNodeID: "automation:rtn1",
		QueuedNodeID:  "task:d",
	}); err != nil {
		t.Fatalf("CreateQueueAfter rtn1->d: %v", err)
	}
	if err := svc.OnRoutineRunSettled(ctx, "ten_1", "rtn1", "succeeded"); err != nil {
		t.Fatalf("OnRoutineRunSettled: %v", err)
	}
	mu.Lock()
	gotWakes = append([]WakeEvent(nil), wakeEvents...)
	mu.Unlock()
	if len(gotWakes) != 3 || gotWakes[2].WaitForNodeID != "automation:rtn1" || gotWakes[2].QueuedNodeID != "task:d" {
		t.Fatalf("expected third wake from OnRoutineRunSettled, got %+v", gotWakes)
	}

	// 11. OnAgentWorkSettled evaluates active agent wait rules via Reader.NodeSucceeded.
	if _, err := svc.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
		OperationID:   "op-ag1-d",
		WaitForNodeID: "agent:ag1",
		QueuedNodeID:  "task:d",
	}); err != nil {
		t.Fatalf("CreateQueueAfter ag1->d: %v", err)
	}
	reader.setDone("ten_1", "agent:ag1", true)
	if err := svc.OnAgentWorkSettled(ctx, "ten_1", "ag1"); err != nil {
		t.Fatalf("OnAgentWorkSettled: %v", err)
	}
	mu.Lock()
	gotWakes = append([]WakeEvent(nil), wakeEvents...)
	mu.Unlock()
	if len(gotWakes) != 4 || gotWakes[3].WaitForNodeID != "agent:ag1" || gotWakes[3].QueuedNodeID != "task:d" {
		t.Fatalf("expected fourth wake from OnAgentWorkSettled, got %+v", gotWakes)
	}
	if publishedCount.Load() == 0 {
		t.Fatal("expected realtime invalidations to be published")
	}
}

func TestQueueAfterPerAccountIsolationAndCrossProcessFlock(t *testing.T) {
	now := time.Date(2026, 12, 26, 10, 30, 0, 0, time.UTC)
	reader := newFakeReader()
	sharedTasks := RawState{
		Tasks: []TaskRecord{
			{ID: "t1", Title: "Shared T1", State: "in_progress", UpdatedAt: now},
			{ID: "t2", Title: "Shared T2", State: "waiting", UpdatedAt: now},
			{ID: "priv_a", Title: "Private A", State: "waiting", UpdatedAt: now},
		},
	}
	accBTasks := RawState{
		Tasks: []TaskRecord{
			{ID: "t1", Title: "Shared T1", State: "in_progress", UpdatedAt: now},
			{ID: "t2", Title: "Shared T2", State: "waiting", UpdatedAt: now},
		},
	}
	reader.setRawForAccount("ten_1", "acc_a", sharedTasks)
	reader.setRawForAccount("ten_1", "acc_b", accBTasks)

	dataRoot := t.TempDir()
	svc := New(Config{
		Reader:   reader,
		DataRoot: dataRoot,
		WakeCallback: func(_ context.Context, _ WakeEvent) error {
			return nil
		},
		Now: func() time.Time { return now },
	})

	scopeA := Scope{AccountID: "acc_a", TenantID: "ten_1", HumanActorID: "human_a"}
	scopeB := Scope{AccountID: "acc_b", TenantID: "ten_1", HumanActorID: "human_b"}
	ctx := context.Background()

	// P2-2: Account A creates t1 -> priv_a.
	resA, err := svc.CreateQueueAfter(ctx, scopeA, CreateQueueAfterInput{
		OperationID:   "op-shared-key",
		WaitForNodeID: "task:t1",
		QueuedNodeID:  "task:priv_a",
	})
	if err != nil {
		t.Fatalf("Account A CreateQueueAfter: %v", err)
	}

	// Account B MUST NOT see Account A's rule in Snapshot or Export.
	snapB, err := svc.GetSnapshot(ctx, scopeB)
	if err != nil {
		t.Fatalf("Account B GetSnapshot: %v", err)
	}
	if len(snapB.QueueRules) != 0 {
		t.Fatalf("Account B leaked Account A queue rules: %+v", snapB.QueueRules)
	}

	// Account B MUST NOT replay Account A's rule when probing invisible priv_a (visibility runs first -> 404).
	if _, err := svc.CreateQueueAfter(ctx, scopeB, CreateQueueAfterInput{
		OperationID:   "op-shared-key",
		WaitForNodeID: "task:t1",
		QueuedNodeID:  "task:priv_a",
	}); !errors.Is(err, ErrNodeNotFound) {
		t.Fatalf("Account B probing Account A invisible node err = %v, want ErrNodeNotFound", err)
	}

	// Account B MUST NOT cancel Account A's rule -> 404.
	if _, err := svc.CancelQueueAfter(ctx, scopeB, resA.Rule.RuleID); !errors.Is(err, ErrRuleNotFound) {
		t.Fatalf("Account B cancelling Account A rule err = %v, want ErrRuleNotFound", err)
	}

	// Account B can reuse the same operationId independently on its own visible nodes.
	resB, err := svc.CreateQueueAfter(ctx, scopeB, CreateQueueAfterInput{
		OperationID:   "op-shared-key",
		WaitForNodeID: "task:t1",
		QueuedNodeID:  "task:t2",
	})
	if err != nil || resB.IdempotentReplay || resB.Rule.RuleID == resA.Rule.RuleID {
		t.Fatalf("Account B independent rule failed: res=%+v err=%v", resB, err)
	}

	// P2-1: Cross-process / independent-instance flock race test.
	// Two completely separate Service instances (disjoint in-process mutexes)
	// share the same DataRoot and concurrently race A->B vs B->A. The OS file
	// lock MUST serialize them so both edges can NEVER be committed together.
	raceRoot := t.TempDir()
	raceReader := newFakeReader()
	raceReader.setRaw("ten_race", RawState{
		Tasks: []TaskRecord{
			{ID: "x", Title: "X", State: "in_progress", UpdatedAt: now},
			{ID: "y", Title: "Y", State: "in_progress", UpdatedAt: now},
		},
	})
	svc1 := New(Config{Reader: raceReader, DataRoot: raceRoot, Now: func() time.Time { return now }})
	svc2 := New(Config{Reader: raceReader, DataRoot: raceRoot, Now: func() time.Time { return now }})
	raceScope := Scope{AccountID: "acc_1", TenantID: "ten_race", HumanActorID: "human_1"}

	for round := range 8 {
		var wg sync.WaitGroup
		var okXY, okYX atomic.Int32
		wg.Add(2)
		go func() {
			defer wg.Done()
			if _, err := svc1.CreateQueueAfter(ctx, raceScope, CreateQueueAfterInput{
				OperationID:   fmt.Sprintf("op-xy-%d", round),
				WaitForNodeID: "task:x",
				QueuedNodeID:  "task:y",
			}); err == nil {
				okXY.Add(1)
			}
		}()
		go func() {
			defer wg.Done()
			if _, err := svc2.CreateQueueAfter(ctx, raceScope, CreateQueueAfterInput{
				OperationID:   fmt.Sprintf("op-yx-%d", round),
				WaitForNodeID: "task:y",
				QueuedNodeID:  "task:x",
			}); err == nil {
				okYX.Add(1)
			}
		}()
		wg.Wait()
		if okXY.Load() > 0 && okYX.Load() > 0 {
			t.Fatalf("round %d: cross-instance race allowed cycle X->Y and Y->X simultaneously!", round)
		}
		// Cancel whichever won so next round races fresh.
		snap, err := svc1.GetSnapshot(ctx, raceScope)
		if err != nil {
			t.Fatalf("round %d GetSnapshot: %v", round, err)
		}
		for _, r := range snap.QueueRules {
			if isActiveQueueRule(r.Status) {
				_, _ = svc1.CancelQueueAfter(ctx, raceScope, r.RuleID)
			}
		}
	}
}

func TestQueueAfterActiveLimitAndTerminalTrimming(t *testing.T) {
	now := time.Date(2026, 12, 26, 10, 45, 0, 0, time.UTC)
	dataRoot := t.TempDir()
	reader := newFakeReader()
	reader.setRaw("ten_trim", RawState{
		Tasks: []TaskRecord{
			{ID: "a", Title: "A", State: "in_progress", UpdatedAt: now},
			{ID: "b", Title: "B", State: "waiting", UpdatedAt: now},
		},
	})
	step := 0
	svc := New(Config{
		Reader:   reader,
		DataRoot: dataRoot,
		WakeCallback: func(_ context.Context, _ WakeEvent) error {
			return nil
		},
		Now: func() time.Time {
			step++
			return now.Add(time.Duration(step) * time.Second)
		},
	})
	scope := Scope{AccountID: "acc_1", TenantID: "ten_trim", HumanActorID: "human_1"}
	ctx := context.Background()

	// P2-4: Create and cancel more than MaxTerminalQueueRulesRetained (200) rules;
	// terminal history must be trimmed automatically and never lock the tenant.
	for i := range MaxTerminalQueueRulesRetained + 35 {
		res, err := svc.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
			OperationID:   fmt.Sprintf("op-term-%d", i),
			WaitForNodeID: "task:a",
			QueuedNodeID:  "task:b",
		})
		if err != nil {
			t.Fatalf("iteration %d CreateQueueAfter failed: %v", i, err)
		}
		if _, err := svc.CancelQueueAfter(ctx, scope, res.Rule.RuleID); err != nil {
			t.Fatalf("iteration %d CancelQueueAfter failed: %v", i, err)
		}
	}
	snap, err := svc.GetSnapshot(ctx, scope)
	if err != nil {
		t.Fatalf("GetSnapshot: %v", err)
	}
	if len(snap.QueueRules) > MaxTerminalQueueRulesRetained {
		t.Fatalf("terminal rules count = %d, want <= %d", len(snap.QueueRules), MaxTerminalQueueRulesRetained)
	}

	// Verify active cap returns ErrQueueLimitExceeded (not ErrLayoutLimitExceeded).
	existingActive := make([]QueueRule, 0, MaxQueueRulesPerTenant)
	for i := range MaxQueueRulesPerTenant {
		existingActive = append(existingActive, QueueRule{
			RuleID:        fmt.Sprintf("qrule_cap_%04d", i),
			TenantID:      "ten_trim",
			AccountID:     "acc_other",
			OperationID:   fmt.Sprintf("op-cap-%04d", i),
			WaitForNodeID: fmt.Sprintf("task:src_%d", i),
			QueuedNodeID:  fmt.Sprintf("task:dst_%d", i),
			Status:        QueueRuleStatusQueued,
			CreatedAt:     now,
			UpdatedAt:     now,
		})
	}
	if err := svc.store.writeQueueRulesUnlocked("ten_trim", existingActive); err != nil {
		t.Fatalf("seed active cap: %v", err)
	}
	if _, err := svc.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
		OperationID:   "op-over-cap",
		WaitForNodeID: "task:a",
		QueuedNodeID:  "task:b",
	}); !errors.Is(err, ErrQueueLimitExceeded) {
		t.Fatalf("active cap err = %v, want ErrQueueLimitExceeded", err)
	}
}

func TestWakeCallbackNilStaysReadyAndWakeDispatcherValidation(t *testing.T) {
	now := time.Date(2026, 12, 26, 10, 50, 0, 0, time.UTC)
	reader := newFakeReader()
	reader.setRaw("ten_nilcb", RawState{
		Tasks: []TaskRecord{
			{ID: "a", Title: "A", State: "in_progress", UpdatedAt: now},
			{ID: "b", Title: "B", State: "waiting", UpdatedAt: now},
		},
	})
	svc := New(Config{
		Reader:   reader,
		DataRoot: t.TempDir(),
		Now:      func() time.Time { return now },
	})
	if svc.HasWakeCallback() {
		t.Fatal("expected HasWakeCallback() == false when WakeCallback is nil")
	}
	scope := Scope{AccountID: "acc_1", TenantID: "ten_nilcb", HumanActorID: "human_1"}
	ctx := context.Background()
	res, err := svc.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
		OperationID:   "op-nilcb",
		WaitForNodeID: "task:a",
		QueuedNodeID:  "task:b",
	})
	if err != nil {
		t.Fatalf("CreateQueueAfter: %v", err)
	}
	// Observing Done without WakeCallback MUST return ErrUnavailable and keep rule ready.
	if wakes, err := svc.ObserveNodeState(ctx, "ten_nilcb", "task:a", NodeStatusDone); !errors.Is(err, ErrUnavailable) || len(wakes) != 0 {
		t.Fatalf("ObserveNodeState with nil WakeCallback = (%+v, %v), want ErrUnavailable", wakes, err)
	}
	snap, err := svc.GetSnapshot(ctx, scope)
	if err != nil {
		t.Fatalf("GetSnapshot: %v", err)
	}
	if len(snap.QueueRules) != 1 || snap.QueueRules[0].RuleID != res.Rule.RuleID || snap.QueueRules[0].Status != QueueRuleStatusReady {
		t.Fatalf("expected rule preserved in ready state, got %+v", snap.QueueRules)
	}

	// Production WakeDispatcher unit coverage: nil pool fails visibly (never silent no-op);
	// automation wake invokes RoutineRunner with deterministic key.
	var calledRoutineID, calledKey string
	dispatcher := NewWakeDispatcher(WakeDispatcherConfig{
		RoutineRunner: func(_ context.Context, _, _, _, routineID, idempotencyKey string, _ []byte) error {
			calledRoutineID = routineID
			calledKey = idempotencyKey
			return nil
		},
	})
	if err := dispatcher.Dispatch(ctx, WakeEvent{
		TenantID:     "ten_nilcb",
		RuleID:       "qrule_1",
		QueuedNodeID: "task:b",
	}); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("task dispatch without pool err = %v, want ErrUnavailable", err)
	}
	if err := dispatcher.Dispatch(ctx, WakeEvent{
		TenantID:     "ten_nilcb",
		AccountID:    "acc_1",
		RuleID:       "qrule_1",
		QueuedNodeID: "automation:rtn_42",
	}); err != nil {
		t.Fatalf("automation dispatch failed: %v", err)
	}
	if calledRoutineID != "rtn_42" || calledKey != "opscanvas-wake:qrule_1" {
		t.Fatalf("automation dispatch got routine=%q key=%q", calledRoutineID, calledKey)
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

	// Verify 0600 permissions on persisted layout + lock files and zero .tmp files.
	layoutDir := filepath.Join(dataRoot, "layouts")
	entries, err := os.ReadDir(layoutDir)
	if err != nil {
		t.Fatalf("ReadDir layouts: %v", err)
	}
	jsonCount := 0
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".tmp") {
			t.Fatalf("unexpected leftover temp file: %s", entry.Name())
		}
		if strings.HasSuffix(entry.Name(), ".json") {
			jsonCount++
		}
		info, err := entry.Info()
		if err != nil {
			t.Fatalf("stat %s: %v", entry.Name(), err)
		}
		if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
			t.Fatalf("file %s permissions = %04o, want 0600", entry.Name(), info.Mode().Perm())
		}
	}
	if jsonCount != 1 {
		t.Fatalf("expected 1 persisted layout .json file, found %d", jsonCount)
	}

	// Restart persistence via a brand-new Service instance.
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
	snapB, err := restarted.GetSnapshot(context.Background(), scopeB)
	if err != nil {
		t.Fatalf("restarted GetSnapshot scopeB: %v", err)
	}
	if len(snapB.Layout.Nodes) != 0 {
		t.Fatalf("account B leaked account A layout: %+v", snapB.Layout)
	}

	// P3-4: Duplicate node ID after TrimSpace must be rejected (not silently overwritten).
	if _, err := svc.SaveLayout(context.Background(), scopeA, Layout{
		Nodes: map[string]NodeGeometry{
			"room:r1":   {X: 0, Y: 0, Width: 100, Height: 100},
			" room:r1 ": {X: 50, Y: 50, Width: 100, Height: 100},
		},
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("duplicate trimmed layout node id err = %v, want ErrInvalidInput", err)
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

func TestJSONCanvasExportWhitelistRedactionPathsAndSecrets(t *testing.T) {
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)

	// Construct synthetic test credentials dynamically so static secret scanners
	// do not misclassify negative redaction fixtures as leaked credentials.
	openAIKey := "sk-" + "proj-OpenAISecretKey9876543210abcdef"
	anthropicKey := "sk-" + "ant-api03-AnthropicSecret9876543210"
	githubClassic := "ghp" + "_1234567890abcdef1234567890abcdef1234"
	githubFine := "github_" + "pat_11ABCDEF0123456789_SecretFineGrainedToken"
	slackBot := "xoxb" + "-123456789012-1234567890123-SlackSecretBotToken"
	slackWebhook := "https://hooks.slack.com/services/" + "T00011122/B00033344/SecretSlackWebhookPayload99"
	awsSigV4Cred := "AKIA" + "IOSFODNN7EXAMPLE%2F20261226%2Fus-east-1%2Fs3%2Faws4_request"
	awsSigV4Sig := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	googleOAuth := "ya29." + "a0AfH6SMBxSecretGoogleOAuthToken1234567890"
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

	// P1-3 private prompts, local paths, terminal errors, and routine bodies
	// that MUST NEVER appear in exported .canvas files.
	privateQuestionPrompt := "Should we approve Bob's confidential compensation package of $420k?"
	macSSHPath := "/Users/alice/.ssh/id_rsa"
	atPrefixedPath := "@/Users/alice/.ssh/prod_key"
	hashPrefixedPath := "#/Users/alice/private_token.txt"
	ampPrefixedPath := "&/tmp/leaked_dump.sql"
	quotedSpaceUnixPath := `"/Users/alice/My Documents/secret plan.pdf"`
	quotedSpaceWinPath := `'C:\Users\alice\My Secret\vault key.pem'`
	tmpReportPath := "/tmp/report.pdf"
	linuxHomePath := "/home/alice/secrets/prod.env"
	winPath := `C:\Users\alice\Documents\private-ledger.xlsx`
	tildePath := "~/.aws/credentials"
	privateErrorProse := "open /home/alice/secrets/prod.env: permission denied for dial-internal-db"
	privateWaitReason := "Waiting for CFO private signoff on Project Phoenix M&A"
	privateRoutineSummary := "Full message body: confidential board notes from Q4 review"

	forbiddenInSnapshotAndExport := []string{
		openAIKey,
		anthropicKey,
		githubClassic,
		githubFine,
		slackBot,
		slackWebhook,
		awsSigV4Cred,
		awsSigV4Sig,
		googleOAuth,
		jwtToken,
		sessionCookieVal,
		setCookieVal,
		rsaBody,
		opensshBody,
		urlCreds,
		awsKey,
		stripeKey,
		privateQuestionPrompt,
	}
	forbiddenInCanvasExportOnly := []string{
		macSSHPath,
		"/Users/alice/.ssh/prod_key",
		"/Users/alice/private_token.txt",
		"/tmp/leaked_dump.sql",
		"My Documents/secret plan.pdf",
		`My Secret\vault key.pem`,
		tmpReportPath,
		linuxHomePath,
		winPath,
		tildePath,
		privateErrorProse,
		privateWaitReason,
		privateRoutineSummary,
		"decision_requested",
	}

	reader := newFakeReader()
	reader.setRaw("ten_sec", RawState{
		Rooms: []RoomRecord{
			{
				ID:             "r1",
				Name:           "Ops Room " + openAIKey + " " + macSSHPath + " " + atPrefixedPath + " " + hashPrefixedPath + " " + ampPrefixedPath,
				ActiveRunCount: 1,
				ActiveRunTitle: "Header Cookie: teamhub_session=" + sessionCookieVal + " " + slackWebhook,
				UpdatedAt:      now,
			},
		},
		Agents: []AgentRecord{
			{
				ActorID:         "ag1",
				DisplayName:     "Deploy Bot " + githubClassic + " " + googleOAuth + " " + quotedSpaceUnixPath,
				ActiveRunStatus: "failed",
				LastError:       privateErrorProse + " Bearer " + jwtToken + " https://" + urlCreds + "@git.example.internal/repo.git?X-Amz-Credential=" + awsSigV4Cred + "&X-Amz-Signature=" + awsSigV4Sig,
				UpdatedAt:       now,
			},
		},
		Tasks: []TaskRecord{
			{
				ID:               "t1",
				Title:            "Rotate " + githubFine + " and " + slackBot + " at " + winPath + " " + quotedSpaceWinPath,
				State:            "waiting",
				OriginRoomID:     "r1",
				AssigneeActorIDs: []string{"ag1"},
				WaitReason:       privateWaitReason + " Set-Cookie: session=" + setCookieVal + "; HttpOnly",
				ResourceLocks:    []string{"lock-" + awsKey},
				UpdatedAt:        now,
			},
			{
				ID:               "t2",
				Title:            "Verify PEM " + tildePath + " " + pemBegin + "RSA PRIVATE KEY-----\n" + rsaBody + "\n" + pemEnd + "RSA PRIVATE KEY-----",
				State:            "in_progress",
				OriginRoomID:     "r1",
				AssigneeActorIDs: []string{"ag1"},
				ActiveRunStatus:  "running",
				BranchRef:        "release/v1",
				ResourceLocks:    []string{"lock-" + awsKey},
				UpdatedAt:        now,
			},
		},
		Automations: []AutomationRecord{
			{
				ID:               "rtn1",
				Name:             "Digest " + linuxHomePath,
				RoomID:           "r1",
				Enabled:          true,
				CadenceKind:      "daily",
				LatestRunStatus:  "succeeded",
				LatestRunSummary: privateRoutineSummary,
				LatestRunError:   "failed reading " + macSSHPath,
				UpdatedAt:        now,
			},
		},
		Approvals: []ApprovalRecord{
			{
				DecisionID:   "dec_q",
				DecisionKind: "question",
				Title:        privateQuestionPrompt,
				Summary:      "decision_requested",
				RoomID:       "r1",
				TaskID:       "t1",
				AgentID:      "ag1",
				CreatedAt:    now,
			},
			{
				DecisionID:   "dec_perm",
				DecisionKind: "computer_permission",
				Title:        "Delete " + tmpReportPath + " and " + anthropicKey,
				Summary:      "Key " + stripeKey + " and " + pemBegin + "OPENSSH PRIVATE KEY-----\n" + opensshBody,
				RoomID:       "r1",
				TaskID:       "t1",
				AgentID:      "ag1",
				CreatedAt:    now,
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

	if _, err := svc.SaveLayout(ctx, scope, Layout{
		ViewMode: ViewModeTopology,
		Nodes: map[string]NodeGeometry{
			"room:r1": {X: 10, Y: 20, Width: 360, Height: 180},
		},
		Groups: []GroupGeometry{
			{
				ID:     "g1",
				Label:  "Secrets " + githubClassic + " " + macSSHPath + " Group",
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

	// 1. Zero secret & private-question leakage across BOTH snapshot and .canvas export.
	for _, secret := range forbiddenInSnapshotAndExport {
		if strings.Contains(string(snapBytes), secret) {
			t.Fatalf("snapshot leaked secret/prompt %q in payload: %s", secret, string(snapBytes))
		}
		if strings.Contains(string(canvasBytes), secret) {
			t.Fatalf(".canvas export leaked secret/prompt %q in payload: %s", secret, string(canvasBytes))
		}
	}
	// 2. Zero local paths, raw errors, wait reasons, routine bodies, or raw intent in .canvas export.
	for _, forbidden := range forbiddenInCanvasExportOnly {
		if strings.Contains(string(canvasBytes), forbidden) {
			t.Fatalf(".canvas export leaked sensitive field %q in payload: %s", forbidden, string(canvasBytes))
		}
	}

	// 3. Strict JSON Canvas 1.0 structure checks.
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

	// 4. P3-3: Sanitized node IDs must stay consistent across exported nodes and edges.
	dirtySnap := Snapshot{
		Nodes: []Node{
			{ID: " task:alpha\n", Kind: NodeKindTask, Title: "Alpha", Status: NodeStatusWorking, UpdatedAt: now},
			{ID: " task:beta\t", Kind: NodeKindTask, Title: "Beta", Status: NodeStatusWaiting, UpdatedAt: now},
		},
		Edges: []Edge{
			{ID: "edge:1", FromNodeID: " task:alpha\n", ToNodeID: " task:beta\t", Kind: EdgeKindQueuedAfter},
		},
		Layout: DefaultLayout(now),
	}
	cleanDoc := ExportJSONCanvas(dirtySnap)
	if len(cleanDoc.Edges) != 1 || cleanDoc.Edges[0].FromNode != "task:alpha" || cleanDoc.Edges[0].ToNode != "task:beta" {
		t.Fatalf("P3-3 sanitized edge endpoints mismatch: %+v", cleanDoc.Edges)
	}
	foundAlpha := false
	for _, n := range cleanDoc.Nodes {
		if n.Type == "text" && n.ID == "task:alpha" {
			foundAlpha = true
		}
	}
	if !foundAlpha {
		t.Fatalf("P3-3 expected sanitized text node id task:alpha, got %+v", cleanDoc.Nodes)
	}
}

func TestLoaderMetadataHelpersInboxRedactionAndSidecarFiles(t *testing.T) {
	// P2-6: Real local_computers.workspace_grants wire JSON ({grant_id, label, mode})
	// — never speculatively parse nonexistent path/root_path fields.
	grantsJSON := []byte(`[
		{"grant_id":"wg_1","label":"Primary Repo","mode":"workspace_write"},
		{"grant_id":"wg_2","label":"Read-Only Docs","mode":"read_only"}
	]`)
	if l1 := resolveWorkspaceGrantLabel(grantsJSON, "wg_1"); l1 != "Primary Repo" {
		t.Fatalf("grant wg_1 label = %q, want Primary Repo", l1)
	}
	if l2 := resolveWorkspaceGrantLabel(grantsJSON, "wg_2"); l2 != "Read-Only Docs" {
		t.Fatalf("grant wg_2 label = %q, want Read-Only Docs", l2)
	}
	if l3 := resolveWorkspaceGrantLabel(grantsJSON, "wg_missing"); l3 != "" {
		t.Fatalf("missing grant label = %q, want empty", l3)
	}

	// P1-2: Real RunSpecV1 + ExternalLinks occupancy extraction.
	rec := TaskRecord{ID: "t1"}
	specJSON, err := json.Marshal(taskexecution.RunSpecV1{
		SchemaVersion:      1,
		ResultAgentActorID: "ag_1",
		Worktree: &taskexecution.TaskWorktreeSpec{
			Enabled:    true,
			BaseBranch: "main",
		},
	})
	if err != nil {
		t.Fatalf("marshal RunSpecV1: %v", err)
	}
	extractTaskOccupancyMetadata(&rec, []workitem.ExternalLink{
		{Kind: "worktree", Label: "WT", Ref: "wt-real-123"},
		{Kind: "herdr_terminal", Label: "Pane", Ref: "comp_1/pane:9"},
	}, specJSON)
	if !rec.WorktreeEnabled || rec.WorktreeRef != "wt-real-123" || rec.BranchRef != "" {
		t.Fatalf("unexpected task occupancy metadata: %+v", rec)
	}
	if !slices.Contains(rec.ResourceLocks, "terminal:comp_1/pane:9") {
		t.Fatalf("missing herdr_terminal lock: %+v", rec.ResourceLocks)
	}

	// P1-3 & P3-2: extractInboxRecords never leaks private question prompts or raw "decision_requested".
	now := time.Date(2026, 12, 26, 14, 0, 0, 0, time.UTC)
	qCardBytes, _ := json.Marshal(httpapi.DecisionRequestedMessageCard{
		CardType:   "personal_notice",
		Intent:     "decision_requested",
		Version:    1,
		DecisionId: "dec_q1",
		Kind:       httpapi.DecisionKindQuestion,
		Title:      "Private user medical question should not leak",
		Status:     httpapi.DecisionStatusPending,
	})
	approvals, _ := extractInboxRecords(needsyouinbox.Inbox{
		Decisions: []needsyouinbox.DecisionItem{{
			DecisionID: "dec_q1",
			RoomID:     "r1",
			CreatedAt:  now,
			CardJSON:   qCardBytes,
		}},
	}, map[string]struct{}{}, map[string]struct{}{"r1": {}}, map[string]string{})
	if len(approvals) != 1 {
		t.Fatalf("expected 1 approval, got %d", len(approvals))
	}
	if approvals[0].Title != "Question awaiting reply" || approvals[0].Summary == "decision_requested" {
		t.Fatalf("question approval leaked prompt or raw intent: %+v", approvals[0])
	}

	// Run attachment prefers running over queued and records ActiveRunAgentID.
	rooms := []RoomRecord{{ID: "r1", Name: "War Room", UpdatedAt: now.Add(-time.Hour)}}
	agents := []AgentRecord{{ActorID: "a1", DisplayName: "Alpha", UpdatedAt: now.Add(-time.Hour)}}
	tasks := []TaskRecord{{ID: "t1", Title: "Ship B1", State: "in_progress", UpdatedAt: now.Add(-time.Hour)}}
	attachRunsToEntities(rooms, agents, tasks, []loadedRunRow{
		{RunID: "th_run_queued", AgentActorID: "a1", RoomID: "r1", TaskID: "t1", Status: "queued", VisibilityTitle: "Queued", UpdatedAt: now},
		{RunID: "th_run_active", AgentActorID: "a1", RoomID: "r1", TaskID: "t1", Status: "running", VisibilityTitle: "Running checks", UpdatedAt: now.Add(-time.Minute)},
		{RunID: "th_run_old", AgentActorID: "a1", RoomID: "r1", TaskID: "t1", Status: "failed", ErrorMessage: "old error", UpdatedAt: now.Add(-10 * time.Minute)},
	})
	if rooms[0].ActiveRunCount != 1 || rooms[0].FailedRunCount != 1 || rooms[0].ActiveRunID != "th_run_active" {
		t.Fatalf("unexpected room run summary: %+v", rooms[0])
	}
	if agents[0].ActiveRunStatus != "running" || agents[0].ActiveRunID != "th_run_active" {
		t.Fatalf("expected running to beat queued, got %+v", agents[0])
	}
	if tasks[0].ActiveRunID != "th_run_active" || tasks[0].ActiveRunStatus != "running" || tasks[0].ActiveRunAgentID != "a1" {
		t.Fatalf("unexpected task run attachment: %+v", tasks[0])
	}

	// Sidecar files on disk redact secrets and enforce 0600 permissions.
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
			if strings.HasSuffix(entry.Name(), ".json") {
				raw, err := os.ReadFile(filepath.Join(dataRoot, sub, entry.Name()))
				if err != nil {
					t.Fatalf("ReadFile %s: %v", entry.Name(), err)
				}
				if strings.Contains(string(raw), secret) {
					t.Fatalf("persisted sidecar %s/%s leaked secret", sub, entry.Name())
				}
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
