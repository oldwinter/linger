package main

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestNotifyCoalescerCollapsesBurstsAndPreservesTrailingUpdate(t *testing.T) {
	var (
		mu       sync.Mutex
		queue    []func()
		runCount atomic.Int32
	)
	var coalescer *notifyCoalescer
	coalescer = newNotifyCoalescer(
		func(fn func()) {
			mu.Lock()
			queue = append(queue, fn)
			mu.Unlock()
		},
		func() {
			if runCount.Add(1) == 1 {
				// Simulate a state mutation arriving while the first frame update runs.
				coalescer.Notify()
				coalescer.Notify()
			}
		},
	)

	// A burst of 50 concurrent Notify calls before the UI thread drains collapses to 1 queued update.
	var wg sync.WaitGroup
	for range 50 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			coalescer.Notify()
		}()
	}
	wg.Wait()

	mu.Lock()
	firstQueued := len(queue)
	firstFn := queue[0]
	queue = queue[1:]
	mu.Unlock()
	if firstQueued != 1 {
		t.Fatalf("expected 50 burst notifies to coalesce into 1 scheduled update, got %d", firstQueued)
	}

	// Executing the first update triggers two trailing notifies that coalesce into 1 follow-up update.
	firstFn()
	mu.Lock()
	secondQueued := len(queue)
	secondFn := queue[0]
	queue = queue[1:]
	mu.Unlock()
	if secondQueued != 1 {
		t.Fatalf("expected trailing notifies during execution to queue exactly 1 follow-up update, got %d", secondQueued)
	}
	secondFn()

	if got := runCount.Load(); got != 2 {
		t.Fatalf("expected 2 total coalesced runs, got %d", got)
	}

	// Closing stops any further updates from being scheduled.
	coalescer.Close()
	coalescer.Notify()
	mu.Lock()
	afterClose := len(queue)
	mu.Unlock()
	if afterClose != 0 {
		t.Fatalf("expected 0 updates scheduled after Close, got %d", afterClose)
	}
}

func TestStartupOrchestratorDefersBackgroundAndUpdaterUntilAfterFirstFrame(t *testing.T) {
	var (
		afterCalls  atomic.Int32
		updateCalls atomic.Int32
		updateDone  = make(chan struct{}, 1)
	)
	orch := newStartupOrchestrator(context.Background(), startupHooks{
		FallbackDelay: 5 * time.Second,
		UpdaterDelay:  40 * time.Millisecond,
		OnAfterFrame: func(_ context.Context) {
			afterCalls.Add(1)
		},
		OnDeferredUpdate: func(_ context.Context) {
			updateCalls.Add(1)
			select {
			case updateDone <- struct{}{}:
			default:
			}
		},
	})
	defer orch.Close()

	orch.ArmFallback()
	// Nothing runs during cold-launch before the first frame completes.
	time.Sleep(25 * time.Millisecond)
	if afterCalls.Load() != 0 || updateCalls.Load() != 0 {
		t.Fatalf("expected zero background/updater calls before first frame, got after=%d update=%d", afterCalls.Load(), updateCalls.Load())
	}

	// MarkFirstFrame is idempotent and starts post-frame services immediately while deferring updater.
	orch.MarkFirstFrame()
	orch.MarkFirstFrame()
	if got := afterCalls.Load(); got != 1 {
		t.Fatalf("expected OnAfterFrame to run exactly once, got %d", got)
	}
	if got := updateCalls.Load(); got != 0 {
		t.Fatalf("expected updater check to wait for UpdaterDelay, already ran %d time(s)", got)
	}

	select {
	case <-updateDone:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for deferred updater check after first frame")
	}
	if got := updateCalls.Load(); got != 1 {
		t.Fatalf("expected deferred updater check to run once, got %d", got)
	}
}

func TestStartupOrchestratorCloseCancelsPendingFallbackAndUpdater(t *testing.T) {
	var (
		afterCalls  atomic.Int32
		updateCalls atomic.Int32
	)
	orch := newStartupOrchestrator(context.Background(), startupHooks{
		FallbackDelay: 35 * time.Millisecond,
		UpdaterDelay:  35 * time.Millisecond,
		OnAfterFrame: func(_ context.Context) {
			afterCalls.Add(1)
		},
		OnDeferredUpdate: func(_ context.Context) {
			updateCalls.Add(1)
		},
	})
	orch.ArmFallback()
	orch.Close()

	time.Sleep(80 * time.Millisecond)
	if afterCalls.Load() != 0 || updateCalls.Load() != 0 {
		t.Fatalf("expected Close to cancel fallback and deferred updater, got after=%d update=%d", afterCalls.Load(), updateCalls.Load())
	}
	if orch.Context().Err() == nil {
		t.Fatal("expected orchestrator context to be canceled after Close")
	}
}

func TestStartupOrchestratorFallbackTriggersIfFirstFrameNeverArrives(t *testing.T) {
	afterDone := make(chan struct{}, 1)
	orch := newStartupOrchestrator(context.Background(), startupHooks{
		FallbackDelay: 30 * time.Millisecond,
		UpdaterDelay:  15 * time.Millisecond,
		OnAfterFrame: func(_ context.Context) {
			select {
			case afterDone <- struct{}{}:
			default:
			}
		},
	})
	defer orch.Close()

	orch.ArmFallback()
	select {
	case <-afterDone:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for fallback startup trigger")
	}
}
