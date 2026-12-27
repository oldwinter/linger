package multimodal

import (
	"context"
	"errors"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

func seedFakeLoadedONNXModels(adapter *ONNXAdapter, models ...string) {
	adapter.mu.Lock()
	defer adapter.mu.Unlock()
	if len(models) == 0 {
		adapter.cmd = nil
		adapter.serverURL = ""
		adapter.loadedModels = nil
		adapter.activeInst = nil
		return
	}
	loaded := make(map[string]bool, len(models))
	for _, id := range models {
		loaded[id] = true
	}
	fakeCmd := &exec.Cmd{}
	adapter.cmd = fakeCmd
	adapter.serverURL = "http://127.0.0.1:18181"
	adapter.loadedModels = loaded
	adapter.activeInst = &onnxWorkerInstance{
		cmd:          fakeCmd,
		serverURL:    "http://127.0.0.1:18181",
		loadedModels: loaded,
	}
}

func TestONNXAdapterRegisteredAsResidentProviderAccountingAndEviction(t *testing.T) {
	t.Run("IdleZeroOverheadAndNilSafe", func(t *testing.T) {
		var nilArbiter *MemoryArbiter
		var nilAdapter *ONNXAdapter
		nilAdapter.AttachArbiter(nilArbiter)
		if err := nilAdapter.Evict(t.Context()); err != nil {
			t.Fatalf("nil ONNXAdapter.Evict err = %v, want nil", err)
		}
		if st := nilArbiter.Snapshot(); st.ONNXResidentBytes != 0 || st.TotalResidentBytes != 0 {
			t.Fatalf("nil arbiter Snapshot = %+v, want zero", st)
		}

		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
		})
		adapter, err := NewONNXAdapter(ONNXConfig{
			StateDirectory: t.TempDir(),
			Arbiter:        arbiter,
		})
		if err != nil {
			t.Fatalf("NewONNXAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		st := arbiter.Snapshot()
		if st.ONNXResidentBytes != 0 || len(st.ONNXActiveModels) != 0 || st.ResidentMemoryEstimated {
			t.Fatalf("expected idle ONNX resident accounting to be zero, got %+v", st)
		}
		if st.TotalResidentBytes != DefaultPinnedReserveBytes {
			t.Fatalf("TotalResidentBytes = %d, want %d", st.TotalResidentBytes, DefaultPinnedReserveBytes)
		}
		if adapter.Running() {
			t.Fatal("expected idle ONNXAdapter not to spawn Python")
		}
	})

	t.Run("SnapshotAndStatusAccountForFullONNXFootprint", func(t *testing.T) {
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
		})
		adapter, err := NewONNXAdapter(ONNXConfig{
			StateDirectory: t.TempDir(),
			Arbiter:        arbiter,
		})
		if err != nil {
			t.Fatalf("NewONNXAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		seedFakeLoadedONNXModels(adapter, ONNXModelEmbeddingID, ONNXModelRerankerID, ONNXModelOCRID)

		wantONNX := onnxModelEstimatedBytes(ONNXModelEmbeddingID) +
			onnxModelEstimatedBytes(ONNXModelRerankerID) +
			onnxModelEstimatedBytes(ONNXModelOCRID)

		for _, st := range []ArbiterStatus{arbiter.Status(), arbiter.Snapshot()} {
			if st.ONNXResidentBytes != wantONNX {
				t.Fatalf("ONNXResidentBytes = %d, want %d", st.ONNXResidentBytes, wantONNX)
			}
			wantModels := []string{ONNXModelOCRID, ONNXModelEmbeddingID, ONNXModelRerankerID}
			if !slices.Equal(st.ONNXActiveModels, wantModels) {
				t.Fatalf("ONNXActiveModels = %v, want %v", st.ONNXActiveModels, wantModels)
			}
			if !st.ResidentMemoryEstimated {
				t.Fatal("expected ResidentMemoryEstimated=true when ONNX weights are loaded")
			}
			wantTotal := DefaultPinnedReserveBytes + wantONNX
			if st.TotalResidentBytes != wantTotal {
				t.Fatalf("TotalResidentBytes = %d, want %d", st.TotalResidentBytes, wantTotal)
			}
		}
	})

	t.Run("SoftYieldEvictsONNXBeforeUnloadingLLMToStayWithin15_5GiB", func(t *testing.T) {
		llm := &fakeLLMController{
			models: []LoadedModelInfo{
				{ID: "qwen3.5-9b-oq4e", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(7.5), State: "loaded"},
			},
		}
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
			LLM:                  llm,
		})
		adapter, err := NewONNXAdapter(ONNXConfig{
			StateDirectory: t.TempDir(),
			Arbiter:        arbiter,
		})
		if err != nil {
			t.Fatalf("NewONNXAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		// Seed full ~1.80 GiB ONNX footprint (embedding + reranker + OCR).
		// 1.30 pinned + 7.50 LLM + 1.80 ONNX + 5.50 Z-Image-Turbo = 16.10 GiB > 15.50 GiB.
		seedFakeLoadedONNXModels(adapter, ONNXModelEmbeddingID, ONNXModelRerankerID, ONNXModelOCRID)

		lease, err := arbiter.Acquire(t.Context(), LeaseRequest{
			Modality:           ModalityImage,
			ModelID:            PresetZImageTurboID,
			EstimatedPeakBytes: giBFloat(5.5),
		})
		if err != nil {
			t.Fatalf("Acquire SoftYield with ONNX: %v", err)
		}
		defer lease.Release()

		if lease.Strategy != StrategySoftYield {
			t.Fatalf("strategy = %s, want %s (must not coexist over 15.5 GiB)", lease.Strategy, StrategySoftYield)
		}
		if unloaded := llm.unloadedIDs(); len(unloaded) != 0 {
			t.Fatalf("expected ONNX eviction alone to free headroom and keep 9B LLM loaded, unloaded=%v", unloaded)
		}
		if st := arbiter.Snapshot(); st.ONNXResidentBytes != 0 {
			t.Fatalf("expected ONNXResidentBytes=0 after eviction, got %d", st.ONNXResidentBytes)
		} else if st.TotalResidentBytes > arbiter.SafeBudgetBytes() {
			t.Fatalf("TotalResidentBytes=%d exceeded safe budget=%d", st.TotalResidentBytes, arbiter.SafeBudgetBytes())
		}
	})

	t.Run("ExclusiveLeaseEvictsONNXAndLLMAndBlocksONNXRespawn", func(t *testing.T) {
		llm := &fakeLLMController{
			models: []LoadedModelInfo{
				{ID: "qwen3.5-9b-oq4e", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(7.5), State: "loaded"},
			},
		}
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
			LLM:                  llm,
		})
		adapter, err := NewONNXAdapter(ONNXConfig{
			StateDirectory: t.TempDir(),
			Arbiter:        arbiter,
		})
		if err != nil {
			t.Fatalf("NewONNXAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		seedFakeLoadedONNXModels(adapter, ONNXModelEmbeddingID, ONNXModelOCRID)

		lease, err := arbiter.AcquireExclusive(t.Context(), LeaseRequest{
			Modality:           ModalityVideo,
			ModelID:            PresetWan21T2V13BID,
			EstimatedPeakBytes: giBFloat(7.5),
		})
		if err != nil {
			t.Fatalf("AcquireExclusive: %v", err)
		}

		if st := arbiter.Snapshot(); st.ONNXResidentBytes != 0 || !st.ExclusiveActive {
			t.Fatalf("expected ONNX evicted and ExclusiveActive=true, got %+v", st)
		}
		if unloaded := llm.unloadedIDs(); len(unloaded) != 1 || unloaded[0] != "qwen3.5-9b-oq4e" {
			t.Fatalf("expected LLM unloaded on ExclusiveLease, got %v", unloaded)
		}
		// Attempting to acquire a new ONNX server during ExclusiveLease must be blocked.
		if _, _, _, _, srvErr := adapter.acquireServer(t.Context()); !errors.Is(srvErr, ErrMemoryArbiterExclusiveLeaseActive) {
			t.Fatalf("acquireServer during ExclusiveLease err = %v, want ErrMemoryArbiterExclusiveLeaseActive", srvErr)
		}

		lease.Release()
		if err := arbiter.CheckResidentAdmission(ModalityONNX); err != nil {
			t.Fatalf("CheckResidentAdmission after release err = %v, want nil", err)
		}
	})

	t.Run("EvictRespectsInFlightONNXCallWithoutAbortingAndDrainsCleanly", func(t *testing.T) {
		syncDir := t.TempDir()
		startedFile := filepath.Join(syncDir, "started")
		releaseFile := filepath.Join(syncDir, "release")

		stateDir, baseDir, toolsDir, modDir := setupControllableONNXEnv(t, startedFile, releaseFile)
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
			UnloadTimeout:        5 * time.Second,
		})
		adapter, err := NewONNXAdapter(ONNXConfig{
			StateDirectory:  stateDir,
			BaseDirectory:   baseDir,
			ToolsDirectory:  toolsDir,
			PythonPath:      "python3",
			ModuleDirectory: modDir,
			Arbiter:         arbiter,
			IdleTTL:         30 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewONNXAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		pngBytes := makeTestPNGBytes(t)
		type ocrResultErr struct {
			res OCRResult
			err error
		}

		// Warm worker first via CPU mode so it is loaded and idle, then test GPU-blocked in-flight.
		if _, err := SetHardwareAccel(stateDir, false); err != nil {
			t.Fatalf("SetHardwareAccel(false): %v", err)
		}
		if _, err := adapter.OCR(t.Context(), OCRRequest{ImageBytes: pngBytes}); err != nil {
			t.Fatalf("warmup OCR: %v", err)
		}
		if st := arbiter.Snapshot(); st.ONNXResidentBytes != onnxModelEstimatedBytes(ONNXModelOCRID) {
			t.Fatalf("expected warm OCR resident bytes=%d, got %d", onnxModelEstimatedBytes(ONNXModelOCRID), st.ONNXResidentBytes)
		}

		// Idle worker is evicted immediately by AcquireExclusive and releases process cleanly.
		idleLease, err := arbiter.AcquireExclusive(t.Context(), LeaseRequest{
			Modality:           ModalityVideo,
			ModelID:            PresetWan21T2V13BID,
			EstimatedPeakBytes: giBFloat(7.5),
		})
		if err != nil {
			t.Fatalf("AcquireExclusive evicting idle ONNX: %v", err)
		}
		if adapter.Running() || arbiter.Snapshot().ONNXResidentBytes != 0 {
			t.Fatalf("expected idle ONNX worker stopped after eviction, running=%v bytes=%d",
				adapter.Running(), arbiter.Snapshot().ONNXResidentBytes)
		}
		idleLease.Release()

		// Now start a blocked in-flight OCR request in GPU mode.
		if _, err := SetHardwareAccel(stateDir, true); err != nil {
			t.Fatalf("SetHardwareAccel(true): %v", err)
		}
		ocrDone := make(chan ocrResultErr, 1)
		go func() {
			res, ocrErr := adapter.OCR(context.Background(), OCRRequest{ImageBytes: pngBytes})
			ocrDone <- ocrResultErr{res: res, err: ocrErr}
		}()
		waitForFile(t, startedFile, 10*time.Second)

		// Short Evict timeout must fail without killing the active in-flight OCR call.
		shortCtx, shortCancel := context.WithTimeout(t.Context(), 80*time.Millisecond)
		evErr := adapter.Evict(shortCtx)
		shortCancel()
		if !errors.Is(evErr, context.DeadlineExceeded) {
			t.Fatalf("Evict while in-flight with short timeout err = %v, want context.DeadlineExceeded", evErr)
		}

		// Release the in-flight OCR call: it must complete cleanly and drain-stop the detached worker.
		if err := os.WriteFile(releaseFile, []byte("go"), 0o600); err != nil {
			t.Fatalf("write releaseFile: %v", err)
		}
		out := <-ocrDone
		if out.err != nil || out.res.Text != "LingerX OCR OK" {
			t.Fatalf("in-flight OCR disrupted by Evict: res=%+v err=%v", out.res, out.err)
		}

		// Subsequent Evict waits cleanly for draining worker exit and succeeds.
		drainCtx, drainCancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer drainCancel()
		if err := adapter.Evict(drainCtx); err != nil {
			t.Fatalf("Evict after in-flight finished: %v", err)
		}
		if adapter.Running() || arbiter.Snapshot().ONNXResidentBytes != 0 {
			t.Fatalf("expected drained ONNX worker stopped, running=%v bytes=%d",
				adapter.Running(), arbiter.Snapshot().ONNXResidentBytes)
		}
	})

	t.Run("AttachArbiterGenerationSafeAndCloseUnregisters", func(t *testing.T) {
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
		})
		adapter, err := NewONNXAdapter(ONNXConfig{StateDirectory: t.TempDir()})
		if err != nil {
			t.Fatalf("NewONNXAdapter: %v", err)
		}
		seedFakeLoadedONNXModels(adapter, ONNXModelEmbeddingID)

		var wg sync.WaitGroup
		for range 8 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				adapter.AttachArbiter(arbiter)
			}()
		}
		wg.Wait()

		if st := arbiter.Snapshot(); st.ONNXResidentBytes != onnxModelEstimatedBytes(ONNXModelEmbeddingID) {
			t.Fatalf("expected ONNX registered after concurrent AttachArbiter, got bytes=%d", st.ONNXResidentBytes)
		}
		if err := adapter.Close(t.Context()); err != nil {
			t.Fatalf("Close: %v", err)
		}
		if st := arbiter.Snapshot(); st.ONNXResidentBytes != 0 {
			t.Fatalf("expected ONNX unregistered on Close, got bytes=%d", st.ONNXResidentBytes)
		}
		// Attaching after Close must remain a safe no-op.
		adapter.AttachArbiter(arbiter)
		if adapter.Arbiter() != nil {
			t.Fatal("expected closed ONNXAdapter.AttachArbiter to remain nil")
		}
	})
}

