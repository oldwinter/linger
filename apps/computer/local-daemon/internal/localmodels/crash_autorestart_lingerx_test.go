package localmodels

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// lockedBuffer is a concurrency-safe bytes.Buffer for slog capture in tests.
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// fakeCrashTimer provides a deterministic injectable timer with no real sleeps.
type fakeCrashTimer struct {
	mu       sync.Mutex
	duration time.Duration
	ch       chan time.Time
	stopped  bool
	fired    bool
}

func (f *fakeCrashTimer) C() <-chan time.Time { return f.ch }

func (f *fakeCrashTimer) Stop() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.stopped || f.fired {
		return false
	}
	f.stopped = true
	return true
}

func (f *fakeCrashTimer) Stopped() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.stopped
}

func (f *fakeCrashTimer) Fire(at time.Time) bool {
	f.mu.Lock()
	if f.stopped || f.fired {
		f.mu.Unlock()
		return false
	}
	f.fired = true
	f.mu.Unlock()
	f.ch <- at
	return true
}

type fakeCrashTimerFactory struct {
	mu      sync.Mutex
	timers  []*fakeCrashTimer
	created chan *fakeCrashTimer
}

func newFakeCrashTimerFactory() *fakeCrashTimerFactory {
	return &fakeCrashTimerFactory{
		created: make(chan *fakeCrashTimer, 64),
	}
}

func (f *fakeCrashTimerFactory) NewTimer(d time.Duration) crashTimer {
	t := &fakeCrashTimer{
		duration: d,
		ch:       make(chan time.Time, 1),
	}
	f.mu.Lock()
	f.timers = append(f.timers, t)
	f.mu.Unlock()
	select {
	case f.created <- t:
	default:
	}
	return t
}

func (f *fakeCrashTimerFactory) waitNext(t *testing.T) *fakeCrashTimer {
	t.Helper()
	select {
	case timer := <-f.created:
		return timer
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for crash auto-restart timer")
		return nil
	}
}

func (f *fakeCrashTimerFactory) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.timers)
}

func deterministicCrashPolicy() CrashAutoRestartPolicy {
	p := DefaultCrashAutoRestartPolicy()
	p.MaxJitter = 0
	return p
}

func newCrashTestLibrary(t *testing.T, fake *fakeTool, clock *testClock, timers *fakeCrashTimerFactory) (*Library, *recorder) {
	t.Helper()
	record := &recorder{}
	library := New(Options{
		Tool:              &fake.tool,
		Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		Publish:           record.publish,
		RuntimeChanged:    record.runtimeChanged,
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
		Now:               clock.Now,
	})
	library.healthCheck = func(context.Context, string) bool { return true }
	library.configureCrashAutoRestartForTest(deterministicCrashPolicy(), timers.NewTimer)
	t.Cleanup(library.Close)
	return library, record
}

func failedRow(id, code, detail string) map[string]any {
	row := model(id, "failed")
	errObj := map[string]any{"code": code}
	if detail != "" {
		errObj["detail"] = detail
	}
	if code == "HEALTH_CHECK_FAILED" && detail != "" {
		// Explicit typed producer signal (parser-internal cause, stripped
		// by Library.read before commit).
		errObj["cause"] = internalTransientCrashCause
	}
	row["error"] = errObj
	return row
}

// fakeCrashBackend implements LocalModelBackend, LoadableBackend, and
// IdleUnloadableBackend for fast deterministic unit and race stress testing.
type fakeCrashBackend struct {
	mu              sync.Mutex
	snapshotErr     error
	transientHealth bool
	healthy         bool
	rows            map[string]wire.LocalModel
	loadCalls       []string
	unloadCalls     []string
	loadFn          func(ctx context.Context, modelID string) error
	unloadFn        func(ctx context.Context, modelID string) error
	loadNotify      chan string
	unloadNotify    chan string
}

func newFakeCrashBackend(models ...wire.LocalModel) *fakeCrashBackend {
	rows := make(map[string]wire.LocalModel, len(models))
	for _, m := range models {
		rows[m.ID] = m
	}
	return &fakeCrashBackend{
		transientHealth: true,
		healthy:         true,
		rows:            rows,
		loadNotify:      make(chan string, 128),
		unloadNotify:    make(chan string, 128),
	}
}

func (b *fakeCrashBackend) Name() string { return EngineOMLX }

func (b *fakeCrashBackend) HandlesModel(m wire.LocalModel) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	_, ok := b.rows[m.ID]
	return ok
}

func (b *fakeCrashBackend) Healthy(context.Context) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.healthy
}

func (b *fakeCrashBackend) SetHealthy(healthy bool) {
	b.mu.Lock()
	b.healthy = healthy
	b.mu.Unlock()
}

func (b *fakeCrashBackend) SetModel(m wire.LocalModel) {
	b.mu.Lock()
	b.rows[m.ID] = m
	b.mu.Unlock()
}

func (b *fakeCrashBackend) SupportsNativeJSONSchema(wire.LocalModel) bool { return true }
func (b *fakeCrashBackend) Close(context.Context) error                   { return nil }

// TransientCrashModelIDs is the fixture producer's explicit typed signal:
// clean HEALTH_CHECK_FAILED rows are transient-signaled unless the fixture
// disables it (untyped-health probes). Fatal/vetoed rows are excluded.
func (b *fakeCrashBackend) TransientCrashModelIDs() []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.transientHealth {
		return nil
	}
	var ids []string
	for id, row := range b.rows {
		if row.State == "failed" && row.Error != nil && row.Error.Code == "HEALTH_CHECK_FAILED" && crashFailureKindForError(row.Error) == crashKindUnknown {
			ids = append(ids, id)
		}
	}
	return ids
}

func (b *fakeCrashBackend) SetSnapshotErr(err error) {
	b.mu.Lock()
	b.snapshotErr = err
	b.mu.Unlock()
}

