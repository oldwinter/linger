package multimodal

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestArbiterP1_4_NoStaleAlreadyLoadedBypass(t *testing.T) {
	t.Parallel()

	llm := &fakeLLMController{} // Model is NOT actually loaded!
	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      giBFloat(15.5),
		PinnedBytes:          giBFloat(1.3),
		LLM:                  llm,
	})
	t.Cleanup(arb.Close)

	// Image lease occupies 10 GiB -> remaining headroom is 4.2 GiB.
	imgLease, err := arb.Acquire(t.Context(), LeaseRequest{
		Modality:           ModalityImage,
		ModelID:            PresetFlux2Klein4BID,
		EstimatedPeakBytes: 10 * giB,
	})
	if err != nil {
		t.Fatalf("Acquire image lease: %v", err)
	}
	defer imgLease.Release()

	// Without any stale AlreadyLoaded bypass, requesting a 6 GiB LLM MUST be
	// checked against real live resident state and rejected fail-closed.
	_, err = arb.AdmitLLM(t.Context(), LLMAdmissionRequest{
		ModelID:        "qwen3-8b",
		EstimatedBytes: 6 * giB,
	})
	if !errors.Is(err, ErrMemoryArbiterInsufficientHeadroom) {
		t.Fatalf("AdmitLLM over-budget err = %v, want ErrMemoryArbiterInsufficientHeadroom", err)
	}
	code, retryable, isArb := localmodels.IsMemoryArbiterError(err)
	if !isArb || code != localmodels.CodeMemoryArbiterInsufficientHeadroom || !retryable {
		t.Fatalf("IsMemoryArbiterError = (code=%q retryable=%v ok=%v), want retryable %s", code, retryable, isArb, localmodels.CodeMemoryArbiterInsufficientHeadroom)
	}
}

func TestArbiterP1_5_UnifiedConservativeEstimationAndFailClosedUnknownSize(t *testing.T) {
	t.Parallel()

	// 1. SnapshotLLMController honors MinimumMemoryBytes on loaded rows and accounts
	// auxiliary loaded embedding models by real footprint (never 0 bytes).
	minMem := 8 * giB
	snapCtrl := NewSnapshotLLMController(
		func() *wire.LocalModelsSnapshot {
			return &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{
					{
						ID:                 "qwen-loaded",
						Engine:             localmodels.EngineOMLX,
						State:              "loaded",
						MemoryBytes:        2 * giB,
						MinimumMemoryBytes: &minMem,
					},
				},
			}
		},
		nil,
	).WithAuxiliaryModels(func() []LoadedModelInfo {
		return []LoadedModelInfo{
			{ID: "omlx-embed-zero", Engine: localmodels.EngineOMLX, MemoryBytes: 0, State: "loaded"},
			{ID: "omlx-embed-real", Engine: localmodels.EngineOMLX, MemoryBytes: 1200_000_000, State: "loaded"},
		}
	})
	loaded, err := snapCtrl.LoadedModels(t.Context())
	if err != nil {
		t.Fatalf("SnapshotLLMController.LoadedModels: %v", err)
	}
	byID := make(map[string]LoadedModelInfo, len(loaded))
	for _, m := range loaded {
		byID[m.ID] = m
	}
	if byID["qwen-loaded"].MemoryBytes != 8*giB {
		t.Fatalf("qwen-loaded MemoryBytes = %d, want MinimumMemoryBytes %d", byID["qwen-loaded"].MemoryBytes, 8*giB)
	}
	if byID["omlx-embed-zero"].MemoryBytes != localmodels.DefaultAuxiliaryModelFallbackBytes {
		t.Fatalf("omlx-embed-zero MemoryBytes = %d, want fallback %d", byID["omlx-embed-zero"].MemoryBytes, localmodels.DefaultAuxiliaryModelFallbackBytes)
	}
	if byID["omlx-embed-real"].MemoryBytes != 1200_000_000 {
		t.Fatalf("omlx-embed-real MemoryBytes = %d, want 1200000000", byID["omlx-embed-real"].MemoryBytes)
	}

	// 2. Unknown model size (EstimatedBytes == 0) MUST fail closed under every
	// constrained regime: Coexist, pending/admitting image gen, committed SoftYield,
	// active resident provider, competing loaded LLM, and calibrated 24 GiB budget.
	t.Run("CoexistRejectsUnknownSize", func(t *testing.T) {
		t.Parallel()
		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      giBFloat(15.5),
			PinnedBytes:          giBFloat(1.3),
		})
		t.Cleanup(arb.Close)

		lease, err := arb.Acquire(t.Context(), LeaseRequest{
			Modality:           ModalityImage,
			ModelID:            PresetZImageTurboID,
			EstimatedPeakBytes: 5 * giB,
		})
		if err != nil {
			t.Fatalf("Acquire Coexist: %v", err)
		}
		defer lease.Release()
		if lease.Strategy != StrategyCoexist {
			t.Fatalf("strategy = %s, want %s", lease.Strategy, StrategyCoexist)
		}
		if _, err := arb.AdmitLLM(t.Context(), LLMAdmissionRequest{ModelID: "mystery-llm", EstimatedBytes: 0}); !errors.Is(err, ErrMemoryArbiterInsufficientHeadroom) {
			t.Fatalf("unknown-size AdmitLLM under Coexist err = %v, want ErrMemoryArbiterInsufficientHeadroom", err)
		}
	})

	t.Run("PendingAdmittingImageGenRejectsUnknownSize", func(t *testing.T) {
		t.Parallel()
		entered := make(chan struct{})
		release := make(chan struct{})
		var once sync.Once
		ctrl := &hookLLMController{
			onLoaded: func(context.Context) ([]LoadedModelInfo, error) {
				once.Do(func() { close(entered) })
				<-release
				return nil, nil
			},
		}
		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      giBFloat(15.5),
			PinnedBytes:          giBFloat(1.3),
			LLM:                  ctrl,
		})
		t.Cleanup(arb.Close)

		acqDone := make(chan error, 1)
		go func() {
			l, err := arb.Acquire(t.Context(), LeaseRequest{
				Modality:           ModalityImage,
				ModelID:            PresetFlux2Klein4BID,
				EstimatedPeakBytes: 8 * giB,
			})
			if l != nil {
				l.Release()
			}
			acqDone <- err
		}()
		<-entered

		// While image gen is still in admitting phase, unknown-size LLM MUST fail closed.
		unblocked := make(chan error, 1)
		go func() {
			// Release ctrl right after Acquire starts waiting so AdmitLLM can inspect admitting state.
			time.Sleep(25 * time.Millisecond)
			close(release)
		}()
		go func() {
			_, err := arb.AdmitLLM(t.Context(), LLMAdmissionRequest{ModelID: "mystery-pending", EstimatedBytes: 0})
			unblocked <- err
		}()
		if err := <-unblocked; !errors.Is(err, ErrMemoryArbiterInsufficientHeadroom) {
			t.Fatalf("unknown-size AdmitLLM during admitting/active image gen err = %v, want ErrMemoryArbiterInsufficientHeadroom", err)
		}
		if err := <-acqDone; err != nil {
			t.Fatalf("Acquire failed: %v", err)
		}
	})

	t.Run("CalibratedBudgetAndActiveResidentRejectUnknownSize", func(t *testing.T) {
		t.Parallel()
		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      giBFloat(15.5),
			PinnedBytes:          giBFloat(1.3),
		})
		t.Cleanup(arb.Close)

		if _, err := arb.AdmitLLM(t.Context(), LLMAdmissionRequest{ModelID: "mystery-calibrated", EstimatedBytes: 0}); !errors.Is(err, ErrMemoryArbiterInsufficientHeadroom) {
			t.Fatalf("unknown-size AdmitLLM on calibrated 24 GiB host err = %v, want ErrMemoryArbiterInsufficientHeadroom", err)
		}

		arb.RegisterResidentProvider("onnx_test", ResidentProvider{
			Modality: ModalityONNX,
			Snapshot: func() (string, uint64, []string) {
				return ONNXModelEmbeddingID, onnxModelEstimatedBytes(ONNXModelEmbeddingID), []string{ONNXModelEmbeddingID}
			},
		})
		if _, err := arb.AdmitLLM(t.Context(), LLMAdmissionRequest{ModelID: "mystery-resident", EstimatedBytes: 0}); !errors.Is(err, ErrMemoryArbiterInsufficientHeadroom) {
			t.Fatalf("unknown-size AdmitLLM with active ONNX resident err = %v, want ErrMemoryArbiterInsufficientHeadroom", err)
		}
	})
}

