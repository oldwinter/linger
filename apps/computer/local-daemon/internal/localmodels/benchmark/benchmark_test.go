package benchmark

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/signal"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const giB uint64 = 1 << 30

func giBFloat(v float64) uint64 {
	return uint64(v * float64(giB))
}

// tinyPNG is a valid 1x1 PNG used by the mock mflux loopback worker.
var tinyPNG = []byte{
	0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
	0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
	0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41,
	0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
	0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
	0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
	0x42, 0x60, 0x82,
}

// tinyMP4 is a valid ISO BMFF MP4 header used by the mock Wan2.1 worker.
var tinyMP4 = []byte{
	0x00, 0x00, 0x00, 0x18,
	'f', 't', 'y', 'p',
	'i', 's', 'o', 'm',
	0x00, 0x00, 0x02, 0x00,
	'i', 's', 'o', 'm', 'm', 'p', '4', '1',
}

func TestMain(m *testing.M) {
	if os.Getenv("LINGER_BENCH_MFLUX_HELPER") == "1" {
		runMockMFluxWorker(os.Args[1:])
		return
	}
	os.Exit(m.Run())
}

func runMockMFluxWorker(args []string) {
	host := multimodal.DefaultMFluxHost
	port := "0"
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--host":
			if i+1 < len(args) {
				host = args[i+1]
				i++
			}
		case "--port":
			if i+1 < len(args) {
				port = args[i+1]
				i++
			}
		}
	}
	ln, err := net.Listen("tcp", net.JoinHostPort(host, port))
	if err != nil {
		os.Exit(2)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})
	mux.HandleFunc("/v1/images/generations", func(w http.ResponseWriter, r *http.Request) {
		defer func() { _ = r.Body.Close() }()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": []map[string]string{
				{"b64_json": base64.StdEncoding.EncodeToString(tinyPNG)},
			},
		})
	})
	srv := &http.Server{Handler: mux}
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt)
	go func() {
		<-sigCh
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	}()
	if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		os.Exit(3)
	}
	os.Exit(0)
}

// mockOMLXState simulates an oMLX loopback instance with load/unload tracking,
// SSD KV cache retention, stats, and controllable stall state.
type mockOMLXState struct {
	mu               sync.Mutex
	loaded           map[string]uint64
	unloadCount      int
	warmupRequests   int
	probeRequests    int
	sawStrataPin     bool
	sawWarmupNoStore bool
	sawProbeNoStore  bool
	stalled          bool
	completed        uint64
	generatedTokens  uint64
	now              time.Time
}

func newMockOMLXState() *mockOMLXState {
	return &mockOMLXState{
		loaded: map[string]uint64{},
		now:    time.Date(2026, 12, 5, 14, 0, 0, 0, time.UTC),
	}
}

func (s *mockOMLXState) Now() time.Time {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.now
}

func (s *mockOMLXState) AdvanceClock(delta time.Duration) {
	s.mu.Lock()
	s.now = s.now.Add(delta)
	s.mu.Unlock()
}

func (s *mockOMLXState) SetStalled(stalled bool) {
	s.mu.Lock()
	s.stalled = stalled
	if !stalled {
		s.completed++
		s.generatedTokens += 128
	}
	s.mu.Unlock()
}

func (s *mockOMLXState) LoadModel(modelID string, memBytes uint64) {
	s.mu.Lock()
	s.loaded = map[string]uint64{modelID: memBytes}
	s.mu.Unlock()
}

func (s *mockOMLXState) LoadedMemoryBytes() uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	var total uint64
	for _, b := range s.loaded {
		total += b
	}
	return total
}

