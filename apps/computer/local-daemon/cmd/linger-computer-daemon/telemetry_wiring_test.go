package main

import (
	"context"
	"net/http"
	"net/http/httptest"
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