func (b *fakeCrashBackend) Snapshot(_ context.Context, now time.Time) (wire.LocalModelsSnapshot, []DirectPiModelSpec, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.snapshotErr != nil {
		return wire.LocalModelsSnapshot{}, nil, b.snapshotErr
	}
	ids := make([]string, 0, len(b.rows))
	for id := range b.rows {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	models := make([]wire.LocalModel, 0, len(ids))
	for _, id := range ids {
		models = append(models, b.rows[id])
	}
	return wire.LocalModelsSnapshot{
		Available:  true,
		ObservedAt: now.UTC().Format(time.RFC3339Nano),
		Host: &wire.LocalModelHost{
			Platform: "darwin",
			Arch:     "arm64",
		},
		Pools:  []wire.LocalModelPool{},
		Models: models,
	}, nil, nil
}

func (b *fakeCrashBackend) LoadModel(ctx context.Context, modelID string) error {
	b.mu.Lock()
	b.loadCalls = append(b.loadCalls, modelID)
	fn := b.loadFn
	b.mu.Unlock()
	select {
	case b.loadNotify <- modelID:
	default:
	}
	if fn != nil {
		return fn(ctx, modelID)
	}
	b.mu.Lock()
	if row, ok := b.rows[modelID]; ok {
		row.State = "loaded"
		row.Error = nil
		row.Endpoint = &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:8000/v1"}
		b.rows[modelID] = row
	}
	b.mu.Unlock()
	return nil
}

func (b *fakeCrashBackend) UnloadModel(ctx context.Context, modelID string) error {
	b.mu.Lock()
	b.unloadCalls = append(b.unloadCalls, modelID)
	fn := b.unloadFn
	b.mu.Unlock()
	select {
	case b.unloadNotify <- modelID:
	default:
	}
	if fn != nil {
		return fn(ctx, modelID)
	}
	b.mu.Lock()
	if row, ok := b.rows[modelID]; ok {
		row.State = "idle"
		row.Error = nil
		row.Endpoint = nil
		b.rows[modelID] = row
	}
	b.mu.Unlock()
	return nil
}

func (b *fakeCrashBackend) LoadCallCount() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.loadCalls)
}

func backendModelRow(id, state, errCode, errDetail string) wire.LocalModel {
	row := wire.LocalModel{
		ID:      id,
		Name:    id,
		Quant:   "4bit",
		Fit:     "unified",
		Pool:    "unified",
		Engine:  EngineOMLX,
		State:   state,
		PiModel: "localmodels-library/omlx/" + id,
	}
	if state == "loaded" {
		row.Endpoint = &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:8000/v1"}
	}
	if errCode != "" {
		row.Error = &wire.LocalModelError{Code: errCode, Detail: errDetail}
	}
	return row
}

func newBackendCrashLibrary(t *testing.T, backend *fakeCrashBackend, clock *testClock, timers *fakeCrashTimerFactory) *Library {
	t.Helper()
	record := &recorder{}
	library := New(Options{
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		Publish:           record.publish,
		RuntimeChanged:    record.runtimeChanged,
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
		Now:               clock.Now,
	})
	library.configureCrashAutoRestartForTest(deterministicCrashPolicy(), timers.NewTimer)
	t.Cleanup(library.Close)
	return library
}

func TestCrashAutoRestartBackoffScheduleAndBoundedJitter(t *testing.T) {
	t.Parallel()
	mgr := newCrashAutoRestartManager()
	mgr.policy.MaxJitter = 0
	if got := mgr.computeBackoff(1); got != 2*time.Second {
		t.Fatalf("attempt 1 backoff = %v, want 2s", got)
	}
	if got := mgr.computeBackoff(2); got != 6*time.Second {
		t.Fatalf("attempt 2 backoff = %v, want 6s", got)
	}
	if got := mgr.computeBackoff(3); got != 18*time.Second {
		t.Fatalf("attempt 3 backoff = %v, want 18s", got)
	}
	// Clamped at MaxBackoff (18s).
	if got := mgr.computeBackoff(4); got != 18*time.Second {
		t.Fatalf("attempt 4 backoff = %v, want 18s", got)
	}

	// Default jitter is strictly bounded within [base, base+MaxJitter].
	mgrJitter := newCrashAutoRestartManager()
	for attempt, base := range map[int]time.Duration{1: 2 * time.Second, 2: 6 * time.Second, 3: 18 * time.Second} {
		for range 32 {
			got := mgrJitter.computeBackoff(attempt)
			if got < base || got > base+defaultCrashAutoRestartMaxJitter {
				t.Fatalf("attempt %d jittered backoff = %v outside [%v, %v]", attempt, got, base, base+defaultCrashAutoRestartMaxJitter)
			}
		}
	}
}

func TestCrashAutoRestartRecoversOnAttempt1AndAttempt2WithBackoff(t *testing.T) {
	t.Parallel()
	t.Run("recovers_on_attempt_1_after_2s_backoff", func(t *testing.T) {
		fake := newFakeTool(t)
		fake.write("status.json", status(model(testModel, "loaded")))
		fake.script("unload", fakeScript{
			Lines:       []fakeLine{{Line: resultLine(testModel)}},
			StatusAfter: statusJSON(model(testModel, "idle")),
		})
		fake.script("load", fakeScript{
			Lines:       []fakeLine{{Line: progressLine(testModel, "load", 0, 2)}, {Line: resultLine(testModel)}},
			StatusAfter: statusJSON(model(testModel, "loaded")),
		})

		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		lib, _ := newCrashTestLibrary(t, fake, clock, timers)

		// Establish healthy loaded state first.
		snap := lib.Refresh(context.Background())
		if row := modelState(snap, testModel); row == nil || row.State != "loaded" {
			t.Fatalf("initial row = %+v, want loaded", row)
		}

		// Simulate unexpected engine crash -> HEALTH_CHECK_FAILED.
		fake.write("status.json", status(failedRow(testModel, "HEALTH_CHECK_FAILED", "engine process exited unexpectedly")))
		lib.Refresh(context.Background())

		timer1 := timers.waitNext(t)
		if timer1.duration != 2*time.Second {
			t.Fatalf("attempt 1 backoff = %v, want 2s", timer1.duration)
		}
		if loads := callsWithPrefix(fake, "load "); len(loads) != 0 {
			t.Fatalf("load fired before backoff elapsed: %v", loads)
		}

		clock.Advance(2 * time.Second)
		timer1.Fire(clock.Now())

		waitFor(t, "auto-restart attempt 1 recovery", func() bool {
			row := modelState(*lib.Snapshot(), testModel)
			st := lib.CrashAutoRestartStatus(testModel)
			return row != nil && row.State == "loaded" && !st.PendingRestart && st.AttemptsInWindow == 1
		})
		if unloads := callsWithPrefix(fake, "unload "); len(unloads) != 1 {
			t.Fatalf("expected 1 reset-before-load unload, got %v", unloads)
		}
		if loads := callsWithPrefix(fake, "load "); len(loads) != 1 {
			t.Fatalf("expected 1 auto-restart load, got %v", loads)
		}
	})

	t.Run("attempt_1_fails_transiently_then_attempt_2_succeeds_after_6s", func(t *testing.T) {
		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
		var calls atomic.Int32
		backend.loadFn = func(_ context.Context, id string) error {
			n := calls.Add(1)
			if n == 1 {
				backend.SetModel(backendModelRow(id, "failed", "ENGINE_START_FAILED", "transient startup socket timeout"))
				return errors.New("transient startup socket timeout")
			}
			backend.SetModel(backendModelRow(id, "loaded", "", ""))
			return nil
		}
		lib := newBackendCrashLibrary(t, backend, clock, timers)

		lib.Refresh(context.Background())
		backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "backend health probe failed"))
		lib.Refresh(context.Background())

		timer1 := timers.waitNext(t)
		if timer1.duration != 2*time.Second {
			t.Fatalf("attempt 1 backoff = %v, want 2s", timer1.duration)
		}
		clock.Advance(2 * time.Second)
		timer1.Fire(clock.Now())

		timer2 := timers.waitNext(t)
		if timer2.duration != 6*time.Second {
			t.Fatalf("attempt 2 backoff = %v, want 6s", timer2.duration)
		}
		clock.Advance(6 * time.Second)
		timer2.Fire(clock.Now())

		waitFor(t, "attempt 2 recovery", func() bool {
			row := modelState(*lib.Snapshot(), testModel)
			st := lib.CrashAutoRestartStatus(testModel)
			return row != nil && row.State == "loaded" && !st.PendingRestart && st.AttemptsInWindow == 2
		})
		if got := backend.LoadCallCount(); got != 2 {
			t.Fatalf("backend load calls = %d, want 2", got)
		}
	})
}

