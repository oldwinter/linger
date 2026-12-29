package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net"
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

func freeTestLoopbackPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen loopback port: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port
}

func TestR3_P1_1_StandaloneEmbeddingLeaseBlocksArbiterExclusiveUnload(t *testing.T) {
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

	// Standalone adapter (library == nil) acquires active embedding lease.
	standalone := &localModelsCatalogAdapter{
		omlxBackend:    func() *localmodels.OMLXBackend { return backend },
		localMedia:     localMedia,
		localModelsDir: modelsDir,
	}
	relStandalone, ok := standalone.AcquireLease("omlx-embed:team--heavy-embedding")
	if !ok {
		t.Fatal("standalone AcquireLease failed")
	}

	// While standalone lease is held, AcquireExclusive MUST fail with ErrSoftYieldFailed and 0 /unload calls!
	for range 3 {
		if exLease, exErr := arbiter.AcquireExclusive(context.Background(), multimodal.LeaseRequest{
			Modality:           multimodal.ModalityVideo,
			ModelID:            multimodal.PresetWan21T2V13BID,
			EstimatedPeakBytes: 13 << 30,
		}); !errors.Is(exErr, multimodal.ErrSoftYieldFailed) {
			if exLease != nil {
				exLease.Release()
			}
			relStandalone()
			t.Fatalf("AcquireExclusive while standalone embedding lease held err = %v, want ErrSoftYieldFailed", exErr)
		}
	}
	if unloadCalls.Load() != 0 {
		relStandalone()
		t.Fatalf("oMLX /unload called %d times while standalone embedding lease held, want 0", unloadCalls.Load())
	}

	// Once standalone lease is released, AcquireExclusive cleanly unloads once.
	relStandalone()
	exLease, err := arbiter.AcquireExclusive(context.Background(), multimodal.LeaseRequest{
		Modality:           multimodal.ModalityVideo,
		ModelID:            multimodal.PresetWan21T2V13BID,
		EstimatedPeakBytes: 13 << 30,
	})
	if err != nil {
		t.Fatalf("AcquireExclusive after standalone lease released failed: %v", err)
	}
	exLease.Release()
	if unloadCalls.Load() != 1 {
		t.Fatalf("oMLX /unload calls after release = %d, want 1", unloadCalls.Load())
	}
}

func seedMLXAudioModelOnDisk(t *testing.T, baseDir, toolsDir, dirName string) {
	t.Helper()
	binSub := "bin"
	pyName := "python"
	exeSuffix := ""
	if runtime.GOOS == "windows" {
		binSub = "Scripts"
		pyName = "python.exe"
		exeSuffix = ".exe"
	}
	binDir := filepath.Join(toolsDir, "multimodal", multimodal.EngineMLXAudio, "venv", binSub)
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		t.Fatalf("mkdir binDir: %v", err)
	}
	for _, name := range []string{pyName, "mlx_audio.stt.generate" + exeSuffix, "mlx_audio.tts.generate" + exeSuffix} {
		if err := os.WriteFile(filepath.Join(binDir, name), []byte("#!/bin/sh\n"), 0o700); err != nil {
			t.Fatalf("write exe %s: %v", name, err)
		}
	}
	modelDir := filepath.Join(baseDir, "multimodal", multimodal.EngineMLXAudio, dirName)
	if err := os.MkdirAll(modelDir, 0o700); err != nil {
		t.Fatalf("mkdir modelDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(modelDir, "config.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatalf("write config.json: %v", err)
	}
	if err := os.WriteFile(filepath.Join(modelDir, "model.safetensors"), []byte("weights"), 0o600); err != nil {
		t.Fatalf("write model.safetensors: %v", err)
	}
}

// minimalTestPCM16WAV returns a valid 48-byte 16 kHz mono 16-bit PCM RIFF/WAVE
// fixture (44-byte header + 2 real PCM16 frames) so ASR tests exercising
// downstream MemoryArbiter admission pass pre-admission WAV integrity checks.
func minimalTestPCM16WAV() []byte {
	return []byte{
		'R', 'I', 'F', 'F', 40, 0, 0, 0, 'W', 'A', 'V', 'E',
		'f', 'm', 't', ' ', 16, 0, 0, 0,
		1, 0, // PCM format tag (0x0001)
		1, 0, // 1 channel (mono)
		0x80, 0x3e, 0, 0, // 16000 Hz sample rate
		0x00, 0x7d, 0, 0, // 32000 byte rate (16000 * 1 * 2)
		2, 0, // block align (1 * 2)
		16, 0, // 16 bits per sample
		'd', 'a', 't', 'a', 4, 0, 0, 0,
		1, 0, 2, 0, // 2 PCM16 frames
	}
}