type hookLLMController struct {
	mu       sync.Mutex
	models   []LoadedModelInfo
	unloaded []string
	onLoaded func(context.Context) ([]LoadedModelInfo, error)
	onUnload func(context.Context, string) error
}

func (c *hookLLMController) LoadedModels(ctx context.Context) ([]LoadedModelInfo, error) {
	if c.onLoaded != nil {
		return c.onLoaded(ctx)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]LoadedModelInfo, len(c.models))
	copy(out, c.models)
	return out, nil
}

func (c *hookLLMController) UnloadModel(ctx context.Context, id string) error {
	if c.onUnload != nil {
		return c.onUnload(ctx, id)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.unloaded = append(c.unloaded, id)
	next := c.models[:0]
	for _, m := range c.models {
		if m.ID != id {
			next = append(next, m)
		}
	}
	c.models = next
	return nil
}

func (c *hookLLMController) setModels(models []LoadedModelInfo) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.models = append([]LoadedModelInfo(nil), models...)
}

func (c *hookLLMController) unloadedIDs() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.unloaded...)
}

func TestArbiterP1_6_VersionRetriedConsistentAccountingEliminatesRaceAndDoubleCount(t *testing.T) {
	t.Parallel()

	// 1. No double-counting when model is BOTH published resident AND holds active LLMAdmission.
	llm := &hookLLMController{
		models: []LoadedModelInfo{
			{ID: "qwen-7.5g", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(7.5), State: "loaded"},
		},
	}
	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      giBFloat(15.5),
		PinnedBytes:          giBFloat(1.3),
		LLM:                  llm,
	})
	t.Cleanup(arb.Close)

	// Re-admitting the same exact model ID merges via max(resident, reserved) = 7.5 GiB (NOT 15.0 GiB!).
	adm, err := arb.AdmitLLM(t.Context(), LLMAdmissionRequest{
		ModelID:        "qwen-7.5g",
		EstimatedBytes: giBFloat(7.5),
	})
	if err != nil {
		t.Fatalf("AdmitLLM already-resident same ID failed (double-counted?): %v", err)
	}
	st := arb.Status()
	if st.LoadedLLMBytes != giBFloat(7.5) || st.ReservedLLMLoadBytes != 0 {
		adm.Release()
		t.Fatalf("double-counting detected: LoadedLLMBytes=%d ReservedLLMLoadBytes=%d", st.LoadedLLMBytes, st.ReservedLLMLoadBytes)
	}
	wantTotal := giBFloat(1.3) + giBFloat(7.5)
	if st.TotalResidentBytes != wantTotal {
		adm.Release()
		t.Fatalf("TotalResidentBytes = %d, want %d", st.TotalResidentBytes, wantTotal)
	}
	adm.Release()

	// 2. Undercounting race (15.8 GiB breach): LLM publishes & releases right during
	// Acquire's LoadedModels read. Version-retried captureConsistentSnapshot MUST
	// detect v1 != v2, retry, see the newly published 7.5 GiB LLM, and SoftYield it
	// (NEVER granting Coexist at 1.3 + 7.5 + 8.0 = 16.8 GiB > 15.5 GiB!).
	var raceArb *MemoryArbiter
	var inFlightAdm *LLMAdmission
	var publishedOnce sync.Once
	var reads atomic.Int32
	raceCtrl := &hookLLMController{}
	raceCtrl.onLoaded = func(context.Context) ([]LoadedModelInfo, error) {
		n := reads.Add(1)
		// First read inside Acquire (after waitForInFlightAdmissions is skipped or on first snapshot):
		// publish LLM into controller AND bump stateVersion by calling NotifyResidentChanged/Release
		// mid-read so v1 != v2 triggers retry!
		if n == 2 && inFlightAdm != nil {
			publishedOnce.Do(func() {
				raceCtrl.setModels([]LoadedModelInfo{
					{ID: "racing-llm", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(7.5), State: "loaded"},
				})
				raceArb.NotifyResidentChanged()
			})
			// Return stale empty slice on this read — v1 != v2 MUST discard this stale read!
			return nil, nil
		}
		raceCtrl.mu.Lock()
		defer raceCtrl.mu.Unlock()
		return append([]LoadedModelInfo(nil), raceCtrl.models...), nil
	}

	raceArb = NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      giBFloat(15.5),
		PinnedBytes:          giBFloat(1.3),
		LLM:                  raceCtrl,
	})
	t.Cleanup(raceArb.Close)

	// Start LLM admission (reads=1 sees empty controller).
	var admErr error
	inFlightAdm, admErr = raceArb.AdmitLLM(t.Context(), LLMAdmissionRequest{
		ModelID:        "racing-llm",
		EstimatedBytes: giBFloat(7.5),
	})
	if admErr != nil {
		t.Fatalf("AdmitLLM racing-llm: %v", admErr)
	}
	// Release admission right as Acquire begins waiting so Acquire proceeds to snapshot (reads=2).
	go func() {
		time.Sleep(20 * time.Millisecond)
		inFlightAdm.Release()
	}()

	lease, err := raceArb.Acquire(t.Context(), LeaseRequest{
		Modality:           ModalityImage,
		ModelID:            PresetFlux2Klein4BID,
		EstimatedPeakBytes: 8 * giB,
	})
	if err != nil {
		t.Fatalf("Acquire during version-change race: %v", err)
	}
	defer lease.Release()

	if lease.Strategy != StrategySoftYield {
		t.Fatalf("strategy = %s, want %s (stale read would have falsely Coexisted over 15.5 GiB!)", lease.Strategy, StrategySoftYield)
	}
	if unloaded := raceCtrl.unloadedIDs(); len(unloaded) != 1 || unloaded[0] != "racing-llm" {
		t.Fatalf("unloaded = %v, want [racing-llm]", unloaded)
	}
}