func TestCrashAutoRestartCircuitBreakerTripsAfterThreeAttemptsAndResetsOnManualReload(t *testing.T) {
	t.Run("three_consecutive_failed_attempts_trip_breaker", func(t *testing.T) {
		logBuf := &lockedBuffer{}
		prevLogger := slog.Default()
		slog.SetDefault(slog.New(slog.NewJSONHandler(logBuf, &slog.HandlerOptions{Level: slog.LevelDebug})))
		t.Cleanup(func() { slog.SetDefault(prevLogger) })

		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
		var failLoad atomic.Bool
		failLoad.Store(true)
		backend.loadFn = func(_ context.Context, id string) error {
			if failLoad.Load() {
				backend.SetModel(backendModelRow(id, "failed", "HEALTH_CHECK_FAILED", "engine exited immediately"))
				return errors.New("engine exited immediately")
			}
			backend.SetModel(backendModelRow(id, "loaded", "", ""))
			return nil
		}
		lib := newBackendCrashLibrary(t, backend, clock, timers)

		// Loaded initially, then crashes.
		lib.Refresh(context.Background())
		backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
		lib.Refresh(context.Background())

		wantBackoffs := []time.Duration{2 * time.Second, 6 * time.Second, 18 * time.Second}
		for i, want := range wantBackoffs {
			tm := timers.waitNext(t)
			if tm.duration != want {
				t.Fatalf("attempt %d backoff = %v, want %v", i+1, tm.duration, want)
			}
			clock.Advance(want)
			tm.Fire(clock.Now())
		}

		waitFor(t, "circuit breaker open after 3 attempts", func() bool {
			st := lib.CrashAutoRestartStatus(testModel)
			return st.CircuitOpen && !st.PendingRestart && st.AttemptsInWindow == 3
		})
		waitFor(t, "circuit breaker diagnostics logged", func() bool {
			s := logBuf.String()
			return strings.Contains(s, "local_models.crash_autorestart_circuit_open") &&
				strings.Contains(s, "manual reload or reset defaults required")
		})

		// Repeated refreshes / 4th crash observation MUST NOT schedule a 4th attempt.
		for range 3 {
			clock.Advance(30 * time.Second)
			lib.Refresh(context.Background())
		}
		if timers.count() != 3 {
			t.Fatalf("timer count = %d, want 3 (no 4th retry while circuit open)", timers.count())
		}
		if got := backend.LoadCallCount(); got != 3 {
			t.Fatalf("load calls = %d, want 3", got)
		}

		// Explicit manual reload succeeds and resets the circuit breaker.
		failLoad.Store(false)
		refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: testModel}, soon())
		if !answered || refusal != nil {
			t.Fatalf("manual reload = (%+v, %v), want accepted", refusal, answered)
		}
		st := lib.CrashAutoRestartStatus(testModel)
		if st.CircuitOpen || st.AttemptsInWindow != 0 || !st.DesiredLoaded {
			t.Fatalf("status after manual reload = %+v, want breaker reset", st)
		}

		// A fresh crash after manual reload gets a fresh attempt 1 (2s backoff).
		backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "fresh crash"))
		lib.Refresh(context.Background())
		tmFresh := timers.waitNext(t)
		if tmFresh.duration != 2*time.Second {
			t.Fatalf("fresh attempt 1 backoff = %v, want 2s", tmFresh.duration)
		}
	})

	t.Run("three_rapid_crash_recover_flaps_trip_breaker_on_4th_crash", func(t *testing.T) {
		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
		lib := newBackendCrashLibrary(t, backend, clock, timers)
		lib.Refresh(context.Background())

		wantBackoffs := []time.Duration{2 * time.Second, 6 * time.Second, 18 * time.Second}
		for i, want := range wantBackoffs {
			clock.Advance(15 * time.Second) // < 60s stability window
			backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", fmt.Sprintf("flap crash %d", i+1)))
			lib.Refresh(context.Background())

			tm := timers.waitNext(t)
			if tm.duration != want {
				t.Fatalf("flap %d backoff = %v, want %v", i+1, tm.duration, want)
			}
			clock.Advance(want)
			tm.Fire(clock.Now())

			waitFor(t, fmt.Sprintf("flap %d recovered", i+1), func() bool {
				row := modelState(*lib.Snapshot(), testModel)
				st := lib.CrashAutoRestartStatus(testModel)
				return row != nil && row.State == "loaded" && !st.PendingRestart && st.AttemptsInWindow == i+1
			})
		}

		// 4th crash within 10m window without reaching 60s stability MUST trip breaker immediately.
		clock.Advance(15 * time.Second)
		backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "4th crash"))
		lib.Refresh(context.Background())

		st := lib.CrashAutoRestartStatus(testModel)
		if !st.CircuitOpen || st.PendingRestart {
			t.Fatalf("expected circuit open on 4th crash without pending retry, got %+v", st)
		}
		if timers.count() != 3 || backend.LoadCallCount() != 3 {
			t.Fatalf("timers=%d loads=%d, want 3/3 (4th crash must not restart)", timers.count(), backend.LoadCallCount())
		}
	})
}

