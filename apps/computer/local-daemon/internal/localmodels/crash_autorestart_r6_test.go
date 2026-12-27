package localmodels

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// P1-1: after a short-timeout 202 hands off settlement, the reservation
// stays with the settlement owner — a rollback fence cannot enter while
// the queued operation is active again.
func TestR6Queued202TransferBlocksRollbackFence(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_HOLD_LOAD": "2"})
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	record := &recorder{}
	lib := New(Options{
		Backends:          []LocalModelBackend{backend},
		ActionTimeout:     1050 * time.Millisecond,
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
	if !snap.Available || len(snap.Models) != 1 {
		t.Fatalf("precondition: %+v", snap)
	}
	modelID := snap.Models[0].ID
	killManagedProcess(t, backend)
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())
	waitFor(t, "first 202 POST accepted", func() bool {
		return fakeOMLXLoadPosts(t, backend) == 1
	})
	waitFor(t, "attempt timed out, retry pending", func() bool {
		st := lib.CrashAutoRestartStatus(modelID)
		return st.AttemptsInWindow == 1 && st.PendingRestart
	})

	// Rollback fence must block while the transferred 202 is unresolved.
	type fenceRes struct {
		release func()
		err     error
	}
	fenceCh := make(chan fenceRes, 1)
	go func() {
		rel, err := lib.FenceCrashAutoRestartsForTuning("rollback")
		fenceCh <- fenceRes{rel, err}
	}()
	select {
	case res := <-fenceCh:
		t.Fatalf("rollback fence entered while 202 active: err=%v", res.err)
	case <-time.After(600 * time.Millisecond):
	}
	fakeOMLXControl(t, backend, "/__control__/release-load")
	var res fenceRes
	select {
	case res = <-fenceCh:
	case <-time.After(15 * time.Second):
		t.Fatal("rollback fence never acquired after settlement")
	}
	if res.err != nil {
		t.Fatalf("fence acquire: %v", res.err)
	}
	res.release()
	waitFor(t, "idle after fence release reconcile", func() bool {
		row := modelState(*lib.Snapshot(), modelID)
		return row != nil && (row.State == "idle" || row.State == "loaded")
	})
	if posts := fakeOMLXLoadPosts(t, backend); posts != 1 {
		t.Fatalf("load_posts=%d, want single POST", posts)
	}
}

// P1-1: hidden (missing) row during a 202 corrective-unload drain is not
// settlement; ownership survives until a fresh idle row confirms.
func TestR6HiddenRowDuring202DrainStaysBusy(t *testing.T) {
	t.Parallel()
	backend := startFakeManagedOMLXBackendEnv(t, map[string]string{"LINGER_FAKE_OMLX_HOLD_LOAD": "3"})
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	lib := newOMLXCrashLibrary(t, backend, clock, timers)

	snap := lib.Refresh(context.Background())
	if !snap.Available || len(snap.Models) != 1 {
		t.Fatalf("precondition: %+v", snap)
	}
	modelID := snap.Models[0].ID
	killManagedProcess(t, backend)
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)
	clock.Advance(2 * time.Second)
	tm.Fire(clock.Now())
	waitFor(t, "queued load accepted (row hidden)", func() bool {
		if !backend.Running() {
			return false
		}
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		if !backend.Healthy(ctx) {
			return false
		}
		s := lib.Refresh(context.Background())
		return s.Available && modelState(s, modelID) == nil
	})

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
		t.Fatalf("unload acked while row hidden/queued unsettled: %v", err)
	case <-time.After(500 * time.Millisecond):
	}
	fakeOMLXControl(t, backend, "/__control__/release-load")
	if err := <-unloadDone; err != nil {
		t.Fatal(err)
	}
	row := modelState(*lib.Snapshot(), modelID)
	if row == nil || row.State != "idle" {
		t.Fatalf("row=%+v, want fresh idle after drain", row)
	}
}

