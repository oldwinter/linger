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

func TestMemoryArbiterYieldPublisherFlushDrainsBothQueuesAtWatermark(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	file1Entered := make(chan struct{})
	allowFile1Finish := make(chan struct{})
	file1Done := make(chan struct{})
	seq1Entered := make(chan struct{})
	allowSeq1Finish := make(chan struct{})
	seq2Entered := make(chan struct{})
	allowSeq2Finish := make(chan struct{})
	closeIfOpen := func(ch chan struct{}) {
		select {
		case <-ch:
		default:
			close(ch)
		}
	}
	defer func() {
		closeIfOpen(allowFile1Finish)
		closeIfOpen(allowSeq1Finish)
		closeIfOpen(allowSeq2Finish)
	}()

	var (
		file1Once     sync.Once
		seq1Once      sync.Once
		seq2Once      sync.Once
		httpDelivered atomic.Int32
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		ev := assertSeam4BWirePayload(t, body)
		switch ev.EventSeq {
		case 1:
			seq1Once.Do(func() { close(seq1Entered) })
			select {
			case <-allowSeq1Finish:
			case <-r.Context().Done():
				return
			}
		default:
			seq2Once.Do(func() { close(seq2Entered) })
			select {
			case <-allowSeq2Finish:
			case <-r.Context().Done():
				return
			}
		}
		httpDelivered.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(srv.Close)

	pub, err := NewMemoryArbiterYieldPublisher(MemoryArbiterYieldPublisherConfig{
		StateDir:    stateDir,
		PushURL:     srv.URL,
		PushTimeout: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewMemoryArbiterYieldPublisher: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = pub.Close(ctx)
	}()

	pub.writeSignalFile = func(ctx context.Context, dir string, payload []byte) error {
		isFirst := false
		file1Once.Do(func() {
			isFirst = true
			close(file1Entered)
			<-allowFile1Finish
		})
		writeErr := atomicWriteYieldSignalFileContext(ctx, dir, payload)
		if isFirst {
			close(file1Done)
		}
		return writeErr
	}

	rel := pub.AcquireYield(MemoryArbiterStrategySoftYield, "dual_queue_flush")

	// Wait until BOTH fileQ and httpQ have actively entered delivery for seq=1.
	<-file1Entered
	<-seq1Entered

	// 1. Enter Flush while BOTH fileQ and httpQ are active, then let fileQ finish mid-Flush while
	//    httpQ stays in flight. Flush MUST NOT return nil until httpQ also drains.
	shortErrCh := make(chan error, 1)
	shortCtx, shortCancel := context.WithCancel(context.Background())
	defer shortCancel()
	shortPolls := make(chan int, 4)
	var shortPollCount atomic.Int32
	go func() {
		shortErrCh <- pub.Flush(&flushBarrierContext{
			Context: shortCtx,
			onDonePoll: func() {
				if n := int(shortPollCount.Add(1)); n <= 2 {
					shortPolls <- n
				}
			},
		})
	}()
	if got := <-shortPolls; got != 1 {
		t.Fatalf("first Flush poll = %d, want 1", got)
	}
	close(allowFile1Finish)
	<-file1Done
	if got := <-shortPolls; got != 2 {
		t.Fatalf("second Flush poll after fileQ completion = %d, want 2", got)
	}
	shortCancel()

	if err := <-shortErrCh; !errors.Is(err, context.Canceled) {
		t.Fatalf("Flush while httpQ still in flight returned %v, want context.Canceled", err)
	}
	if got := httpDelivered.Load(); got != 0 {
		t.Fatalf("expected 0 completed HTTP deliveries while seq=1 blocked, got %d", got)
	}
	signalPath := filepath.Join(stateDir, MemoryArbiterSignalFilename)
	if raw, readErr := os.ReadFile(signalPath); readErr != nil || len(raw) == 0 {
		t.Fatalf("expected signal file written after file1Done, err=%v", readErr)
	}

	// 2. Start Flush for pre-Flush transitions (seq=1), then enqueue a post-Flush transition (seq=2)
	//    before seq=1 completes HTTP delivery. Flush must settle as soon as seq=1 finishes on BOTH
	//    fileQ and httpQ without starving on post-Flush seq=2.
	flushErrCh := make(chan error, 1)
	flushCtx, flushCancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer flushCancel()
	flushArmed := make(chan struct{})
	var armOnce sync.Once
	go func() {
		flushErrCh <- pub.Flush(&flushBarrierContext{
			Context:    flushCtx,
			onDonePoll: func() { armOnce.Do(func() { close(flushArmed) }) },
		})
	}()

	<-flushArmed
	rel() // enqueues post-Flush seq=2 while seq=1 is still in flight on httpQ
	close(allowSeq1Finish)
	<-seq2Entered

	if flushErr := <-flushErrCh; flushErr != nil {
		t.Fatalf("Flush starved on post-Flush httpQ churn instead of settling at pre-Flush watermark: %v", flushErr)
	}
	if got := httpDelivered.Load(); got < 1 {
		t.Fatalf("Flush returned nil before pre-Flush HTTP seq=1 completed (httpDelivered=%d)", got)
	}
	close(allowSeq2Finish)
}

func TestMemoryArbiterYieldPublisherCloseHonorsDeadlineOnStalledFileDelivery(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	pub, err := NewMemoryArbiterYieldPublisher(MemoryArbiterYieldPublisherConfig{
		StateDir: stateDir,
	})
	if err != nil {
		t.Fatalf("NewMemoryArbiterYieldPublisher: %v", err)
	}

	fileStallEntered := make(chan struct{})
	releaseFileStall := make(chan struct{})
	var (
		enteredOnce sync.Once
		releaseOnce sync.Once
		writeCalls  atomic.Int32
	)
	unblockStall := func() {
		releaseOnce.Do(func() { close(releaseFileStall) })
	}
	defer unblockStall()

	// Simulate an uninterruptible filesystem write stall (e.g., hung NFS/FUSE mount)
	// through the public AcquireYield -> Close(ctx) lifecycle.
	pub.writeSignalFile = func(_ context.Context, _ string, _ []byte) error {
		writeCalls.Add(1)
		enteredOnce.Do(func() { close(fileStallEntered) })
		<-releaseFileStall
		return nil
	}

	_ = pub.AcquireYield(MemoryArbiterStrategyExclusive, "stalled_filesystem_close")
	<-fileStallEntered

	closeCtx, closeCancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer closeCancel()

	closeErrCh := make(chan error, 1)
	start := time.Now()
	go func() {
		closeErrCh <- pub.Close(closeCtx)
	}()

	select {
	case closeErr := <-closeErrCh:
		elapsed := time.Since(start)
		if !errors.Is(closeErr, context.DeadlineExceeded) {
			t.Fatalf("Close(ctx) err = %v, want context.DeadlineExceeded", closeErr)
		}
		if elapsed > 250*time.Millisecond {
			t.Fatalf("Close(ctx) took %v, exceeding 40ms deadline bound", elapsed)
		}
	case <-time.After(250 * time.Millisecond):
		unblockStall()
		closeErr := <-closeErrCh
		t.Fatalf("Close(ctx) blocked past its 40ms context deadline waiting on stalled fileQ delivery (err=%v)", closeErr)
	}

	unblockStall()
	drainCtx, drainCancel := context.WithTimeout(context.Background(), time.Second)
	defer drainCancel()
	if err := pub.Close(drainCtx); err != nil {
		t.Fatalf("follow-up Close after unblocking stalled file write: %v", err)
	}
	if got := writeCalls.Load(); got != 1 {
		t.Fatalf("expected queued post-abort file writes to be discarded after Close timeout, got %d writeCalls", got)
	}
	if flushErr := pub.Flush(context.Background()); !errors.Is(flushErr, context.Canceled) {
		t.Fatalf("Flush after timed-out Close aborted queued resume = %v, want context.Canceled", flushErr)
	}
}

func TestMemoryArbiterYieldPublisherParentDirSymlinkTOCTOUConfinement(t *testing.T) {
	t.Parallel()

	var baseRoot string
	if runtime.GOOS == "darwin" {
		// Explicitly exercise macOS /tmp -> /private/tmp ancestor resolution alongside confinement.
		darwinTmp, err := os.MkdirTemp("/tmp", "seam4c-toctou-*")
		if err != nil {
			t.Fatalf("MkdirTemp(/tmp): %v", err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(darwinTmp) })
		baseRoot = darwinTmp
	} else {
		baseRoot = t.TempDir()
	}

	outsideParent := filepath.Join(baseRoot, "outside-parent")
	outsideLeaf := filepath.Join(outsideParent, "local-models")
	if err := os.MkdirAll(outsideLeaf, 0o700); err != nil {
		t.Fatalf("MkdirAll outsideLeaf: %v", err)
	}
	sentinelPath := filepath.Join(outsideLeaf, "sentinel.txt")
	if err := os.WriteFile(sentinelPath, []byte("keep"), 0o600); err != nil {
		t.Fatalf("write sentinel: %v", err)
	}

	assertOutsideClean := func() {
		t.Helper()
		for _, checkDir := range []string{outsideLeaf, outsideParent} {
			entries, readErr := os.ReadDir(checkDir)
			if readErr != nil {
				t.Fatalf("ReadDir(%s): %v", checkDir, readErr)
			}
			for _, ent := range entries {
				name := ent.Name()
				if name == "local-models" || name == "sentinel.txt" {
					continue
				}
				t.Fatalf("symlink escaped confinement: unexpected entry %q written inside %s", name, checkDir)
			}
		}
	}

	payload := []byte(`{"kind":"memory_arbiter_yield","memoryArbiterYielded":true,"generation":1,"eventSeq":1,"updatedAtMs":1,"ttlMs":1000,"reason":"toctou_check"}` + "\n")

	// 1. Deterministic rejection of both absolute and relative-sibling symlinked parent directories,
	//    even when the target leaf subdirectory already exists as a real directory.
	absParentLink := filepath.Join(baseRoot, "symlink-parent-abs")
	if err := os.Symlink(outsideParent, absParentLink); err == nil {
		if writeErr := atomicWriteYieldSignalFile(filepath.Join(absParentLink, "local-models"), payload); !errors.Is(writeErr, ErrSymlinkedYieldSignalPath) {
			t.Fatalf("absolute symlinked parent dir err = %v, want ErrSymlinkedYieldSignalPath", writeErr)
		}
		assertOutsideClean()
	}
	relParentLink := filepath.Join(baseRoot, "symlink-parent-rel")
	if err := os.Symlink("outside-parent", relParentLink); err == nil {
		if writeErr := atomicWriteYieldSignalFile(filepath.Join(relParentLink, "local-models"), payload); !errors.Is(writeErr, ErrSymlinkedYieldSignalPath) {
			t.Fatalf("relative sibling symlinked parent dir err = %v, want ErrSymlinkedYieldSignalPath", writeErr)
		}
		assertOutsideClean()
	}

	// 2. Baseline write through /tmp (on darwin) or TempDir must succeed cleanly.
	parentDir := filepath.Join(baseRoot, "state-parent")
	stateDir := filepath.Join(parentDir, "local-models")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatalf("MkdirAll stateDir: %v", err)
	}
	if err := atomicWriteYieldSignalFile(stateDir, payload); err != nil {
		t.Fatalf("baseline atomicWriteYieldSignalFile(%s): %v", stateDir, err)
	}

	backupLeaf := filepath.Join(parentDir, "local-models.bak")
	backupParent := filepath.Join(baseRoot, "state-parent.bak")

	stopCh := make(chan struct{})
	var writersWG sync.WaitGroup
	for range 4 {
		writersWG.Add(1)
		go func() {
			defer writersWG.Done()
			for {
				select {
				case <-stopCh:
					return
				default:
					_ = atomicWriteYieldSignalFile(stateDir, payload)
				}
			}
		}()
	}
	defer func() {
		select {
		case <-stopCh:
		default:
			close(stopCh)
		}
		writersWG.Wait()
	}()

	// 3. Concurrently swap both the leaf stateDir and its parent directory with absolute and
	//    relative-sibling symlinks pointing to outsideLeaf / outsideParent.
	for i := range 160 {
		switch i % 4 {
		case 0:
			if os.Rename(stateDir, backupLeaf) == nil {
				_ = os.Symlink(outsideLeaf, stateDir)
				time.Sleep(150 * time.Microsecond)
				_ = os.Remove(stateDir)
				_ = os.Rename(backupLeaf, stateDir)
			}
		case 1:
			if os.Rename(parentDir, backupParent) == nil {
				_ = os.Symlink(outsideParent, parentDir)
				time.Sleep(150 * time.Microsecond)
				_ = os.Remove(parentDir)
				_ = os.Rename(backupParent, parentDir)
			}
		case 2:
			if os.Rename(parentDir, backupParent) == nil {
				_ = os.Symlink("outside-parent", parentDir)
				time.Sleep(150 * time.Microsecond)
				_ = os.Remove(parentDir)
				_ = os.Rename(backupParent, parentDir)
			}
		default:
			if os.Rename(stateDir, backupLeaf) == nil {
				_ = os.Symlink(filepath.Join("..", "outside-parent", "local-models"), stateDir)
				time.Sleep(150 * time.Microsecond)
				_ = os.Remove(stateDir)
				_ = os.Rename(backupLeaf, stateDir)
			}
		}
		assertOutsideClean()
	}

	close(stopCh)
	writersWG.Wait()
	assertOutsideClean()
}

type flushBarrierContext struct {
	context.Context
	onDonePoll func()
}

func (c *flushBarrierContext) Done() <-chan struct{} {
	if c.onDonePoll != nil {
		c.onDonePoll()
	}
	return c.Context.Done()
}

func TestMemoryArbiterYieldPublisherOverflowCoalescesTrailingResumeAndPromotesFlushWatermark(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	file1Entered := make(chan struct{})
	allowFile1Finish := make(chan struct{})
	http1Entered := make(chan struct{})
	allowHTTP1Finish := make(chan struct{})
	http2Entered := make(chan struct{})
	allowHTTP2Finish := make(chan struct{})
	allowHTTP3Plus := make(chan struct{})
	closeIfOpen := func(ch chan struct{}) {
		select {
		case <-ch:
		default:
			close(ch)
		}
	}

	var (
		file1Once   sync.Once
		http1Once   sync.Once
		http2Once   sync.Once
		httpCallSeq atomic.Int32
		httpMu      sync.Mutex
		httpEvents  []MemoryArbiterYieldEvent
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		ev := assertSeam4BWirePayload(t, body)
		callNum := httpCallSeq.Add(1)
		switch callNum {
		case 1:
			http1Once.Do(func() { close(http1Entered) })
			select {
			case <-allowHTTP1Finish:
			case <-r.Context().Done():
				return
			}
		case 2:
			http2Once.Do(func() { close(http2Entered) })
			select {
			case <-allowHTTP2Finish:
			case <-r.Context().Done():
				return
			}
		default:
			select {
			case <-allowHTTP3Plus:
			case <-r.Context().Done():
				return
			}
		}
		httpMu.Lock()
		httpEvents = append(httpEvents, ev)
		httpMu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(srv.Close)

	pub, err := NewMemoryArbiterYieldPublisher(MemoryArbiterYieldPublisherConfig{
		StateDir:    stateDir,
		PushURL:     srv.URL,
		PushTimeout: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewMemoryArbiterYieldPublisher: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = pub.Close(ctx)
	}()
	defer func() {
		closeIfOpen(allowFile1Finish)
		closeIfOpen(allowHTTP1Finish)
		closeIfOpen(allowHTTP2Finish)
		closeIfOpen(allowHTTP3Plus)
	}()

	pub.writeSignalFile = func(ctx context.Context, dir string, payload []byte) error {
		file1Once.Do(func() {
			close(file1Entered)
			<-allowFile1Finish
		})
		return atomicWriteYieldSignalFileContext(ctx, dir, payload)
	}

	// 1. Pin both fileQ and httpQ in-flight on EventSeq=1 (yield).
	rel1 := pub.AcquireYield(MemoryArbiterStrategySoftYield, "initial_yield")
	<-file1Entered
	<-http1Entered

	// 2. Release lease (enqueues EventSeq=2 resume) and arm Flush targeting that resume watermark.
	rel1()
	flushCtx, flushCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer flushCancel()
	flushArmed := make(chan struct{})
	var armOnce sync.Once
	flushErrCh := make(chan error, 1)
	go func() {
		flushErrCh <- pub.Flush(&flushBarrierContext{
			Context:    flushCtx,
			onDonePoll: func() { armOnce.Do(func() { close(flushArmed) }) },
		})
	}()
	<-flushArmed

	// 3. Overflow both queues (> maxQueuedEvents) while workers remain busy on EventSeq=1,
	//    settling with ALL leases released (trailing memory_arbiter_resume).
	const burstPairs = maxQueuedEvents
	for range burstPairs {
		rel := pub.AcquireYield(MemoryArbiterStrategySoftYield, "overflow_burst")
		rel()
	}
	const wantFinalSeq = int64(2 + 2*burstPairs)

	// 4. Unblock EventSeq=1 on fileQ and httpQ. Flush MUST NOT return while post-overflow
	//    delivery (HTTP call #2) is still in flight.
	close(allowFile1Finish)
	close(allowHTTP1Finish)
	<-http2Entered
	select {
	case prematureErr := <-flushErrCh:
		t.Fatalf("Flush returned %v before coalesced post-overflow state finished HTTP delivery", prematureErr)
	default:
	}

	// 5. Release HTTP call #2. Flush must now settle with the latest trailing resume delivered
	//    on BOTH HTTP and the atomic signal file (never crossing a dropped resume while still yielded).
	close(allowHTTP2Finish)
	if flushErr := <-flushErrCh; flushErr != nil {
		t.Fatalf("Flush after overflow burst: %v", flushErr)
	}

	httpMu.Lock()
	gotHTTP := append([]MemoryArbiterYieldEvent(nil), httpEvents...)
	httpMu.Unlock()
	if len(gotHTTP) == 0 {
		t.Fatal("expected HTTP deliveries after Flush")
	}
	lastHTTP := gotHTTP[len(gotHTTP)-1]
	if lastHTTP.Kind != MemoryArbiterEventKindResume || lastHTTP.MemoryArbiterYielded || lastHTTP.EventSeq != wantFinalSeq {
		t.Fatalf("Flush returned before trailing resume delivered on HTTP: lastHTTP=%+v wantSeq=%d allHTTP=%+v", lastHTTP, wantFinalSeq, gotHTTP)
	}

	diskRaw, err := os.ReadFile(filepath.Join(stateDir, MemoryArbiterSignalFilename))
	if err != nil {
		t.Fatalf("ReadFile signal after overflow Flush: %v", err)
	}
	diskEv := assertSeam4BWirePayload(t, diskRaw)
	if diskEv.Kind != MemoryArbiterEventKindResume || diskEv.MemoryArbiterYielded || diskEv.EventSeq != wantFinalSeq {
		t.Fatalf("Flush returned before trailing resume delivered on disk: diskEv=%+v wantSeq=%d", diskEv, wantFinalSeq)
	}
}

func TestMemoryArbiterYieldPublisherStaleProbeDoesNotStrandNewerObservedLease(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	httpEvents := make(chan MemoryArbiterYieldEvent, 128)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		httpEvents <- assertSeam4BWirePayload(t, body)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(srv.Close)

	var (
		leaseActive      atomic.Bool
		trapStaleFalse   atomic.Bool
		staleReleased    atomic.Bool
		staleOnce        sync.Once
		postStaleOnce    sync.Once
		staleEntered     = make(chan struct{})
		allowStaleReturn = make(chan struct{})
		postStaleProbed  = make(chan struct{})
	)
	defer func() {
		select {
		case <-allowStaleReturn:
		default:
			close(allowStaleReturn)
		}
	}()

	pub, err := NewMemoryArbiterYieldPublisher(MemoryArbiterYieldPublisherConfig{
		StateDir:        stateDir,
		PushURL:         srv.URL,
		MonitorInterval: 2 * time.Millisecond,
		YieldActiveProbe: func() bool {
			active := leaseActive.Load()
			if !active && trapStaleFalse.Load() {
				staleOnce.Do(func() {
					close(staleEntered)
					<-allowStaleReturn
					staleReleased.Store(true)
				})
				return false
			}
			if active && staleReleased.Load() {
				postStaleOnce.Do(func() { close(postStaleProbed) })
			}
			return active
		},
	})
	if err != nil {
		t.Fatalf("NewMemoryArbiterYieldPublisher: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = pub.Close(ctx)
	}()

	waitHTTPEvent := func(wantKind string) MemoryArbiterYieldEvent {
		t.Helper()
		select {
		case ev := <-httpEvents:
			if ev.Kind != wantKind {
				t.Fatalf("got HTTP event kind %q (%+v), want %q", ev.Kind, ev, wantKind)
			}
			return ev
		case <-time.After(150 * time.Millisecond):
			t.Fatalf("timed out waiting for HTTP event kind=%q", wantKind)
			return MemoryArbiterYieldEvent{}
		}
	}

	// 1. Lease 1 starts observed soft yield and attaches monitor.
	leaseActive.Store(true)
	pub.ObserveArbiterYield(MemoryArbiterStrategySoftYield, "lease_1_soft")
	ev1 := waitHTTPEvent(MemoryArbiterEventKindYield)
	if ev1.EventSeq != 1 {
		t.Fatalf("ev1.EventSeq = %d, want 1", ev1.EventSeq)
	}

	// 2. Lease 1 releases; trap the monitor mid-probe right before it returns false.
	trapStaleFalse.Store(true)
	leaseActive.Store(false)
	<-staleEntered
	trapStaleFalse.Store(false)

	// 3. Before Lease 1's stale false probe returns, Lease 2 acquires an exclusive lease.
	leaseActive.Store(true)
	pub.ObserveArbiterYield(MemoryArbiterStrategyExclusive, "lease_2_exclusive")
	ev2 := waitHTTPEvent(MemoryArbiterEventKindYield)
	if ev2.EventSeq != 2 || ev2.Reason != "lease_2_exclusive" {
		t.Fatalf("unexpected Lease 2 yield event: %+v", ev2)
	}

	// 4. Release Lease 1's stale false probe. It must NOT emit a stale resume AND must NOT
	//    exit the monitor leaving Lease 2 unmonitored.
	close(allowStaleReturn)
	select {
	case <-postStaleProbed:
	case <-time.After(150 * time.Millisecond):
		t.Fatal("stale probe exited monitor and stranded Lease 2 without an active YieldActiveProbe monitor")
	}
	if err := pub.Flush(context.Background()); err != nil {
		t.Fatalf("Flush while Lease 2 still active: %v", err)
	}
	select {
	case unexpected := <-httpEvents:
		t.Fatalf("stale probe emitted unexpected event while Lease 2 active: %+v", unexpected)
	default:
	}

	// 5. Release Lease 2; active monitor must promptly emit memory_arbiter_resume.
	leaseActive.Store(false)
	ev3 := waitHTTPEvent(MemoryArbiterEventKindResume)
	if ev3.EventSeq != 3 || ev3.MemoryArbiterYielded {
		t.Fatalf("unexpected Lease 2 resume event: %+v", ev3)
	}
	if err := pub.Flush(context.Background()); err != nil {
		t.Fatalf("Flush after Lease 2 release: %v", err)
	}
	diskRaw, err := os.ReadFile(filepath.Join(stateDir, MemoryArbiterSignalFilename))
	if err != nil {
		t.Fatalf("ReadFile after Lease 2 release: %v", err)
	}
	diskEv := assertSeam4BWirePayload(t, diskRaw)
	if diskEv.Kind != MemoryArbiterEventKindResume || diskEv.MemoryArbiterYielded || diskEv.EventSeq != 3 {
		t.Fatalf("unexpected final signal file after Lease 2 release: %+v", diskEv)
	}

	// 6. Rapid back-to-back observed lease handovers racing with monitor exit checks must never
	//    strand the final observed lease without an active monitor.
	for i := range 24 {
		leaseActive.Store(true)
		st := MemoryArbiterStrategySoftYield
		if i%2 == 1 {
			st = MemoryArbiterStrategyExclusive
		}
		pub.ObserveArbiterYield(st, "handover_storm")
		runtime.Gosched()
		leaseActive.Store(false)
		runtime.Gosched()
	}
	leaseActive.Store(true)
	pub.ObserveArbiterYield(MemoryArbiterStrategyExclusive, "final_observed_lease")
	if err := pub.Flush(context.Background()); err != nil {
		t.Fatalf("Flush after final_observed_lease: %v", err)
	}
	for len(httpEvents) > 0 {
		<-httpEvents
	}
	leaseActive.Store(false)
	finalEv := waitHTTPEvent(MemoryArbiterEventKindResume)
	if finalEv.MemoryArbiterYielded {
		t.Fatalf("expected final_observed_lease release to emit resume, got %+v", finalEv)
	}
	if err := pub.Flush(context.Background()); err != nil {
		t.Fatalf("Flush after final_observed_lease resume: %v", err)
	}
}