func (s *mockOMLXState) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		// Deliberately keeps returning 200 OK even when stalled to test secondary
		// /admin/api/activity stall detection (oMLX false-green /health issue).
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})
	mux.HandleFunc("/v1/models", func(w http.ResponseWriter, _ *http.Request) {
		s.mu.Lock()
		models := make([]map[string]any, 0, len(s.loaded))
		for id, mem := range s.loaded {
			models = append(models, map[string]any{
				"id":             id,
				"owned_by":       "local-omlx",
				"context_length": 65536,
				"memory_bytes":   mem,
			})
		}
		s.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"object": "list",
			"data":   models,
		})
	})
	mux.HandleFunc("/admin/api/stats", func(w http.ResponseWriter, _ *http.Request) {
		s.mu.Lock()
		loadedCount := len(s.loaded)
		s.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"cache_efficiency":     0.92,
			"avg_prefill_tps":      1240.0,
			"avg_generation_tps":   58.6,
			"preflight_rejections": 0,
			"loaded_models":        loadedCount,
			"native_kernel_status": map[string]bool{
				"available": true,
				"enabled":   true,
			},
			// Include sensitive-looking fields to prove sanitization drops raw JSON.
			"internal_api_key": "must-not-leak",
		})
	})
	mux.HandleFunc("/admin/api/activity", func(w http.ResponseWriter, _ *http.Request) {
		s.mu.Lock()
		stalled := s.stalled
		completed := s.completed
		genTokens := s.generatedTokens
		s.mu.Unlock()
		payload := map[string]any{
			"waiting":                0,
			"prefilling":             0,
			"generating":             0,
			"active_requests":        0,
			"oldest_active_seconds":  0.0,
			"completed_requests":     completed,
			"total_generated_tokens": genTokens,
		}
		if stalled {
			payload["generating"] = 1
			payload["active_requests"] = 1
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(payload)
	})
	mux.HandleFunc("/admin/api/models/", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/unload") {
			modelID := strings.TrimPrefix(r.URL.Path, "/admin/api/models/")
			modelID = strings.TrimSuffix(modelID, "/unload")
			s.mu.Lock()
			delete(s.loaded, modelID)
			s.unloadCount++
			s.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"unloaded"}`))
			return
		}
		http.NotFound(w, r)
	})
	mux.HandleFunc("/v1/chat/completions", func(w http.ResponseWriter, r *http.Request) {
		defer func() { _ = r.Body.Close() }()
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		cacheStore := r.Header.Get(localmodels.OMLXCacheStoreHeader)
		_, hasStrata := body["strata_pin"]
		isSystemWarmup := false
		if msgs, ok := body["messages"].([]any); ok && len(msgs) > 0 {
			if first, ok := msgs[0].(map[string]any); ok && first["role"] == "system" {
				isSystemWarmup = true
			}
		}
		s.mu.Lock()
		if hasStrata {
			s.sawStrataPin = true
		}
		if isSystemWarmup {
			s.warmupRequests++
			if cacheStore == localmodels.OMLXCacheStoreOff {
				s.sawWarmupNoStore = true
			}
		} else {
			s.probeRequests++
			if cacheStore == localmodels.OMLXCacheStoreOff {
				s.sawProbeNoStore = true
			}
		}
		s.completed++
		s.generatedTokens++
		s.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-bench","choices":[{"message":{"role":"assistant","content":"ok"}}]}`))
	})
	return mux
}