func TestCrashAutoRestartStabilityWindowAndSlidingWindowResetCounter(t *testing.T) {
	t.Parallel()
	t.Run("stability_window_60s_resets_retry_counter", func(t *testing.T) {
		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
		lib := newBackendCrashLibrary(t, backend, clock, timers)
		lib.Refresh(context.Background())

		// Crash #1 and recover on attempt 1 (2s).
		backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "crash 1"))
		lib.Refresh(context.Background())
		tm1 := timers.waitNext(t)
		clock.Advance(2 * time.Second)
		tm1.Fire(clock.Now())
		waitFor(t, "recovered from crash 1", func() bool {
			st := lib.CrashAutoRestartStatus(testModel)
			row := modelState(*lib.Snapshot(), testModel)
			return row != nil && row.State == "loaded" && !st.PendingRestart && st.AttemptsInWindow == 1
		})

		// After 30s (< 60s), counter must still be 1.
		clock.Advance(30 * time.Second)
		lib.checkLoadedModelsHealthForAutoRestart()
		if st := lib.CrashAutoRestartStatus(testModel); st.AttemptsInWindow != 1 {
			t.Fatalf("attempts at 30s = %d, want 1", st.AttemptsInWindow)
		}

		// After another 35s (65s >= 60s stability window), health check resets counter to 0.
		clock.Advance(35 * time.Second)
		lib.checkLoadedModelsHealthForAutoRestart()
		if st := lib.CrashAutoRestartStatus(testModel); st.AttemptsInWindow != 0 || st.CircuitOpen {
			t.Fatalf("status after 65s healthy = %+v, want AttemptsInWindow=0 CircuitOpen=false", st)
		}

		// Next crash starts fresh at attempt 1 (2s backoff, not 6s).
		backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "crash after stability"))
		lib.Refresh(context.Background())
		tmAfter := timers.waitNext(t)
		if tmAfter.duration != 2*time.Second {
			t.Fatalf("backoff after stability reset = %v, want 2s", tmAfter.duration)
		}
	})

	t.Run("sliding_10m_window_expires_old_attempts", func(t *testing.T) {
		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
		lib := newBackendCrashLibrary(t, backend, clock, timers)
		policy := deterministicCrashPolicy()
		policy.StabilityWindow = 30 * time.Minute // isolate 10m sliding window behavior
		lib.configureCrashAutoRestartForTest(policy, timers.NewTimer)
		lib.Refresh(context.Background())

		// Crash #1 and recover.
		backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "crash 1"))
		lib.Refresh(context.Background())
		tm1 := timers.waitNext(t)
		clock.Advance(2 * time.Second)
		tm1.Fire(clock.Now())
		waitFor(t, "recovered from crash 1", func() bool {
			st := lib.CrashAutoRestartStatus(testModel)
			return !st.PendingRestart && st.AttemptsInWindow == 1
		})

		// Advance past 10m sliding window; attempt 1 ages out.
		clock.Advance(10*time.Minute + time.Second)
		backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "crash after 10m"))
		lib.Refresh(context.Background())
		tm2 := timers.waitNext(t)
		if tm2.duration != 2*time.Second {
			t.Fatalf("backoff after sliding window expiry = %v, want 2s", tm2.duration)
		}
	})
}

func TestCrashAutoRestartEpochFencingCancelsPendingAndPreventsGhostResurrection(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name  string
		fence func(t *testing.T, lib *Library, fake *fakeTool)
	}{
		{
			name: "explicit_unload",
			fence: func(t *testing.T, lib *Library, fake *fakeTool) {
				fake.script("unload", fakeScript{
					Lines:       []fakeLine{{Line: resultLine(testModel)}},
					StatusAfter: statusJSON(model(testModel, "idle")),
				})
				refusal, answered := lib.Act(context.Background(), Action{Name: ActionUnload, Model: testModel}, soon())
				if !answered || refusal != nil {
					t.Fatalf("unload = (%+v, %v)", refusal, answered)
				}
			},
		},
		{
			name: "explicit_remove",
			fence: func(t *testing.T, lib *Library, fake *fakeTool) {
				fake.script("remove", fakeScript{
					Lines:       []fakeLine{{Line: resultLine(testModel)}},
					StatusAfter: statusJSON(model(testModel, "absent")),
				})
				refusal, answered := lib.Act(context.Background(), Action{Name: ActionRemove, Model: testModel}, soon())
				if !answered || refusal != nil {
					t.Fatalf("remove = (%+v, %v)", refusal, answered)
				}
			},
		},
		{
			name: "stop_all_shutdown",
			fence: func(t *testing.T, lib *Library, fake *fakeTool) {
				fake.write("stack-down-all.json", map[string]any{
					"schema": "localmodels.stack-down/v1",
					"scope":  "all",
					"ok":     true,
					"parts":  []any{},
				})
				res, err := lib.StopAll(context.Background(), StopOptions{Timeout: 5 * time.Second})
				if err != nil || !res.OK {
					t.Fatalf("StopAll = (%+v, %v)", res, err)
				}
			},
		},
		{
			name: "lru_eviction_via_unload_first",
			fence: func(t *testing.T, lib *Library, fake *fakeTool) {
				other := "other-model:Q4_K_M"
				fake.write("status.json", status(failedRow(testModel, "HEALTH_CHECK_FAILED", "dead"), model(other, "idle")))
				fake.script("load", fakeScript{
					Lines:       []fakeLine{{Line: progressLine(other, "load", 0, 2)}, {Line: resultLine(other)}},
					StatusAfter: statusJSON(model(testModel, "idle"), model(other, "loaded")),
				})
				refusal, answered := lib.Act(context.Background(), Action{
					Name:        ActionLoad,
					Model:       other,
					UnloadFirst: []string{testModel},
				}, soon())
				if !answered || refusal != nil {
					t.Fatalf("load with UnloadFirst = (%+v, %v)", refusal, answered)
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeTool(t)
			fake.write("status.json", status(model(testModel, "loaded")))
			fake.script("load", fakeScript{
				Lines:       []fakeLine{{Line: progressLine(testModel, "load", 0, 2)}, {Line: resultLine(testModel)}},
				StatusAfter: statusJSON(model(testModel, "loaded")),
			})
			clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
			timers := newFakeCrashTimerFactory()
			lib, _ := newCrashTestLibrary(t, fake, clock, timers)

			lib.Refresh(context.Background())
			fake.write("status.json", status(failedRow(testModel, "HEALTH_CHECK_FAILED", "engine died")))
			lib.Refresh(context.Background())

			tm := timers.waitNext(t)
			beforeEpoch := lib.CrashAutoRestartStatus(testModel).Epoch

			tc.fence(t, lib, fake)

			if !tm.Stopped() {
				t.Fatalf("pending backoff timer was NOT stopped immediately on %s", tc.name)
			}
			afterStatus := lib.CrashAutoRestartStatus(testModel)
			if afterStatus.Epoch <= beforeEpoch {
				t.Fatalf("epoch did not bump on %s: before=%d after=%d", tc.name, beforeEpoch, afterStatus.Epoch)
			}
			if afterStatus.PendingRestart || afterStatus.DesiredLoaded {
				t.Fatalf("model still armed after %s: %+v", tc.name, afterStatus)
			}

			// Even if the stale timer tries to fire, ZERO resurrection loads occur for testModel.
			clock.Advance(10 * time.Second)
			tm.Fire(clock.Now())
			time.Sleep(30 * time.Millisecond)

			for _, call := range callsWithPrefix(fake, "load "+testModel+" ") {
				t.Fatalf("ghost resurrection load executed after %s: %s", tc.name, call)
			}
		})
	}

	suppressionCases := []struct {
		name  string
		fence func(lib *Library)
	}{
		{
			name: "standby_suppression",
			fence: func(lib *Library) {
				lib.SuppressCrashAutoRestart(testModel, "standby")
			},
		},
		{
			name: "memory_pressure_eviction_suppression",
			fence: func(lib *Library) {
				lib.SuppressCrashAutoRestart(testModel, "memory_pressure_eviction")
			},
		},
		{
			name: "reset_to_defaults_cancel_all",
			fence: func(lib *Library) {
				lib.CancelAllCrashAutoRestarts("reset_to_defaults")
			},
		},
		{
			name: "active_rollback_suppression",
			fence: func(lib *Library) {
				lib.CancelAllCrashAutoRestarts("rollback")
			},
		},
	}

	for _, tc := range suppressionCases {
		t.Run(tc.name, func(t *testing.T) {
			clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
			timers := newFakeCrashTimerFactory()
			backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
			lib := newBackendCrashLibrary(t, backend, clock, timers)

			lib.Refresh(context.Background())
			backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine died"))
			lib.Refresh(context.Background())

			tm := timers.waitNext(t)
			beforeEpoch := lib.CrashAutoRestartStatus(testModel).Epoch

			tc.fence(lib)

			if !tm.Stopped() {
				t.Fatalf("pending backoff timer was NOT stopped immediately on %s", tc.name)
			}
			afterStatus := lib.CrashAutoRestartStatus(testModel)
			if afterStatus.Epoch <= beforeEpoch {
				t.Fatalf("epoch did not bump on %s: before=%d after=%d", tc.name, beforeEpoch, afterStatus.Epoch)
			}
			if afterStatus.PendingRestart || afterStatus.DesiredLoaded {
				t.Fatalf("model still armed after %s: %+v", tc.name, afterStatus)
			}

			clock.Advance(10 * time.Second)
			tm.Fire(clock.Now())
			time.Sleep(20 * time.Millisecond)

			if got := backend.LoadCallCount(); got != 0 {
				t.Fatalf("ghost resurrection load executed after %s: loads=%d", tc.name, got)
			}
		})
	}
}