func TestMemoryArbiterBidirectionalExclusiveLeaseBlocksAndRestoresLLM(t *testing.T) {
	t.Run("ExclusiveLeaseBlocksFastFailAndRestoresOnRelease", func(t *testing.T) {
		llm := &fakeLLMController{
			models: []LoadedModelInfo{
				{ID: "qwen3.5-9b-oq4e", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(7.5), State: "loaded"},
			},
		}
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
			LLM:                  llm,
		})

		lease, err := arbiter.AcquireExclusive(t.Context(), LeaseRequest{
			Modality:           ModalityVideo,
			ModelID:            PresetWan21T2V13BID,
			EstimatedPeakBytes: giBFloat(7.5),
		})
		if err != nil {
			t.Fatalf("AcquireExclusive: %v", err)
		}

		// Competing LLM load is blocked with structured retryable error.
		_, admErr := arbiter.AdmitLLM(t.Context(), LLMAdmissionRequest{
			ModelID:        "qwen3.5-9b-oq4e",
			EstimatedBytes: giBFloat(7.5),
		})
		if !errors.Is(admErr, ErrMemoryArbiterExclusiveLeaseActive) {
			t.Fatalf("AdmitLLM during ExclusiveLease err = %v, want ErrMemoryArbiterExclusiveLeaseActive", admErr)
		}
		var structured *LLMAdmissionError
		if !errors.As(admErr, &structured) {
			t.Fatalf("expected *LLMAdmissionError, got %T", admErr)
		}
		if structured.Code != CodeArbiterExclusiveLeaseActive || !structured.Retryable ||
			structured.ActiveModality != ModalityVideo || structured.ActiveStrategy != StrategyExclusiveLease {
			t.Fatalf("unexpected structured error: %+v", structured)
		}

		avail, exclusiveActive, headroomErr := arbiter.AvailableLLMHeadroom(t.Context())
		if headroomErr != nil || !exclusiveActive || avail != 0 {
			t.Fatalf("AvailableLLMHeadroom during ExclusiveLease = (%d, %v, %v), want (0, true, nil)",
				avail, exclusiveActive, headroomErr)
		}

		// WaitForRelease with canceled context unblocks immediately without leaking.
		waitCtx, cancelWait := context.WithTimeout(t.Context(), 40*time.Millisecond)
		defer cancelWait()
		if _, waitErr := arbiter.AdmitLLM(waitCtx, LLMAdmissionRequest{
			ModelID:        "qwen3.5-9b-oq4e",
			EstimatedBytes: giBFloat(7.5),
			WaitForRelease: true,
		}); !errors.Is(waitErr, context.DeadlineExceeded) {
			t.Fatalf("WaitForRelease canceled err = %v, want context.DeadlineExceeded", waitErr)
		}

		// WaitForRelease waiter acquires immediately once ExclusiveLease releases.
		waitResultCh := make(chan *LLMAdmission, 1)
		waitErrCh := make(chan error, 1)
		go func() {
			adm, err := arbiter.AdmitLLM(t.Context(), LLMAdmissionRequest{
				ModelID:        "qwen3.5-9b-oq4e",
				EstimatedBytes: giBFloat(7.5),
				WaitForRelease: true,
			})
			if err != nil {
				waitErrCh <- err
				return
			}
			waitResultCh <- adm
		}()

		time.Sleep(20 * time.Millisecond)
		lease.Release()
		lease.Release() // idempotent

		select {
		case adm := <-waitResultCh:
			adm.Release()
			adm.Release() // idempotent
		case err := <-waitErrCh:
			t.Fatalf("WaitForRelease failed after ExclusiveLease release: %v", err)
		case <-time.After(2 * time.Second):
			t.Fatal("WaitForRelease did not unblock after ExclusiveLease release")
		}

		if st := arbiter.Snapshot(); st.ExclusiveActive || st.ActiveLeases != 0 || st.ActiveLLMLoads != 0 {
			t.Fatalf("expected clean state after release, got %+v", st)
		}
	})

	t.Run("PendingExclusiveAdmissionBlocksCompetingLLMLoads", func(t *testing.T) {
		ctrl := &blockingLLMController{
			entered: make(chan struct{}),
			release: make(chan struct{}),
		}
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
			LLM:                  ctrl,
		})

		leaseCh := make(chan *Lease, 1)
		errCh := make(chan error, 1)
		go func() {
			l, err := arbiter.AcquireExclusive(t.Context(), LeaseRequest{
				Modality:           ModalityVideo,
				ModelID:            PresetWan21T2V13BID,
				EstimatedPeakBytes: giBFloat(7.5),
			})
			if err != nil {
				errCh <- err
				return
			}
			leaseCh <- l
		}()

		<-ctrl.entered
		// While AcquireExclusive is still inspecting/unloading models, competing
		// LLM admission must already be rejected (no TOCTOU window).
		if _, err := arbiter.AdmitLLM(t.Context(), LLMAdmissionRequest{
			ModelID:        "qwen3.5-9b-oq4e",
			EstimatedBytes: giBFloat(7.5),
		}); !errors.Is(err, ErrMemoryArbiterExclusiveLeaseActive) {
			t.Fatalf("AdmitLLM while exclusive admitting err = %v, want ErrMemoryArbiterExclusiveLeaseActive", err)
		}

		close(ctrl.release)
		select {
		case l := <-leaseCh:
			l.Release()
		case err := <-errCh:
			t.Fatalf("AcquireExclusive: %v", err)
		case <-time.After(2 * time.Second):
			t.Fatal("AcquireExclusive timed out")
		}
	})

	t.Run("ExclusiveLeaseWaitsForInFlightLLMAdmissionBeforeUnloading", func(t *testing.T) {
		llm := &fakeLLMController{}
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
			LLM:                  llm,
			UnloadTimeout:        3 * time.Second,
		})

		// Simulate an in-flight LLM load holding an LLMAdmission reservation.
		adm, err := arbiter.AdmitLLM(t.Context(), LLMAdmissionRequest{
			ModelID:        "qwen3.5-9b-oq4e",
			EstimatedBytes: giBFloat(7.5),
		})
		if err != nil {
			t.Fatalf("AdmitLLM: %v", err)
		}

		leaseDone := make(chan *Lease, 1)
		leaseErr := make(chan error, 1)
		go func() {
			l, err := arbiter.AcquireExclusive(t.Context(), LeaseRequest{
				Modality:           ModalityVideo,
				ModelID:            PresetWan21T2V13BID,
				EstimatedPeakBytes: giBFloat(7.5),
			})
			if err != nil {
				leaseErr <- err
				return
			}
			leaseDone <- l
		}()

		// Give AcquireExclusive time to enter admitWithSlot and wait on llmAdmissions.
		time.Sleep(30 * time.Millisecond)
		select {
		case l := <-leaseDone:
			l.Release()
			t.Fatal("AcquireExclusive granted before in-flight LLMAdmission released")
		default:
		}

		// Complete the simulated LLM load (now visible in llm.models) and release admission.
		llm.mu.Lock()
		llm.models = append(llm.models, LoadedModelInfo{
			ID:          "qwen3.5-9b-oq4e",
			Engine:      localmodels.EngineOMLX,
			MemoryBytes: giBFloat(7.5),
			State:       "loaded",
		})
		llm.mu.Unlock()
		adm.Release()

		select {
		case l := <-leaseDone:
			defer l.Release()
			if unloaded := llm.unloadedIDs(); len(unloaded) != 1 || unloaded[0] != "qwen3.5-9b-oq4e" {
				t.Fatalf("expected AcquireExclusive to unload settled LLM, unloaded=%v", unloaded)
			}
		case err := <-leaseErr:
			t.Fatalf("AcquireExclusive failed: %v", err)
		case <-time.After(2 * time.Second):
			t.Fatal("AcquireExclusive did not complete after in-flight LLMAdmission released")
		}
	})
}