func TestArbiterP1_7_ONNXAdapterResidentProviderAtomicPreExecAndInFlightWait(t *testing.T) {
	t.Parallel()

	syncDir := t.TempDir()
	startedFile := filepath.Join(syncDir, "ocr_started")
	releaseFile := filepath.Join(syncDir, "ocr_release")
	stateDir, baseDir, toolsDir, modDir := setupControllableONNXEnv(t, startedFile, releaseFile)

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      giBFloat(15.5),
		PinnedBytes:          giBFloat(1.3),
		UnloadTimeout:        10 * time.Second,
	})
	t.Cleanup(arb.Close)

	adapter, err := NewONNXAdapter(ONNXConfig{
		StateDirectory:      stateDir,
		BaseDirectory:       baseDir,
		ToolsDirectory:      toolsDir,
		PythonPath:          "python3",
		ModuleDirectory:     modDir,
		Arbiter:             arb,
		GracefulStopTimeout: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewONNXAdapter: %v", err)
	}
	t.Cleanup(func() { _ = adapter.Close(context.Background()) })

	if !arb.HasResidentProviderForModality(ModalityONNX) {
		t.Fatal("ONNXAdapter was not registered as ModalityONNX ResidentProvider")
	}

	pngBytes := makeTestPNGBytes(t)
	ocrDone := make(chan error, 1)
	go func() {
		_, ocrErr := adapter.OCR(context.Background(), OCRRequest{ImageBytes: pngBytes})
		ocrDone <- ocrErr
	}()

	// Wait until request #1 is executing inside onnx_server BEFORE returning HTTP 200.
	waitForFile(t, startedFile, 10*time.Second)

	// P1-7 atomic pre-execution accounting: ONNXResidentBytes MUST already be non-zero
	// BEFORE the first request completes (never 0 bytes!).
	stBeforeComplete := arb.Status()
	if stBeforeComplete.ONNXResidentBytes < onnxModelEstimatedBytes(ONNXModelOCRID) {
		t.Fatalf("pre-completion ONNXResidentBytes = %d, want >= %d", stBeforeComplete.ONNXResidentBytes, onnxModelEstimatedBytes(ONNXModelOCRID))
	}

	// Start Wan2.1 ExclusiveLease while OCR request #1 is in flight: Evict MUST
	// wait for request #1 to finish cleanly (NOT abort it mid-flight!) before
	// granting ExclusiveLease.
	exAcquired := make(chan *Lease, 1)
	exErrCh := make(chan error, 1)
	go func() {
		l, lErr := arb.AcquireExclusive(context.Background(), LeaseRequest{
			Modality:           ModalityVideo,
			ModelID:            PresetWan21T2V13BID,
			EstimatedPeakBytes: 13 * giB,
		})
		if lErr != nil {
			exErrCh <- lErr
			return
		}
		exAcquired <- l
	}()

	select {
	case l := <-exAcquired:
		l.Release()
		t.Fatal("ExclusiveLease was granted while ONNX OCR request #1 was still in flight")
	case err := <-exErrCh:
		t.Fatalf("ExclusiveLease failed unexpectedly while waiting for ONNX drain: %v", err)
	case <-time.After(200 * time.Millisecond):
	}

	// Release OCR request #1 -> it MUST complete cleanly, then worker exits and ExclusiveLease is granted.
	if err := os.WriteFile(releaseFile, []byte("go"), 0o600); err != nil {
		t.Fatalf("write releaseFile: %v", err)
	}
	if err := <-ocrDone; err != nil {
		t.Fatalf("in-flight OCR request #1 failed during ExclusiveLease eviction: %v", err)
	}

	var exLease *Lease
	select {
	case exLease = <-exAcquired:
	case err := <-exErrCh:
		t.Fatalf("ExclusiveLease failed after OCR drained: %v", err)
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for ExclusiveLease after ONNX drain")
	}
	defer exLease.Release()

	// After eviction + reap, ONNXResidentBytes must be 0.
	if st := arb.Status(); st.ONNXResidentBytes != 0 {
		t.Fatalf("ONNXResidentBytes after ExclusiveLease eviction = %d, want 0", st.ONNXResidentBytes)
	}

	// While ExclusiveLease is active, a new ONNX OCR call and retrieval proxy call
	// MUST be rejected with structured arbiter error / HTTP 503 without spawning a worker.
	if _, err := adapter.OCR(context.Background(), OCRRequest{ImageBytes: pngBytes}); err == nil {
		t.Fatal("ONNX OCR succeeded while ExclusiveLease was active")
	} else if code, retryable, ok := localmodels.IsMemoryArbiterError(err); !ok || code != localmodels.CodeMemoryArbiterExclusiveLeaseActive || !retryable {
		t.Fatalf("ONNX OCR error during ExclusiveLease = %v (code=%q retryable=%v ok=%v)", err, code, retryable, ok)
	}
	if adapter.Running() {
		t.Fatal("ONNXAdapter spawned worker while ExclusiveLease was active")
	}

	proxyURL, proxyToken, err := adapter.StartRetrievalProxy()
	if err != nil {
		t.Fatalf("StartRetrievalProxy: %v", err)
	}
	proxyReq, _ := http.NewRequest(http.MethodPost, proxyURL+"/v1/embeddings", strings.NewReader(`{"input":["hello"]}`))
	proxyReq.Header.Set("Authorization", "Bearer "+proxyToken)
	proxyReq.Header.Set("Content-Type", "application/json")
	proxyResp, err := http.DefaultClient.Do(proxyReq)
	if err != nil {
		t.Fatalf("POST retrieval proxy: %v", err)
	}
	var proxyErrDoc struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	_ = json.NewDecoder(proxyResp.Body).Decode(&proxyErrDoc)
	_ = proxyResp.Body.Close()
	if proxyResp.StatusCode != http.StatusServiceUnavailable || proxyErrDoc.Error.Code != localmodels.CodeMemoryArbiterExclusiveLeaseActive {
		t.Fatalf("retrieval proxy during ExclusiveLease = HTTP %d (%+v), want 503 %s", proxyResp.StatusCode, proxyErrDoc, localmodels.CodeMemoryArbiterExclusiveLeaseActive)
	}
}

