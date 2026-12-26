package restartresume

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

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
