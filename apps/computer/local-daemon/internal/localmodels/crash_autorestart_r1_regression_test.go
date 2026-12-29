package localmodels

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/testgorace"
)

func withFakeGoRace(env map[string]string) map[string]string {
	return testgorace.WithMap(env)
}

func withFakeGoRaceSlice(env []string) []string {
	return testgorace.WithSlice(env)
}

// runFakeOMLXServer is the test binary re-exec mode for a managed oMLX
// process (LINGER_FAKE_OMLX_SERVER=1): it serves just enough of the oMLX
// loopback API on --port for backend snapshot/load/unload/health flows.
func runFakeOMLXServer(args []string) int {
	port := 0
	for i, arg := range args {
		if arg == "--port" && i+1 < len(args) {
			port, _ = strconv.Atoi(args[i+1])
		}
	}
	if port <= 0 {
		return 2
	}
	type fakeModel struct {
		loaded  bool
		loading bool
		hidden  bool
	}
	modelIDs := []string{"fake/Model-Q4"}
	if os.Getenv("LINGER_FAKE_OMLX_TWO_MODELS") == "1" {
		modelIDs = []string{"fake/Model-A", "fake/Model-B"}
	} else if customID := strings.TrimSpace(os.Getenv("LINGER_FAKE_OMLX_MODEL_ID")); customID != "" {
		modelIDs = []string{customID}
	}
	holdMode := os.Getenv("LINGER_FAKE_OMLX_HOLD_LOAD")
	healthDelay := time.Duration(0)
	if v := os.Getenv("LINGER_FAKE_OMLX_HEALTH_DELAY_MS"); v != "" {
		if ms, err := strconv.Atoi(v); err == nil {
			healthDelay = time.Duration(ms) * time.Millisecond
		}
	}
	startedAt := time.Now()
	var mu sync.Mutex
	models := make(map[string]*fakeModel, len(modelIDs))
	for _, id := range modelIDs {
		models[id] = &fakeModel{loaded: true}
	}
	health503 := false
	loadPosts := 0
	unloadPosts := 0
	settingsGets := 0
	var settingsPuts []map[string]any
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		unhealthy := health503 || time.Since(startedAt) < healthDelay
		mu.Unlock()
		if unhealthy {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})
	mux.HandleFunc("/__control__/health", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		health503 = r.URL.Query().Get("state") == "503"
		mu.Unlock()
		_, _ = w.Write([]byte(`{}`))
	})
	mux.HandleFunc("/__control__/state", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		posts := loadPosts
		unloads := unloadPosts
		mu.Unlock()
		_, _ = fmt.Fprintf(w, `{"load_posts":%d,"unload_posts":%d}`, posts, unloads)
	})
	mux.HandleFunc("/__control__/settings", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		gets := settingsGets
		putsCopy := make([]map[string]any, len(settingsPuts))
		copy(putsCopy, settingsPuts)
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{
			"pid":           os.Getpid(),
			"settings_gets": gets,
			"settings_puts": putsCopy,
		})
	})
	mux.HandleFunc("/__control__/release-load", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		for _, m := range models {
			m.loading = false
			m.loaded = true
			m.hidden = false
		}
		mu.Unlock()
		_, _ = w.Write([]byte(`{}`))
	})
	mux.HandleFunc("/admin/api/activity", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"waiting":0,"prefilling":0,"generating":0,"active_requests":0,"completed_requests":0,"total_generated_tokens":0}`))
	})
	mux.HandleFunc("/v1/models/status", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		var sb strings.Builder
		sb.WriteString(`{"models":[`)
		first := true
		for _, id := range modelIDs {
			m := models[id]
			if m.hidden {
				continue
			}
			if !first {
				sb.WriteString(",")
			}
			first = false
			_, _ = fmt.Fprintf(&sb, `{"id":%q,"loaded":%t,"is_loading":%t,"memory_bytes":1048576,"context_length":32768}`, id, m.loaded, m.loading)
		}
		sb.WriteString(`]}`)
		body := sb.String()
		mu.Unlock()
		_, _ = w.Write([]byte(body))
	})
	mux.HandleFunc("/v1/models", func(w http.ResponseWriter, r *http.Request) {
		var sb strings.Builder
		sb.WriteString(`{"data":[`)
		for i, id := range modelIDs {
			if i > 0 {
				sb.WriteString(",")
			}
			_, _ = fmt.Fprintf(&sb, `{"id":%q}`, id)
		}
		sb.WriteString(`]}`)
		_, _ = w.Write([]byte(sb.String()))
	})
	mux.HandleFunc("/admin/api/models/", func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/settings") {
			w.Header().Set("Content-Type", "application/json")
			if r.Method == http.MethodGet {
				mu.Lock()
				settingsGets++
				mu.Unlock()
				_, _ = w.Write([]byte(`{"turboquant_kv_enabled":false}`))
				return
			}
			if r.Method == http.MethodPut {
				if os.Getenv("LINGER_FAKE_OMLX_SETTINGS_PUT_500") == "1" {
					w.WriteHeader(http.StatusInternalServerError)
					_, _ = w.Write([]byte(`{"detail":"settings put error"}`))
					return
				}
				var patch map[string]any
				_ = json.NewDecoder(r.Body).Decode(&patch)
				mu.Lock()
				settingsPuts = append(settingsPuts, patch)
				mu.Unlock()
				_, _ = w.Write([]byte(`{"ok":true}`))
				return
			}
		}
		served := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/admin/api/models/"), "/load")
		served = strings.TrimSuffix(served, "/unload")
		mu.Lock()
		m, ok := models[served]
		status := http.StatusOK
		if ok {
			if strings.HasSuffix(r.URL.Path, "/load") {
				loadPosts++
				if holdMode == "1" {
					m.loaded = false
					m.loading = true
					status = http.StatusAccepted
				} else if holdMode == "2" {
					// Queued: reports loaded:false and not loading, yet the
					// accepted operation still commits later on release.
					m.loaded = false
					m.loading = false
					status = http.StatusAccepted
				} else if holdMode == "3" {
					// Queued and omitted from status entirely until release.
					m.loaded = false
					m.loading = false
					m.hidden = true
					status = http.StatusAccepted
				} else {
					m.loaded = true
					m.loading = false
				}
			}
			if strings.HasSuffix(r.URL.Path, "/unload") {
				unloadPosts++
				m.loaded = false
				m.loading = false
				m.hidden = false
			}
		}
		mu.Unlock()
		if status != http.StatusOK {
			w.WriteHeader(status)
		}
		_, _ = w.Write([]byte(`{}`))
	})
	var sigDelay time.Duration
	if delayMS := os.Getenv("LINGER_FAKE_OMLX_SIGINT_DELAY_MS"); delayMS != "" {
		if ms, err := strconv.Atoi(delayMS); err == nil && ms > 0 {
			sigDelay = time.Duration(ms) * time.Millisecond
		}
	}
	// Explicitly trap SIGINT/SIGTERM so runners inheriting SIG_IGN for SIGINT
	// still exit promptly on graceful Stop/Close instead of waiting out the
	// 10s shutdown grace window.
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		<-sigCh
		if sigDelay > 0 {
			time.Sleep(sigDelay)
		}
		os.Exit(0)
	}()
	server := &http.Server{Addr: net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), Handler: mux}
	if err := server.ListenAndServe(); err != nil {
		return 1
	}
	return 0
}

func freeLoopbackPort(t *testing.T) int {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen free port: %v", err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	_ = listener.Close()
	return port
}

func startFakeManagedOMLXBackendEnv(t *testing.T, extraEnv map[string]string) *OMLXBackend {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:       exe,
		BasePath:         t.TempDir(),
		ModelDir:         t.TempDir(),
		Host:             "127.0.0.1",
		Port:             freeLoopbackPort(t),
		NoHFCache:        true,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	backend.readyPollInterval = 10 * time.Millisecond
	backend.loadPollInterval = 20 * time.Millisecond
	env := map[string]string{"LINGER_FAKE_OMLX_SERVER": "1", "PATH": os.Getenv("PATH")}
	for k, v := range extraEnv {
		env[k] = v
	}
	if err := backend.Start(context.Background(), withFakeGoRace(env)); err != nil {
		t.Fatalf("backend.Start: %v", err)
	}
	t.Cleanup(func() { _ = backend.Close(context.Background()) })
	waitFor(t, "fake managed omlx healthy", func() bool {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		return backend.Healthy(ctx)
	})
	return backend
}

func startFakeManagedOMLXBackend(t *testing.T) *OMLXBackend {
	t.Helper()
	return startFakeManagedOMLXBackendEnv(t, nil)
}

// P2-2: duration + jitter saturates instead of wrapping negative.
func TestCrashAutoRestartBackoffSaturatesAtMaxInt64(t *testing.T) {
	t.Parallel()
	mgr := newCrashAutoRestartManager()
	mgr.policy.BaseBackoff = time.Duration(math.MaxInt64)
	mgr.policy.MaxBackoff = time.Duration(math.MaxInt64)
	mgr.policy.MaxJitter = time.Second
	mgr.policy.JitterFunc = func(time.Duration) time.Duration { return time.Second }
	got := mgr.computeBackoff(1)
	if got != time.Duration(math.MaxInt64) {
		t.Fatalf("saturated backoff = %v, want MaxInt64", got)
	}
	if got < 0 {
		t.Fatalf("backoff wrapped negative: %v", got)
	}
}

// P1-3: fatal/ambiguous triggers never schedule; a positively transient
// crash still does.
func TestCrashAutoRestartFatalAndAmbiguousTriggersNeverSchedule(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name   string
		detail string
	}{
		{name: "oom_killer", detail: "killed by OOM killer"},
		{name: "insufficient_vram", detail: "insufficient VRAM"},
		{name: "model_file_missing", detail: "model file missing"},
		{name: "invalid_startup_config", detail: "invalid startup config"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
			timers := newFakeCrashTimerFactory()
			backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
			lib := newBackendCrashLibrary(t, backend, clock, timers)
			lib.Refresh(context.Background())
			backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", tc.detail))
			lib.Refresh(context.Background())
			if timers.count() != 0 {
				t.Fatalf("trigger %q scheduled %d restarts, want 0 (fail-closed)", tc.detail, timers.count())
			}
			if st := lib.CrashAutoRestartStatus(testModel); st.PendingRestart || st.DesiredLoaded {
				t.Fatalf("fatal/ambiguous trigger %q left model armed: %+v", tc.detail, st)
			}
		})
	}
	t.Run("positive_transient_still_schedules", func(t *testing.T) {
		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
		lib := newBackendCrashLibrary(t, backend, clock, timers)
		lib.Refresh(context.Background())
		backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine process exited unexpectedly"))
		lib.Refresh(context.Background())
		tm := timers.waitNext(t)
		if tm.duration != 2*time.Second {
			t.Fatalf("backoff = %v, want 2s", tm.duration)
		}
	})
}

// P1-3 through the legacy status parser boundary.
func TestCrashAutoRestartFatalDetailViaLegacyStatusNeverSchedules(t *testing.T) {
	t.Parallel()
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "loaded")))
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	lib, _ := newCrashTestLibrary(t, fake, clock, timers)
	lib.Refresh(context.Background())
	fake.write("status.json", status(failedRow(testModel, "HEALTH_CHECK_FAILED", "killed by OOM killer")))
	lib.Refresh(context.Background())
	if timers.count() != 0 {
		t.Fatalf("legacy OOM-killer trigger scheduled %d restarts, want 0", timers.count())
	}
}

// P1-2: UnloadAllLoaded and UnloadIdleModels disarm a crashed model's
// pending restart before loaded-only filtering.
func TestCrashAutoRestartBulkAndIdleUnloadDisarmCrashedPending(t *testing.T) {
	t.Parallel()
	setup := func(t *testing.T) (*Library, *fakeCrashBackend, *fakeCrashTimerFactory) {
		t.Helper()
		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
		lib := newBackendCrashLibrary(t, backend, clock, timers)
		lib.Refresh(context.Background())
		backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
		lib.Refresh(context.Background())
		if !lib.CrashAutoRestartStatus(testModel).PendingRestart {
			t.Fatal("precondition: crash restart not pending")
		}
		return lib, backend, timers
	}
	assertDisarmed := func(t *testing.T, lib *Library, backend *fakeCrashBackend, timers *fakeCrashTimerFactory) {
		t.Helper()
		st := lib.CrashAutoRestartStatus(testModel)
		if st.PendingRestart || st.DesiredLoaded {
			t.Fatalf("model still armed after bulk/idle unload: %+v", st)
		}
		// Fire every created timer; nothing may load afterwards.
		for _, tm := range timers.timers {
			tm.Fire(time.Now())
		}
		time.Sleep(50 * time.Millisecond)
		if got := backend.LoadCallCount(); got != 0 {
			t.Fatalf("ghost load after bulk/idle unload: loads=%d", got)
		}
	}

	t.Run("UnloadAllLoaded", func(t *testing.T) {
		lib, backend, timers := setup(t)
		lib.UnloadAllLoaded(context.Background())
		assertDisarmed(t, lib, backend, timers)
	})
	t.Run("UnloadIdleModels_target", func(t *testing.T) {
		lib, backend, timers := setup(t)
		lib.UnloadIdleModels(context.Background(), testModel)
		assertDisarmed(t, lib, backend, timers)
	})
	t.Run("UnloadIdleModels_bulk", func(t *testing.T) {
		lib, backend, timers := setup(t)
		lib.UnloadIdleModels(context.Background(), "")
		assertDisarmed(t, lib, backend, timers)
	})
}

// P1-2: backend-only Cancel/Remove disarm even with no legacy tool.
func TestCrashAutoRestartBackendOnlyCancelRemoveDisarm(t *testing.T) {
	t.Parallel()
	for _, actionName := range []string{ActionCancel, ActionRemove} {
		t.Run(actionName, func(t *testing.T) {
			clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
			timers := newFakeCrashTimerFactory()
			backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
			lib := newBackendCrashLibrary(t, backend, clock, timers)
			lib.Refresh(context.Background())
			backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
			lib.Refresh(context.Background())
			tm := timers.waitNext(t)

			refusal, answered := lib.Act(context.Background(), Action{Name: actionName, Model: testModel}, soon())
			if !answered {
				t.Fatalf("%s unanswered", actionName)
			}
			if actionName == ActionCancel && refusal != nil {
				t.Fatalf("backend-only cancel refusal = %+v, want nil (accepted)", refusal)
			}
			if st := lib.CrashAutoRestartStatus(testModel); st.PendingRestart || st.DesiredLoaded {
				t.Fatalf("backend-only %s left model armed: %+v", actionName, st)
			}
			if !tm.Stopped() {
				t.Fatalf("backend-only %s did not stop pending timer", actionName)
			}
			clock.Advance(10 * time.Second)
			tm.Fire(clock.Now())
			time.Sleep(30 * time.Millisecond)
			if got := backend.LoadCallCount(); got != 0 {
				t.Fatalf("ghost load after backend-only %s: loads=%d", actionName, got)
			}
		})
	}
}

// P1-2 read epoch: a Refresh paused mid-read across a suppression cannot
// rearm recovery from its stale loaded snapshot.
func TestCrashAutoRestartStaleLoadedRefreshCannotRearmAfterSuppress(t *testing.T) {
	t.Parallel()
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "loaded")))
	gate := filepath.Join(fake.state, "status-wait")
	if err := os.WriteFile(gate, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(gate) })
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	lib, _ := newCrashTestLibrary(t, fake, clock, timers)

	done := make(chan struct{})
	go func() {
		defer close(done)
		lib.Refresh(context.Background())
	}()
	entered := filepath.Join(fake.state, "status-entered")
	waitFor(t, "status read entered gate", func() bool {
		_, err := os.Stat(entered)
		return err == nil
	})
	lib.SuppressCrashAutoRestart(testModel, "explicit_unload")
	if err := os.Remove(gate); err != nil {
		t.Fatal(err)
	}
	<-done

	st := lib.CrashAutoRestartStatus(testModel)
	if st.DesiredLoaded {
		t.Fatalf("stale pre-suppression loaded observation rearmed recovery: %+v", st)
	}
	if timers.count() != 0 {
		t.Fatalf("stale observation scheduled %d restarts", timers.count())
	}
}