func TestArbiterP1_8_ONNXStoppingWorkerAccountingAndExitBarrier(t *testing.T) {
	t.Parallel()

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      giBFloat(15.5),
		PinnedBytes:          giBFloat(1.3),
		UnloadTimeout:        5 * time.Second,
	})
	t.Cleanup(arb.Close)

	adapter, err := NewONNXAdapter(ONNXConfig{
		StateDirectory: t.TempDir(),
		BaseDirectory:  t.TempDir(),
		ToolsDirectory: t.TempDir(),
		Arbiter:        arb,
	})
	if err != nil {
		t.Fatalf("NewONNXAdapter: %v", err)
	}
	t.Cleanup(func() { _ = adapter.Close(context.Background()) })

	// Inject a stopping worker whose OS process has NOT been reaped yet (exited channel still open).
	exited := make(chan struct{})
	drained := make(chan struct{})
	inst := &onnxWorkerInstance{
		exited:             exited,
		drained:            drained,
		stopping:           true,
		loadedModels:       map[string]bool{ONNXModelEmbeddingID: true, ONNXModelRerankerID: true, ONNXModelOCRID: true},
		lastRequestedModel: ONNXModelOCRID,
	}
	adapter.mu.Lock()
	adapter.stopping = map[*onnxWorkerInstance]struct{}{inst: {}}
	adapter.mu.Unlock()
	arb.NotifyResidentChanged()

	wantONNX := onnxModelEstimatedBytes(ONNXModelEmbeddingID) + onnxModelEstimatedBytes(ONNXModelRerankerID) + onnxModelEstimatedBytes(ONNXModelOCRID)
	if got := adapter.ResidentMemoryBreakdown().TotalBytes; got != wantONNX {
		t.Fatalf("stopping worker ResidentMemoryBreakdown = %d, want %d", got, wantONNX)
	}
	if st := arb.Status(); st.ONNXResidentBytes != wantONNX {
		t.Fatalf("stopping worker arbiter ONNXResidentBytes = %d, want %d", st.ONNXResidentBytes, wantONNX)
	}

	// Evict MUST block on the exit barrier until the OS process reaper closes exited!
	evictDone := make(chan error, 1)
	go func() {
		evictDone <- adapter.Evict(context.Background())
	}()

	select {
	case evErr := <-evictDone:
		t.Fatalf("Evict returned early (%v) before stopping worker exited", evErr)
	case <-time.After(120 * time.Millisecond):
	}

	// While stopping worker is still unreaped, a competing LLM that relies on ONNX
	// memory being gone (e.g. 13.5 GiB LLM: 1.3 pinned + ~1.9 ONNX + 13.5 = 16.7 > 15.5)
	// cannot falsely see 0 bytes!
	admCtx, admCancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	_, admErr := arb.AdmitLLM(admCtx, LLMAdmissionRequest{
		ModelID:               "heavy-13.5g",
		EstimatedBytes:        giBFloat(13.5),
		DisallowResidentEvict: true,
	})
	admCancel()
	if !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
		t.Fatalf("AdmitLLM while stopping worker unreaped err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
	}

	// Simulate OS process exit + reaper cleanup.
	adapter.mu.Lock()
	delete(adapter.stopping, inst)
	adapter.mu.Unlock()
	close(exited)
	inst.closeDrained()
	arb.NotifyResidentChanged()

	select {
	case evErr := <-evictDone:
		if evErr != nil {
			t.Fatalf("Evict after worker reaped failed: %v", evErr)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Evict did not unblock after stopping worker exited")
	}

	if st := arb.Status(); st.ONNXResidentBytes != 0 {
		t.Fatalf("ONNXResidentBytes after reap = %d, want 0", st.ONNXResidentBytes)
	}
	// Now the 13.5 GiB LLM fits cleanly (1.3 + 13.5 = 14.8 <= 15.5).
	adm, err := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
		ModelID:        "heavy-13.5g",
		EstimatedBytes: giBFloat(13.5),
	})
	if err != nil {
		t.Fatalf("AdmitLLM after stopping worker reaped failed: %v", err)
	}
	adm.Release()
}