func TestCrashAutoRestartManualLoadCancelsPendingBackoffAndFencesInFlightReset(t *testing.T) {
	t.Parallel()
	t.Run("concurrent_manual_load_cancels_pending_backoff_timer", func(t *testing.T) {
		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
		lib := newBackendCrashLibrary(t, backend, clock, timers)

		lib.Refresh(context.Background())
		backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "crashed"))
		lib.Refresh(context.Background())

		tm := timers.waitNext(t)
		refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: testModel}, soon())
		if !answered || refusal != nil {
			t.Fatalf("manual load = (%+v, %v), want nil refusal", refusal, answered)
		}
		if !tm.Stopped() {
			t.Fatal("pending auto-restart timer was not stopped when manual Load started")
		}
		clock.Advance(5 * time.Second)
		tm.Fire(clock.Now())
		time.Sleep(30 * time.Millisecond)
		if got := backend.LoadCallCount(); got != 1 {
			t.Fatalf("backend load calls = %d, want exactly 1 (manual load only)", got)
		}
	})

	t.Run("unload_during_reset_before_load_fences_child_spawn", func(t *testing.T) {
		fake := newFakeTool(t)
		fake.write("status.json", status(model(testModel, "loaded")))
		gate := filepath.Join(fake.state, "reset-unload-gate")
		if err := os.WriteFile(gate, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		releaseGate := func() { _ = os.Remove(gate) }
		t.Cleanup(releaseGate)

		fake.script("unload", fakeScript{
			Lines:       []fakeLine{{Line: resultLine(testModel), WaitFile: "reset-unload-gate"}},
			StatusAfter: statusJSON(model(testModel, "idle")),
		})
		fake.script("load", fakeScript{
			Lines:       []fakeLine{{Line: progressLine(testModel, "load", 0, 2)}, {Line: resultLine(testModel)}},
			StatusAfter: statusJSON(model(testModel, "loaded")),
		})

		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		lib, _ := newCrashTestLibrary(t, fake, clock, timers)

		lib.Refresh(context.Background())
		fake.write("status.json", status(failedRow(testModel, "HEALTH_CHECK_FAILED", "crashed")))
		lib.Refresh(context.Background())

		tm := timers.waitNext(t)
		clock.Advance(2 * time.Second)
		tm.Fire(clock.Now())

		// Wait until reset_before_load unload subprocess has started.
		waitFor(t, "reset_before_load unload started", func() bool {
			return len(callsWithPrefix(fake, "unload ")) >= 1
		})

		// Explicit suppression/unload arrives mid-reset -> epoch bumps and attemptCtx cancels!
		lib.SuppressCrashAutoRestart(testModel, "explicit_unload")
		releaseGate()

		waitFor(t, "in-flight auto-restart fenced and cleared", func() bool {
			return !lib.CrashAutoRestartStatus(testModel).PendingRestart
		})
		time.Sleep(50 * time.Millisecond)

		if loads := callsWithPrefix(fake, "load "); len(loads) != 0 {
			t.Fatalf("ghost load spawned after epoch fence during reset_before_load: %v", loads)
		}
	})
}

