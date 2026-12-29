package localmodels

import (
	"context"
	"errors"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// P1-1: queued HTTP 202 ownership is never dropped on missing polls or
// timeouts; every deadline-bounded unload retry stays MODEL_BUSY until
// confirmed settlement + corrective unload.
func TestR4QueuedMissing202RetryStaysBusy(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_HOLD_LOAD": "3"})
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	lib := newOMLXCrashLibrary(t, backend, clock, timers)

	snap := lib.Refresh(context.Background())
	if !snap.Available || len(snap.Models) != 1 || snap.Models[0].State != "loaded" {
		t.Fatalf("precondition loaded: %+v", snap)
	}
	modelID := snap.Models[0].ID

	killManagedProcess(t, backend)
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())
	// Attempt restarts the process and POSTs the queued (hidden) load.
	waitFor(t, "process restarted, queued load accepted (row hidden)", func() bool {
		if !backend.Running() {
			return false
		}
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		if !backend.Healthy(ctx) {
			return false
		}
		snap := lib.Refresh(context.Background())
		if !snap.Available {
			return false
		}
		return modelState(snap, modelID) == nil // omitted from status while queued
	})

	// Two deadline-bounded unload attempts while queued: both busy.
	for attempt := 1; attempt <= 2; attempt++ {
		deadline := time.Now().Add(150 * time.Millisecond)
		refusal, answered := lib.Act(context.Background(), Action{Name: ActionUnload, Model: modelID}, deadline)
		if !answered || refusal == nil || refusal.Code != CodeModelBusy {
			t.Fatalf("attempt %d unanswered/busy mismatch: refusal=%+v answered=%v", attempt, refusal, answered)
		}
	}

	// Release the queued load: it lands loaded, then reconciliation must
	// corrective-unload before a retry can acknowledge idle.
	fakeOMLXControl(t, backend, "/__control__/release-load")
	waitFor(t, "corrective unload after queued settlement", func() bool {
		lib.Refresh(context.Background())
		row := modelState(*lib.Snapshot(), modelID)
		st := lib.CrashAutoRestartStatus(modelID)
		return row != nil && row.State == "idle" && !st.DesiredLoaded && !st.PendingRestart
	})
	refusal, answered := lib.Act(context.Background(), Action{Name: ActionUnload, Model: modelID}, time.Now().Add(10*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("post-settlement unload = (%+v, %v), want accepted", refusal, answered)
	}
	row := modelState(*lib.Snapshot(), modelID)
	if row == nil || row.State != "idle" {
		t.Fatalf("queued load undid unload: %+v", row)
	}
}

// P1-4: carried failed row (owning backend down, healthy peer) never launches.
func TestR4CarriedFailedRowNoLaunch(t *testing.T) {
	t.Parallel()
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	owner := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
	peer := newFakeCrashBackend(backendModelRow("peer-model:Q4_K_M", "loaded", "", ""))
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

	// Owner snapshot fails; peer keeps aggregate available and the failed
	// row is carried forward stale.
	owner.SetSnapshotErr(errors.New("owner down"))
	lib.Refresh(context.Background())
	if st := lib.CrashAutoRestartStatus(testModel); st.PendingRestart {
		t.Fatalf("carried failed row kept restart pending: %+v", st)
	}
	clock.Advance(10 * time.Second)
	tm.Fire(clock.Now())
	time.Sleep(60 * time.Millisecond)
	if got := owner.LoadCallCount(); got != 0 {
		t.Fatalf("carried failed row launched LoadModel: calls=%d", got)
	}
}

// P1-4 strict success: provisional loaded + retryable load error is not success.
func TestR4ProvisionalLoadedRetryableErrorNotSuccess(t *testing.T) {
	t.Parallel()
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
	var mu sync.Mutex
	var calls int
	backend.loadFn = func(_ context.Context, id string) error {
		mu.Lock()
		calls++
		n := calls
		mu.Unlock()
		backend.SetModel(backendModelRow(id, "loaded", "", "")) // provisional
		if n == 1 {
			return errors.New("transient socket timeout")
		}
		return nil
	}
	lib := newBackendCrashLibrary(t, backend, clock, timers)
	lib.Refresh(context.Background())
	backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())

	// Attempt 1 must finish and schedule attempt 2 — not log/stabilize as
	// success. Checking PendingAttempt == 2 and !InFlightRestart ensures
	// attempt 1's provisional loaded refresh has settled before we publish the
	// real failed row; otherwise Phase 4's early Attempt 1 charge lets this
	// wait return while attempt 1 is still in flight and overwrite the failure.
	waitFor(t, "attempt 2 scheduled after provisional-loaded refusal", func() bool {
		st := lib.CrashAutoRestartStatus(testModel)
		return st.PendingRestart && !st.InFlightRestart && st.PendingAttempt == 2 && st.AttemptsInWindow == 1
	})
	tm2 := timers.waitNext(t)
	// Publish the real failed row (the provisional loaded was a lie), then
	// attempt 2 launches from the fresh failed row.
	backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
	lib.Refresh(context.Background())
	clock.Advance(6 * time.Second)
	tm2.Fire(clock.Now())
	{
		deadline := time.Now().Add(20 * time.Second)
		for {
			row := modelState(*lib.Snapshot(), testModel)
			st := lib.CrashAutoRestartStatus(testModel)
			if row != nil && row.State == "loaded" && !st.PendingRestart && st.AttemptsInWindow == 2 {
				break
			}
			if time.Now().After(deadline) {
				rowState := "<nil>"
				if row != nil {
					rowState = row.State
				}
				t.Fatalf("timed out waiting for attempt 2 succeeds: row=%s pending=%v attempts=%d everLoaded=%v desired=%v", rowState, st.PendingRestart, st.AttemptsInWindow, st.EverLoaded, st.DesiredLoaded)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
}

// P1-7: external Stop during recovery's private stop always wins: no
// replacement child is spawned for the recovery generation.
func TestR4DeliberateStopDuringRecoveryStop(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_SIGINT_DELAY_MS": "550"})
	backend.mu.Lock()
	gen0 := backend.processGeneration
	backend.mu.Unlock()

	type stopResult struct {
		gen     uint64
		stopped bool
		err     error
	}
	recoveryCh := make(chan stopResult, 1)
	go func() {
		genAfter, stopped, err := backend.stopForRecovery(context.Background(), gen0)
		recoveryCh <- stopResult{genAfter, stopped, err}
	}()
	// Let stopForRecovery enter its signal wait (child exits in ~550ms),
	// then land the external Stop inside that window.
	time.Sleep(120 * time.Millisecond)
	if err := backend.Stop(context.Background()); err != nil {
		t.Fatalf("external Stop: %v", err)
	}
	res := <-recoveryCh
	if !res.stopped {
		t.Fatalf("stopForRecovery did not run: %+v", res)
	}
	// The recovery generation must now be stale: spawning for it must fail.
	backend.mu.Lock()
	deliberate := backend.deliberateStop
	backend.mu.Unlock()
	if !deliberate {
		t.Fatal("external deliberate intent was cleared by recovery")
	}
	if err := backend.startInternal(context.Background(), backend.startEnv, res.gen, true); err == nil {
		t.Fatal("replacement spawn succeeded for stale recovery generation after external Stop")
	}
	if backend.Running() {
		t.Fatal("replacement child spawned despite external Stop winning")
	}
}

// P1-8: reservation worker completion is retained across a busy unload;
// fence/second-unload retries keep waiting until the worker exits.
func TestR4BusyUnloadRetryWaitsForWorker(t *testing.T) {
	t.Parallel()
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
	release := make(chan struct{})
	entered := make(chan struct{}, 1)
	backend.loadFn = func(_ context.Context, id string) error {
		select {
		case entered <- struct{}{}:
		default:
		}
		<-release
		backend.SetModel(backendModelRow(id, "loaded", "", ""))
		return nil
	}
	lib := newBackendCrashLibrary(t, backend, clock, timers)
	lib.Refresh(context.Background())
	backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("automatic load never entered")
	}

	// First unload: short deadline -> answered MODEL_BUSY before expiry.
	refusal, answered := lib.Act(context.Background(), Action{Name: ActionUnload, Model: testModel}, time.Now().Add(550*time.Millisecond))
	if !answered || refusal == nil || refusal.Code != CodeModelBusy {
		t.Fatalf("first unload = (%+v, %v), want answered MODEL_BUSY", refusal, answered)
	}

	// Second unload in flight: must not succeed while worker still held.
	done := make(chan error, 1)
	go func() {
		r, ans := lib.Act(context.Background(), Action{Name: ActionUnload, Model: testModel}, time.Now().Add(10*time.Second))
		if !ans {
			done <- errors.New("second unload unanswered")
			return
		}
		if r != nil {
			done <- errors.New("second unload refused: " + r.Code)
			return
		}
		done <- nil
	}()
	select {
	case err := <-done:
		t.Fatalf("second unload returned while worker still live: %v", err)
	case <-time.After(400 * time.Millisecond):
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	waitFor(t, "worker reconciled idle after retry", func() bool {
		row := modelState(*lib.Snapshot(), testModel)
		st := lib.CrashAutoRestartStatus(testModel)
		return row != nil && row.State == "idle" && !st.DesiredLoaded
	})
	if got := backend.LoadCallCount(); got != 1 {
		t.Fatalf("load calls=%d, want 1", got)
	}
}