func TestArbiterP2_1_StrictCaseSensitiveModelIDKeys(t *testing.T) {
	t.Parallel()

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      giBFloat(15.5),
		PinnedBytes:          giBFloat(1.3),
	})
	t.Cleanup(arb.Close)

	// "Beta" (6 GiB) and "beta" (6 GiB) are distinct case-sensitive IDs -> 1.3 + 6 + 6 = 13.3 GiB.
	admUpper, err := arb.AdmitLLM(t.Context(), LLMAdmissionRequest{
		ModelID:        "Beta",
		EstimatedBytes: 6 * giB,
	})
	if err != nil {
		t.Fatalf("AdmitLLM(Beta): %v", err)
	}
	defer admUpper.Release()

	admLower, err := arb.AdmitLLM(t.Context(), LLMAdmissionRequest{
		ModelID:        "beta",
		EstimatedBytes: 6 * giB,
	})
	if err != nil {
		t.Fatalf("AdmitLLM(beta): %v", err)
	}
	defer admLower.Release()

	st := arb.Status()
	if st.ActiveLLMLoads != 2 || st.ReservedLLMLoadBytes != 12*giB {
		t.Fatalf("case-sensitive reservations folded: ActiveLLMLoads=%d ReservedLLMLoadBytes=%d (want 2, %d)",
			st.ActiveLLMLoads, st.ReservedLLMLoadBytes, 12*giB)
	}

	// Adding 3 GiB "Gamma" would reach 1.3 + 12 + 3 = 16.3 GiB > 15.5 GiB -> MUST be rejected!
	// If "Beta" and "beta" had been case-folded to 6 GiB, this would falsely succeed at 10.3 GiB.
	if _, err := arb.AdmitLLM(t.Context(), LLMAdmissionRequest{
		ModelID:        "Gamma",
		EstimatedBytes: 3 * giB,
	}); !errors.Is(err, ErrMemoryArbiterInsufficientHeadroom) {
		t.Fatalf("AdmitLLM(Gamma) err = %v, want ErrMemoryArbiterInsufficientHeadroom", err)
	}
}

