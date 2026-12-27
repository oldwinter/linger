package localmodels

import (
	"context"
	"errors"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// r3StubBackend is a switchable-snapshot backend for unavailable-row probes.
type r3StubBackend struct {
	mu        sync.Mutex
	available bool
	rows      map[string]wire.LocalModel
	loadCalls atomic.Int32
}

func newR3StubBackend(models ...wire.LocalModel) *r3StubBackend {
	rows := make(map[string]wire.LocalModel, len(models))
	for _, m := range models {
		rows[m.ID] = m
	}
	return &r3StubBackend{available: true, rows: rows}
}

func (b *r3StubBackend) Name() string { return EngineOMLX }
func (b *r3StubBackend) Healthy(context.Context) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.available
}
func (b *r3StubBackend) SupportsNativeJSONSchema(wire.LocalModel) bool { return true }
func (b *r3StubBackend) Close(context.Context) error                   { return nil }
func (b *r3StubBackend) HandlesModel(m wire.LocalModel) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	_, ok := b.rows[m.ID]
	return ok
}
func (b *r3StubBackend) Snapshot(_ context.Context, now time.Time) (wire.LocalModelsSnapshot, []DirectPiModelSpec, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.available {
		return wire.LocalModelsSnapshot{}, nil, errors.New("stub backend unavailable")
	}
	models := make([]wire.LocalModel, 0, len(b.rows))
	for _, row := range b.rows {
		models = append(models, row)
	}
	return wire.LocalModelsSnapshot{
		Available:  true,
		ObservedAt: now.UTC().Format(time.RFC3339Nano),
		Host:       &wire.LocalModelHost{Platform: "darwin", Arch: "arm64"},
		Pools:      []wire.LocalModelPool{},
		Models:     models,
	}, nil, nil
}
func (b *r3StubBackend) LoadModel(_ context.Context, id string) error {
	b.loadCalls.Add(1)
	b.mu.Lock()
	if row, ok := b.rows[id]; ok {
		row.State = "loaded"
		row.Error = nil
		row.Endpoint = &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:8000/v1"}
		b.rows[id] = row
	}
	b.mu.Unlock()
	return nil
}
func (b *r3StubBackend) UnloadModel(_ context.Context, id string) error {
	b.mu.Lock()
	if row, ok := b.rows[id]; ok {
		row.State = "idle"
		row.Error = nil
		row.Endpoint = nil
		b.rows[id] = row
	}
	b.mu.Unlock()
	return nil
}

// TransientCrashModelIDs mirrors the fakeCrashBackend fixture signal:
// clean HEALTH_CHECK_FAILED rows are transient-signaled.
func (b *r3StubBackend) TransientCrashModelIDs() []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	var ids []string
	for id, row := range b.rows {
		if row.State == "failed" && row.Error != nil && row.Error.Code == "HEALTH_CHECK_FAILED" && crashFailureKindForError(row.Error) == crashKindUnknown {
			ids = append(ids, id)
		}
	}
	return ids
}

func (b *r3StubBackend) SetAvailable(v bool) {
	b.mu.Lock()
	b.available = v
	b.mu.Unlock()
}
func (b *r3StubBackend) SetModel(m wire.LocalModel) {
	b.mu.Lock()
	b.rows[m.ID] = m
	b.mu.Unlock()
}

// P1-4: no launch I/O on an unavailable aggregate snapshot.
func TestR3UnavailableBeforeLaunch(t *testing.T) {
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

	backend.SetAvailable(false)
	lib.Refresh(context.Background())
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())
	waitFor(t, "attempt aborted on unavailable snapshot", func() bool {
		return !lib.CrashAutoRestartStatus(testModel).PendingRestart
	})
	time.Sleep(50 * time.Millisecond)
	if got := backend.loadCalls.Load(); got != 0 {
		t.Fatalf("LoadModel ran without available current row: calls=%d", got)
	}
}

// P1-4: preserved refusal veto beats a provisional loaded success row.
func TestR3RefusalThenRetry(t *testing.T) {
	t.Parallel()
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
	backend.loadFn = func(_ context.Context, id string) error {
		backend.SetModel(backendModelRow(id, "loaded", "", "")) // provisional
		return errors.New("insufficient VRAM available")
	}
	lib := newBackendCrashLibrary(t, backend, clock, timers)
	lib.Refresh(context.Background())
	backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())

	waitFor(t, "refusal veto aborted despite provisional loaded", func() bool {
		st := lib.CrashAutoRestartStatus(testModel)
		return !st.PendingRestart && !st.DesiredLoaded
	})
	// Publishing the real failed row afterwards must not schedule either:
	// the veto already disarmed the model.
	backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
	lib.Refresh(context.Background())
	time.Sleep(50 * time.Millisecond)
	if timers.count() != 1 {
		t.Fatalf("timers=%d, want 1 (no second load after refusal veto)", timers.count())
	}
	if got := backend.LoadCallCount(); got != 1 {
		t.Fatalf("load calls=%d, want 1", got)
	}
}