func TestCrashAutoRestartNeverFightsIdleTTLOrIdleEviction(t *testing.T) {
	t.Parallel()
	t.Run("idle_ttl_unload_does_not_trigger_restart", func(t *testing.T) {
		fake := newFakeTool(t)
		fake.write("status.json", status(model(testModel, "loaded")))
		fake.script("unload", fakeScript{
			Lines:       []fakeLine{{Line: resultLine(testModel)}},
			StatusAfter: statusJSON(model(testModel, "idle")),
		})
		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		lib, _ := newCrashTestLibrary(t, fake, clock, timers)
		lib.SetIdleUnloadTTL(5 * time.Minute)
		lib.Refresh(context.Background())

		clock.Advance(6 * time.Minute)
		lib.sweepIdleModels()

		// Even if a stale snapshot later reports HEALTH_CHECK_FAILED, model was intentionally idle-unloaded.
		fake.write("status.json", status(failedRow(testModel, "HEALTH_CHECK_FAILED", "stopped")))
		lib.Refresh(context.Background())

		if timers.count() != 0 {
			t.Fatalf("scheduled %d auto-restarts after idle TTL unload, want 0", timers.count())
		}
	})

	t.Run("UnloadIdleModels_eviction_does_not_trigger_restart", func(t *testing.T) {
		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
		lib := newBackendCrashLibrary(t, backend, clock, timers)
		lib.Refresh(context.Background())

		rep := lib.UnloadIdleModels(context.Background(), testModel)
		if rep.Confirmed != 1 || rep.Failed != 0 {
			t.Fatalf("UnloadIdleModels = %+v, want Confirmed=1 Failed=0", rep)
		}
		backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "post-eviction stale error"))
		lib.Refresh(context.Background())

		if timers.count() != 0 || backend.LoadCallCount() != 0 {
			t.Fatalf("timers=%d loads=%d after UnloadIdleModels, want 0/0", timers.count(), backend.LoadCallCount())
		}
	})

	t.Run("UnloadAllLoaded_does_not_trigger_restart", func(t *testing.T) {
		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
		lib := newBackendCrashLibrary(t, backend, clock, timers)
		lib.Refresh(context.Background())

		lib.UnloadAllLoaded(context.Background())
		backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "post-unload-all"))
		lib.Refresh(context.Background())

		if timers.count() != 0 || backend.LoadCallCount() != 0 {
			t.Fatalf("timers=%d loads=%d after UnloadAllLoaded, want 0/0", timers.count(), backend.LoadCallCount())
		}
	})
}

func TestCrashAutoRestartSkipsNonRetryableFailuresAndInitialLoadFailures(t *testing.T) {
	t.Parallel()
	nonRetryableCases := []struct {
		name   string
		code   string
		detail string
		short  uint64
	}{
		{name: "OUT_OF_MEMORY_code", code: "OUT_OF_MEMORY", detail: "process OOM"},
		{name: "LOAD_NO_ROOM_code", code: "LOAD_NO_ROOM", detail: "insufficient VRAM"},
		{name: "MEMORY_INSUFFICIENT_code", code: "MEMORY_INSUFFICIENT", detail: "needs 24 GiB"},
		{name: "MODEL_FILES_MISSING_code", code: "MODEL_FILES_MISSING", detail: "missing gguf"},
		{name: "CHECKSUM_MISMATCH_code", code: "CHECKSUM_MISMATCH", detail: "corrupt shard"},
		{name: "INVALID_STATE_code", code: "INVALID_STATE", detail: "retired"},
		{name: "PLATFORM_UNSUPPORTED_code", code: "PLATFORM_UNSUPPORTED", detail: "unsupported"},
		{name: "GPU_UNSUPPORTED_code", code: "GPU_UNSUPPORTED", detail: "no vulkan"},
		{name: "DRIVER_UPDATE_REQUIRED_code", code: "DRIVER_UPDATE_REQUIRED", detail: "old cuda"},
		{name: "RUNTIME_DEPENDENCY_MISSING_code", code: "RUNTIME_DEPENDENCY_MISSING", detail: "missing libcuda"},
		{name: "GATEWAY_REGISTRATION_FAILED_code", code: "GATEWAY_REGISTRATION_FAILED", detail: "perm"},
		{name: "CANCELLED_code", code: "CANCELLED", detail: "user cancelled"},
		{name: "UNKNOWN_ERROR_code", code: "UNKNOWN_ERROR", detail: "unknown"},
		{name: "HEALTH_CHECK_FAILED_with_CUDA_OOM_detail", code: "HEALTH_CHECK_FAILED", detail: "CUDA out of memory. Tried to allocate 4.00 GiB"},
		{name: "HEALTH_CHECK_FAILED_with_Metal_alloc_detail", code: "HEALTH_CHECK_FAILED", detail: "Metal MTLBuffer allocation failed: working set exceeded"},
		{name: "HEALTH_CHECK_FAILED_with_bad_alloc_detail", code: "HEALTH_CHECK_FAILED", detail: "terminate called after throwing std::bad_alloc"},
		{name: "HEALTH_CHECK_FAILED_with_corrupt_gguf_detail", code: "HEALTH_CHECK_FAILED", detail: "invalid gguf header: bad magic"},
		{name: "HEALTH_CHECK_FAILED_with_missing_file_detail", code: "HEALTH_CHECK_FAILED", detail: "open weights.gguf: no such file or directory"},
		{name: "HEALTH_CHECK_FAILED_with_unsupported_arch_detail", code: "HEALTH_CHECK_FAILED", detail: "unsupported architecture: exotic_v9"},
		{name: "HEALTH_CHECK_FAILED_with_memory_shortfall", code: "HEALTH_CHECK_FAILED", detail: "health failed", short: 2 << 30},
	}

	for _, tc := range nonRetryableCases {
		t.Run(tc.name, func(t *testing.T) {
			clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
			timers := newFakeCrashTimerFactory()
			backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
			lib := newBackendCrashLibrary(t, backend, clock, timers)

			// Observe loaded first so only the error classification blocks auto-restart.
			lib.Refresh(context.Background())

			failed := backendModelRow(testModel, "failed", tc.code, tc.detail)
			if tc.short > 0 {
				v := tc.short
				failed.Error.ShortfallBytes = &v
			}
			backend.SetModel(failed)
			lib.Refresh(context.Background())

			if timers.count() != 0 {
				t.Fatalf("non-retryable failure %s scheduled %d restarts, want 0", tc.name, timers.count())
			}
			if st := lib.CrashAutoRestartStatus(testModel); st.PendingRestart || st.DesiredLoaded {
				t.Fatalf("expected non-retryable failure %s to disarm model, got %+v", tc.name, st)
			}
		})
	}

	t.Run("initial_load_failure_of_never_loaded_model_never_restarts", func(t *testing.T) {
		fake := newFakeTool(t)
		fake.write("status.json", status(model(testModel, "idle")))
		encodedFailed := statusJSON(failedRow(testModel, "HEALTH_CHECK_FAILED", "failed during initial startup"))
		fake.script("load", fakeScript{
			Lines:       []fakeLine{{Line: progressLine(testModel, "load", 0, 2)}, {Line: errorLine(testModel, "HEALTH_CHECK_FAILED", ""), DelayMS: 10}},
			Exit:        1,
			StatusAfter: encodedFailed,
		})
		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		lib, _ := newCrashTestLibrary(t, fake, clock, timers)

		lib.Refresh(context.Background())
		refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: testModel}, soon())
		if !answered || refusal != nil {
			t.Fatalf("initial load = (%+v, %v)", refusal, answered)
		}
		waitFor(t, "initial load reaches failed", func() bool {
			row := modelState(*lib.Snapshot(), testModel)
			return row != nil && row.State == "failed"
		})

		// Repeated refreshes still must NEVER auto-restart a never-loaded model.
		lib.Refresh(context.Background())
		if timers.count() != 0 {
			t.Fatalf("never-loaded model scheduled %d auto-restarts, want 0", timers.count())
		}
		if loads := callsWithPrefix(fake, "load "); len(loads) != 1 {
			t.Fatalf("expected only initial load call, got %v", loads)
		}
	})

	t.Run("mid_recovery_oom_refusal_aborts_immediately_without_attempt_2", func(t *testing.T) {
		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
		backend.loadFn = func(_ context.Context, id string) error {
			backend.SetModel(backendModelRow(id, "failed", "OUT_OF_MEMORY", "CUDA out of memory"))
			return errors.New("CUDA out of memory")
		}
		lib := newBackendCrashLibrary(t, backend, clock, timers)
		lib.Refresh(context.Background())

		backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine vanished"))
		lib.Refresh(context.Background())

		tm1 := timers.waitNext(t)
		clock.Advance(2 * time.Second)
		tm1.Fire(clock.Now())

		waitFor(t, "OOM aborted retries", func() bool {
			st := lib.CrashAutoRestartStatus(testModel)
			return !st.PendingRestart && !st.DesiredLoaded && !st.CircuitOpen
		})
		if timers.count() != 1 || backend.LoadCallCount() != 1 {
			t.Fatalf("expected abort after attempt 1 OOM, got timers=%d loads=%d", timers.count(), backend.LoadCallCount())
		}
	})
}