func TestArbiterP2_2_AtomicEvictionAuthorityAndAudioWorkerGenBusyValidation(t *testing.T) {
	t.Parallel()

	// Part A: MemoryArbiter atomic eviction authority serializes concurrent resident evictions.
	var evictInFlight atomic.Int32
	var maxConcurrentEvict atomic.Int32
	var residentAlive atomic.Bool
	residentAlive.Store(true)

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      giBFloat(15.5),
		PinnedBytes:          giBFloat(1.3),
	})
	t.Cleanup(arb.Close)

	arb.RegisterResidentProvider("evictable_onnx", ResidentProvider{
		Modality: ModalityONNX,
		Snapshot: func() (string, uint64, []string) {
			if !residentAlive.Load() {
				return "", 0, nil
			}
			return ONNXModelEmbeddingID, 4 * giB, []string{ONNXModelEmbeddingID}
		},
		Evict: func(context.Context) error {
			cur := evictInFlight.Add(1)
			for {
				prev := maxConcurrentEvict.Load()
				if cur <= prev || maxConcurrentEvict.CompareAndSwap(prev, cur) {
					break
				}
			}
			time.Sleep(40 * time.Millisecond)
			residentAlive.Store(false)
			evictInFlight.Add(-1)
			return nil
		},
	})

	var wg sync.WaitGroup
	errs := make(chan error, 4)
	for i := range 4 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			// Each wants 11 GiB (fits after 4 GiB ONNX is evicted: 1.3 + 11 = 12.3 <= 15.5).
			adm, err := arb.AdmitLLM(t.Context(), LLMAdmissionRequest{
				ModelID:        fmt.Sprintf("concurrent-llm-%d", idx),
				EstimatedBytes: 11 * giB,
			})
			if err == nil && adm != nil {
				adm.Release()
			}
			errs <- err
		}(i)
	}
	wg.Wait()
	close(errs)
	if maxConcurrentEvict.Load() > 1 {
		t.Fatalf("concurrent resident Evict overlap detected: maxConcurrentEvict = %d, want <= 1", maxConcurrentEvict.Load())
	}

	// Part B: AudioProvider atomic worker generation & busy/active-count validation
	// under concurrent acquireWorkerUse vs UnloadModel / UnloadEngine / ReloadHardwareAccel.
	stateDir := t.TempDir()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()

	var spawnSeq atomic.Uint64
	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: stateDir,
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		HTTPClient:     srv.Client(),
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			spawnSeq.Add(1)
			return &managedAudioWorker{
				engine:       engine,
				baseURL:      srv.URL,
				bearerToken:  "tok-p2-2-gen",
				useGPU:       useGPU,
				loadedModels: map[string]bool{},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	t.Cleanup(func() { _ = prov.Close(context.Background()) })

	entry, ok := lookupAudioCatalog(ModelIDKokoroV11)
	if !ok {
		t.Fatal("missing catalog entry for ModelIDKokoroV11")
	}

	// Acquire use atomically -> inFlightTotal is already >= 1 before unlock!
	w1, fresh1, err := prov.acquireWorkerUse(t.Context(), entry)
	if err != nil || w1 == nil {
		t.Fatalf("acquireWorkerUse #1 failed: w=%v err=%v", w1, err)
	}
	prov.mu.Lock()
	inFlight1 := w1.inFlightTotal
	gen1 := w1.gen
	prov.mu.Unlock()
	if inFlight1 != 1 || gen1 == 0 {
		t.Fatalf("after acquireWorkerUse: inFlightTotal=%d gen=%d, want 1 and >0", inFlight1, gen1)
	}

	// Trigger unloadEngineWithWait concurrently while w1 is busy: it MUST wait for
	// w1's endWorkerUse rather than stopping w1 while inFlightTotal > 0!
	unloadDone := make(chan error, 1)
	go func() {
		unloadDone <- prov.unloadEngineWithWait(t.Context(), EngineSherpaONNX)
	}()

	select {
	case uErr := <-unloadDone:
		t.Fatalf("unloadEngineWithWait returned early (%v) while worker was busy in-flight", uErr)
	case <-time.After(100 * time.Millisecond):
	}

	// Meanwhile a new caller acquires a fresh worker generation (w2) with gen2 > gen1.
	w2, fresh2, err := prov.acquireWorkerUse(t.Context(), entry)
	if err != nil || w2 == nil {
		t.Fatalf("acquireWorkerUse #2 during drain failed: w=%v err=%v", w2, err)
	}
	prov.mu.Lock()
	gen2 := w2.gen
	prov.mu.Unlock()
	if w2 == w1 || gen2 <= gen1 {
		t.Fatalf("expected fresh replacement worker gen > %d, got same=%v gen2=%d", gen1, w2 == w1, gen2)
	}

	// Finish w1 -> unloadEngineWithWait unblocks, and w2 remains active & untouched!
	opOK1 := true
	prov.endWorkerUse(w1, entry.ID, &opOK1, fresh1)
	select {
	case uErr := <-unloadDone:
		if uErr != nil {
			t.Fatalf("unloadEngineWithWait failed: %v", uErr)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("unloadEngineWithWait did not finish after w1 released")
	}

	prov.mu.Lock()
	curActive := prov.workers[EngineSherpaONNX]
	prov.mu.Unlock()
	if curActive != w2 {
		t.Fatalf("stale w1 cleanup disturbed fresh worker w2: active=%p want=%p", curActive, w2)
	}
	opOK2 := true
	prov.endWorkerUse(w2, entry.ID, &opOK2, fresh2)
}

func TestArbiterP2_3_SingleGenerationStatusAndTotalResidentBytes(t *testing.T) {
	t.Parallel()

	llm := &hookLLMController{
		models: []LoadedModelInfo{
			{ID: "llm-a", Engine: localmodels.EngineOMLX, MemoryBytes: 4 * giB, State: "loaded"},
		},
	}
	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      giBFloat(15.5),
		PinnedBytes:          1 * giB,
		LLM:                  llm,
	})
	t.Cleanup(arb.Close)

	arb.RegisterResidentProvider(ONNXResidentProviderName, ResidentProvider{
		Modality: ModalityONNX,
		Snapshot: func() (string, uint64, []string) {
			return ONNXEngineID, 1_200_000_000, []string{ONNXModelEmbeddingID, ONNXModelOCRID}
		},
	})
	arb.RegisterResidentProvider("audio_provider_mlx", ResidentProvider{
		Modality: ModalityAudio,
		Snapshot: func() (string, uint64, []string) {
			return ModelIDQwen3ASR8Bit, 2_000_000_000, []string{ModelIDQwen3ASR8Bit}
		},
	})

	st1 := arb.Status()
	want1 := ComputeArbiterTotalResidentBytes(st1, 0)
	if st1.LoadedLLMBytes != 4*giB || st1.ONNXResidentBytes != 1_200_000_000 || st1.AudioResidentBytes != 2_000_000_000 || st1.TotalResidentBytes != want1 {
		t.Fatalf("st1 inconsistent: %+v (want TotalResidentBytes=%d)", st1, want1)
	}

	// Mutate live LLM state out-of-band without calling Acquire -> Status() MUST
	// immediately reflect fresh live totals from a single snapshot generation.
	llm.setModels([]LoadedModelInfo{
		{ID: "llm-a", Engine: localmodels.EngineOMLX, MemoryBytes: 4 * giB, State: "loaded"},
		{ID: "llm-b", Engine: localmodels.EngineOMLX, MemoryBytes: 3 * giB, State: "loaded"},
	})
	st2 := arb.Status()
	want2 := ComputeArbiterTotalResidentBytes(st2, 0)
	if st2.LoadedLLMBytes != 7*giB || st2.TotalResidentBytes != want2 {
		t.Fatalf("st2 stale after live LLM load: %+v (want LoadedLLMBytes=%d TotalResidentBytes=%d)", st2, 7*giB, want2)
	}
}