// P1-6: peer-carried stale loaded rows never promote tracking.
func TestR3FirstLoadWithPeer(t *testing.T) {
	t.Parallel()
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	owner := newFakeCrashBackend(backendModelRow(testModel, "idle", "", ""))
	peer := newFakeCrashBackend(backendModelRow("peer-model:Q4_K_M", "loaded", "", ""))
	release := make(chan struct{})
	entered := make(chan struct{}, 1)
	owner.loadFn = func(_ context.Context, id string) error {
		owner.SetModel(backendModelRow(id, "loaded", "", "")) // provisional
		select {
		case entered <- struct{}{}:
		default:
		}
		<-release
		owner.SetModel(backendModelRow(id, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
		return nil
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
	errCh := make(chan error, 1)
	go func() { errCh <- lib.EnsureLoadedByID(context.Background(), testModel) }()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("load never entered")
	}
	lib.Refresh(context.Background())
	if st := lib.CrashAutoRestartStatus(testModel); st.EverLoaded || st.DesiredLoaded {
		t.Fatalf("provisional loaded promoted during reservation: %+v", st)
	}
	// Owning backend's settlement read fails while the peer stays healthy:
	// the merged snapshot carries the stale loaded row forward.
	owner.SetSnapshotErr(errors.New("owner backend down"))
	lib.Refresh(context.Background())
	if st := lib.CrashAutoRestartStatus(testModel); st.EverLoaded || st.DesiredLoaded {
		t.Fatalf("peer-carried stale loaded row promoted tracking: %+v", st)
	}
	close(release)
	<-errCh
	lib.Refresh(context.Background())
	if st := lib.CrashAutoRestartStatus(testModel); st.EverLoaded || st.DesiredLoaded {
		t.Fatalf("carried row armed tracking after settlement failure: %+v", st)
	}
	owner.SetSnapshotErr(nil)
	lib.Refresh(context.Background())
	if timers.count() != 0 {
		t.Fatalf("fresh failed row after carried loaded scheduled %d restarts", timers.count())
	}
	if st := lib.CrashAutoRestartStatus(testModel); st.EverLoaded {
		t.Fatalf("everLoaded set from carried row: %+v", st)
	}
}

// P1-8: fence acquire waits for actual worker settlement and propagates a
// busy error instead of entering with a live worker.
func TestR3FenceWorker(t *testing.T) {
	t.Parallel()
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
	release := make(chan struct{})
	entered := make(chan struct{}, 1)
	var mu sync.Mutex
	unloadRecorded := false
	backend.loadFn = func(_ context.Context, id string) error {
		select {
		case entered <- struct{}{}:
		default:
		}
		<-release // ignores cancellation
		backend.SetModel(backendModelRow(id, "loaded", "", ""))
		return nil
	}
	backend.unloadFn = func(_ context.Context, id string) error {
		mu.Lock()
		unloadRecorded = true
		mu.Unlock()
		backend.SetModel(backendModelRow(id, "idle", "", ""))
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

	type fenceResult struct {
		release func()
		err     error
	}
	fenceCh := make(chan fenceResult, 1)
	go func() {
		releaseFn, err := lib.FenceCrashAutoRestartsForTuning("runtime_restart_tuning")
		fenceCh <- fenceResult{releaseFn, err}
	}()
	// Fence must NOT return while the worker ignores cancellation.
	select {
	case res := <-fenceCh:
		t.Fatalf("fence returned while worker still live: %+v", res.err)
	case <-time.After(600 * time.Millisecond):
	}
	close(release)
	var res fenceResult
	select {
	case res = <-fenceCh:
	case <-time.After(10 * time.Second):
		t.Fatal("fence never returned after worker settlement")
	}
	if res.err != nil {
		t.Fatalf("fence acquire after settlement: %v", res.err)
	}
	mu.Lock()
	recorded := unloadRecorded
	mu.Unlock()
	if !recorded {
		t.Fatal("corrective unload did not complete before fence returned")
	}
	if got := backend.LoadCallCount(); got != 1 {
		t.Fatalf("load calls=%d, want 1", got)
	}
	res.release()
}

// P1-1 (deadline): a synchronous worker held past the caller deadline
// yields answered MODEL_BUSY before the deadline, not an expiry.
func TestR2LateBackendAfterUnload(t *testing.T) {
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

	start := time.Now()
	deadline := start.Add(450 * time.Millisecond)
	refusal, answered := lib.Act(context.Background(), Action{Name: ActionUnload, Model: testModel}, deadline)
	elapsed := time.Since(start)
	if !answered {
		t.Fatalf("unload expired unanswered after %v (want answered MODEL_BUSY before deadline)", elapsed)
	}
	if refusal == nil || refusal.Code != CodeModelBusy {
		t.Fatalf("unload refusal=%+v, want MODEL_BUSY", refusal)
	}
	if elapsed >= 450*time.Millisecond {
		t.Fatalf("busy refusal arrived at %v, not before caller deadline", elapsed)
	}
	// Suppression remains; releasing the worker reconciles via drain.
	close(release)
	waitFor(t, "corrective unload after late worker", func() bool {
		row := modelState(*lib.Snapshot(), testModel)
		st := lib.CrashAutoRestartStatus(testModel)
		return row != nil && row.State == "idle" && !st.DesiredLoaded
	})
}
