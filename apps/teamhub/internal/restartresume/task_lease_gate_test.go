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