func TestArbiterP2_4_PanicSafeCleanupAcrossArbiterAndCallbacks(t *testing.T) {
	t.Parallel()

	expectPanic := func(name string, fn func()) {
		t.Helper()
		panicked := false
		func() {
			defer func() {
				if recover() != nil {
					panicked = true
				}
			}()
			fn()
		}()
		if !panicked {
			t.Fatalf("%s did not panic as simulated", name)
		}
	}

	var failMode atomic.Int32 // 1=LoadedModels panic, 2=UnloadModel panic, 3=Evict panic, 4=OnEvent panic
	llm := &hookLLMController{
		models: []LoadedModelInfo{
			{ID: "chat-10g", Engine: localmodels.EngineOMLX, MemoryBytes: 10 * giB, State: "loaded"},
		},
	}
	llm.onLoaded = func(context.Context) ([]LoadedModelInfo, error) {
		if failMode.Load() == 1 {
			panic("simulated LoadedModels panic")
		}
		llm.mu.Lock()
		defer llm.mu.Unlock()
		return append([]LoadedModelInfo(nil), llm.models...), nil
	}
	llm.onUnload = func(_ context.Context, id string) error {
		if failMode.Load() == 2 {
			panic("simulated UnloadModel panic")
		}
		llm.mu.Lock()
		defer llm.mu.Unlock()
		next := llm.models[:0]
		for _, m := range llm.models {
			if m.ID != id {
				next = append(next, m)
			}
		}
		llm.models = next
		return nil
	}

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      giBFloat(15.5),
		PinnedBytes:          giBFloat(1.3),
		LLM:                  llm,
		OnEvent: func(ArbiterEvent) {
			if failMode.Load() == 4 {
				panic("simulated OnEvent panic")
			}
		},
	})
	t.Cleanup(arb.Close)

	arb.RegisterResidentProvider("panic_onnx", ResidentProvider{
		Modality: ModalityONNX,
		Snapshot: func() (string, uint64, []string) {
			if failMode.Load() == 3 {
				return ONNXEngineID, 2 * giB, []string{ONNXModelOCRID}
			}
			return "", 0, nil
		},
		Evict: func(context.Context) error {
			if failMode.Load() == 3 {
				panic("simulated Evict panic")
			}
			return nil
		},
	})

	req := LeaseRequest{Modality: ModalityImage, ModelID: PresetFlux2Klein4BID, EstimatedPeakBytes: 8 * giB}

	// 1. Panic in LoadedModels.
	failMode.Store(1)
	expectPanic("LoadedModels", func() { _, _ = arb.Acquire(t.Context(), req) })

	// 2. Panic in UnloadModel.
	failMode.Store(2)
	expectPanic("UnloadModel", func() { _, _ = arb.Acquire(t.Context(), req) })

	// 3. Panic in ResidentProvider.Evict.
	failMode.Store(3)
	expectPanic("ResidentProvider.Evict", func() { _, _ = arb.Acquire(t.Context(), req) })

	// 4. Panic in OnEvent callback (after commit -> defer MUST roll back lease!).
	failMode.Store(4)
	expectPanic("OnEvent", func() { _, _ = arb.Acquire(t.Context(), req) })

	// Verify ZERO leaked slots, leases, admitting flags, or evicting flags!
	failMode.Store(0)
	st := arb.Status()
	if st.ActiveLeases != 0 || st.ExclusiveActive || st.ActiveLLMLoads != 0 {
		t.Fatalf("leaked arbiter state after panics: %+v", st)
	}
	lease, err := arb.Acquire(t.Context(), req)
	if err != nil {
		t.Fatalf("subsequent Acquire wedged after panics: %v", err)
	}
	lease.Release()
	adm, err := arb.AdmitLLM(t.Context(), LLMAdmissionRequest{ModelID: "post-panic-llm", EstimatedBytes: 4 * giB})
	if err != nil {
		t.Fatalf("subsequent AdmitLLM wedged after panics: %v", err)
	}
	adm.Release()
}

