package localmodels

import (
	"context"
	"errors"
	"testing"
	"time"
)

// P1-7: with only managed oMLX, sweeper ticks keep probing (via Refresh)
// while the aggregate snapshot is unavailable, so persistent 503 counts
// advance and recovery schedules instead of exiting early every tick.
func TestR3RealSweeper(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackend(t)
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	lib := newOMLXCrashLibrary(t, backend, clock, timers)

	snap := lib.Refresh(context.Background())
	if !snap.Available || len(snap.Models) != 1 || snap.Models[0].State != "loaded" {
		t.Fatalf("precondition loaded: %+v", snap)
	}
	modelID := snap.Models[0].ID

	fakeOMLXControl(t, backend, "/__control__/health?state=503")
	// Sweep ticks: 1st misses probe -> Refresh (counter 1, unavailable),
	// 2nd unavailable-aggregate refresh (counter 2), 3rd (counter 3 ->
	// crash snapshot + timer).
	scheduled := false
	for tick := 0; tick < 6 && !scheduled; tick++ {
		lib.checkLoadedModelsHealthForAutoRestart()
		if lib.CrashAutoRestartStatus(modelID).PendingRestart {
			scheduled = true
		}
	}
	if !scheduled {
		t.Fatalf("sweeper never scheduled recovery under persistent 503 (timers=%d)", timers.count())
	}
	tm := timers.waitNext(t)

	fakeOMLXControl(t, backend, "/__control__/health?state=ok")
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())
	waitFor(t, "managed model restored after sweeper recovery", func() bool {
		row := modelState(*lib.Snapshot(), modelID)
		return row != nil && row.State == "loaded" && backend.Running()
	})
}

// P1-7: a deliberate Stop during the readiness barrier aborts the wait
// without marking the exit unexpected and without spawning a new child.
func TestR3DeliberateDuringBarrier(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackend(t)
	snap, _, err := backend.Snapshot(context.Background(), time.Now())
	if err != nil || len(snap.Models) != 1 {
		t.Fatalf("precondition snapshot: err=%v models=%+v", err, snap.Models)
	}
	modelID := snap.Models[0].ID
	pidBefore := int64(0)
	backend.mu.Lock()
	if backend.cmd != nil && backend.cmd.Process != nil {
		pidBefore = int64(backend.cmd.Process.Pid)
	}
	backend.mu.Unlock()
	if pidBefore == 0 {
		t.Fatal("no managed pid")
	}

	fakeOMLXControl(t, backend, "/__control__/health?state=503")
	for i := 0; i < 3; i++ {
		_, _, _ = backend.Snapshot(context.Background(), time.Now())
	}

	loadErr := make(chan error, 1)
	go func() {
		loadErr <- backend.LoadModel(context.Background(), modelID)
	}()
	time.Sleep(300 * time.Millisecond)
	if err := backend.Stop(context.Background()); err != nil {
		t.Fatalf("deliberate Stop: %v", err)
	}
	select {
	case err := <-loadErr:
		if err == nil {
			t.Fatal("LoadModel succeeded despite deliberate stop during barrier")
		}
		if !errors.Is(err, errOMLXDeliberateStop) {
			t.Fatalf("LoadModel err=%v, want deliberate-stop abort", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("readiness barrier did not abort on deliberate stop")
	}
	time.Sleep(300 * time.Millisecond)
	if backend.Running() {
		t.Fatal("deliberate stop during barrier spawned a replacement child")
	}
	backend.mu.Lock()
	unexpected := backend.unexpectedExit
	cmd := backend.cmd
	backend.mu.Unlock()
	if unexpected {
		t.Fatal("deliberate exit during barrier marked unexpected")
	}
	if cmd != nil {
		t.Fatal("replacement child spawned after deliberate stop")
	}
}
