package multimodal

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

const giB uint64 = 1 << 30

func giBFloat(v float64) uint64 {
	return uint64(v * float64(giB))
}

type fakeLLMController struct {
	mu          sync.Mutex
	models      []LoadedModelInfo
	unloaded    []string
	unloadErr   error
	unloadDelay time.Duration
}

func (f *fakeLLMController) LoadedModels(_ context.Context) ([]LoadedModelInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]LoadedModelInfo, len(f.models))
	copy(out, f.models)
	return out, nil
}

func (f *fakeLLMController) UnloadModel(ctx context.Context, modelID string) error {
	if f.unloadDelay > 0 {
		select {
		case <-time.After(f.unloadDelay):
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.unloadErr != nil {
		return f.unloadErr
	}
	f.unloaded = append(f.unloaded, modelID)
	kept := f.models[:0]
	for _, m := range f.models {
		if m.ID != modelID {
			kept = append(kept, m)
		}
	}
	f.models = kept
	return nil
}

func (f *fakeLLMController) unloadedIDs() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]string, len(f.unloaded))
	copy(out, f.unloaded)
	return out
}

func TestMemoryArbiterCoexist9BAndZImageTurbo(t *testing.T) {
	t.Parallel()
	llm := &fakeLLMController{
		models: []LoadedModelInfo{
			{ID: "qwen3.5-9b-oq4e", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(7.5), State: "loaded"},
		},
	}
	arbiter := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		PinnedBytes:          giBFloat(1.3),
		LLM:                  llm,
	})
	if arbiter.SafeBudgetBytes() != Default24GBSafeBudgetBytes {
		t.Fatalf("SafeBudgetBytes = %d, want %d (15.5 GiB)", arbiter.SafeBudgetBytes(), Default24GBSafeBudgetBytes)
	}

	lease, err := arbiter.Acquire(t.Context(), LeaseRequest{
		Modality:           ModalityImage,
		ModelID:            PresetZImageTurboID,
		EstimatedPeakBytes: giBFloat(5.5),
	})
	if err != nil {
		t.Fatalf("Acquire coexist: %v", err)
	}
	if lease.Strategy != StrategyCoexist {
		t.Fatalf("strategy = %s, want %s", lease.Strategy, StrategyCoexist)
	}
	if lease.YieldReason != "" || len(lease.YieldedModels) != 0 {
		t.Fatalf("expected no yield on coexist, got reason=%q models=%v", lease.YieldReason, lease.YieldedModels)
	}
	if unloaded := llm.unloadedIDs(); len(unloaded) != 0 {
		t.Fatalf("expected 0 unloads on coexist, got %v", unloaded)
	}

	st := arbiter.Status()
	if st.ActiveLeases != 1 || st.YieldedToModality != "" || st.ExclusiveActive {
		t.Fatalf("unexpected active status: %+v", st)
	}

	lease.Release()
	lease.Release() // idempotent

	after := arbiter.Status()
	if after.ActiveLeases != 0 || after.ActiveMultimodalBytes != 0 {
		t.Fatalf("unexpected status after release: %+v", after)
	}
}

