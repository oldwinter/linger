package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/unifiedgateway"
)

func TestLocalModelsCatalogAdapterOMLXEmbeddingGatedByMemoryArbiter(t *testing.T) {
	t.Parallel()

	var loaded atomic.Bool
	var loadCalls atomic.Int32
	const embedBytes uint64 = 2 << 30 // 2 GiB real footprint

	omlxServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && (r.URL.Path == "/health" || r.URL.Path == "/v1/health"):
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{
					{
						"id":           "team/heavy-embedding",
						"model_type":   "embedding",
						"loaded":       loaded.Load(),
						"memory_bytes": embedBytes,
					},
					{
						"id":         "team/unknown-embedding",
						"model_type": "embedding",
						"loaded":     false,
					},
				},
			})
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/load"):
			loadCalls.Add(1)
			loaded.Store(true)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"loaded"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer omlxServer.Close()

	modelsDir := t.TempDir()
	backend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
		BaseURL:               omlxServer.URL,
		APIKey:                "test-omlx-key",
		RuntimeDescriptorPath: filepath.Join(modelsDir, "omlx-runtime.json"),
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	if _, _, err := backend.Snapshot(context.Background(), time.Now()); err != nil {
		t.Fatalf("initial backend.Snapshot: %v", err)
	}

	arbiter := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      15*1024*1024*1024 + 512*1024*1024, // 15.5 GiB
		PinnedBytes:          1 << 30,
	})
	t.Cleanup(arbiter.Close)

	localMedia, err := daemon.NewLocalMediaService(daemon.LocalMediaOptions{
		Arbiter:        arbiter,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	t.Cleanup(func() { _ = localMedia.Close(context.Background()) })

	adapter := &localModelsCatalogAdapter{
		omlxBackend:    func() *localmodels.OMLXBackend { return backend },
		localMedia:     localMedia,
		localModelsDir: modelsDir,
	}

	// 1. Under active Wan2.1 ExclusiveLease: direct oMLX embedding EnsureLoaded
	// MUST be rejected BEFORE calling oMLX /load and mapped to HTTP 503 GatewayError.
	exLease, err := arbiter.AcquireExclusive(context.Background(), multimodal.LeaseRequest{
		Modality:           multimodal.ModalityVideo,
		ModelID:            multimodal.PresetWan21T2V13BID,
		EstimatedPeakBytes: 13 << 30,
	})
	if err != nil {
		t.Fatalf("AcquireExclusive: %v", err)
	}

	err = adapter.EnsureLoaded(context.Background(), "team--heavy-embedding")
	if err == nil {
		exLease.Release()
		t.Fatal("EnsureLoaded for oMLX embedding succeeded during ExclusiveLease, want 503 error")
	}
	var gErr *unifiedgateway.GatewayError
	if !errors.As(err, &gErr) || gErr.Status != http.StatusServiceUnavailable || gErr.Code != localmodels.CodeMemoryArbiterExclusiveLeaseActive {
		exLease.Release()
		t.Fatalf("EnsureLoaded err = %v (gErr=%+v), want HTTP 503 %s", err, gErr, localmodels.CodeMemoryArbiterExclusiveLeaseActive)
	}
	if loadCalls.Load() != 0 {
		exLease.Release()
		t.Fatalf("oMLX /load called %d times while gated by ExclusiveLease, want 0", loadCalls.Load())
	}

	// Already-loaded oMLX embedding AcquireLease MUST also be denied during ExclusiveLease.
	if _, ok := adapter.AcquireLease("omlx-embed:team--heavy-embedding"); ok {
		exLease.Release()
		t.Fatal("AcquireLease allowed omlx-embed execution during active ExclusiveLease")
	}
	exLease.Release()

	// 2. Under tight Coexist image lease (1 GiB pinned + 13.5 GiB image = 14.5 GiB,
	// remaining headroom = 1.0 GiB < 2.0 GiB embedding footprint): EnsureLoaded MUST
	// fail closed with insufficient headroom (proving real footprint accounting, not 0 B).
	imgLease, err := arbiter.Acquire(context.Background(), multimodal.LeaseRequest{
		Modality:           multimodal.ModalityImage,
		ModelID:            multimodal.PresetFlux2Klein4BID,
		EstimatedPeakBytes: 13*1024*1024*1024 + 512*1024*1024,
	})
	if err != nil {
		t.Fatalf("Acquire image lease: %v", err)
	}

	err = adapter.EnsureLoaded(context.Background(), "team--heavy-embedding")
	if err == nil {
		imgLease.Release()
		t.Fatal("EnsureLoaded succeeded despite 2 GiB embedding exceeding 1 GiB remaining headroom")
	}
	gErr = nil
	if !errors.As(err, &gErr) || gErr.Status != http.StatusServiceUnavailable || gErr.Code != localmodels.CodeMemoryArbiterInsufficientHeadroom {
		imgLease.Release()
		t.Fatalf("over-budget embedding EnsureLoaded err = %v (gErr=%+v), want HTTP 503 %s", err, gErr, localmodels.CodeMemoryArbiterInsufficientHeadroom)
	}
	if loadCalls.Load() != 0 {
		imgLease.Release()
		t.Fatalf("oMLX /load called %d times when over budget, want 0", loadCalls.Load())
	}
	imgLease.Release()

	// 3. Unknown-size embedding MUST fail closed under calibrated budget (P1-5).
	if err := adapter.EnsureLoaded(context.Background(), "team--unknown-embedding"); err == nil {
		t.Fatal("EnsureLoaded succeeded for unknown-size embedding under calibrated 24 GiB budget")
	}

	// 4. Once headroom is available, known-size EnsureLoaded and AcquireLease succeed cleanly.
	if err := adapter.EnsureLoaded(context.Background(), "team--heavy-embedding"); err != nil {
		t.Fatalf("EnsureLoaded with headroom available failed: %v", err)
	}
	if loadCalls.Load() != 1 {
		t.Fatalf("loadCalls = %d, want 1", loadCalls.Load())
	}
	release, ok := adapter.AcquireLease("omlx-embed:team--heavy-embedding")
	if !ok {
		t.Fatal("AcquireLease failed after leases released")
	}
	release()
}