func TestMemoryArbiterBidirectionalSoftYieldHeadroomAndONNXAccounting(t *testing.T) {
	t.Run("SoftYieldEnforcesRemainingHeadroomAndAllowsFittingSmallModel", func(t *testing.T) {
		llm := &fakeLLMController{
			models: []LoadedModelInfo{
				{ID: "gpt-oss-20b-MXFP4-Q8", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(13.7), State: "loaded"},
			},
		}
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          giBFloat(1.3),
			LLM:                  llm,
		})

		// mflux Flux2-Klein-4B (10.7 GiB) triggers SoftYield of 20B LLM.
		// Remaining headroom: 15.5 - 1.3 - 10.7 = 3.5 GiB.
		lease, err := arbiter.Acquire(t.Context(), LeaseRequest{
			Modality:           ModalityImage,
			ModelID:            PresetFlux2Klein4BID,
			EstimatedPeakBytes: giBFloat(10.7),
		})
		if err != nil {
			t.Fatalf("Acquire SoftYield: %v", err)
		}
		defer lease.Release()
		if lease.Strategy != StrategySoftYield {
			t.Fatalf("strategy = %s, want %s", lease.Strategy, StrategySoftYield)
		}

		// Re-loading 20B (13.7 GiB) or 9B (7.5 GiB) must be rejected.
		for _, tc := range []struct {
			id    string
			bytes uint64
		}{
			{id: "gpt-oss-20b-MXFP4-Q8", bytes: giBFloat(13.7)},
			{id: "qwen3.5-9b-oq4e", bytes: giBFloat(7.5)},
		} {
			_, admErr := arbiter.AdmitLLM(t.Context(), LLMAdmissionRequest{
				ModelID:        tc.id,
				EstimatedBytes: tc.bytes,
			})
			if !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
				t.Fatalf("AdmitLLM(%s) err = %v, want ErrMemoryArbiterInsufficientHeadroom", tc.id, admErr)
			}
			var structured *LLMAdmissionError
			if !errors.As(admErr, &structured) || structured.Code != CodeArbiterInsufficientHeadroom || !structured.Retryable {
				t.Fatalf("AdmitLLM(%s) unexpected structured err: %+v", tc.id, structured)
			}
		}

		// Unknown-size unloaded LLM during SoftYield fails closed.
		if _, err := arbiter.AdmitLLM(t.Context(), LLMAdmissionRequest{
			ModelID:        "unknown-size-llm",
			EstimatedBytes: 0,
		}); !errors.Is(err, ErrMemoryArbiterInsufficientHeadroom) {
			t.Fatalf("unknown-size AdmitLLM during SoftYield err = %v, want ErrMemoryArbiterInsufficientHeadroom", err)
		}

		// Small 2.0 GiB model fits cleanly within the 3.5 GiB remaining headroom.
		smallAdm, err := arbiter.AdmitLLM(t.Context(), LLMAdmissionRequest{
			ModelID:        "qwen3-1.7b-q4",
			EstimatedBytes: 2 * giB,
		})
		if err != nil {
			t.Fatalf("AdmitLLM small 2 GiB model during SoftYield: %v", err)
		}
		defer smallAdm.Release()

		// A second concurrent 2.0 GiB model exceeds remaining 1.5 GiB headroom.
		if _, err := arbiter.AdmitLLM(t.Context(), LLMAdmissionRequest{
			ModelID:        "qwen3-1.7b-second",
			EstimatedBytes: 2 * giB,
		}); !errors.Is(err, ErrMemoryArbiterInsufficientHeadroom) {
			t.Fatalf("second concurrent 2 GiB AdmitLLM err = %v, want ErrMemoryArbiterInsufficientHeadroom", err)
		}

		// Concurrent admission for the SAME model ID shares its reservation cleanly.
		sameAdm, err := arbiter.AdmitLLM(t.Context(), LLMAdmissionRequest{
			ModelID:        "qwen3-1.7b-q4",
			EstimatedBytes: 2 * giB,
		})
		if err != nil {
			t.Fatalf("same-model concurrent AdmitLLM: %v", err)
		}
		sameAdm.Release()
	})

	t.Run("SoftYieldHeadroomAccountsForNonEvictableONNXResidentBytes", func(t *testing.T) {
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          giBFloat(1.3),
		})
		// Non-evictable ONNX resident consuming 1.8 GiB.
		arbiter.RegisterResidentProvider("non_evictable_onnx", ResidentProvider{
			Modality: ModalityONNX,
			MemoryBytes: func() (string, uint64) {
				return ONNXEngineID, giBFloat(1.8)
			},
		})

		// mflux 10.7 GiB: 1.3 + 1.8 + 10.7 = 13.8 GiB <= 15.5 GiB -> 1.7 GiB headroom left.
		lease, err := arbiter.Acquire(t.Context(), LeaseRequest{
			Modality:           ModalityImage,
			ModelID:            PresetFlux2Klein4BID,
			EstimatedPeakBytes: giBFloat(10.7),
		})
		if err != nil {
			t.Fatalf("Acquire mflux with non-evictable ONNX: %v", err)
		}
		defer lease.Release()

		// 2.0 GiB LLM would reach 15.8 GiB > 15.5 GiB -> rejected.
		if _, err := arbiter.AdmitLLM(t.Context(), LLMAdmissionRequest{
			ModelID:        "qwen3-1.7b",
			EstimatedBytes: 2 * giB,
		}); !errors.Is(err, ErrMemoryArbiterInsufficientHeadroom) {
			t.Fatalf("2.0 GiB LLM with 1.8 GiB ONNX err = %v, want ErrMemoryArbiterInsufficientHeadroom", err)
		}

		// 1.0 GiB LLM reaches 14.8 GiB <= 15.5 GiB -> allowed.
		adm, err := arbiter.AdmitLLM(t.Context(), LLMAdmissionRequest{
			ModelID:        "qwen3-0.6b",
			EstimatedBytes: 1 * giB,
		})
		if err != nil {
			t.Fatalf("1.0 GiB LLM with 1.8 GiB ONNX: %v", err)
		}
		adm.Release()
	})

	t.Run("LargeLLMEvictsIdleONNXToFitWithin24GiBCeiling", func(t *testing.T) {
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
		})
		adapter, err := NewONNXAdapter(ONNXConfig{
			StateDirectory: t.TempDir(),
			Arbiter:        arbiter,
		})
		if err != nil {
			t.Fatalf("NewONNXAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		// 1.30 GiB pinned + 1.80 GiB ONNX + 13.70 GiB LLM = 16.80 GiB > 15.50 GiB.
		// Evicting idle ONNX brings total to 15.00 GiB <= 15.50 GiB.
		seedFakeLoadedONNXModels(adapter, ONNXModelEmbeddingID, ONNXModelRerankerID, ONNXModelOCRID)

		adm, err := arbiter.AdmitLLM(t.Context(), LLMAdmissionRequest{
			ModelID:        "gpt-oss-20b-MXFP4-Q8",
			EstimatedBytes: giBFloat(13.7),
		})
		if err != nil {
			t.Fatalf("AdmitLLM 20B with evictable ONNX: %v", err)
		}
		defer adm.Release()

		if len(adm.EvictedResidents) == 0 {
			t.Fatal("expected large LLM admission to evict idle ONNX resident")
		}
		if st := arbiter.Snapshot(); st.ONNXResidentBytes != 0 {
			t.Fatalf("expected ONNXResidentBytes=0 after LLM-triggered eviction, got %d", st.ONNXResidentBytes)
		}
	})

	t.Run("OverflowRejectedAndUncalibratedNonDarwinIdleAllowed", func(t *testing.T) {
		calibrated := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
		})
		if _, err := calibrated.AdmitLLM(t.Context(), LLMAdmissionRequest{
			ModelID:        "overflow-llm",
			EstimatedBytes: math.MaxUint64 - giB + 1,
		}); !errors.Is(err, ErrMemoryArbiterInsufficientHeadroom) {
			t.Fatalf("overflow AdmitLLM err = %v, want ErrMemoryArbiterInsufficientHeadroom", err)
		}

		// Explicitly construct an uncalibrated arbiter (simulating discrete-GPU
		// Linux/Windows where DetectHostUnifiedMemory returns 0, 0).
		uncalibrated := &MemoryArbiter{
			safeBudgetBytes:     Default24GBSafeBudgetBytes,
			pinnedBaselineBytes: DefaultPinnedReserveBytes,
			unloadTimeout:       DefaultUnloadTimeout,
			now:                 time.Now,
			lastPinnedBytes:     DefaultPinnedReserveBytes,
			llmAdmissions:       make(map[string]*activeLLMAdmission),
		}
		adm, err := uncalibrated.AdmitLLM(t.Context(), LLMAdmissionRequest{
			ModelID:        "cuda-24gb-model",
			EstimatedBytes: 18 * giB,
		})
		if err != nil {
			t.Fatalf("uncalibrated idle AdmitLLM should not spuriously block discrete GPU LLM: %v", err)
		}
		adm.Release()

		// Even on uncalibrated hosts, active ExclusiveLease MUST block LLM admission.
		lease, err := uncalibrated.AcquireExclusive(t.Context(), LeaseRequest{
			Modality:           ModalityVideo,
			ModelID:            PresetWan21T2V13BID,
			EstimatedPeakBytes: giBFloat(7.5),
		})
		if err != nil {
			t.Fatalf("uncalibrated AcquireExclusive: %v", err)
		}
		defer lease.Release()
		if _, err := uncalibrated.AdmitLLM(t.Context(), LLMAdmissionRequest{
			ModelID:        "cuda-24gb-model",
			EstimatedBytes: 18 * giB,
		}); !errors.Is(err, ErrMemoryArbiterExclusiveLeaseActive) {
			t.Fatalf("uncalibrated ExclusiveLease AdmitLLM err = %v, want ErrMemoryArbiterExclusiveLeaseActive", err)
		}
	})
}

