package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

var seam4BAllowedEventKeys = map[string]struct{}{
	"kind":                 {},
	"memoryArbiterYielded": {},
	"generation":           {},
	"eventSeq":             {},
	"updatedAtMs":          {},
	"ttlMs":                {},
	"reason":               {},
}

func assertSeam4BWirePayload(t *testing.T, raw []byte) MemoryArbiterYieldEvent {
	t.Helper()
	var generic map[string]any
	if err := json.Unmarshal(raw, &generic); err != nil {
		t.Fatalf("unmarshal generic Seam 4B payload %q: %v", string(raw), err)
	}
	if len(generic) == 0 || len(generic) > len(seam4BAllowedEventKeys) {
		t.Fatalf("unexpected field count %d in %q", len(generic), string(raw))
	}
	for k := range generic {
		if _, ok := seam4BAllowedEventKeys[k]; !ok {
			t.Fatalf("unsupported Seam 4B field %q in %q", k, string(raw))
		}
	}
	var ev MemoryArbiterYieldEvent
	if err := json.Unmarshal(raw, &ev); err != nil {
		t.Fatalf("unmarshal typed event %q: %v", string(raw), err)
	}
	switch ev.Kind {
	case MemoryArbiterEventKindYield:
		if !ev.MemoryArbiterYielded {
			t.Fatalf("memory_arbiter_yield must set memoryArbiterYielded=true: %+v", ev)
		}
		if ev.TTLMs < minYieldTTLMs || ev.TTLMs > maxYieldTTLMs {
			t.Fatalf("memory_arbiter_yield ttlMs=%d outside [%d, %d]", ev.TTLMs, minYieldTTLMs, maxYieldTTLMs)
		}
	case MemoryArbiterEventKindResume:
		if ev.MemoryArbiterYielded {
			t.Fatalf("memory_arbiter_resume must set memoryArbiterYielded=false: %+v", ev)
		}
		if _, hasTTL := generic["ttlMs"]; hasTTL {
			t.Fatalf("memory_arbiter_resume must omit ttlMs when 0, got %q", string(raw))
		}
	default:
		t.Fatalf("unsupported Seam 4B kind %q", ev.Kind)
	}
	if ev.Generation < 1 || ev.Generation > maxJSSafeInteger {
		t.Fatalf("generation=%d outside safe positive integer range", ev.Generation)
	}
	if ev.EventSeq < 1 || ev.EventSeq > maxJSSafeInteger {
		t.Fatalf("eventSeq=%d outside safe positive integer range", ev.EventSeq)
	}
	if ev.UpdatedAtMs < 0 || ev.UpdatedAtMs > maxJSSafeInteger {
		t.Fatalf("updatedAtMs=%d outside safe non-negative integer range", ev.UpdatedAtMs)
	}
	if ev.Reason == "" || len(ev.Reason) > maxYieldReasonLength || !isPrintableASCII(ev.Reason) {
		t.Fatalf("invalid reason %q", ev.Reason)
	}
	return ev
}