func Test24GBMultimodalArbitration10RoundStress(t *testing.T) {
	// Verify production 60-second idle teardown default before exercising fast TTL.
	if multimodal.DefaultMFluxIdleTTL != 60*time.Second {
		t.Fatalf("DefaultMFluxIdleTTL = %v, want 60s", multimodal.DefaultMFluxIdleTTL)
	}
	if multimodal.Default24GBSafeBudgetBytes != (15<<30)+(512<<20) {
		t.Fatalf("Default24GBSafeBudgetBytes = %d, want 15.5 GiB", multimodal.Default24GBSafeBudgetBytes)
	}

	omlxState := newMockOMLXState()
	omlxSrv := httptest.NewServer(omlxState.Handler())
	defer omlxSrv.Close()

	omlxBackend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
		BaseURL:          omlxSrv.URL,
		TotalMemoryBytes: Default24GBHostMemoryBytes,
		HTTPClient:       omlxSrv.Client(),
		Now:              omlxState.Now,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	defer func() { _ = omlxBackend.Close(context.Background()) }()

	// Real OMLXLLMController bridging MemoryArbiter <-> OMLXBackend.UnloadModel.
	pinnedBytes := giBFloat(1.3) // Qwen3-Embedding-0.6B + Qwen3-Reranker-0.6B (8-bit)
	llmController := multimodal.NewOMLXLLMController(omlxBackend, func(ctx context.Context) (wire.LocalModelsSnapshot, error) {
		snap, _, snapErr := omlxBackend.Snapshot(ctx, omlxState.Now())
		return snap, snapErr
	})
	arbiter := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes:     Default24GBHostMemoryBytes,
		HostMetalWorkingSetBytes: Default24GBMetalWorkingSetBytes,
		PinnedBytes:              pinnedBytes,
		LLM:                      llmController,
	})
	defer arbiter.Close()

	// Real on-demand mflux sidecar subprocess (with compressed IdleTTL so the
	// 10-round test verifies genuine process teardown & Metal RAM reclamation).
	t.Setenv("LINGER_BENCH_MFLUX_HELPER", "1")
	testBin, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	mfluxAdapter, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
		BinaryPath:     testBin,
		Env:            []string{"LINGER_BENCH_MFLUX_HELPER=1"},
		IdleTTL:        45 * time.Millisecond,
		StartupTimeout: 5 * time.Second,
		RequestTimeout: 5 * time.Second,
		Arbiter:        arbiter,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	defer func() { _ = mfluxAdapter.Close(context.Background()) }()

	// Real Wan2.1-T2V-1.3B ExclusiveLease adapter attached to loopback mock worker.
	wanSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() { _ = r.Body.Close() }()
		if r.URL.Path == "/health" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"ok"}`))
			return
		}
		if r.URL.Path != "/v1/videos/generations" {
			http.NotFound(w, r)
			return
		}
		// While Wan2.1 is executing, verify ExclusiveLease is active and peak stays <= 15.5 GiB.
		status := arbiter.Status()
		if !status.ExclusiveActive || status.ActiveLeases != 1 {
			http.Error(w, "exclusive lease not active", http.StatusConflict)
			return
		}
		if status.PinnedBytes+status.LoadedLLMBytes+status.ActiveMultimodalBytes > arbiter.SafeBudgetBytes() {
			http.Error(w, "safe unified memory ceiling exceeded", http.StatusInsufficientStorage)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": []map[string]string{
				{"b64_json": base64.StdEncoding.EncodeToString(tinyMP4)},
			},
		})
	}))
	defer wanSrv.Close()

	wanAdapter, err := multimodal.NewWanVideoAdapter(multimodal.WanVideoConfig{
		BaseURL:        wanSrv.URL,
		HTTPClient:     wanSrv.Client(),
		RequestTimeout: 5 * time.Second,
		Arbiter:        arbiter,
	})
	if err != nil {
		t.Fatalf("NewWanVideoAdapter: %v", err)
	}
	defer func() { _ = wanAdapter.Close(context.Background()) }()

	res, err := Run24GBMultimodalStress(t.Context(), ArbitrationStressConfig{
		Rounds:          DefaultStressRounds,
		SafeBudgetBytes: arbiter.SafeBudgetBytes(),
		Hooks: ArbitrationStressHooks{
			EnsureLLMLoaded: func(_ context.Context, modelID string, memoryBytes uint64) error {
				omlxState.LoadModel(modelID, memoryBytes)
				return nil
			},
			GenerateImage: func(ctx context.Context, presetID string) (multimodal.ImageGenerateResult, error) {
				return mfluxAdapter.Generate(ctx, multimodal.ImageGenerateRequest{
					Model:  presetID,
					Prompt: "studio lighting ceramic cup on oak table",
				})
			},
			WaitIdleReclaimed: func(ctx context.Context) (bool, error) {
				deadline := time.Now().Add(3 * time.Second)
				for mfluxAdapter.Running() {
					if time.Now().After(deadline) {
						return false, nil
					}
					select {
					case <-ctx.Done():
						return false, ctx.Err()
					case <-time.After(15 * time.Millisecond):
					}
				}
				return true, nil
			},
			GenerateVideo: func(ctx context.Context, modelID string) (multimodal.VideoGenerateResult, error) {
				return wanAdapter.Generate(ctx, multimodal.VideoGenerateRequest{
					Model:  modelID,
					Prompt: "calm mountain lake sunrise",
				})
			},
			CurrentMemoryBytes: func() uint64 {
				st := arbiter.Status()
				return pinnedBytes + omlxState.LoadedMemoryBytes() + st.ActiveMultimodalBytes
			},
		},
	})
	if err != nil {
		t.Fatalf("Run24GBMultimodalStress: %v", err)
	}
	if !res.Passed {
		t.Fatalf("10-round 24GB stress suite failed: %+v", res)
	}
	if res.RoundsCompleted != 10 {
		t.Fatalf("RoundsCompleted = %d, want 10", res.RoundsCompleted)
	}
	if res.PeakBreaches != 0 || res.PeakObservedBytes > multimodal.Default24GBSafeBudgetBytes {
		t.Fatalf("memory redline breached: peak=%d budget=%d breaches=%d",
			res.PeakObservedBytes, multimodal.Default24GBSafeBudgetBytes, res.PeakBreaches)
	}
	if res.SoftYieldCount != 7 || res.CoexistCount != 3 {
		t.Fatalf("expected 7 SoftYield and 3 Coexist rounds, got soft_yield=%d coexist=%d",
			res.SoftYieldCount, res.CoexistCount)
	}
	if res.IdleReclamations != 10 {
		t.Fatalf("IdleReclamations = %d, want 10 (every round reclaimed sidecar)", res.IdleReclamations)
	}
	if res.ExclusiveLeaseCount != 10 || res.RejectedHeavyModels != 10 {
		t.Fatalf("video counts mismatch: exclusive=%d rejected_14b=%d",
			res.ExclusiveLeaseCount, res.RejectedHeavyModels)
	}
	if res.SoftYieldLatency.Count != 7 || res.LLMRecoveryLatency.Count != 10 {
		t.Fatalf("latency summaries missing samples: soft_yield=%+v recovery=%+v",
			res.SoftYieldLatency, res.LLMRecoveryLatency)
	}
	if st := arbiter.Status(); st.ActiveLeases != 0 || st.QueuedWaiters != 0 || st.ExclusiveActive {
		t.Fatalf("arbiter left dirty state after 10 rounds: %+v", st)
	}
}

func Test24GBMultimodalConcurrentContentionZeroDeadlock(t *testing.T) {
	omlxState := newMockOMLXState()
	omlxState.LoadModel("gpt-oss-20b-MXFP4-Q8", giBFloat(13.7))
	omlxSrv := httptest.NewServer(omlxState.Handler())
	defer omlxSrv.Close()

	omlxBackend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
		BaseURL:          omlxSrv.URL,
		TotalMemoryBytes: Default24GBHostMemoryBytes,
		HTTPClient:       omlxSrv.Client(),
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	defer func() { _ = omlxBackend.Close(context.Background()) }()

	llmController := multimodal.NewOMLXLLMController(omlxBackend, func(ctx context.Context) (wire.LocalModelsSnapshot, error) {
		snap, _, snapErr := omlxBackend.Snapshot(ctx, time.Now().UTC())
		return snap, snapErr
	})
	arbiter := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: Default24GBHostMemoryBytes,
		PinnedBytes:          giBFloat(1.3),
		LLM:                  llmController,
	})
	defer arbiter.Close()

	const workers = 12
	var activeConcurrent atomic.Int32
	var maxConcurrent atomic.Int32
	var completed atomic.Int32
	var wg sync.WaitGroup
	errCh := make(chan error, workers)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()

	for i := range workers {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			req := multimodal.LeaseRequest{
				Modality:           multimodal.ModalityImage,
				ModelID:            multimodal.PresetFlux2Klein4BID,
				EstimatedPeakBytes: giBFloat(10.5),
			}
			if id%2 == 1 {
				req = multimodal.LeaseRequest{
					Modality:           multimodal.ModalityVideo,
					ModelID:            multimodal.PresetWan21T2V13BID,
					EstimatedPeakBytes: giBFloat(6.5),
					RequireExclusive:   true,
				}
			}
			leaseErr := arbiter.WithLease(ctx, req, func(_ context.Context, lease *multimodal.Lease) error {
				cur := activeConcurrent.Add(1)
				for {
					prev := maxConcurrent.Load()
					if cur <= prev || maxConcurrent.CompareAndSwap(prev, cur) {
						break
					}
				}
				st := arbiter.Status()
				if st.PinnedBytes+st.LoadedLLMBytes+st.ActiveMultimodalBytes > arbiter.SafeBudgetBytes() {
					activeConcurrent.Add(-1)
					return errors.New("concurrent worker observed budget breach")
				}
				if req.RequireExclusive && lease.Strategy != multimodal.StrategyExclusiveLease {
					activeConcurrent.Add(-1)
					return errors.New("exclusive request did not acquire ExclusiveLease")
				}
				time.Sleep(2 * time.Millisecond)
				activeConcurrent.Add(-1)
				completed.Add(1)
				return nil
			})
			if leaseErr != nil {
				errCh <- leaseErr
			}
		}(i)
	}

	wg.Wait()
	close(errCh)
	for workerErr := range errCh {
		t.Fatalf("concurrent contention error: %v", workerErr)
	}
	if completed.Load() != workers {
		t.Fatalf("completed = %d, want %d", completed.Load(), workers)
	}
	if maxConcurrent.Load() != 1 {
		t.Fatalf("maxConcurrent = %d, want 1 (strict serialized burst slot)", maxConcurrent.Load())
	}
	if st := arbiter.Status(); st.ActiveLeases != 0 || st.QueuedWaiters != 0 {
		t.Fatalf("arbiter left lingering leases/waiters: %+v", st)
	}
}

func TestOMLXWarmupTelemetryAndTwoLevelStallDetection(t *testing.T) {
	omlxState := newMockOMLXState()
	omlxState.LoadModel("mlx-community/Qwen3.5-9B-oQ4e", giBFloat(7.5))
	omlxSrv := httptest.NewServer(omlxState.Handler())
	defer omlxSrv.Close()

	stallTimeout := 30 * time.Second
	backend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
		BaseURL:          omlxSrv.URL,
		TotalMemoryBytes: Default24GBHostMemoryBytes,
		StallTimeout:     stallTimeout,
		HTTPClient:       omlxSrv.Client(),
		Now:              omlxState.Now,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	defer func() { _ = backend.Close(context.Background()) }()

	res, err := RunOMLXWarmupAndStallSuite(
		t.Context(),
		backend,
		"mlx-community/Qwen3.5-9B-oQ4e",
		"Static Pi meta system prompt prefix <!-- STATIC_PREFIX_END -->",
		stallTimeout,
		omlxState,
	)
	if err != nil {
		t.Fatalf("RunOMLXWarmupAndStallSuite: %v", err)
	}
	if !res.Passed {
		t.Fatalf("OMLX warmup/stall suite failed: %+v", res)
	}
	if !res.HealthyBeforeStall || !res.StalledDetected || !res.RecoveredAfterAdvance {
		t.Fatalf("unexpected stall detection lifecycle: %+v", res)
	}
	if res.StallReason != localmodels.OMLXHealthReasonActivityStalled {
		t.Fatalf("StallReason = %q, want %q", res.StallReason, localmodels.OMLXHealthReasonActivityStalled)
	}
	if res.Stats.CacheEfficiency < DefaultCacheHitRateTarget || res.Stats.AvgGenerationTPS <= 0 {
		t.Fatalf("unexpected stats snapshot: %+v", res.Stats)
	}
	if res.Stats.NativeKernelActive == nil || !*res.Stats.NativeKernelActive {
		t.Fatalf("expected NativeKernelActive=true, got %+v", res.Stats.NativeKernelActive)
	}

	omlxState.mu.Lock()
	defer omlxState.mu.Unlock()
	if omlxState.sawStrataPin {
		t.Fatal("oMLX warmup/probe must never send proprietary strata_pin")
	}
	if omlxState.sawWarmupNoStore {
		t.Fatal("oMLX WarmupPrefix must NOT send X-oMLX-Cache-Store: off")
	}
	if !omlxState.sawProbeNoStore {
		t.Fatal("oMLX MicroProbe must send X-oMLX-Cache-Store: off")
	}
	if omlxState.warmupRequests != 1 || omlxState.probeRequests != 1 {
		t.Fatalf("request counts mismatch: warmup=%d probe=%d", omlxState.warmupRequests, omlxState.probeRequests)
	}
}

func Test24GBUnifiedMemoryWarmupPolicyAndGuardrails(t *testing.T) {
	// <= 24 GiB unified memory host warms ONLY linger-meta, caps memory guard at 15 GB.
	policy24Heavy := EvaluatePrefixWarmupPolicy(
		localmodels.EngineOMLX,
		"unified",
		Default24GBHostMemoryBytes,
		Default24GBMetalWorkingSetBytes,
		giBFloat(13.7), // gpt-oss-20b-MXFP4-Q8 leaves < 3 GiB headroom -> concurrency 1
		4,
	)
	if policy24Heavy.WarmupMode != localmodels.PrefixWarmupModeOMLXPrefill {
		t.Fatalf("WarmupMode = %q, want %q", policy24Heavy.WarmupMode, localmodels.PrefixWarmupModeOMLXPrefill)
	}
	if !policy24Heavy.Constrained24GB {
		t.Fatal("24 GiB unified host must be flagged Constrained24GB")
	}
	if len(policy24Heavy.WarmupEntries) != 1 || policy24Heavy.WarmupEntries[0] != "linger-meta" {
		t.Fatalf("24 GiB WarmupEntries = %v, want [linger-meta]", policy24Heavy.WarmupEntries)
	}
	if policy24Heavy.MaxSafeConcurrency != 1 {
		t.Fatalf("24 GiB heavy 20B model concurrency = %d, want 1", policy24Heavy.MaxSafeConcurrency)
	}
	if policy24Heavy.MemoryGuard.Mode != "safe" || policy24Heavy.MemoryGuard.LimitGB != 15 || policy24Heavy.MemoryGuard.MaxConcurrentRequests != 2 {
		t.Fatalf("24 GiB MemoryGuard = %+v, want safe / 15GB / max 2", policy24Heavy.MemoryGuard)
	}
	if policy24Heavy.MemoryBudget.SafeCeiling > localmodels.UnifiedMemory24GiBSafeCeilingBytes {
		t.Fatalf("SafeCeiling = %d exceeds 15 GiB", policy24Heavy.MemoryBudget.SafeCeiling)
	}

	// 24 GiB with lighter 9B model allows concurrency 2 (still capped at <= 2).
	policy24Light := EvaluatePrefixWarmupPolicy(
		localmodels.EngineOMLX,
		"unified",
		Default24GBHostMemoryBytes,
		Default24GBMetalWorkingSetBytes,
		giBFloat(7.5), // Qwen3.5-9B-oQ4e
		8,
	)
	if policy24Light.MaxSafeConcurrency != 2 {
		t.Fatalf("24 GiB 9B model concurrency = %d, want 2", policy24Light.MaxSafeConcurrency)
	}
	if len(policy24Light.WarmupEntries) != 1 || policy24Light.WarmupEntries[0] != "linger-meta" {
		t.Fatalf("24 GiB light model WarmupEntries = %v, want [linger-meta]", policy24Light.WarmupEntries)
	}

	// 64 GiB unified host warms both linger-meta and linger-alter-ego.
	policy64 := EvaluatePrefixWarmupPolicy(
		localmodels.EngineOMLX,
		"unified",
		64*giB,
		48*giB,
		giBFloat(14.0),
		4,
	)
	if policy64.Constrained24GB {
		t.Fatal("64 GiB unified host must not be Constrained24GB")
	}
	if len(policy64.WarmupEntries) != 2 || policy64.WarmupEntries[0] != "linger-meta" || policy64.WarmupEntries[1] != "linger-alter-ego" {
		t.Fatalf("64 GiB WarmupEntries = %v, want [linger-meta linger-alter-ego]", policy64.WarmupEntries)
	}
	if policy64.MaxSafeConcurrency != 4 {
		t.Fatalf("64 GiB concurrency = %d, want 4", policy64.MaxSafeConcurrency)
	}
}

func TestSummarizeLatenciesAndJSONReportSerialization(t *testing.T) {
	summary := SummarizeLatencies([]time.Duration{
		5 * time.Millisecond,
		15 * time.Millisecond,
		10 * time.Millisecond,
		40 * time.Millisecond,
	})
	if summary.Count != 4 || summary.MinMs != 5 || summary.MaxMs != 40 || summary.P50Ms != 12.5 {
		t.Fatalf("unexpected latency summary: %+v", summary)
	}
	raw, err := json.Marshal(summary)
	if err != nil || !strings.Contains(string(raw), `"p95_ms"`) {
		t.Fatalf("json.Marshal(summary) = %s, err=%v", raw, err)
	}
	empty := SummarizeLatencies(nil)
	if empty.Count != 0 || empty.MaxMs != 0 {
		t.Fatalf("unexpected empty latency summary: %+v", empty)
	}
}

func BenchmarkMemoryArbiterSoftYieldAndExclusiveLease(b *testing.B) {
	omlxState := newMockOMLXState()
	omlxSrv := httptest.NewServer(omlxState.Handler())
	defer omlxSrv.Close()

	omlxBackend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
		BaseURL:          omlxSrv.URL,
		TotalMemoryBytes: Default24GBHostMemoryBytes,
		HTTPClient:       omlxSrv.Client(),
	})
	if err != nil {
		b.Fatalf("NewOMLXBackend: %v", err)
	}
	defer func() { _ = omlxBackend.Close(context.Background()) }()

	llmController := multimodal.NewOMLXLLMController(omlxBackend, func(ctx context.Context) (wire.LocalModelsSnapshot, error) {
		snap, _, snapErr := omlxBackend.Snapshot(ctx, time.Now().UTC())
		return snap, snapErr
	})
	arbiter := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: Default24GBHostMemoryBytes,
		PinnedBytes:          giBFloat(1.3),
		LLM:                  llmController,
	})
	defer arbiter.Close()

	b.ResetTimer()
	for b.Loop() {
		omlxState.LoadModel("gpt-oss-20b-MXFP4-Q8", giBFloat(13.7))
		lease, leaseErr := arbiter.Acquire(context.Background(), multimodal.LeaseRequest{
			Modality:           multimodal.ModalityImage,
			ModelID:            multimodal.PresetFlux2Klein4BID,
			EstimatedPeakBytes: giBFloat(10.5),
		})
		if leaseErr != nil {
			b.Fatalf("Acquire SoftYield: %v", leaseErr)
		}
		lease.Release()
	}
}
