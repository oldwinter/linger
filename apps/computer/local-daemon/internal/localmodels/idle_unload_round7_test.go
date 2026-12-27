package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type round7BlockingUnloadBackend struct {
	mu       sync.Mutex
	loaded   map[string]bool
	started  chan string
	release  chan struct{}
	unloads  []string
	failNext bool
}

func (b *round7BlockingUnloadBackend) Name() string { return "blocking-stub" }

func (b *round7BlockingUnloadBackend) Snapshot(context.Context, time.Time) (wire.LocalModelsSnapshot, []DirectPiModelSpec, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	models := make([]wire.LocalModel, 0, len(b.loaded))
	for id, isLoaded := range b.loaded {
		state := "idle"
		if isLoaded {
			state = "loaded"
		}
		models = append(models, wire.LocalModel{
			ID:      id,
			Name:    id,
			Engine:  "blocking-stub",
			State:   state,
			PiModel: "localmodels-lib-" + id + "/" + id,
		})
	}
	return wire.LocalModelsSnapshot{Available: true, Models: models}, nil, nil
}

func (b *round7BlockingUnloadBackend) Healthy(context.Context) bool                  { return true }
func (b *round7BlockingUnloadBackend) SupportsNativeJSONSchema(wire.LocalModel) bool { return false }
func (b *round7BlockingUnloadBackend) Close(context.Context) error                   { return nil }
func (b *round7BlockingUnloadBackend) HandlesModel(row wire.LocalModel) bool {
	return row.Engine == "blocking-stub"
}
func (b *round7BlockingUnloadBackend) IsModelPinned(string) bool { return false }

