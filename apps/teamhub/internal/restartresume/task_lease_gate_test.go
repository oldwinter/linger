package restartresume

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
)

func TestTaskLeaseGateDoesNotPopOnUnrelatedRunSettled(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	svc := New(nil, Options{
		Now: func() time.Time { return now },
	})
	defer svc.Close()

	var dbMu sync.Mutex
	activeInDB := map[string]bool{
		"task-long-1": true,
		"task-long-2": true,
	}
	svc.activeTaskReconciler = func(_ context.Context, taskIDs []string) (map[string]bool, error) {
		dbMu.Lock()
		defer dbMu.Unlock()
		out := make(map[string]bool, len(taskIDs))
		for _, id := range taskIDs {
			if activeInDB[id] {
				out[id] = true
			}
		}
		return out, nil
	}

	svc.NoteTaskDispatched(taskexecution.InterruptTaskDispatchRecord{
		TaskID:       "task-long-1",
		TenantID:     "tenant-1",
		ComputerID:   "comp-1",
		AgentActorID: "agent-A",
		IsLocalModel: false,
		DispatchedAt: now,
	})
	svc.NoteTaskDispatched(taskexecution.InterruptTaskDispatchRecord{
		TaskID:       "task-long-2",
		TenantID:     "tenant-1",
		ComputerID:   "comp-1",
		AgentActorID: "agent-B",
		IsLocalModel: false,
		DispatchedAt: now,
	})

	// 1. An unrelated short Run settles on agent-C: neither task lease may be released.
	if err := svc.OnAgentWorkSettled(t.Context(), "tenant-1", "agent-C"); err != nil {
		t.Fatalf("OnAgentWorkSettled unrelated: %v", err)
	}
	svc.mu.Lock()
	count := len(svc.activeTaskDispatches)
	svc.mu.Unlock()
	if count != 2 {
		t.Fatalf("expected 2 tracked task leases after unrelated settle, got %d", count)
	}

	// 2. A short chat Run settles on agent-A while task-long-1 is STILL active in DB:
	//    reconciliation confirms task-long-1 is running, so it MUST NOT be dropped.
	if err := svc.OnAgentWorkSettled(t.Context(), "tenant-1", "agent-A"); err != nil {
		t.Fatalf("OnAgentWorkSettled same agent while running: %v", err)
	}
	svc.mu.Lock()
	_, stillHas1 := svc.activeTaskDispatches["task-long-1"]
	_, stillHas2 := svc.activeTaskDispatches["task-long-2"]
	svc.mu.Unlock()
	if !stillHas1 || !stillHas2 {
		t.Fatalf("expected both leases retained while active in DB, got task1=%v task2=%v", stillHas1, stillHas2)
	}

	// 3. Long-running tasks survive far beyond the old 2-minute fallback TTL while DB confirms running.
	later := now.Add(45 * time.Minute)
	svc.reconcileTrackedTaskDispatches(t.Context(), later, nil)
	svc.mu.Lock()
	countAfter45m := len(svc.activeTaskDispatches)
	svc.mu.Unlock()
	if countAfter45m != 2 {
		t.Fatalf("expected both running tasks kept after 45m, got %d", countAfter45m)
	}

	// 4. Once task-long-1 actually finishes in DB, agent-A settling releases ONLY task-long-1.
	dbMu.Lock()
	activeInDB["task-long-1"] = false
	dbMu.Unlock()
	if err := svc.OnAgentWorkSettled(t.Context(), "tenant-1", "agent-A"); err != nil {
		t.Fatalf("OnAgentWorkSettled after task-long-1 finished: %v", err)
	}
	svc.mu.Lock()
	_, has1 := svc.activeTaskDispatches["task-long-1"]
	_, has2 := svc.activeTaskDispatches["task-long-2"]
	svc.mu.Unlock()
	if has1 || !has2 {
		t.Fatalf("expected only task-long-1 released, got task1=%v task2=%v", has1, has2)
	}

	// 5. Explicit NoteTaskSettled removes task-long-2.
	svc.NoteTaskSettled("task-long-2")
	svc.mu.Lock()
	remaining := len(svc.activeTaskDispatches)
	svc.mu.Unlock()
	if remaining != 0 {
		t.Fatalf("expected 0 remaining leases after NoteTaskSettled, got %d", remaining)
	}
}

