package localmodels

import (
	"context"
	"errors"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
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
	if !tm.Fire(clock.Now()) {
		t.Fatalf("recovery timer failed to fire (stopped=%v status=%+v)", tm.Stopped(), lib.CrashAutoRestartStatus(modelID))
	}
	deadline := time.Now().Add(20 * time.Second)
	for {
		curSnap := lib.Snapshot()
		var row *wire.LocalModel
		if curSnap != nil {
			row = modelState(*curSnap, modelID)
		}
		st := lib.CrashAutoRestartStatus(modelID)
		if row != nil && row.State == "loaded" && backend.Running() && !st.PendingRestart {
			break
		}
		if time.Now().After(deadline) {
			backend.mu.Lock()
			running := backend.running
			gen := backend.processGeneration
			unhealthy := backend.consecutiveUnhealthy
			unexpected := backend.unexpectedExit
			deliberate := backend.deliberateStop
			backend.mu.Unlock()
			t.Fatalf(
				"timed out waiting for managed model restored after sweeper recovery: snap=%+v row=%+v status=%+v timers=%d running=%v gen=%d consecutiveUnhealthy=%d unexpectedExit=%v deliberateStop=%v",
				curSnap, row, st, timers.count(), running, gen, unhealthy, unexpected, deliberate,
			)
		}
		time.Sleep(10 * time.Millisecond)
	}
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
	for i := 0; i < 2; i++ {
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

type r3FlakyPostLoadBackend struct {
	*r3StubBackend
	failPostLoadSnapshots atomic.Int32
	failedSnapshotCalls   atomic.Int32
	onFailedSnapshot      func(callNum int32)
}

func (b *r3FlakyPostLoadBackend) Snapshot(ctx context.Context, now time.Time) (wire.LocalModelsSnapshot, []DirectPiModelSpec, error) {
	if b.failPostLoadSnapshots.Load() > 0 {
		for {
			cur := b.failPostLoadSnapshots.Load()
			if cur <= 0 {
				break
			}
			if b.failPostLoadSnapshots.CompareAndSwap(cur, cur-1) {
				n := b.failedSnapshotCalls.Add(1)
				if b.onFailedSnapshot != nil {
					b.onFailedSnapshot(n)
				}
				return wire.LocalModelsSnapshot{}, nil, errors.New("transient post-load telemetry timeout")
			}
		}
	}
	return b.r3StubBackend.Snapshot(ctx, now)
}

func (b *r3FlakyPostLoadBackend) LoadModel(ctx context.Context, id string) error {
	return b.r3StubBackend.LoadModel(ctx, id)
}

func TestR3PostLoadTransientRefreshBlipRecoversWithoutExtraAttempt(t *testing.T) {
	t.Parallel()
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	backend := &r3FlakyPostLoadBackend{
		r3StubBackend: newR3StubBackend(backendModelRow(testModel, "loaded", "", "")),
	}
	record := &recorder{}
	lib := New(Options{
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		Publish:           record.publish,
		RuntimeChanged:    record.runtimeChanged,
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
		Now:               clock.Now,
	})
	lib.configureCrashAutoRestartForTest(deterministicCrashPolicy(), timers.NewTimer)
	t.Cleanup(lib.Close)

	snap := lib.Refresh(context.Background())
	if !snap.Available {
		t.Fatalf("precondition unavailable: %+v", snap)
	}
	backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)

	// Simulate a single transient post-load Refresh failure (e.g. 2s telemetry
	// timeout under 4-vCPU contention) right after LoadModel succeeds.
	backend.failPostLoadSnapshots.Store(1)
	clock.Advance(2 * time.Second)
	if !tm.Fire(clock.Now()) {
		t.Fatal("attempt 1 timer failed to fire")
	}

	waitFor(t, "post-load transient refresh blip settles loaded on attempt 1", func() bool {
		cur := lib.Snapshot()
		if cur == nil || !cur.Available {
			return false
		}
		row := modelState(*cur, testModel)
		st := lib.CrashAutoRestartStatus(testModel)
		return row != nil && row.State == "loaded" && !st.PendingRestart
	})
	if got := timers.count(); got != 1 {
		t.Fatalf("timers=%d, want 1 (transient post-load refresh blip must not schedule attempt 2)", got)
	}
	if got := backend.loadCalls.Load(); got != 1 {
		t.Fatalf("load calls=%d, want 1", got)
	}
	st := lib.CrashAutoRestartStatus(testModel)
	if st.AttemptsInWindow != 1 || st.CircuitOpen || !st.DesiredLoaded {
		t.Fatalf("unexpected crash status after recovery: %+v", st)
	}
}

func TestR3PostLoadPersistentUnavailableDefersAndSweeperRecovers(t *testing.T) {
	t.Parallel()
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	backend := &r3FlakyPostLoadBackend{
		r3StubBackend: newR3StubBackend(backendModelRow(testModel, "loaded", "", "")),
	}
	record := &recorder{}
	lib := New(Options{
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		Publish:           record.publish,
		RuntimeChanged:    record.runtimeChanged,
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
		Now:               clock.Now,
	})
	lib.configureCrashAutoRestartForTest(deterministicCrashPolicy(), timers.NewTimer)
	t.Cleanup(lib.Close)

	lib.Refresh(context.Background())
	backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)

	// Keep snapshots unavailable across the worker's Refresh and all bounded
	// post-load settlement retries; recovery must defer cleanly instead of
	// scheduling a doomed attempt 2 timer against an unavailable snapshot.
	backend.failPostLoadSnapshots.Store(10)
	clock.Advance(2 * time.Second)
	if !tm.Fire(clock.Now()) {
		t.Fatal("attempt 1 timer failed to fire")
	}

	waitFor(t, "persistent post-load unavailable defers without pending attempt 2", func() bool {
		st := lib.CrashAutoRestartStatus(testModel)
		return !st.PendingRestart && !st.InFlightRestart && st.DesiredLoaded && st.AttemptsInWindow == 1
	})
	if got := timers.count(); got != 1 {
		t.Fatalf("timers=%d, want 1 (must defer instead of scheduling attempt 2 while unavailable)", got)
	}

	// Once snapshots succeed again, the very next sweeper tick restores the
	// loaded snapshot without needing a second LoadModel call.
	backend.failPostLoadSnapshots.Store(0)
	lib.checkLoadedModelsHealthForAutoRestart()
	row := modelState(*lib.Snapshot(), testModel)
	if row == nil || row.State != "loaded" {
		t.Fatalf("sweeper did not restore loaded snapshot after deferral: snap=%+v row=%+v", lib.Snapshot(), row)
	}
	if got := backend.loadCalls.Load(); got != 1 {
		t.Fatalf("load calls=%d, want 1", got)
	}
}

