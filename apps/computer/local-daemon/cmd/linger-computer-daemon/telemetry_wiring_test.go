package main

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	mm "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestOMLXRuntimeControllerDynamicBackendSwapScrapesLiveStatusWithoutRestart(t *testing.T) {
	t.Parallel()

	var statusCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			w.WriteHeader(http.StatusOK)
		case "/v1/models/status":
			statusCalls.Add(1)
			_, _ = w.Write([]byte(`{"models":[
				{"id":"qwen3-embedding-0.6b","model_type":"embedding","loaded":true,"memory_bytes":750000000}
			]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	// Start with NO oMLX backend registered at daemon startup (simulates fresh install).
	lib := localmodels.New(localmodels.Options{
		StateDirectory: t.TempDir(),
	})
	ctrl := newOMLXRuntimeController(nil, localmodels.OMLXDiscoveryNone, nil, t.TempDir(), 24<<30)
	discoverEntered := make(chan struct{}, 1)
	releaseDiscover := make(chan struct{})
	ctrl.discover = func(_ context.Context, _ localmodels.OMLXDiscoveryOptions) (localmodels.OMLXDiscoveryResult, error) {
		select {
		case discoverEntered <- struct{}{}:
		default:
		}
		<-releaseDiscover
		backend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
			BaseURL:          srv.URL,
			TotalMemoryBytes: 24 << 30,
		})
		if err != nil {
			return localmodels.OMLXDiscoveryResult{}, err
		}
		return localmodels.OMLXDiscoveryResult{
			Backend: backend,
			Mode:    localmodels.OMLXDiscoveryManaged,
			BaseURL: backend.BaseURL(),
		}, nil
	}

	dynamicScraper := ctrl.DynamicEngineTelemetryScraper(lib)
	svc, err := daemon.NewLocalMediaService(daemon.LocalMediaOptions{
		StateDirectory:         t.TempDir(),
		OMLXRunningProbe:       ctrl.Running,
		EngineTelemetryScraper: dynamicScraper,
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	// Before first start: confirmed stopped -> measured 0 B, 0 status calls.
	beforePayload := svc.StatusPayloadContext(context.Background())
	beforeArb := beforePayload["arbiter"].(mm.ArbiterStatus)
	if beforeArb.PinnedResidentBytes == nil || *beforeArb.PinnedResidentBytes != 0 || beforeArb.PinnedResidentBasis != mm.PinnedResidentBasisMeasured {
		t.Fatalf("expected measured 0 before start, got bytes=%v basis=%q", beforeArb.PinnedResidentBytes, beforeArb.PinnedResidentBasis)
	}
	if statusCalls.Load() != 0 {
		t.Fatalf("expected 0 status calls before start, got %d", statusCalls.Load())
	}

	// Trigger first managed start without restarting daemon, while racing concurrent
	// CurrentBackend/Running reads to prove stateMu is NOT held across I/O.
	var wg sync.WaitGroup
	wg.Add(1)
	var startErr error
	go func() {
		defer wg.Done()
		startErr = ctrl.Control(context.Background(), "start")
	}()
	<-discoverEntered
	// While discover is blocked on I/O, CurrentBackend() must return immediately (lock released).
	doneRead := make(chan struct{})
	go func() {
		_ = ctrl.CurrentBackend()
		close(doneRead)
	}()
	select {
	case <-doneRead:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("CurrentBackend blocked while Control performed discovery I/O")
	}
	close(releaseDiscover)
	wg.Wait()
	if startErr != nil {
		t.Fatalf("Control(start): %v", startErr)
	}

	// After swap: /local-models status must dynamically scrape the new backend and report 750MB measured.
	afterPayload := svc.StatusPayloadContext(context.Background())
	afterArb := afterPayload["arbiter"].(mm.ArbiterStatus)
	if afterArb.PinnedResidentBytes == nil || *afterArb.PinnedResidentBytes != 750_000_000 {
		t.Fatalf("expected 750MB measured after dynamic start, got %v (basis=%q)", afterArb.PinnedResidentBytes, afterArb.PinnedResidentBasis)
	}
	if afterArb.PinnedResidentBasis != mm.PinnedResidentBasisMeasured {
		t.Fatalf("expected basis=measured after dynamic start, got %q", afterArb.PinnedResidentBasis)
	}
	if statusCalls.Load() == 0 {
		t.Fatal("expected live /v1/models/status HTTP calls after dynamic backend swap")
	}

	// Hardware Monitor collector wired with the same dynamic scraper must also observe 750MB measured.
	callsBeforeCollector := statusCalls.Load()
	collector, stopCollector := newDaemonTelemetryCollector(
		func() *wire.LocalModelsSnapshot {
			return &wire.LocalModelsSnapshot{Available: true, Models: []wire.LocalModel{}}
		},
		dynamicScraper,
		func() bool { return ctrl.CurrentBackend() != nil },
		nil,
		nil,
		nil,
		t.TempDir(),
		"",
		"",
	)
	t.Cleanup(stopCollector)
	collector.SetSyntheticUnifiedHost(24 << 30)
	snap, err := collector.Sample(context.Background())
	if err != nil {
		t.Fatalf("collector.Sample: %v", err)
	}
	if statusCalls.Load() <= callsBeforeCollector {
		t.Fatal("expected Hardware Monitor collector to scrape dynamically started oMLX backend")
	}
	if snap.Hardware.Memory.PinnedRetrievalBytes == nil || *snap.Hardware.Memory.PinnedRetrievalBytes != 750_000_000 {
		t.Fatalf("expected Hardware Monitor pinned_retrieval_bytes=750MB, got %v", snap.Hardware.Memory.PinnedRetrievalBytes)
	}
	if snap.Hardware.Memory.PinnedRetrievalSource != "measured" {
		t.Fatalf("expected Hardware Monitor pinned_retrieval_source=measured, got %q", snap.Hardware.Memory.PinnedRetrievalSource)
	}
}

func TestOMLXSelectedBackendOverridesRecoveredStartupAttachedBackend(t *testing.T) {
	t.Parallel()

	var (
		aHealthy     atomic.Bool
		aHealthCalls atomic.Int32
		aStatusCalls atomic.Int32
		bFail        atomic.Bool
		bStatusCalls atomic.Int32
	)
	// Startup attached backend A starts down; later recovers with an unloaded model list.
	serverA := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			aHealthCalls.Add(1)
			if !aHealthy.Load() {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.WriteHeader(http.StatusOK)
		case "/v1/models/status":
			aStatusCalls.Add(1)
			_, _ = w.Write([]byte(`{"models":[{"id":"qwen3-embedding-0.6b","model_type":"embedding","loaded":false}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(serverA.Close)

	// Managed backend B starts and serves a loaded 750 MB embedding model.
	serverB := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if bFail.Load() {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		switch r.URL.Path {
		case "/health":
			w.WriteHeader(http.StatusOK)
		case "/v1/models/status":
			bStatusCalls.Add(1)
			_, _ = w.Write([]byte(`{"models":[{"id":"qwen3-embedding-0.6b","model_type":"embedding","loaded":true,"memory_bytes":750000000}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(serverB.Close)

	backendA, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
		BaseURL:          serverA.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend(A): %v", err)
	}
	backendB, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
		BaseURL:          serverB.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend(B): %v", err)
	}

	// Register startup attached backend A on Library (same as main.go startup).
	lib := localmodels.New(localmodels.Options{
		StateDirectory: t.TempDir(),
		Backends:       []localmodels.LocalModelBackend{backendA},
	})
	ctrl := newOMLXRuntimeController(backendA, localmodels.OMLXDiscoveryAttached, nil, t.TempDir(), 24<<30)
	ctrl.discover = func(_ context.Context, _ localmodels.OMLXDiscoveryOptions) (localmodels.OMLXDiscoveryResult, error) {
		return localmodels.OMLXDiscoveryResult{
			Backend: backendB,
			Mode:    localmodels.OMLXDiscoveryManaged,
			BaseURL: backendB.BaseURL(),
		}, nil
	}

	// Control("start") sees A is unhealthy and swaps controller to managed backend B.
	if err := ctrl.Control(context.Background(), "start"); err != nil {
		t.Fatalf("Control(start): %v", err)
	}
	if ctrl.CurrentBackend() != backendB {
		t.Fatalf("expected controller to select backendB, got %v", ctrl.CurrentBackend())
	}

	// Now startup backend A recovers with an unloaded list.
	aHealthy.Store(true)
	aHealthCalls.Store(0)
	aStatusCalls.Store(0)

	dynamicScraper := ctrl.DynamicEngineTelemetryScraper(lib)
	svc, err := daemon.NewLocalMediaService(daemon.LocalMediaOptions{
		StateDirectory:          t.TempDir(),
		OMLXRunningProbe:        ctrl.Running,
		OMLXRunningProbeContext: ctrl.RunningContext,
		EngineTelemetryScraper:  dynamicScraper,
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	collector, stopCollector := newDaemonTelemetryCollector(
		func() *wire.LocalModelsSnapshot {
			return &wire.LocalModelsSnapshot{Available: true, Models: []wire.LocalModel{}}
		},
		dynamicScraper,
		func() bool { return ctrl.CurrentBackend() != nil },
		nil,
		nil,
		nil,
		t.TempDir(),
		"",
		"",
	)
	t.Cleanup(stopCollector)
	collector.SetSyntheticUnifiedHost(24 << 30)

	// 1. Both status and Hardware Monitor must report B's 750 MB measured and make 0 calls to A.
	statusPayload := svc.StatusPayloadContext(context.Background())
	arb := statusPayload["arbiter"].(mm.ArbiterStatus)
	if arb.PinnedResidentBytes == nil || *arb.PinnedResidentBytes != 750_000_000 || arb.PinnedResidentBasis != mm.PinnedResidentBasisMeasured {
		t.Fatalf("expected status to keep B's 750MB measured, got bytes=%v basis=%q", arb.PinnedResidentBytes, arb.PinnedResidentBasis)
	}
	monSnap, err := collector.Sample(context.Background())
	if err != nil {
		t.Fatalf("collector.Sample: %v", err)
	}
	if monSnap.Hardware.Memory.PinnedRetrievalBytes == nil || *monSnap.Hardware.Memory.PinnedRetrievalBytes != 750_000_000 || monSnap.Hardware.Memory.PinnedRetrievalSource != "measured" {
		t.Fatalf("expected monitor to keep B's 750MB measured, got bytes=%v source=%q", monSnap.Hardware.Memory.PinnedRetrievalBytes, monSnap.Hardware.Memory.PinnedRetrievalSource)
	}
	if aHealthCalls.Load() != 0 || aStatusCalls.Load() != 0 {
		t.Fatalf("expected 0 calls to stale startup backend A, got health=%d status=%d", aHealthCalls.Load(), aStatusCalls.Load())
	}
	if bStatusCalls.Load() < 2 {
		t.Fatalf("expected live status calls to selected backend B, got %d", bStatusCalls.Load())
	}

	// 2. If selected backend B fails while A is healthy/unloaded, both status and monitor
	// MUST report unavailable (never silently fall back to A's measured 0).
	bFail.Store(true)
	failedPayload := svc.StatusPayloadContext(context.Background())
	failedArb := failedPayload["arbiter"].(mm.ArbiterStatus)
	if failedArb.PinnedResidentBytes != nil || failedArb.PinnedResidentBasis != mm.PinnedResidentBasisUnavailable {
		t.Fatalf("expected status=unavailable when selected B fails, got bytes=%v basis=%q", failedArb.PinnedResidentBytes, failedArb.PinnedResidentBasis)
	}

	collectorFail, stopCollectorFail := newDaemonTelemetryCollector(
		func() *wire.LocalModelsSnapshot {
			return &wire.LocalModelsSnapshot{Available: true, Models: []wire.LocalModel{}}
		},
		dynamicScraper,
		func() bool { return ctrl.CurrentBackend() != nil },
		nil,
		nil,
		nil,
		t.TempDir(),
		"",
		"",
	)
	t.Cleanup(stopCollectorFail)
	collectorFail.SetSyntheticUnifiedHost(24 << 30)
	monFailSnap, err := collectorFail.Sample(context.Background())
	if err != nil {
		t.Fatalf("collectorFail.Sample: %v", err)
	}
	if monFailSnap.Hardware.Memory.PinnedRetrievalBytes != nil || monFailSnap.Hardware.Memory.PinnedRetrievalSource != "unavailable" {
		t.Fatalf("expected monitor=unavailable when selected B fails, got bytes=%v source=%q", monFailSnap.Hardware.Memory.PinnedRetrievalBytes, monFailSnap.Hardware.Memory.PinnedRetrievalSource)
	}
	if aHealthCalls.Load() != 0 || aStatusCalls.Load() != 0 {
		t.Fatalf("expected 0 fallback calls to stale startup backend A when B fails, got health=%d status=%d", aHealthCalls.Load(), aStatusCalls.Load())
	}
}

type stalledOMLXHealth struct {
	t     *testing.T
	cause error
	calls atomic.Int32
}

func (h *stalledOMLXHealth) RoundTrip(r *http.Request) (*http.Response, error) {
	ctx := r.Context()
	if r.Method != http.MethodGet || r.URL.Path != "/health" || ctx.Err() != nil {
		h.t.Errorf("expected a live GET /health, got %s %s (ctx=%v)", r.Method, r.URL.Path, ctx.Err())
	}
	h.calls.Add(1)
	<-ctx.Done()
	if !errors.Is(context.Cause(ctx), h.cause) {
		h.t.Errorf("expected caller deadline to cancel /health, got %v", context.Cause(ctx))
	}
	return nil, ctx.Err()
}

func TestStalledOMLXHealthHonorsShortCallerDeadlineAndSkipsRedundantMonitorProbe(t *testing.T) {
	// Status looks up unrelated media tools before scraping oMLX. Searching the
	// Windows runner's PATH can exhaust the deadline before /health starts.
	binDir := t.TempDir()
	t.Setenv("PATH", binDir)

	// Stall the real scraper at the HTTP boundary without scheduling a TCP server.
	health := &stalledOMLXHealth{t: t, cause: errors.New("caller deadline")}
	backend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
		BaseURL:          "http://127.0.0.1:8000",
		BinaryPath:       filepath.Join(binDir, "omlx"),
		HTTPClient:       &http.Client{Transport: health},
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	lib := localmodels.New(localmodels.Options{
		StateDirectory: t.TempDir(),
		Backends:       []localmodels.LocalModelBackend{backend},
	})
	t.Cleanup(lib.Close)
	ctrl := newOMLXRuntimeController(backend, localmodels.OMLXDiscoveryAttached, nil, t.TempDir(), 24<<30)
	dynamicScraper := ctrl.DynamicEngineTelemetryScraper(lib)

	// A state directory starts the Python multimodal manager before the scrape.
	// Its cold start can consume the entire deadline without ever probing /health.
	svc, err := daemon.NewLocalMediaService(daemon.LocalMediaOptions{
		OMLXRunningProbe: ctrl.Running,
		OMLXRunningProbeContext: func(ctx context.Context) bool {
			t.Error("unexpected preliminary oMLX probe with a configured scraper")
			return ctrl.RunningContext(ctx)
		},
		EngineTelemetryScraper: dynamicScraper,
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	t.Cleanup(func() {
		if err := svc.Close(context.Background()); err != nil {
			t.Errorf("close local media: %v", err)
		}
	})

	// 1. /local-models status with a 35 ms caller deadline must NOT block for ~600 ms.
	statusCtx, cancelStatus := context.WithTimeoutCause(t.Context(), 35*time.Millisecond, health.cause)
	start := time.Now()
	payload := svc.StatusPayloadContext(statusCtx)
	statusElapsed := time.Since(start)
	cancelStatus()
	if statusElapsed >= 250*time.Millisecond {
		t.Fatalf("StatusPayloadContext blocked %v on stalled /health with 35ms caller deadline (want <250ms)", statusElapsed)
	}
	if calls := health.calls.Swap(0); calls != 1 {
		t.Fatalf("expected exactly one /health probe from status, got %d", calls)
	}
	arb := payload["arbiter"].(mm.ArbiterStatus)
	if arb.PinnedResidentBytes != nil || arb.PinnedResidentBasis != mm.PinnedResidentBasisUnavailable {
		t.Fatalf("expected unavailable on stalled /health deadline, got bytes=%v basis=%q", arb.PinnedResidentBytes, arb.PinnedResidentBasis)
	}

	// 2. Hardware Monitor collector wired via newDaemonTelemetryCollectorWithLocalMedia
	// with OMLXConfigured=true must skip the redundant preliminary health probe
	// and honor the 35 ms caller deadline.
	collector, stopCollector := newDaemonTelemetryCollectorWithLocalMedia(
		func() *wire.LocalModelsSnapshot {
			return &wire.LocalModelsSnapshot{Available: true, Models: []wire.LocalModel{}}
		},
		dynamicScraper,
		func() bool { return ctrl.CurrentBackend() != nil },
		func() *daemon.LocalMediaService { return svc },
		nil,
		nil,
		"",
		"",
		"",
	)
	t.Cleanup(stopCollector)
	collector.SetSyntheticUnifiedHost(24 << 30)

	monCtx, cancelMon := context.WithTimeoutCause(t.Context(), 35*time.Millisecond, health.cause)
	monStart := time.Now()
	monSnap, monErr := collector.Sample(monCtx)
	monElapsed := time.Since(monStart)
	cancelMon()
	if monErr != nil {
		t.Fatalf("collector.Sample: %v", monErr)
	}
	if monElapsed >= 250*time.Millisecond {
		t.Fatalf("collector.Sample blocked %v on stalled /health with 35ms caller deadline (want <250ms)", monElapsed)
	}
	if monSnap.Hardware.Memory.PinnedRetrievalBytes != nil || monSnap.Hardware.Memory.PinnedRetrievalSource != "unavailable" {
		t.Fatalf("expected monitor unavailable on stalled /health deadline, got bytes=%v source=%q", monSnap.Hardware.Memory.PinnedRetrievalBytes, monSnap.Hardware.Memory.PinnedRetrievalSource)
	}
	if calls := health.calls.Load(); calls != 1 {
		t.Fatalf("expected exactly one /health probe from Hardware Monitor, got %d", calls)
	}
}
