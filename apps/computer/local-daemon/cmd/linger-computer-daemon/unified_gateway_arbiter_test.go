package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/unifiedgateway"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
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

func TestP1_2_DirectOMLXEmbeddingLeaseBlocksMemoryArbiterUnloadUntilReleased(t *testing.T) {
	t.Parallel()

	var loaded atomic.Bool
	loaded.Store(true)
	var unloadCalls atomic.Int32
	const embedBytes uint64 = 2 << 30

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
				},
			})
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/unload"):
			unloadCalls.Add(1)
			loaded.Store(false)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"unloaded"}`))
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

	lib := localmodels.New(localmodels.Options{
		StateDirectory: modelsDir,
		Backends:       []localmodels.LocalModelBackend{backend},
		Publish:        func(wire.LocalModelsSnapshot) {},
		RuntimeChanged: func() {},
		IdleUnloadTTL:  -1,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	snapCtrl := multimodal.NewSnapshotLLMController(
		lib.Snapshot,
		func(ctx context.Context, modelID string) error {
			refusal, answered := lib.Act(ctx, localmodels.Action{
				Name:  localmodels.ActionUnload,
				Model: modelID,
			}, time.Now().Add(5*time.Second))
			if !answered {
				return errors.New("unload timed out")
			}
			if refusal != nil {
				return errors.New(refusal.Code + ": " + refusal.Detail)
			}
			return nil
		},
	).WithAuxiliaryModels(func() []multimodal.LoadedModelInfo {
		aux := lib.LoadedAuxiliaryModels()
		out := make([]multimodal.LoadedModelInfo, 0, len(aux))
		for _, a := range aux {
			out = append(out, multimodal.LoadedModelInfo{
				ID:          a.ID,
				Engine:      a.Engine,
				MemoryBytes: a.MemoryBytes,
				Pinned:      a.Pinned,
				State:       a.State,
			})
		}
		return out
	})

	arbiter := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      15*1024*1024*1024 + 512*1024*1024,
		PinnedBytes:          1 << 30,
		LLM:                  snapCtrl,
	})
	t.Cleanup(arbiter.Close)
	lib.SetMemoryArbiter(arbiter)

	localMedia, err := daemon.NewLocalMediaService(daemon.LocalMediaOptions{
		Arbiter:        arbiter,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	t.Cleanup(func() { _ = localMedia.Close(context.Background()) })

	adapter := &localModelsCatalogAdapter{
		library:        lib,
		omlxBackend:    func() *localmodels.OMLXBackend { return backend },
		localMedia:     localMedia,
		localModelsDir: modelsDir,
	}

	// 1. Acquire real active embedding use lease.
	releaseEmbed, ok := adapter.AcquireLease("omlx-embed:team--heavy-embedding")
	if !ok {
		t.Fatal("AcquireLease for loaded oMLX embedding failed")
	}

	// 2. While embedding request holds the lease, BOTH MemoryArbiter ExclusiveLease
	// unload AND direct adapter.UnloadModel MUST be blocked!
	_, exErr := arbiter.AcquireExclusive(context.Background(), multimodal.LeaseRequest{
		Modality:           multimodal.ModalityVideo,
		ModelID:            multimodal.PresetWan21T2V13BID,
		EstimatedPeakBytes: 13 << 30,
	})
	if !errors.Is(exErr, multimodal.ErrSoftYieldFailed) {
		releaseEmbed()
		t.Fatalf("AcquireExclusive while embedding lease active err = %v, want ErrSoftYieldFailed", exErr)
	}
	if uErr := adapter.UnloadModel(context.Background(), "team--heavy-embedding"); uErr == nil {
		releaseEmbed()
		t.Fatal("adapter.UnloadModel succeeded while active embedding lease was held")
	}
	if unloadCalls.Load() != 0 {
		releaseEmbed()
		t.Fatalf("oMLX /unload called %d times while embedding lease held, want 0", unloadCalls.Load())
	}

	// 3. Panic-safe defer release frees the lease; now ExclusiveLease cleanly unloads
	// the auxiliary embedding model and blocks subsequent AcquireLease calls.
	func() {
		defer func() { _ = recover() }()
		defer releaseEmbed()
		panic("simulated embedding panic")
	}()

	exLease, err := arbiter.AcquireExclusive(context.Background(), multimodal.LeaseRequest{
		Modality:           multimodal.ModalityVideo,
		ModelID:            multimodal.PresetWan21T2V13BID,
		EstimatedPeakBytes: 13 << 30,
	})
	if err != nil {
		t.Fatalf("AcquireExclusive after embedding lease released failed: %v", err)
	}
	if unloadCalls.Load() != 1 {
		exLease.Release()
		t.Fatalf("oMLX /unload calls after lease release = %d, want 1", unloadCalls.Load())
	}
	// Reload simulated while ExclusiveLease still active: AcquireLease MUST fail!
	loaded.Store(true)
	lib.Refresh(context.Background())
	if _, ok := adapter.AcquireLease("omlx-embed:team--heavy-embedding"); ok {
		exLease.Release()
		t.Fatal("AcquireLease allowed embedding during active ExclusiveLease")
	}
	exLease.Release()

	// 4. Standalone adapter (library == nil) also holds real refcounted leases under -race.
	standalone := &localModelsCatalogAdapter{
		omlxBackend:    func() *localmodels.OMLXBackend { return backend },
		localMedia:     localMedia,
		localModelsDir: modelsDir,
	}
	relStandalone, ok := standalone.AcquireLease("omlx-embed:team--heavy-embedding")
	if !ok {
		t.Fatal("standalone AcquireLease failed")
	}
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		if err := standalone.UnloadModel(context.Background(), "team--heavy-embedding"); err == nil {
			t.Errorf("standalone UnloadModel succeeded while lease was held")
		}
	}()
	wg.Wait()
	relStandalone()
}

func TestP2_1_DirectOMLXEmbeddingResolvesDiskManifestAndDescriptorFootprint(t *testing.T) {
	t.Parallel()

	var loaded atomic.Bool
	var loadCalls atomic.Int32

	omlxServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && (r.URL.Path == "/health" || r.URL.Path == "/v1/health"):
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
			w.Header().Set("Content-Type", "application/json")
			// Status deliberately omits memory_bytes / size_bytes so footprint must
			// be resolved from local manifest / disk weights (NOT passed as 0 B!).
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{
					{
						"id":         "team/disk-sized-embedding",
						"model_type": "embedding",
						"loaded":     loaded.Load(),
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
	// Seed a 2 GiB .complete.json manifest on disk for team/disk-sized-embedding.
	embDiskDir := filepath.Join(modelsDir, "team", "disk-sized-embedding")
	if err := os.MkdirAll(embDiskDir, 0o700); err != nil {
		t.Fatalf("mkdir embDiskDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(embDiskDir, ".complete.json"), []byte(`{"schema_version":2,"bytes_total":2147483648}`), 0o600); err != nil {
		t.Fatalf("write manifest: %v", err)
	}

	backend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
		BaseURL:               omlxServer.URL,
		APIKey:                "test-omlx-key",
		RuntimeDescriptorPath: filepath.Join(modelsDir, "omlx-runtime.json"),
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	if _, _, err := backend.Snapshot(context.Background(), time.Now()); err != nil {
		t.Fatalf("backend.Snapshot: %v", err)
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

	// 1. Hold 13.5 GiB image lease (1 + 13.5 = 14.5 GiB; only 1.0 GiB headroom left).
	// Resolved 2 GiB on-disk footprint MUST be rejected with HTTP 503 INSUFFICIENT_HEADROOM.
	imgLease, err := arbiter.Acquire(context.Background(), multimodal.LeaseRequest{
		Modality:           multimodal.ModalityImage,
		ModelID:            multimodal.PresetFlux2Klein4BID,
		EstimatedPeakBytes: 13*1024*1024*1024 + 512*1024*1024,
	})
	if err != nil {
		t.Fatalf("Acquire image lease: %v", err)
	}

	err = adapter.EnsureLoaded(context.Background(), "team--disk-sized-embedding")
	var gErr *unifiedgateway.GatewayError
	if !errors.As(err, &gErr) || gErr.Status != http.StatusServiceUnavailable || gErr.Code != localmodels.CodeMemoryArbiterInsufficientHeadroom {
		imgLease.Release()
		t.Fatalf("EnsureLoaded(disk-sized-embedding) over budget err = %v (gErr=%+v), want 503 %s", err, gErr, localmodels.CodeMemoryArbiterInsufficientHeadroom)
	}
	if loadCalls.Load() != 0 {
		imgLease.Release()
		t.Fatalf("oMLX /load called %d times over budget, want 0", loadCalls.Load())
	}
	imgLease.Release()

	// 2. Once headroom opens, resolved non-zero 2 GiB embedding loads cleanly.
	if err := adapter.EnsureLoaded(context.Background(), "team--disk-sized-embedding"); err != nil {
		t.Fatalf("EnsureLoaded(disk-sized-embedding) with headroom failed: %v", err)
	}
	if loadCalls.Load() != 1 {
		t.Fatalf("loadCalls = %d, want 1", loadCalls.Load())
	}
}

func TestP2_3_P2_4_GatewayWiringMapsArbiterErrorsToHTTP503WithoutLeaks(t *testing.T) {
	t.Parallel()

	// 1. mapLocalMediaOCRError preserves both arbiter codes as HTTP 503 with safe messages.
	for _, tc := range []struct {
		rawCode  string
		wantCode string
		safeCode string
	}{
		{
			rawCode:  localmodels.CodeMemoryArbiterExclusiveLeaseActive,
			wantCode: "memory_arbiter_exclusive_lease_active",
			safeCode: localmodels.CodeMemoryArbiterExclusiveLeaseActive,
		},
		{
			rawCode:  localmodels.CodeMemoryArbiterInsufficientHeadroom,
			wantCode: "memory_arbiter_insufficient_headroom",
			safeCode: localmodels.CodeMemoryArbiterInsufficientHeadroom,
		},
	} {
		rawBody := []byte(`{"error":{"code":"` + tc.rawCode + `","message":"secret-internal-model-70b 14500000000 wan2.1"}}`)
		mapped := mapLocalMediaOCRError(http.StatusServiceUnavailable, rawBody)
		var gErr *unifiedgateway.GatewayError
		if !errors.As(mapped, &gErr) || gErr.Status != http.StatusServiceUnavailable || gErr.Code != tc.wantCode {
			t.Fatalf("mapLocalMediaOCRError(%s) = %+v, want 503 %s", tc.rawCode, gErr, tc.wantCode)
		}
		if gErr.Message != localmodels.MemoryArbiterSafeMessage(tc.safeCode) {
			t.Fatalf("mapLocalMediaOCRError(%s) message = %q, want safe message", tc.rawCode, gErr.Message)
		}
		if strings.Contains(gErr.Message, "secret-internal-model-70b") || strings.Contains(gErr.Message, "14500000000") || strings.Contains(gErr.Message, "wan2.1") {
			t.Fatalf("mapLocalMediaOCRError(%s) leaked internals: %q", tc.rawCode, gErr.Message)
		}
	}

	// 2. mapTtsGatewayErr and mapImageGatewayErr map arbiter errors to HTTP 503 with safe messages.
	ttsMapped := mapTtsGatewayErr(&localmodels.TtsSynthesizeError{
		Code:      localmodels.CodeMemoryArbiterExclusiveLeaseActive,
		Message:   "secret-internal-model-70b 14500000000 wan2.1",
		Retryable: true,
	})
	var gErr *unifiedgateway.GatewayError
	if !errors.As(ttsMapped, &gErr) || gErr.Status != http.StatusServiceUnavailable || gErr.Code != "memory_arbiter_exclusive_lease_active" {
		t.Fatalf("mapTtsGatewayErr = %+v, want 503 memory_arbiter_exclusive_lease_active", gErr)
	}
	if gErr.Message != localmodels.MemoryArbiterSafeMessage(localmodels.CodeMemoryArbiterExclusiveLeaseActive) {
		t.Fatalf("mapTtsGatewayErr leaked details: %q", gErr.Message)
	}

	imgMapped := mapImageGatewayErr(&localmodels.LocalModelLoadError{
		Code:      localmodels.CodeMemoryArbiterInsufficientHeadroom,
		ModelID:   "secret-internal-model-70b",
		Retryable: true,
	})
	gErr = nil
	if !errors.As(imgMapped, &gErr) || gErr.Status != http.StatusServiceUnavailable || gErr.Code != "memory_arbiter_insufficient_headroom" {
		t.Fatalf("mapImageGatewayErr = %+v, want 503 memory_arbiter_insufficient_headroom", gErr)
	}
	if gErr.Message != localmodels.MemoryArbiterSafeMessage(localmodels.CodeMemoryArbiterInsufficientHeadroom) {
		t.Fatalf("mapImageGatewayErr leaked details: %q", gErr.Message)
	}
}