func (b *round7BlockingUnloadBackend) UnloadModel(ctx context.Context, modelID string) error {
	select {
	case b.started <- modelID:
	default:
	}
	select {
	case <-b.release:
	case <-ctx.Done():
		return ctx.Err()
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.unloads = append(b.unloads, modelID)
	if b.failNext {
		b.failNext = false
		return errors.New("simulated unload error")
	}
	b.loaded[modelID] = false
	return nil
}

func TestConcurrentDoubleUnloadSingleFlightAndRefCountBarrier(t *testing.T) {
	t.Parallel()
	const modelA = "qwen3-r7-double"
	const piModelA = "localmodels-lib-" + modelA + "/" + modelA

	backend := &round7BlockingUnloadBackend{
		loaded:  map[string]bool{modelA: true},
		started: make(chan string, 4),
		release: make(chan struct{}),
	}
	lib := New(Options{
		StateDirectory: t.TempDir(),
		ActionTimeout:  5 * time.Second,
		Backends:       []LocalModelBackend{backend},
	})
	defer lib.Close()
	lib.Refresh(t.Context())

	// Start Unload #1 (blocks inside backend.UnloadModel holding reservation).
	unload1Done := make(chan *wire.LocalModelActionRefusal, 1)
	go func() {
		refusal, _ := lib.Act(t.Context(), Action{Name: ActionUnload, Model: modelA}, time.Now().Add(5*time.Second))
		unload1Done <- refusal
	}()

	select {
	case got := <-backend.started:
		if got != modelA {
			t.Fatalf("unload1 started %q, want %q", got, modelA)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for unload #1 to enter backend")
	}

	// Concurrent Unload #2 (both non-force and force) MUST be rejected with
	// CodeModelBusy and MUST NOT clear Unload #1's unloading reservation.
	for _, force := range []bool{false, true} {
		refusal2, answered2 := lib.Act(t.Context(), Action{Name: ActionUnload, Model: modelA, Force: force}, time.Now().Add(2*time.Second))
		if !answered2 || refusal2 == nil || refusal2.Code != CodeModelBusy {
			t.Fatalf("concurrent unload #2 (force=%v) = (%+v, %v), want CodeModelBusy", force, refusal2, answered2)
		}
	}

	// After concurrent Unload #2 failed/returned, Unload #1's barrier MUST
	// remain active: AcquireUseChecked MUST still refuse leasing model A.
	if !lib.HasPendingUnload() {
		t.Fatal("expected HasPendingUnload()=true while unload #1 is still running")
	}
	if _, rel, ok := lib.AcquireUseChecked(piModelA); ok {
		rel()
		t.Fatal("AcquireUseChecked bypassed unload #1 barrier after unload #2 returned")
	}

	// Verify counted unloading barrier: if two nested marks exist, clearing one
	// must NOT clear the barrier or allow leasing until the second clears too.
	lib.mu.Lock()
	lib.markUnloadingLocked(modelA)
	lib.clearUnloadingLocked(modelA)
	stillUnloading := lib.isUnloadingLocked(modelA)
	lib.mu.Unlock()
	if !stillUnloading {
		t.Fatal("ref-counted clearUnloadingLocked prematurely cleared barrier held by unload #1")
	}

	close(backend.release)
	select {
	case refusal1 := <-unload1Done:
		if refusal1 != nil {
			t.Fatalf("unload #1 returned unexpected refusal: %+v", refusal1)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for unload #1 to complete")
	}
	if lib.HasPendingUnload() {
		t.Fatal("expected HasPendingUnload()=false after unload #1 finished")
	}
	backend.mu.Lock()
	defer backend.mu.Unlock()
	if len(backend.unloads) != 1 {
		t.Fatalf("expected exactly 1 backend unload call (single-flight), got %v", backend.unloads)
	}
}

// The fake tool resolves WaitFile under its state directory and resumes on removal.
func holdUnloadTestGate(t *testing.T, fake *fakeTool, name string) func() {
	t.Helper()
	fake.write(name, true)
	return sync.OnceFunc(func() {
		if err := os.Remove(filepath.Join(fake.state, name)); err != nil {
			t.Fatal(err)
		}
	})
}

func TestLoadWithUnloadFirstAtomicallyReservesAndBlocksConcurrentLeases(t *testing.T) {
	t.Parallel()
	const modelB = "qwen3-r7-target-b:Q4_K_M"
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "loaded"), model(modelB, "idle")))

	const gateFile = "release-load.gate"
	releaseGate := holdUnloadTestGate(t, fake, gateFile)
	defer releaseGate()
	afterStatus, _ := json.Marshal(status(model(testModel, "idle"), model(modelB, "loaded")))
	fake.script("load", fakeScript{
		Lines: []fakeLine{
			{Line: progressLine(modelB, "load", 10, 100)},
			{WaitFile: gateFile, Line: resultLine(modelB)},
		},
		StatusAfter: afterStatus,
	})

	record := &recorder{}
	lib := newIdleTestLibrary(t, fake, record, newTestClock(time.Now()), 0, time.Hour)
	lib.Refresh(t.Context())

	// Start Load B with UnloadFirst=[testModel]. The load job stays paused on
	// gateFile after its first progress event so we can inspect the reservation
	// window before --unload completes.
	refusal, answered := lib.Act(t.Context(), Action{
		Name:        ActionLoad,
		Model:       modelB,
		UnloadFirst: []string{testModel},
	}, soon())
	if !answered || refusal != nil {
		t.Fatalf("ActionLoad(UnloadFirst=[%s]) = (%+v, %v), want (nil, true)", testModel, refusal, answered)
	}

	// While Load B (with UnloadFirst=[testModel]) is running, testModel MUST
	// remain atomically reserved in l.unloading: new leases MUST be blocked and
	// concurrent unloads MUST be refused with CodeModelBusy.
	if !lib.HasPendingUnload() {
		t.Fatal("expected HasPendingUnload()=true while Load B UnloadFirst is in flight")
	}
	if _, rel, ok := lib.AcquireUseChecked(testPiModel); ok {
		rel()
		t.Fatal("AcquireUseChecked leased testModel during Load B UnloadFirst reservation window")
	}
	unloadRefusal, unloadAnswered := lib.Act(t.Context(), Action{Name: ActionUnload, Model: testModel}, soon())
	if !unloadAnswered || unloadRefusal == nil || unloadRefusal.Code != CodeModelBusy {
		t.Fatalf("concurrent unload during Load B UnloadFirst = (%+v, %v), want CodeModelBusy", unloadRefusal, unloadAnswered)
	}

	// Release the load job and wait for superviseJob + final Refresh + reservation release.
	releaseGate()
	waitCtx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if err := lib.WaitPendingUnloads(waitCtx); err != nil {
		t.Fatalf("WaitPendingUnloads after Load B completion: %v", err)
	}
	if lib.HasPendingUnload() {
		t.Fatal("expected HasPendingUnload()=false after Load B completed")
	}
}

func TestSubscriptionSwitchUnloadProtectsActiveLease(t *testing.T) {
	t.Parallel()
	const modelA = "qwen3-r7-sub"
	const piModelA = "localmodels-lib-" + modelA + "/" + modelA

	backend := &round7BlockingUnloadBackend{
		loaded:  map[string]bool{modelA: true},
		started: make(chan string, 4),
		release: make(chan struct{}),
	}
	close(backend.release)

	stateDir := t.TempDir()
	lib := New(Options{
		StateDirectory: stateDir,
		ActionTimeout:  2 * time.Second,
		Backends:       []LocalModelBackend{backend},
	})
	defer lib.Close()
	lib.Refresh(t.Context())

	leasedModel, releaseLease, ok := lib.AcquireUseChecked(piModelA)
	if !ok || leasedModel != piModelA {
		t.Fatalf("AcquireUseChecked = (%q, _, %v), want (%q, _, true)", leasedModel, ok, piModelA)
	}

	// Switch model source to subscription mode while model A is actively leased.
	src := NewModelSource(ModelSourceOptions{
		StateDirectory: stateDir,
		Library:        lib,
		VerifySubscriptionRuntime: func(context.Context, string) error {
			return nil
		},
	})
	if _, err := src.Apply(t.Context(), ModelSourceApply{
		Mode:    "subscription",
		Runtime: "claude",
	}); err != nil {
		releaseLease()
		t.Fatalf("ModelSource.Apply(subscription): %v", err)
	}

	backend.mu.Lock()
	unloadsWhileLeased := len(backend.unloads)
	stillLoaded := backend.loaded[modelA]
	backend.mu.Unlock()
	if unloadsWhileLeased != 0 || !stillLoaded {
		releaseLease()
		t.Fatalf("subscription switch unloaded actively leased model A: unloads=%d stillLoaded=%v", unloadsWhileLeased, stillLoaded)
	}
	if !lib.IsModelLoadedReady(piModelA) {
		releaseLease()
		t.Fatal("expected leased model A to remain loaded & ready during subscription switch")
	}

	// Once the lease is released, UnloadAllLoaded cleanly unloads model A.
	releaseLease()
	lib.UnloadAllLoaded(t.Context())
	backend.mu.Lock()
	unloadsAfterRelease := len(backend.unloads)
	loadedAfterRelease := backend.loaded[modelA]
	backend.mu.Unlock()
	if unloadsAfterRelease != 1 || loadedAfterRelease {
		t.Fatalf("expected UnloadAllLoaded to unload idle model A after lease release, unloads=%d loaded=%v", unloadsAfterRelease, loadedAfterRelease)
	}
}