func TestCrashAutoRestartSingleFlightAndProactiveHealthDetection(t *testing.T) {
	t.Parallel()
	t.Run("repeated_health_ticks_coalesce_into_single_retry", func(t *testing.T) {
		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
		lib := newBackendCrashLibrary(t, backend, clock, timers)
		lib.Refresh(context.Background())

		backend.SetHealthy(false)
		backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "dead backend"))

		// Fire multiple proactive health ticks and manual refreshes while dead.
		for range 5 {
			lib.checkLoadedModelsHealthForAutoRestart()
			lib.Refresh(context.Background())
		}
		if timers.count() != 1 {
			t.Fatalf("repeated crash observations spawned %d timers, want 1 (single-flight)", timers.count())
		}

		tm := timers.waitNext(t)
		backend.SetHealthy(true)
		clock.Advance(2 * time.Second)
		tm.Fire(clock.Now())

		waitFor(t, "single-flight recovery", func() bool {
			row := modelState(*lib.Snapshot(), testModel)
			return row != nil && row.State == "loaded" && !lib.CrashAutoRestartStatus(testModel).PendingRestart
		})
		if got := backend.LoadCallCount(); got != 1 {
			t.Fatalf("load calls = %d, want 1", got)
		}
	})

	t.Run("proactive_health_probe_triggers_refresh_and_does_not_restart_slow_alive_engine", func(t *testing.T) {
		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
		lib := newBackendCrashLibrary(t, backend, clock, timers)
		lib.Refresh(context.Background())

		// Loopback probe misses while authoritative Snapshot still reports loaded -> NO restart.
		backend.SetHealthy(false)
		lib.checkLoadedModelsHealthForAutoRestart()
		if timers.count() != 0 || backend.LoadCallCount() != 0 {
			t.Fatalf("slow-but-loaded engine triggered restart: timers=%d loads=%d", timers.count(), backend.LoadCallCount())
		}

		// Now authoritative Snapshot confirms HEALTH_CHECK_FAILED -> triggers restart.
		backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "confirmed dead"))
		lib.checkLoadedModelsHealthForAutoRestart()
		tm := timers.waitNext(t)
		if tm.duration != 2*time.Second {
			t.Fatalf("backoff = %v, want 2s", tm.duration)
		}
	})
}

func TestCrashAutoRestartWaitsForActiveLeaseDrainBeforeReloading(t *testing.T) {
	t.Parallel()
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
	lib := newBackendCrashLibrary(t, backend, clock, timers)
	lib.Refresh(context.Background())

	// Acquire active inference lease before crash.
	releaseLease := lib.AcquireUse(backendModelRow(testModel, "loaded", "", "").PiModel)
	backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "crashed mid-turn"))
	lib.Refresh(context.Background())

	tm := timers.waitNext(t)
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())

	// While active lease is held, auto-restart must NOT launch a load yet.
	time.Sleep(40 * time.Millisecond)
	if got := backend.LoadCallCount(); got != 0 {
		t.Fatalf("restarted while active inference lease held: loads=%d", got)
	}

	// Releasing the lease unblocks the waiting auto-restart immediately.
	releaseLease()
	waitFor(t, "auto-restart after lease release", func() bool {
		row := modelState(*lib.Snapshot(), testModel)
		return row != nil && row.State == "loaded" && !lib.CrashAutoRestartStatus(testModel).PendingRestart
	})
	if got := backend.LoadCallCount(); got != 1 {
		t.Fatalf("load calls after lease release = %d, want 1", got)
	}
}

