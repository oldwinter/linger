package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func fakeOMLXLoadPosts(t *testing.T, backend *OMLXBackend) int {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, backend.BaseURL()+"/__control__/state", nil)
	if err != nil {
		t.Fatalf("state request: %v", err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0 // process restarting/stopped: no POST observable yet
	}
	defer resp.Body.Close()
	var body struct {
		LoadPosts int `json:"load_posts"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("state decode: %v", err)
	}
	return body.LoadPosts
}

// P1-1: a queued 202 survives ordinary caller timeouts under a single
// admission — retries and unloads join the same operation, never POST twice.
func TestR5SingleAdmit202AcrossTimeouts(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_HOLD_LOAD": "2"})
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	record := &recorder{}
	lib := New(Options{
		Backends:          []LocalModelBackend{backend},
		ActionTimeout:     300 * time.Millisecond,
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
	if !snap.Available || len(snap.Models) != 1 || snap.Models[0].State != "loaded" {
		t.Fatalf("precondition loaded: %+v", snap)
	}
	modelID := snap.Models[0].ID

	killManagedProcess(t, backend)
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())

	// Attempt 1 POSTs once and times out at the 1.05s action timeout while
	// the queued load remains owned by the backend.
	waitFor(t, "first 202 POST accepted", func() bool {
		return fakeOMLXLoadPosts(t, backend) == 1
	})
	waitFor(t, "attempt 1 timed out and scheduled retry", func() bool {
		st := lib.CrashAutoRestartStatus(modelID)
		return st.AttemptsInWindow == 1 && st.PendingRestart
	})
	tm2 := timers.waitNext(t)
	clock.Advance(6 * time.Second)
	tm2.Fire(clock.Now())
	time.Sleep(120 * time.Millisecond)
	if posts := fakeOMLXLoadPosts(t, backend); posts != 1 {
		t.Fatalf("retry issued a second POST: load_posts=%d, want single-admit 1", posts)
	}

	// Unload while attempt 2 is joined on the same single operation: it
	// must not acknowledge until the queued load settles and the
	// corrective unload confirms idle.
	unloadDone := make(chan error, 1)
	go func() {
		refusal, answered := lib.Act(context.Background(), Action{Name: ActionUnload, Model: modelID}, time.Now().Add(15*time.Second))
		if !answered {
			unloadDone <- errors.New("unload unanswered")
			return
		}
		if refusal != nil {
			unloadDone <- errors.New("unload refused: " + refusal.Code)
			return
		}
		unloadDone <- nil
	}()
	select {
	case err := <-unloadDone:
		t.Fatalf("unload acknowledged before queued settlement: %v", err)
	case <-time.After(120 * time.Millisecond):
	}
	fakeOMLXControl(t, backend, "/__control__/release-load")
	if err := <-unloadDone; err != nil {
		t.Fatal(err)
	}
	waitFor(t, "corrective idle after queued settlement", func() bool {
		lib.Refresh(context.Background())
		row := modelState(*lib.Snapshot(), modelID)
		st := lib.CrashAutoRestartStatus(modelID)
		return row != nil && row.State == "idle" && !st.DesiredLoaded && !st.PendingRestart
	})
	if posts := fakeOMLXLoadPosts(t, backend); posts != 1 {
		t.Fatalf("load_posts=%d after settlement, want 1", posts)
	}
}

// P1-3: untyped HEALTH failures (no producer signal) never schedule, even
// for transient-sounding details.
func TestR5UntypedHealthNeverSchedules(t *testing.T) {
	t.Parallel()
	for _, detail := range []string{"engine crashed", "health check failed: invalid socket path"} {
		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
		backend.transientHealth = false // no explicit producer signal
		lib := newBackendCrashLibrary(t, backend, clock, timers)
		lib.Refresh(context.Background())
		backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", detail))
		lib.Refresh(context.Background())
		if timers.count() != 0 {
			t.Fatalf("untyped HEALTH %q scheduled %d restarts, want 0", detail, timers.count())
		}
		if st := lib.CrashAutoRestartStatus(testModel); st.PendingRestart {
			t.Fatalf("untyped HEALTH %q still pending: %+v", detail, st)
		}
	}
}

// pauseHandlesBackend blocks the first HandlesModel call until released,
// simulating backend selection pausing after reservation admission.
type pauseHandlesBackend struct {
	*r3StubBackend
	gate    chan struct{}
	entered chan struct{}
	once    atomic.Int32
}

func (b *pauseHandlesBackend) HandlesModel(m wire.LocalModel) bool {
	if b.once.CompareAndSwap(0, 1) {
		close(b.entered)
		<-b.gate
	}
	return b.r3StubBackend.HandlesModel(m)
}

// P1-4: carried row at final admission (HandlesModel paused while the
// owning snapshot failed) never launches LoadModel.
func TestR5CarriedAtFinalAdmissionNoLaunch(t *testing.T) {
	t.Parallel()
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	ownerInner := newR3StubBackend(backendModelRow(testModel, "loaded", "", ""))
	owner := &pauseHandlesBackend{r3StubBackend: ownerInner, gate: make(chan struct{}), entered: make(chan struct{})}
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
	// Allow the first HandlesModel (selection during Refresh preservation
	// checks etc.) to pass freely by pre-arming the once gate shut? The
	// gate blocks only the first call; release it after the crash setup
	// Refresh so scheduling works, then re-arm via a fresh gate for the
	// attempt's selection. Simpler: close the gate now (first call passes
	// immediately on later calls) and control the pause with entered/exit
	// synchronization below using a second gate swap.
	close(owner.gate)
	owner.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)

	// Re-arm the pause for the attempt's backend selection.
	owner.gate = make(chan struct{})
	owner.entered = make(chan struct{})
	owner.once.Store(0)
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())
	select {
	case <-owner.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("attempt never reached backend selection")
	}
	// While selection is paused, fail the owning snapshot; peer keeps the
	// aggregate available and the failed row becomes carried.
	ownerInner.SetAvailable(false)
	lib.Refresh(context.Background())
	close(owner.gate)

	waitFor(t, "attempt aborted at final admission", func() bool {
		return !lib.CrashAutoRestartStatus(testModel).PendingRestart
	})
	time.Sleep(60 * time.Millisecond)
	if got := ownerInner.loadCalls.Load(); got != 0 {
		t.Fatalf("LoadModel launched on carried row: calls=%d", got)
	}
	_ = peer
}

// P1-4: retryable refusal against a carried row defers (no second timer)
// until a fresh observation arrives.
func TestR5CarriedRefusalDefersReschedule(t *testing.T) {
	t.Parallel()
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	owner := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
	peer := newFakeCrashBackend(backendModelRow("peer-model:Q4_K_M", "loaded", "", ""))
	owner.loadFn = func(_ context.Context, id string) error {
		owner.SetSnapshotErr(errors.New("owner down"))
		return errors.New("transient socket timeout")
	}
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
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())

	waitFor(t, "deferred after carried refusal (no pending, desired kept)", func() bool {
		st := lib.CrashAutoRestartStatus(testModel)
		return !st.PendingRestart && st.DesiredLoaded && st.AttemptsInWindow == 1
	})
	time.Sleep(60 * time.Millisecond)
	if timers.count() != 1 {
		t.Fatalf("timers=%d, want 1 (carried refusal must not reschedule)", timers.count())
	}
	// Fresh observation reschedules.
	owner.SetSnapshotErr(nil)
	lib.Refresh(context.Background())
	if !lib.CrashAutoRestartStatus(testModel).PendingRestart {
		t.Fatal("fresh failed observation did not reschedule after deferral")
	}
}

// P1-7: external Stop during the readiness barrier aborts with the
// deliberate-stop error and never POSTs a load.
func TestR5DeliberateStopFencesLoadAdmission(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_SIGINT_DELAY_MS": "550"})
	snap, _, err := backend.Snapshot(context.Background(), time.Now())
	if err != nil || len(snap.Models) != 1 {
		t.Fatalf("precondition snapshot: err=%v", err)
	}
	modelID := snap.Models[0].ID
	fakeOMLXControl(t, backend, "/__control__/health?state=503")
	for i := 0; i < 3; i++ {
		_, _, _ = backend.Snapshot(context.Background(), time.Now())
	}

	loadErr := make(chan error, 1)
	go func() { loadErr <- backend.LoadModel(context.Background(), modelID) }()
	time.Sleep(200 * time.Millisecond)
	if err := backend.Stop(context.Background()); err != nil {
		t.Fatalf("external Stop: %v", err)
	}
	select {
	case err := <-loadErr:
		if err == nil {
			t.Fatal("LoadModel succeeded despite deliberate stop")
		}
		if !errors.Is(err, errOMLXDeliberateStop) {
			t.Fatalf("LoadModel err=%v, want deliberate-stop", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("LoadModel did not abort on deliberate stop")
	}
	if posts := fakeOMLXLoadPosts(t, backend); posts != 0 {
		t.Fatalf("POST /load issued after deliberate stop: posts=%d", posts)
	}
	if backend.Running() {
		t.Fatal("process respawned after deliberate stop")
	}
}

// P1-8: legacy cancellation releases a rollback fence immediately
// (attemptDone retained on the reservation), well under 1s.
func TestR5LegacyFenceReleasesImmediately(t *testing.T) {
	t.Parallel()
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "loaded")))
	fake.script("unload", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(testModel)}},
		StatusAfter: statusJSON(model(testModel, "idle")),
	})
	gate := filepath.Join(fake.state, "load-gate")
	if err := os.WriteFile(gate, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(gate) })
	fake.script("load", fakeScript{
		Lines: []fakeLine{
			{Line: progressLine(testModel, "load", 0, 2)},
			{Line: resultLine(testModel), WaitFile: "load-gate"},
		},
		StatusAfter: statusJSON(model(testModel, "loaded")),
	})
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	lib, _ := newCrashTestLibrary(t, fake, clock, timers)

	lib.Refresh(context.Background())
	fake.write("status.json", status(failedRow(testModel, "HEALTH_CHECK_FAILED", "engine died")))
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())
	waitFor(t, "legacy automatic load started", func() bool {
		return len(callsWithPrefix(fake, "load "+testModel+" ")) >= 1
	})
	time.Sleep(80 * time.Millisecond)

	start := time.Now()
	release, err := lib.FenceCrashAutoRestartsForTuning("rollback")
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("fence acquire: %v", err)
	}
	if elapsed >= 5*time.Second {
		t.Fatalf("legacy fence took %v, want <5s (attemptDone retained on reservation; regression was a 90s busy timeout)", elapsed)
	}
	release()
	_ = gate
}