func TestMemoryArbiterSoftYield20BAndFlux2KleinWithOMLXBackend(t *testing.T) {
	t.Parallel()
	var unloadCalls atomic.Int32
	var sawCacheStoreOff atomic.Bool
	var unloadedPath atomic.Value

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/health":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/activity":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"waiting":0,"prefilling":0,"generating":0}`))
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/stats":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"cache_efficiency":0.91}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			if unloadCalls.Load() == 0 {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"data": []map[string]any{
						{
							"id":             "gpt-oss-20b-MXFP4-Q8",
							"context_length": 65536,
							"memory_bytes":   giBFloat(13.7),
						},
					},
				})
			} else {
				_ = json.NewEncoder(w).Encode(map[string]any{"data": []any{}})
			}
		case r.Method == http.MethodPost && r.URL.Path == "/admin/api/models/gpt-oss-20b-MXFP4-Q8/unload":
			unloadCalls.Add(1)
			unloadedPath.Store(r.URL.Path)
			if r.Header.Get(localmodels.OMLXCacheStoreHeader) == localmodels.OMLXCacheStoreOff {
				sawCacheStoreOff.Store(true)
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"unloaded","ssd_kv_preserved":true}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	omlx, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
		BaseURL:          srv.URL,
		TotalMemoryBytes: 24 * giB,
		HTTPClient:       srv.Client(),
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}

	ctrl := NewOMLXLLMController(omlx, nil)
	arbiter := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		PinnedBytes:          giBFloat(1.3),
		LLM:                  ctrl,
	})

	lease, err := arbiter.Acquire(t.Context(), LeaseRequest{
		Modality:           ModalityImage,
		ModelID:            PresetFlux2Klein4BID,
		EstimatedPeakBytes: giBFloat(10.7),
	})
	if err != nil {
		t.Fatalf("Acquire soft yield: %v", err)
	}
	if lease.Strategy != StrategySoftYield {
		t.Fatalf("strategy = %s, want %s", lease.Strategy, StrategySoftYield)
	}
	if lease.YieldReason != "yielded_to_modality:image" {
		t.Fatalf("yield reason = %q, want yielded_to_modality:image", lease.YieldReason)
	}
	if len(lease.YieldedModels) != 1 || lease.YieldedModels[0] != "gpt-oss-20b-MXFP4-Q8" {
		t.Fatalf("yielded models = %v, want [gpt-oss-20b-MXFP4-Q8]", lease.YieldedModels)
	}
	if unloadCalls.Load() != 1 {
		t.Fatalf("unloadCalls = %d, want 1", unloadCalls.Load())
	}
	if !sawCacheStoreOff.Load() {
		t.Fatalf("expected %s=%s header on oMLX unload", localmodels.OMLXCacheStoreHeader, localmodels.OMLXCacheStoreOff)
	}

	st := arbiter.Status()
	if st.YieldedToModality != "yielded_to_modality:image" || len(st.YieldedModels) != 1 {
		t.Fatalf("unexpected soft-yield status: %+v", st)
	}

	lease.Release()
	after := arbiter.Status()
	if after.YieldedToModality != "" || len(after.YieldedModels) != 0 || after.ActiveLeases != 0 {
		t.Fatalf("expected yielded state restored after release, got %+v", after)
	}
}

func TestMemoryArbiterExclusiveLeaseAndOverBudgetRejection(t *testing.T) {
	t.Parallel()
	llm := &fakeLLMController{
		models: []LoadedModelInfo{
			{ID: "qwen3.5-9b-oq4e", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(7.5), State: "loaded"},
		},
	}
	arbiter := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		PinnedBytes:          giBFloat(1.3),
		LLM:                  llm,
	})

	// Over-budget request (15 GiB + 1.3 GiB pinned > 15.5 GiB) must fail without unloading.
	if _, err := arbiter.Acquire(t.Context(), LeaseRequest{
		Modality:           ModalityVideo,
		ModelID:            "wan2.2-14b",
		EstimatedPeakBytes: 15 * giB,
	}); !errors.Is(err, ErrExceedsMemoryBudget) {
		t.Fatalf("expected ErrExceedsMemoryBudget, got %v", err)
	}
	if len(llm.unloadedIDs()) != 0 {
		t.Fatalf("over-budget request must not unload LLM, unloaded=%v", llm.unloadedIDs())
	}

	// Phase 2 Wan2.1-T2V-1.3B (7.5 GiB) fits exclusively and unloads even a 9B LLM.
	lease, err := arbiter.AcquireExclusive(t.Context(), LeaseRequest{
		Modality:           ModalityVideo,
		ModelID:            "wan2.1-t2v-1.3b",
		EstimatedPeakBytes: giBFloat(7.5),
	})
	if err != nil {
		t.Fatalf("AcquireExclusive: %v", err)
	}
	if lease.Strategy != StrategyExclusiveLease || lease.YieldReason != "yielded_to_modality:video" {
		t.Fatalf("unexpected exclusive lease: %+v", lease)
	}
	if st := arbiter.Status(); !st.ExclusiveActive || st.YieldedToModality != "yielded_to_modality:video" {
		t.Fatalf("unexpected exclusive status: %+v", st)
	}
	lease.Release()
}

func TestMemoryArbiterConcurrentQueueCancellationAndPanicSafety(t *testing.T) {
	t.Parallel()
	llm := &fakeLLMController{}
	arbiter := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		PinnedBytes:          giBFloat(1.3),
		LLM:                  llm,
	})

	// Hold lease 1, queue waiter 2 (will cancel) and waiter 3 (must acquire cleanly).
	first, err := arbiter.Acquire(t.Context(), LeaseRequest{
		Modality:           ModalityImage,
		ModelID:            PresetZImageTurboID,
		EstimatedPeakBytes: giBFloat(5.5),
	})
	if err != nil {
		t.Fatalf("Acquire first: %v", err)
	}

	cancelCtx, cancel := context.WithCancel(t.Context())
	waiter2Err := make(chan error, 1)
	go func() {
		_, err := arbiter.Acquire(cancelCtx, LeaseRequest{
			Modality:           ModalityImage,
			ModelID:            PresetFlux2Klein4BID,
			EstimatedPeakBytes: giBFloat(10.0),
		})
		waiter2Err <- err
	}()

	// Wait until waiter 2 is enqueued before starting waiter 3.
	deadline := time.Now().Add(2 * time.Second)
	for arbiter.Status().QueuedWaiters < 1 && time.Now().Before(deadline) {
		time.Sleep(2 * time.Millisecond)
	}

	waiter3Done := make(chan *Lease, 1)
	waiter3Err := make(chan error, 1)
	go func() {
		l, err := arbiter.Acquire(t.Context(), LeaseRequest{
			Modality:           ModalityImage,
			ModelID:            PresetZImageTurboID,
			EstimatedPeakBytes: giBFloat(5.5),
		})
		if err != nil {
			waiter3Err <- err
			return
		}
		waiter3Done <- l
	}()

	for arbiter.Status().QueuedWaiters < 2 && time.Now().Before(deadline) {
		time.Sleep(2 * time.Millisecond)
	}

	// Cancel waiter 2 while first lease is still held.
	cancel()
	if err := <-waiter2Err; !errors.Is(err, context.Canceled) {
		t.Fatalf("waiter2 err = %v, want context.Canceled", err)
	}

	// Release first lease -> waiter 3 must acquire without deadlock.
	first.Release()
	select {
	case l3 := <-waiter3Done:
		l3.Release()
	case err := <-waiter3Err:
		t.Fatalf("waiter3 failed: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("waiter3 deadlocked after cancelled middle waiter")
	}

	// Verify WithLease releases slot cleanly when fn panics.
	func() {
		defer func() {
			if r := recover(); r == nil {
				t.Fatal("expected panic to propagate")
			}
		}()
		_ = arbiter.WithLease(t.Context(), LeaseRequest{
			Modality:           ModalityImage,
			ModelID:            PresetZImageTurboID,
			EstimatedPeakBytes: giBFloat(5.5),
		}, func(context.Context, *Lease) error {
			panic("simulated worker panic")
		})
	}()

	// Verify concurrent stress under -race maintains strict mutual exclusion (max 1 active).
	var inFlight atomic.Int32
	var maxSeen atomic.Int32
	var wg sync.WaitGroup
	const workers = 16
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			err := arbiter.WithLease(t.Context(), LeaseRequest{
				Modality:           ModalityImage,
				ModelID:            PresetZImageTurboID,
				EstimatedPeakBytes: giBFloat(5.5),
			}, func(context.Context, *Lease) error {
				cur := inFlight.Add(1)
				for {
					prev := maxSeen.Load()
					if cur <= prev || maxSeen.CompareAndSwap(prev, cur) {
						break
					}
				}
				time.Sleep(time.Millisecond)
				inFlight.Add(-1)
				return nil
			})
			if err != nil {
				t.Errorf("concurrent WithLease error: %v", err)
			}
		}()
	}
	wg.Wait()
	if maxSeen.Load() != 1 {
		t.Fatalf("max concurrent active leases = %d, want 1", maxSeen.Load())
	}
}

func TestMemoryArbiterUnloadErrorReleasesSlot(t *testing.T) {
	t.Parallel()
	llm := &fakeLLMController{
		models: []LoadedModelInfo{
			{ID: "gpt-oss-20b-MXFP4-Q8", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(13.7), State: "loaded"},
		},
		unloadErr: errors.New("omlx busy"),
	}
	arbiter := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		PinnedBytes:          giBFloat(1.3),
		LLM:                  llm,
	})

	if _, err := arbiter.Acquire(t.Context(), LeaseRequest{
		Modality:           ModalityImage,
		ModelID:            PresetFlux2Klein4BID,
		EstimatedPeakBytes: giBFloat(10.7),
	}); !errors.Is(err, ErrSoftYieldFailed) {
		t.Fatalf("expected ErrSoftYieldFailed, got %v", err)
	}

	// Clearing error lets the next request acquire cleanly (slot was not leaked).
	llm.mu.Lock()
	llm.unloadErr = nil
	llm.mu.Unlock()

	lease, err := arbiter.Acquire(t.Context(), LeaseRequest{
		Modality:           ModalityImage,
		ModelID:            PresetFlux2Klein4BID,
		EstimatedPeakBytes: giBFloat(10.7),
	})
	if err != nil {
		t.Fatalf("subsequent acquire after unload error failed: %v", err)
	}
	lease.Release()
}