func TestMemoryArbiterBidirectionalConcurrencyRaceStress(t *testing.T) {
	llm := &fakeLLMController{
		models: []LoadedModelInfo{
			{ID: "qwen3.5-9b-oq4e", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(7.5), State: "loaded"},
		},
	}
	arbiter := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		PinnedBytes:          giBFloat(1.3),
		LLM:                  llm,
		UnloadTimeout:        2 * time.Second,
	})
	adapter, err := NewONNXAdapter(ONNXConfig{
		StateDirectory: t.TempDir(),
		Arbiter:        arbiter,
	})
	if err != nil {
		t.Fatalf("NewONNXAdapter: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	var (
		exclusiveHeld   atomic.Bool
		llmHeldDuringEx atomic.Int32
		wg              sync.WaitGroup
	)

	// 1. Concurrent ExclusiveLease (Wan2.1) workers.
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 12 {
				lease, err := arbiter.AcquireExclusive(t.Context(), LeaseRequest{
					Modality:           ModalityVideo,
					ModelID:            PresetWan21T2V13BID,
					EstimatedPeakBytes: giBFloat(7.5),
				})
				if err != nil {
					continue
				}
				exclusiveHeld.Store(true)
				time.Sleep(time.Millisecond)
				exclusiveHeld.Store(false)
				lease.Release()
			}
		}()
	}

	// 2. Concurrent SoftYield / Coexist (mflux) workers.
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range 15 {
				peak := giBFloat(5.5)
				if i%2 == 0 {
					peak = giBFloat(10.7)
				}
				lease, err := arbiter.Acquire(t.Context(), LeaseRequest{
					Modality:           ModalityImage,
					ModelID:            PresetFlux2Klein4BID,
					EstimatedPeakBytes: peak,
				})
				if err != nil {
					continue
				}
				time.Sleep(time.Millisecond)
				lease.Release()
			}
		}()
	}

	// 3. Concurrent LLM admissions (both fast-fail and bounded WaitForRelease).
	for w := range 8 {
		wg.Add(1)
		go func(workerID int) {
			defer wg.Done()
			for i := range 25 {
				ctx := t.Context()
				var cancel context.CancelFunc
				wait := (workerID+i)%3 == 0
				if wait {
					ctx, cancel = context.WithTimeout(ctx, 15*time.Millisecond)
				}
				adm, err := arbiter.AdmitLLM(ctx, LLMAdmissionRequest{
					ModelID:        "stress-llm",
					EstimatedBytes: 2 * giB,
					WaitForRelease: wait,
				})
				if cancel != nil {
					cancel()
				}
				if err != nil {
					continue
				}
				if exclusiveHeld.Load() {
					llmHeldDuringEx.Add(1)
				}
				time.Sleep(500 * time.Microsecond)
				adm.Release()
			}
		}(w)
	}

	// 4. Concurrent Snapshot / Status / AvailableLLMHeadroom + ONNX state churn.
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range 40 {
				if i%2 == 0 {
					seedFakeLoadedONNXModels(adapter, ONNXModelEmbeddingID, ONNXModelOCRID)
				} else {
					_ = adapter.Evict(t.Context())
				}
				_ = arbiter.Snapshot()
				_, _, _ = arbiter.AvailableLLMHeadroom(t.Context())
				_ = arbiter.CheckResidentAdmission(ModalityONNX)
			}
		}()
	}

	// 5. Concurrent dynamic RegisterResidentProvider / unregister churn.
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 30 {
				unreg := arbiter.RegisterResidentProvider("ephemeral_resident", ResidentProvider{
					Modality: ModalityAudio,
					MemoryBytes: func() (string, uint64) {
						return "ephemeral-audio", 1 * giB
					},
					Evict: func(context.Context) error { return nil },
				})
				time.Sleep(200 * time.Microsecond)
				unreg()
			}
		}()
	}

	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(15 * time.Second):
		t.Fatal("bidirectional concurrency stress test deadlocked")
	}

	if hits := llmHeldDuringEx.Load(); hits != 0 {
		t.Fatalf("LLM admission overlapped with active ExclusiveLease %d time(s), want 0", hits)
	}
	st := arbiter.Snapshot()
	if st.ActiveLeases != 0 || st.ActiveLLMLoads != 0 || st.ReservedLLMLoadBytes != 0 || st.ExclusiveActive || st.QueuedWaiters != 0 {
		t.Fatalf("arbiter leaked state after stress run: %+v", st)
	}
}