func TestTaskLeaseGateFallbackTTLWhenDBUnavailable(t *testing.T) {
	t.Parallel()

	base := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	svc := New(nil, Options{
		Now: func() time.Time { return base },
	})
	defer svc.Close()

	svc.activeTaskReconciler = func(context.Context, []string) (map[string]bool, error) {
		return nil, errors.New("db temporarily unavailable")
	}

	svc.NoteTaskDispatched(taskexecution.InterruptTaskDispatchRecord{
		TaskID:       "task-fallback-1",
		TenantID:     "tenant-1",
		ComputerID:   "comp-1",
		AgentActorID: "agent-A",
		DispatchedAt: base,
	})

	// After 5 minutes (past the old 2m bug, well under new 30m fallback), lease stays held.
	svc.reconcileTrackedTaskDispatches(t.Context(), base.Add(5*time.Minute), nil)
	svc.mu.Lock()
	_, aliveAt5m := svc.activeTaskDispatches["task-fallback-1"]
	svc.mu.Unlock()
	if !aliveAt5m {
		t.Fatal("expected fallback lease kept at 5m when DB is unavailable")
	}

	// After fallback TTL elapses, stale lease is reclaimed safely.
	svc.reconcileTrackedTaskDispatches(t.Context(), base.Add(taskLeaseFallbackTTL+time.Second), nil)
	svc.mu.Lock()
	_, aliveAfterTTL := svc.activeTaskDispatches["task-fallback-1"]
	svc.mu.Unlock()
	if aliveAfterTTL {
		t.Fatal("expected fallback lease expired after taskLeaseFallbackTTL")
	}
}

func TestNoteTaskSettledTriggersTaskSweepAndOnComputerOfflineClearsAnchor(t *testing.T) {
	t.Parallel()

	base := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	sweepDone := make(chan struct{}, 2)
	svc := New(nil, Options{
		SettleWindow: 20 * time.Second,
		StaggerMin:   -1,
		StaggerMax:   -1,
		Now:          func() time.Time { return base },
		TaskSweep: func(_ context.Context) error {
			sweepDone <- struct{}{}
			return nil
		},
	})
	defer svc.Close()

	// Unrelated NoteTaskSettled does not trigger a spurious task sweep.
	svc.NoteTaskSettled("never-tracked-task")
	select {
	case <-sweepDone:
		t.Fatal("expected no task sweep for untracked task settlement")
	case <-time.After(30 * time.Millisecond):
	}

	svc.NoteTaskDispatched(taskexecution.InterruptTaskDispatchRecord{
		TaskID:       "task-settled-1",
		TenantID:     "tenant-1",
		ComputerID:   "comp-1",
		AgentActorID: "agent-1",
		DispatchedAt: base,
	})
	svc.NoteTaskSettled("task-settled-1")
	select {
	case <-sweepDone:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for TaskSweep after NoteTaskSettled")
	}

	// Verify OnComputerOffline clears cached online anchor, sweep, and dispatch state.
	onlineAt := base.Add(10 * time.Second)
	svc.mu.Lock()
	svc.computerOnlineAt["comp-1"] = onlineAt
	svc.lastCompSweepAt["comp-1"] = onlineAt
	svc.lastDispatchByComp["comp-1"] = onlineAt
	svc.mu.Unlock()

	if got := svc.effectiveStalenessNow("comp-1", base, base.Add(25*time.Minute)); !got.Equal(onlineAt) {
		t.Fatalf("effectiveStalenessNow while online = %s, want %s", got, onlineAt)
	}

	svc.OnComputerOffline("comp-1")

	nowLater := base.Add(25 * time.Minute)
	if got := svc.effectiveStalenessNow("comp-1", base, nowLater); !got.Equal(nowLater) {
		t.Fatalf("effectiveStalenessNow after offline = %s, want %s", got, nowLater)
	}
	svc.mu.Lock()
	_, hasOnline := svc.computerOnlineAt["comp-1"]
	_, hasSweep := svc.lastCompSweepAt["comp-1"]
	_, hasDispatch := svc.lastDispatchByComp["comp-1"]
	svc.mu.Unlock()
	if hasOnline || hasSweep || hasDispatch {
		t.Fatalf("expected OnComputerOffline to clear cached state, got online=%v sweep=%v dispatch=%v",
			hasOnline, hasSweep, hasDispatch)
	}
}

func TestStaggerFollowUpAndDelayedComputerSweepInvokeTaskSweep(t *testing.T) {
	t.Parallel()

	base := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	sweepDone := make(chan struct{}, 4)
	svc := New(nil, Options{
		SettleWindow: 10 * time.Millisecond,
		StaggerMin:   15 * time.Millisecond,
		StaggerMax:   15 * time.Millisecond,
		Now:          func() time.Time { return base },
		TaskSweep: func(_ context.Context) error {
			sweepDone <- struct{}{}
			return nil
		},
	})
	defer svc.Close()

	svc.scheduleStaggerFollowUp()
	select {
	case <-sweepDone:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for scheduleStaggerFollowUp to invoke TaskSweep")
	}

	svc.mu.Lock()
	svc.pendingCompSweeps["comp-1"] = struct{}{}
	svc.wg.Add(1)
	svc.mu.Unlock()
	svc.runDelayedComputerSweep("tenant-1", "comp-1", 0)
	select {
	case <-sweepDone:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for runDelayedComputerSweep to invoke TaskSweep")
	}
}