func TestMemoryArbiterYieldPublisherSeam4BSchemaParityAndMonotonicOrdering(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	const bearer = "seam4c-loopback-secret-token"

	var (
		mu       sync.Mutex
		received []MemoryArbiterYieldEvent
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != HybridRouterAvailabilityEventsPath {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if got := r.Header.Get("Authorization"); got != "Bearer "+bearer {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if ct := r.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		body, err := io.ReadAll(r.Body)
		if err != nil {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		ev := assertSeam4BWirePayload(t, body)
		mu.Lock()
		received = append(received, ev)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"applied":true}`)
	}))
	t.Cleanup(srv.Close)

	var clockMs atomic.Int64
	clockMs.Store(1_735_500_000_000)
	nowFn := func() time.Time { return time.UnixMilli(clockMs.Load()) }

	pub, err := NewMemoryArbiterYieldPublisher(MemoryArbiterYieldPublisherConfig{
		StateDir:    stateDir,
		PushURL:     srv.URL,
		BearerToken: bearer,
		TTLMs:       25_000,
		Now:         nowFn,
	})
	if err != nil {
		t.Fatalf("NewMemoryArbiterYieldPublisher: %v", err)
	}

	// 1. 0 -> 1 soft yield emits memory_arbiter_yield (seq=1), sanitizing dangerous reason key.
	relSoft1 := pub.AcquireYield(MemoryArbiterStrategySoftYield, "__proto__")
	// 2. 1 -> 2 nested soft yield emits no duplicate event.
	relSoft2 := pub.AcquireYield(MemoryArbiterStrategySoftYield, "second_soft_yield")
	// 3. Upgrade to exclusive emits memory_arbiter_yield (seq=2) with exclusive reason, even on clock rollback.
	clockMs.Add(-500)
	relEx := pub.AcquireYield(MemoryArbiterStrategyExclusive, "")
	// 4. Releasing exclusive + first soft lease while second soft lease remains keeps yielded=true.
	relEx()
	relSoft1()
	// 5. Releasing final active lease (1 -> 0) emits memory_arbiter_resume (seq=3).
	clockMs.Add(1_000)
	relSoft2()
	relSoft2() // idempotent double release

	flushCtx, flushCancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer flushCancel()
	if err := pub.Flush(flushCtx); err != nil {
		t.Fatalf("Flush: %v", err)
	}

	mu.Lock()
	gotEvents := append([]MemoryArbiterYieldEvent(nil), received...)
	mu.Unlock()
	if len(gotEvents) != 3 {
		t.Fatalf("received %d HTTP events, want 3: %+v", len(gotEvents), gotEvents)
	}
	if gotEvents[0].Kind != MemoryArbiterEventKindYield || gotEvents[0].EventSeq != 1 || gotEvents[0].TTLMs != 25_000 || gotEvents[0].Reason != reasonSoftYield {
		t.Fatalf("unexpected event[0]: %+v", gotEvents[0])
	}
	if gotEvents[1].Kind != MemoryArbiterEventKindYield || gotEvents[1].EventSeq != 2 || gotEvents[1].Reason != reasonExclusiveLease {
		t.Fatalf("unexpected event[1]: %+v", gotEvents[1])
	}
	if gotEvents[1].UpdatedAtMs < gotEvents[0].UpdatedAtMs {
		t.Fatalf("updatedAtMs regressed across clock rollback: %d < %d", gotEvents[1].UpdatedAtMs, gotEvents[0].UpdatedAtMs)
	}
	if gotEvents[2].Kind != MemoryArbiterEventKindResume || gotEvents[2].EventSeq != 3 || gotEvents[2].MemoryArbiterYielded || gotEvents[2].Reason != reasonLeasesReleased {
		t.Fatalf("unexpected event[2]: %+v", gotEvents[2])
	}

	signalPath := filepath.Join(stateDir, MemoryArbiterSignalFilename)
	diskRaw, err := os.ReadFile(signalPath)
	if err != nil {
		t.Fatalf("read %s: %v", signalPath, err)
	}
	diskEv := assertSeam4BWirePayload(t, diskRaw)
	if diskEv != gotEvents[2] {
		t.Fatalf("final signal file %+v != final HTTP event %+v", diskEv, gotEvents[2])
	}
	if runtime.GOOS != "windows" {
		info, err := os.Lstat(signalPath)
		if err != nil {
			t.Fatalf("lstat signal file: %v", err)
		}
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Fatalf("signal file mode = %#o, want 0600", perm)
		}
	}

	if err := pub.Close(context.Background()); err != nil {
		t.Fatalf("Close: %v", err)
	}

	// Restarted publisher with rolled-back clock must still receive a strictly higher generation.
	clockMs.Add(-10_000)
	pub2, err := NewMemoryArbiterYieldPublisher(MemoryArbiterYieldPublisherConfig{
		StateDir: stateDir,
		Now:      nowFn,
	})
	if err != nil {
		t.Fatalf("NewMemoryArbiterYieldPublisher 2: %v", err)
	}
	defer func() { _ = pub2.Close(context.Background()) }()
	if pub2.generation <= pub.generation {
		t.Fatalf("restarted generation %d <= previous generation %d", pub2.generation, pub.generation)
	}
}

func TestMemoryArbiterYieldPublisherDualChannelSub100msAndSymlinkRejection(t *testing.T) {
	t.Parallel()

	// 1. Even when loopback HTTP hangs for 350ms, AcquireYield/Release never block and
	//    memory-arbiter-event.json updates in <100ms for BOTH yield and resume.
	stateDir := t.TempDir()
	httpRelease := make(chan struct{})
	defer close(httpRelease)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		select {
		case <-httpRelease:
		case <-time.After(350 * time.Millisecond):
		}
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(srv.Close)

	pub, err := NewMemoryArbiterYieldPublisher(MemoryArbiterYieldPublisherConfig{
		StateDir:    stateDir,
		PushURL:     srv.URL,
		PushTimeout: 300 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewMemoryArbiterYieldPublisher: %v", err)
	}

	signalPath := filepath.Join(stateDir, MemoryArbiterSignalFilename)
	waitSignalKind := func(wantKind string) time.Duration {
		t.Helper()
		start := time.Now()
		deadline := start.Add(95 * time.Millisecond)
		for time.Now().Before(deadline) {
			if raw, readErr := os.ReadFile(signalPath); readErr == nil && len(raw) > 0 {
				var ev MemoryArbiterYieldEvent
				if json.Unmarshal(raw, &ev) == nil && ev.Kind == wantKind {
					return time.Since(start)
				}
			}
			time.Sleep(time.Millisecond)
		}
		t.Fatalf("timed out (>95ms) waiting for %s in %s", wantKind, signalPath)
		return 0
	}

	t0 := time.Now()
	rel := pub.AcquireYield(MemoryArbiterStrategySoftYield, "mflux_image_burst")
	if callDur := time.Since(t0); callDur > 15*time.Millisecond {
		t.Fatalf("AcquireYield blocked for %v", callDur)
	}
	_ = waitSignalKind(MemoryArbiterEventKindYield)

	t1 := time.Now()
	rel()
	if relDur := time.Since(t1); relDur > 15*time.Millisecond {
		t.Fatalf("release blocked for %v", relDur)
	}
	_ = waitSignalKind(MemoryArbiterEventKindResume)

	closeCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := pub.Close(closeCtx); err != nil {
		t.Fatalf("Close: %v", err)
	}

	entries, err := os.ReadDir(stateDir)
	if err != nil {
		t.Fatalf("ReadDir: %v", err)
	}
	for _, entry := range entries {
		if strings.Contains(entry.Name(), ".tmp-") {
			t.Fatalf("stray temp file left behind: %s", entry.Name())
		}
	}

	// 2. Reject symlinked state directory and symlinked target file fail-closed.
	root := t.TempDir()
	realOutside := filepath.Join(root, "outside")
	if err := os.MkdirAll(realOutside, 0o700); err != nil {
		t.Fatalf("mkdir outside: %v", err)
	}
	victimFile := filepath.Join(realOutside, "victim.json")
	if err := os.WriteFile(victimFile, []byte("untouched"), 0o600); err != nil {
		t.Fatalf("write victim: %v", err)
	}

	symlinkDir := filepath.Join(root, "symlink-state")
	if symlinkErr := os.Symlink(realOutside, symlinkDir); symlinkErr == nil {
		if writeErr := atomicWriteYieldSignalFile(symlinkDir, []byte("{}\n")); !errors.Is(writeErr, ErrSymlinkedYieldSignalPath) {
			t.Fatalf("symlinked stateDir err = %v, want ErrSymlinkedYieldSignalPath", writeErr)
		}
		if _, statErr := os.Lstat(filepath.Join(realOutside, MemoryArbiterSignalFilename)); !os.IsNotExist(statErr) {
			t.Fatalf("expected zero writes through symlinked stateDir, statErr=%v", statErr)
		}
	}

	safeDir := filepath.Join(root, "safe-state")
	if err := os.MkdirAll(safeDir, 0o700); err != nil {
		t.Fatalf("mkdir safeDir: %v", err)
	}
	if symlinkErr := os.Symlink(victimFile, filepath.Join(safeDir, MemoryArbiterSignalFilename)); symlinkErr == nil {
		if writeErr := atomicWriteYieldSignalFile(safeDir, []byte("{}\n")); !errors.Is(writeErr, ErrSymlinkedYieldSignalPath) {
			t.Fatalf("symlinked target file err = %v, want ErrSymlinkedYieldSignalPath", writeErr)
		}
		gotVictim, err := os.ReadFile(victimFile)
		if err != nil || string(gotVictim) != "untouched" {
			t.Fatalf("victim file modified: %q err=%v", string(gotVictim), err)
		}
	}
}

func TestMemoryArbiterYieldPublisherLoopbackSecurityAndCleanShutdown(t *testing.T) {
	t.Parallel()

	validCases := map[string]string{
		"http://127.0.0.1:4319": "http://127.0.0.1:4319" + HybridRouterAvailabilityEventsPath,
		"http://[::1]:4319/":    "http://[::1]:4319" + HybridRouterAvailabilityEventsPath,
		"http://LOCALHOST:4319/internal/v1/hybrid-router/availability-events/": "http://localhost:4319" + HybridRouterAvailabilityEventsPath,
	}
	for raw, want := range validCases {
		got, err := ValidateHybridRouterLoopbackPushURL(raw)
		if err != nil || got != want {
			t.Fatalf("ValidateHybridRouterLoopbackPushURL(%q) = (%q, %v), want (%q, nil)", raw, got, err, want)
		}
	}

	invalidURLs := []string{
		"",
		"https://127.0.0.1:4319",
		"http://192.168.1.25:4319",
		"http://10.0.0.8:4319",
		"http://node-services:4319",
		"http://evil.example.com:4319",
		"http://token@127.0.0.1:4319",
		"http://127.0.0.1:4319?foo=1",
		"http://127.0.0.1:4319#frag",
		"http://127.0.0.1:4319\\bad",
		"http://[fe80::1%25en0]:4319",
		"http://127.0.0.1:0",
		"http://127.0.0.1:70000",
		"http://127.0.0.1:4319\n",
	}
	for _, bad := range invalidURLs {
		if _, err := ValidateHybridRouterLoopbackPushURL(bad); !errors.Is(err, ErrNonLoopbackYieldPushURL) {
			t.Fatalf("ValidateHybridRouterLoopbackPushURL(%q) err = %v, want ErrNonLoopbackYieldPushURL", bad, err)
		}
	}

	if _, err := NewMemoryArbiterYieldPublisher(MemoryArbiterYieldPublisherConfig{
		PushURL:     "http://127.0.0.1:4319",
		BearerToken: "bad token",
	}); !errors.Is(err, ErrInvalidYieldBearerToken) {
		t.Fatalf("whitespace bearer err = %v, want ErrInvalidYieldBearerToken", err)
	}

	// Redirect target must NEVER be contacted or receive bearer token.
	var redirectHits atomic.Int32
	redirectTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirectHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(redirectTarget.Close)

	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, redirectTarget.URL, http.StatusTemporaryRedirect)
	}))
	t.Cleanup(redirector.Close)

	stateDir := t.TempDir()
	baseGoroutines := runtime.NumGoroutine()

	pub, err := NewMemoryArbiterYieldPublisher(MemoryArbiterYieldPublisherConfig{
		StateDir:    stateDir,
		PushURL:     redirector.URL,
		BearerToken: "top-secret-internal-token",
	})
	if err != nil {
		t.Fatalf("NewMemoryArbiterYieldPublisher: %v", err)
	}
	_ = pub.AcquireYield(MemoryArbiterStrategyExclusive, "wan_video_generation")
	if err := pub.Flush(context.Background()); err != nil {
		t.Fatalf("Flush: %v", err)
	}
	if got := redirectHits.Load(); got != 0 {
		t.Fatalf("redirect target received %d requests, want 0", got)
	}

	// Close while still yielded must emit memory_arbiter_resume (reason=arbiter_closed) and drain all goroutines.
	if err := pub.Close(context.Background()); err != nil {
		t.Fatalf("Close: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(stateDir, MemoryArbiterSignalFilename))
	if err != nil {
		t.Fatalf("ReadFile after Close: %v", err)
	}
	closedEv := assertSeam4BWirePayload(t, raw)
	if closedEv.Kind != MemoryArbiterEventKindResume || closedEv.Reason != reasonClosed {
		t.Fatalf("expected resume with reason=%q on Close, got %+v", reasonClosed, closedEv)
	}

	deadline := time.Now().Add(time.Second)
	for runtime.NumGoroutine() > baseGoroutines+2 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if after := runtime.NumGoroutine(); after > baseGoroutines+2 {
		t.Fatalf("goroutine count after Close = %d, baseline = %d", after, baseGoroutines)
	}
}

func TestMemoryArbiterYieldPublisherObservedProbeConcurrencyAndEnvWiring(t *testing.T) {
	t.Parallel()

	// 1. Verify env resolution + HKDF node-services-internal credential parity.
	envMap := map[string]string{
		"LINGER_SECRET_SEED":          "local-development-secret-seed-not-for-production",
		"TEAMHUB_NODE_SERVICES_URL":   "http://127.0.0.1:4319",
		"LINGER_OMLX_DESCRIPTOR_FILE": "/tmp/custom-omlx/omlx-runtime.json",
	}
	lookup := func(k string) string { return envMap[k] }
	if gotDir := resolveMemoryArbiterSignalDir("/tmp/ignored-comp", lookup); gotDir != filepath.Clean("/tmp/custom-omlx") {
		t.Fatalf("resolveMemoryArbiterSignalDir = %q, want /tmp/custom-omlx", gotDir)
	}
	pushURL, token := resolveHybridRouterLoopbackPushConfig(lookup)
	if pushURL != "http://127.0.0.1:4319"+HybridRouterAvailabilityEventsPath || len(token) != 43 || !strings.HasPrefix(token, "FB3ayzky") {
		t.Fatalf("resolveHybridRouterLoopbackPushConfig = (%q, prefix=%q len=%d)", pushURL, token[:min(len(token), 8)], len(token))
	}
	// Non-loopback Docker service URL must resolve to disabled HTTP push ("", "").
	dockerURL, dockerTok := resolveHybridRouterLoopbackPushConfig(func(k string) string {
		if k == "TEAMHUB_NODE_SERVICES_URL" {
			return "http://node-services:4319"
		}
		return envMap[k]
	})
	if dockerURL != "" || dockerTok != "" {
		t.Fatalf("expected non-loopback TEAMHUB_NODE_SERVICES_URL disabled, got (%q, %q)", dockerURL, dockerTok)
	}

	// 2. Observed arbiter yield + 4ms YieldActiveProbe auto-emits resume in <100ms, plus concurrent leases.
	stateDir := t.TempDir()
	var yieldActive atomic.Bool
	var seqMu sync.Mutex
	var seenSeqs []int64

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		ev := assertSeam4BWirePayload(t, body)
		seqMu.Lock()
		seenSeqs = append(seenSeqs, ev.EventSeq)
		seqMu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(srv.Close)

	pub, err := NewMemoryArbiterYieldPublisher(MemoryArbiterYieldPublisherConfig{
		StateDir:         stateDir,
		PushURL:          srv.URL,
		MonitorInterval:  4 * time.Millisecond,
		YieldActiveProbe: yieldActive.Load,
	})
	if err != nil {
		t.Fatalf("NewMemoryArbiterYieldPublisher: %v", err)
	}
	defer func() { _ = pub.Close(context.Background()) }()

	var lib Library
	guard := &fakeArbiterGuard{}
	lib.SetMemoryArbiter(guard)
	lib.SetMemoryArbiterYieldPublisher(pub)
	if lib.MemoryArbiterYieldPublisher() != pub || !lib.HasMemoryArbiter() {
		t.Fatal("expected Library to preserve both MemoryArbiterGuard and MemoryArbiterYieldPublisher")
	}
	lib.SetMemoryArbiter(nil)
	if lib.MemoryArbiterYieldPublisher() != pub || lib.HasMemoryArbiter() {
		t.Fatal("expected SetMemoryArbiter(nil) to preserve MemoryArbiterYieldPublisher")
	}

	yieldActive.Store(true)
	pub.ObserveArbiterYield(MemoryArbiterStrategySoftYield, "")
	if err := pub.Flush(context.Background()); err != nil {
		t.Fatalf("Flush after ObserveArbiterYield: %v", err)
	}

	tRelease := time.Now()
	yieldActive.Store(false)
	signalPath := filepath.Join(stateDir, MemoryArbiterSignalFilename)
	resumed := false
	for time.Since(tRelease) < 95*time.Millisecond {
		if raw, readErr := os.ReadFile(signalPath); readErr == nil {
			var ev MemoryArbiterYieldEvent
			if json.Unmarshal(raw, &ev) == nil && ev.Kind == MemoryArbiterEventKindResume {
				resumed = true
				break
			}
		}
		time.Sleep(2 * time.Millisecond)
	}
	if !resumed {
		t.Fatal("observed arbiter release did not emit memory_arbiter_resume within 95ms")
	}

	// 3. Concurrent acquire/release storm preserves monotonic EventSeq and settles on resume.
	var wg sync.WaitGroup
	for i := range 16 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			st := MemoryArbiterStrategySoftYield
			if idx%4 == 0 {
				st = MemoryArbiterStrategyExclusive
			}
			rel := pub.AcquireYield(st, "")
			time.Sleep(time.Millisecond)
			rel()
		}(i)
	}
	wg.Wait()
	if err := pub.Flush(context.Background()); err != nil {
		t.Fatalf("Flush after storm: %v", err)
	}

	seqMu.Lock()
	seqs := append([]int64(nil), seenSeqs...)
	seqMu.Unlock()
	for i := 1; i < len(seqs); i++ {
		if seqs[i] <= seqs[i-1] {
			t.Fatalf("non-monotonic HTTP eventSeq delivery: %v", seqs)
		}
	}
	finalRaw, err := os.ReadFile(signalPath)
	if err != nil {
		t.Fatalf("ReadFile final signal: %v", err)
	}
	finalEv := assertSeam4BWirePayload(t, finalRaw)
	if finalEv.Kind != MemoryArbiterEventKindResume || finalEv.MemoryArbiterYielded {
		t.Fatalf("expected settled state to be memory_arbiter_resume, got %+v", finalEv)
	}
}