func TestCrashAutoRestartConcurrentStressZeroRacesZeroLeaks(t *testing.T) {
	beforeGoroutines := runtime.NumGoroutine()

	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	models := []string{"stress-a:Q4_K_M", "stress-b:Q4_K_M", "stress-c:Q4_K_M"}
	initialRows := make([]wire.LocalModel, 0, len(models))
	for _, id := range models {
		initialRows = append(initialRows, backendModelRow(id, "loaded", "", ""))
	}
	backend := newFakeCrashBackend(initialRows...)
	var loadSeq atomic.Int64
	backend.loadFn = func(ctx context.Context, modelID string) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if loadSeq.Add(1)%3 == 0 {
			backend.SetModel(backendModelRow(modelID, "failed", "ENGINE_START_FAILED", "transient stress failure"))
			return errors.New("transient stress failure")
		}
		backend.SetModel(backendModelRow(modelID, "loaded", "", ""))
		return nil
	}

	record := &recorder{}
	lib := New(Options{
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		Publish:           record.publish,
		RuntimeChanged:    record.runtimeChanged,
		ProgressInterval:  10 * time.Millisecond,
		IdleSweepInterval: time.Hour,
		Now:               clock.Now,
	})
	fastPolicy := CrashAutoRestartPolicy{
		MaxAttempts:     3,
		Window:          10 * time.Minute,
		BaseBackoff:     time.Millisecond,
		BackoffFactor:   2,
		MaxBackoff:      4 * time.Millisecond,
		MaxJitter:       0,
		StabilityWindow: 10 * time.Millisecond,
	}
	lib.configureCrashAutoRestartForTest(fastPolicy, defaultNewCrashTimer)
	lib.Refresh(context.Background())

	ctx, cancel := context.WithTimeout(context.Background(), 400*time.Millisecond)
	defer cancel()

	var wg sync.WaitGroup
	for idx, modelID := range models {
		wg.Add(1)
		go func(i int, id string) {
			defer wg.Done()
			for step := 0; ctx.Err() == nil && step < 40; step++ {
				switch (step + i) % 7 {
				case 0:
					backend.SetModel(backendModelRow(id, "failed", "HEALTH_CHECK_FAILED", "stress crash"))
					lib.Refresh(ctx)
				case 1:
					lib.checkLoadedModelsHealthForAutoRestart()
				case 2:
					_, _ = lib.Act(ctx, Action{Name: ActionUnload, Model: id}, time.Now().Add(time.Second))
				case 3:
					_, _ = lib.Act(ctx, Action{Name: ActionLoad, Model: id}, time.Now().Add(time.Second))
				case 4:
					lib.SuppressCrashAutoRestart(id, "stress_evict")
				case 5:
					_, release, _ := lib.AcquireUseChecked("localmodels-library/omlx/" + id)
					clock.Advance(2 * time.Millisecond)
					release()
				case 6:
					_ = lib.CrashAutoRestartStatus(id)
					clock.Advance(15 * time.Millisecond)
					lib.Refresh(ctx)
				}
			}
		}(idx, modelID)
	}
	wg.Wait()

	// Close must stop all pending timers and return promptly after every goroutine exits.
	closeDone := make(chan struct{})
	go func() {
		lib.Close()
		close(closeDone)
	}()
	select {
	case <-closeDone:
	case <-time.After(10 * time.Second):
		t.Fatal("Library.Close hung waiting for crash auto-restart goroutines")
	}

	// Verify no unbounded goroutine leak remains after Close.
	waitFor(t, "goroutines settled after Close", func() bool {
		return runtime.NumGoroutine() <= beforeGoroutines+8
	})
}

func TestCrashAutoRestartSuppressesActiveEngineUpgradeAndIsolatesSiblingModels(t *testing.T) {
	t.Parallel()
	t.Run("active_engine_upgrade_and_rollback_notice_suppress_autorestart", func(t *testing.T) {
		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
		lib := newBackendCrashLibrary(t, backend, clock, timers)
		lib.Refresh(context.Background())

		// Simulate active engine upgrade restarting overlay.
		lib.mu.Lock()
		lib.engineUpgrades[testModel] = &engineUpgradeOverlay{id: 1, state: engineUpgradeStateRestarting, restarting: true}
		lib.mu.Unlock()
		failedWithUpdate := backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "restarting for engine upgrade")
		failedWithUpdate.EngineUpdate = &wire.LocalModelEngineUpdate{Available: true, Upgradeable: true}
		backend.SetModel(failedWithUpdate)
		lib.Refresh(context.Background())
		if timers.count() != 0 {
			t.Fatalf("active engine upgrade scheduled %d restarts, want 0", timers.count())
		}

		// Simulate engine upgrade rollback notice after swap finishes.
		lib.mu.Lock()
		delete(lib.engineUpgrades, testModel)
		lib.engineUpgradeNotices[testModel] = &engineUpgradeNotice{
			state: engineUpgradeStateRolledBack,
			err:   &wire.LocalModelError{Code: "HEALTH_CHECK_FAILED", Detail: "rolled back"},
		}
		lib.mu.Unlock()
		lib.Refresh(context.Background())
		if timers.count() != 0 {
			t.Fatalf("rollback notice scheduled %d restarts, want 0", timers.count())
		}
	})

	t.Run("per_model_isolation_unload_A_does_not_cancel_B_recovery", func(t *testing.T) {
		modelA := "model-a:Q4_K_M"
		modelB := "model-b:Q4_K_M"
		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		backend := newFakeCrashBackend(
			backendModelRow(modelA, "loaded", "", ""),
			backendModelRow(modelB, "loaded", "", ""),
		)
		lib := newBackendCrashLibrary(t, backend, clock, timers)
		lib.Refresh(context.Background())

		// Both A and B crash simultaneously.
		backend.SetModel(backendModelRow(modelA, "failed", "HEALTH_CHECK_FAILED", "A crashed"))
		backend.SetModel(backendModelRow(modelB, "failed", "HEALTH_CHECK_FAILED", "B crashed"))
		lib.Refresh(context.Background())

		tm1 := timers.waitNext(t)
		tm2 := timers.waitNext(t)

		// Unloading model A must cancel only A's timer, leaving B's recovery intact.
		refusal, answered := lib.Act(context.Background(), Action{Name: ActionUnload, Model: modelA}, soon())
		if !answered || refusal != nil {
			t.Fatalf("unload A = (%+v, %v)", refusal, answered)
		}
		if stA := lib.CrashAutoRestartStatus(modelA); stA.PendingRestart || stA.DesiredLoaded {
			t.Fatalf("expected A disarmed, got %+v", stA)
		}
		if stB := lib.CrashAutoRestartStatus(modelB); !stB.PendingRestart || !stB.DesiredLoaded {
			t.Fatalf("expected B still armed and pending, got %+v", stB)
		}

		clock.Advance(2 * time.Second)
		tm1.Fire(clock.Now())
		tm2.Fire(clock.Now())

		waitFor(t, "model B recovered while A stays idle", func() bool {
			snap := lib.Snapshot()
			rowA := modelState(*snap, modelA)
			rowB := modelState(*snap, modelB)
			return rowA != nil && rowA.State == "idle" &&
				rowB != nil && rowB.State == "loaded" &&
				!lib.CrashAutoRestartStatus(modelB).PendingRestart
		})
		if got := backend.LoadCallCount(); got != 1 {
			t.Fatalf("expected exactly 1 load call (for B only), got %d", got)
		}
	})
}