func TestR3PostLoadCarriedPeerBlipRecoversWithoutStaleFailedRetry(t *testing.T) {
	t.Parallel()
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	owner := &r3FlakyPostLoadBackend{
		r3StubBackend: newR3StubBackend(backendModelRow(testModel, "loaded", "", "")),
	}
	peer := newR3StubBackend(backendModelRow("peer-model:Q4_K_M", "loaded", "", ""))
	record := &recorder{}
	lib := New(Options{
		Backends:          []LocalModelBackend{owner, peer},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		Publish:           record.publish,
		RuntimeChanged:    record.runtimeChanged,
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
		Now:               clock.Now,
	})
	lib.configureCrashAutoRestartForTest(deterministicCrashPolicy(), timers.NewTimer)
	t.Cleanup(lib.Close)

	lib.Refresh(context.Background())
	owner.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)

	// One owner snapshot blip after LoadModel causes the merged snapshot to
	// carry the stale pre-load failed row forward while the peer answers.
	owner.failPostLoadSnapshots.Store(1)
	clock.Advance(2 * time.Second)
	if !tm.Fire(clock.Now()) {
		t.Fatal("attempt 1 timer failed to fire")
	}

	waitFor(t, "carried peer blip settles loaded on attempt 1", func() bool {
		row := modelState(*lib.Snapshot(), testModel)
		st := lib.CrashAutoRestartStatus(testModel)
		return row != nil && row.State == "loaded" && !st.PendingRestart
	})
	if got := timers.count(); got != 1 {
		t.Fatalf("timers=%d, want 1 (carried failed row must not schedule attempt 2)", got)
	}
	if got := owner.loadCalls.Load(); got != 1 {
		t.Fatalf("load calls=%d, want 1", got)
	}
}