type realAudioSpeechBridge struct {
	provider *multimodal.AudioProvider
}

func (b realAudioSpeechBridge) ListSpeechModels(context.Context) []unifiedgateway.ModelInfo {
	return []unifiedgateway.ModelInfo{{
		ID:             multimodal.ModelIDQwen3ASR8Bit,
		Name:           "Qwen3-ASR 1.7B",
		Kind:           unifiedgateway.ModelKindAudioTranscription,
		Capabilities:   []string{unifiedgateway.CapabilityAudioTranscription},
		State:          "idle",
		Engine:         multimodal.EngineMLXAudio,
		MaxConcurrency: 1,
		Installed:      true,
	}}
}

func (b realAudioSpeechBridge) Transcribe(ctx context.Context, req unifiedgateway.SpeechTranscribeInput) (unifiedgateway.SpeechTranscribeOutput, error) {
	_, err := b.provider.Transcribe(ctx, localmodels.SpeechTranscribeRequest{
		ModelID:        req.ModelID,
		Language:       req.Language,
		AudioWavBase64: base64.StdEncoding.EncodeToString(req.Audio),
	})
	if err != nil {
		if arbCode, _, isArb := multimodal.ArbiterErrorCode(err); isArb {
			return unifiedgateway.SpeechTranscribeOutput{}, &unifiedgateway.GatewayError{
				Code:    strings.ToLower(arbCode),
				Message: localmodels.MemoryArbiterSafeMessage(arbCode),
				Status:  http.StatusServiceUnavailable,
			}
		}
		return unifiedgateway.SpeechTranscribeOutput{}, err
	}
	return unifiedgateway.SpeechTranscribeOutput{Text: "ok", Model: req.ModelID}, nil
}

func (b realAudioSpeechBridge) LoadModel(context.Context, string) error   { return nil }
func (b realAudioSpeechBridge) UnloadModel(context.Context, string) error { return nil }

type realAudioTTSBridge struct {
	provider *multimodal.AudioProvider
}

func (b realAudioTTSBridge) ListTTSModels(context.Context) []unifiedgateway.ModelInfo {
	return []unifiedgateway.ModelInfo{{
		ID:             multimodal.ModelIDQwen3TTSCustomVoice,
		Name:           "Qwen3-TTS CustomVoice",
		Kind:           unifiedgateway.ModelKindAudioSpeech,
		Capabilities:   []string{unifiedgateway.CapabilityAudioSpeech},
		State:          "idle",
		Engine:         multimodal.EngineMLXAudio,
		MaxConcurrency: 1,
		Installed:      true,
	}}
}

func (b realAudioTTSBridge) Synthesize(ctx context.Context, req unifiedgateway.TTSSynthesizeInput) (unifiedgateway.TTSSynthesizeOutput, error) {
	_, err := b.provider.Synthesize(ctx, localmodels.TtsSynthesizeRequest{
		ModelID: req.ModelID,
		Input:   req.Input,
		Voice:   req.Voice,
	})
	if err != nil {
		return unifiedgateway.TTSSynthesizeOutput{}, mapTtsGatewayErr(err)
	}
	return unifiedgateway.TTSSynthesizeOutput{Audio: []byte("wav"), ContentType: "audio/wav"}, nil
}

func (b realAudioTTSBridge) SynthesizeStream(ctx context.Context, req unifiedgateway.TTSSynthesizeInput, _ func(unifiedgateway.TTSStreamChunkMeta, []byte) error) (uint64, error) {
	_, err := b.provider.SynthesizeStream(ctx, localmodels.TtsSynthesizeRequest{
		ModelID: req.ModelID,
		Input:   req.Input,
		Voice:   req.Voice,
	}, nil)
	if err != nil {
		return 0, mapTtsGatewayErr(err)
	}
	return 0, nil
}

func (b realAudioTTSBridge) LoadModel(context.Context, string) error   { return nil }
func (b realAudioTTSBridge) UnloadModel(context.Context, string) error { return nil }

