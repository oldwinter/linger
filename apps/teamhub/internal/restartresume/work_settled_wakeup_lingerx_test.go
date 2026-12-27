package restartresume

import (
	"context"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestWorkSweepHandoffPreservesNextOwner(t *testing.T) {
	t.Parallel()

	entered := make(chan struct{})
	release := make(chan struct{})
	var active, calls atomic.Int32
	svc := New(nil, Options{
		StaggerMin: -1,
		StaggerMax: -1,
		TaskSweep: func(ctx context.Context) error {
			if active.Add(1) != 1 {
				t.Error("overlapping work sweeps")
			}
			defer active.Add(-1)
			calls.Add(1)
			select {
			case entered <- struct{}{}:
			case <-ctx.Done():
				return ctx.Err()
			}
			select {
			case <-release:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		},
	})
	defer svc.Close()

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	const rounds = 1000
	for i := range rounds {
		// Race the previous owner's return without waiting for its goroutine.
		for {
			svc.mu.Lock()
			pending := svc.pendingWorkSweep
			svc.mu.Unlock()
			if !pending {
				break
			}
			if ctx.Err() != nil {
				t.Fatalf("round %d: owner did not release", i)
			}
			runtime.Gosched()
		}
		svc.scheduleWorkSettledSweep("tenant", "first")
		for pass := range 2 {
			select {
			case <-entered:
			case <-ctx.Done():
				t.Fatalf("round %d, pass %d: dropped wakeup", i, pass)
			}
			if pass == 0 {
				svc.scheduleWorkSettledSweep("tenant", "second")
				svc.mu.Lock()
				dirty := svc.pendingWorkSweep && svc.workSweepDirty
				svc.mu.Unlock()
				if !dirty {
					t.Fatalf("round %d: lost next owner's queued sweep", i)
				}
			}
			release <- struct{}{}
		}
	}
	if got := calls.Load(); got != 2*rounds {
		t.Fatalf("got %d sweeps, want %d", got, 2*rounds)
	}
}

func TestOnAgentWorkSettledDoesNotDropWakeupDuringInFlightSweep(t *testing.T) {
	t.Parallel()

	firstEntered := make(chan struct{})
	releaseFirst := make(chan struct{})
	secondDone := make(chan struct{})

	var totalSweeps atomic.Int32
	var inFlight atomic.Int32
	var maxInFlight atomic.Int32

	svc := New(nil, Options{
		SettleWindow: -1,
		StaggerMin:   -1,
		StaggerMax:   -1,
		TaskSweep: func(_ context.Context) error {
			cur := inFlight.Add(1)
			for {
				prev := maxInFlight.Load()
				if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
					break
				}
			}
			defer inFlight.Add(-1)

			n := totalSweeps.Add(1)
			if n == 1 {
				close(firstEntered)
				<-releaseFirst
			} else if n == 2 {
				close(secondDone)
			}
			return nil
		},
	})
	defer svc.Close()

	if err := svc.OnAgentWorkSettled(context.Background(), "tenant-1", "actor-a"); err != nil {
		t.Fatalf("first OnAgentWorkSettled: %v", err)
	}

	select {
	case <-firstEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for Sweep #1 to start")
	}

	// Fire multiple concurrent slot-release wakeups while Sweep #1 is in-flight.
	var wg sync.WaitGroup
	for _, actor := range []string{"actor-b", "actor-c", "actor-d"} {
		wg.Add(1)
		go func(a string) {
			defer wg.Done()
			if err := svc.OnAgentWorkSettled(context.Background(), "tenant-1", a); err != nil {
				t.Errorf("concurrent OnAgentWorkSettled(%s): %v", a, err)
			}
		}(actor)
	}
	wg.Wait()

	close(releaseFirst)

	select {
	case <-secondDone:
	case <-time.After(2 * time.Second):
		t.Fatalf("lost wakeup: actor-b settled while Sweep #1 was in-flight, total sweeps=%d (want >=2)", totalSweeps.Load())
	}

	if got := maxInFlight.Load(); got != 1 {
		t.Fatalf("concurrent reentrant sweeps observed: maxInFlight=%d, want 1", got)
	}
}