func TestR3SweeperRefreshesUnavailableAggregateDuringBackoffWait(t *testing.T) {
	t.Parallel()
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	backend := newR3StubBackend(backendModelRow(testModel, "loaded", "", ""))
	record := &recorder{}
	lib := New(Options{
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		Publish:           record.publish,
		RuntimeChanged:    record.runtimeChanged,
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
		Now:               clock.Now,
	})
	lib.configureCrashAutoRestartForTest(deterministicCrashPolicy(), timers.NewTimer)
	t.Cleanup(lib.Close)

	lib.Refresh(context.Background())
	backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)

	// Aggregate snapshot becomes unavailable while attempt 1 is still waiting
	// on its backoff timer (not yet in flight).
	backend.SetAvailable(false)
	lib.Refresh(context.Background())
	if cur := lib.Snapshot(); cur != nil && cur.Available {
		t.Fatalf("precondition unavailable failed: %+v", cur)
	}

	// Backend recovers on its own before the backoff timer fires. A sweeper
	// tick must refresh the unavailable aggregate instead of exiting early.
	backend.SetModel(backendModelRow(testModel, "loaded", "", ""))
	backend.SetAvailable(true)
	lib.checkLoadedModelsHealthForAutoRestart()

	cur := lib.Snapshot()
	row := modelState(*cur, testModel)
	if !cur.Available || row == nil || row.State != "loaded" {
		t.Fatalf("sweeper failed to refresh unavailable aggregate during backoff wait: snap=%+v row=%+v", cur, row)
	}
	if st := lib.CrashAutoRestartStatus(testModel); st.PendingRestart {
		t.Fatalf("pending restart not cancelled after sweeper observed loaded recovery: %+v", st)
	}
	if !tm.Stopped() {
		t.Fatal("pending backoff timer was not stopped after sweeper observed loaded recovery")
	}
}

func TestR3PostLoadRefreshRetryAbortsOnExplicitUnload(t *testing.T) {
	t.Parallel()
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	retryEntered := make(chan struct{}, 1)
	backend := &r3FlakyPostLoadBackend{
		r3StubBackend: newR3StubBackend(backendModelRow(testModel, "loaded", "", "")),
		onFailedSnapshot: func(callNum int32) {
			// Call 1 is the worker's own post-load Refresh; call 2 is the first
			// fenced settlement retry inside executeCrashAutoRestartLoad.
			if callNum == 2 {
				select {
				case retryEntered <- struct{}{}:
				default:
				}
			}
		},
	}
	record := &recorder{}
	lib := New(Options{
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		Publish:           record.publish,
		RuntimeChanged:    record.runtimeChanged,
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
		Now:               clock.Now,
	})
	lib.configureCrashAutoRestartForTest(deterministicCrashPolicy(), timers.NewTimer)
	t.Cleanup(lib.Close)

	lib.Refresh(context.Background())
	backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)

	backend.failPostLoadSnapshots.Store(10)
	clock.Advance(2 * time.Second)
	if !tm.Fire(clock.Now()) {
		t.Fatal("attempt 1 timer failed to fire")
	}
	select {
	case <-retryEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for post-load refresh retry loop")
	}

	// Explicit unload must cancel the retry loop immediately, settle the
	// reservation, unload the model, and disarm crash auto-restart.
	backend.failPostLoadSnapshots.Store(0)
	refusal, answered := lib.Act(context.Background(), Action{Name: ActionUnload, Model: testModel}, time.Now().Add(10*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("explicit unload during post-load refresh retry failed: answered=%v refusal=%+v", answered, refusal)
	}
	row := modelState(*lib.Snapshot(), testModel)
	if row == nil || row.State != "idle" {
		t.Fatalf("model did not settle idle after explicit unload: row=%+v", row)
	}
	if st := lib.CrashAutoRestartStatus(testModel); st.DesiredLoaded || st.PendingRestart || st.InFlightRestart {
		t.Fatalf("crash auto-restart remained armed after explicit unload: %+v", st)
	}
}