func TestR3_P2_9_RealMLXBudgetRefusalReturnsSanitizedHTTP503WithRetryAfter(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	baseDir := t.TempDir()
	toolsDir := t.TempDir()
	seedMLXAudioModelOnDisk(t, baseDir, toolsDir, "Qwen3-ASR-1.7B-8bit")
	seedMLXAudioModelOnDisk(t, baseDir, toolsDir, "Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit")

	// Tight 2 GiB safe budget + 1 GiB pinned forces REAL ErrExceedsMemoryBudget
	// from MemoryArbiter.Acquire on MLX ASR (3.4 GB) and MLX TTS (2.8 GB)!
	arbiter := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 8 << 30,
		SafeBudgetBytes:      2 << 30,
		PinnedBytes:          1 << 30,
	})
	t.Cleanup(arbiter.Close)

	audioProv, err := multimodal.NewAudioProvider(multimodal.AudioProviderConfig{
		StateDirectory: stateDir,
		BaseDirectory:  baseDir,
		ToolsDirectory: toolsDir,
		Arbiter:        arbiter,
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	t.Cleanup(func() { _ = audioProv.Close(context.Background()) })

	// 1. Direct AudioProvider + mapTtsGatewayErr + mapImageGatewayErr checks.
	_, directTTSErr := audioProv.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
		ModelID: multimodal.ModelIDQwen3TTSCustomVoice,
		Input:   "hello",
	})
	mappedTTS := mapTtsGatewayErr(directTTSErr)
	var gErr *unifiedgateway.GatewayError
	if !errors.As(mappedTTS, &gErr) || gErr.Status != http.StatusServiceUnavailable {
		t.Fatalf("mapTtsGatewayErr(real MLX budget refusal) = %+v (raw=%v), want HTTP 503", gErr, directTTSErr)
	}
	for _, leak := range []string{"2800000000", "2147483648", "1073741824", "pinned=", "safe_budget="} {
		if strings.Contains(gErr.Message, leak) {
			t.Fatalf("mapTtsGatewayErr leaked raw budget token %q: %q", leak, gErr.Message)
		}
	}

	// Real ErrExceedsMemoryBudget into mapImageGatewayErr MUST also yield 503, never 502.
	_, rawArbErr := arbiter.Acquire(context.Background(), multimodal.LeaseRequest{
		Modality:           multimodal.ModalityImage,
		ModelID:            multimodal.PresetFlux2Klein4BID,
		EstimatedPeakBytes: 4 << 30,
	})
	mappedImg := mapImageGatewayErr(rawArbErr)
	gErr = nil
	if !errors.As(mappedImg, &gErr) || gErr.Status != http.StatusServiceUnavailable {
		t.Fatalf("mapImageGatewayErr(real ErrExceedsMemoryBudget) = %+v, want HTTP 503", gErr)
	}
	for _, leak := range []string{"4294967296", "2147483648", "1073741824", "pinned=", "safe_budget="} {
		if strings.Contains(gErr.Message, leak) {
			t.Fatalf("mapImageGatewayErr leaked raw budget token %q: %q", leak, gErr.Message)
		}
	}

	// 2. End-to-end HTTP POST /v1/audio/speech and /v1/audio/transcriptions through Unified Gateway!
	svc, err := unifiedgateway.NewService(unifiedgateway.Options{
		StateDirectory:     t.TempDir(),
		Catalog:            &localModelsCatalogAdapter{},
		Speech:             realAudioSpeechBridge{provider: audioProv},
		TTS:                realAudioTTSBridge{provider: audioProv},
		AirgapEnabled:      func() bool { return false },
		DiscoverLANIPs:     func() []string { return nil },
		LANRefreshInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { svc.Close(context.Background()) })

	port := freeTestLoopbackPort(t)
	if _, err := svc.UpdateConfig(context.Background(), unifiedgateway.ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	st, err := svc.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	apiKey, _ := svc.SecretAPIKey()

	check503 := func(label string, resp *http.Response) {
		t.Helper()
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("%s status = %d, want 503; body=%s", label, resp.StatusCode, string(raw))
		}
		if resp.Header.Get("Retry-After") == "" {
			t.Fatalf("%s missing Retry-After header", label)
		}
		var doc struct {
			Error struct {
				Code      string `json:"code"`
				Message   string `json:"message"`
				Retryable bool   `json:"retryable"`
			} `json:"error"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatalf("%s decode JSON: %v (body=%s)", label, err, string(raw))
		}
		if !doc.Error.Retryable || doc.Error.Code != "memory_arbiter_insufficient_headroom" {
			t.Fatalf("%s error = %+v, want retryable=true code=memory_arbiter_insufficient_headroom", label, doc.Error)
		}
		for _, leak := range []string{"2800000000", "3400000000", "2147483648", "1073741824", "pinned=", "safe_budget="} {
			if strings.Contains(string(raw), leak) {
				t.Fatalf("%s leaked raw budget token %q in body: %s", label, leak, string(raw))
			}
		}
	}

	// POST /v1/audio/speech (MLX TTS)
	ttsReq, _ := http.NewRequest(
		http.MethodPost,
		st.BaseURL+"/audio/speech",
		strings.NewReader(`{"model":"`+multimodal.ModelIDQwen3TTSCustomVoice+`","input":"hello"}`),
	)
	ttsReq.Header.Set("Authorization", "Bearer "+apiKey)
	ttsReq.Header.Set("Content-Type", "application/json")
	ttsResp, err := http.DefaultClient.Do(ttsReq)
	if err != nil {
		t.Fatalf("POST /v1/audio/speech: %v", err)
	}
	check503("MLX TTS /v1/audio/speech", ttsResp)

	// POST /v1/audio/transcriptions (MLX ASR)
	var mpBuf bytes.Buffer
	mw := multipart.NewWriter(&mpBuf)
	_ = mw.WriteField("model", multimodal.ModelIDQwen3ASR8Bit)
	fw, _ := mw.CreateFormFile("file", "clip.wav")
	_, _ = fw.Write(minimalTestPCM16WAV())
	_ = mw.Close()
	asrReq, _ := http.NewRequest(http.MethodPost, st.BaseURL+"/audio/transcriptions", &mpBuf)
	asrReq.Header.Set("Authorization", "Bearer "+apiKey)
	asrReq.Header.Set("Content-Type", mw.FormDataContentType())
	asrResp, err := http.DefaultClient.Do(asrReq)
	if err != nil {
		t.Fatalf("POST /v1/audio/transcriptions: %v", err)
	}
	check503("MLX ASR /v1/audio/transcriptions", asrResp)
}

func TestR3_P2_10_LoadedEmbeddingViaGatewayUnderExclusiveLeaseReturnsTyped503(t *testing.T) {
	t.Parallel()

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
						"id":           "team/internal-secret-embed",
						"model_type":   "embedding",
						"loaded":       true,
						"memory_bytes": uint64(2 << 30),
					},
				},
			})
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
		t.Fatalf("backend.Snapshot: %v", err)
	}

	arbiter := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      15*1024*1024*1024 + 512*1024*1024,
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

	svc, err := unifiedgateway.NewService(unifiedgateway.Options{
		StateDirectory:     t.TempDir(),
		Catalog:            adapter,
		AirgapEnabled:      func() bool { return false },
		DiscoverLANIPs:     func() []string { return nil },
		LANRefreshInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { svc.Close(context.Background()) })

	port := freeTestLoopbackPort(t)
	if _, err := svc.UpdateConfig(context.Background(), unifiedgateway.ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	st, err := svc.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	apiKey, _ := svc.SecretAPIKey()

	exLease, err := arbiter.AcquireExclusive(context.Background(), multimodal.LeaseRequest{
		Modality:           multimodal.ModalityVideo,
		ModelID:            multimodal.PresetWan21T2V13BID,
		EstimatedPeakBytes: 13 << 30,
	})
	if err != nil {
		t.Fatalf("AcquireExclusive: %v", err)
	}
	defer exLease.Release()

	req, _ := http.NewRequest(
		http.MethodPost,
		st.BaseURL+"/embeddings",
		strings.NewReader(`{"model":"team--internal-secret-embed","input":"hello"}`),
	)
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/embeddings: %v", err)
	}
	raw, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()

	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("POST /v1/embeddings status = %d, want 503; body=%s", resp.StatusCode, string(raw))
	}
	if resp.Header.Get("Retry-After") == "" {
		t.Fatal("POST /v1/embeddings missing Retry-After header")
	}
	var doc struct {
		Error struct {
			Code      string `json:"code"`
			Message   string `json:"message"`
			Retryable bool   `json:"retryable"`
		} `json:"error"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("decode JSON: %v (body=%s)", err, string(raw))
	}
	if doc.Error.Code != "memory_arbiter_exclusive_lease_active" {
		t.Fatalf("error code = %q, want memory_arbiter_exclusive_lease_active", doc.Error.Code)
	}
	if !doc.Error.Retryable {
		t.Fatalf("error missing retryable=true: %s", string(raw))
	}
	if strings.Contains(string(raw), "team--internal-secret-embed") || strings.Contains(string(raw), "wan2.1") {
		t.Fatalf("embeddings 503 leaked internal model ID: %s", string(raw))
	}
}

func TestR4_P1_1_LibraryUnloadBarrierBlocksStandaloneGatewayLease(t *testing.T) {
	t.Parallel()

	var loaded atomic.Bool
	loaded.Store(true)
	unloadEntered := make(chan struct{})
	releaseUnload := make(chan struct{})
	var unloadOnce sync.Once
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
			unloadOnce.Do(func() { close(unloadEntered) })
			<-releaseUnload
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

	arbiter := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      15*1024*1024*1024 + 512*1024*1024,
		PinnedBytes:          1 << 30,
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

	// Standalone adapter (library == nil) acquires leases via arbiter.AcquireModelUseLease.
	standalone := &localModelsCatalogAdapter{
		omlxBackend:    func() *localmodels.OMLXBackend { return backend },
		localMedia:     localMedia,
		localModelsDir: modelsDir,
	}

	// 1. Start Library unload and block it mid-flight inside backend UnloadModel.
	unloadDone := make(chan struct {
		refusal  *wire.LocalModelActionRefusal
		answered bool
	}, 1)
	go func() {
		ref, ans := lib.Act(context.Background(), localmodels.Action{
			Name:  localmodels.ActionUnload,
			Model: "team--heavy-embedding",
		}, time.Now().Add(10*time.Second))
		unloadDone <- struct {
			refusal  *wire.LocalModelActionRefusal
			answered bool
		}{refusal: ref, answered: ans}
	}()

	select {
	case <-unloadEntered:
	case <-time.After(5 * time.Second):
		close(releaseUnload)
		t.Fatal("timed out waiting for Library unload to enter backend /unload")
	}

	// 2. While Library unload is blocked mid-flight, standalone gateway lease
	// acquisition and direct AcquireModelUseLease MUST be refused 3/3 times.
	for i := range 3 {
		if rel, leaseErr := standalone.AcquireLeaseWithError("omlx-embed:team--heavy-embedding"); !errors.Is(leaseErr, multimodal.ErrModelUseLeaseBusy) {
			if rel != nil {
				rel()
			}
			close(releaseUnload)
			<-unloadDone
			t.Fatalf("attempt %d: standalone AcquireLeaseWithError during Library unload err = %v, want ErrModelUseLeaseBusy", i+1, leaseErr)
		}
		if rel, leaseErr := arbiter.AcquireModelUseLease([]string{"team--heavy-embedding", "team/heavy-embedding"}, false); !errors.Is(leaseErr, multimodal.ErrModelUseLeaseBusy) {
			if rel != nil {
				rel()
			}
			close(releaseUnload)
			<-unloadDone
			t.Fatalf("attempt %d: AcquireModelUseLease during Library unload err = %v, want ErrModelUseLeaseBusy", i+1, leaseErr)
		}
	}

	// 3. Unblock Library unload -> completes cleanly and releases the shared barrier.
	close(releaseUnload)
	res := <-unloadDone
	if !res.answered || res.refusal != nil {
		t.Fatalf("Library ActionUnload failed: answered=%v refusal=%+v", res.answered, res.refusal)
	}
	if unloadCalls.Load() != 1 {
		t.Fatalf("unloadCalls = %d, want 1", unloadCalls.Load())
	}

	// 4. After Library unload finishes, AcquireModelUseLease succeeds again.
	relAfter, err := arbiter.AcquireModelUseLease([]string{"team--heavy-embedding", "team/heavy-embedding"}, false)
	if err != nil {
		t.Fatalf("AcquireModelUseLease after Library unload finished failed: %v", err)
	}
	// While that use lease is held, a new Library unload MUST be refused atomically.
	loaded.Store(true)
	lib.Refresh(context.Background())
	refBusy, ansBusy := lib.Act(context.Background(), localmodels.Action{
		Name:  localmodels.ActionUnload,
		Model: "team--heavy-embedding",
	}, time.Now().Add(5*time.Second))
	if !ansBusy || refBusy == nil || refBusy.Code != localmodels.CodeModelBusy {
		relAfter()
		t.Fatalf("Library ActionUnload while standalone lease held got answered=%v refusal=%+v, want MODEL_BUSY", ansBusy, refBusy)
	}
	if unloadCalls.Load() != 1 {
		relAfter()
		t.Fatalf("unloadCalls increased to %d while standalone lease held, want 1", unloadCalls.Load())
	}
	relAfter()
}