// P1-3: legacy HEALTH failures without an explicit producer signal (empty
// detail, license-expired) never schedule.
func TestR6LegacyUntypedHealthNoTimer(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ name, detail string }{
		{name: "empty_detail", detail: ""},
		{name: "license_expired", detail: "health check failed: license expired"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeTool(t)
			fake.write("status.json", status(model(testModel, "loaded")))
			clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
			timers := newFakeCrashTimerFactory()
			lib, _ := newCrashTestLibrary(t, fake, clock, timers)
			lib.Refresh(context.Background())
			fake.write("status.json", status(failedRow(testModel, "HEALTH_CHECK_FAILED", tc.detail)))
			lib.Refresh(context.Background())
			if timers.count() != 0 {
				t.Fatalf("legacy %s scheduled %d restarts, want 0", tc.name, timers.count())
			}
		})
	}
}

// P1-4: stale admission at final pre-I/O defers without charging the
// breaker; recovery runs cleanly once fresh owner reads resume.
func TestR6CarriedAdmissionRecoversWithoutCharge(t *testing.T) {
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
	close(owner.gate) // first HandlesModel call passes immediately
	owner.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
	lib.Refresh(context.Background())
	tm := timers.waitNext(t)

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
	ownerInner.SetAvailable(false)
	lib.Refresh(context.Background())
	close(owner.gate)

	waitFor(t, "stale admission deferred (pending cleared, desired kept, uncharged)", func() bool {
		st := lib.CrashAutoRestartStatus(testModel)
		return !st.PendingRestart && st.DesiredLoaded && st.AttemptsInWindow == 0
	})
	if got := ownerInner.loadCalls.Load(); got != 0 {
		t.Fatalf("LoadModel launched on stale admission: calls=%d", got)
	}

	// Fresh owner reads resume: recovery schedules attempt 1 and loads.
	ownerInner.SetAvailable(true)
	lib.Refresh(context.Background())
	if !lib.CrashAutoRestartStatus(testModel).PendingRestart {
		t.Fatal("fresh observation did not reschedule after deferral")
	}
	tm2 := timers.waitNext(t)
	if tm2.duration != 2*time.Second {
		t.Fatalf("backoff=%v, want 2s (attempt 1: deferred attempt was not charged)", tm2.duration)
	}
	clock.Advance(2 * time.Second)
	tm2.Fire(clock.Now())
	waitFor(t, "clean recovery after fresh reads", func() bool {
		row := modelState(*lib.Snapshot(), testModel)
		return row != nil && row.State == "loaded" && ownerInner.loadCalls.Load() == 1
	})
	_ = peer
}

// P1-7: external Stop before the 401/404 fallback POST prevents it.
func TestR6StopBeforeFallbackPost(t *testing.T) {
	t.Parallel()
	entered := make(chan struct{}, 1)
	releaseAdmin := make(chan struct{})
	var fallbackPosts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case strings.HasPrefix(r.URL.Path, "/admin/api/models/") && strings.HasSuffix(r.URL.Path, "/load"):
			select {
			case entered <- struct{}{}:
			default:
			}
			<-releaseAdmin
			w.WriteHeader(http.StatusNotFound)
		case strings.HasPrefix(r.URL.Path, "/v1/models/") && strings.HasSuffix(r.URL.Path, "/load"):
			fallbackPosts.Add(1)
			_, _ = w.Write([]byte(`{}`))
		case r.URL.Path == "/v1/models/status":
			_, _ = w.Write([]byte(`{"models":[{"id":"fake/Model-Q4","loaded":false,"memory_bytes":1048576,"context_length":32768}]}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	backend, err := NewOMLXBackend(OMLXConfig{BinaryPath: "/usr/local/bin/omlx-fake", BaseURL: server.URL, TotalMemoryBytes: 24 << 30})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	snap, _, err := backend.Snapshot(context.Background(), time.Now())
	if err != nil || len(snap.Models) != 1 {
		t.Fatalf("precondition snapshot: err=%v", err)
	}
	modelID := snap.Models[0].ID

	loadErr := make(chan error, 1)
	go func() { loadErr <- backend.LoadModel(context.Background(), modelID) }()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("admin load never entered")
	}
	if err := backend.Stop(context.Background()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	close(releaseAdmin)
	select {
	case err := <-loadErr:
		if err == nil {
			t.Fatal("LoadModel succeeded despite deliberate stop before fallback")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("LoadModel did not return after stop")
	}
	if got := fallbackPosts.Load(); got != 0 {
		t.Fatalf("fallback POST issued after deliberate stop: posts=%d", got)
	}
}