func TestArbiterPeakBudgetConcurrentMultimodalInvariant(t *testing.T) {
	t.Parallel()

	const (
		safeBudget  = 15*giB + 512*(1<<20) // 15.5 GiB
		pinnedBytes = 1*giB + 307*(1<<20)  // ~1.3 GiB
		wanPeak     = 13*giB + 512*(1<<20) // 13.5 GiB ExclusiveLease
		mfluxPeak   = 7*giB + 512*(1<<20)  // 7.5 GiB SoftYield / Coexist
		onnxBytes   = 1*giB + 920*(1<<20)  // ~1.9 GiB ONNX OCR/ASR
	)

	type trackedSystem struct {
		mu              sync.Mutex
		loadedLLMs      map[string]uint64
		onnxResident    uint64
		onnxInFlight    int
		onnxDrainedCond *sync.Cond
		mediaActive     uint64
		exclusiveActive bool
		peakObserved    uint64
		breaches        int
		exclusiveViol   int
	}
	sys := &trackedSystem{
		loadedLLMs: make(map[string]uint64),
	}
	sys.onnxDrainedCond = sync.NewCond(&sys.mu)

	checkInvariantLocked := func() {
		var llmSum uint64
		for _, b := range sys.loadedLLMs {
			llmSum += b
		}
		total := pinnedBytes + llmSum + sys.onnxResident + sys.mediaActive
		if total > sys.peakObserved {
			sys.peakObserved = total
		}
		if total > safeBudget {
			sys.breaches++
		}
		if sys.exclusiveActive && (llmSum > 0 || sys.onnxResident > 0) {
			sys.exclusiveViol++
		}
	}

	ctrl := &hookLLMController{}
	ctrl.onLoaded = func(context.Context) ([]LoadedModelInfo, error) {
		sys.mu.Lock()
		defer sys.mu.Unlock()
		out := make([]LoadedModelInfo, 0, len(sys.loadedLLMs))
		for id, b := range sys.loadedLLMs {
			out = append(out, LoadedModelInfo{
				ID:          id,
				Engine:      localmodels.EngineOMLX,
				MemoryBytes: b,
				State:       "loaded",
			})
		}
		return out, nil
	}
	ctrl.onUnload = func(_ context.Context, id string) error {
		sys.mu.Lock()
		delete(sys.loadedLLMs, id)
		checkInvariantLocked()
		sys.mu.Unlock()
		return nil
	}

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      safeBudget,
		PinnedBytes:          pinnedBytes,
		LLM:                  ctrl,
		UnloadTimeout:        5 * time.Second,
	})
	t.Cleanup(arb.Close)

	arb.RegisterResidentProvider(ONNXResidentProviderName, ResidentProvider{
		Modality: ModalityONNX,
		Snapshot: func() (string, uint64, []string) {
			sys.mu.Lock()
			defer sys.mu.Unlock()
			if sys.onnxResident == 0 {
				return "", 0, nil
			}
			return ONNXEngineID, sys.onnxResident, []string{ONNXModelOCRID, ONNXModelEmbeddingID}
		},
		Evict: func(ctx context.Context) error {
			sys.mu.Lock()
			for sys.onnxInFlight > 0 {
				sys.mu.Unlock()
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(1 * time.Millisecond):
				}
				sys.mu.Lock()
			}
			sys.onnxResident = 0
			checkInvariantLocked()
			sys.mu.Unlock()
			arb.NotifyResidentChanged()
			return nil
		},
	})

	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()

	var (
		llmSuccess   atomic.Int32
		wanSuccess   atomic.Int32
		mfluxSuccess atomic.Int32
		onnxSuccess  atomic.Int32
		wg           sync.WaitGroup
	)

	llmCatalog := []struct {
		id    string
		bytes uint64
	}{
		{"qwen-6g", 6 * giB},
		{"llama-4g", 4 * giB},
		{"embed-750m", 750_000_000},
	}

	// 4 concurrent chat LLM workers.
	for worker := range 4 {
		wg.Add(1)
		go func(seed uint64) {
			defer wg.Done()
			rng := rand.New(rand.NewPCG(seed+1, seed+101))
			for range 20 {
				entry := llmCatalog[rng.IntN(len(llmCatalog))]
				adm, err := arb.AdmitLLM(ctx, LLMAdmissionRequest{
					ModelID:        entry.id,
					EstimatedBytes: entry.bytes,
				})
				if err != nil {
					time.Sleep(time.Duration(rng.IntN(4)+1) * time.Millisecond)
					continue
				}
				// Publish loaded model while holding task-bound admission, then release admission.
				sys.mu.Lock()
				sys.loadedLLMs[entry.id] = entry.bytes
				checkInvariantLocked()
				sys.mu.Unlock()
				adm.Release()

				// Simulate brief inference guarded by execution rights.
				_ = arb.AllowModelExecution(entry.id, false)
				llmSuccess.Add(1)
				time.Sleep(time.Duration(rng.IntN(3)+1) * time.Millisecond)
			}
		}(uint64(worker))
	}

	// 2 concurrent Wan2.1 ExclusiveLease workers.
	for worker := range 2 {
		wg.Add(1)
		go func(seed uint64) {
			defer wg.Done()
			rng := rand.New(rand.NewPCG(seed+21, seed+201))
			for range 8 {
				lease, err := arb.AcquireExclusive(ctx, LeaseRequest{
					Modality:           ModalityVideo,
					ModelID:            PresetWan21T2V13BID,
					EstimatedPeakBytes: wanPeak,
				})
				if err != nil {
					time.Sleep(2 * time.Millisecond)
					continue
				}
				sys.mu.Lock()
				sys.mediaActive = wanPeak
				sys.exclusiveActive = true
				checkInvariantLocked()
				sys.mu.Unlock()

				time.Sleep(time.Duration(rng.IntN(4)+2) * time.Millisecond)

				sys.mu.Lock()
				sys.mediaActive = 0
				sys.exclusiveActive = false
				sys.mu.Unlock()
				lease.Release()
				wanSuccess.Add(1)
			}
		}(uint64(worker))
	}

	// 2 concurrent mflux SoftYield / Coexist workers.
	for worker := range 2 {
		wg.Add(1)
		go func(seed uint64) {
			defer wg.Done()
			rng := rand.New(rand.NewPCG(seed+41, seed+301))
			for range 12 {
				lease, err := arb.Acquire(ctx, LeaseRequest{
					Modality:           ModalityImage,
					ModelID:            PresetFlux2Klein4BID,
					EstimatedPeakBytes: mfluxPeak,
				})
				if err != nil {
					time.Sleep(2 * time.Millisecond)
					continue
				}
				sys.mu.Lock()
				sys.mediaActive = mfluxPeak
				checkInvariantLocked()
				sys.mu.Unlock()

				time.Sleep(time.Duration(rng.IntN(4)+1) * time.Millisecond)

				sys.mu.Lock()
				sys.mediaActive = 0
				sys.mu.Unlock()
				lease.Release()
				mfluxSuccess.Add(1)
			}
		}(uint64(worker))
	}

	// 2 concurrent ONNX OCR/ASR workers using AdmitResident before activating resident bytes.
	for worker := range 2 {
		wg.Add(1)
		go func(seed uint64) {
			defer wg.Done()
			rng := rand.New(rand.NewPCG(seed+61, seed+401))
			for range 15 {
				sys.mu.Lock()
				delta := uint64(0)
				if sys.onnxResident == 0 {
					delta = onnxBytes
				}
				sys.mu.Unlock()

				adm, err := arb.AdmitResident(ctx, ResidentAdmissionRequest{
					ProviderName:     ONNXResidentProviderName,
					Modality:         ModalityONNX,
					ModelID:          ONNXModelOCRID,
					IncrementalBytes: delta,
				})
				if err != nil {
					time.Sleep(2 * time.Millisecond)
					continue
				}
				sys.mu.Lock()
				// If resident was evicted between our pre-check and AdmitResident while
				// delta was 0, skip this attempt rather than allocating unreserved bytes.
				if sys.onnxResident == 0 && delta == 0 {
					sys.mu.Unlock()
					adm.Release()
					continue
				}
				sys.onnxResident = onnxBytes
				sys.onnxInFlight++
				checkInvariantLocked()
				sys.mu.Unlock()
				adm.Release()

				time.Sleep(time.Duration(rng.IntN(3)+1) * time.Millisecond)

				sys.mu.Lock()
				sys.onnxInFlight--
				sys.mu.Unlock()
				onnxSuccess.Add(1)
			}
		}(uint64(worker))
	}

	wg.Wait()

	sys.mu.Lock()
	breaches := sys.breaches
	exclViol := sys.exclusiveViol
	peak := sys.peakObserved
	sys.mu.Unlock()

	if breaches != 0 || exclViol != 0 {
		t.Fatalf("peak-budget invariant breached! breaches=%d exclusiveViolations=%d peak=%d safeBudget=%d",
			breaches, exclViol, peak, safeBudget)
	}
	if llmSuccess.Load() == 0 || wanSuccess.Load() == 0 || mfluxSuccess.Load() == 0 || onnxSuccess.Load() == 0 {
		t.Fatalf("expected all 4 workload classes to make progress: llm=%d wan=%d mflux=%d onnx=%d",
			llmSuccess.Load(), wanSuccess.Load(), mfluxSuccess.Load(), onnxSuccess.Load())
	}

	st := arb.Status()
	if st.ActiveLeases != 0 || st.ExclusiveActive || st.ActiveLLMLoads != 0 || st.QueuedWaiters != 0 {
		t.Fatalf("leaked arbiter state after stress run: %+v", st)
	}
}