func TestHealthCheckFailedResetBeforeLoadRespectsActiveLeaseAndReservesUnload(t *testing.T) {
	t.Parallel()
	fake := newFakeTool(t)
	failedRow := model(testModel, "failed")
	failedRow["error"] = map[string]any{
		"code":   "HEALTH_CHECK_FAILED",
		"detail": "loopback health probe failed",
	}
	fake.write("status.json", status(failedRow))

	idleAfter, _ := json.Marshal(status(model(testModel, "idle")))
	loadedAfter, _ := json.Marshal(status(model(testModel, "loaded")))
	const gateFile = "release-reset.gate"
	releaseGate := holdUnloadTestGate(t, fake, gateFile)
	defer releaseGate()
	fake.script("unload", fakeScript{
		Lines:       []fakeLine{{WaitFile: gateFile, Line: resultLine(testModel)}},
		StatusAfter: idleAfter,
	})
	fake.script("load", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(testModel)}},
		StatusAfter: loadedAfter,
	})

	record := &recorder{}
	lib := newIdleTestLibrary(t, fake, record, newTestClock(time.Now()), 0, time.Hour)
	lib.Refresh(t.Context())

	// Simulate an active use lease still held on testModel when state flips to
	// HEALTH_CHECK_FAILED: non-force load MUST NOT bypass activeLeases to run
	// reset-unload out from under the active lease holder.
	lib.mu.Lock()
	lib.activity[testModel] = &modelActivity{activeLeases: 1, lastUsedAt: time.Now()}
	lib.mu.Unlock()

	refusal, answered := lib.Act(t.Context(), Action{Name: ActionLoad, Model: testModel}, soon())
	if !answered || refusal == nil || refusal.Code != CodeModelBusy {
		t.Fatalf("HEALTH_CHECK_FAILED reset-before-load while leased = (%+v, %v), want CodeModelBusy", refusal, answered)
	}
	if calls := callsWithPrefix(fake, "unload "); len(calls) != 0 {
		t.Fatalf("reset-before-load executed unload while leased: %v", calls)
	}

	// Release active lease; now load starts reset-unload and MUST hold an
	// unloading reservation while reset-unload runs (blocking concurrent unload).
	lib.mu.Lock()
	lib.activity[testModel].activeLeases = 0
	lib.mu.Unlock()

	loadDone := make(chan *wire.LocalModelActionRefusal, 1)
	go func() {
		r, _ := lib.Act(t.Context(), Action{Name: ActionLoad, Model: testModel}, time.Now().Add(5*time.Second))
		loadDone <- r
	}()

	waitFor(t, "the reset-unload tool to start", func() bool {
		return len(callsWithPrefix(fake, "unload ")) > 0
	})
	if !lib.HasPendingUnload() {
		t.Fatal("expected HEALTH_CHECK_FAILED reset-unload to hold HasPendingUnload() reservation")
	}
	concurrentRefusal, concurrentAnswered := lib.Act(t.Context(), Action{Name: ActionUnload, Model: testModel}, soon())
	if !concurrentAnswered || concurrentRefusal == nil || concurrentRefusal.Code != CodeModelBusy {
		t.Fatalf("concurrent unload during HEALTH_CHECK_FAILED reset = (%+v, %v), want CodeModelBusy", concurrentRefusal, concurrentAnswered)
	}

	releaseGate()
	select {
	case r := <-loadDone:
		if r != nil {
			t.Fatalf("load after HEALTH_CHECK_FAILED reset returned unexpected refusal: %+v", r)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for load after HEALTH_CHECK_FAILED reset")
	}
	if calls := callsWithPrefix(fake, "unload "); len(calls) != 1 {
		t.Fatalf("expected exactly 1 reset-unload call after lease release, got %v", calls)
	}
}
