package multimodal

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"math/big"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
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
			// Return stale empty slice on this read -- v1 != v2 MUST discard this stale read!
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

func TestP1_1_ONNXAdapterAttachArbiterNoLockInversionStress(t *testing.T) {
	stateDir, baseDir, toolsDir, modDir := setupControllableONNXEnv(t, "", "")
	arb1 := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      giBFloat(15.5),
		PinnedBytes:          giBFloat(1.3),
		UnloadTimeout:        5 * time.Second,
	})
	t.Cleanup(arb1.Close)
	arb2 := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      giBFloat(15.5),
		PinnedBytes:          giBFloat(1.3),
		UnloadTimeout:        5 * time.Second,
	})
	t.Cleanup(arb2.Close)

	adapter, err := NewONNXAdapter(ONNXConfig{
		StateDirectory:  stateDir,
		BaseDirectory:   baseDir,
		ToolsDirectory:  toolsDir,
		PythonPath:      "python3",
		ModuleDirectory: modDir,
		Arbiter:         arb1,
		IdleTTL:         time.Minute,
	})
	if err != nil {
		t.Fatalf("NewONNXAdapter: %v", err)
	}

	pngBytes := makeTestPNGBytes(t)
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	var succeeded atomic.Int32
	var churnActive atomic.Int32
	churnActive.Store(2)
	done := make(chan struct{})
	go func() {
		defer close(done)
		// Exercise live OCR worker startups/requests concurrently across both
		// AttachArbiter churn and Evict/Status cycles, continuing until churn
		// completes and at least one live OCR execution succeeds.
		var wg sync.WaitGroup
		// Goroutine 1: Rapidly alternate AttachArbiter(arb1/arb2/nil).
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer churnActive.Add(-1)
			for i := range 80 {
				switch i % 3 {
				case 0:
					adapter.AttachArbiter(arb1)
				case 1:
					adapter.AttachArbiter(arb2)
				default:
					adapter.AttachArbiter(nil)
				}
				time.Sleep(time.Millisecond)
			}
		}()
		// Goroutine 2: Repeated OCR requests (startServerLocked + acquireServerForModel).
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 12 && (churnActive.Load() > 0 || succeeded.Load() == 0); i++ {
				if _, ocrErr := adapter.OCR(ctx, OCRRequest{ImageBytes: pngBytes}); ocrErr == nil {
					succeeded.Add(1)
				}
			}
		}()
		// Goroutine 3: Repeated Evict + Status probes (paced so OCR workers can complete calls).
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer churnActive.Add(-1)
			for i := range 4 {
				if i == 0 {
					time.Sleep(50 * time.Millisecond)
				} else {
					time.Sleep(15 * time.Millisecond)
				}
				_ = adapter.Evict(ctx)
				_ = arb1.Status()
				_ = arb2.Status()
				_ = adapter.Arbiter()
			}
		}()
		wg.Wait()

		// Concurrent Close + AttachArbiter race: must not deadlock or leave dangling registration.
		var closeWG sync.WaitGroup
		closeWG.Add(2)
		go func() {
			defer closeWG.Done()
			_ = adapter.Close(ctx)
		}()
		go func() {
			defer closeWG.Done()
			for range 30 {
				adapter.AttachArbiter(arb1)
				adapter.AttachArbiter(arb2)
			}
		}()
		closeWG.Wait()
	}()

	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal("deadlock detected between ONNXAdapter.mu and arbiterMu during concurrent AttachArbiter/OCR/Evict/Close")
	}

	if succeeded.Load() == 0 {
		t.Fatal("expected at least one live OCR call to succeed during concurrent AttachArbiter/Evict stress")
	}

	if got := adapter.Arbiter(); got != nil {
		t.Fatalf("adapter.Arbiter() after Close = %v, want nil", got)
	}
	if st1 := arb1.Status(); st1.ONNXResidentBytes != 0 {
		t.Fatalf("arb1 ONNXResidentBytes after Close = %d, want 0", st1.ONNXResidentBytes)
	}
	if st2 := arb2.Status(); st2.ONNXResidentBytes != 0 {
		t.Fatalf("arb2 ONNXResidentBytes after Close = %d, want 0", st2.ONNXResidentBytes)
	}
}

func TestP2_2_ONNXAdapterCloseRetainsResidentProviderUntilProcessReap(t *testing.T) {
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

	// Inject a live worker whose OS process exit channel remains open until we
	// simulate process reap, proving Close does NOT detach ResidentProvider early.
	exited := make(chan struct{})
	drained := make(chan struct{})
	inst := &onnxWorkerInstance{
		exited:             exited,
		drained:            drained,
		serverURL:          "http://127.0.0.1:19876",
		serverToken:        "tok-p2-2",
		loadedModels:       map[string]bool{ONNXModelEmbeddingID: true, ONNXModelRerankerID: true, ONNXModelOCRID: true},
		lastRequestedModel: ONNXModelOCRID,
	}
	adapter.mu.Lock()
	adapter.activeInst = inst
	adapter.serverURL = inst.serverURL
	adapter.serverToken = inst.serverToken
	adapter.loadedModels = map[string]bool{ONNXModelEmbeddingID: true, ONNXModelRerankerID: true, ONNXModelOCRID: true}
	adapter.mu.Unlock()
	arb.NotifyResidentChanged()

	wantONNX := onnxModelEstimatedBytes(ONNXModelEmbeddingID) + onnxModelEstimatedBytes(ONNXModelRerankerID) + onnxModelEstimatedBytes(ONNXModelOCRID)

	// Start Close with a short timeout context so Close returns early while the
	// worker process is still stopping/unreaped.
	shortCtx, shortCancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
	closeErr := adapter.Close(shortCtx)
	shortCancel()
	if !errors.Is(closeErr, context.DeadlineExceeded) {
		t.Fatalf("Close(shortCtx) err = %v, want context.DeadlineExceeded while worker unreaped", closeErr)
	}

	// 1. New requests MUST be blocked immediately on closed.
	if _, ocrErr := adapter.OCR(context.Background(), OCRRequest{ImageBytes: makeTestPNGBytes(t)}); ocrErr == nil {
		t.Fatal("OCR succeeded after Close began")
	}

	// 2. Concurrent AttachArbiter(nil) or a second Close must NOT detach early before reap.
	adapter.AttachArbiter(nil)
	shortCtx2, shortCancel2 := context.WithTimeout(context.Background(), 30*time.Millisecond)
	_ = adapter.Close(shortCtx2)
	shortCancel2()

	// 3. MemoryArbiter MUST still see the full stopping ONNX footprint (NOT 0 B!).
	if st := arb.Status(); st.ONNXResidentBytes != wantONNX {
		t.Fatalf("ONNXResidentBytes before OS process reap = %d, want %d", st.ONNXResidentBytes, wantONNX)
	}
	admCtx, admCancel := context.WithTimeout(context.Background(), 80*time.Millisecond)
	_, admErr := arb.AdmitLLM(admCtx, LLMAdmissionRequest{
		ModelID:               "heavy-llm-during-close",
		EstimatedBytes:        giBFloat(13.5),
		DisallowResidentEvict: true,
	})
	admCancel()
	if !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
		t.Fatalf("AdmitLLM while closing ONNX worker unreaped err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
	}

	// 4. Simulate OS process exit & reaper cleanup.
	adapter.mu.Lock()
	delete(adapter.stopping, inst)
	adapter.mu.Unlock()
	close(exited)
	inst.closeDrained()

	// Second Close now waits on workersDone and confirms detach completed cleanly.
	waitCtx, waitCancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer waitCancel()
	if err := adapter.Close(waitCtx); err != nil {
		t.Fatalf("Close after OS reap failed: %v", err)
	}
	if got := adapter.Arbiter(); got != nil {
		t.Fatalf("adapter.Arbiter() after OS reap = %v, want nil", got)
	}
	if st := arb.Status(); st.ONNXResidentBytes != 0 {
		t.Fatalf("ONNXResidentBytes after OS reap = %d, want 0", st.ONNXResidentBytes)
	}
	adm, err := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
		ModelID:        "heavy-llm-after-close",
		EstimatedBytes: giBFloat(13.5),
	})
	if err != nil {
		t.Fatalf("AdmitLLM after ONNX reap failed: %v", err)
	}
	adm.Release()
}

func TestP1_3_SherpaAudioGatedByMemoryArbiterExclusiveLeaseAndHeadroom(t *testing.T) {
	t.Parallel()

	wavFixture := make([]byte, 64)
	copy(wavFixture[:4], "RIFF")
	copy(wavFixture[8:12], "WAVE")
	wavB64 := base64.StdEncoding.EncodeToString(wavFixture)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/load":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"effective_device":"cpu"}`))
		case r.URL.Path == "/v1/asr/transcribe":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"text":"hello sherpa","language":"en","duration_ms":250,"effective_device":"cpu"}`))
		case r.URL.Path == "/v1/tts/synthesize":
			w.Header().Set("Content-Type", "audio/wav")
			w.Header().Set("X-Audio-Sample-Rate", "24000")
			w.Header().Set("X-Audio-Duration-Ms", "200")
			w.Header().Set("X-Effective-Device", "cpu")
			_, _ = w.Write(wavFixture)
		default:
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		}
	}))
	defer srv.Close()

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      giBFloat(15.5),
		PinnedBytes:          giBFloat(1.3),
		UnloadTimeout:        5 * time.Second,
	})
	t.Cleanup(arb.Close)

	var spawnCount atomic.Int32
	var exclusiveActive atomic.Bool
	var spawnDuringExclusive atomic.Int32

	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		Arbiter:        arb,
		HTTPClient:     srv.Client(),
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			if exclusiveActive.Load() {
				spawnDuringExclusive.Add(1)
			}
			spawnCount.Add(1)
			return &managedAudioWorker{
				engine:       engine,
				baseURL:      srv.URL,
				bearerToken:  "tok-sherpa-p1-3",
				useGPU:       useGPU,
				loadedModels: map[string]bool{},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	t.Cleanup(func() { _ = prov.Close(context.Background()) })

	// 1. Active Wan2.1 ExclusiveLease MUST block Sherpa load, ASR, TTS batch, and TTS stream!
	exLease, err := arb.AcquireExclusive(context.Background(), LeaseRequest{
		Modality:           ModalityVideo,
		ModelID:            PresetWan21T2V13BID,
		EstimatedPeakBytes: 13 * giB,
	})
	if err != nil {
		t.Fatalf("AcquireExclusive: %v", err)
	}
	exclusiveActive.Store(true)

	refusal, answered := prov.ActSpeech(context.Background(), localmodels.SpeechAction{
		Name:  localmodels.SpeechActionLoad,
		Model: ModelIDFunASRNano,
	}, time.Now().Add(5*time.Second))
	if !answered || refusal == nil || refusal.Code != "MEMORY_INSUFFICIENT" {
		exLease.Release()
		t.Fatalf("Sherpa ActSpeech(Load) during ExclusiveLease = (%v, %+v), want MEMORY_INSUFFICIENT refusal", answered, refusal)
	}
	if strings.Contains(refusal.Detail, PresetWan21T2V13BID) {
		exLease.Release()
		t.Fatalf("Sherpa refusal detail leaked internal model ID: %q", refusal.Detail)
	}

	_, trErr := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDFunASRNano,
		AudioWavBase64: wavB64,
	})
	var spErr *localmodels.SpeechTranscribeError
	if !errors.As(trErr, &spErr) || spErr.Code != localmodels.CodeMemoryArbiterExclusiveLeaseActive || !spErr.Retryable {
		exLease.Release()
		t.Fatalf("Sherpa Transcribe during ExclusiveLease err = %v (spErr=%+v), want retryable %s", trErr, spErr, localmodels.CodeMemoryArbiterExclusiveLeaseActive)
	}
	if strings.Contains(spErr.Message, PresetWan21T2V13BID) || strings.Contains(spErr.Message, "reserved=") {
		exLease.Release()
		t.Fatalf("Sherpa Transcribe error leaked internals: %q", spErr.Message)
	}

	_, synthErr := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
		ModelID: ModelIDKokoroV11,
		Input:   "hello world",
	})
	var ttsErr *localmodels.TtsSynthesizeError
	if !errors.As(synthErr, &ttsErr) || ttsErr.Code != localmodels.CodeMemoryArbiterExclusiveLeaseActive || !ttsErr.Retryable {
		exLease.Release()
		t.Fatalf("Sherpa Synthesize during ExclusiveLease err = %v (ttsErr=%+v), want retryable %s", synthErr, ttsErr, localmodels.CodeMemoryArbiterExclusiveLeaseActive)
	}

	_, streamErr := prov.SynthesizeStream(context.Background(), localmodels.TtsSynthesizeRequest{
		ModelID: ModelIDKokoroV11,
		Input:   "hello stream",
	}, func(localmodels.TtsStreamMeta, []byte) error { return nil })
	ttsErr = nil
	if !errors.As(streamErr, &ttsErr) || ttsErr.Code != localmodels.CodeMemoryArbiterExclusiveLeaseActive || !ttsErr.Retryable {
		exLease.Release()
		t.Fatalf("Sherpa SynthesizeStream during ExclusiveLease err = %v (ttsErr=%+v), want retryable %s", streamErr, ttsErr, localmodels.CodeMemoryArbiterExclusiveLeaseActive)
	}
	if spawnCount.Load() != 0 {
		exLease.Release()
		t.Fatalf("Sherpa worker spawned %d times during ExclusiveLease, want 0", spawnCount.Load())
	}

	exclusiveActive.Store(false)
	exLease.Release()

	// 2. Under tight Coexist budget leaving < FunASR RAM estimate: Sherpa fails closed with INSUFFICIENT_HEADROOM.
	tightLease, err := arb.Acquire(context.Background(), LeaseRequest{
		Modality:           ModalityImage,
		ModelID:            PresetFlux2Klein4BID,
		EstimatedPeakBytes: giBFloat(13.8), // 1.3 + 13.8 = 15.1 GiB; remaining 0.4 GiB < 1.2 GiB FunASR
	})
	if err != nil {
		t.Fatalf("Acquire tight image lease: %v", err)
	}
	_, headErr := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDFunASRNano,
		AudioWavBase64: wavB64,
	})
	spErr = nil
	if !errors.As(headErr, &spErr) || spErr.Code != localmodels.CodeMemoryArbiterInsufficientHeadroom || !spErr.Retryable {
		tightLease.Release()
		t.Fatalf("Sherpa over-budget Transcribe err = %v (spErr=%+v), want retryable %s", headErr, spErr, localmodels.CodeMemoryArbiterInsufficientHeadroom)
	}
	tightLease.Release()

	// 3. Once released, Sherpa ASR and TTS both succeed and report resident bytes to MemoryArbiter.
	trRes, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDFunASRNano,
		AudioWavBase64: wavB64,
	})
	if err != nil || trRes.Text != "hello sherpa" {
		t.Fatalf("Sherpa Transcribe after release = (%+v, %v), want text='hello sherpa'", trRes, err)
	}
	synthRes, err := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
		ModelID: ModelIDKokoroV11,
		Input:   "hello after release",
	})
	if err != nil || synthRes.AudioWavBase64 == "" {
		t.Fatalf("Sherpa Synthesize after release = (%+v, %v)", synthRes, err)
	}
	if st := arb.Status(); st.AudioResidentBytes == 0 {
		t.Fatalf("arbiter AudioResidentBytes after Sherpa load = 0, want > 0 (status=%+v)", st)
	}

	// 4. Subsequent Wan2.1 ExclusiveLease evicts resident Sherpa cleanly.
	exLease2, err := arb.AcquireExclusive(context.Background(), LeaseRequest{
		Modality:           ModalityVideo,
		ModelID:            PresetWan21T2V13BID,
		EstimatedPeakBytes: 13 * giB,
	})
	if err != nil {
		t.Fatalf("AcquireExclusive after Sherpa: %v", err)
	}
	if st := arb.Status(); st.AudioResidentBytes != 0 {
		exLease2.Release()
		t.Fatalf("arbiter AudioResidentBytes during ExclusiveLease = %d, want 0", st.AudioResidentBytes)
	}
	exLease2.Release()

	// 5. Concurrent -race stress: Sherpa requests racing with Wan ExclusiveLease cycles.
	var wg sync.WaitGroup
	wg.Add(3)
	go func() {
		defer wg.Done()
		for range 10 {
			l, lErr := arb.AcquireExclusive(context.Background(), LeaseRequest{
				Modality:           ModalityVideo,
				ModelID:            PresetWan21T2V13BID,
				EstimatedPeakBytes: 13 * giB,
			})
			if lErr != nil {
				continue
			}
			exclusiveActive.Store(true)
			time.Sleep(5 * time.Millisecond)
			exclusiveActive.Store(false)
			l.Release()
			time.Sleep(2 * time.Millisecond)
		}
	}()
	go func() {
		defer wg.Done()
		for range 15 {
			_, _ = prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
				ModelID:        ModelIDFunASRNano,
				AudioWavBase64: wavB64,
			})
		}
	}()
	go func() {
		defer wg.Done()
		for range 15 {
			_, _ = prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
				ModelID: ModelIDKokoroV11,
				Input:   "concurrent",
			})
		}
	}()
	wg.Wait()
	if got := spawnDuringExclusive.Load(); got != 0 {
		t.Fatalf("Sherpa spawned %d times while Wan ExclusiveLease was active, want 0", got)
	}
}

func TestP1_4_PinnedUnknownSizeRejectedFailClosedUnderConstrainedBudgets(t *testing.T) {
	t.Parallel()

	t.Run("CalibratedHostRejectsPinnedUnknownSize", func(t *testing.T) {
		t.Parallel()
		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      giBFloat(15.5),
			PinnedBytes:          giBFloat(1.3),
		})
		t.Cleanup(arb.Close)

		_, err := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
			ModelID:        "pinned-unknown-calibrated",
			EstimatedBytes: 0,
			Pinned:         true,
		})
		if !errors.Is(err, ErrMemoryArbiterInsufficientHeadroom) {
			t.Fatalf("pinned unknown-size AdmitLLM on calibrated host err = %v, want ErrMemoryArbiterInsufficientHeadroom", err)
		}
		var admErr *LLMAdmissionError
		if !errors.As(err, &admErr) || !admErr.Retryable || admErr.Code != CodeArbiterInsufficientHeadroom {
			t.Fatalf("expected retryable LLMAdmissionError with %s, got %+v", CodeArbiterInsufficientHeadroom, admErr)
		}
	})

	t.Run("CoexistAndExclusiveRejectPinnedUnknownSize", func(t *testing.T) {
		t.Parallel()
		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      giBFloat(15.5),
			PinnedBytes:          giBFloat(1.3),
		})
		t.Cleanup(arb.Close)

		imgLease, err := arb.Acquire(context.Background(), LeaseRequest{
			Modality:           ModalityImage,
			ModelID:            PresetFlux2Klein4BID,
			EstimatedPeakBytes: 8 * giB,
		})
		if err != nil {
			t.Fatalf("Acquire Coexist image lease: %v", err)
		}
		if _, err := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
			ModelID:        "pinned-unknown-coexist",
			EstimatedBytes: 0,
			Pinned:         true,
		}); !errors.Is(err, ErrMemoryArbiterInsufficientHeadroom) {
			imgLease.Release()
			t.Fatalf("pinned unknown-size AdmitLLM under Coexist err = %v, want ErrMemoryArbiterInsufficientHeadroom", err)
		}
		// Known-size pinned model that fits (1.3 + 8.0 + 1.0 = 10.3 <= 15.5) IS still admitted.
		knownAdm, err := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
			ModelID:        "pinned-known-small",
			EstimatedBytes: 1 * giB,
			Pinned:         true,
		})
		if err != nil {
			imgLease.Release()
			t.Fatalf("known-size pinned AdmitLLM within budget failed: %v", err)
		}
		knownAdm.Release()
		imgLease.Release()

		exLease, err := arb.AcquireExclusive(context.Background(), LeaseRequest{
			Modality:           ModalityVideo,
			ModelID:            PresetWan21T2V13BID,
			EstimatedPeakBytes: 13 * giB,
		})
		if err != nil {
			t.Fatalf("AcquireExclusive: %v", err)
		}
		defer exLease.Release()
		if _, err := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
			ModelID:        "pinned-unknown-exclusive",
			EstimatedBytes: 0,
			Pinned:         true,
		}); !errors.Is(err, ErrMemoryArbiterInsufficientHeadroom) {
			t.Fatalf("pinned unknown-size AdmitLLM during ExclusiveLease err = %v, want ErrMemoryArbiterInsufficientHeadroom", err)
		}
	})

	t.Run("UncalibratedWithCompetingPinnedOrResidentRejectsPinnedUnknownSize", func(t *testing.T) {
		t.Parallel()
		arb := NewMemoryArbiter(ArbiterConfig{
			PinnedBytes: giBFloat(1.3),
		})
		arb.hasCalibratedBudget = false
		t.Cleanup(arb.Close)

		existingPinned, err := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
			ModelID:        "pinned-peer",
			EstimatedBytes: 2 * giB,
			Pinned:         true,
		})
		if err != nil {
			t.Fatalf("existing pinned peer AdmitLLM: %v", err)
		}
		defer existingPinned.Release()

		if _, err := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
			ModelID:        "pinned-unknown-peer",
			EstimatedBytes: 0,
			Pinned:         true,
		}); !errors.Is(err, ErrMemoryArbiterInsufficientHeadroom) {
			t.Fatalf("pinned unknown-size AdmitLLM alongside pinned peer err = %v, want ErrMemoryArbiterInsufficientHeadroom", err)
		}
	})
}

func TestR3_P1_2_ONNXHardwareReloadWhileBusyRespectsOneCopyBudget(t *testing.T) {
	syncDir := t.TempDir()
	startedFile := filepath.Join(syncDir, "started")
	releaseFile := filepath.Join(syncDir, "release")

	stateDir, baseDir, toolsDir, modDir := setupControllableONNXEnv(t, startedFile, releaseFile)
	// Start in GPU mode so the controllable stub blocks on releaseFile mid-OCR.
	if _, err := SetHardwareAccel(stateDir, true); err != nil {
		t.Fatalf("SetHardwareAccel(true): %v", err)
	}

	const oneCopyBudget uint64 = 512 << 20 // 536,870,912 bytes (exact PP-OCRv6 footprint)
	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      oneCopyBudget,
		PinnedBytes:          0,
		UnloadTimeout:        5 * time.Second,
	})
	t.Cleanup(arb.Close)

	adapter, err := NewONNXAdapter(ONNXConfig{
		StateDirectory:  stateDir,
		BaseDirectory:   baseDir,
		ToolsDirectory:  toolsDir,
		PythonPath:      "python3",
		ModuleDirectory: modDir,
		Arbiter:         arb,
		IdleTTL:         30 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewONNXAdapter: %v", err)
	}
	t.Cleanup(func() { _ = adapter.Close(context.Background()) })

	pngBytes := makeTestPNGBytes(t)
	firstDone := make(chan error, 1)
	go func() {
		_, ocrErr := adapter.OCR(context.Background(), OCRRequest{ImageBytes: pngBytes})
		firstDone <- ocrErr
	}()
	waitForFile(t, startedFile, 10*time.Second)

	// Toggle hardware accel while worker Gen 1 is actively handling Request 1.
	if _, err := SetHardwareAccel(stateDir, false); err != nil {
		t.Fatalf("SetHardwareAccel(false): %v", err)
	}
	// Request 2 (CPU) MUST be refused while GPU Gen 1 is still active (before ReloadHardwareAccel).
	if _, err := adapter.OCR(context.Background(), OCRRequest{ImageBytes: pngBytes}); !errors.Is(err, ErrMemoryArbiterInsufficientHeadroom) {
		_ = os.WriteFile(releaseFile, []byte("go"), 0o600)
		<-firstDone
		t.Fatalf("second ONNX generation admitted before ReloadHardwareAccel: err=%v, want ErrMemoryArbiterInsufficientHeadroom", err)
	}
	if st := arb.Status(); st.ONNXResidentBytes > oneCopyBudget {
		_ = os.WriteFile(releaseFile, []byte("go"), 0o600)
		<-firstDone
		t.Fatalf("ONNXResidentBytes exceeded one-copy budget: got=%d budget=%d", st.ONNXResidentBytes, oneCopyBudget)
	}

	// Now detach Gen 1 into draining via ReloadHardwareAccel(false).
	adapter.ReloadHardwareAccel(false)

	// Request 2 (CPU) MUST STILL be refused while Gen 1 is draining!
	if _, err := adapter.OCR(context.Background(), OCRRequest{ImageBytes: pngBytes}); !errors.Is(err, ErrMemoryArbiterInsufficientHeadroom) {
		_ = os.WriteFile(releaseFile, []byte("go"), 0o600)
		<-firstDone
		t.Fatalf("second ONNX generation admitted while Gen 1 draining: err=%v, want ErrMemoryArbiterInsufficientHeadroom", err)
	}
	if st := arb.Status(); st.ONNXResidentBytes != oneCopyBudget {
		_ = os.WriteFile(releaseFile, []byte("go"), 0o600)
		<-firstDone
		t.Fatalf("ONNXResidentBytes while Gen 1 draining = %d, want %d", st.ONNXResidentBytes, oneCopyBudget)
	}

	// Release Gen 1 -> once drained and reaped, Request 2 succeeds cleanly on CPU!
	if err := os.WriteFile(releaseFile, []byte("go"), 0o600); err != nil {
		t.Fatalf("write releaseFile: %v", err)
	}
	if err := <-firstDone; err != nil {
		t.Fatalf("first OCR call failed: %v", err)
	}

	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if arb.Status().ONNXResidentBytes == 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if st := arb.Status(); st.ONNXResidentBytes != 0 {
		t.Fatalf("ONNXResidentBytes after Gen 1 drained = %d, want 0", st.ONNXResidentBytes)
	}

	res2, err := adapter.OCR(context.Background(), OCRRequest{ImageBytes: pngBytes})
	if err != nil {
		t.Fatalf("second OCR call after Gen 1 exited failed: %v", err)
	}
	if res2.Provider != "CPUExecutionProvider" {
		t.Fatalf("second OCR provider = %q, want CPUExecutionProvider", res2.Provider)
	}
}

func TestR3_P1_2_SherpaHardwareReloadWhileBusyRespectsOneCopyBudget(t *testing.T) {
	t.Parallel()

	funasrEntry, ok := lookupAudioCatalog(ModelIDFunASRNano)
	if !ok {
		t.Fatal("missing FunASR catalog entry")
	}
	oneCopyBudget := funasrEntry.RamEstimateBytes // 1,288,490,188 bytes

	inFlightEntered := make(chan struct{})
	releaseInFlight := make(chan struct{})
	var enteredOnce sync.Once
	var workerStarts atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/asr/transcribe" {
			enteredOnce.Do(func() {
				close(inFlightEntered)
				<-releaseInFlight
			})
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"text":"ok","language":"en","duration_ms":100,"model":"lx-funasr-nano-int8","effective_device":"cpu"}`))
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      oneCopyBudget,
		PinnedBytes:          0,
		UnloadTimeout:        5 * time.Second,
	})
	t.Cleanup(arb.Close)

	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
		HostGOOS:       "linux",
		HostGOARCH:     "amd64",
		Arbiter:        arb,
		HTTPClient:     srv.Client(),
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			workerStarts.Add(1)
			return &managedAudioWorker{
				engine:       engine,
				baseURL:      srv.URL,
				bearerToken:  "tok-sherpa-p1-2",
				useGPU:       useGPU,
				loadedModels: map[string]bool{},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	t.Cleanup(func() { _ = prov.Close(context.Background()) })

	wavB64 := base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))
	firstDone := make(chan error, 1)
	go func() {
		_, trErr := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
			ModelID:        ModelIDFunASRNano,
			AudioWavBase64: wavB64,
		})
		firstDone <- trErr
	}()

	select {
	case <-inFlightEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for Sherpa Gen 1 transcribe to enter")
	}

	// Reload hardware accel while Gen 1 is busy handling Request 1.
	prov.ReloadHardwareAccel(false)
	prov.ReloadHardwareAccel(true)

	// Request 2 MUST NOT admit a second overlapping Sherpa copy on a one-copy budget!
	_, err2 := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDFunASRNano,
		AudioWavBase64: wavB64,
	})
	var spErr *localmodels.SpeechTranscribeError
	if !errors.As(err2, &spErr) || spErr.Code != localmodels.CodeMemoryArbiterInsufficientHeadroom {
		close(releaseInFlight)
		<-firstDone
		t.Fatalf("second Sherpa generation err = %v (spErr=%+v), want %s", err2, spErr, localmodels.CodeMemoryArbiterInsufficientHeadroom)
	}
	if workerStarts.Load() != 1 {
		close(releaseInFlight)
		<-firstDone
		t.Fatalf("workerStarts = %d while Gen 1 busy on one-copy budget, want 1", workerStarts.Load())
	}
	if st := arb.Status(); st.AudioResidentBytes > oneCopyBudget {
		close(releaseInFlight)
		<-firstDone
		t.Fatalf("AudioResidentBytes exceeded one-copy budget: got=%d budget=%d", st.AudioResidentBytes, oneCopyBudget)
	}

	// Release Gen 1 -> Gen 1 drains and stops -> Request 2 now spawns Gen 2 cleanly!
	close(releaseInFlight)
	if err := <-firstDone; err != nil {
		t.Fatalf("first Sherpa call failed: %v", err)
	}
	if st := arb.Status(); st.AudioResidentBytes != 0 {
		t.Fatalf("AudioResidentBytes after Gen 1 stopped = %d, want 0", st.AudioResidentBytes)
	}
	if _, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDFunASRNano,
		AudioWavBase64: wavB64,
	}); err != nil {
		t.Fatalf("second Sherpa call after Gen 1 drained failed: %v", err)
	}
	if workerStarts.Load() != 2 {
		t.Fatalf("workerStarts after Gen 2 started = %d, want 2", workerStarts.Load())
	}
}

func TestR3_P1_3_MLXColdStartDoesNotHideSherpaResidencyBytes(t *testing.T) {
	t.Parallel()

	const (
		budgetBytes   uint64 = 5_000_000_000
		sherpaBytes   uint64 = 1_288_490_188
		mlxColdBytes  uint64 = 3_400_000_000
		llmProbeBytes uint64 = 1_000_000_000
	)

	mlxStarterEntered := make(chan struct{})
	releaseMLXStarter := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"text":"ok","language":"en","duration_ms":50,"model":"lx-funasr-nano-int8","effective_device":"cpu"}`))
	}))
	defer srv.Close()

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      budgetBytes,
		PinnedBytes:          0,
		UnloadTimeout:        5 * time.Second,
	})
	t.Cleanup(arb.Close)

	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		Arbiter:        arb,
		HTTPClient:     srv.Client(),
		WorkerStarter: func(ctx context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			if engine == EngineMLXAudio {
				close(mlxStarterEntered)
				select {
				case <-releaseMLXStarter:
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}
			return &managedAudioWorker{
				engine:       engine,
				baseURL:      srv.URL,
				bearerToken:  "tok-p1-3",
				useGPU:       useGPU,
				loadedModels: map[string]bool{},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	t.Cleanup(func() { _ = prov.Close(context.Background()) })

	wavB64 := base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))
	// 1. Load Sherpa FunASR so it is resident at 1,288,490,188 bytes.
	if _, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDFunASRNano,
		AudioWavBase64: wavB64,
	}); err != nil {
		t.Fatalf("Sherpa Transcribe: %v", err)
	}

	// 2. Start MLX Qwen3-ASR cold start (holds 3.4 GB audio lease while MLX worker is still starting).
	mlxDone := make(chan error, 1)
	go func() {
		_, mlxErr := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
			ModelID:        ModelIDQwen3ASR8Bit,
			AudioWavBase64: wavB64,
		})
		mlxDone <- mlxErr
	}()

	select {
	case <-mlxStarterEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for MLX Audio cold start to hold lease")
	}

	// 3. Status MUST report BOTH Sherpa (1.288 GB) AND MLX (3.4 GB) summed in TotalResidentBytes!
	st := arb.Status()
	wantTotal := sherpaBytes + mlxColdBytes
	if st.AudioResidentBytes != sherpaBytes || st.ActiveMultimodalBytes != mlxColdBytes || st.TotalResidentBytes != wantTotal {
		close(releaseMLXStarter)
		<-mlxDone
		t.Fatalf("Status collapsed Sherpa under MLX cold start: AudioResidentBytes=%d ActiveMultimodalBytes=%d TotalResidentBytes=%d (want %d)",
			st.AudioResidentBytes, st.ActiveMultimodalBytes, st.TotalResidentBytes, wantTotal)
	}

	// 4a. Concurrent 1 GB AdmitLLM(DisallowResidentEvict: true) MUST be refused (4.688 GB + 1 GB > 5 GB)!
	if adm, admErr := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
		ModelID:               "llm-1gb",
		EstimatedBytes:        llmProbeBytes,
		DisallowResidentEvict: true,
	}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
		if adm != nil {
			adm.Release()
		}
		close(releaseMLXStarter)
		<-mlxDone
		t.Fatalf("AdmitLLM(1GB, DisallowResidentEvict=true) during Sherpa+MLX cold start err=%v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
	}

	// 4b. With default eviction enabled (DisallowResidentEvict: false), Sherpa is
	// evicted cleanly before admitting the 1 GB LLM so total memory stays <= 4.4 GB <= 5 GB.
	adm, admErr := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
		ModelID:        "llm-1gb",
		EstimatedBytes: llmProbeBytes,
	})
	if admErr != nil || adm == nil {
		close(releaseMLXStarter)
		<-mlxDone
		t.Fatalf("AdmitLLM(1GB, default evict) during Sherpa+MLX cold start failed: err=%v", admErr)
	}
	stEvicted := arb.Status()
	if stEvicted.AudioResidentBytes != 0 || stEvicted.TotalResidentBytes != mlxColdBytes+llmProbeBytes || stEvicted.TotalResidentBytes > budgetBytes {
		adm.Release()
		close(releaseMLXStarter)
		<-mlxDone
		t.Fatalf("post-eviction status violated 5 GB budget: AudioResidentBytes=%d TotalResidentBytes=%d (want <= %d)",
			stEvicted.AudioResidentBytes, stEvicted.TotalResidentBytes, budgetBytes)
	}
	adm.Release()

	close(releaseMLXStarter)
	if err := <-mlxDone; err != nil {
		t.Fatalf("MLX Transcribe failed: %v", err)
	}
	// Reload Sherpa so both Sherpa and MLX are warm (no active lease) and verify both remain summed.
	if _, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDFunASRNano,
		AudioWavBase64: wavB64,
	}); err != nil {
		t.Fatalf("Sherpa reload Transcribe: %v", err)
	}
	stAfter := arb.Status()
	if stAfter.AudioResidentBytes != wantTotal || stAfter.TotalResidentBytes != wantTotal {
		t.Fatalf("post-warmup status AudioResidentBytes=%d TotalResidentBytes=%d, want %d",
			stAfter.AudioResidentBytes, stAfter.TotalResidentBytes, wantTotal)
	}
}

func TestR3_P1_4_SherpaUnloadRetainsResidentAccountingUntilUnloadFinishes(t *testing.T) {
	t.Parallel()

	funasr, _ := lookupAudioCatalog(ModelIDFunASRNano)
	kokoro, _ := lookupAudioCatalog(ModelIDKokoroV11)
	wantBothBytes := funasr.RamEstimateBytes + kokoro.RamEstimateBytes // 2,093,796,556 bytes

	unloadEntered := make(chan struct{})
	releaseUnload := make(chan struct{})
	var unloadOnce sync.Once

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/asr/transcribe":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"text":"ok","language":"en","duration_ms":50,"model":"lx-funasr-nano-int8","effective_device":"cpu"}`))
		case "/v1/tts/synthesize":
			w.Header().Set("Content-Type", "audio/wav")
			_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))
		case "/v1/unload":
			unloadOnce.Do(func() {
				close(unloadEntered)
				<-releaseUnload
			})
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer srv.Close()

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      3 * giB,
		PinnedBytes:          0,
		UnloadTimeout:        5 * time.Second,
	})
	t.Cleanup(arb.Close)

	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
		HostGOOS:       "linux",
		HostGOARCH:     "amd64",
		Arbiter:        arb,
		HTTPClient:     srv.Client(),
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			return &managedAudioWorker{
				engine:       engine,
				baseURL:      srv.URL,
				bearerToken:  "tok-p1-4",
				useGPU:       useGPU,
				loadedModels: map[string]bool{},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	t.Cleanup(func() { _ = prov.Close(context.Background()) })

	wavB64 := base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))
	if _, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDFunASRNano,
		AudioWavBase64: wavB64,
	}); err != nil {
		t.Fatalf("Sherpa FunASR Transcribe: %v", err)
	}
	if _, err := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
		ModelID: ModelIDKokoroV11,
		Input:   "hello",
	}); err != nil {
		t.Fatalf("Sherpa Kokoro Synthesize: %v", err)
	}

	if got := arb.Status().AudioResidentBytes; got != wantBothBytes {
		t.Fatalf("initial AudioResidentBytes = %d, want %d", got, wantBothBytes)
	}

	// Trigger Sherpa eviction (which calls /v1/unload and blocks in flight).
	evictDone := make(chan error, 1)
	go func() {
		evictDone <- prov.evictResidentSherpa(context.Background())
	}()

	select {
	case <-unloadEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for Sherpa /v1/unload RPC")
	}

	// While /v1/unload is blocked in flight, full 2,093,796,556 bytes MUST stay accounted!
	if got := arb.Status().AudioResidentBytes; got != wantBothBytes {
		close(releaseUnload)
		<-evictDone
		t.Fatalf("AudioResidentBytes dropped mid-/v1/unload: got=%d, want %d", got, wantBothBytes)
	}
	// A 2 GiB LLM load on a 3 GiB budget MUST be refused while /v1/unload is still blocked!
	if adm, admErr := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
		ModelID:               "llm-2gib",
		EstimatedBytes:        2 * giB,
		DisallowResidentEvict: true,
	}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
		if adm != nil {
			adm.Release()
		}
		close(releaseUnload)
		<-evictDone
		t.Fatalf("AdmitLLM(2GiB) during blocked /v1/unload err=%v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
	}

	// Unblock /v1/unload -> worker stops -> AudioResidentBytes == 0 -> 2 GiB LLM succeeds!
	close(releaseUnload)
	if err := <-evictDone; err != nil {
		t.Fatalf("evictResidentSherpa failed: %v", err)
	}
	if got := arb.Status().AudioResidentBytes; got != 0 {
		t.Fatalf("AudioResidentBytes after unload completed = %d, want 0", got)
	}
	adm, err := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
		ModelID:               "llm-2gib",
		EstimatedBytes:        2 * giB,
		DisallowResidentEvict: true,
	})
	if err != nil {
		t.Fatalf("AdmitLLM(2GiB) after unload completed failed: %v", err)
	}
	adm.Release()
}

func TestR3_P2_1_ONNXAttachArbiterRebindRacesCloseRetainsRegistrationUntilReap(t *testing.T) {
	runCase := func(t *testing.T, hardTerminate bool, preUnlockDelay time.Duration) {
		syncDir := t.TempDir()
		startedFile := filepath.Join(syncDir, "started")
		releaseFile := filepath.Join(syncDir, "release")
		stateDir, baseDir, toolsDir, modDir := setupControllableONNXEnv(t, startedFile, releaseFile)
		serverScriptPath := filepath.Join(modDir, "localmodels_multimodal", "workers", "onnx_server.py")
		rawScript, err := os.ReadFile(filepath.Clean(serverScriptPath))
		if err != nil {
			t.Fatalf("read controllable onnx_server.py: %v", err)
		}
		patchedScript := string(rawScript)
		if hardTerminate {
			// Simulate Windows TerminateJobObject immediate termination on SIGTERM.
			patchedScript = strings.Replace(patchedScript, "signal.signal(signal.SIGTERM, stop)", "signal.signal(signal.SIGTERM, signal.SIG_DFL)", 1)
		} else {
			patchedScript = strings.Replace(patchedScript, "srv.daemon_threads = True", "srv.daemon_threads = False", 1)
		}
		if err := os.WriteFile(serverScriptPath, []byte(patchedScript), 0o600); err != nil {
			t.Fatalf("write controllable onnx_server.py: %v", err)
		}
		if _, err := SetHardwareAccel(stateDir, true); err != nil {
			t.Fatalf("SetHardwareAccel(true): %v", err)
		}

		oldArb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      giBFloat(15.5),
			PinnedBytes:          0,
		})
		t.Cleanup(oldArb.Close)
		newArb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      giBFloat(15.5),
			PinnedBytes:          0,
		})
		t.Cleanup(newArb.Close)

		adapter, err := NewONNXAdapter(ONNXConfig{
			StateDirectory:      stateDir,
			BaseDirectory:       baseDir,
			ToolsDirectory:      toolsDir,
			PythonPath:          "python3",
			ModuleDirectory:     modDir,
			Arbiter:             oldArb,
			IdleTTL:             time.Minute,
			GracefulStopTimeout: 10 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewONNXAdapter: %v", err)
		}

		// Explicit OS-independent Go reaper fence guarantees a deterministic
		// pre-reap assertion window even when SIGTERM hard-kills the worker
		// immediately (as TerminateJobObject does on Windows).
		reapEntered := make(chan struct{})
		allowReapFinish := make(chan struct{})
		var reapEnteredOnce sync.Once
		var releaseReapOnce sync.Once
		releaseReap := func() {
			releaseReapOnce.Do(func() {
				close(allowReapFinish)
			})
		}
		t.Cleanup(releaseReap)
		adapter.testBeforeReapComplete = func() {
			reapEnteredOnce.Do(func() {
				close(reapEntered)
			})
			<-allowReapFinish
		}

		// Start a live ONNX worker so it holds 512 MiB of resident memory.
		pngBytes := makeTestPNGBytes(t)
		ocrDone := make(chan struct{})
		go func() {
			defer close(ocrDone)
			_, _ = adapter.OCR(context.Background(), OCRRequest{ImageBytes: pngBytes})
		}()
		waitForFile(t, startedFile, 10*time.Second)

		// Stall oldArb.mu BEFORE invoking AttachArbiter(newArb) so oldUnregister() blocks on oldArb.mu.
		oldArb.mu.Lock()
		rebindDone := make(chan struct{})
		go func() {
			defer close(rebindDone)
			adapter.AttachArbiter(newArb)
		}()

		// Wait until AttachArbiter has registered newArb and is now stalled on oldArb.mu.
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if newArb.HasResidentProviderForModality(ModalityONNX) {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		if !newArb.HasResidentProviderForModality(ModalityONNX) {
			oldArb.mu.Unlock()
			_ = os.WriteFile(releaseFile, []byte("go"), 0o600)
			releaseReap()
			t.Fatal("AttachArbiter did not register replacement arbiter before unregistering old arbiter")
		}

		// Invoke Close concurrently while AttachArbiter is stalled on oldArb.mu and worker is still alive.
		closeDone := make(chan error, 1)
		go func() {
			closeDone <- adapter.Close(context.Background())
		}()

		// Wait until Close sets adapter.closed (and under hard termination, until
		// the child process actually exits into the pre-reap barrier).
		deadline = time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if adapter.isClosed() {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		if hardTerminate {
			select {
			case <-reapEntered:
			case <-time.After(5 * time.Second):
				oldArb.mu.Unlock()
				releaseReap()
				t.Fatal("hard-terminated worker did not reach Go reaper barrier")
			}
		}
		if preUnlockDelay > 0 {
			time.Sleep(preUnlockDelay)
		}

		// Release oldArb.mu so AttachArbiter finishes oldUnregister() while worker is still unreaped.
		oldArb.mu.Unlock()
		select {
		case <-rebindDone:
		case <-time.After(5 * time.Second):
			_ = os.WriteFile(releaseFile, []byte("go"), 0o600)
			releaseReap()
			t.Fatal("AttachArbiter deadlocked after oldArb.mu unlocked")
		}

		// Before worker finishes reaping, newArb MUST still retain registration and non-zero resident bytes!
		if !newArb.HasResidentProviderForModality(ModalityONNX) {
			_ = os.WriteFile(releaseFile, []byte("go"), 0o600)
			releaseReap()
			t.Fatal("both arbiter registrations were lost before ONNX worker finished being reaped")
		}
		if st := newArb.Status(); st.ONNXResidentBytes == 0 {
			_ = os.WriteFile(releaseFile, []byte("go"), 0o600)
			releaseReap()
			t.Fatal("newArb ONNXResidentBytes dropped to 0 before worker was reaped")
		}

		// Allow worker and reaper barrier to finish cleanly.
		_ = os.WriteFile(releaseFile, []byte("go"), 0o600)
		releaseReap()
		select {
		case closeErr := <-closeDone:
			if closeErr != nil {
				t.Fatalf("Close returned error: %v", closeErr)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("Close deadlocked waiting for worker reap")
		}
		<-ocrDone

		if adapter.Arbiter() != nil {
			t.Fatalf("adapter.Arbiter() after Close = %v, want nil", adapter.Arbiter())
		}
		if oldArb.HasResidentProviderForModality(ModalityONNX) || newArb.HasResidentProviderForModality(ModalityONNX) {
			t.Fatal("arbiter registration leaked after ONNX workers finished reaping")
		}
		if oldArb.Status().ONNXResidentBytes != 0 || newArb.Status().ONNXResidentBytes != 0 {
			t.Fatalf("resident bytes leaked after Close: old=%d new=%d", oldArb.Status().ONNXResidentBytes, newArb.Status().ONNXResidentBytes)
		}
	}

	t.Run("CooperativeShutdown", func(t *testing.T) {
		runCase(t, false, 0)
	})
	t.Run("HardTerminationWindowsSimulation", func(t *testing.T) {
		runCase(t, true, 500*time.Millisecond)
	})
}

func TestR3_P2_2_FailedBeforeReadyONNXWorkersDoNotLeakResidentBytes(t *testing.T) {
	stateDir, baseDir, toolsDir, modDir := setupStubONNXEnv(t, true, true, true)
	pkgDir := filepath.Join(modDir, "localmodels_multimodal", "workers")
	failServer := "import sys\nsys.stderr.write('simulated startup crash\\n')\nsys.exit(1)\n"
	if err := os.WriteFile(filepath.Join(pkgDir, "onnx_server.py"), []byte(failServer), 0o600); err != nil {
		t.Fatalf("write failing onnx_server.py: %v", err)
	}

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      giBFloat(15.5),
		PinnedBytes:          0,
	})
	t.Cleanup(arb.Close)

	adapter, err := NewONNXAdapter(ONNXConfig{
		StateDirectory:  stateDir,
		BaseDirectory:   baseDir,
		ToolsDirectory:  toolsDir,
		PythonPath:      "python3",
		ModuleDirectory: modDir,
		Arbiter:         arb,
		StartupTimeout:  5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewONNXAdapter: %v", err)
	}
	t.Cleanup(func() { _ = adapter.Close(context.Background()) })

	pngBytes := makeTestPNGBytes(t)
	for i := range 3 {
		if _, ocrErr := adapter.OCR(context.Background(), OCRRequest{ImageBytes: pngBytes}); ocrErr == nil {
			t.Fatalf("attempt %d unexpectedly succeeded on crashing onnx_server.py", i+1)
		}
	}

	// All 3 failed-before-ready workers exited and were reaped: resident bytes MUST be 0 (no 1.5 GiB leak!).
	st := arb.Status()
	if st.ONNXResidentBytes != 0 || len(st.ONNXActiveModels) != 0 {
		t.Fatalf("failed-before-ready ONNX workers leaked accounting: ONNXResidentBytes=%d ActiveModels=%v",
			st.ONNXResidentBytes, st.ONNXActiveModels)
	}
}

func TestR3_P2_3_AudioProviderCloseDrainsInFlightWorkerStarterBeforeUnregister(t *testing.T) {
	t.Parallel()

	starterEntered := make(chan struct{})
	releaseStarter := make(chan struct{})
	var returnedWorkerStopped atomic.Bool

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      giBFloat(15.5),
		PinnedBytes:          0,
	})
	t.Cleanup(arb.Close)

	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
		HostGOOS:       "linux",
		HostGOARCH:     "amd64",
		Arbiter:        arb,
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			close(starterEntered)
			// Deliberately wait on releaseStarter (not ctx) to prove Close waits
			// until in-flight startup finishes and stops any returned worker.
			<-releaseStarter
			return &managedAudioWorker{
				engine:       engine,
				baseURL:      "http://127.0.0.1:19999",
				bearerToken:  "tok-p2-3",
				useGPU:       useGPU,
				loadedModels: map[string]bool{},
				stopFn: func() {
					returnedWorkerStopped.Store(true)
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}

	entry, _ := lookupAudioCatalog(ModelIDFunASRNano)
	startDone := make(chan error, 1)
	go func() {
		_, _, startErr := prov.ensureWorker(context.Background(), entry)
		startDone <- startErr
	}()

	select {
	case <-starterEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for WorkerStarter to start")
	}

	closeDone := make(chan error, 1)
	go func() {
		closeDone <- prov.Close(context.Background())
	}()

	// While WorkerStarter is blocked in flight, Close MUST NOT return or unregister from arbiter!
	select {
	case closeErr := <-closeDone:
		close(releaseStarter)
		t.Fatalf("AudioProvider.Close returned prematurely while WorkerStarter was in flight: err=%v", closeErr)
	case <-time.After(80 * time.Millisecond):
	}
	if !arb.HasResidentProviderForModality(ModalityAudio) {
		close(releaseStarter)
		t.Fatal("AudioProvider unregistered from arbiter while WorkerStarter was still in flight")
	}

	// Unblock WorkerStarter -> returned worker MUST be stopped before Close returns and unregisters.
	close(releaseStarter)
	select {
	case closeErr := <-closeDone:
		if closeErr != nil {
			t.Fatalf("AudioProvider.Close failed: %v", closeErr)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("AudioProvider.Close timed out after WorkerStarter unblocked")
	}
	<-startDone

	if !returnedWorkerStopped.Load() {
		t.Fatal("worker returned by in-flight WorkerStarter after Close was not stopped")
	}
	if arb.HasResidentProviderForModality(ModalityAudio) {
		t.Fatal("AudioProvider remained registered on arbiter after Close finished")
	}
}

func TestR3_P2_4_UncalibratedHostRefusesSecondDistinctZeroBytePinnedLLM(t *testing.T) {
	t.Parallel()

	arb := NewMemoryArbiter(ArbiterConfig{
		PinnedBytes: 0,
	})
	arb.hasCalibratedBudget = false
	t.Cleanup(arb.Close)

	firstAdm, err := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
		ModelID:        "first-unknown",
		EstimatedBytes: 0,
		Pinned:         true,
	})
	if err != nil {
		t.Fatalf("first unknown-size pinned AdmitLLM on uncalibrated host failed: %v", err)
	}
	defer firstAdm.Release()

	if got := arb.Status().ActiveLLMLoads; got != 1 {
		t.Fatalf("ActiveLLMLoads after first unknown load = %d, want 1", got)
	}

	if secondAdm, err := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
		ModelID:        "second-unknown",
		EstimatedBytes: 0,
		Pinned:         true,
	}); !errors.Is(err, ErrMemoryArbiterInsufficientHeadroom) {
		if secondAdm != nil {
			secondAdm.Release()
		}
		t.Fatalf("second distinct zero-byte pinned AdmitLLM on uncalibrated host err = %v, want ErrMemoryArbiterInsufficientHeadroom", err)
	}
	if got := arb.Status().ActiveLLMLoads; got != 1 {
		t.Fatalf("ActiveLLMLoads after refused second load = %d, want 1", got)
	}

	// Once first releases, second-unknown is admitted cleanly.
	firstAdm.Release()
	secondAdm, err := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
		ModelID:        "second-unknown",
		EstimatedBytes: 0,
		Pinned:         true,
	})
	if err != nil {
		t.Fatalf("second-unknown after first released failed: %v", err)
	}
	secondAdm.Release()
}

func TestR3_P2_11_ONNXRetrievalProxy503IncludesRetryAfterAndRetryable(t *testing.T) {
	stateDir, baseDir, toolsDir, modDir := setupControllableONNXEnv(t, "", "")
	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      giBFloat(15.5),
		PinnedBytes:          giBFloat(1.3),
	})
	t.Cleanup(arb.Close)

	adapter, err := NewONNXAdapter(ONNXConfig{
		StateDirectory:  stateDir,
		BaseDirectory:   baseDir,
		ToolsDirectory:  toolsDir,
		PythonPath:      "python3",
		ModuleDirectory: modDir,
		Arbiter:         arb,
	})
	if err != nil {
		t.Fatalf("NewONNXAdapter: %v", err)
	}
	t.Cleanup(func() { _ = adapter.Close(context.Background()) })

	proxyURL, token, err := adapter.StartRetrievalProxy()
	if err != nil {
		t.Fatalf("StartRetrievalProxy: %v", err)
	}

	exLease, err := arb.AcquireExclusive(context.Background(), LeaseRequest{
		Modality:           ModalityVideo,
		ModelID:            PresetWan21T2V13BID,
		EstimatedPeakBytes: 13 * giB,
	})
	if err != nil {
		t.Fatalf("AcquireExclusive: %v", err)
	}
	defer exLease.Release()

	req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, proxyURL+"/v1/embeddings", bytes.NewReader([]byte(`{"input":["hello"]}`)))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/embeddings: %v", err)
	}
	raw, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()

	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("ONNX retrieval proxy status = %d, want 503; body=%s", resp.StatusCode, string(raw))
	}
	if resp.Header.Get("Retry-After") == "" {
		t.Fatalf("ONNX retrieval proxy 503 missing Retry-After header")
	}
	var doc struct {
		Error struct {
			Code      string `json:"code"`
			Message   string `json:"message"`
			Retryable bool   `json:"retryable"`
		} `json:"error"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("decode proxy error JSON: %v (body=%s)", err, string(raw))
	}
	if !doc.Error.Retryable || doc.Error.Code != CodeArbiterExclusiveLeaseActive {
		t.Fatalf("proxy error = %+v, want retryable=true code=%s", doc.Error, CodeArbiterExclusiveLeaseActive)
	}
	if doc.Error.Message != localmodels.MemoryArbiterSafeMessage(CodeArbiterExclusiveLeaseActive) {
		t.Fatalf("proxy error message = %q, want safe message", doc.Error.Message)
	}
}

func setupReadyGatedONNXEnv(t *testing.T, readyEnteredFile, releaseReadyFile string) (stateDir, baseDir, toolsDir, modDir string) {
	t.Helper()
	stateDir, baseDir, toolsDir, modDir = setupStubONNXEnv(t, true, true, true)
	pkgDir := filepath.Join(modDir, "localmodels_multimodal", "workers")
	stubServer := fmt.Sprintf(`
import argparse, hmac, json, os, signal, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

parser = argparse.ArgumentParser()
parser.add_argument("--host", default="127.0.0.1")
parser.add_argument("--port", type=int, default=0)
parser.add_argument("--models-root", required=True)
parser.add_argument("--state-dir", default="")
parser.add_argument("--hardware-accel-mode", default="auto")
args = parser.parse_args()

TOKEN = os.environ.get("LINGER_ONNX_AUTH_TOKEN", "")
ENTERED = %q
RELEASE = %q

def handle_sigterm(_sig, _frame):
    os._exit(0)

signal.signal(signal.SIGTERM, handle_sigterm)

if ENTERED:
    with open(ENTERED, "w", encoding="utf-8") as fp:
        fp.write(str(os.getpid()))
if RELEASE:
    deadline = time.time() + 10.0
    while not os.path.exists(RELEASE) and time.time() < deadline:
        time.sleep(0.01)

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        return
    def _send(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def _auth(self):
        got = self.headers.get("Authorization", "")
        if not got.startswith("Bearer ") or not hmac.compare_digest(got[7:], TOKEN):
            self._send(401, {"error": {"code": "UNAUTHENTICATED", "message": "bad token"}})
            return False
        return True
    def do_POST(self):
        if not self._auth():
            return
        n = int(self.headers.get("Content-Length", "0"))
        _ = self.rfile.read(n)
        self._send(200, {"text": "ok", "lines": [], "latency_ms": 1, "provider": "CPUExecutionProvider", "model": "pp-ocrv6-medium"})

srv = ThreadingHTTPServer((args.host, args.port), Handler)
port = srv.server_address[1]
sys.stdout.write(json.dumps({"event": "ready", "host": args.host, "port": port, "provider": "CPUExecutionProvider"}) + "\n")
sys.stdout.flush()
srv.serve_forever()
`, readyEnteredFile, releaseReadyFile)
	if err := os.WriteFile(filepath.Join(pkgDir, "onnx_server.py"), []byte(stubServer), 0o600); err != nil {
		t.Fatalf("write ready-gated onnx_server.py: %v", err)
	}
	return stateDir, baseDir, toolsDir, modDir
}

func TestR4_P1_2_ONNXAdapterReAdmitsOnAttachArbiterRebind(t *testing.T) {
	const oneCopyBudget uint64 = 512 << 20 // 512 MiB

	t.Run("RebindBetweenAdmissionAndSpawnEnforcesNewArbiterBudget", func(t *testing.T) {
		syncDir := t.TempDir()
		readyEntered := filepath.Join(syncDir, "ready_entered")
		releaseReady := filepath.Join(syncDir, "release_ready")
		stateDir, baseDir, toolsDir, modDir := setupReadyGatedONNXEnv(t, readyEntered, releaseReady)

		arb1 := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      16 * giB,
			PinnedBytes:          0,
			UnloadTimeout:        5 * time.Second,
		})
		t.Cleanup(arb1.Close)

		// arb2 has a tight 512 MiB budget already occupied by a 512 MiB resident LLM,
		// so admitting a 512 MiB ONNX OCR worker would reach 1024 MiB > 512 MiB.
		arb2 := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      oneCopyBudget,
			PinnedBytes:          0,
			LLM: &fakeLLMController{
				models: []LoadedModelInfo{
					{ID: "pinned-512m", Engine: localmodels.EngineOMLX, MemoryBytes: oneCopyBudget, Pinned: true, State: "loaded"},
				},
			},
			UnloadTimeout: 5 * time.Second,
		})
		t.Cleanup(arb2.Close)

		adapter, err := NewONNXAdapter(ONNXConfig{
			StateDirectory:  stateDir,
			BaseDirectory:   baseDir,
			ToolsDirectory:  toolsDir,
			PythonPath:      "python3",
			ModuleDirectory: modDir,
			Arbiter:         arb1,
			IdleTTL:         30 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewONNXAdapter: %v", err)
		}
		t.Cleanup(func() { _ = adapter.Close(context.Background()) })

		pngBytes := makeTestPNGBytes(t)
		req1Done := make(chan error, 1)
		go func() {
			_, ocrErr := adapter.OCR(context.Background(), OCRRequest{ImageBytes: pngBytes})
			req1Done <- ocrErr
		}()
		waitForFile(t, readyEntered, 10*time.Second)

		// Start Request 2 while Request 1 holds launchMu: Request 2 completes
		// admission against arb1 and blocks waiting on launchMu.
		req2Done := make(chan error, 1)
		go func() {
			_, ocrErr := adapter.OCR(context.Background(), OCRRequest{ImageBytes: pngBytes})
			req2Done <- ocrErr
		}()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			arb1.mu.Lock()
			admCount := len(arb1.residentAdmissions)
			arb1.mu.Unlock()
			if admCount >= 2 {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}

		// Rebind adapter from arb1 -> arb2 before Request 1 finishes startup
		// and before Request 2 acquires launchMu.
		adapter.AttachArbiter(arb2)

		if err := os.WriteFile(releaseReady, []byte("go"), 0o600); err != nil {
			t.Fatalf("write releaseReady: %v", err)
		}

		err1 := <-req1Done
		err2 := <-req2Done
		if !errors.Is(err1, ErrMemoryArbiterInsufficientHeadroom) {
			t.Fatalf("Request 1 after rebind to tight arb2 err = %v, want ErrMemoryArbiterInsufficientHeadroom", err1)
		}
		if !errors.Is(err2, ErrMemoryArbiterInsufficientHeadroom) {
			t.Fatalf("Request 2 after rebind to tight arb2 err = %v, want ErrMemoryArbiterInsufficientHeadroom", err2)
		}
		if st2 := arb2.Status(); st2.TotalResidentBytes > oneCopyBudget || st2.ONNXResidentBytes != 0 {
			t.Fatalf("arb2 exceeded 512 MiB budget after rebind: TotalResidentBytes=%d ONNXResidentBytes=%d (budget=%d)",
				st2.TotalResidentBytes, st2.ONNXResidentBytes, oneCopyBudget)
		}
		if st1 := arb1.Status(); st1.ONNXResidentBytes != 0 {
			t.Fatalf("arb1 retained stale ONNXResidentBytes=%d after rebind, want 0", st1.ONNXResidentBytes)
		}
	})

	t.Run("RebindFromNilArbiterToTightArbiterEnforcesBudget", func(t *testing.T) {
		syncDir := t.TempDir()
		readyEntered := filepath.Join(syncDir, "ready_entered")
		releaseReady := filepath.Join(syncDir, "release_ready")
		stateDir, baseDir, toolsDir, modDir := setupReadyGatedONNXEnv(t, readyEntered, releaseReady)

		arb2 := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      oneCopyBudget,
			PinnedBytes:          oneCopyBudget, // 512 MiB pinned -> 0 headroom for 512 MiB OCR.
			UnloadTimeout:        5 * time.Second,
		})
		t.Cleanup(arb2.Close)

		adapter, err := NewONNXAdapter(ONNXConfig{
			StateDirectory:  stateDir,
			BaseDirectory:   baseDir,
			ToolsDirectory:  toolsDir,
			PythonPath:      "python3",
			ModuleDirectory: modDir,
			Arbiter:         nil,
			IdleTTL:         30 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewONNXAdapter: %v", err)
		}
		t.Cleanup(func() { _ = adapter.Close(context.Background()) })

		pngBytes := makeTestPNGBytes(t)
		reqDone := make(chan error, 1)
		go func() {
			_, ocrErr := adapter.OCR(context.Background(), OCRRequest{ImageBytes: pngBytes})
			reqDone <- ocrErr
		}()
		waitForFile(t, readyEntered, 10*time.Second)

		adapter.AttachArbiter(arb2)
		if err := os.WriteFile(releaseReady, []byte("go"), 0o600); err != nil {
			t.Fatalf("write releaseReady: %v", err)
		}
		if err := <-reqDone; !errors.Is(err, ErrMemoryArbiterInsufficientHeadroom) {
			t.Fatalf("OCR after nil->arb2 rebind err = %v, want ErrMemoryArbiterInsufficientHeadroom", err)
		}
		if st2 := arb2.Status(); st2.TotalResidentBytes > oneCopyBudget || st2.ONNXResidentBytes != 0 {
			t.Fatalf("arb2 exceeded budget after nil->arb2 rebind: %+v", st2)
		}
	})
}

func TestR4_P1_3_StoppingMLXWorkerBytesNeverCreditedAsReusableOverlap(t *testing.T) {
	t.Parallel()

	const (
		budgetBytes uint64 = 5_000_000_000
		mlxBytes    uint64 = 3_400_000_000
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/asr/transcribe":
			_, _ = w.Write([]byte(`{"text":"ok","language":"en","duration_ms":50,"model":"lx-qwen3-asr-1.7b-8bit","effective_device":"metal"}`))
		case "/v1/unload":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      budgetBytes,
		PinnedBytes:          0,
		UnloadTimeout:        150 * time.Millisecond,
	})
	t.Cleanup(arb.Close)

	worker1Done := make(chan struct{})
	var workerCount atomic.Int32
	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		Arbiter:        arb,
		HTTPClient:     srv.Client(),
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			n := workerCount.Add(1)
			var doneCh chan struct{}
			if n == 1 {
				doneCh = worker1Done
			}
			return &managedAudioWorker{
				engine:       engine,
				baseURL:      srv.URL,
				bearerToken:  "tok-p1-3-stopping",
				useGPU:       useGPU,
				loadedModels: map[string]bool{},
				done:         doneCh,
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	t.Cleanup(func() {
		select {
		case <-worker1Done:
		default:
			close(worker1Done)
		}
		_ = prov.Close(context.Background())
	})

	wavB64 := base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))
	if _, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDQwen3ASR8Bit,
		AudioWavBase64: wavB64,
	}); err != nil {
		t.Fatalf("initial MLX Transcribe: %v", err)
	}

	// Move MLX worker #1 into stopping state while keeping its process exit blocked.
	evictCtx, evictCancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
	evictErr := prov.unloadEngineWithWait(evictCtx, EngineMLXAudio)
	evictCancel()
	if !errors.Is(evictErr, context.DeadlineExceeded) {
		t.Fatalf("unloadEngineWithWait while worker1Done open err = %v, want DeadlineExceeded", evictErr)
	}

	detail := prov.residentMLXSnapshotDetail()
	if detail.Bytes != mlxBytes || detail.ReusableBytes != 0 {
		t.Fatalf("stopping MLX SnapshotDetail = (Bytes=%d ReusableBytes=%d), want (Bytes=%d ReusableBytes=0)",
			detail.Bytes, detail.ReusableBytes, mlxBytes)
	}

	// Second MLX admission MUST be refused 3/3 times (3.4 GB stopping + 3.4 GB new = 6.8 GB > 5 GB)!
	for i := range 3 {
		lease, leaseErr := arb.Acquire(context.Background(), LeaseRequest{
			Modality:             ModalityAudio,
			ModelID:              ModelIDQwen3ASR8Bit,
			ResidentProviderName: AudioMLXResidentProviderName,
			EstimatedPeakBytes:   mlxBytes,
		})
		if leaseErr == nil {
			lease.Release()
			t.Fatalf("attempt %d: admitted second MLX copy (6.8 GB) while stopping worker still alive on 5 GB budget", i+1)
		}
		if !errors.Is(leaseErr, ErrExceedsMemoryBudget) {
			t.Fatalf("attempt %d: err = %v, want ErrExceedsMemoryBudget", i+1, leaseErr)
		}
	}

	// Once stopping worker #1 actually exits and is reaped, second MLX admission succeeds cleanly.
	close(worker1Done)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if arb.Status().AudioResidentBytes == 0 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if got := arb.Status().AudioResidentBytes; got != 0 {
		t.Fatalf("AudioResidentBytes after worker1 reaped = %d, want 0", got)
	}
	if _, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDQwen3ASR8Bit,
		AudioWavBase64: wavB64,
	}); err != nil {
		t.Fatalf("MLX Transcribe after stopping worker reaped failed: %v", err)
	}
}

func TestR4_P1_4_MLXNotAdmittedWhileSherpaStartupBlocked(t *testing.T) {
	t.Parallel()

	const (
		budgetBytes uint64 = 4_000_000_000
		sherpaBytes uint64 = 1_288_490_188
		mlxBytes    uint64 = 3_400_000_000
	)

	t.Run("BlockedSherpaStartupPreventsMLXOvercommit", func(t *testing.T) {
		t.Parallel()
		sherpaEntered := make(chan struct{})
		releaseSherpa := make(chan struct{})
		var mlxStarts atomic.Int32

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"text":"ok","language":"en","duration_ms":50,"model":"lx-funasr-nano-int8","effective_device":"cpu"}`))
		}))
		defer srv.Close()

		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      budgetBytes,
			PinnedBytes:          0,
			UnloadTimeout:        120 * time.Millisecond,
		})
		t.Cleanup(arb.Close)

		prov, err := NewAudioProvider(AudioProviderConfig{
			StateDirectory: t.TempDir(),
			HostGOOS:       "darwin",
			HostGOARCH:     "arm64",
			Arbiter:        arb,
			HTTPClient:     srv.Client(),
			WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
				if engine == EngineSherpaONNX {
					close(sherpaEntered)
					<-releaseSherpa
				} else if engine == EngineMLXAudio {
					mlxStarts.Add(1)
				}
				return &managedAudioWorker{
					engine:       engine,
					baseURL:      srv.URL,
					bearerToken:  "tok-p1-4",
					useGPU:       useGPU,
					loadedModels: map[string]bool{},
				}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewAudioProvider: %v", err)
		}
		t.Cleanup(func() {
			select {
			case <-releaseSherpa:
			default:
				close(releaseSherpa)
			}
			_ = prov.Close(context.Background())
		})

		wavB64 := base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))
		sherpaDone := make(chan error, 1)
		go func() {
			_, sErr := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
				ModelID:        ModelIDFunASRNano,
				AudioWavBase64: wavB64,
			})
			sherpaDone <- sErr
		}()

		select {
		case <-sherpaEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for Sherpa WorkerStarter")
		}

		// While Sherpa startup is blocked, MLX admission (3.4 GB) MUST be refused cleanly
		// on a 4 GB budget (never admitting 5,976,980,376 bytes).
		for i := range 3 {
			_, mlxErr := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
				ModelID:        ModelIDQwen3ASR8Bit,
				AudioWavBase64: wavB64,
			})
			if mlxErr == nil {
				close(releaseSherpa)
				<-sherpaDone
				t.Fatalf("attempt %d: MLX admitted while Sherpa startup blocked on 4 GB budget", i+1)
			}
			if code, retryable, isArb := ArbiterErrorCode(mlxErr); !isArb || !retryable || code != CodeArbiterInsufficientHeadroom {
				close(releaseSherpa)
				<-sherpaDone
				t.Fatalf("attempt %d: MLX error = %v (code=%q retryable=%v isArb=%v), want typed arbiter refusal", i+1, mlxErr, code, retryable, isArb)
			}
			if st := arb.Status(); st.TotalResidentBytes > budgetBytes {
				close(releaseSherpa)
				<-sherpaDone
				t.Fatalf("TotalResidentBytes = %d exceeded 4 GB budget %d", st.TotalResidentBytes, budgetBytes)
			}
		}
		if mlxStarts.Load() != 0 {
			close(releaseSherpa)
			<-sherpaDone
			t.Fatalf("MLX WorkerStarter called %d times while Sherpa startup blocked, want 0", mlxStarts.Load())
		}

		close(releaseSherpa)
		if err := <-sherpaDone; err != nil {
			t.Fatalf("Sherpa Transcribe after release failed: %v", err)
		}
		// Now that Sherpa is resident and evictable, MLX cleanly evicts Sherpa and succeeds.
		if _, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
			ModelID:        ModelIDQwen3ASR8Bit,
			AudioWavBase64: wavB64,
		}); err != nil {
			t.Fatalf("MLX Transcribe after Sherpa finished failed: %v", err)
		}
		if st := arb.Status(); st.TotalResidentBytes != mlxBytes {
			t.Fatalf("post-eviction TotalResidentBytes = %d, want %d", st.TotalResidentBytes, mlxBytes)
		}
	})

	t.Run("ArbiterResnapshotsAfterEvictionRefusingUnfreedResident", func(t *testing.T) {
		t.Parallel()
		var evictCalls atomic.Int32
		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      budgetBytes,
			PinnedBytes:          0,
			UnloadTimeout:        time.Second,
		})
		t.Cleanup(arb.Close)

		// Register a provider whose Evict returns nil without actually freeing bytes.
		arb.RegisterResidentProvider("stubborn_sherpa", ResidentProvider{
			Modality: ModalityAudio,
			SnapshotDetail: func() ResidentProviderSnapshot {
				return ResidentProviderSnapshot{
					ModelID:      ModelIDFunASRNano,
					Bytes:        sherpaBytes,
					Active:       true,
					ActiveModels: []string{ModelIDFunASRNano},
				}
			},
			Evict: func(context.Context) error {
				evictCalls.Add(1)
				return nil
			},
		})

		lease, err := arb.Acquire(context.Background(), LeaseRequest{
			Modality:             ModalityAudio,
			ModelID:              ModelIDQwen3ASR8Bit,
			ResidentProviderName: AudioMLXResidentProviderName,
			EstimatedPeakBytes:   mlxBytes,
		})
		if lease != nil {
			lease.Release()
		}
		if !errors.Is(err, ErrExceedsMemoryBudget) {
			t.Fatalf("Acquire when Evict failed to free bytes err = %v, want ErrExceedsMemoryBudget", err)
		}
		if evictCalls.Load() != 1 {
			t.Fatalf("evictCalls = %d, want 1 (must not spin in eviction loop)", evictCalls.Load())
		}
	})
}

func TestR4_P1_5_FailedUnloadHTTP500RetainsFunASRAccountingUntilConfirmedOrReaped(t *testing.T) {
	t.Parallel()

	const (
		budgetBytes uint64 = 3 << 30 // 3 GiB
		llmBytes    uint64 = 2 << 30 // 2 GiB
		funasrBytes uint64 = 1_288_490_188
	)

	var unloadStatus atomic.Int32
	unloadStatus.Store(http.StatusInternalServerError)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/asr/transcribe":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"text":"ok","language":"en","duration_ms":50,"model":"lx-funasr-nano-int8","effective_device":"cpu"}`))
		case "/v1/unload":
			code := int(unloadStatus.Load())
			w.WriteHeader(code)
			_, _ = w.Write([]byte(`{"status":"unload"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      budgetBytes,
		PinnedBytes:          0,
		UnloadTimeout:        120 * time.Millisecond,
	})
	t.Cleanup(arb.Close)

	worker1Done := make(chan struct{})
	worker2Done := make(chan struct{})
	var spawnSeq atomic.Int32
	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		Arbiter:        arb,
		HTTPClient:     srv.Client(),
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			n := spawnSeq.Add(1)
			doneCh := worker1Done
			if n == 2 {
				doneCh = worker2Done
			}
			return &managedAudioWorker{
				engine:       engine,
				baseURL:      srv.URL,
				bearerToken:  "tok-p1-5",
				useGPU:       useGPU,
				loadedModels: map[string]bool{},
				done:         doneCh,
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	t.Cleanup(func() {
		for _, ch := range []chan struct{}{worker1Done, worker2Done} {
			select {
			case <-ch:
			default:
				close(ch)
			}
		}
		_ = prov.Close(context.Background())
	})

	wavB64 := base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))
	if _, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDFunASRNano,
		AudioWavBase64: wavB64,
	}); err != nil {
		t.Fatalf("FunASR Transcribe: %v", err)
	}

	// 1. /v1/unload returns HTTP 500 while worker stays alive -> FunASR MUST remain accounted!
	prov.UnloadModel(context.Background(), ModelIDFunASRNano)
	if st := arb.Status(); st.AudioResidentBytes != funasrBytes {
		t.Fatalf("AudioResidentBytes after HTTP 500 /v1/unload = %d, want %d", st.AudioResidentBytes, funasrBytes)
	}
	if adm, admErr := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
		ModelID:               "llm-2gib",
		EstimatedBytes:        llmBytes,
		DisallowResidentEvict: true,
	}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
		if adm != nil {
			adm.Release()
		}
		t.Fatalf("AdmitLLM(2 GiB) after HTTP 500 /v1/unload err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
	}

	// 2. Eviction under HTTP 500 MUST NOT drop bytes until worker subprocess actually exits (<-done)!
	evictCtx, evictCancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
	evictErr := prov.unloadEngineWithWait(evictCtx, EngineSherpaONNX)
	evictCancel()
	if !errors.Is(evictErr, context.DeadlineExceeded) {
		t.Fatalf("unloadEngineWithWait with blocked worker1Done err = %v, want DeadlineExceeded", evictErr)
	}
	if st := arb.Status(); st.AudioResidentBytes != funasrBytes {
		t.Fatalf("AudioResidentBytes before worker1Done closed = %d, want %d", st.AudioResidentBytes, funasrBytes)
	}

	// Once subprocess exits (close(worker1Done)), bytes drop to 0 and 2 GiB LLM is admitted!
	close(worker1Done)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if arb.Status().AudioResidentBytes == 0 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if st := arb.Status(); st.AudioResidentBytes != 0 {
		t.Fatalf("AudioResidentBytes after worker1Done closed = %d, want 0", st.AudioResidentBytes)
	}
	adm, err := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
		ModelID:               "llm-2gib",
		EstimatedBytes:        llmBytes,
		DisallowResidentEvict: true,
	})
	if err != nil {
		t.Fatalf("AdmitLLM(2 GiB) after worker exit failed: %v", err)
	}
	adm.Release()

	// 3. Confirmed HTTP 200 /v1/unload + exit also drops accounting cleanly.
	if _, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDFunASRNano,
		AudioWavBase64: wavB64,
	}); err != nil {
		t.Fatalf("second FunASR Transcribe: %v", err)
	}
	unloadStatus.Store(http.StatusOK)
	go func() {
		time.Sleep(20 * time.Millisecond)
		close(worker2Done)
	}()
	prov.UnloadModel(context.Background(), ModelIDFunASRNano)
	if st := arb.Status(); st.AudioResidentBytes != 0 {
		t.Fatalf("AudioResidentBytes after confirmed HTTP 200 unload + exit = %d, want 0", st.AudioResidentBytes)
	}
}

func TestR4_P2_1_RejectedSherpaStartupRetainsBytesUntilReaped(t *testing.T) {
	t.Parallel()

	const funasrBytes uint64 = 1_288_490_188

	starterEntered := make(chan struct{})
	releaseStarter := make(chan struct{})
	rejectedDone := make(chan struct{})

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      16 * giB,
		PinnedBytes:          0,
		UnloadTimeout:        5 * time.Second,
	})
	t.Cleanup(arb.Close)

	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		Arbiter:        arb,
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			close(starterEntered)
			<-releaseStarter
			return &managedAudioWorker{
				engine:       engine,
				baseURL:      "http://127.0.0.1:1",
				bearerToken:  "tok-p2-1",
				useGPU:       useGPU,
				loadedModels: map[string]bool{},
				done:         rejectedDone,
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	t.Cleanup(func() {
		select {
		case <-rejectedDone:
		default:
			close(rejectedDone)
		}
		_ = prov.Close(context.Background())
	})

	entry, ok := lookupAudioCatalog(ModelIDFunASRNano)
	if !ok {
		t.Fatal("missing catalog entry for ModelIDFunASRNano")
	}

	startDone := make(chan error, 1)
	go func() {
		_, _, sErr := prov.ensureWorker(context.Background(), entry)
		startDone <- sErr
	}()

	select {
	case <-starterEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for Sherpa WorkerStarter")
	}

	// Evict mid-startup (advancing sherpaEvictEpoch) so the worker returned by
	// WorkerStarter is rejected while its exit (rejectedDone) remains blocked.
	evictDone := make(chan error, 1)
	go func() {
		evictCtx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
		defer cancel()
		evictDone <- prov.unloadEngineWithWait(evictCtx, EngineSherpaONNX)
	}()

	// Wait until sherpaEvictEpoch has advanced before letting WorkerStarter return.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		prov.mu.Lock()
		ep := prov.sherpaEvictEpoch
		prov.mu.Unlock()
		if ep > 0 {
			break
		}
		time.Sleep(2 * time.Millisecond)
	}
	close(releaseStarter)

	// Poll continuously while rejectedDone is still open: bytes MUST stay >= 1,288,490,188.
	for range 20 {
		if got := arb.Status().AudioResidentBytes; got < funasrBytes {
			close(rejectedDone)
			t.Fatalf("rejected Sherpa startup dropped AudioResidentBytes to %d before exit, want >= %d", got, funasrBytes)
		}
		time.Sleep(5 * time.Millisecond)
	}
	<-evictDone
	if got := arb.Status().AudioResidentBytes; got < funasrBytes {
		close(rejectedDone)
		t.Fatalf("AudioResidentBytes after bounded evict while rejectedDone open = %d, want >= %d", got, funasrBytes)
	}

	// Once the rejected worker finishes exiting, accounting drops cleanly to 0.
	close(rejectedDone)
	select {
	case <-startDone:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for rejected ensureWorker to return")
	}
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if arb.Status().AudioResidentBytes == 0 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if got := arb.Status().AudioResidentBytes; got != 0 {
		t.Fatalf("AudioResidentBytes after rejected worker exited = %d, want 0", got)
	}
}

func TestR4_P2_2_AudioProviderCloseDoesNotReturnOrUnregisterBeforeDoneCloses(t *testing.T) {
	t.Parallel()

	workerDone := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"text":"ok","language":"en","duration_ms":50,"model":"lx-funasr-nano-int8","effective_device":"cpu"}`))
	}))
	defer srv.Close()

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      16 * giB,
		PinnedBytes:          0,
	})
	t.Cleanup(arb.Close)

	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		Arbiter:        arb,
		HTTPClient:     srv.Client(),
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			return &managedAudioWorker{
				engine:       engine,
				baseURL:      srv.URL,
				bearerToken:  "tok-p2-2-close",
				useGPU:       useGPU,
				loadedModels: map[string]bool{},
				done:         workerDone,
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	t.Cleanup(func() {
		select {
		case <-workerDone:
		default:
			close(workerDone)
		}
		_ = prov.Close(context.Background())
	})

	wavB64 := base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))
	if _, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDFunASRNano,
		AudioWavBase64: wavB64,
	}); err != nil {
		t.Fatalf("Transcribe: %v", err)
	}

	// Short timeout Close while workerDone is still open MUST return non-nil error
	// AND keep the provider registered with its resident bytes still accounted.
	shortCtx, cancel := context.WithTimeout(context.Background(), 80*time.Millisecond)
	closeErr := prov.Close(shortCtx)
	cancel()
	if !errors.Is(closeErr, context.DeadlineExceeded) {
		t.Fatalf("Close(shortCtx) while workerDone open = %v, want DeadlineExceeded", closeErr)
	}
	if !arb.HasResidentProviderForModality(ModalityAudio) {
		t.Fatal("AudioProvider unregistered from arbiter while workerDone was still open")
	}
	if got := arb.Status().AudioResidentBytes; got == 0 {
		t.Fatal("AudioResidentBytes dropped to 0 while workerDone was still open")
	}

	// Once workerDone closes, background reaper cleans up, unregisters, and Close returns nil.
	close(workerDone)
	if err := prov.Close(context.Background()); err != nil {
		t.Fatalf("Close after workerDone closed failed: %v", err)
	}
	if arb.HasResidentProviderForModality(ModalityAudio) {
		t.Fatal("AudioProvider remained registered on arbiter after workerDone closed")
	}
	if got := arb.Status().AudioResidentBytes; got != 0 {
		t.Fatalf("AudioResidentBytes after Close completed = %d, want 0", got)
	}
}

func TestR4_P2_3_EmptyProviderNameNeverMatchesRegisteredProvider(t *testing.T) {
	t.Parallel()

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      5 * giB,
		PinnedBytes:          0,
	})
	t.Cleanup(arb.Close)

	arb.RegisterResidentProvider("p1", ResidentProvider{
		Modality: ModalityAudio,
		SnapshotDetail: func() ResidentProviderSnapshot {
			return ResidentProviderSnapshot{
				ModelID:            "m1",
				Bytes:              2 * giB,
				ReusableBytes:      2 * giB,
				Active:             true,
				ActiveModels:       []string{"m1"},
				ReusableGeneration: "gen1",
				ReusableModels:     []string{"m1"},
			}
		},
	})

	// 1. Acquire with empty ResidentProviderName MUST credit 0 overlap bytes against "p1".
	lease, err := arb.Acquire(context.Background(), LeaseRequest{
		Modality:             ModalityAudio,
		ResidentProviderName: "",
		ModelID:              "m1",
		EstimatedPeakBytes:   2 * giB,
	})
	if err != nil {
		t.Fatalf("Acquire(empty ResidentProviderName): %v", err)
	}
	st := arb.Status()
	if st.ActiveAudioOverlapBytes != 0 || st.TotalResidentBytes != 4*giB {
		lease.Release()
		t.Fatalf("empty ResidentProviderName matched p1: ActiveAudioOverlapBytes=%d TotalResidentBytes=%d (want overlap=0 total=%d)",
			st.ActiveAudioOverlapBytes, st.TotalResidentBytes, 4*giB)
	}
	lease.Release()

	// 2. On a 3 GiB budget, AdmitResident with empty ProviderName MUST NOT dedupe against "p1".
	tight := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      3 * giB,
		PinnedBytes:          0,
	})
	t.Cleanup(tight.Close)
	tight.RegisterResidentProvider("p1", ResidentProvider{
		Modality: ModalityAudio,
		SnapshotDetail: func() ResidentProviderSnapshot {
			return ResidentProviderSnapshot{
				ModelID:            "m1",
				Bytes:              2 * giB,
				ReusableBytes:      2 * giB,
				Active:             true,
				ActiveModels:       []string{"m1"},
				ReusableGeneration: "gen1",
				ReusableModels:     []string{"m1"},
			}
		},
	})
	if adm, admErr := tight.AdmitResident(context.Background(), ResidentAdmissionRequest{
		ProviderName:     "",
		Modality:         ModalityAudio,
		ModelID:          "m1",
		Generation:       "gen1",
		IncrementalBytes: 2 * giB,
	}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
		if adm != nil {
			adm.Release()
		}
		t.Fatalf("AdmitResident(empty ProviderName) matched p1: err=%v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
	}
}

func TestR4_P2_4_ZeroByteActiveResidentRefusesUnknownSizePinnedLLM(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name     string
		provider func(active *atomic.Bool) ResidentProvider
	}{
		{
			name: "SnapshotDetailZeroBytesWithActiveModels",
			provider: func(active *atomic.Bool) ResidentProvider {
				return ResidentProvider{
					Modality: ModalityImage,
					SnapshotDetail: func() ResidentProviderSnapshot {
						if !active.Load() {
							return ResidentProviderSnapshot{}
						}
						return ResidentProviderSnapshot{
							Bytes:        0,
							ActiveModels: []string{"m1"},
						}
					},
				}
			},
		},
		{
			name: "SnapshotDetailZeroBytesWithActiveFlag",
			provider: func(active *atomic.Bool) ResidentProvider {
				return ResidentProvider{
					Modality: ModalityImage,
					SnapshotDetail: func() ResidentProviderSnapshot {
						return ResidentProviderSnapshot{
							Bytes:  0,
							Active: active.Load(),
						}
					},
				}
			},
		},
		{
			name: "LegacyMemoryBytesZeroWithActiveModelsCallback",
			provider: func(active *atomic.Bool) ResidentProvider {
				return ResidentProvider{
					Modality: ModalityImage,
					MemoryBytes: func() (string, uint64) {
						return "", 0
					},
					ActiveModels: func() []string {
						if !active.Load() {
							return nil
						}
						return []string{"m1"}
					},
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var active atomic.Bool
			active.Store(true)

			arb := NewMemoryArbiter(ArbiterConfig{PinnedBytes: 0})
			arb.hasCalibratedBudget = false
			t.Cleanup(arb.Close)

			arb.RegisterResidentProvider("zero_byte_active", tc.provider(&active))

			if adm, err := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
				ModelID:        "pinned-unknown",
				EstimatedBytes: 0,
				Pinned:         true,
			}); !errors.Is(err, ErrMemoryArbiterInsufficientHeadroom) {
				if adm != nil {
					adm.Release()
				}
				t.Fatalf("AdmitLLM(EstimatedBytes=0, Pinned=true) with zero-byte active resident err = %v, want ErrMemoryArbiterInsufficientHeadroom", err)
			}

			// Once inactive, uncalibrated host permits the single unknown-size load.
			active.Store(false)
			arb.NotifyResidentChanged()
			adm, err := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
				ModelID:        "pinned-unknown",
				EstimatedBytes: 0,
				Pinned:         true,
			})
			if err != nil {
				t.Fatalf("AdmitLLM after zero-byte resident went inactive failed: %v", err)
			}
			adm.Release()
		})
	}
}

type fakeOMLXDiskBackend struct {
	modelsDir  string
	embeddings []localmodels.OMLXEmbeddingModel
}

func (b *fakeOMLXDiskBackend) HandlesModel(row wire.LocalModel) bool {
	return row.Engine == localmodels.EngineOMLX
}

func (b *fakeOMLXDiskBackend) UnloadModel(context.Context, string) error {
	return nil
}

func (b *fakeOMLXDiskBackend) EmbeddingModels() []localmodels.OMLXEmbeddingModel {
	return b.embeddings
}

func TestR4_P2_6_PrimaryOMLXAndAuxiliaryDiskOnlySnapshotsResolveFullFootprint(t *testing.T) {
	t.Parallel()

	const wantFootprint uint64 = 1_500_000_000 // 1.5 GB each

	modelsDir := t.TempDir()
	for _, rel := range []string{"team/primary-disk-only", "team/aux-disk-only"} {
		dir := filepath.Join(modelsDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
		if err := os.WriteFile(filepath.Join(dir, ".complete.json"), []byte(`{"schema_version":2,"bytes_total":1500000000}`), 0o600); err != nil {
			t.Fatalf("write manifest %s: %v", dir, err)
		}
	}

	snap := wire.LocalModelsSnapshot{
		Available: true,
		Host: &wire.LocalModelHost{
			ModelsDir: modelsDir,
		},
		Models: []wire.LocalModel{
			{
				ID:          "team--primary-disk-only",
				Name:        "team/primary-disk-only",
				Engine:      localmodels.EngineOMLX,
				State:       "loaded",
				MemoryBytes: 0,
			},
		},
	}

	// 1. OMLXLLMController resolves 1.5 GB for BOTH primary oMLX and auxiliary rows.
	omlxCtrl := NewOMLXLLMController(
		&fakeOMLXDiskBackend{
			modelsDir: modelsDir,
			embeddings: []localmodels.OMLXEmbeddingModel{
				{
					ID:          "team--aux-disk-only",
					ServedModel: "team/aux-disk-only",
					State:       "loaded",
					VRAMBytes:   0,
					SizeBytes:   0,
				},
			},
		},
		func(context.Context) (wire.LocalModelsSnapshot, error) {
			return snap, nil
		},
	)
	omlxModels, err := omlxCtrl.LoadedModels(context.Background())
	if err != nil {
		t.Fatalf("OMLXLLMController.LoadedModels: %v", err)
	}
	omlxByID := make(map[string]uint64, len(omlxModels))
	for _, m := range omlxModels {
		omlxByID[m.ID] = m.MemoryBytes
	}
	if omlxByID["team--primary-disk-only"] != wantFootprint {
		t.Fatalf("OMLXLLMController primary MemoryBytes = %d, want %d (must not be 0)", omlxByID["team--primary-disk-only"], wantFootprint)
	}
	if omlxByID["team--aux-disk-only"] != wantFootprint {
		t.Fatalf("OMLXLLMController auxiliary MemoryBytes = %d, want %d (must not drop to 750 MB)", omlxByID["team--aux-disk-only"], wantFootprint)
	}

	// 2. SnapshotLLMController + MemoryArbiter.Status resolve 1.5 GB for BOTH primary and auxiliary rows.
	snapCtrl := NewSnapshotLLMController(
		func() *wire.LocalModelsSnapshot { return &snap },
		func(context.Context, string) error { return nil },
	).WithAuxiliaryModels(func() []LoadedModelInfo {
		return []LoadedModelInfo{
			{
				ID:          "team--aux-disk-only",
				Engine:      localmodels.EngineOMLX,
				MemoryBytes: 0,
				State:       "loaded",
			},
		}
	})
	snapModels, err := snapCtrl.LoadedModels(context.Background())
	if err != nil {
		t.Fatalf("SnapshotLLMController.LoadedModels: %v", err)
	}
	snapByID := make(map[string]uint64, len(snapModels))
	for _, m := range snapModels {
		snapByID[m.ID] = m.MemoryBytes
	}
	if snapByID["team--primary-disk-only"] != wantFootprint {
		t.Fatalf("SnapshotLLMController primary MemoryBytes = %d, want %d", snapByID["team--primary-disk-only"], wantFootprint)
	}
	if snapByID["team--aux-disk-only"] != wantFootprint {
		t.Fatalf("SnapshotLLMController auxiliary MemoryBytes = %d, want %d (must not drop to 750 MB)", snapByID["team--aux-disk-only"], wantFootprint)
	}

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      16 * giB,
		PinnedBytes:          0,
		LLM:                  snapCtrl,
	})
	t.Cleanup(arb.Close)
	if st := arb.Status(); st.LoadedLLMBytes != 2*wantFootprint {
		t.Fatalf("arbiter Status().LoadedLLMBytes = %d, want %d", st.LoadedLLMBytes, 2*wantFootprint)
	}
}

func TestR5_P1_1_LeasedMLXProtectedFromEvictionAndRevalidatesOverlapBeforeSpawn(t *testing.T) {
	t.Parallel()

	const (
		budgetBytes uint64 = 5_000_000_000
		mlxBytes    uint64 = 3_400_000_000
		llmBytes    uint64 = 2_000_000_000
	)

	var unloadCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/asr/transcribe":
			_, _ = w.Write([]byte(`{"text":"ok","language":"en","duration_ms":50,"model":"lx-qwen3-asr-1.7b-8bit","effective_device":"metal"}`))
		case "/v1/unload":
			unloadCalls.Add(1)
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"error":"unload failed"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      budgetBytes,
		PinnedBytes:          0,
		UnloadTimeout:        120 * time.Millisecond,
	})
	t.Cleanup(arb.Close)

	worker1Done := make(chan struct{})
	worker2Done := make(chan struct{})
	var spawnCount atomic.Int32
	var liveWorkers atomic.Int32
	var peakLiveWorkers atomic.Int32

	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		Arbiter:        arb,
		HTTPClient:     srv.Client(),
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			n := spawnCount.Add(1)
			cur := liveWorkers.Add(1)
			for {
				prev := peakLiveWorkers.Load()
				if cur <= prev || peakLiveWorkers.CompareAndSwap(prev, cur) {
					break
				}
			}
			doneCh := worker1Done
			if n >= 2 {
				doneCh = worker2Done
			}
			go func() {
				<-doneCh
				liveWorkers.Add(-1)
			}()
			return &managedAudioWorker{
				engine:       engine,
				baseURL:      srv.URL,
				bearerToken:  "tok-r5-p1-1",
				useGPU:       useGPU,
				loadedModels: map[string]bool{},
				done:         doneCh,
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	t.Cleanup(func() {
		for _, ch := range []chan struct{}{worker1Done, worker2Done} {
			select {
			case <-ch:
			default:
				close(ch)
			}
		}
		_ = prov.Close(context.Background())
	})

	wavB64 := base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))
	// 1. First MLX Transcribe loads worker #1 (3.4 GB on 5 GB budget).
	if _, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDQwen3ASR8Bit,
		AudioWavBase64: wavB64,
	}); err != nil {
		t.Fatalf("initial MLX Transcribe: %v", err)
	}
	if got := arb.Status().AudioResidentBytes; got != mlxBytes {
		t.Fatalf("initial AudioResidentBytes = %d, want %d", got, mlxBytes)
	}

	// 2. Hold MLX engine start gate so a second Transcribe pauses right after acquiring
	// its reusable-overlap arbiter lease and before acquireWorkerInternal locks p.mu.
	releaseMLXGate, gateErr := prov.engineStartGate(EngineMLXAudio).acquire(context.Background())
	if gateErr != nil {
		t.Fatalf("acquire MLX engine start gate: %v", gateErr)
	}
	defer releaseMLXGate()

	secondDone := make(chan error, 1)
	go func() {
		_, tErr := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
			ModelID:        ModelIDQwen3ASR8Bit,
			AudioWavBase64: wavB64,
		})
		secondDone <- tErr
	}()

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if st := arb.Status(); st.ActiveLeases == 1 && st.ActiveModality == string(ModalityAudio) {
			break
		}
		time.Sleep(2 * time.Millisecond)
	}
	if st := arb.Status(); st.ActiveLeases != 1 || st.TotalResidentBytes > budgetBytes {
		t.Fatalf("paused second Transcribe did not hold active MLX lease within budget: %+v", st)
	}

	// 3. Defense Layer 1 (arbiter.go): A concurrent 2 GB LLM admission MUST NOT
	// evict the actively leased MLX worker and MUST fail with insufficient headroom.
	if adm, admErr := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
		ModelID:        "llm-2gb",
		EstimatedBytes: llmBytes,
	}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
		if adm != nil {
			adm.Release()
		}
		t.Fatalf("AdmitLLM(2 GB) while MLX lease active err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
	}
	if unloadCalls.Load() != 0 {
		t.Fatalf("AdmitLLM triggered %d /v1/unload calls against leased MLX worker, want 0", unloadCalls.Load())
	}
	if st := arb.Status(); st.AudioResidentBytes != mlxBytes || st.TotalResidentBytes > budgetBytes {
		t.Fatalf("arbiter status after refused LLM admission = %+v", st)
	}

	// 4. Defense Layer 2 (audio_provider.go): Even if worker #1 moves to stopping
	// concurrently (with HTTP 500 /v1/unload and blocked exit) while the second
	// Transcribe is still paused under its stale overlap grant, resuming MUST
	// revalidate without overlap and refuse instead of spawning a second 3.4 GB worker.
	evictCtx, evictCancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
	evictErr := prov.unloadEngineWithWait(evictCtx, EngineMLXAudio)
	evictCancel()
	if !errors.Is(evictErr, context.DeadlineExceeded) {
		t.Fatalf("unloadEngineWithWait while worker1Done open err = %v, want DeadlineExceeded", evictErr)
	}
	if unloadCalls.Load() != 1 {
		t.Fatalf("expected 1 HTTP 500 /v1/unload from unloadEngineWithWait, got %d", unloadCalls.Load())
	}

	releaseMLXGate()

	var secondErr error
	select {
	case secondErr = <-secondDone:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for resumed second MLX Transcribe")
	}
	if secondErr == nil {
		t.Fatal("resumed second Transcribe succeeded by overcommitting 6.8 GB on 5 GB budget")
	}
	if code, retryable, isArb := ArbiterErrorCode(secondErr); !isArb || !retryable || code != CodeArbiterInsufficientHeadroom {
		t.Fatalf("resumed second Transcribe err = %v (code=%q retryable=%v isArb=%v), want CodeArbiterInsufficientHeadroom", secondErr, code, retryable, isArb)
	}
	if spawnCount.Load() != 1 {
		t.Fatalf("spawnCount = %d, want 1 (must not spawn a second MLX worker while worker #1 is stopping)", spawnCount.Load())
	}
	if peakLiveWorkers.Load() > 1 {
		t.Fatalf("peakLiveWorkers = %d, want <= 1 (peak concurrent MLX memory must stay <= 5 GB)", peakLiveWorkers.Load())
	}
	if st := arb.Status(); st.TotalResidentBytes > budgetBytes || st.AudioResidentBytes != mlxBytes {
		t.Fatalf("post-refusal status violated 5 GB invariant: %+v", st)
	}

	// 5. Once stopping worker #1 exits and is reaped, a fresh MLX Transcribe succeeds.
	close(worker1Done)
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if arb.Status().AudioResidentBytes == 0 && liveWorkers.Load() == 0 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if got := arb.Status().AudioResidentBytes; got != 0 {
		t.Fatalf("AudioResidentBytes after worker1 reaped = %d, want 0", got)
	}
	if _, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDQwen3ASR8Bit,
		AudioWavBase64: wavB64,
	}); err != nil {
		t.Fatalf("MLX Transcribe after worker1 reaped failed: %v", err)
	}
	if spawnCount.Load() != 2 || peakLiveWorkers.Load() != 1 {
		t.Fatalf("after clean recovery: spawnCount=%d peakLiveWorkers=%d, want 2 and 1", spawnCount.Load(), peakLiveWorkers.Load())
	}
	if st := arb.Status(); st.TotalResidentBytes != mlxBytes || st.TotalResidentBytes > budgetBytes {
		t.Fatalf("post-recovery TotalResidentBytes = %d, want %d (<= %d)", st.TotalResidentBytes, mlxBytes, budgetBytes)
	}
}

func TestR5_P1_2_DelayedUnloadHTTP200FencedByModelLoadGen(t *testing.T) {
	t.Parallel()

	const (
		budgetBytes   uint64 = 3 << 30 // 3 GiB = 3,221,225,472
		llmBytes      uint64 = 2 << 30 // 2 GiB = 2,147,483,648
		funasrBytes   uint64 = 1_288_490_188
		kokoroBytes   uint64 = 805_306_368
		combinedBytes uint64 = funasrBytes + kokoroBytes // 2,093,796,556
	)

	firstUnloadEntered := make(chan struct{})
	releaseFirstUnload := make(chan struct{})
	var unloadSeq atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/asr/transcribe":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"text":"ok","language":"en","duration_ms":50,"model":"lx-funasr-nano-int8","effective_device":"cpu"}`))
		case "/v1/tts/synthesize":
			w.Header().Set("Content-Type", "audio/wav")
			w.Header().Set("X-Audio-Sample-Rate", "24000")
			w.Header().Set("X-Audio-Duration-Ms", "100")
			w.Header().Set("X-Effective-Device", "cpu")
			_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00"))
		case "/v1/unload":
			if unloadSeq.Add(1) == 1 {
				close(firstUnloadEntered)
				<-releaseFirstUnload
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      budgetBytes,
		PinnedBytes:          0,
		UnloadTimeout:        5 * time.Second,
	})
	t.Cleanup(arb.Close)

	workerDone := make(chan struct{})
	var spawnCount atomic.Int32
	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		Arbiter:        arb,
		HTTPClient:     srv.Client(),
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			spawnCount.Add(1)
			return &managedAudioWorker{
				engine:       engine,
				baseURL:      srv.URL,
				bearerToken:  "tok-r5-p1-2",
				useGPU:       useGPU,
				loadedModels: map[string]bool{},
				done:         workerDone,
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	t.Cleanup(func() {
		select {
		case <-releaseFirstUnload:
		default:
			close(releaseFirstUnload)
		}
		select {
		case <-workerDone:
		default:
			close(workerDone)
		}
		_ = prov.Close(context.Background())
	})

	wavB64 := base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))
	// 1. Load FunASR on the Sherpa worker.
	if _, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDFunASRNano,
		AudioWavBase64: wavB64,
	}); err != nil {
		t.Fatalf("initial FunASR Transcribe: %v", err)
	}

	// 2. Start /v1/unload for FunASR and hold its HTTP 200 response in flight.
	unloadDone := make(chan struct{})
	go func() {
		defer close(unloadDone)
		prov.UnloadModel(context.Background(), ModelIDFunASRNano)
	}()
	select {
	case <-firstUnloadEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for FunASR /v1/unload request")
	}

	// 3. While /v1/unload is delayed in flight, load Kokoro AND reload FunASR on
	// the SAME Sherpa worker (2,093,796,556 bytes on 3 GiB budget).
	if _, err := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
		ModelID: ModelIDKokoroV11,
		Input:   "hello",
	}); err != nil {
		t.Fatalf("Kokoro Synthesize during delayed FunASR unload: %v", err)
	}
	if _, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDFunASRNano,
		AudioWavBase64: wavB64,
	}); err != nil {
		t.Fatalf("FunASR reload Transcribe during delayed FunASR unload: %v", err)
	}
	if spawnCount.Load() != 1 {
		t.Fatalf("expected single shared Sherpa worker, got %d spawns", spawnCount.Load())
	}

	// 4. Release the stale HTTP 200 /v1/unload reply and wait for UnloadModel to finish.
	close(releaseFirstUnload)
	select {
	case <-unloadDone:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for delayed UnloadModel to return")
	}

	// 5. Stale /v1/unload MUST NOT clear FunASR: AudioResidentBytes stays at 2,093,796,556
	// and a competing 2 GiB LLM load MUST be refused on the 3 GiB budget.
	if st := arb.Status(); st.AudioResidentBytes != combinedBytes {
		t.Fatalf("AudioResidentBytes after stale HTTP 200 /v1/unload = %d, want %d", st.AudioResidentBytes, combinedBytes)
	}
	if adm, admErr := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
		ModelID:               "llm-2gib",
		EstimatedBytes:        llmBytes,
		DisallowResidentEvict: true,
	}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
		if adm != nil {
			adm.Release()
		}
		t.Fatalf("AdmitLLM(2 GiB) after stale FunASR /v1/unload err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
	}

	// 6. A fresh UnloadModel(FunASR) with no subsequent reload cleanly drops FunASR
	// to Kokoro-only (805,306,368 bytes), freeing room for the 2 GiB LLM.
	prov.UnloadModel(context.Background(), ModelIDFunASRNano)
	if st := arb.Status(); st.AudioResidentBytes != kokoroBytes {
		t.Fatalf("AudioResidentBytes after fresh FunASR unload = %d, want %d", st.AudioResidentBytes, kokoroBytes)
	}
	adm, err := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
		ModelID:               "llm-2gib",
		EstimatedBytes:        llmBytes,
		DisallowResidentEvict: true,
	})
	if err != nil {
		t.Fatalf("AdmitLLM(2 GiB) after fresh FunASR unload failed: %v", err)
	}
	adm.Release()
}

func TestR5_P2_1_CanceledStartupRetainedThroughDoneBeforeCloseUnregisters(t *testing.T) {
	t.Parallel()

	const funasrBytes uint64 = 1_288_490_188

	t.Run("RealSpawnWorkerStdoutHeldPastGrace", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX script subprocess stdout holder test runs on Unix")
		}

		rootDir := t.TempDir()
		stateDir := filepath.Join(rootDir, "state")
		baseDir := filepath.Join(rootDir, "base")
		toolsDir := filepath.Join(rootDir, "tools")
		modDir := filepath.Join(rootDir, "mod")
		for _, dir := range []string{stateDir, baseDir, toolsDir, modDir} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatalf("mkdir %s: %v", dir, err)
			}
		}

		// Populate required FunASR files so preflightReady and verifyManagedAudioEngine pass.
		funasrEntry, ok := lookupAudioCatalog(ModelIDFunASRNano)
		if !ok {
			t.Fatal("missing catalog entry for ModelIDFunASRNano")
		}
		modelDir := filepath.Join(baseDir, "multimodal", EngineSherpaONNX, funasrEntry.DirName)
		for _, rel := range requiredAudioModelFiles(ModelIDFunASRNano) {
			full := filepath.Join(modelDir, filepath.FromSlash(rel))
			if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
				t.Fatalf("mkdir %s: %v", full, err)
			}
			if err := os.WriteFile(full, []byte("weights"), 0o600); err != nil {
				t.Fatalf("write %s: %v", full, err)
			}
		}

		venvBin := filepath.Join(toolsDir, "multimodal", EngineSherpaONNX, "venv", "bin")
		if err := os.MkdirAll(venvBin, 0o700); err != nil {
			t.Fatalf("mkdir venvBin: %v", err)
		}
		cliPath := filepath.Join(venvBin, "sherpa-onnx-cli")
		if err := os.WriteFile(cliPath, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatalf("write sherpa-onnx-cli: %v", err)
		}

		startedFile := filepath.Join(rootDir, "started")
		holdFile := filepath.Join(rootDir, "hold")
		if err := os.WriteFile(holdFile, []byte("hold"), 0o600); err != nil {
			t.Fatalf("write holdFile: %v", err)
		}
		t.Cleanup(func() { _ = os.Remove(holdFile) })

		// Fake python worker double-forks a detached stdout holder with scrubbed
		// env so stdout (fd 1) stays open past spawnWorker's 2s cancel wait
		// window until holdFile is removed.
		fakePython := fmt.Sprintf(`#!/usr/bin/env python3
import os, subprocess, sys, time
hold = %q
started = %q
pid = os.fork()
if pid == 0:
    os.setsid()
    holder = subprocess.Popen(
        [
            sys.executable,
            "-c",
            "import os, sys, time\nend = time.time() + 30\n"
            "while os.path.exists(sys.argv[1]) and time.time() < end:\n    time.sleep(0.05)\n",
            hold,
        ],
        env={"PATH": os.environ.get("PATH", "/usr/bin:/bin")},
        start_new_session=True,
        stdin=subprocess.DEVNULL,
        stdout=1,
        stderr=subprocess.DEVNULL,
        close_fds=True,
    )
    with open(started, "w", encoding="utf-8") as fh:
        fh.write(str(holder.pid))
    os._exit(0)
os.waitpid(pid, 0)
while os.path.exists(hold):
    time.sleep(0.05)
`, holdFile, startedFile)
		pyPath := filepath.Join(venvBin, "python")
		if err := os.WriteFile(pyPath, []byte(fakePython), 0o700); err != nil {
			t.Fatalf("write fake python: %v", err)
		}

		mgr, err := NewManager(ManagerConfig{
			StateDirectory:  stateDir,
			BaseDirectory:   baseDir,
			ToolsDirectory:  toolsDir,
			ModuleDirectory: modDir,
		})
		if err != nil {
			t.Fatalf("NewManager: %v", err)
		}

		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      16 * giB,
			PinnedBytes:          0,
		})
		t.Cleanup(arb.Close)

		prov, err := NewAudioProvider(AudioProviderConfig{
			Manager:        mgr,
			StateDirectory: stateDir,
			Arbiter:        arb,
		})
		if err != nil {
			t.Fatalf("NewAudioProvider: %v", err)
		}
		t.Cleanup(func() {
			_ = os.Remove(holdFile)
			_ = prov.Close(context.Background())
		})

		startCtx, startCancel := context.WithCancel(context.Background())
		startErrCh := make(chan error, 1)
		go func() {
			_, _, sErr := prov.ensureWorker(startCtx, funasrEntry)
			startErrCh <- sErr
		}()

		waitForFile(t, startedFile, 10*time.Second)
		startCancel()

		// Wait for ensureWorker to return after its 2s grace window while stdout is still held open.
		select {
		case sErr := <-startErrCh:
			if !errors.Is(sErr, context.Canceled) {
				t.Fatalf("canceled ensureWorker err = %v, want context.Canceled", sErr)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("timed out waiting for canceled ensureWorker to return")
		}

		// Even past the 2s cancel window, stdout/done is still open -> bytes stay
		// accounted and Close(shortCtx) MUST NOT return nil or unregister.
		if got := arb.Status().AudioResidentBytes; got < funasrBytes {
			t.Fatalf("AudioResidentBytes while canceled startup stdout open = %d, want >= %d", got, funasrBytes)
		}
		shortCtx, shortCancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
		closeErr := prov.Close(shortCtx)
		shortCancel()
		if !errors.Is(closeErr, context.DeadlineExceeded) {
			t.Fatalf("Close(shortCtx) while canceled startup stdout open = %v, want DeadlineExceeded", closeErr)
		}
		if !arb.HasResidentProviderForModality(ModalityAudio) {
			t.Fatal("AudioProvider unregistered from arbiter while canceled startup stdout was still open")
		}

		// Release the stdout holder -> child exits -> Close returns nil and unregisters cleanly.
		if err := os.Remove(holdFile); err != nil {
			t.Fatalf("remove holdFile: %v", err)
		}
		finalCtx, finalCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer finalCancel()
		if err := prov.Close(finalCtx); err != nil {
			t.Fatalf("Close after canceled startup exited failed: %v", err)
		}
		if arb.HasResidentProviderForModality(ModalityAudio) {
			t.Fatal("AudioProvider remained registered on arbiter after canceled startup exited")
		}
		if got := arb.Status().AudioResidentBytes; got != 0 {
			t.Fatalf("AudioResidentBytes after Close completed = %d, want 0", got)
		}
	})
}

func TestR5_P2_2_RejectedSherpaStartupImmediateExitNeverLeaksStoppingWorkers(t *testing.T) {
	t.Parallel()

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      16 * giB,
		PinnedBytes:          0,
		UnloadTimeout:        5 * time.Second,
	})
	t.Cleanup(arb.Close)

	var (
		gateMu    sync.Mutex
		enteredCh chan struct{}
		releaseCh chan struct{}
	)
	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		Arbiter:        arb,
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			gateMu.Lock()
			ent := enteredCh
			rel := releaseCh
			gateMu.Unlock()
			close(ent)
			<-rel
			// Immediate process exit: done channel is already closed on return.
			done := make(chan struct{})
			close(done)
			return &managedAudioWorker{
				engine:       engine,
				baseURL:      "http://127.0.0.1:1",
				bearerToken:  "tok-r5-p2-2",
				useGPU:       useGPU,
				loadedModels: map[string]bool{},
				done:         done,
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	t.Cleanup(func() { _ = prov.Close(context.Background()) })

	entry, ok := lookupAudioCatalog(ModelIDFunASRNano)
	if !ok {
		t.Fatal("missing catalog entry for ModelIDFunASRNano")
	}

	const iterations = 200
	for i := range iterations {
		ent := make(chan struct{})
		rel := make(chan struct{})
		gateMu.Lock()
		enteredCh = ent
		releaseCh = rel
		gateMu.Unlock()

		startDone := make(chan error, 1)
		go func() {
			_, _, sErr := prov.ensureWorker(context.Background(), entry)
			startDone <- sErr
		}()

		select {
		case <-ent:
		case <-time.After(5 * time.Second):
			t.Fatalf("iter %d: timed out waiting for WorkerStarter", i)
		}

		// Advance sherpaEvictEpoch mid-startup so the immediately-exited worker
		// is rejected and handed to registerStopLocked + waitReaped.
		prov.mu.Lock()
		prov.sherpaEvictEpoch++
		prov.mu.Unlock()
		close(rel)

		select {
		case sErr := <-startDone:
			if sErr == nil {
				t.Fatalf("iter %d: expected rejected startup error, got nil", i)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("iter %d: timed out waiting for rejected ensureWorker", i)
		}

		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			prov.mu.Lock()
			stoppingLen := len(prov.stoppingWorkers)
			prov.mu.Unlock()
			if stoppingLen == 0 && arb.Status().AudioResidentBytes == 0 {
				break
			}
			time.Sleep(time.Millisecond)
		}
		prov.mu.Lock()
		stoppingLen := len(prov.stoppingWorkers)
		prov.mu.Unlock()
		if stoppingLen != 0 || arb.Status().AudioResidentBytes != 0 {
			t.Fatalf("iter %d: leaked stopping worker (len=%d, AudioResidentBytes=%d)", i, stoppingLen, arb.Status().AudioResidentBytes)
		}
	}
}

func TestR5_P2_3_CloseClosesManagerAndUnsubscribesBeforeCloseDoneAfterTimeout(t *testing.T) {
	t.Parallel()

	workerDone := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"text":"ok","language":"en","duration_ms":50,"model":"lx-funasr-nano-int8","effective_device":"cpu"}`))
	}))
	defer srv.Close()

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      16 * giB,
		PinnedBytes:          0,
	})
	t.Cleanup(arb.Close)

	prov, err := NewAudioProvider(AudioProviderConfig{
		StateDirectory: t.TempDir(),
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		Arbiter:        arb,
		HTTPClient:     srv.Client(),
		WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
			return &managedAudioWorker{
				engine:       engine,
				baseURL:      srv.URL,
				bearerToken:  "tok-r5-p2-3",
				useGPU:       useGPU,
				loadedModels: map[string]bool{},
				done:         workerDone,
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	t.Cleanup(func() {
		select {
		case <-workerDone:
		default:
			close(workerDone)
		}
		_ = prov.Close(context.Background())
	})

	if prov.manager == nil {
		t.Fatal("expected AudioProvider to own a non-nil Manager")
	}
	prov.manager.mu.Lock()
	initClosed := prov.manager.closed
	initUnsub := prov.manager.unsubAirgap
	prov.manager.mu.Unlock()
	if initClosed || initUnsub == nil {
		t.Fatalf("before Close: manager.closed=%v unsubAirgap_nil=%v, want false and non-nil", initClosed, initUnsub == nil)
	}

	wavB64 := base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))
	if _, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
		ModelID:        ModelIDFunASRNano,
		AudioWavBase64: wavB64,
	}); err != nil {
		t.Fatalf("Transcribe: %v", err)
	}

	// 1. First Close(shortCtx) times out while workerDone is still open.
	shortCtx, shortCancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
	firstErr := prov.Close(shortCtx)
	shortCancel()
	if !errors.Is(firstErr, context.DeadlineExceeded) {
		t.Fatalf("first Close(shortCtx) err = %v, want DeadlineExceeded", firstErr)
	}
	if !arb.HasResidentProviderForModality(ModalityAudio) {
		t.Fatal("AudioProvider unregistered before workerDone closed")
	}

	// 2. Unblock worker exit and call second Close(ctx) -> MUST return nil,
	// unregister from arbiter, AND leave p.manager closed and unsubscribed.
	close(workerDone)
	longCtx, longCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer longCancel()
	if err := prov.Close(longCtx); err != nil {
		t.Fatalf("second Close(longCtx) failed: %v", err)
	}
	if arb.HasResidentProviderForModality(ModalityAudio) {
		t.Fatal("AudioProvider remained registered on arbiter after second Close")
	}
	if got := arb.Status().AudioResidentBytes; got != 0 {
		t.Fatalf("AudioResidentBytes after second Close = %d, want 0", got)
	}
	prov.manager.mu.Lock()
	mgrClosed := prov.manager.closed
	mgrUnsubNil := prov.manager.unsubAirgap == nil
	prov.manager.mu.Unlock()
	if !mgrClosed || !mgrUnsubNil {
		t.Fatalf("after second Close: manager.closed=%v unsubAirgap_nil=%v, want true and true", mgrClosed, mgrUnsubNil)
	}
}

func TestR6_P1_1_SherpaCancelledASRAfterLoadRetainsFunASRCharge(t *testing.T) {
	t.Parallel()

	const (
		kokoroBytes   uint64 = 805_306_368
		funasrBytes   uint64 = 1_288_490_188
		combinedBytes uint64 = kokoroBytes + funasrBytes // 2,093,796,556
		llm14GiB      uint64 = 14 * giB
	)

	wavB64 := base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))

	t.Run("CancelledAfterFunASRLoadRetainsChargeAndGates14GiB", func(t *testing.T) {
		t.Parallel()

		var stateMu sync.Mutex
		serverLoaded := map[string]bool{}
		funasrLoadedCh := make(chan struct{})
		var funasrLoadedOnce sync.Once
		var unloadCalls atomic.Int32
		serverDone := make(chan struct{})

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/tts/synthesize":
				stateMu.Lock()
				serverLoaded[ModelIDKokoroV11] = true
				stateMu.Unlock()
				w.Header().Set("Content-Type", "audio/wav")
				w.Header().Set("X-Audio-Sample-Rate", "24000")
				w.Header().Set("X-Audio-Duration-Ms", "100")
				w.Header().Set("X-Effective-Device", "cpu")
				_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00"))
			case "/v1/asr/transcribe":
				_, _ = io.Copy(io.Discard, r.Body)
				// Simulate worker loading FunASR into RAM before caller cancels mid-decode.
				stateMu.Lock()
				serverLoaded[ModelIDFunASRNano] = true
				stateMu.Unlock()
				funasrLoadedOnce.Do(func() { close(funasrLoadedCh) })
				select {
				case <-r.Context().Done():
				case <-serverDone:
				}
			case "/health":
				stateMu.Lock()
				loaded := make([]string, 0, len(serverLoaded))
				for id, ok := range serverLoaded {
					if ok {
						loaded = append(loaded, id)
					}
				}
				stateMu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok":            true,
					"engine":        EngineSherpaONNX,
					"active_model":  ModelIDFunASRNano,
					"loaded_models": loaded,
				})
			case "/v1/unload":
				unloadCalls.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"ok":true}`))
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()
		defer close(serverDone)

		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      Default24GBSafeBudgetBytes,
			PinnedBytes:          0,
			UnloadTimeout:        150 * time.Millisecond,
		})
		t.Cleanup(arb.Close)

		workerDone := make(chan struct{})
		prov, err := NewAudioProvider(AudioProviderConfig{
			StateDirectory: t.TempDir(),
			HostGOOS:       "darwin",
			HostGOARCH:     "arm64",
			Arbiter:        arb,
			HTTPClient:     srv.Client(),
			WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
				return &managedAudioWorker{
					engine:       engine,
					baseURL:      srv.URL,
					bearerToken:  "tok-r6-p1-1",
					useGPU:       useGPU,
					loadedModels: map[string]bool{},
					done:         workerDone,
				}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewAudioProvider: %v", err)
		}
		t.Cleanup(func() {
			select {
			case <-workerDone:
			default:
				close(workerDone)
			}
			_ = prov.Close(context.Background())
		})

		// 1. Load Kokoro on Sherpa worker (805,306,368 bytes).
		if _, err := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
			ModelID: ModelIDKokoroV11,
			Input:   "hello",
		}); err != nil {
			t.Fatalf("Kokoro Synthesize: %v", err)
		}
		if got := arb.Status().AudioResidentBytes; got != kokoroBytes {
			t.Fatalf("AudioResidentBytes after Kokoro = %d, want %d", got, kokoroBytes)
		}

		// 2. Dispatch FunASR ASR, wait until FunASR loads into worker RAM, then cancel mid-flight.
		asrCtx, asrCancel := context.WithCancel(context.Background())
		asrErrCh := make(chan error, 1)
		go func() {
			_, tErr := prov.Transcribe(asrCtx, localmodels.SpeechTranscribeRequest{
				ModelID:        ModelIDFunASRNano,
				AudioWavBase64: wavB64,
			})
			asrErrCh <- tErr
		}()
		select {
		case <-funasrLoadedCh:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for FunASR to load on Sherpa worker")
		}
		asrCancel()
		select {
		case tErr := <-asrErrCh:
			if tErr == nil {
				t.Fatal("expected error from cancelled FunASR Transcribe, got nil")
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for cancelled FunASR Transcribe to return")
		}

		// 3. FunASR charge MUST remain accounted alongside Kokoro (2,093,796,556 bytes).
		if got := arb.Status().AudioResidentBytes; got != combinedBytes {
			t.Fatalf("AudioResidentBytes after cancelled FunASR = %d, want %d", got, combinedBytes)
		}

		// 4. 14 GiB load with eviction disallowed MUST be refused (14 GiB + 2.09 GB > 15.5 GiB).
		if adm, admErr := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
			ModelID:               "llm-14gib",
			EstimatedBytes:        llm14GiB,
			DisallowResidentEvict: true,
		}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
			if adm != nil {
				adm.Release()
			}
			t.Fatalf("AdmitLLM(14 GiB, DisallowResidentEvict) err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
		}

		// 5. Even with eviction enabled (AdmitModelLoad), 14 GiB MUST NOT overcommit
		// the 15.5 GiB ceiling while the Sherpa worker has not exited and been reaped.
		if grant, admErr := arb.AdmitModelLoad(context.Background(), localmodels.MemoryAdmissionRequest{
			ModelID:        "llm-14gib",
			EstimatedBytes: llm14GiB,
		}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
			if grant != nil {
				grant.Release()
			}
			t.Fatalf("AdmitModelLoad(14 GiB) while Sherpa unreaped err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
		}
		if unloadCalls.Load() < 1 {
			t.Fatalf("expected AdmitModelLoad(14 GiB) to trigger Sherpa eviction, got %d /v1/unload calls", unloadCalls.Load())
		}

		// 6. Once the Sherpa worker exits and is reaped, 14 GiB succeeds cleanly.
		close(workerDone)
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if arb.Status().AudioResidentBytes == 0 {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		if got := arb.Status().AudioResidentBytes; got != 0 {
			t.Fatalf("AudioResidentBytes after Sherpa reap = %d, want 0", got)
		}
		grant, err := arb.AdmitModelLoad(context.Background(), localmodels.MemoryAdmissionRequest{
			ModelID:        "llm-14gib",
			EstimatedBytes: llm14GiB,
		})
		if err != nil {
			t.Fatalf("AdmitModelLoad(14 GiB) after Sherpa reap failed: %v", err)
		}
		grant.Release()
	})

	t.Run("HealthErrorOrMissingLoadedModelsRetainsCharge", func(t *testing.T) {
		t.Parallel()

		for _, tc := range []struct {
			name       string
			healthCode int
			healthBody string
		}{
			{name: "health_500", healthCode: http.StatusInternalServerError, healthBody: `{"error":"boom"}`},
			{name: "health_missing_loaded_models", healthCode: http.StatusOK, healthBody: `{"ok":true,"engine":"sherpa-onnx"}`},
			{name: "health_null_loaded_models", healthCode: http.StatusOK, healthBody: `{"ok":true,"loaded_models":null}`},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				asrEntered := make(chan struct{})
				var once sync.Once
				serverDone := make(chan struct{})
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					switch r.URL.Path {
					case "/v1/tts/synthesize":
						w.Header().Set("Content-Type", "audio/wav")
						w.Header().Set("X-Audio-Sample-Rate", "24000")
						w.Header().Set("X-Audio-Duration-Ms", "100")
						w.Header().Set("X-Effective-Device", "cpu")
						_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00"))
					case "/v1/asr/transcribe":
						_, _ = io.Copy(io.Discard, r.Body)
						once.Do(func() { close(asrEntered) })
						select {
						case <-r.Context().Done():
						case <-serverDone:
						}
					case "/health":
						w.Header().Set("Content-Type", "application/json")
						w.WriteHeader(tc.healthCode)
						_, _ = w.Write([]byte(tc.healthBody))
					default:
						w.WriteHeader(http.StatusNotFound)
					}
				}))
				defer srv.Close()
				defer close(serverDone)

				arb := NewMemoryArbiter(ArbiterConfig{
					HostTotalMemoryBytes: 24 * giB,
					SafeBudgetBytes:      Default24GBSafeBudgetBytes,
					PinnedBytes:          0,
				})
				t.Cleanup(arb.Close)

				workerDone := make(chan struct{})
				prov, err := NewAudioProvider(AudioProviderConfig{
					StateDirectory: t.TempDir(),
					HostGOOS:       "darwin",
					HostGOARCH:     "arm64",
					Arbiter:        arb,
					HTTPClient:     srv.Client(),
					WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
						return &managedAudioWorker{
							engine:       engine,
							baseURL:      srv.URL,
							bearerToken:  "tok-r6-p1-1-hc",
							useGPU:       useGPU,
							loadedModels: map[string]bool{},
							done:         workerDone,
						}, nil
					},
				})
				if err != nil {
					t.Fatalf("NewAudioProvider: %v", err)
				}
				t.Cleanup(func() {
					close(workerDone)
					_ = prov.Close(context.Background())
				})

				if _, err := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
					ModelID: ModelIDKokoroV11,
					Input:   "hello",
				}); err != nil {
					t.Fatalf("Kokoro Synthesize: %v", err)
				}

				asrCtx, asrCancel := context.WithCancel(context.Background())
				errCh := make(chan error, 1)
				go func() {
					_, tErr := prov.Transcribe(asrCtx, localmodels.SpeechTranscribeRequest{
						ModelID:        ModelIDFunASRNano,
						AudioWavBase64: wavB64,
					})
					errCh <- tErr
				}()
				<-asrEntered
				asrCancel()
				if tErr := <-errCh; tErr == nil {
					t.Fatal("expected cancelled Transcribe error")
				}
				if got := arb.Status().AudioResidentBytes; got != combinedBytes {
					t.Fatalf("%s: AudioResidentBytes = %d, want %d (must fail closed)", tc.name, got, combinedBytes)
				}
			})
		}
	})

	t.Run("HealthConfirmsNotLoadedClearsAtMatchingGenAndFencesStaleGen", func(t *testing.T) {
		t.Parallel()

		var (
			gateMu              sync.Mutex
			asrShouldFail       = true
			blockNextHealth     bool
			healthEnteredCh     chan struct{}
			releaseHealthCh     chan struct{}
			serverFunasrLoaded  bool
			healthPayloadLoaded []string
		)

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/tts/synthesize":
				w.Header().Set("Content-Type", "audio/wav")
				w.Header().Set("X-Audio-Sample-Rate", "24000")
				w.Header().Set("X-Audio-Duration-Ms", "100")
				w.Header().Set("X-Effective-Device", "cpu")
				_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00"))
			case "/v1/asr/transcribe":
				gateMu.Lock()
				failNow := asrShouldFail
				gateMu.Unlock()
				if failNow {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusBadRequest)
					_, _ = w.Write([]byte(`{"code":"INVALID_AUDIO","error":"rejected before model load"}`))
					return
				}
				gateMu.Lock()
				serverFunasrLoaded = true
				gateMu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"text":"ok","language":"en","duration_ms":50,"model":"lx-funasr-nano-int8","effective_device":"cpu"}`))
			case "/health":
				gateMu.Lock()
				block := blockNextHealth
				ent := healthEnteredCh
				rel := releaseHealthCh
				snapshotLoaded := append([]string(nil), healthPayloadLoaded...)
				if len(snapshotLoaded) == 0 {
					snapshotLoaded = []string{ModelIDKokoroV11}
					if serverFunasrLoaded {
						snapshotLoaded = append(snapshotLoaded, ModelIDFunASRNano)
					}
				}
				if block {
					blockNextHealth = false
				}
				gateMu.Unlock()
				if block {
					close(ent)
					<-rel
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok":            true,
					"engine":        EngineSherpaONNX,
					"active_model":  ModelIDKokoroV11,
					"loaded_models": snapshotLoaded,
				})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()

		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      Default24GBSafeBudgetBytes,
			PinnedBytes:          0,
		})
		t.Cleanup(arb.Close)

		workerDone := make(chan struct{})
		prov, err := NewAudioProvider(AudioProviderConfig{
			StateDirectory: t.TempDir(),
			HostGOOS:       "darwin",
			HostGOARCH:     "arm64",
			Arbiter:        arb,
			HTTPClient:     srv.Client(),
			WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
				return &managedAudioWorker{
					engine:       engine,
					baseURL:      srv.URL,
					bearerToken:  "tok-r6-p1-1-gen",
					useGPU:       useGPU,
					loadedModels: map[string]bool{},
					done:         workerDone,
				}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewAudioProvider: %v", err)
		}
		t.Cleanup(func() {
			close(workerDone)
			_ = prov.Close(context.Background())
		})

		// 1. Load Kokoro -> 805,306,368 bytes.
		if _, err := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
			ModelID: ModelIDKokoroV11,
			Input:   "hello",
		}); err != nil {
			t.Fatalf("Kokoro Synthesize: %v", err)
		}

		// 2. FunASR fails BEFORE loading; /health confirms only Kokoro loaded at matching gen -> clears cleanly!
		if _, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
			ModelID:        ModelIDFunASRNano,
			AudioWavBase64: wavB64,
		}); err == nil {
			t.Fatal("expected pre-load FunASR error")
		}
		if got := arb.Status().AudioResidentBytes; got != kokoroBytes {
			t.Fatalf("AudioResidentBytes after /health confirmed FunASR unloaded = %d, want %d", got, kokoroBytes)
		}
		adm, err := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
			ModelID:               "llm-14gib",
			EstimatedBytes:        llm14GiB,
			DisallowResidentEvict: true,
		})
		if err != nil {
			t.Fatalf("AdmitLLM(14 GiB) after clean FunASR reconciliation failed: %v", err)
		}
		adm.Release()

		// 3. Generation fencing: start a failing FunASR call whose /health (saying
		// FunASR NOT loaded) stalls in flight while a newer FunASR call succeeds.
		ent := make(chan struct{})
		rel := make(chan struct{})
		gateMu.Lock()
		asrShouldFail = true
		blockNextHealth = true
		healthEnteredCh = ent
		releaseHealthCh = rel
		healthPayloadLoaded = []string{ModelIDKokoroV11}
		gateMu.Unlock()

		staleCallDone := make(chan error, 1)
		go func() {
			_, tErr := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
				ModelID:        ModelIDFunASRNano,
				AudioWavBase64: wavB64,
			})
			staleCallDone <- tErr
		}()

		select {
		case <-ent:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for stale /health probe to enter handler")
		}

		// While stale /health is in flight, a fresh FunASR Transcribe succeeds and bumps modelLoadGen.
		gateMu.Lock()
		asrShouldFail = false
		gateMu.Unlock()
		if _, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
			ModelID:        ModelIDFunASRNano,
			AudioWavBase64: wavB64,
		}); err != nil {
			close(rel)
			t.Fatalf("concurrent FunASR reload Transcribe failed: %v", err)
		}

		// Release stale /health saying only Kokoro is loaded -> MUST be fenced by modelLoadGen!
		close(rel)
		if tErr := <-staleCallDone; tErr == nil {
			t.Fatal("expected initial failing FunASR call to return error")
		}
		if got := arb.Status().AudioResidentBytes; got != combinedBytes {
			t.Fatalf("AudioResidentBytes after stale /health reply = %d, want %d (must be fenced by modelLoadGen)", got, combinedBytes)
		}
		if adm, admErr := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
			ModelID:               "llm-14gib",
			EstimatedBytes:        llm14GiB,
			DisallowResidentEvict: true,
		}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
			if adm != nil {
				adm.Release()
			}
			t.Fatalf("AdmitLLM(14 GiB) after fenced stale /health err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
		}
	})
}

func TestR6_P1_2_MLXCancelledASRHealthTimeoutRetainsLargerPossibleCharge(t *testing.T) {
	t.Parallel()

	const (
		mlxTTSBytes uint64 = 2_800_000_000
		mlxASRBytes uint64 = 3_400_000_000
		llm12Pt5GiB uint64 = (12 * giB) + (512 << 20) // 13,421,772,800
	)

	wavB64 := base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))

	t.Run("HealthLockTimeoutRetainsMaxChargeAndReconcilesAfterUnlock", func(t *testing.T) {
		t.Parallel()

		asrEntered := make(chan struct{})
		var asrOnce sync.Once
		releaseHealth := make(chan struct{})
		var healthReleased atomic.Bool
		var healthCalls atomic.Int32
		serverDone := make(chan struct{})

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/tts/synthesize":
				w.Header().Set("Content-Type", "audio/wav")
				w.Header().Set("X-Audio-Sample-Rate", "24000")
				w.Header().Set("X-Audio-Duration-Ms", "100")
				w.Header().Set("X-Effective-Device", "metal")
				_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00"))
			case "/v1/asr/transcribe":
				_, _ = io.Copy(io.Discard, r.Body)
				asrOnce.Do(func() { close(asrEntered) })
				select {
				case <-r.Context().Done():
				case <-serverDone:
				}
			case "/health":
				healthCalls.Add(1)
				if !healthReleased.Load() {
					// Simulate Python worker holding its lock past the 2s /health timeout.
					select {
					case <-releaseHealth:
					case <-r.Context().Done():
						return
					case <-serverDone:
						return
					}
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok":              true,
					"engine":          EngineMLXAudio,
					"active_model":    ModelIDQwen3TTSCustomVoice,
					"loaded_models":   []string{ModelIDQwen3TTSCustomVoice},
					"active_requests": 0,
				})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()
		defer close(serverDone)

		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      Default24GBSafeBudgetBytes,
			PinnedBytes:          0,
		})
		t.Cleanup(arb.Close)

		workerDone := make(chan struct{})
		prov, err := NewAudioProvider(AudioProviderConfig{
			StateDirectory: t.TempDir(),
			HostGOOS:       "darwin",
			HostGOARCH:     "arm64",
			Arbiter:        arb,
			HTTPClient:     srv.Client(),
			WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
				return &managedAudioWorker{
					engine:       engine,
					baseURL:      srv.URL,
					bearerToken:  "tok-r6-p1-2-a",
					useGPU:       useGPU,
					loadedModels: map[string]bool{},
					done:         workerDone,
				}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewAudioProvider: %v", err)
		}
		t.Cleanup(func() {
			if healthReleased.CompareAndSwap(false, true) {
				close(releaseHealth)
			}
			close(workerDone)
			_ = prov.Close(context.Background())
		})

		// 1. Load MLX TTS (2.8 GB).
		if _, err := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
			ModelID: ModelIDQwen3TTSCustomVoice,
			Input:   "hello",
		}); err != nil {
			t.Fatalf("MLX TTS Synthesize: %v", err)
		}
		if got := arb.Status().AudioResidentBytes; got != mlxTTSBytes {
			t.Fatalf("AudioResidentBytes after MLX TTS = %d, want %d", got, mlxTTSBytes)
		}

		// 2. Dispatch MLX ASR (3.4 GB) and cancel while /health lock blocks past 2s timeout.
		asrCtx, asrCancel := context.WithCancel(context.Background())
		asrErrCh := make(chan error, 1)
		go func() {
			_, tErr := prov.Transcribe(asrCtx, localmodels.SpeechTranscribeRequest{
				ModelID:        ModelIDQwen3ASR8Bit,
				AudioWavBase64: wavB64,
			})
			asrErrCh <- tErr
		}()
		select {
		case <-asrEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for MLX ASR dispatch")
		}
		asrCancel()
		select {
		case tErr := <-asrErrCh:
			if tErr == nil {
				t.Fatal("expected cancelled MLX ASR error, got nil")
			}
		case <-time.After(10 * time.Second):
			t.Fatal("timed out waiting for cancelled MLX ASR to return after /health timeout")
		}
		if healthCalls.Load() < 1 {
			t.Fatalf("expected post-cancel /health probe, got %d calls", healthCalls.Load())
		}

		// 3. Conservative residency MUST charge max(2.8 GB, 3.4 GB) = 3.4 GB across all snapshots.
		if got := arb.Status().AudioResidentBytes; got != mlxASRBytes {
			t.Fatalf("AudioResidentBytes after /health timeout = %d, want %d", got, mlxASRBytes)
		}
		snapDetail := prov.residentMLXSnapshotDetail()
		if snapDetail.Bytes != mlxASRBytes || snapDetail.ModelID != ModelIDQwen3ASR8Bit {
			t.Fatalf("residentMLXSnapshotDetail() = %+v, want Bytes=%d ModelID=%q", snapDetail, mlxASRBytes, ModelIDQwen3ASR8Bit)
		}
		snapModel, snapBytes, snapModels := prov.residentMLXSnapshot()
		if snapBytes != mlxASRBytes || snapModel != ModelIDQwen3ASR8Bit || len(snapModels) != 2 {
			t.Fatalf("residentMLXSnapshot() = (%q, %d, %v), want (%q, %d, 2 models)", snapModel, snapBytes, snapModels, ModelIDQwen3ASR8Bit, mlxASRBytes)
		}

		// 4. 12.5 GiB load with eviction disallowed MUST be refused (12.5 GiB + 3.4 GB > 15.5 GiB).
		if adm, admErr := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
			ModelID:               "llm-12.5gib",
			EstimatedBytes:        llm12Pt5GiB,
			DisallowResidentEvict: true,
		}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
			if adm != nil {
				adm.Release()
			}
			t.Fatalf("AdmitLLM(12.5 GiB, DisallowResidentEvict) err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
		}

		// 5. Once the worker releases its health lock and a generation-matched /health
		// reports only TTS resident (with inFlight == 0), reconciliation narrows back to 2.8 GB.
		if healthReleased.CompareAndSwap(false, true) {
			close(releaseHealth)
		}
		if ok := prov.reconcileEngineHealth(context.Background(), EngineMLXAudio); !ok {
			t.Fatal("expected generation-matched MLX /health reconciliation to succeed once unlocked")
		}
		if got := arb.Status().AudioResidentBytes; got != mlxTTSBytes {
			t.Fatalf("AudioResidentBytes after clean MLX /health reconciliation = %d, want %d", got, mlxTTSBytes)
		}
		snapAfter := prov.residentMLXSnapshotDetail()
		if snapAfter.Bytes != mlxTTSBytes || snapAfter.ModelID != ModelIDQwen3TTSCustomVoice || len(snapAfter.ActiveModels) != 1 {
			t.Fatalf("post-reconcile residentMLXSnapshotDetail() = %+v, want single TTS model", snapAfter)
		}
		adm, err := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
			ModelID:               "llm-12.5gib",
			EstimatedBytes:        llm12Pt5GiB,
			DisallowResidentEvict: true,
		})
		if err != nil {
			t.Fatalf("AdmitLLM(12.5 GiB) after clean reconciliation to 2.8 GB failed: %v", err)
		}
		adm.Release()
	})

	t.Run("EvictionEnabledRefuses12Point5GiBWhileBlockedWorkerUnreapedAndFencesStaleHealth", func(t *testing.T) {
		t.Parallel()

		asrEntered := make(chan struct{})
		var asrOnce sync.Once
		var healthMode atomic.Int32 // 0=block past 2s timeout, 1=gate for stale-gen test
		staleHealthEntered := make(chan struct{})
		releaseStaleHealth := make(chan struct{})
		var staleHealthOnce sync.Once
		var allowASRSuccess atomic.Bool
		var unloadCalls atomic.Int32
		serverDone := make(chan struct{})

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/tts/synthesize":
				w.Header().Set("Content-Type", "audio/wav")
				w.Header().Set("X-Audio-Sample-Rate", "24000")
				w.Header().Set("X-Audio-Duration-Ms", "100")
				w.Header().Set("X-Effective-Device", "metal")
				_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00"))
			case "/v1/asr/transcribe":
				_, _ = io.Copy(io.Discard, r.Body)
				if allowASRSuccess.Load() {
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"text":"ok","language":"en","duration_ms":50,"model":"lx-qwen3-asr-1.7b-8bit","effective_device":"metal"}`))
					return
				}
				asrOnce.Do(func() { close(asrEntered) })
				select {
				case <-r.Context().Done():
				case <-serverDone:
				}
			case "/health":
				if healthMode.Load() == 0 {
					select {
					case <-r.Context().Done():
					case <-serverDone:
					}
					return
				}
				staleHealthOnce.Do(func() { close(staleHealthEntered) })
				select {
				case <-releaseStaleHealth:
				case <-serverDone:
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok":              true,
					"engine":          EngineMLXAudio,
					"active_model":    ModelIDQwen3TTSCustomVoice,
					"loaded_models":   []string{ModelIDQwen3TTSCustomVoice},
					"active_requests": 0,
				})
			case "/v1/unload":
				unloadCalls.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"ok":true}`))
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()
		defer close(serverDone)

		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      Default24GBSafeBudgetBytes,
			PinnedBytes:          0,
			UnloadTimeout:        150 * time.Millisecond,
		})
		t.Cleanup(arb.Close)

		workerDone := make(chan struct{})
		prov, err := NewAudioProvider(AudioProviderConfig{
			StateDirectory: t.TempDir(),
			HostGOOS:       "darwin",
			HostGOARCH:     "arm64",
			Arbiter:        arb,
			HTTPClient:     srv.Client(),
			WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
				return &managedAudioWorker{
					engine:       engine,
					baseURL:      srv.URL,
					bearerToken:  "tok-r6-p1-2-b",
					useGPU:       useGPU,
					loadedModels: map[string]bool{},
					done:         workerDone,
				}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewAudioProvider: %v", err)
		}
		t.Cleanup(func() {
			select {
			case <-releaseStaleHealth:
			default:
				close(releaseStaleHealth)
			}
			select {
			case <-workerDone:
			default:
				close(workerDone)
			}
			_ = prov.Close(context.Background())
		})

		// 1. Load TTS (2.8 GB), cancel ASR while /health blocks past 2s timeout -> 3.4 GB retained.
		if _, err := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
			ModelID: ModelIDQwen3TTSCustomVoice,
			Input:   "hello",
		}); err != nil {
			t.Fatalf("MLX TTS Synthesize: %v", err)
		}
		asrCtx, asrCancel := context.WithCancel(context.Background())
		asrErrCh := make(chan error, 1)
		go func() {
			_, tErr := prov.Transcribe(asrCtx, localmodels.SpeechTranscribeRequest{
				ModelID:        ModelIDQwen3ASR8Bit,
				AudioWavBase64: wavB64,
			})
			asrErrCh <- tErr
		}()
		<-asrEntered
		asrCancel()
		if tErr := <-asrErrCh; tErr == nil {
			t.Fatal("expected cancelled MLX ASR error")
		}
		if got := arb.Status().AudioResidentBytes; got != mlxASRBytes {
			t.Fatalf("AudioResidentBytes after timeout = %d, want %d", got, mlxASRBytes)
		}

		// 2. Generation fencing: start /health reconciliation (which will return TTS-only),
		// run a newer ASR Transcribe while it is in flight, then release stale /health.
		healthMode.Store(1)
		reconcileDone := make(chan bool, 1)
		go func() {
			reconcileDone <- prov.reconcileEngineHealth(context.Background(), EngineMLXAudio)
		}()
		select {
		case <-staleHealthEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for stale MLX /health probe")
		}
		allowASRSuccess.Store(true)
		if _, err := prov.Transcribe(context.Background(), localmodels.SpeechTranscribeRequest{
			ModelID:        ModelIDQwen3ASR8Bit,
			AudioWavBase64: wavB64,
		}); err != nil {
			close(releaseStaleHealth)
			t.Fatalf("fresh MLX ASR Transcribe during stale /health failed: %v", err)
		}
		close(releaseStaleHealth)
		if reconciled := <-reconcileDone; reconciled {
			t.Fatal("expected stale MLX /health reconciliation to be fenced by workerLoadGen")
		}
		if got := arb.Status().AudioResidentBytes; got != mlxASRBytes {
			t.Fatalf("AudioResidentBytes after fenced stale /health = %d, want %d", got, mlxASRBytes)
		}

		// 3. With eviction enabled (AdmitModelLoad), 12.5 GiB MUST trigger MLX eviction
		// and refuse while the worker process has not yet exited (cannot overcommit 15.5 GiB).
		if grant, admErr := arb.AdmitModelLoad(context.Background(), localmodels.MemoryAdmissionRequest{
			ModelID:        "llm-12.5gib",
			EstimatedBytes: llm12Pt5GiB,
		}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
			if grant != nil {
				grant.Release()
			}
			t.Fatalf("AdmitModelLoad(12.5 GiB) while MLX worker unreaped err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
		}
		if unloadCalls.Load() < 1 {
			t.Fatalf("expected AdmitModelLoad(12.5 GiB) to invoke MLX eviction, got %d /v1/unload calls", unloadCalls.Load())
		}

		// 4. Once worker exits and is reaped, 12.5 GiB succeeds cleanly.
		close(workerDone)
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if arb.Status().AudioResidentBytes == 0 {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		if got := arb.Status().AudioResidentBytes; got != 0 {
			t.Fatalf("AudioResidentBytes after MLX worker reap = %d, want 0", got)
		}
		grant, err := arb.AdmitModelLoad(context.Background(), localmodels.MemoryAdmissionRequest{
			ModelID:        "llm-12.5gib",
			EstimatedBytes: llm12Pt5GiB,
		})
		if err != nil {
			t.Fatalf("AdmitModelLoad(12.5 GiB) after MLX worker reap failed: %v", err)
		}
		grant.Release()
	})
}

func setupR6StubONNXEnv(t *testing.T) (stateDir, baseDir, toolsDir, modDir, controlDir string) {
	t.Helper()
	stateDir, baseDir, toolsDir, modDir = setupStubONNXEnv(t, true, true, true)
	controlDir = filepath.Join(filepath.Dir(stateDir), "r6-onnx-ctrl")
	if err := os.MkdirAll(controlDir, 0o700); err != nil {
		t.Fatalf("mkdir controlDir: %v", err)
	}

	stubServer := fmt.Sprintf(`
import argparse, hmac, json, os, signal, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

parser = argparse.ArgumentParser()
parser.add_argument("--host", default="127.0.0.1")
parser.add_argument("--port", type=int, default=0)
parser.add_argument("--models-root", required=True)
parser.add_argument("--state-dir", default="")
parser.add_argument("--hardware-accel-mode", default="auto")
args = parser.parse_args()

TOKEN = os.environ.get("LINGER_ONNX_AUTH_TOKEN", "")
PROVIDER = "CoreMLExecutionProvider" if args.hardware_accel_mode == "gpu" else "CPUExecutionProvider"
CTRL_DIR = %q
STATE_LOCK = threading.Lock()
LOADED = set()

def ctrl_exists(name):
    return os.path.exists(os.path.join(CTRL_DIR, name))

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        return
    def _send(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def _auth(self):
        got = self.headers.get("Authorization", "")
        if not got.startswith("Bearer ") or not hmac.compare_digest(got[7:], TOKEN):
            self._send(401, {"error": {"code": "UNAUTHENTICATED", "message": "bad token"}})
            return False
        return True
    def do_GET(self):
        if not self._auth():
            return
        if self.path == "/health":
            if ctrl_exists("health_fail"):
                self._send(500, {"error": {"code": "HEALTH_FAILED", "message": "health unavailable"}})
                return
            if ctrl_exists("health_omit"):
                self._send(200, {"ok": True, "status": "ok", "provider": PROVIDER})
                return
            with STATE_LOCK:
                loaded = sorted(LOADED)
            if ctrl_exists("health_force_rerank_only"):
                loaded = ["qwen3-reranker-0.6b-onnx"]
            self._send(200, {
                "ok": True,
                "status": "ok",
                "provider": PROVIDER,
                "loaded_models": loaded,
            })
            return
        self._send(404, {"error": {"code": "NOT_FOUND", "message": "not found"}})
    def do_POST(self):
        if not self._auth():
            return
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length)
        if self.path == "/v1/rerank":
            doc = json.loads(raw.decode("utf-8"))
            docs = doc.get("documents", [])
            with STATE_LOCK:
                LOADED.add("qwen3-reranker-0.6b-onnx")
            self._send(200, {
                "model": "qwen3-reranker-0.6b-onnx",
                "provider": PROVIDER,
                "results": [{"index": i, "relevance_score": round(1.0 - i * 0.2, 4)} for i in range(len(docs))],
            })
            return
        if self.path == "/v1/embeddings":
            doc = json.loads(raw.decode("utf-8"))
            inp = doc.get("input", [])
            if isinstance(inp, str):
                inp = [inp]
            if not inp:
                # Fails validation BEFORE loading embedding model (matches onnx_server.py).
                self._send(400, {"error": {"code": "INVALID_INPUT", "message": "input must not be empty"}})
                return
            # Load embedding model into RAM BEFORE validating dimensions (matches onnx_server.py).
            with STATE_LOCK:
                LOADED.add("qwen3-embedding-0.6b-onnx")
            dims = doc.get("dimensions")
            if dims is not None and (not isinstance(dims, int) or isinstance(dims, bool) or dims < 1 or dims > 1024):
                self._send(400, {"error": {"code": "INVALID_DIMENSIONS", "message": "dimensions must be an integer between 1 and 1024"}})
                return
            vec = [1.0] + [0.0] * ((dims or 1024) - 1)
            self._send(200, {
                "object": "list",
                "model": "qwen3-embedding-0.6b-onnx",
                "provider": PROVIDER,
                "data": [{"object": "embedding", "index": i, "embedding": vec} for i in range(len(inp))],
            })
            return
        if self.path == "/v1/ocr":
            with STATE_LOCK:
                LOADED.add("pp-ocrv6-medium")
            if ctrl_exists("fail_ocr"):
                self._send(500, {"error": {"code": "OCR_FAILED", "message": "ocr runtime error after load"}})
                return
            self._send(200, {
                "text": "LingerX OCR OK",
                "lines": [{"text": "LingerX OCR OK", "confidence": 0.99, "box": [[0,0],[32,0],[32,16],[0,16]]}],
                "latency_ms": 12,
                "provider": PROVIDER,
                "model": "pp-ocrv6-medium",
            })
            return
        self._send(404, {"error": {"code": "NOT_FOUND", "message": "not found"}})

srv = ThreadingHTTPServer((args.host, args.port), Handler)
srv.daemon_threads = True
def stop(*_a):
    threading.Thread(target=srv.shutdown, daemon=True).start()
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
sys.stdout.write(json.dumps({"event": "ready", "host": args.host, "port": srv.server_address[1], "provider": PROVIDER}) + "\n")
sys.stdout.flush()
try:
    srv.serve_forever(poll_interval=0.05)
finally:
    srv.server_close()
`, controlDir)

	serverPath := filepath.Join(modDir, "localmodels_multimodal", "workers", "onnx_server.py")
	if err := os.WriteFile(serverPath, []byte(stubServer), 0o600); err != nil {
		t.Fatalf("write r6 stub onnx_server.py: %v", err)
	}
	return stateDir, baseDir, toolsDir, modDir, controlDir
}

func TestR6_P1_3_ONNXEmbeddingsHTTP400RetainsLoadedEmbeddingCharge(t *testing.T) {
	const (
		rerankerBytes  uint64 = 645_864_371
		embeddingBytes uint64 = 750_000_000
		combinedBytes  uint64 = rerankerBytes + embeddingBytes // 1,395,864,371
		ocrBytes       uint64 = 512 << 20
		llm14Pt5GiB    uint64 = (14 * giB) + (512 << 20) // 15,569,256,448
	)

	postProxy := func(t *testing.T, proxyURL, proxyToken, path, body string) (int, string) {
		t.Helper()
		req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, proxyURL+path, strings.NewReader(body))
		if err != nil {
			t.Fatalf("NewRequest %s: %v", path, err)
		}
		req.Header.Set("Authorization", "Bearer "+proxyToken)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST %s: %v", path, err)
		}
		defer func() { _ = resp.Body.Close() }()
		raw, rErr := io.ReadAll(resp.Body)
		if rErr != nil {
			t.Fatalf("read %s response: %v", path, rErr)
		}
		return resp.StatusCode, string(raw)
	}

	t.Run("EmbeddingsHTTP400InvalidDimensionsRetainsChargeAndGates14Point5GiB", func(t *testing.T) {
		stateDir, baseDir, toolsDir, modDir, _ := setupR6StubONNXEnv(t)
		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      Default24GBSafeBudgetBytes,
			PinnedBytes:          0,
			UnloadTimeout:        5 * time.Second,
		})
		t.Cleanup(arb.Close)

		adapter, err := NewONNXAdapter(ONNXConfig{
			StateDirectory:  stateDir,
			BaseDirectory:   baseDir,
			ToolsDirectory:  toolsDir,
			PythonPath:      "python3",
			ModuleDirectory: modDir,
			Arbiter:         arb,
			IdleTTL:         5 * time.Minute,
		})
		if err != nil {
			t.Fatalf("NewONNXAdapter: %v", err)
		}
		t.Cleanup(func() { _ = adapter.Close(context.Background()) })

		proxyURL, proxyTok, err := adapter.StartRetrievalProxy()
		if err != nil {
			t.Fatalf("StartRetrievalProxy: %v", err)
		}

		// 1. Warm reranking (645,864,371 bytes).
		code, body := postProxy(t, proxyURL, proxyTok, "/v1/rerank", `{"query":"q","documents":["doc1"]}`)
		if code != http.StatusOK {
			t.Fatalf("POST /v1/rerank status = %d body=%s, want 200", code, body)
		}
		if got := arb.Status().ONNXResidentBytes; got != rerankerBytes {
			t.Fatalf("ONNXResidentBytes after rerank = %d, want %d", got, rerankerBytes)
		}

		// 2. Embeddings call with dimensions=1025 loads embedding model before returning HTTP 400.
		code, body = postProxy(t, proxyURL, proxyTok, "/v1/embeddings", `{"input":["hello"],"dimensions":1025}`)
		if code != http.StatusBadRequest || !strings.Contains(body, "INVALID_DIMENSIONS") {
			t.Fatalf("POST /v1/embeddings(dimensions=1025) = %d %s, want 400 INVALID_DIMENSIONS", code, body)
		}

		// 3. Loaded embedding charge MUST be retained (645,864,371 + 750,000,000 = 1,395,864,371).
		if got := arb.Status().ONNXResidentBytes; got != combinedBytes {
			t.Fatalf("ONNXResidentBytes after HTTP 400 INVALID_DIMENSIONS = %d, want %d", got, combinedBytes)
		}

		// 4. 14.5 GiB load with eviction disallowed MUST be refused (14.5 GiB + 1.396 GB > 15.5 GiB).
		if adm, admErr := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
			ModelID:               "llm-14.5gib",
			EstimatedBytes:        llm14Pt5GiB,
			DisallowResidentEvict: true,
		}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
			if adm != nil {
				adm.Release()
			}
			t.Fatalf("AdmitLLM(14.5 GiB, DisallowResidentEvict) err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
		}

		// 5. With eviction enabled (AdmitModelLoad), 14.5 GiB MUST evict and reap ONNX first.
		grant, err := arb.AdmitModelLoad(context.Background(), localmodels.MemoryAdmissionRequest{
			ModelID:        "llm-14.5gib",
			EstimatedBytes: llm14Pt5GiB,
		})
		if err != nil {
			t.Fatalf("AdmitModelLoad(14.5 GiB) with eviction enabled failed: %v", err)
		}
		defer grant.Release()
		if got := arb.Status().ONNXResidentBytes; got != 0 {
			t.Fatalf("ONNXResidentBytes after AdmitModelLoad(14.5 GiB) = %d, want 0 (must evict before grant)", got)
		}
		if adapter.Running() {
			t.Fatal("expected ONNX worker evicted and stopped before 14.5 GiB grant")
		}
	})

	t.Run("HealthReconciliationClearsOnlyConfirmedAbsentFailsClosedFencesStaleGenAndRetainsOCR", func(t *testing.T) {
		stateDir, baseDir, toolsDir, modDir, ctrlDir := setupR6StubONNXEnv(t)
		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      Default24GBSafeBudgetBytes,
			PinnedBytes:          0,
		})
		t.Cleanup(arb.Close)

		adapter, err := NewONNXAdapter(ONNXConfig{
			StateDirectory:  stateDir,
			BaseDirectory:   baseDir,
			ToolsDirectory:  toolsDir,
			PythonPath:      "python3",
			ModuleDirectory: modDir,
			Arbiter:         arb,
			IdleTTL:         5 * time.Minute,
		})
		if err != nil {
			t.Fatalf("NewONNXAdapter: %v", err)
		}
		t.Cleanup(func() { _ = adapter.Close(context.Background()) })

		proxyURL, proxyTok, err := adapter.StartRetrievalProxy()
		if err != nil {
			t.Fatalf("StartRetrievalProxy: %v", err)
		}

		// 1. Warm reranker (645,864,371 bytes).
		code, body := postProxy(t, proxyURL, proxyTok, "/v1/rerank", `{"query":"q","documents":["doc1"]}`)
		if code != http.StatusOK {
			t.Fatalf("POST /v1/rerank status = %d body=%s, want 200", code, body)
		}
		if got := arb.Status().ONNXResidentBytes; got != rerankerBytes {
			t.Fatalf("ONNXResidentBytes after rerank = %d, want %d", got, rerankerBytes)
		}

		// 2. Pre-load HTTP 400 (empty input): /health explicitly confirms embedding NOT loaded -> clears cleanly.
		code, body = postProxy(t, proxyURL, proxyTok, "/v1/embeddings", `{"input":[]}`)
		if code != http.StatusBadRequest || !strings.Contains(body, "INVALID_INPUT") {
			t.Fatalf("POST /v1/embeddings(empty) = %d %s, want 400 INVALID_INPUT", code, body)
		}
		if got := arb.Status().ONNXResidentBytes; got != rerankerBytes {
			t.Fatalf("ONNXResidentBytes after /health confirmed embedding unloaded = %d, want %d", got, rerankerBytes)
		}

		// 3. When /health omits loaded_models (or fails), reconciliation MUST fail closed and retain charge.
		omitFlag := filepath.Join(ctrlDir, "health_omit")
		if err := os.WriteFile(omitFlag, []byte("1"), 0o600); err != nil {
			t.Fatalf("write health_omit: %v", err)
		}
		code, _ = postProxy(t, proxyURL, proxyTok, "/v1/embeddings", `{"input":[]}`)
		if code != http.StatusBadRequest {
			t.Fatalf("POST /v1/embeddings(empty, health_omit) status = %d, want 400", code)
		}
		if got := arb.Status().ONNXResidentBytes; got != combinedBytes {
			t.Fatalf("ONNXResidentBytes when /health omits loaded_models = %d, want %d (fail closed)", got, combinedBytes)
		}
		if err := os.Remove(omitFlag); err != nil {
			t.Fatalf("remove health_omit: %v", err)
		}
		if ok := adapter.reconcileWorkerHealth(context.Background()); !ok {
			t.Fatal("expected reconcileWorkerHealth to succeed after /health restored")
		}
		if got := arb.Status().ONNXResidentBytes; got != rerankerBytes {
			t.Fatalf("ONNXResidentBytes after explicit /health reconcile = %d, want %d", got, rerankerBytes)
		}

		// 4. Generation fencing: load embedding (dimensions=1025 -> 1,395,864,371), then invoke
		// reconcileModelHealth with a stale expectedLoadGen against a /health omitting embedding.
		code, _ = postProxy(t, proxyURL, proxyTok, "/v1/embeddings", `{"input":["hello"],"dimensions":1025}`)
		if code != http.StatusBadRequest {
			t.Fatalf("POST /v1/embeddings(dimensions=1025) status = %d, want 400", code)
		}
		if got := arb.Status().ONNXResidentBytes; got != combinedBytes {
			t.Fatalf("ONNXResidentBytes after dimensions=1025 = %d, want %d", got, combinedBytes)
		}
		forceRerankOnlyFlag := filepath.Join(ctrlDir, "health_force_rerank_only")
		if err := os.WriteFile(forceRerankOnlyFlag, []byte("1"), 0o600); err != nil {
			t.Fatalf("write health_force_rerank_only: %v", err)
		}
		adapter.mu.Lock()
		activeInst := adapter.activeInst
		healthURL := activeInst.serverURL
		healthTok := activeInst.serverToken
		curGen := activeInst.modelLoadGen[ONNXModelEmbeddingID]
		adapter.mu.Unlock()
		if curGen == 0 {
			t.Fatal("expected non-zero modelLoadGen for embedding model")
		}
		if reconciled := adapter.reconcileModelHealth(context.Background(), activeInst, healthURL, healthTok, ONNXModelEmbeddingID, curGen-1); reconciled {
			t.Fatal("expected stale expectedLoadGen to be fenced")
		}
		if got := arb.Status().ONNXResidentBytes; got != combinedBytes {
			t.Fatalf("ONNXResidentBytes after stale-gen reconcile = %d, want %d", got, combinedBytes)
		}
		if err := os.Remove(forceRerankOnlyFlag); err != nil {
			t.Fatalf("remove health_force_rerank_only: %v", err)
		}

		// 5. OCR post-dispatch HTTP 500 after loading pp-ocrv6-medium retains OCR charge too.
		failOCRFlag := filepath.Join(ctrlDir, "fail_ocr")
		if err := os.WriteFile(failOCRFlag, []byte("1"), 0o600); err != nil {
			t.Fatalf("write fail_ocr: %v", err)
		}
		if _, ocrErr := adapter.OCR(context.Background(), OCRRequest{ImageBytes: makeTestPNGBytes(t)}); ocrErr == nil {
			t.Fatal("expected OCR HTTP 500 error")
		}
		wantWithOCR := combinedBytes + ocrBytes
		if got := arb.Status().ONNXResidentBytes; got != wantWithOCR {
			t.Fatalf("ONNXResidentBytes after OCR HTTP 500 = %d, want %d", got, wantWithOCR)
		}
	})
}

func TestR7_P1_1_SherpaCancelMidConstructionFencedByActiveRequests(t *testing.T) {
	t.Parallel()

	const (
		kokoroBytes   uint64 = 805_306_368
		funasrBytes   uint64 = 1_288_490_188
		combinedBytes uint64 = kokoroBytes + funasrBytes // 2,093,796,556
		llm14GiB      uint64 = 14 * giB                  // 15,032,385,536
	)

	wavB64 := base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))

	t.Run("PausedMidFunASRConstructionActiveRequests1FencesAndBlocks14GiBOvercommit", func(t *testing.T) {
		t.Parallel()

		var stateMu sync.Mutex
		serverLoaded := map[string]bool{}
		var activeReqs int
		funasrConstructEntered := make(chan struct{})
		var enteredOnce sync.Once
		releaseFunASRConstruct := make(chan struct{})
		funasrConstructDone := make(chan struct{})
		var healthSawActive atomic.Int32
		var unloadCalls atomic.Int32
		serverDone := make(chan struct{})

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/tts/synthesize":
				stateMu.Lock()
				activeReqs++
				serverLoaded[ModelIDKokoroV11] = true
				activeReqs--
				stateMu.Unlock()
				w.Header().Set("Content-Type", "audio/wav")
				w.Header().Set("X-Audio-Sample-Rate", "24000")
				w.Header().Set("X-Audio-Duration-Ms", "100")
				w.Header().Set("X-Effective-Device", "cpu")
				_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00"))
			case "/v1/asr/transcribe":
				stateMu.Lock()
				activeReqs++
				stateMu.Unlock()
				defer func() {
					stateMu.Lock()
					activeReqs--
					stateMu.Unlock()
					close(funasrConstructDone)
				}()
				_, _ = io.Copy(io.Discard, r.Body)
				// Simulate FunASR construction in progress BEFORE loaded_models lists FunASR.
				enteredOnce.Do(func() { close(funasrConstructEntered) })
				select {
				case <-releaseFunASRConstruct:
				case <-serverDone:
					return
				}
				// Publish FunASR into loaded_models STRICTLY BEFORE active_requests drops to 0.
				stateMu.Lock()
				serverLoaded[ModelIDFunASRNano] = true
				stateMu.Unlock()
			case "/health":
				stateMu.Lock()
				curActive := activeReqs
				loaded := make([]string, 0, len(serverLoaded))
				for id, ok := range serverLoaded {
					if ok {
						loaded = append(loaded, id)
					}
				}
				stateMu.Unlock()
				if curActive > 0 {
					healthSawActive.Add(1)
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok":              true,
					"engine":          EngineSherpaONNX,
					"active_model":    ModelIDKokoroV11,
					"loaded_models":   loaded,
					"active_requests": curActive,
				})
			case "/v1/unload":
				unloadCalls.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"ok":true}`))
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()
		defer close(serverDone)

		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      Default24GBSafeBudgetBytes,
			PinnedBytes:          0,
			UnloadTimeout:        150 * time.Millisecond,
		})
		t.Cleanup(arb.Close)

		workerDone := make(chan struct{})
		prov, err := NewAudioProvider(AudioProviderConfig{
			StateDirectory: t.TempDir(),
			HostGOOS:       "darwin",
			HostGOARCH:     "arm64",
			Arbiter:        arb,
			HTTPClient:     srv.Client(),
			WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
				return &managedAudioWorker{
					engine:       engine,
					baseURL:      srv.URL,
					bearerToken:  "tok-r7-p1-1",
					useGPU:       useGPU,
					loadedModels: map[string]bool{},
					done:         workerDone,
				}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewAudioProvider: %v", err)
		}
		var releaseOnce sync.Once
		releaseConstruct := func() {
			releaseOnce.Do(func() { close(releaseFunASRConstruct) })
		}
		t.Cleanup(func() {
			releaseConstruct()
			select {
			case <-workerDone:
			default:
				close(workerDone)
			}
			_ = prov.Close(context.Background())
		})

		// 1. Load Kokoro (805,306,368 bytes).
		if _, err := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
			ModelID: ModelIDKokoroV11,
			Input:   "hello",
		}); err != nil {
			t.Fatalf("Kokoro Synthesize: %v", err)
		}
		if got := arb.Status().AudioResidentBytes; got != kokoroBytes {
			t.Fatalf("AudioResidentBytes after Kokoro = %d, want %d", got, kokoroBytes)
		}

		// 2. Dispatch FunASR and cancel mid-construction while /health omits FunASR
		// but reports active_requests: 1.
		asrCtx, asrCancel := context.WithCancel(context.Background())
		asrErrCh := make(chan error, 1)
		go func() {
			_, tErr := prov.Transcribe(asrCtx, localmodels.SpeechTranscribeRequest{
				ModelID:        ModelIDFunASRNano,
				AudioWavBase64: wavB64,
			})
			asrErrCh <- tErr
		}()
		select {
		case <-funasrConstructEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for FunASR construction to start")
		}
		asrCancel()
		select {
		case tErr := <-asrErrCh:
			if tErr == nil {
				t.Fatal("expected cancelled FunASR Transcribe error")
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for cancelled FunASR Transcribe to return")
		}
		if healthSawActive.Load() < 1 {
			t.Fatalf("expected /health probe to observe active_requests=1 during construction, got %d", healthSawActive.Load())
		}

		// 3. Go MUST keep 2,093,796,556 charged and refuse 14 GiB (zero overcommit).
		if got := arb.Status().AudioResidentBytes; got != combinedBytes {
			t.Fatalf("AudioResidentBytes mid-construction = %d, want %d", got, combinedBytes)
		}
		if adm, admErr := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
			ModelID:               "llm-14gib",
			EstimatedBytes:        llm14GiB,
			DisallowResidentEvict: true,
		}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
			if adm != nil {
				adm.Release()
			}
			t.Fatalf("AdmitLLM(14 GiB, DisallowResidentEvict) mid-construction err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
		}

		// 4. Finish FunASR construction in worker RAM -> loaded_models updated before active_requests=0.
		releaseConstruct()
		select {
		case <-funasrConstructDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for FunASR construction handler to finish")
		}
		// Even after deferred reconciliation runs, FunASR stays charged (2,093,796,556).
		if got := arb.Status().AudioResidentBytes; got != combinedBytes {
			t.Fatalf("AudioResidentBytes after FunASR finished construction = %d, want %d", got, combinedBytes)
		}

		// 5. With eviction enabled, 14 GiB MUST evict Sherpa and refuse while unreaped.
		if grant, admErr := arb.AdmitModelLoad(context.Background(), localmodels.MemoryAdmissionRequest{
			ModelID:        "llm-14gib",
			EstimatedBytes: llm14GiB,
		}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
			if grant != nil {
				grant.Release()
			}
			t.Fatalf("AdmitModelLoad(14 GiB) while Sherpa unreaped err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
		}
		if unloadCalls.Load() < 1 {
			t.Fatalf("expected AdmitModelLoad(14 GiB) to trigger Sherpa eviction, got %d /v1/unload calls", unloadCalls.Load())
		}

		// 6. Once worker exits and is reaped, 14 GiB is admitted cleanly.
		close(workerDone)
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if arb.Status().AudioResidentBytes == 0 {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		if got := arb.Status().AudioResidentBytes; got != 0 {
			t.Fatalf("AudioResidentBytes after Sherpa reap = %d, want 0", got)
		}
		grant, err := arb.AdmitModelLoad(context.Background(), localmodels.MemoryAdmissionRequest{
			ModelID:        "llm-14gib",
			EstimatedBytes: llm14GiB,
		})
		if err != nil {
			t.Fatalf("AdmitModelLoad(14 GiB) after Sherpa reap failed: %v", err)
		}
		grant.Release()
	})

	t.Run("MissingActiveRequestsOnCancelledDispatchFailsClosed", func(t *testing.T) {
		t.Parallel()

		asrEntered := make(chan struct{})
		var enteredOnce sync.Once
		serverDone := make(chan struct{})

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/tts/synthesize":
				w.Header().Set("Content-Type", "audio/wav")
				w.Header().Set("X-Audio-Sample-Rate", "24000")
				w.Header().Set("X-Audio-Duration-Ms", "100")
				w.Header().Set("X-Effective-Device", "cpu")
				_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00"))
			case "/v1/asr/transcribe":
				_, _ = io.Copy(io.Discard, r.Body)
				enteredOnce.Do(func() { close(asrEntered) })
				select {
				case <-r.Context().Done():
				case <-serverDone:
				}
			case "/health":
				// Legacy/mock worker omits active_requests while reporting only Kokoro.
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok":            true,
					"engine":        EngineSherpaONNX,
					"active_model":  ModelIDKokoroV11,
					"loaded_models": []string{ModelIDKokoroV11},
				})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()
		defer close(serverDone)

		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      Default24GBSafeBudgetBytes,
			PinnedBytes:          0,
		})
		t.Cleanup(arb.Close)

		workerDone := make(chan struct{})
		prov, err := NewAudioProvider(AudioProviderConfig{
			StateDirectory: t.TempDir(),
			HostGOOS:       "darwin",
			HostGOARCH:     "arm64",
			Arbiter:        arb,
			HTTPClient:     srv.Client(),
			WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
				return &managedAudioWorker{
					engine:       engine,
					baseURL:      srv.URL,
					bearerToken:  "tok-r7-p1-1-nofence",
					useGPU:       useGPU,
					loadedModels: map[string]bool{},
					done:         workerDone,
				}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewAudioProvider: %v", err)
		}
		t.Cleanup(func() {
			close(workerDone)
			_ = prov.Close(context.Background())
		})

		if _, err := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
			ModelID: ModelIDKokoroV11,
			Input:   "hello",
		}); err != nil {
			t.Fatalf("Kokoro Synthesize: %v", err)
		}

		asrCtx, asrCancel := context.WithCancel(context.Background())
		asrErrCh := make(chan error, 1)
		go func() {
			_, tErr := prov.Transcribe(asrCtx, localmodels.SpeechTranscribeRequest{
				ModelID:        ModelIDFunASRNano,
				AudioWavBase64: wavB64,
			})
			asrErrCh <- tErr
		}()
		<-asrEntered
		asrCancel()
		if tErr := <-asrErrCh; tErr == nil {
			t.Fatal("expected cancelled FunASR Transcribe error")
		}

		// Without active_requests fence, ambiguous cancelled dispatch MUST fail closed.
		if got := arb.Status().AudioResidentBytes; got != combinedBytes {
			t.Fatalf("AudioResidentBytes without active_requests fence = %d, want %d", got, combinedBytes)
		}
		if prov.reconcileEngineHealth(context.Background(), EngineSherpaONNX) {
			t.Fatal("expected un-fenced /health reconciliation to fail closed on cancelled Sherpa dispatch")
		}
		if got := arb.Status().AudioResidentBytes; got != combinedBytes {
			t.Fatalf("AudioResidentBytes after un-fenced reconcile = %d, want %d", got, combinedBytes)
		}
		if adm, admErr := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
			ModelID:               "llm-14gib",
			EstimatedBytes:        llm14GiB,
			DisallowResidentEvict: true,
		}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
			if adm != nil {
				adm.Release()
			}
			t.Fatalf("AdmitLLM(14 GiB) without active_requests fence err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
		}
	})
}

func TestR7_P1_2_MLXCancelMidLoadFencedByActiveRequests(t *testing.T) {
	t.Parallel()

	const (
		mlxTTSBytes uint64 = 2_800_000_000
		mlxASRBytes uint64 = 3_400_000_000
		llm12Pt5GiB uint64 = (12 * giB) + (512 << 20) // 13,421,772,800
	)

	asrEntry, ok := lookupAudioCatalog(ModelIDQwen3ASR8Bit)
	if !ok {
		t.Fatalf("lookupAudioCatalog(%s) not found", ModelIDQwen3ASR8Bit)
	}

	t.Run("PausedMidExplicitV1LoadActiveRequests1FencesAndBlocks12Point5GiBOvercommit", func(t *testing.T) {
		t.Parallel()

		var stateMu sync.Mutex
		loadedModel := ""
		activeReqs := 0
		loadEntered := make(chan struct{})
		var enteredOnce sync.Once
		releaseLoad := make(chan struct{})
		loadDone := make(chan struct{})
		var healthSawActive atomic.Int32
		var unloadCalls atomic.Int32
		serverDone := make(chan struct{})

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/tts/synthesize":
				stateMu.Lock()
				activeReqs++
				loadedModel = ModelIDQwen3TTSCustomVoice
				activeReqs--
				stateMu.Unlock()
				w.Header().Set("Content-Type", "audio/wav")
				w.Header().Set("X-Audio-Sample-Rate", "24000")
				w.Header().Set("X-Audio-Duration-Ms", "100")
				w.Header().Set("X-Effective-Device", "metal")
				_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00"))
			case "/v1/load":
				stateMu.Lock()
				activeReqs++
				stateMu.Unlock()
				defer func() {
					stateMu.Lock()
					activeReqs--
					stateMu.Unlock()
					close(loadDone)
				}()
				_, _ = io.Copy(io.Discard, r.Body)
				// Pause mid-/v1/load while old TTS is still listed in /health.
				enteredOnce.Do(func() { close(loadEntered) })
				select {
				case <-releaseLoad:
				case <-serverDone:
					return
				}
				// Replace TTS with ASR strictly BEFORE active_requests drops to 0.
				stateMu.Lock()
				loadedModel = ModelIDQwen3ASR8Bit
				stateMu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"ok":true,"model":"lx-qwen3-asr-1.7b-8bit","effective_device":"metal"}`))
			case "/health":
				stateMu.Lock()
				curActive := activeReqs
				curModel := loadedModel
				stateMu.Unlock()
				if curActive > 0 {
					healthSawActive.Add(1)
				}
				loaded := []string{}
				if curModel != "" {
					loaded = []string{curModel}
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok":              true,
					"engine":          EngineMLXAudio,
					"active_model":    curModel,
					"loaded_models":   loaded,
					"active_requests": curActive,
				})
			case "/v1/unload":
				unloadCalls.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"ok":true}`))
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()
		defer close(serverDone)

		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      Default24GBSafeBudgetBytes,
			PinnedBytes:          0,
			UnloadTimeout:        150 * time.Millisecond,
		})
		t.Cleanup(arb.Close)

		workerDone := make(chan struct{})
		prov, err := NewAudioProvider(AudioProviderConfig{
			StateDirectory: t.TempDir(),
			HostGOOS:       "darwin",
			HostGOARCH:     "arm64",
			Arbiter:        arb,
			HTTPClient:     srv.Client(),
			WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
				return &managedAudioWorker{
					engine:       engine,
					baseURL:      srv.URL,
					bearerToken:  "tok-r7-p1-2",
					useGPU:       useGPU,
					loadedModels: map[string]bool{},
					done:         workerDone,
				}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewAudioProvider: %v", err)
		}
		var releaseOnce sync.Once
		releaseASRLoad := func() {
			releaseOnce.Do(func() { close(releaseLoad) })
		}
		t.Cleanup(func() {
			releaseASRLoad()
			select {
			case <-workerDone:
			default:
				close(workerDone)
			}
			_ = prov.Close(context.Background())
		})

		// 1. Warm MLX TTS (2.8 GB).
		if _, err := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
			ModelID: ModelIDQwen3TTSCustomVoice,
			Input:   "hello",
		}); err != nil {
			t.Fatalf("MLX TTS Synthesize: %v", err)
		}
		if got := arb.Status().AudioResidentBytes; got != mlxTTSBytes {
			t.Fatalf("AudioResidentBytes after MLX TTS = %d, want %d", got, mlxTTSBytes)
		}

		// 2. Cancel explicit /v1/load for ASR (3.4 GB) while paused mid-load.
		loadCtx, loadCancel := context.WithCancel(context.Background())
		loadErrCh := make(chan error, 1)
		go func() {
			loadErrCh <- prov.loadModelForAction(loadCtx, asrEntry)
		}()
		select {
		case <-loadEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for MLX /v1/load to enter handler")
		}
		loadCancel()
		select {
		case lErr := <-loadErrCh:
			if lErr == nil {
				t.Fatal("expected cancelled MLX /v1/load error")
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for cancelled MLX /v1/load to return")
		}
		if healthSawActive.Load() < 1 {
			t.Fatalf("expected /health probe to observe active_requests=1 during MLX load, got %d", healthSawActive.Load())
		}

		// 3. Go MUST keep 3,400,000,000 charged and block 12.5 GiB overcommit.
		if got := arb.Status().AudioResidentBytes; got != mlxASRBytes {
			t.Fatalf("AudioResidentBytes mid-MLX-load = %d, want %d", got, mlxASRBytes)
		}
		if adm, admErr := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
			ModelID:               "llm-12.5gib",
			EstimatedBytes:        llm12Pt5GiB,
			DisallowResidentEvict: true,
		}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
			if adm != nil {
				adm.Release()
			}
			t.Fatalf("AdmitLLM(12.5 GiB) mid-MLX-load err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
		}

		// 4. Worker finishes replacing TTS with ASR before active_requests drops to 0.
		releaseASRLoad()
		select {
		case <-loadDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for MLX /v1/load handler to finish")
		}
		if got := arb.Status().AudioResidentBytes; got != mlxASRBytes {
			t.Fatalf("AudioResidentBytes after MLX replaced TTS with ASR = %d, want %d", got, mlxASRBytes)
		}

		// 5. With eviction enabled, 12.5 GiB MUST evict MLX and refuse while unreaped.
		if grant, admErr := arb.AdmitModelLoad(context.Background(), localmodels.MemoryAdmissionRequest{
			ModelID:        "llm-12.5gib",
			EstimatedBytes: llm12Pt5GiB,
		}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
			if grant != nil {
				grant.Release()
			}
			t.Fatalf("AdmitModelLoad(12.5 GiB) while MLX unreaped err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
		}
		if unloadCalls.Load() < 1 {
			t.Fatalf("expected AdmitModelLoad(12.5 GiB) to evict MLX, got %d /v1/unload calls", unloadCalls.Load())
		}

		// 6. After MLX worker reap, 12.5 GiB succeeds cleanly.
		close(workerDone)
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if arb.Status().AudioResidentBytes == 0 {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		grant, err := arb.AdmitModelLoad(context.Background(), localmodels.MemoryAdmissionRequest{
			ModelID:        "llm-12.5gib",
			EstimatedBytes: llm12Pt5GiB,
		})
		if err != nil {
			t.Fatalf("AdmitModelLoad(12.5 GiB) after MLX reap failed: %v", err)
		}
		grant.Release()
	})

	t.Run("MissingActiveRequestsOnCancelledMLXLoadFailsClosed", func(t *testing.T) {
		t.Parallel()

		loadEntered := make(chan struct{})
		var enteredOnce sync.Once
		serverDone := make(chan struct{})

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/tts/synthesize":
				w.Header().Set("Content-Type", "audio/wav")
				w.Header().Set("X-Audio-Sample-Rate", "24000")
				w.Header().Set("X-Audio-Duration-Ms", "100")
				w.Header().Set("X-Effective-Device", "metal")
				_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00"))
			case "/v1/load":
				_, _ = io.Copy(io.Discard, r.Body)
				enteredOnce.Do(func() { close(loadEntered) })
				select {
				case <-r.Context().Done():
				case <-serverDone:
				}
			case "/health":
				// Legacy mock omits active_requests while returning old TTS.
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok":            true,
					"engine":        EngineMLXAudio,
					"active_model":  ModelIDQwen3TTSCustomVoice,
					"loaded_models": []string{ModelIDQwen3TTSCustomVoice},
				})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()
		defer close(serverDone)

		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      Default24GBSafeBudgetBytes,
			PinnedBytes:          0,
		})
		t.Cleanup(arb.Close)

		workerDone := make(chan struct{})
		prov, err := NewAudioProvider(AudioProviderConfig{
			StateDirectory: t.TempDir(),
			HostGOOS:       "darwin",
			HostGOARCH:     "arm64",
			Arbiter:        arb,
			HTTPClient:     srv.Client(),
			WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
				return &managedAudioWorker{
					engine:       engine,
					baseURL:      srv.URL,
					bearerToken:  "tok-r7-p1-2-nofence",
					useGPU:       useGPU,
					loadedModels: map[string]bool{},
					done:         workerDone,
				}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewAudioProvider: %v", err)
		}
		t.Cleanup(func() {
			close(workerDone)
			_ = prov.Close(context.Background())
		})

		if _, err := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
			ModelID: ModelIDQwen3TTSCustomVoice,
			Input:   "hello",
		}); err != nil {
			t.Fatalf("MLX TTS Synthesize: %v", err)
		}

		loadCtx, loadCancel := context.WithCancel(context.Background())
		loadErrCh := make(chan error, 1)
		go func() {
			loadErrCh <- prov.loadModelForAction(loadCtx, asrEntry)
		}()
		<-loadEntered
		loadCancel()
		if lErr := <-loadErrCh; lErr == nil {
			t.Fatal("expected cancelled MLX /v1/load error")
		}

		if got := arb.Status().AudioResidentBytes; got != mlxASRBytes {
			t.Fatalf("AudioResidentBytes without active_requests fence = %d, want %d", got, mlxASRBytes)
		}
		if prov.reconcileEngineHealth(context.Background(), EngineMLXAudio) {
			t.Fatal("expected un-fenced MLX /health reconciliation to fail closed on cancelled load")
		}
		if adm, admErr := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
			ModelID:               "llm-12.5gib",
			EstimatedBytes:        llm12Pt5GiB,
			DisallowResidentEvict: true,
		}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
			if adm != nil {
				adm.Release()
			}
			t.Fatalf("AdmitLLM(12.5 GiB) without active_requests fence err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
		}
	})
}

func setupR7StubONNXEnv(t *testing.T) (stateDir, baseDir, toolsDir, modDir, controlDir string) {
	t.Helper()
	stateDir, baseDir, toolsDir, modDir = setupStubONNXEnv(t, true, true, true)
	controlDir = filepath.Join(filepath.Dir(stateDir), "r7-onnx-ctrl")
	if err := os.MkdirAll(controlDir, 0o700); err != nil {
		t.Fatalf("mkdir controlDir: %v", err)
	}

	stubServer := fmt.Sprintf(`
import argparse, hmac, json, os, signal, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

parser = argparse.ArgumentParser()
parser.add_argument("--host", default="127.0.0.1")
parser.add_argument("--port", type=int, default=0)
parser.add_argument("--models-root", required=True)
parser.add_argument("--state-dir", default="")
parser.add_argument("--hardware-accel-mode", default="auto")
args = parser.parse_args()

TOKEN = os.environ.get("LINGER_ONNX_AUTH_TOKEN", "")
PROVIDER = "CoreMLExecutionProvider" if args.hardware_accel_mode == "gpu" else "CPUExecutionProvider"
CTRL_DIR = %q
STATE_LOCK = threading.Lock()
ACTIVE_LOCK = threading.Lock()
ACTIVE_REQS = 0
LOADED = set()

def ctrl_path(name):
    return os.path.join(CTRL_DIR, name)

def ctrl_exists(name):
    return os.path.exists(ctrl_path(name))

def touch_ctrl(name):
    with open(ctrl_path(name), "w", encoding="utf-8") as fh:
        fh.write("1\n")

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        return
    def _send(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True
    def _auth(self):
        got = self.headers.get("Authorization", "")
        if not got.startswith("Bearer ") or not hmac.compare_digest(got[7:], TOKEN):
            self._send(401, {"error": {"code": "UNAUTHENTICATED", "message": "bad token"}})
            return False
        return True
    def do_GET(self):
        if not self._auth():
            return
        if self.path == "/health":
            if ctrl_exists("health_fail"):
                self._send(500, {"error": {"code": "HEALTH_FAILED", "message": "health unavailable"}})
                return
            with ACTIVE_LOCK:
                active_before = ACTIVE_REQS
            with STATE_LOCK:
                loaded = sorted(LOADED)
            with ACTIVE_LOCK:
                active_after = ACTIVE_REQS
            active_val = max(active_before, active_after)
            if ctrl_exists("health_force_active_1"):
                active_val = max(active_val, 1)
            payload = {
                "ok": True,
                "status": "ok",
                "provider": PROVIDER,
                "loaded_models": loaded,
            }
            if not ctrl_exists("health_omit_active"):
                payload["active_requests"] = active_val
            if active_val > 0:
                touch_ctrl("health_saw_active")
            self._send(200, payload)
            return
        self._send(404, {"error": {"code": "NOT_FOUND", "message": "not found"}})
    def do_POST(self):
        global ACTIVE_REQS
        if not self._auth():
            return
        with ACTIVE_LOCK:
            ACTIVE_REQS += 1
        ended = False
        def end_once():
            nonlocal ended
            global ACTIVE_REQS
            if not ended:
                ended = True
                with ACTIVE_LOCK:
                    ACTIVE_REQS = max(0, ACTIVE_REQS - 1)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length)
            if self.path == "/v1/rerank":
                doc = json.loads(raw.decode("utf-8"))
                docs = doc.get("documents", [])
                with STATE_LOCK:
                    LOADED.add("qwen3-reranker-0.6b-onnx")
                end_once()
                self._send(200, {
                    "model": "qwen3-reranker-0.6b-onnx",
                    "provider": PROVIDER,
                    "results": [{"index": i, "relevance_score": round(1.0 - i * 0.2, 4)} for i in range(len(docs))],
                })
                return
            if self.path == "/v1/embeddings":
                doc = json.loads(raw.decode("utf-8"))
                inp = doc.get("input", [])
                if isinstance(inp, str):
                    inp = [inp]
                if not inp:
                    end_once()
                    self._send(400, {"error": {"code": "INVALID_INPUT", "message": "input must not be empty"}})
                    return
                if ctrl_exists("pause_embed_before_load"):
                    touch_ctrl("embed_paused")
                    deadline = time.monotonic() + 10.0
                    while not ctrl_exists("release_embed") and time.monotonic() < deadline:
                        time.sleep(0.01)
                    if not ctrl_exists("abort_embed_without_load"):
                        with STATE_LOCK:
                            LOADED.add("qwen3-embedding-0.6b-onnx")
                    end_once()
                    touch_ctrl("embed_done")
                    if ctrl_exists("abort_embed_without_load"):
                        self._send(400, {"error": {"code": "INVALID_INPUT", "message": "failed before load"}})
                        return
                    vec = [1.0] + [0.0] * 1023
                    self._send(200, {
                        "object": "list",
                        "model": "qwen3-embedding-0.6b-onnx",
                        "provider": PROVIDER,
                        "data": [{"object": "embedding", "index": i, "embedding": vec} for i in range(len(inp))],
                    })
                    return
                with STATE_LOCK:
                    LOADED.add("qwen3-embedding-0.6b-onnx")
                vec = [1.0] + [0.0] * 1023
                end_once()
                self._send(200, {
                    "object": "list",
                    "model": "qwen3-embedding-0.6b-onnx",
                    "provider": PROVIDER,
                    "data": [{"object": "embedding", "index": i, "embedding": vec} for i in range(len(inp))],
                })
                return
            end_once()
            self._send(404, {"error": {"code": "NOT_FOUND", "message": "not found"}})
        finally:
            end_once()

srv = ThreadingHTTPServer((args.host, args.port), Handler)
srv.daemon_threads = True
def stop(*_a):
    threading.Thread(target=srv.shutdown, daemon=True).start()
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
sys.stdout.write(json.dumps({"event": "ready", "host": args.host, "port": srv.server_address[1], "provider": PROVIDER}) + "\n")
sys.stdout.flush()
try:
    srv.serve_forever(poll_interval=0.05)
finally:
    srv.server_close()
`, controlDir)

	serverPath := filepath.Join(modDir, "localmodels_multimodal", "workers", "onnx_server.py")
	if err := os.WriteFile(serverPath, []byte(stubServer), 0o600); err != nil {
		t.Fatalf("write r7 stub onnx_server.py: %v", err)
	}
	return stateDir, baseDir, toolsDir, modDir, controlDir
}

func TestR7_P1_3_ONNXCancelAfterDisconnectCheckFencedByActiveRequests(t *testing.T) {
	const (
		rerankerBytes  uint64 = 645_864_371
		embeddingBytes uint64 = 750_000_000
		combinedBytes  uint64 = rerankerBytes + embeddingBytes // 1,395,864,371
		llm14Pt5GiB    uint64 = (14 * giB) + (512 << 20)       // 15,569,256,448
	)

	postProxyCtx := func(ctx context.Context, proxyURL, proxyToken, path, body string) (int, string, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, proxyURL+path, strings.NewReader(body))
		if err != nil {
			return 0, "", err
		}
		req.Header.Set("Authorization", "Bearer "+proxyToken)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return 0, "", err
		}
		defer func() { _ = resp.Body.Close() }()
		raw, rErr := io.ReadAll(resp.Body)
		if rErr != nil {
			return resp.StatusCode, "", rErr
		}
		return resp.StatusCode, string(raw), nil
	}

	waitFile := func(t *testing.T, path string) {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := os.Stat(path); err == nil {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for marker file %s", path)
	}

	t.Run("PausedAfterDisconnectCheckActiveRequests1FencesAndBlocks14Point5GiBOvercommit", func(t *testing.T) {
		stateDir, baseDir, toolsDir, modDir, ctrlDir := setupR7StubONNXEnv(t)
		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      Default24GBSafeBudgetBytes,
			PinnedBytes:          0,
			UnloadTimeout:        5 * time.Second,
		})
		t.Cleanup(arb.Close)

		adapter, err := NewONNXAdapter(ONNXConfig{
			StateDirectory:  stateDir,
			BaseDirectory:   baseDir,
			ToolsDirectory:  toolsDir,
			PythonPath:      "python3",
			ModuleDirectory: modDir,
			Arbiter:         arb,
			IdleTTL:         5 * time.Minute,
		})
		if err != nil {
			t.Fatalf("NewONNXAdapter: %v", err)
		}
		t.Cleanup(func() {
			_ = os.WriteFile(filepath.Join(ctrlDir, "release_embed"), []byte("1"), 0o600)
			_ = adapter.Close(context.Background())
		})

		proxyURL, proxyTok, err := adapter.StartRetrievalProxy()
		if err != nil {
			t.Fatalf("StartRetrievalProxy: %v", err)
		}

		// 1. Warm reranker (645,864,371 bytes).
		code, body, err := postProxyCtx(context.Background(), proxyURL, proxyTok, "/v1/rerank", `{"query":"q","documents":["doc1"]}`)
		if err != nil || code != http.StatusOK {
			t.Fatalf("POST /v1/rerank = (%d, %s, %v), want 200", code, body, err)
		}
		if got := arb.Status().ONNXResidentBytes; got != rerankerBytes {
			t.Fatalf("ONNXResidentBytes after rerank = %d, want %d", got, rerankerBytes)
		}

		// 2. Pause embeddings AFTER disconnect check and BEFORE adding embedding to LOADED.
		if err := os.WriteFile(filepath.Join(ctrlDir, "pause_embed_before_load"), []byte("1"), 0o600); err != nil {
			t.Fatalf("write pause_embed_before_load: %v", err)
		}
		embCtx, embCancel := context.WithCancel(context.Background())
		embDone := make(chan error, 1)
		go func() {
			_, _, pErr := postProxyCtx(embCtx, proxyURL, proxyTok, "/v1/embeddings", `{"input":["hello"]}`)
			embDone <- pErr
		}()
		waitFile(t, filepath.Join(ctrlDir, "embed_paused"))
		embCancel()
		select {
		case pErr := <-embDone:
			if pErr == nil {
				t.Fatal("expected cancelled embeddings request to return error")
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for cancelled embeddings request")
		}

		// Wait briefly for server-side proxy handler defer finishCall(/health) to observe active_requests=1.
		waitFile(t, filepath.Join(ctrlDir, "health_saw_active"))

		// 3. Go MUST retain 1,395,864,371 bytes and refuse 14.5 GiB when eviction disallowed.
		if got := arb.Status().ONNXResidentBytes; got != combinedBytes {
			t.Fatalf("ONNXResidentBytes mid-load with active_requests=1 = %d, want %d", got, combinedBytes)
		}
		if adm, admErr := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
			ModelID:               "llm-14.5gib",
			EstimatedBytes:        llm14Pt5GiB,
			DisallowResidentEvict: true,
		}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
			if adm != nil {
				adm.Release()
			}
			t.Fatalf("AdmitLLM(14.5 GiB, DisallowResidentEvict) mid-load err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
		}

		// 4. Release Python worker to finish loading embeddings before active_requests drops to 0.
		if err := os.WriteFile(filepath.Join(ctrlDir, "release_embed"), []byte("1"), 0o600); err != nil {
			t.Fatalf("write release_embed: %v", err)
		}
		waitFile(t, filepath.Join(ctrlDir, "embed_done"))
		if got := arb.Status().ONNXResidentBytes; got != combinedBytes {
			t.Fatalf("ONNXResidentBytes after Python finished loading embeddings = %d, want %d", got, combinedBytes)
		}

		// 5. With eviction enabled, 14.5 GiB MUST evict ONNX before granting admission.
		grant, err := arb.AdmitModelLoad(context.Background(), localmodels.MemoryAdmissionRequest{
			ModelID:        "llm-14.5gib",
			EstimatedBytes: llm14Pt5GiB,
		})
		if err != nil {
			t.Fatalf("AdmitModelLoad(14.5 GiB) with eviction enabled failed: %v", err)
		}
		defer grant.Release()
		if got := arb.Status().ONNXResidentBytes; got != 0 {
			t.Fatalf("ONNXResidentBytes after 14.5 GiB eviction = %d, want 0", got)
		}
		if adapter.Running() {
			t.Fatal("expected ONNX worker evicted before 14.5 GiB grant")
		}
	})

	t.Run("MissingActiveRequestsOnCancelledEmbeddingsFailsClosed", func(t *testing.T) {
		stateDir, baseDir, toolsDir, modDir, ctrlDir := setupR7StubONNXEnv(t)
		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      Default24GBSafeBudgetBytes,
			PinnedBytes:          0,
		})
		t.Cleanup(arb.Close)

		adapter, err := NewONNXAdapter(ONNXConfig{
			StateDirectory:  stateDir,
			BaseDirectory:   baseDir,
			ToolsDirectory:  toolsDir,
			PythonPath:      "python3",
			ModuleDirectory: modDir,
			Arbiter:         arb,
			IdleTTL:         5 * time.Minute,
		})
		if err != nil {
			t.Fatalf("NewONNXAdapter: %v", err)
		}
		t.Cleanup(func() {
			_ = os.WriteFile(filepath.Join(ctrlDir, "release_embed"), []byte("1"), 0o600)
			_ = adapter.Close(context.Background())
		})

		proxyURL, proxyTok, err := adapter.StartRetrievalProxy()
		if err != nil {
			t.Fatalf("StartRetrievalProxy: %v", err)
		}

		code, body, err := postProxyCtx(context.Background(), proxyURL, proxyTok, "/v1/rerank", `{"query":"q","documents":["doc1"]}`)
		if err != nil || code != http.StatusOK {
			t.Fatalf("POST /v1/rerank = (%d, %s, %v), want 200", code, body, err)
		}

		// Legacy worker omits active_requests while returning only reranker on /health.
		if err := os.WriteFile(filepath.Join(ctrlDir, "health_omit_active"), []byte("1"), 0o600); err != nil {
			t.Fatalf("write health_omit_active: %v", err)
		}
		if err := os.WriteFile(filepath.Join(ctrlDir, "pause_embed_before_load"), []byte("1"), 0o600); err != nil {
			t.Fatalf("write pause_embed_before_load: %v", err)
		}
		if err := os.WriteFile(filepath.Join(ctrlDir, "abort_embed_without_load"), []byte("1"), 0o600); err != nil {
			t.Fatalf("write abort_embed_without_load: %v", err)
		}
		embCtx, embCancel := context.WithCancel(context.Background())
		embDone := make(chan error, 1)
		go func() {
			_, _, pErr := postProxyCtx(embCtx, proxyURL, proxyTok, "/v1/embeddings", `{"input":["hello"]}`)
			embDone <- pErr
		}()
		waitFile(t, filepath.Join(ctrlDir, "embed_paused"))
		embCancel()
		<-embDone
		_ = os.WriteFile(filepath.Join(ctrlDir, "release_embed"), []byte("1"), 0o600)
		waitFile(t, filepath.Join(ctrlDir, "embed_done"))

		// Wait until proxy handler finishes its releaseCallWithReconcile.
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			adapter.mu.Lock()
			inFlight := adapter.inFlight
			adapter.mu.Unlock()
			if inFlight == 0 {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}

		if got := arb.Status().ONNXResidentBytes; got != combinedBytes {
			t.Fatalf("ONNXResidentBytes without active_requests fence = %d, want %d", got, combinedBytes)
		}
		if adapter.reconcileWorkerHealth(context.Background()) {
			t.Fatal("expected un-fenced ONNX /health reconciliation to fail closed on cancelled dispatch")
		}
		if adm, admErr := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
			ModelID:               "llm-14.5gib",
			EstimatedBytes:        llm14Pt5GiB,
			DisallowResidentEvict: true,
		}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
			if adm != nil {
				adm.Release()
			}
			t.Fatalf("AdmitLLM(14.5 GiB) without active_requests fence err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
		}
	})
}

func TestR7_P2_ProductionHealthRetryPreventsUnnecessaryTTSAndRerankerEviction(t *testing.T) {
	const (
		mlxTTSBytes    uint64 = 2_800_000_000
		mlxASRBytes    uint64 = 3_400_000_000
		llm12Pt5GiB    uint64 = (12 * giB) + (512 << 20)
		rerankerBytes  uint64 = 645_864_371
		embeddingBytes uint64 = 750_000_000
		combinedONNX   uint64 = rerankerBytes + embeddingBytes
		llm14Pt5GiB    uint64 = (14 * giB) + (512 << 20)
	)

	wavB64 := base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))

	t.Run("MLXPreEvictionRefreshAndBackgroundRetryPreserveWarmTTSWithoutTestHelpers", func(t *testing.T) {
		t.Parallel()

		for _, mode := range []string{"immediate_pre_eviction_refresh", "background_retry_loop"} {
			t.Run(mode, func(t *testing.T) {
				t.Parallel()

				var healthRecovered atomic.Bool
				var healthCalls atomic.Int32
				var unloadCalls atomic.Int32
				asrEntered := make(chan struct{})
				var enteredOnce sync.Once
				serverDone := make(chan struct{})

				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					switch r.URL.Path {
					case "/v1/tts/synthesize":
						w.Header().Set("Content-Type", "audio/wav")
						w.Header().Set("X-Audio-Sample-Rate", "24000")
						w.Header().Set("X-Audio-Duration-Ms", "100")
						w.Header().Set("X-Effective-Device", "metal")
						_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00"))
					case "/v1/asr/transcribe":
						_, _ = io.Copy(io.Discard, r.Body)
						enteredOnce.Do(func() { close(asrEntered) })
						// Cancelled before loading ASR; worker retains only warm TTS.
						select {
						case <-r.Context().Done():
						case <-serverDone:
						}
					case "/health":
						healthCalls.Add(1)
						activeVal := 1
						if healthRecovered.Load() {
							activeVal = 0
						}
						w.Header().Set("Content-Type", "application/json")
						_ = json.NewEncoder(w).Encode(map[string]any{
							"ok":              true,
							"engine":          EngineMLXAudio,
							"active_model":    ModelIDQwen3TTSCustomVoice,
							"loaded_models":   []string{ModelIDQwen3TTSCustomVoice},
							"active_requests": activeVal,
						})
					case "/v1/unload":
						unloadCalls.Add(1)
						w.Header().Set("Content-Type", "application/json")
						_, _ = w.Write([]byte(`{"ok":true}`))
					default:
						w.WriteHeader(http.StatusNotFound)
					}
				}))
				defer srv.Close()
				defer close(serverDone)

				arb := NewMemoryArbiter(ArbiterConfig{
					HostTotalMemoryBytes: 24 * giB,
					SafeBudgetBytes:      Default24GBSafeBudgetBytes,
					PinnedBytes:          0,
					UnloadTimeout:        2 * time.Second,
				})
				t.Cleanup(arb.Close)

				workerDone := make(chan struct{})
				prov, err := NewAudioProvider(AudioProviderConfig{
					StateDirectory: t.TempDir(),
					HostGOOS:       "darwin",
					HostGOARCH:     "arm64",
					Arbiter:        arb,
					HTTPClient:     srv.Client(),
					WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
						return &managedAudioWorker{
							engine:       engine,
							baseURL:      srv.URL,
							bearerToken:  "tok-r7-p2-mlx-" + mode,
							useGPU:       useGPU,
							loadedModels: map[string]bool{},
							done:         workerDone,
						}, nil
					},
				})
				if err != nil {
					t.Fatalf("NewAudioProvider: %v", err)
				}
				t.Cleanup(func() {
					close(workerDone)
					_ = prov.Close(context.Background())
				})

				// 1. Warm MLX TTS (2.8 GB).
				if _, err := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
					ModelID: ModelIDQwen3TTSCustomVoice,
					Input:   "hello",
				}); err != nil {
					t.Fatalf("MLX TTS Synthesize: %v", err)
				}

				// 2. Cancel MLX ASR while initial /health reports active_requests=1 (inconclusive).
				asrCtx, asrCancel := context.WithCancel(context.Background())
				asrErrCh := make(chan error, 1)
				go func() {
					_, tErr := prov.Transcribe(asrCtx, localmodels.SpeechTranscribeRequest{
						ModelID:        ModelIDQwen3ASR8Bit,
						AudioWavBase64: wavB64,
					})
					asrErrCh <- tErr
				}()
				<-asrEntered
				asrCancel()
				if tErr := <-asrErrCh; tErr == nil {
					t.Fatal("expected cancelled MLX ASR error")
				}
				if got := arb.Status().AudioResidentBytes; got != mlxASRBytes {
					t.Fatalf("AudioResidentBytes while initial /health inconclusive = %d, want %d", got, mlxASRBytes)
				}

				// 3. Worker settles with active_requests=0 and only TTS loaded.
				// ZERO test-only recovery helpers are called below.
				healthRecovered.Store(true)

				if mode == "background_retry_loop" {
					deadline := time.Now().Add(5 * time.Second)
					for time.Now().Before(deadline) {
						if arb.Status().AudioResidentBytes == mlxTTSBytes {
							break
						}
						time.Sleep(10 * time.Millisecond)
					}
					if got := arb.Status().AudioResidentBytes; got != mlxTTSBytes {
						t.Fatalf("production background retry did not narrow MLX bytes: got %d, want %d (healthCalls=%d)",
							got, mlxTTSBytes, healthCalls.Load())
					}
				}

				// 4. Subsequent 12.5 GiB LLM admission MUST succeed WITHOUT evicting warm TTS.
				grant, err := arb.AdmitModelLoad(context.Background(), localmodels.MemoryAdmissionRequest{
					ModelID:        "llm-12.5gib",
					EstimatedBytes: llm12Pt5GiB,
				})
				if err != nil {
					t.Fatalf("AdmitModelLoad(12.5 GiB) failed: %v", err)
				}
				defer grant.Release()

				if got := unloadCalls.Load(); got != 0 {
					t.Fatalf("warm MLX TTS was unnecessarily evicted (%d /v1/unload calls)", got)
				}
				if got := arb.Status().AudioResidentBytes; got != mlxTTSBytes {
					t.Fatalf("AudioResidentBytes after 12.5 GiB admission = %d, want %d", got, mlxTTSBytes)
				}
			})
		}
	})

	t.Run("ONNXPreEvictionRefreshAndBackgroundRetryPreserveWarmRerankerWithoutTestHelpers", func(t *testing.T) {
		postProxyCtx := func(ctx context.Context, proxyURL, proxyToken, path, body string) (int, string, error) {
			req, err := http.NewRequestWithContext(ctx, http.MethodPost, proxyURL+path, strings.NewReader(body))
			if err != nil {
				return 0, "", err
			}
			req.Header.Set("Authorization", "Bearer "+proxyToken)
			req.Header.Set("Content-Type", "application/json")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				return 0, "", err
			}
			defer func() { _ = resp.Body.Close() }()
			raw, rErr := io.ReadAll(resp.Body)
			if rErr != nil {
				return resp.StatusCode, "", rErr
			}
			return resp.StatusCode, string(raw), nil
		}

		for _, mode := range []string{"immediate_pre_eviction_refresh", "background_retry_loop"} {
			t.Run(mode, func(t *testing.T) {
				stateDir, baseDir, toolsDir, modDir, ctrlDir := setupR7StubONNXEnv(t)
				arb := NewMemoryArbiter(ArbiterConfig{
					HostTotalMemoryBytes: 24 * giB,
					SafeBudgetBytes:      Default24GBSafeBudgetBytes,
					PinnedBytes:          0,
					UnloadTimeout:        5 * time.Second,
				})
				t.Cleanup(arb.Close)

				adapter, err := NewONNXAdapter(ONNXConfig{
					StateDirectory:  stateDir,
					BaseDirectory:   baseDir,
					ToolsDirectory:  toolsDir,
					PythonPath:      "python3",
					ModuleDirectory: modDir,
					Arbiter:         arb,
					IdleTTL:         5 * time.Minute,
				})
				if err != nil {
					t.Fatalf("NewONNXAdapter: %v", err)
				}
				t.Cleanup(func() { _ = adapter.Close(context.Background()) })

				proxyURL, proxyTok, err := adapter.StartRetrievalProxy()
				if err != nil {
					t.Fatalf("StartRetrievalProxy: %v", err)
				}

				// 1. Warm ONNX reranker (645,864,371 bytes).
				code, body, err := postProxyCtx(context.Background(), proxyURL, proxyTok, "/v1/rerank", `{"query":"q","documents":["doc1"]}`)
				if err != nil || code != http.StatusOK {
					t.Fatalf("POST /v1/rerank = (%d, %s, %v), want 200", code, body, err)
				}
				if got := arb.Status().ONNXResidentBytes; got != rerankerBytes {
					t.Fatalf("ONNXResidentBytes after rerank = %d, want %d", got, rerankerBytes)
				}

				// 2. Make initial /health inconclusive (active_requests=1), then send pre-load failing embeddings (400).
				forceActiveFlag := filepath.Join(ctrlDir, "health_force_active_1")
				if err := os.WriteFile(forceActiveFlag, []byte("1"), 0o600); err != nil {
					t.Fatalf("write health_force_active_1: %v", err)
				}
				code, _, err = postProxyCtx(context.Background(), proxyURL, proxyTok, "/v1/embeddings", `{"input":[]}`)
				if err != nil || code != http.StatusBadRequest {
					t.Fatalf("POST /v1/embeddings(empty) = (%d, %v), want 400", code, err)
				}
				if got := arb.Status().ONNXResidentBytes; got != combinedONNX {
					t.Fatalf("ONNXResidentBytes while initial /health inconclusive = %d, want %d", got, combinedONNX)
				}

				// 3. Worker settles with active_requests=0 and only reranker loaded.
				// ZERO test-only recovery helpers are called below.
				if err := os.Remove(forceActiveFlag); err != nil {
					t.Fatalf("remove health_force_active_1: %v", err)
				}

				if mode == "background_retry_loop" {
					deadline := time.Now().Add(5 * time.Second)
					for time.Now().Before(deadline) {
						if arb.Status().ONNXResidentBytes == rerankerBytes {
							break
						}
						time.Sleep(10 * time.Millisecond)
					}
					if got := arb.Status().ONNXResidentBytes; got != rerankerBytes {
						t.Fatalf("production background retry did not narrow ONNX bytes: got %d, want %d", got, rerankerBytes)
					}
				}

				// 4. Subsequent 14.5 GiB LLM admission MUST succeed WITHOUT evicting warm reranker.
				grant, err := arb.AdmitModelLoad(context.Background(), localmodels.MemoryAdmissionRequest{
					ModelID:        "llm-14.5gib",
					EstimatedBytes: llm14Pt5GiB,
				})
				if err != nil {
					t.Fatalf("AdmitModelLoad(14.5 GiB) failed: %v", err)
				}
				defer grant.Release()

				if !adapter.Running() {
					t.Fatal("warm ONNX reranker worker was unnecessarily evicted")
				}
				if got := arb.Status().ONNXResidentBytes; got != rerankerBytes {
					t.Fatalf("ONNXResidentBytes after 14.5 GiB admission = %d, want %d", got, rerankerBytes)
				}
			})
		}
	})

	t.Run("ONNXCancelledEmbeddingsProductionRetryPreservesWarmRerankerWithoutTestHelpers", func(t *testing.T) {
		postProxyCtx := func(ctx context.Context, proxyURL, proxyToken, path, body string) (int, string, error) {
			req, err := http.NewRequestWithContext(ctx, http.MethodPost, proxyURL+path, strings.NewReader(body))
			if err != nil {
				return 0, "", err
			}
			req.Header.Set("Authorization", "Bearer "+proxyToken)
			req.Header.Set("Content-Type", "application/json")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				return 0, "", err
			}
			defer func() { _ = resp.Body.Close() }()
			raw, rErr := io.ReadAll(resp.Body)
			if rErr != nil {
				return resp.StatusCode, "", rErr
			}
			return resp.StatusCode, string(raw), nil
		}

		waitFile := func(t *testing.T, path string) {
			t.Helper()
			deadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(deadline) {
				if _, err := os.Stat(path); err == nil {
					return
				}
				time.Sleep(10 * time.Millisecond)
			}
			t.Fatalf("timed out waiting for marker file %s", path)
		}

		for _, mode := range []string{"immediate_pre_eviction_refresh", "background_retry_loop"} {
			t.Run(mode, func(t *testing.T) {
				stateDir, baseDir, toolsDir, modDir, ctrlDir := setupR7StubONNXEnv(t)
				arb := NewMemoryArbiter(ArbiterConfig{
					HostTotalMemoryBytes: 24 * giB,
					SafeBudgetBytes:      Default24GBSafeBudgetBytes,
					PinnedBytes:          0,
					UnloadTimeout:        5 * time.Second,
				})
				t.Cleanup(arb.Close)

				adapter, err := NewONNXAdapter(ONNXConfig{
					StateDirectory:  stateDir,
					BaseDirectory:   baseDir,
					ToolsDirectory:  toolsDir,
					PythonPath:      "python3",
					ModuleDirectory: modDir,
					Arbiter:         arb,
					IdleTTL:         5 * time.Minute,
				})
				if err != nil {
					t.Fatalf("NewONNXAdapter: %v", err)
				}
				t.Cleanup(func() {
					_ = os.WriteFile(filepath.Join(ctrlDir, "release_embed"), []byte("1"), 0o600)
					_ = adapter.Close(context.Background())
				})

				proxyURL, proxyTok, err := adapter.StartRetrievalProxy()
				if err != nil {
					t.Fatalf("StartRetrievalProxy: %v", err)
				}

				// 1. Warm reranker (645,864,371 bytes).
				code, body, err := postProxyCtx(context.Background(), proxyURL, proxyTok, "/v1/rerank", `{"query":"q","documents":["doc1"]}`)
				if err != nil || code != http.StatusOK {
					t.Fatalf("POST /v1/rerank = (%d, %s, %v), want 200", code, body, err)
				}

				// 2. Cancelled embeddings pauses before loading and will abort without loading.
				if err := os.WriteFile(filepath.Join(ctrlDir, "pause_embed_before_load"), []byte("1"), 0o600); err != nil {
					t.Fatalf("write pause_embed_before_load: %v", err)
				}
				if err := os.WriteFile(filepath.Join(ctrlDir, "abort_embed_without_load"), []byte("1"), 0o600); err != nil {
					t.Fatalf("write abort_embed_without_load: %v", err)
				}
				embCtx, embCancel := context.WithCancel(context.Background())
				embDone := make(chan error, 1)
				go func() {
					_, _, pErr := postProxyCtx(embCtx, proxyURL, proxyTok, "/v1/embeddings", `{"input":["hello"]}`)
					embDone <- pErr
				}()
				waitFile(t, filepath.Join(ctrlDir, "embed_paused"))
				embCancel()
				if pErr := <-embDone; pErr == nil {
					t.Fatal("expected cancelled embeddings error")
				}
				waitFile(t, filepath.Join(ctrlDir, "health_saw_active"))
				if got := arb.Status().ONNXResidentBytes; got != combinedONNX {
					t.Fatalf("ONNXResidentBytes while cancelled embed active = %d, want %d", got, combinedONNX)
				}

				// 3. Release worker to abort cleanly without loading embeddings (active_requests -> 0).
				if err := os.WriteFile(filepath.Join(ctrlDir, "release_embed"), []byte("1"), 0o600); err != nil {
					t.Fatalf("write release_embed: %v", err)
				}
				waitFile(t, filepath.Join(ctrlDir, "embed_done"))

				if mode == "background_retry_loop" {
					deadline := time.Now().Add(5 * time.Second)
					for time.Now().Before(deadline) {
						if arb.Status().ONNXResidentBytes == rerankerBytes {
							break
						}
						time.Sleep(10 * time.Millisecond)
					}
					if got := arb.Status().ONNXResidentBytes; got != rerankerBytes {
						t.Fatalf("production background retry did not narrow cancelled ONNX embed: got %d, want %d", got, rerankerBytes)
					}
				}

				// 4. Subsequent 14.5 GiB admission MUST succeed WITHOUT evicting warm reranker.
				grant, err := arb.AdmitModelLoad(context.Background(), localmodels.MemoryAdmissionRequest{
					ModelID:        "llm-14.5gib",
					EstimatedBytes: llm14Pt5GiB,
				})
				if err != nil {
					t.Fatalf("AdmitModelLoad(14.5 GiB) failed: %v", err)
				}
				defer grant.Release()

				if !adapter.Running() {
					t.Fatal("warm ONNX reranker was unnecessarily evicted after cancelled embed recovery")
				}
				if got := arb.Status().ONNXResidentBytes; got != rerankerBytes {
					t.Fatalf("ONNXResidentBytes after 14.5 GiB admission = %d, want %d", got, rerankerBytes)
				}
			})
		}
	})
}

func TestR8_P1_1_SherpaUnloadOvertakingCancelledPreLockFunASRRetainsCharge(t *testing.T) {
	t.Parallel()

	const (
		kokoroBytes   uint64 = 805_306_368
		funasrBytes   uint64 = 1_288_490_188
		combinedBytes uint64 = kokoroBytes + funasrBytes // 2,093,796,556
		llm14GiB      uint64 = 14 * giB                  // 15,032,385,536
	)

	wavB64 := base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))

	for _, tc := range []struct {
		name            string
		loadAfterUnload bool
	}{
		{name: "PreLockFunASRLoadsAfterUnload200", loadAfterUnload: true},
		{name: "PreLockFunASRAbortsAndFreshIdleHealthClears", loadAfterUnload: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			var (
				stateMu      sync.Mutex
				funasrLoaded bool
				activeReqs   int
				unloadCalls  atomic.Int32
			)
			asrEntered := make(chan struct{})
			var asrEnteredOnce sync.Once
			releasePreLockASR := make(chan struct{})
			asrHandlerDone := make(chan struct{})
			serverDone := make(chan struct{})

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/v1/tts/synthesize":
					w.Header().Set("Content-Type", "audio/wav")
					w.Header().Set("X-Audio-Sample-Rate", "24000")
					w.Header().Set("X-Audio-Duration-Ms", "100")
					w.Header().Set("X-Effective-Device", "cpu")
					_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00"))
				case "/v1/asr/transcribe":
					_, _ = io.Copy(io.Discard, r.Body)
					stateMu.Lock()
					activeReqs++
					stateMu.Unlock()
					defer func() {
						stateMu.Lock()
						if tc.loadAfterUnload {
							funasrLoaded = true
						}
						activeReqs--
						stateMu.Unlock()
						close(asrHandlerDone)
					}()
					asrEnteredOnce.Do(func() { close(asrEntered) })
					// Simulated pre-lock delay: handler stays active past client
					// cancel and past the overtaking /v1/unload HTTP 200.
					select {
					case <-releasePreLockASR:
					case <-serverDone:
					}
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"text":"ok","language":"en","duration_ms":50,"model":"lx-funasr-nano-int8","effective_device":"cpu"}`))
				case "/v1/unload":
					unloadCalls.Add(1)
					// Overtakes pre-lock FunASR, sees FunASR not yet loaded, returns HTTP 200.
					stateMu.Lock()
					funasrLoaded = false
					stateMu.Unlock()
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"ok":true,"model":"lx-funasr-nano-int8"}`))
				case "/health":
					stateMu.Lock()
					loaded := []string{ModelIDKokoroV11}
					if funasrLoaded {
						loaded = append(loaded, ModelIDFunASRNano)
					}
					curActive := activeReqs
					stateMu.Unlock()
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(map[string]any{
						"ok":              true,
						"engine":          EngineSherpaONNX,
						"active_model":    ModelIDKokoroV11,
						"loaded_models":   loaded,
						"active_requests": curActive,
					})
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer srv.Close()
			defer close(serverDone)

			arb := NewMemoryArbiter(ArbiterConfig{
				HostTotalMemoryBytes: 24 * giB,
				SafeBudgetBytes:      Default24GBSafeBudgetBytes,
				PinnedBytes:          0,
			})
			t.Cleanup(arb.Close)

			workerDone := make(chan struct{})
			prov, err := NewAudioProvider(AudioProviderConfig{
				StateDirectory: t.TempDir(),
				HostGOOS:       "darwin",
				HostGOARCH:     "arm64",
				Arbiter:        arb,
				HTTPClient:     srv.Client(),
				WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
					return &managedAudioWorker{
						engine:       engine,
						baseURL:      srv.URL,
						bearerToken:  "tok-r8-p1-1-" + tc.name,
						useGPU:       useGPU,
						loadedModels: map[string]bool{},
						done:         workerDone,
					}, nil
				},
			})
			if err != nil {
				t.Fatalf("NewAudioProvider: %v", err)
			}
			t.Cleanup(func() {
				select {
				case <-releasePreLockASR:
				default:
					close(releasePreLockASR)
				}
				select {
				case <-workerDone:
				default:
					close(workerDone)
				}
				_ = prov.Close(context.Background())
			})

			// 1. Warm Kokoro TTS (805,306,368 bytes).
			if _, err := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
				ModelID: ModelIDKokoroV11,
				Input:   "hello",
			}); err != nil {
				t.Fatalf("Kokoro Synthesize: %v", err)
			}

			// 2. Dispatch FunASR and cancel while handler is paused pre-lock.
			asrCtx, asrCancel := context.WithCancel(context.Background())
			asrErrCh := make(chan error, 1)
			go func() {
				_, tErr := prov.Transcribe(asrCtx, localmodels.SpeechTranscribeRequest{
					ModelID:        ModelIDFunASRNano,
					AudioWavBase64: wavB64,
				})
				asrErrCh <- tErr
			}()
			<-asrEntered
			asrCancel()
			if tErr := <-asrErrCh; tErr == nil {
				t.Fatal("expected cancelled FunASR Transcribe error")
			}
			if got := arb.Status().AudioResidentBytes; got != combinedBytes {
				t.Fatalf("AudioResidentBytes after cancel = %d, want %d", got, combinedBytes)
			}

			// 3. Subsequent /v1/unload returns HTTP 200 overtaking pre-lock FunASR.
			// Uncertain FunASR charge MUST remain 2,093,796,556 and block 14 GiB LLM.
			prov.UnloadModel(context.Background(), ModelIDFunASRNano)
			if got := unloadCalls.Load(); got != 1 {
				t.Fatalf("unloadCalls = %d, want 1", got)
			}
			if got := arb.Status().AudioResidentBytes; got != combinedBytes {
				t.Fatalf("AudioResidentBytes after overtaking /v1/unload 200 = %d, want %d", got, combinedBytes)
			}
			if adm, admErr := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
				ModelID:               "llm-14gib",
				EstimatedBytes:        llm14GiB,
				DisallowResidentEvict: true,
			}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
				if adm != nil {
					adm.Release()
				}
				t.Fatalf("AdmitLLM(14 GiB) after overtaking /v1/unload 200 err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
			}

			// 4. Release pre-lock FunASR handler and verify post-epoch idle /health outcome.
			close(releasePreLockASR)
			<-asrHandlerDone

			if tc.loadAfterUnload {
				if !prov.reconcileEngineHealth(context.Background(), EngineSherpaONNX) {
					t.Fatal("expected post-epoch idle /health reconcile to succeed")
				}
				if got := arb.Status().AudioResidentBytes; got != combinedBytes {
					t.Fatalf("AudioResidentBytes after pre-lock FunASR loaded = %d, want %d", got, combinedBytes)
				}
				if adm, admErr := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
					ModelID:               "llm-14gib",
					EstimatedBytes:        llm14GiB,
					DisallowResidentEvict: true,
				}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
					if adm != nil {
						adm.Release()
					}
					t.Fatalf("AdmitLLM(14 GiB) with FunASR loaded err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
				}
				return
			}

			// When pre-lock FunASR aborted without loading, fresh post-epoch idle
			// /health (via production retry or pre-eviction reconcile) clears FunASR.
			deadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(deadline) {
				if arb.Status().AudioResidentBytes == kokoroBytes {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			if got := arb.Status().AudioResidentBytes; got != kokoroBytes {
				t.Fatalf("AudioResidentBytes after fresh post-epoch idle /health = %d, want %d", got, kokoroBytes)
			}
			adm, err := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
				ModelID:               "llm-14gib",
				EstimatedBytes:        llm14GiB,
				DisallowResidentEvict: true,
			})
			if err != nil {
				t.Fatalf("AdmitLLM(14 GiB) after idle /health confirmation failed: %v", err)
			}
			adm.Release()
		})
	}
}

func TestR8_P1_2_MLXTTSSuccessOvertakingCancelledPreLockASRRetainsLargerCharge(t *testing.T) {
	t.Parallel()

	const (
		mlxTTSBytes uint64 = 2_800_000_000
		mlxASRBytes uint64 = 3_400_000_000
		llm12Pt5GiB uint64 = (12 * giB) + (512 << 20)
	)

	wavB64 := base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))

	for _, tc := range []struct {
		name             string
		asrReplacesAfter bool
	}{
		{name: "PreLockASRReplacesTTSAfterTTSSuccess", asrReplacesAfter: true},
		{name: "PreLockASRAbortsAndFreshIdleHealthNarrowsToTTS", asrReplacesAfter: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			var (
				stateMu     sync.Mutex
				loadedModel = ModelIDQwen3TTSCustomVoice
				activeReqs  int
				unloadCalls atomic.Int32
			)
			asrEntered := make(chan struct{})
			var asrEnteredOnce sync.Once
			releasePreLockASR := make(chan struct{})
			asrHandlerDone := make(chan struct{})
			serverDone := make(chan struct{})

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/v1/tts/synthesize":
					stateMu.Lock()
					loadedModel = ModelIDQwen3TTSCustomVoice
					stateMu.Unlock()
					w.Header().Set("Content-Type", "audio/wav")
					w.Header().Set("X-Audio-Sample-Rate", "24000")
					w.Header().Set("X-Audio-Duration-Ms", "100")
					w.Header().Set("X-Effective-Device", "metal")
					_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00"))
				case "/v1/asr/transcribe":
					_, _ = io.Copy(io.Discard, r.Body)
					stateMu.Lock()
					activeReqs++
					stateMu.Unlock()
					defer func() {
						stateMu.Lock()
						if tc.asrReplacesAfter {
							loadedModel = ModelIDQwen3ASR8Bit
						}
						activeReqs--
						stateMu.Unlock()
						close(asrHandlerDone)
					}()
					asrEnteredOnce.Do(func() { close(asrEntered) })
					select {
					case <-releasePreLockASR:
					case <-serverDone:
					}
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"text":"ok","language":"en","duration_ms":50,"model":"lx-qwen3-asr-1.7b-8bit","effective_device":"metal"}`))
				case "/v1/unload":
					unloadCalls.Add(1)
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"ok":true}`))
				case "/health":
					stateMu.Lock()
					curModel := loadedModel
					curActive := activeReqs
					stateMu.Unlock()
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(map[string]any{
						"ok":              true,
						"engine":          EngineMLXAudio,
						"active_model":    curModel,
						"loaded_models":   []string{curModel},
						"active_requests": curActive,
					})
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer srv.Close()
			defer close(serverDone)

			arb := NewMemoryArbiter(ArbiterConfig{
				HostTotalMemoryBytes: 24 * giB,
				SafeBudgetBytes:      Default24GBSafeBudgetBytes,
				PinnedBytes:          0,
			})
			t.Cleanup(arb.Close)

			workerDone := make(chan struct{})
			prov, err := NewAudioProvider(AudioProviderConfig{
				StateDirectory: t.TempDir(),
				HostGOOS:       "darwin",
				HostGOARCH:     "arm64",
				Arbiter:        arb,
				HTTPClient:     srv.Client(),
				WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
					return &managedAudioWorker{
						engine:       engine,
						baseURL:      srv.URL,
						bearerToken:  "tok-r8-p1-2-" + tc.name,
						useGPU:       useGPU,
						loadedModels: map[string]bool{},
						done:         workerDone,
					}, nil
				},
			})
			if err != nil {
				t.Fatalf("NewAudioProvider: %v", err)
			}
			t.Cleanup(func() {
				select {
				case <-releasePreLockASR:
				default:
					close(releasePreLockASR)
				}
				select {
				case <-workerDone:
				default:
					close(workerDone)
				}
				_ = prov.Close(context.Background())
			})

			// 1. Warm MLX TTS (2,800,000,000 bytes).
			if _, err := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
				ModelID: ModelIDQwen3TTSCustomVoice,
				Input:   "hello",
			}); err != nil {
				t.Fatalf("initial MLX TTS Synthesize: %v", err)
			}
			if got := arb.Status().AudioResidentBytes; got != mlxTTSBytes {
				t.Fatalf("AudioResidentBytes after warm TTS = %d, want %d", got, mlxTTSBytes)
			}

			// 2. Dispatch MLX ASR (3,400,000,000 bytes) and cancel while paused pre-lock.
			asrCtx, asrCancel := context.WithCancel(context.Background())
			asrErrCh := make(chan error, 1)
			go func() {
				_, tErr := prov.Transcribe(asrCtx, localmodels.SpeechTranscribeRequest{
					ModelID:        ModelIDQwen3ASR8Bit,
					AudioWavBase64: wavB64,
				})
				asrErrCh <- tErr
			}()
			<-asrEntered
			asrCancel()
			if tErr := <-asrErrCh; tErr == nil {
				t.Fatal("expected cancelled MLX ASR error")
			}
			if got := arb.Status().AudioResidentBytes; got != mlxASRBytes {
				t.Fatalf("AudioResidentBytes after ASR cancel = %d, want %d", got, mlxASRBytes)
			}

			// 3. Subsequent MLX TTS succeeds while pre-lock ASR is still active.
			// Go MUST retain 3,400,000,000 bytes (NOT drop to 2,800,000,000!) and
			// refuse 12.5 GiB LLM without eviction.
			if _, err := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
				ModelID: ModelIDQwen3TTSCustomVoice,
				Input:   "overtaking tts",
			}); err != nil {
				t.Fatalf("overtaking MLX TTS Synthesize: %v", err)
			}
			if got := arb.Status().AudioResidentBytes; got != mlxASRBytes {
				t.Fatalf("AudioResidentBytes after overtaking MLX TTS success = %d, want %d", got, mlxASRBytes)
			}
			if adm, admErr := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
				ModelID:               "llm-12.5gib",
				EstimatedBytes:        llm12Pt5GiB,
				DisallowResidentEvict: true,
			}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
				if adm != nil {
					adm.Release()
				}
				t.Fatalf("AdmitLLM(12.5 GiB) after overtaking MLX TTS success err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
			}

			// 4. Release pre-lock ASR handler and check final post-epoch idle /health.
			close(releasePreLockASR)
			<-asrHandlerDone

			if tc.asrReplacesAfter {
				if !prov.reconcileEngineHealth(context.Background(), EngineMLXAudio) {
					t.Fatal("expected post-epoch idle MLX /health reconcile to succeed")
				}
				if got := arb.Status().AudioResidentBytes; got != mlxASRBytes {
					t.Fatalf("AudioResidentBytes after pre-lock ASR replaced TTS = %d, want %d", got, mlxASRBytes)
				}
				if adm, admErr := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
					ModelID:               "llm-12.5gib",
					EstimatedBytes:        llm12Pt5GiB,
					DisallowResidentEvict: true,
				}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
					if adm != nil {
						adm.Release()
					}
					t.Fatalf("AdmitLLM(12.5 GiB) with ASR resident err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
				}
				return
			}

			// When pre-lock ASR exited without replacing TTS, fresh post-epoch idle
			// /health narrows charge back to 2,800,000,000 and 12.5 GiB fits cleanly.
			deadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(deadline) {
				if arb.Status().AudioResidentBytes == mlxTTSBytes {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			if got := arb.Status().AudioResidentBytes; got != mlxTTSBytes {
				t.Fatalf("AudioResidentBytes after fresh post-epoch idle /health = %d, want %d", got, mlxTTSBytes)
			}
			grant, err := arb.AdmitModelLoad(context.Background(), localmodels.MemoryAdmissionRequest{
				ModelID:        "llm-12.5gib",
				EstimatedBytes: llm12Pt5GiB,
			})
			if err != nil {
				t.Fatalf("AdmitModelLoad(12.5 GiB) after idle /health narrowing failed: %v", err)
			}
			grant.Release()
			if got := unloadCalls.Load(); got != 0 {
				t.Fatalf("warm MLX TTS was unexpectedly evicted (%d unloads)", got)
			}
		})
	}
}

func setupR8StubONNXEnv(t *testing.T) (stateDir, baseDir, toolsDir, modDir, controlDir string) {
	t.Helper()
	stateDir, baseDir, toolsDir, modDir = setupStubONNXEnv(t, true, true, true)
	controlDir = filepath.Join(filepath.Dir(stateDir), "r8-onnx-ctrl")
	if err := os.MkdirAll(controlDir, 0o700); err != nil {
		t.Fatalf("mkdir controlDir: %v", err)
	}

	stubServer := fmt.Sprintf(`
import argparse, hmac, json, os, signal, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

parser = argparse.ArgumentParser()
parser.add_argument("--host", default="127.0.0.1")
parser.add_argument("--port", type=int, default=0)
parser.add_argument("--models-root", required=True)
parser.add_argument("--state-dir", default="")
parser.add_argument("--hardware-accel-mode", default="auto")
args = parser.parse_args()

TOKEN = os.environ.get("LINGER_ONNX_AUTH_TOKEN", "")
PROVIDER = "CoreMLExecutionProvider" if args.hardware_accel_mode == "gpu" else "CPUExecutionProvider"
CTRL_DIR = %q
STATE_LOCK = threading.Lock()
ACTIVE_LOCK = threading.Lock()
ACTIVE_REQS = 0
LOADED = set()
HEALTH_PAUSE_CONSUMED = False

def ctrl_path(name):
    return os.path.join(CTRL_DIR, name)

def ctrl_exists(name):
    return os.path.exists(ctrl_path(name))

def touch_ctrl(name):
    with open(ctrl_path(name), "w", encoding="utf-8") as fh:
        fh.write("1\n")

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        return
    def _send(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True
    def _auth(self):
        got = self.headers.get("Authorization", "")
        if not got.startswith("Bearer ") or not hmac.compare_digest(got[7:], TOKEN):
            self._send(401, {"error": {"code": "UNAUTHENTICATED", "message": "bad token"}})
            return False
        return True
    def do_GET(self):
        global HEALTH_PAUSE_CONSUMED
        if not self._auth():
            return
        if self.path == "/health":
            should_pause = False
            with ACTIVE_LOCK:
                if ctrl_exists("pause_next_health_zero") and not HEALTH_PAUSE_CONSUMED:
                    HEALTH_PAUSE_CONSUMED = True
                    should_pause = True
                active_val = ACTIVE_REQS
            if should_pause:
                # Snapshot pre-POST active_requests=0 & reranker-only before blocking.
                touch_ctrl("stale_health_entered")
                deadline = time.monotonic() + 10.0
                while not ctrl_exists("release_stale_health") and time.monotonic() < deadline:
                    time.sleep(0.01)
                self._send(200, {
                    "ok": True,
                    "status": "ok",
                    "provider": PROVIDER,
                    "loaded_models": ["qwen3-reranker-0.6b-onnx"],
                    "active_requests": 0,
                })
                return
            with STATE_LOCK:
                loaded = sorted(LOADED)
            with ACTIVE_LOCK:
                active_after = ACTIVE_REQS
            active_val = max(active_val, active_after)
            if ctrl_exists("record_health_while_embed"):
                touch_ctrl("health_called_while_embed")
            self._send(200, {
                "ok": True,
                "status": "ok",
                "provider": PROVIDER,
                "loaded_models": loaded,
                "active_requests": active_val,
            })
            return
        self._send(404, {"error": {"code": "NOT_FOUND", "message": "not found"}})
    def do_POST(self):
        global ACTIVE_REQS
        if not self._auth():
            return
        with ACTIVE_LOCK:
            ACTIVE_REQS += 1
        try:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length)
            if self.path == "/v1/rerank":
                doc = json.loads(raw.decode("utf-8"))
                docs = doc.get("documents", [])
                with STATE_LOCK:
                    LOADED.add("qwen3-reranker-0.6b-onnx")
                self._send(200, {
                    "model": "qwen3-reranker-0.6b-onnx",
                    "provider": PROVIDER,
                    "results": [{"index": i, "relevance_score": round(1.0 - i * 0.2, 4)} for i in range(len(docs))],
                })
                return
            if self.path == "/v1/embeddings":
                doc = json.loads(raw.decode("utf-8"))
                inp = doc.get("input", [])
                if isinstance(inp, str):
                    inp = [inp]
                if not inp:
                    self._send(400, {"error": {"code": "INVALID_INPUT", "message": "input must not be empty"}})
                    return
                if ctrl_exists("pause_embed_before_load"):
                    touch_ctrl("embed_paused")
                    deadline = time.monotonic() + 10.0
                    while not ctrl_exists("release_embed") and time.monotonic() < deadline:
                        time.sleep(0.01)
                    if not ctrl_exists("abort_embed_without_load"):
                        with STATE_LOCK:
                            LOADED.add("qwen3-embedding-0.6b-onnx")
                    touch_ctrl("embed_done")
                    if ctrl_exists("abort_embed_without_load"):
                        self._send(400, {"error": {"code": "INVALID_INPUT", "message": "failed before load"}})
                        return
                else:
                    with STATE_LOCK:
                        LOADED.add("qwen3-embedding-0.6b-onnx")
                vec = [1.0] + [0.0] * 1023
                self._send(200, {
                    "object": "list",
                    "model": "qwen3-embedding-0.6b-onnx",
                    "provider": PROVIDER,
                    "data": [{"object": "embedding", "index": i, "embedding": vec} for i in range(len(inp))],
                })
                return
            self._send(404, {"error": {"code": "NOT_FOUND", "message": "not found"}})
        finally:
            with ACTIVE_LOCK:
                ACTIVE_REQS = max(0, ACTIVE_REQS - 1)

srv = ThreadingHTTPServer((args.host, args.port), Handler)
srv.daemon_threads = True
def stop(*_a):
    threading.Thread(target=srv.shutdown, daemon=True).start()
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
sys.stdout.write(json.dumps({"event": "ready", "host": args.host, "port": srv.server_address[1], "provider": PROVIDER}) + "\n")
sys.stdout.flush()
try:
    srv.serve_forever(poll_interval=0.05)
finally:
    srv.server_close()
`, controlDir)

	serverPath := filepath.Join(modDir, "localmodels_multimodal", "workers", "onnx_server.py")
	if err := os.WriteFile(serverPath, []byte(stubServer), 0o600); err != nil {
		t.Fatalf("write r8 stub onnx_server.py: %v", err)
	}
	return stateDir, baseDir, toolsDir, modDir, controlDir
}

func TestR8_P1_3_ONNXStaleIdleRetryDuringPendingPOSTCannotDropChargeAfterCancel(t *testing.T) {
	const (
		rerankerBytes  uint64 = 645_864_371
		embeddingBytes uint64 = 750_000_000
		combinedBytes  uint64 = rerankerBytes + embeddingBytes // 1,395,864,371
		llm14Pt5GiB    uint64 = (14 * giB) + (512 << 20)
	)

	postProxyCtx := func(ctx context.Context, proxyURL, proxyToken, path, body string) (int, string, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, proxyURL+path, strings.NewReader(body))
		if err != nil {
			return 0, "", err
		}
		req.Header.Set("Authorization", "Bearer "+proxyToken)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return 0, "", err
		}
		defer func() { _ = resp.Body.Close() }()
		raw, rErr := io.ReadAll(resp.Body)
		if rErr != nil {
			return resp.StatusCode, "", rErr
		}
		return resp.StatusCode, string(raw), nil
	}

	waitFile := func(t *testing.T, path string) {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := os.Stat(path); err == nil {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for marker file %s", path)
	}

	stateDir, baseDir, toolsDir, modDir, ctrlDir := setupR8StubONNXEnv(t)
	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      Default24GBSafeBudgetBytes,
		PinnedBytes:          0,
		UnloadTimeout:        5 * time.Second,
	})
	t.Cleanup(arb.Close)

	adapter, err := NewONNXAdapter(ONNXConfig{
		StateDirectory:  stateDir,
		BaseDirectory:   baseDir,
		ToolsDirectory:  toolsDir,
		PythonPath:      "python3",
		ModuleDirectory: modDir,
		Arbiter:         arb,
		IdleTTL:         5 * time.Minute,
	})
	if err != nil {
		t.Fatalf("NewONNXAdapter: %v", err)
	}
	t.Cleanup(func() {
		_ = os.WriteFile(filepath.Join(ctrlDir, "release_stale_health"), []byte("1"), 0o600)
		_ = os.WriteFile(filepath.Join(ctrlDir, "release_embed"), []byte("1"), 0o600)
		_ = adapter.Close(context.Background())
	})

	proxyURL, proxyTok, err := adapter.StartRetrievalProxy()
	if err != nil {
		t.Fatalf("StartRetrievalProxy: %v", err)
	}

	// 1. Warm ONNX reranker (645,864,371 bytes).
	code, body, err := postProxyCtx(context.Background(), proxyURL, proxyTok, "/v1/rerank", `{"query":"q","documents":["doc1"]}`)
	if err != nil || code != http.StatusOK {
		t.Fatalf("POST /v1/rerank = (%d, %s, %v), want 200", code, body, err)
	}
	if got := arb.Status().ONNXResidentBytes; got != rerankerBytes {
		t.Fatalf("ONNXResidentBytes after rerank = %d, want %d", got, rerankerBytes)
	}

	// 2. Launch an idle health probe that captures active_requests=0 BEFORE an
	// embeddings POST begins, and hold its response in flight.
	if err := os.WriteFile(filepath.Join(ctrlDir, "pause_next_health_zero"), []byte("1"), 0o600); err != nil {
		t.Fatalf("write pause_next_health_zero: %v", err)
	}
	staleHealthDone := make(chan bool, 1)
	go func() {
		staleHealthDone <- adapter.reconcileWorkerHealth(context.Background())
	}()
	waitFile(t, filepath.Join(ctrlDir, "stale_health_entered"))

	// 3. Start a pending embeddings POST paused in Python (active_requests=1).
	if err := os.WriteFile(filepath.Join(ctrlDir, "pause_embed_before_load"), []byte("1"), 0o600); err != nil {
		t.Fatalf("write pause_embed_before_load: %v", err)
	}
	if err := os.WriteFile(filepath.Join(ctrlDir, "record_health_while_embed"), []byte("1"), 0o600); err != nil {
		t.Fatalf("write record_health_while_embed: %v", err)
	}
	embCtx, embCancel := context.WithCancel(context.Background())
	embDone := make(chan error, 1)
	go func() {
		_, _, pErr := postProxyCtx(embCtx, proxyURL, proxyTok, "/v1/embeddings", `{"input":["hello"]}`)
		embDone <- pErr
	}()
	waitFile(t, filepath.Join(ctrlDir, "embed_paused"))

	// 4. While the embeddings POST is pending, idle health retries MUST skip
	// immediately without issuing /health at all.
	if adapter.reconcileWorkerHealth(context.Background()) {
		t.Fatal("reconcileWorkerHealth must skip when an embeddings POST is pending")
	}
	if adapter.reconcileResidentHealth(context.Background()) {
		t.Fatal("reconcileResidentHealth must skip when an embeddings POST is pending")
	}
	if _, statErr := os.Stat(filepath.Join(ctrlDir, "health_called_while_embed")); statErr == nil {
		t.Fatal("idle health probe must not be sent while embeddings POST is in flight")
	}
	_ = os.Remove(filepath.Join(ctrlDir, "record_health_while_embed"))

	// 5. Cancel the embeddings POST while Python still has active_requests==1.
	embCancel()
	if pErr := <-embDone; pErr == nil {
		t.Fatal("expected cancelled embeddings POST error")
	}
	// Wait until proxy handler's releaseCallWithReconcile decrements inFlight to 0.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		adapter.mu.Lock()
		inFlight := adapter.inFlight
		adapter.mu.Unlock()
		if inFlight == 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	// 6. Deliver the stale active_requests==0 health response captured before/during
	// the POST -> MUST be rejected by workerEpoch and MUST NOT drop 750 MB!
	if err := os.WriteFile(filepath.Join(ctrlDir, "release_stale_health"), []byte("1"), 0o600); err != nil {
		t.Fatalf("write release_stale_health: %v", err)
	}
	if reconciled := <-staleHealthDone; reconciled {
		t.Fatal("expected stale pre-POST /health(active_requests=0) to be rejected by workerEpoch")
	}
	if got := arb.Status().ONNXResidentBytes; got != combinedBytes {
		t.Fatalf("ONNXResidentBytes after stale active=0 /health = %d, want %d", got, combinedBytes)
	}
	if adm, admErr := arb.AdmitLLM(context.Background(), LLMAdmissionRequest{
		ModelID:               "llm-14.5gib",
		EstimatedBytes:        llm14Pt5GiB,
		DisallowResidentEvict: true,
	}); !errors.Is(admErr, ErrMemoryArbiterInsufficientHeadroom) {
		if adm != nil {
			adm.Release()
		}
		t.Fatalf("AdmitLLM(14.5 GiB) after stale active=0 /health err = %v, want ErrMemoryArbiterInsufficientHeadroom", admErr)
	}

	// 7. Release Python embeddings handler to finish loading embeddings into RAM.
	if err := os.WriteFile(filepath.Join(ctrlDir, "release_embed"), []byte("1"), 0o600); err != nil {
		t.Fatalf("write release_embed: %v", err)
	}
	waitFile(t, filepath.Join(ctrlDir, "embed_done"))
	if got := arb.Status().ONNXResidentBytes; got != combinedBytes {
		t.Fatalf("ONNXResidentBytes after embeddings loaded = %d, want %d", got, combinedBytes)
	}
}

func TestR8_P2_1_CancelledProbeNeverEvictsWarmMLXTTS(t *testing.T) {
	t.Parallel()

	const (
		mlxTTSBytes uint64 = 2_800_000_000
		mlxASRBytes uint64 = 3_400_000_000
		llm12Pt5GiB uint64 = (12 * giB) + (512 << 20)
	)

	wavB64 := base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))

	for _, mode := range []string{"admit_llm", "acquire_slot"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()

			var (
				blockNextHealth atomic.Bool
				unloadCalls     atomic.Int32
				stopCalls       atomic.Int32
			)
			asrEntered := make(chan struct{})
			var asrOnce sync.Once
			probeEntered := make(chan struct{})
			var probeOnce sync.Once
			serverDone := make(chan struct{})

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/v1/tts/synthesize":
					w.Header().Set("Content-Type", "audio/wav")
					w.Header().Set("X-Audio-Sample-Rate", "24000")
					w.Header().Set("X-Audio-Duration-Ms", "100")
					w.Header().Set("X-Effective-Device", "metal")
					_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00"))
				case "/v1/asr/transcribe":
					_, _ = io.Copy(io.Discard, r.Body)
					asrOnce.Do(func() { close(asrEntered) })
					select {
					case <-r.Context().Done():
					case <-serverDone:
					}
				case "/health":
					if blockNextHealth.Load() {
						probeOnce.Do(func() { close(probeEntered) })
						select {
						case <-r.Context().Done():
						case <-serverDone:
						}
						return
					}
					// Initial post-cancel /health is inconclusive (active_requests=1).
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(map[string]any{
						"ok":              true,
						"engine":          EngineMLXAudio,
						"active_model":    ModelIDQwen3TTSCustomVoice,
						"loaded_models":   []string{ModelIDQwen3TTSCustomVoice},
						"active_requests": 1,
					})
				case "/v1/unload":
					unloadCalls.Add(1)
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"ok":true}`))
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer srv.Close()
			defer close(serverDone)

			arb := NewMemoryArbiter(ArbiterConfig{
				HostTotalMemoryBytes: 24 * giB,
				SafeBudgetBytes:      Default24GBSafeBudgetBytes,
				PinnedBytes:          0,
				UnloadTimeout:        2 * time.Second,
			})
			t.Cleanup(arb.Close)

			workerDone := make(chan struct{})
			prov, err := NewAudioProvider(AudioProviderConfig{
				StateDirectory: t.TempDir(),
				HostGOOS:       "darwin",
				HostGOARCH:     "arm64",
				Arbiter:        arb,
				HTTPClient:     srv.Client(),
				WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
					return &managedAudioWorker{
						engine:       engine,
						baseURL:      srv.URL,
						bearerToken:  "tok-r8-p2-1-" + mode,
						useGPU:       useGPU,
						loadedModels: map[string]bool{},
						done:         workerDone,
						stopFn: func() {
							stopCalls.Add(1)
						},
					}, nil
				},
			})
			if err != nil {
				t.Fatalf("NewAudioProvider: %v", err)
			}
			t.Cleanup(func() {
				select {
				case <-workerDone:
				default:
					close(workerDone)
				}
				_ = prov.Close(context.Background())
			})

			// 1. Warm MLX TTS (2.8 GB).
			if _, err := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
				ModelID: ModelIDQwen3TTSCustomVoice,
				Input:   "hello",
			}); err != nil {
				t.Fatalf("warm MLX TTS: %v", err)
			}

			// 2. Cancel MLX ASR while initial /health reports active_requests=1
			// so MLX stays at 3.4 GB with reconcileNeeded=true.
			asrCtx, asrCancel := context.WithCancel(context.Background())
			asrErrCh := make(chan error, 1)
			go func() {
				_, tErr := prov.Transcribe(asrCtx, localmodels.SpeechTranscribeRequest{
					ModelID:        ModelIDQwen3ASR8Bit,
					AudioWavBase64: wavB64,
				})
				asrErrCh <- tErr
			}()
			<-asrEntered
			asrCancel()
			if tErr := <-asrErrCh; tErr == nil {
				t.Fatal("expected cancelled MLX ASR error")
			}
			if got := arb.Status().AudioResidentBytes; got != mlxASRBytes {
				t.Fatalf("AudioResidentBytes before admission = %d, want %d", got, mlxASRBytes)
			}

			// 3. Start admission that triggers pre-eviction Reconcile, and cancel
			// caller ctx while Reconcile /health is in flight.
			blockNextHealth.Store(true)
			admitCtx, admitCancel := context.WithCancel(context.Background())
			admitErrCh := make(chan error, 1)
			go func() {
				if mode == "admit_llm" {
					adm, aErr := arb.AdmitLLM(admitCtx, LLMAdmissionRequest{
						ModelID:        "llm-12.5gib",
						EstimatedBytes: llm12Pt5GiB,
					})
					if adm != nil {
						adm.Release()
					}
					admitErrCh <- aErr
					return
				}
				lease, lErr := arb.Acquire(admitCtx, LeaseRequest{
					Modality:           ModalityImage,
					ModelID:            PresetFlux2Klein4BID,
					EstimatedPeakBytes: llm12Pt5GiB,
				})
				if lease != nil {
					lease.Release()
				}
				admitErrCh <- lErr
			}()

			select {
			case <-probeEntered:
			case <-time.After(5 * time.Second):
				admitCancel()
				t.Fatal("timed out waiting for pre-eviction Reconcile /health probe")
			}
			admitCancel()

			select {
			case aErr := <-admitErrCh:
				if !errors.Is(aErr, context.Canceled) {
					t.Fatalf("%s err = %v, want context.Canceled", mode, aErr)
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("%s did not return after cancel", mode)
			}

			// Warm MLX TTS MUST NOT have been evicted!
			if got := unloadCalls.Load(); got != 0 {
				t.Fatalf("warm MLX TTS was evicted after cancelled probe (%d /v1/unload calls)", got)
			}
			if got := stopCalls.Load(); got != 0 {
				t.Fatalf("warm MLX worker stopFn was invoked after cancelled probe (%d calls)", got)
			}
			if got := arb.Status().AudioResidentBytes; got < mlxTTSBytes {
				t.Fatalf("AudioResidentBytes after cancelled probe = %d, want >= %d (warm TTS retained)", got, mlxTTSBytes)
			}
			prov.mu.Lock()
			liveWorker := prov.workers[EngineMLXAudio]
			prov.mu.Unlock()
			if liveWorker == nil || liveWorker.stopping || liveWorker.stale {
				t.Fatalf("warm MLX worker unexpectedly detached/stopped: %+v", liveWorker)
			}
		})
	}
}

func TestR8_P2_2_CallerContextBoundsReapWaitWhileRetainingStoppingCharge(t *testing.T) {
	t.Parallel()

	const (
		mlxASRBytes uint64 = 3_400_000_000
		funasrBytes uint64 = 1_288_490_188
		kokoroBytes uint64 = 805_306_368
		llm12Pt5GiB uint64 = (12 * giB) + (512 << 20)
		llm15GiB    uint64 = 15 * giB
	)

	wavB64 := base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))

	t.Run("MLXPreEvictionEmptyWorkerReapWaitBoundedBy100msCtx", func(t *testing.T) {
		t.Parallel()

		var healthEmpty atomic.Bool
		asrEntered := make(chan struct{})
		var asrOnce sync.Once
		serverDone := make(chan struct{})

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/tts/synthesize":
				w.Header().Set("Content-Type", "audio/wav")
				w.Header().Set("X-Audio-Sample-Rate", "24000")
				w.Header().Set("X-Audio-Duration-Ms", "100")
				w.Header().Set("X-Effective-Device", "metal")
				_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00"))
			case "/v1/asr/transcribe":
				_, _ = io.Copy(io.Discard, r.Body)
				asrOnce.Do(func() { close(asrEntered) })
				select {
				case <-r.Context().Done():
				case <-serverDone:
				}
			case "/health":
				w.Header().Set("Content-Type", "application/json")
				if healthEmpty.Load() {
					_ = json.NewEncoder(w).Encode(map[string]any{
						"ok":              true,
						"engine":          EngineMLXAudio,
						"active_model":    "",
						"loaded_models":   []string{},
						"active_requests": 0,
					})
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok":              true,
					"engine":          EngineMLXAudio,
					"active_model":    ModelIDQwen3TTSCustomVoice,
					"loaded_models":   []string{ModelIDQwen3TTSCustomVoice},
					"active_requests": 1,
				})
			case "/v1/unload":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"ok":true}`))
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()
		defer close(serverDone)

		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      Default24GBSafeBudgetBytes,
			PinnedBytes:          0,
			UnloadTimeout:        2 * time.Second,
		})
		t.Cleanup(arb.Close)

		workerDone := make(chan struct{})
		var closeWorkerDoneOnce sync.Once
		closeWorkerDone := func() {
			closeWorkerDoneOnce.Do(func() { close(workerDone) })
		}
		stopStarted := make(chan struct{})
		var stopStartedOnce sync.Once

		prov, err := NewAudioProvider(AudioProviderConfig{
			StateDirectory: t.TempDir(),
			HostGOOS:       "darwin",
			HostGOARCH:     "arm64",
			Arbiter:        arb,
			HTTPClient:     srv.Client(),
			WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
				return &managedAudioWorker{
					engine:       engine,
					baseURL:      srv.URL,
					bearerToken:  "tok-r8-p2-2-mlx",
					useGPU:       useGPU,
					loadedModels: map[string]bool{},
					done:         workerDone,
					stopFn: func() {
						stopStartedOnce.Do(func() { close(stopStarted) })
						go func() {
							time.Sleep(800 * time.Millisecond)
							closeWorkerDone()
						}()
					},
				}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewAudioProvider: %v", err)
		}
		t.Cleanup(func() {
			closeWorkerDone()
			_ = prov.Close(context.Background())
		})

		if _, err := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
			ModelID: ModelIDQwen3TTSCustomVoice,
			Input:   "hello",
		}); err != nil {
			t.Fatalf("warm MLX TTS: %v", err)
		}
		asrCtx, asrCancel := context.WithCancel(context.Background())
		asrErrCh := make(chan error, 1)
		go func() {
			_, tErr := prov.Transcribe(asrCtx, localmodels.SpeechTranscribeRequest{
				ModelID:        ModelIDQwen3ASR8Bit,
				AudioWavBase64: wavB64,
			})
			asrErrCh <- tErr
		}()
		<-asrEntered
		asrCancel()
		<-asrErrCh

		// Worker now reports empty loaded_models=[] on /health, triggering an 800ms
		// empty-worker teardown inside pre-eviction Reconcile.
		healthEmpty.Store(true)

		admitCtx, admitCancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
		defer admitCancel()
		startedAt := time.Now()
		adm, admErr := arb.AdmitLLM(admitCtx, LLMAdmissionRequest{
			ModelID:        "llm-12.5gib",
			EstimatedBytes: llm12Pt5GiB,
		})
		elapsed := time.Since(startedAt)
		if adm != nil {
			adm.Release()
		}
		if !errors.Is(admErr, context.DeadlineExceeded) {
			t.Fatalf("AdmitLLM(100ms) err = %v, want context.DeadlineExceeded", admErr)
		}
		if elapsed >= 250*time.Millisecond {
			t.Fatalf("AdmitLLM(100ms) blocked for %v during 800ms MLX teardown, want < 250ms", elapsed)
		}

		// Confirm teardown actually started and stopping worker bytes stay charged
		// until <-workerDone closes.
		select {
		case <-stopStarted:
		case <-time.After(time.Second):
			t.Fatal("expected empty MLX worker stopFn to be triggered")
		}
		if got := arb.Status().AudioResidentBytes; got != mlxASRBytes {
			t.Fatalf("AudioResidentBytes while 800ms MLX teardown still running = %d, want %d", got, mlxASRBytes)
		}

		select {
		case <-workerDone:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for 800ms MLX teardown to complete")
		}
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			if arb.Status().AudioResidentBytes == 0 {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		if got := arb.Status().AudioResidentBytes; got != 0 {
			t.Fatalf("AudioResidentBytes after MLX reap = %d, want 0", got)
		}
	})

	t.Run("SherpaPreEvictionEmptyWorkerReapWaitBoundedBy100msCtx", func(t *testing.T) {
		t.Parallel()

		var healthEmpty atomic.Bool
		asrEntered := make(chan struct{})
		var asrOnce sync.Once
		serverDone := make(chan struct{})

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/load":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"ok":true,"model":"lx-funasr-nano-int8","effective_device":"cpu"}`))
			case "/v1/asr/transcribe":
				_, _ = io.Copy(io.Discard, r.Body)
				asrOnce.Do(func() { close(asrEntered) })
				select {
				case <-r.Context().Done():
				case <-serverDone:
				}
			case "/health":
				w.Header().Set("Content-Type", "application/json")
				if healthEmpty.Load() {
					_ = json.NewEncoder(w).Encode(map[string]any{
						"ok":              true,
						"engine":          EngineSherpaONNX,
						"active_model":    "",
						"loaded_models":   []string{},
						"active_requests": 0,
					})
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok":              true,
					"engine":          EngineSherpaONNX,
					"active_model":    ModelIDFunASRNano,
					"loaded_models":   []string{ModelIDFunASRNano},
					"active_requests": 1,
				})
			case "/v1/unload":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"ok":true}`))
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()
		defer close(serverDone)

		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      Default24GBSafeBudgetBytes,
			PinnedBytes:          0,
			UnloadTimeout:        2 * time.Second,
		})
		t.Cleanup(arb.Close)

		workerDone := make(chan struct{})
		var closeWorkerDoneOnce sync.Once
		closeWorkerDone := func() {
			closeWorkerDoneOnce.Do(func() { close(workerDone) })
		}
		stopStarted := make(chan struct{})
		var stopStartedOnce sync.Once

		prov, err := NewAudioProvider(AudioProviderConfig{
			StateDirectory: t.TempDir(),
			HostGOOS:       "darwin",
			HostGOARCH:     "arm64",
			Arbiter:        arb,
			HTTPClient:     srv.Client(),
			WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
				return &managedAudioWorker{
					engine:       engine,
					baseURL:      srv.URL,
					bearerToken:  "tok-r8-p2-2-sherpa",
					useGPU:       useGPU,
					loadedModels: map[string]bool{},
					done:         workerDone,
					stopFn: func() {
						stopStartedOnce.Do(func() { close(stopStarted) })
						go func() {
							time.Sleep(800 * time.Millisecond)
							closeWorkerDone()
						}()
					},
				}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewAudioProvider: %v", err)
		}
		t.Cleanup(func() {
			closeWorkerDone()
			_ = prov.Close(context.Background())
		})

		funasrEntry, ok := lookupAudioCatalog(ModelIDFunASRNano)
		if !ok {
			t.Fatal("missing FunASR catalog entry")
		}
		if err := prov.loadModelForAction(context.Background(), funasrEntry); err != nil {
			t.Fatalf("warm FunASR load: %v", err)
		}
		asrCtx, asrCancel := context.WithCancel(context.Background())
		asrErrCh := make(chan error, 1)
		go func() {
			_, tErr := prov.Transcribe(asrCtx, localmodels.SpeechTranscribeRequest{
				ModelID:        ModelIDFunASRNano,
				AudioWavBase64: wavB64,
			})
			asrErrCh <- tErr
		}()
		<-asrEntered
		asrCancel()
		<-asrErrCh

		// Worker now reports empty loaded_models=[] on /health, triggering an 800ms
		// empty-worker teardown inside Sherpa pre-eviction Reconcile.
		healthEmpty.Store(true)

		admitCtx, admitCancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
		defer admitCancel()
		startedAt := time.Now()
		adm, admErr := arb.AdmitLLM(admitCtx, LLMAdmissionRequest{
			ModelID:        "llm-15gib",
			EstimatedBytes: llm15GiB,
		})
		elapsed := time.Since(startedAt)
		if adm != nil {
			adm.Release()
		}
		if !errors.Is(admErr, context.DeadlineExceeded) {
			t.Fatalf("AdmitLLM(100ms) err = %v, want context.DeadlineExceeded", admErr)
		}
		if elapsed >= 250*time.Millisecond {
			t.Fatalf("AdmitLLM(100ms) blocked for %v during 800ms Sherpa teardown, want < 250ms", elapsed)
		}

		select {
		case <-stopStarted:
		case <-time.After(time.Second):
			t.Fatal("expected empty Sherpa worker stopFn to be triggered")
		}
		if got := arb.Status().AudioResidentBytes; got != funasrBytes {
			t.Fatalf("AudioResidentBytes while 800ms Sherpa teardown still running = %d, want %d", got, funasrBytes)
		}

		select {
		case <-workerDone:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for 800ms Sherpa teardown to complete")
		}
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			if arb.Status().AudioResidentBytes == 0 {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		if got := arb.Status().AudioResidentBytes; got != 0 {
			t.Fatalf("AudioResidentBytes after Sherpa reap = %d, want 0", got)
		}
	})

	t.Run("SherpaHardwareSwitchReapWaitBoundedBy100msCtx", func(t *testing.T) {
		t.Parallel()

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/tts/synthesize" {
				w.Header().Set("Content-Type", "audio/wav")
				w.Header().Set("X-Audio-Sample-Rate", "24000")
				w.Header().Set("X-Audio-Duration-Ms", "100")
				w.Header().Set("X-Effective-Device", "cpu")
				_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00"))
				return
			}
			w.WriteHeader(http.StatusOK)
		}))
		defer srv.Close()

		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      Default24GBSafeBudgetBytes,
			PinnedBytes:          0,
		})
		t.Cleanup(arb.Close)

		workerDone := make(chan struct{})
		var closeWorkerDoneOnce sync.Once
		closeWorkerDone := func() {
			closeWorkerDoneOnce.Do(func() { close(workerDone) })
		}

		prov, err := NewAudioProvider(AudioProviderConfig{
			StateDirectory: t.TempDir(),
			HostGOOS:       "darwin",
			HostGOARCH:     "arm64",
			Arbiter:        arb,
			HTTPClient:     srv.Client(),
			WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
				return &managedAudioWorker{
					engine:       engine,
					baseURL:      srv.URL,
					bearerToken:  "tok-r8-p2-2-hw",
					useGPU:       useGPU,
					loadedModels: map[string]bool{},
					done:         workerDone,
					stopFn: func() {
						go func() {
							time.Sleep(800 * time.Millisecond)
							closeWorkerDone()
						}()
					},
				}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewAudioProvider: %v", err)
		}
		t.Cleanup(func() {
			closeWorkerDone()
			_ = prov.Close(context.Background())
		})

		if _, err := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
			ModelID: ModelIDKokoroV11,
			Input:   "hello",
		}); err != nil {
			t.Fatalf("warm Kokoro: %v", err)
		}

		// Advance hwAccelGen under lock so the next request triggers staleToStop
		// teardown (800ms) while the caller has a 100ms deadline.
		prov.mu.Lock()
		prov.hwAccelGen++
		prov.hwAccelKnown = true
		prov.hwAccelVal = !prov.workers[EngineSherpaONNX].useGPU
		prov.mu.Unlock()

		reqCtx, reqCancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
		defer reqCancel()
		startedAt := time.Now()
		_, sErr := prov.Synthesize(reqCtx, localmodels.TtsSynthesizeRequest{
			ModelID: ModelIDKokoroV11,
			Input:   "switch",
		})
		elapsed := time.Since(startedAt)
		if sErr == nil || !strings.Contains(sErr.Error(), context.DeadlineExceeded.Error()) {
			t.Fatalf("Synthesize(100ms) during 800ms switch err = %v, want DeadlineExceeded", sErr)
		}
		if elapsed >= 250*time.Millisecond {
			t.Fatalf("Synthesize(100ms) blocked for %v during 800ms switch teardown, want < 250ms", elapsed)
		}
		if got := arb.Status().AudioResidentBytes; got != kokoroBytes {
			t.Fatalf("AudioResidentBytes while stopping worker unreaped = %d, want %d", got, kokoroBytes)
		}

		select {
		case <-workerDone:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for 800ms switch teardown to complete")
		}
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			if arb.Status().AudioResidentBytes == 0 {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		if got := arb.Status().AudioResidentBytes; got != 0 {
			t.Fatalf("AudioResidentBytes after switch reap = %d, want 0", got)
		}
	})
}

func TestR9_P2_SecondSynthesizeHonorsContextDeadlineWhileFirstReaps(t *testing.T) {
	t.Parallel()

	const kokoroBytes uint64 = 805_306_368

	t.Run("SherpaWarmKokoroSameModeReloadReap", func(t *testing.T) {
		t.Parallel()

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/tts/synthesize" {
				w.Header().Set("Content-Type", "audio/wav")
				w.Header().Set("X-Audio-Sample-Rate", "24000")
				w.Header().Set("X-Audio-Duration-Ms", "100")
				w.Header().Set("X-Effective-Device", "cpu")
				_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00"))
				return
			}
			w.WriteHeader(http.StatusOK)
		}))
		defer srv.Close()

		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      Default24GBSafeBudgetBytes,
			PinnedBytes:          0,
		})
		t.Cleanup(arb.Close)

		var (
			spawnCount  atomic.Int32
			w1StopCalls atomic.Int32
		)
		worker1Done := make(chan struct{})
		var closeW1Once sync.Once
		closeW1 := func() { closeW1Once.Do(func() { close(worker1Done) }) }
		worker2Done := make(chan struct{})
		var closeW2Once sync.Once
		closeW2 := func() { closeW2Once.Do(func() { close(worker2Done) }) }

		reapStarted := make(chan struct{})
		var reapStartedOnce sync.Once

		prov, err := NewAudioProvider(AudioProviderConfig{
			StateDirectory: t.TempDir(),
			HostGOOS:       "darwin",
			HostGOARCH:     "arm64",
			Arbiter:        arb,
			HTTPClient:     srv.Client(),
			WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
				n := spawnCount.Add(1)
				if n == 1 {
					return &managedAudioWorker{
						engine:       engine,
						baseURL:      srv.URL,
						bearerToken:  "tok-r9-p2-w1",
						useGPU:       useGPU,
						loadedModels: map[string]bool{},
						done:         worker1Done,
						stopFn: func() {
							w1StopCalls.Add(1)
							reapStartedOnce.Do(func() { close(reapStarted) })
							go func() {
								time.Sleep(800 * time.Millisecond)
								closeW1()
							}()
						},
					}, nil
				}
				return &managedAudioWorker{
					engine:       engine,
					baseURL:      srv.URL,
					bearerToken:  fmt.Sprintf("tok-r9-p2-w%d", n),
					useGPU:       useGPU,
					loadedModels: map[string]bool{},
					done:         worker2Done,
					stopFn: func() {
						closeW2()
					},
				}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewAudioProvider: %v", err)
		}
		t.Cleanup(func() {
			closeW1()
			closeW2()
			_ = prov.Close(context.Background())
		})

		// 1. Warm Kokoro on Sherpa.
		if _, err := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
			ModelID: ModelIDKokoroV11,
			Input:   "warm kokoro",
		}); err != nil {
			t.Fatalf("warm Kokoro Synthesize: %v", err)
		}
		if got := spawnCount.Load(); got != 1 {
			t.Fatalf("spawnCount after warm = %d, want 1", got)
		}
		if got := arb.Status().AudioResidentBytes; got != kokoroBytes {
			t.Fatalf("AudioResidentBytes after warm = %d, want %d", got, kokoroBytes)
		}

		prov.mu.Lock()
		warmUseGPU := prov.workers[EngineSherpaONNX].useGPU
		prov.mu.Unlock()

		// 2. Same-mode ReloadHardwareAccel advances worker generation without
		// immediately stopping worker #1; next Synthesize owns the 800ms reap.
		prov.ReloadHardwareAccel(warmUseGPU)
		select {
		case <-reapStarted:
			t.Fatal("same-mode ReloadHardwareAccel unexpectedly stopped worker #1 immediately")
		default:
		}

		// 3. First Synthesize enters the Sherpa startup gate and blocks through the 800ms reap.
		firstErrCh := make(chan error, 1)
		go func() {
			_, sErr := prov.Synthesize(context.Background(), localmodels.TtsSynthesizeRequest{
				ModelID: ModelIDKokoroV11,
				Input:   "first after reload",
			})
			firstErrCh <- sErr
		}()

		select {
		case <-reapStarted:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for first Synthesize to start 800ms worker reap")
		}

		// 4. Concurrently, second Synthesize with 100ms deadline arrives while first
		// holds the startup gate -> must return context.DeadlineExceeded promptly.
		secondCtx, secondCancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
		defer secondCancel()
		startedAt := time.Now()
		_, secondErr := prov.Synthesize(secondCtx, localmodels.TtsSynthesizeRequest{
			ModelID: ModelIDKokoroV11,
			Input:   "second with 100ms deadline",
		})
		elapsed := time.Since(startedAt)

		if !errors.Is(secondErr, context.DeadlineExceeded) {
			t.Fatalf("second Synthesize(100ms) err = %v, want context.DeadlineExceeded", secondErr)
		}
		if elapsed >= 250*time.Millisecond {
			t.Fatalf("second Synthesize(100ms) blocked for %v while first reaped 800ms, want < 250ms", elapsed)
		}

		// Stopping worker bytes must remain accounted throughout the 800ms reap.
		select {
		case <-worker1Done:
			t.Fatal("worker #1 finished reaping unexpectedly early before checking stopping bytes")
		default:
		}
		if got := arb.Status().AudioResidentBytes; got != kokoroBytes {
			t.Fatalf("AudioResidentBytes mid-reap = %d, want %d (> 0)", got, kokoroBytes)
		}
		if got := w1StopCalls.Load(); got != 1 {
			t.Fatalf("worker #1 stopCalls = %d, want 1 (single-owner teardown)", got)
		}

		// 5. First Synthesize completes cleanly once reap finishes (zero double-spawn).
		select {
		case firstErr := <-firstErrCh:
			if firstErr != nil {
				t.Fatalf("first Synthesize failed after reap: %v", firstErr)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for first Synthesize to complete after 800ms reap")
		}
		if got := spawnCount.Load(); got != 2 {
			t.Fatalf("spawnCount after first Synthesize = %d, want 2 (no double-spawn)", got)
		}
		if got := w1StopCalls.Load(); got != 1 {
			t.Fatalf("worker #1 stopCalls final = %d, want 1", got)
		}
		if got := arb.Status().AudioResidentBytes; got != kokoroBytes {
			t.Fatalf("AudioResidentBytes after replacement spawn = %d, want %d", got, kokoroBytes)
		}

		// 6. Close drains cleanly with zero leaked bytes.
		if err := prov.Close(context.Background()); err != nil {
			t.Fatalf("prov.Close: %v", err)
		}
		if got := arb.Status().AudioResidentBytes; got != 0 {
			t.Fatalf("AudioResidentBytes after Close = %d, want 0", got)
		}
	})

	t.Run("MLXStartupGateHonorsContextDeadlineWhileFirstSpawns", func(t *testing.T) {
		t.Parallel()

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/tts/synthesize" {
				w.Header().Set("Content-Type", "audio/wav")
				w.Header().Set("X-Audio-Sample-Rate", "24000")
				w.Header().Set("X-Audio-Duration-Ms", "100")
				w.Header().Set("X-Effective-Device", "metal")
				_, _ = w.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00"))
				return
			}
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(srv.Close)

		var (
			spawnCount       atomic.Int32
			spawnEnteredOnce sync.Once
			releaseSpawnOnce sync.Once
		)
		spawnEntered := make(chan struct{})
		releaseSpawn := make(chan struct{})
		releaseMLXSpawn := func() { releaseSpawnOnce.Do(func() { close(releaseSpawn) }) }
		workerDone := make(chan struct{})
		var closeWorkerOnce sync.Once
		closeWorker := func() { closeWorkerOnce.Do(func() { close(workerDone) }) }

		prov, err := NewAudioProvider(AudioProviderConfig{
			StateDirectory: t.TempDir(),
			HostGOOS:       "darwin",
			HostGOARCH:     "arm64",
			HTTPClient:     srv.Client(),
			WorkerStarter: func(ctx context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
				spawnCount.Add(1)
				spawnEnteredOnce.Do(func() { close(spawnEntered) })
				select {
				case <-releaseSpawn:
				case <-ctx.Done():
					return nil, ctx.Err()
				}
				return &managedAudioWorker{
					engine:       engine,
					baseURL:      srv.URL,
					bearerToken:  "tok-r9-p2-mlx",
					useGPU:       useGPU,
					loadedModels: map[string]bool{},
					done:         workerDone,
					stopFn:       closeWorker,
				}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewAudioProvider: %v", err)
		}
		t.Cleanup(func() {
			releaseMLXSpawn()
			closeWorker()
			closeCtx, closeCancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer closeCancel()
			_ = prov.Close(closeCtx)
		})

		firstCtx, firstCancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer firstCancel()
		firstErrCh := make(chan error, 1)
		go func() {
			_, sErr := prov.Synthesize(firstCtx, localmodels.TtsSynthesizeRequest{
				ModelID: ModelIDQwen3TTSCustomVoice,
				Input:   "first mlx",
			})
			firstErrCh <- sErr
		}()
		select {
		case <-spawnEntered:
		case firstErr := <-firstErrCh:
			t.Fatalf("first MLX Synthesize exited before entering WorkerStarter: %v", firstErr)
		case <-time.After(3 * time.Second):
			releaseMLXSpawn()
			firstCancel()
			t.Fatal("timed out waiting for first MLX Synthesize to enter WorkerStarter")
		}

		secondCtx, secondCancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
		defer secondCancel()
		startedAt := time.Now()
		secondErrCh := make(chan error, 1)
		go func() {
			_, sErr := prov.Synthesize(secondCtx, localmodels.TtsSynthesizeRequest{
				ModelID: ModelIDQwen3TTSCustomVoice,
				Input:   "second mlx",
			})
			secondErrCh <- sErr
		}()

		var secondErr error
		select {
		case secondErr = <-secondErrCh:
		case <-time.After(2 * time.Second):
			releaseMLXSpawn()
			firstCancel()
			t.Fatal("second MLX Synthesize(100ms) hung past 2s guard while first held startup gate")
		}
		elapsed := time.Since(startedAt)
		if !errors.Is(secondErr, context.DeadlineExceeded) {
			releaseMLXSpawn()
			t.Fatalf("second MLX Synthesize(100ms) err = %v, want context.DeadlineExceeded", secondErr)
		}
		if elapsed >= 250*time.Millisecond {
			releaseMLXSpawn()
			t.Fatalf("second MLX Synthesize(100ms) blocked for %v while first spawned, want < 250ms", elapsed)
		}

		releaseMLXSpawn()
		select {
		case firstErr := <-firstErrCh:
			if firstErr != nil {
				t.Fatalf("first MLX Synthesize failed: %v", firstErr)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for first MLX Synthesize")
		}
		if got := spawnCount.Load(); got != 1 {
			t.Fatalf("MLX spawnCount = %d, want 1", got)
		}
	})

	t.Run("AudioStartGateZeroValueCancelPanicAndDoubleReleaseSafety", func(t *testing.T) {
		t.Parallel()

		var gate audioStartGate

		// 1. Already-canceled and already-expired contexts never acquire a free gate.
		canceledCtx, cancel := context.WithCancel(context.Background())
		cancel()
		for i := 0; i < 100; i++ {
			rel, err := gate.acquire(canceledCtx)
			if !errors.Is(err, context.Canceled) || rel != nil {
				t.Fatalf("iter %d: acquire(canceledCtx) = (relNonNil=%v, err=%v), want (false, context.Canceled)", i, rel != nil, err)
			}
		}

		expiredCtx, expCancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
		defer expCancel()
		if rel, err := gate.acquire(expiredCtx); !errors.Is(err, context.DeadlineExceeded) || rel != nil {
			t.Fatalf("acquire(expiredCtx) = (relNonNil=%v, err=%v), want (false, context.DeadlineExceeded)", rel != nil, err)
		}

		// 2. Concurrent cancel while blocked behind a holder returns promptly.
		rel1, err := gate.acquire(context.Background())
		if err != nil {
			t.Fatalf("acquire holder #1: %v", err)
		}
		waitCtx, waitCancel := context.WithCancel(context.Background())
		waitErrCh := make(chan error, 1)
		go func() {
			_, aErr := gate.acquire(waitCtx)
			waitErrCh <- aErr
		}()
		time.Sleep(20 * time.Millisecond)
		cancelAt := time.Now()
		waitCancel()
		select {
		case wErr := <-waitErrCh:
			if !errors.Is(wErr, context.Canceled) {
				t.Fatalf("concurrent canceled acquire err = %v, want context.Canceled", wErr)
			}
			if d := time.Since(cancelAt); d >= 200*time.Millisecond {
				t.Fatalf("concurrent canceled acquire took %v, want < 200ms", d)
			}
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for concurrent canceled acquire")
		}

		// 3. Double-release via sync.Once never steals the next holder's lock.
		rel1()
		rel2, err := gate.acquire(context.Background())
		if err != nil {
			t.Fatalf("acquire holder #2: %v", err)
		}
		rel1() // Must be a no-op!
		probeCtx, probeCancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
		_, probeErr := gate.acquire(probeCtx)
		probeCancel()
		if !errors.Is(probeErr, context.DeadlineExceeded) {
			t.Fatalf("double release leaked holder #2 lock: probeErr = %v, want context.DeadlineExceeded", probeErr)
		}
		rel2()

		// 4. Panic while holding the gate releases cleanly via defer.
		panicked := false
		func() {
			defer func() {
				if r := recover(); r != nil {
					panicked = true
				}
			}()
			relPanic, pErr := gate.acquire(context.Background())
			if pErr != nil {
				t.Fatalf("acquire before panic: %v", pErr)
			}
			defer relPanic()
			panic("simulated startup panic")
		}()
		if !panicked {
			t.Fatal("expected simulated panic")
		}

		afterCtx, afterCancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		defer afterCancel()
		relAfter, err := gate.acquire(afterCtx)
		if err != nil {
			t.Fatalf("gate stuck after panic release: %v", err)
		}
		relAfter()
	})
}

func setupR9ONNXEnv(t *testing.T) (stateDir, baseDir, toolsDir, modDir, controlDir string) {
	t.Helper()
	stateDir, baseDir, toolsDir, modDir = setupStubONNXEnv(t, true, true, true)
	controlDir = filepath.Join(filepath.Dir(stateDir), "r9-onnx-ctrl")
	if err := os.MkdirAll(controlDir, 0o700); err != nil {
		t.Fatalf("mkdir controlDir: %v", err)
	}

	// Intentionally omit any user-space SIGTERM handler so worker teardown
	// exercises immediate process termination identically on Unix and Windows
	// Job Objects (where TerminateJobObject hard-terminates without SIGTERM).
	stubServer := fmt.Sprintf(`
import argparse, hmac, json, os, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

parser = argparse.ArgumentParser()
parser.add_argument("--host", default="127.0.0.1")
parser.add_argument("--port", type=int, default=0)
parser.add_argument("--models-root", required=True)
parser.add_argument("--state-dir", default="")
parser.add_argument("--hardware-accel-mode", default="auto")
args = parser.parse_args()

TOKEN = os.environ.get("LINGER_ONNX_AUTH_TOKEN", "")
PROVIDER = "CoreMLExecutionProvider" if args.hardware_accel_mode == "gpu" else "CPUExecutionProvider"
CTRL_DIR = %q

with open(os.path.join(CTRL_DIR, "spawns.log"), "a", encoding="utf-8") as fh:
    fh.write(f"{os.getpid()}:{args.hardware_accel_mode}\n")

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        return
    def _send(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True
    def _auth(self):
        got = self.headers.get("Authorization", "")
        if not got.startswith("Bearer ") or not hmac.compare_digest(got[7:], TOKEN):
            self._send(401, {"error": {"code": "UNAUTHENTICATED", "message": "bad token"}})
            return False
        return True
    def do_GET(self):
        if not self._auth():
            return
        if self.path == "/health":
            self._send(200, {
                "ok": True,
                "status": "ok",
                "provider": PROVIDER,
                "loaded_models": ["pp-ocrv6-medium"],
                "active_requests": 0,
            })
            return
        self._send(404, {"error": {"code": "NOT_FOUND", "message": "not found"}})
    def do_POST(self):
        if not self._auth():
            return
        length = int(self.headers.get("Content-Length", "0"))
        _ = self.rfile.read(length)
        if self.path == "/v1/ocr":
            self._send(200, {
                "lines": [{"text": "hello", "confidence": 0.99}],
                "provider": PROVIDER,
                "latency_ms": 5,
            })
            return
        self._send(404, {"error": {"code": "NOT_FOUND", "message": "not found"}})

srv = ThreadingHTTPServer((args.host, args.port), Handler)
srv.daemon_threads = True
sys.stdout.write(json.dumps({"event": "ready", "host": args.host, "port": srv.server_address[1], "provider": PROVIDER}) + "\n")
sys.stdout.flush()
try:
    srv.serve_forever(poll_interval=0.05)
finally:
    srv.server_close()
`, controlDir)

	serverPath := filepath.Join(modDir, "localmodels_multimodal", "workers", "onnx_server.py")
	if err := os.WriteFile(serverPath, []byte(stubServer), 0o600); err != nil {
		t.Fatalf("write r9 stub onnx_server.py: %v", err)
	}
	return stateDir, baseDir, toolsDir, modDir, controlDir
}

func TestR9_P2_ONNXSecondCallerHonorsContextDeadlineWhileFirstReaps(t *testing.T) {
	ocrBytes := onnxModelEstimatedBytes(ONNXModelOCRID)
	pngBytes := makeTestPNGBytes(t)

	countLines := func(t *testing.T, path string) int {
		t.Helper()
		raw, err := os.ReadFile(path)
		if err != nil {
			if os.IsNotExist(err) {
				return 0
			}
			t.Fatalf("read %s: %v", path, err)
		}
		trimmed := strings.TrimSpace(string(raw))
		if trimmed == "" {
			return 0
		}
		return len(strings.Split(trimmed, "\n"))
	}

	assertRealWorkerReaped := func(t *testing.T, adapter *ONNXAdapter, inst *onnxWorkerInstance) {
		t.Helper()
		if inst == nil {
			t.Fatal("expected non-nil ONNX worker instance")
		}
		select {
		case <-inst.exited:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for ONNX worker exited channel to close")
		}
		adapter.mu.Lock()
		reaped := inst.reaped
		adapter.mu.Unlock()
		if !reaped {
			t.Fatal("expected ONNX worker inst.reaped == true after process exit")
		}
	}

	// installControlledWarmWorker registers an active ONNX worker whose exited
	// channel stays open until releaseReap runs, simulating a slow OS reap
	// barrier identically on Linux, macOS, and Windows without relying on
	// POSIX SIGTERM trapping in child processes.
	installControlledWarmWorker := func(t *testing.T, adapter *ONNXAdapter, arb *MemoryArbiter, accelEnabled bool) (*onnxWorkerInstance, func()) {
		t.Helper()
		exited := make(chan struct{})
		drained := make(chan struct{})
		cmd := exec.Command("onnx-r9-reap-barrier")
		inst := &onnxWorkerInstance{
			cmd:                cmd,
			exited:             exited,
			drained:            drained,
			serverURL:          "http://127.0.0.1:1",
			serverToken:        "tok-r9-reap-barrier",
			accelEnabled:       accelEnabled,
			loadedModels:       map[string]bool{ONNXModelOCRID: true},
			modelLoadGen:       map[string]uint64{ONNXModelOCRID: 1},
			workerEpoch:        1,
			lastRequestedModel: ONNXModelOCRID,
		}
		var releaseOnce sync.Once
		releaseReap := func() {
			releaseOnce.Do(func() {
				close(exited)
			})
		}
		t.Cleanup(releaseReap)

		adapter.mu.Lock()
		adapter.cmd = cmd
		adapter.exited = exited
		adapter.serverURL = inst.serverURL
		adapter.serverToken = inst.serverToken
		adapter.runningAccel = accelEnabled
		adapter.hasRunningAccel = true
		adapter.loadedModels = map[string]bool{ONNXModelOCRID: true}
		adapter.activeInst = inst
		adapter.mu.Unlock()
		arb.NotifyResidentChanged()
		return inst, releaseReap
	}

	waitForStopping := func(t *testing.T, adapter *ONNXAdapter, inst *onnxWorkerInstance, earlyDone <-chan struct{}, timeout time.Duration) {
		t.Helper()
		deadline := time.Now().Add(timeout)
		for time.Now().Before(deadline) {
			adapter.mu.Lock()
			_, inStopping := adapter.stopping[inst]
			detached := adapter.activeInst != inst
			adapter.mu.Unlock()
			if inStopping && detached {
				return
			}
			select {
			case <-earlyDone:
				t.Fatal("teardown finished before controlled worker entered stopping state")
			case <-time.After(5 * time.Millisecond):
			}
		}
		t.Fatal("timed out waiting for controlled ONNX worker to enter stopping state")
	}

	t.Run("SecondOCRHonors100msDeadlineWhileFirstReaps800ms", func(t *testing.T) {
		stateDir, baseDir, toolsDir, modDir, ctrlDir := setupR9ONNXEnv(t)
		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      Default24GBSafeBudgetBytes,
			PinnedBytes:          0,
			UnloadTimeout:        5 * time.Second,
		})
		t.Cleanup(arb.Close)

		adapter, err := NewONNXAdapter(ONNXConfig{
			StateDirectory:      stateDir,
			BaseDirectory:       baseDir,
			ToolsDirectory:      toolsDir,
			PythonPath:          "python3",
			ModuleDirectory:     modDir,
			Arbiter:             arb,
			IdleTTL:             5 * time.Minute,
			GracefulStopTimeout: 3 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewONNXAdapter: %v", err)
		}
		t.Cleanup(func() {
			closeCtx, closeCancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer closeCancel()
			_ = adapter.Close(closeCtx)
		})

		// 1. Warm a real ONNX OCR worker and verify hard-termination teardown/reap
		// without any SIGTERM user-space handler or marker file.
		initialAccel := GetHardwareAccel(stateDir).Enabled
		if _, err := adapter.OCR(t.Context(), OCRRequest{ImageBytes: pngBytes}); err != nil {
			t.Fatalf("warm ONNX OCR: %v", err)
		}
		adapter.mu.Lock()
		wWarm := adapter.activeInst
		adapter.mu.Unlock()
		if got := arb.Status().ONNXResidentBytes; got != ocrBytes {
			t.Fatalf("ONNXResidentBytes after warm = %d, want %d", got, ocrBytes)
		}
		if got := countLines(t, filepath.Join(ctrlDir, "spawns.log")); got != 1 {
			t.Fatalf("spawn count after warm = %d, want 1", got)
		}

		// Already-canceled context must fail immediately without touching launchMu.
		canceledCtx, cancel := context.WithCancel(t.Context())
		cancel()
		if _, cErr := adapter.OCR(canceledCtx, OCRRequest{ImageBytes: pngBytes}); !errors.Is(cErr, context.Canceled) {
			t.Fatalf("OCR(canceledCtx) err = %v, want context.Canceled", cErr)
		}

		adapter.ReloadHardwareAccel(!initialAccel)
		assertRealWorkerReaped(t, adapter, wWarm)
		if got := arb.Status().ONNXResidentBytes; got != 0 {
			t.Fatalf("ONNXResidentBytes after hard-terminated warm worker reap = %d, want 0", got)
		}

		// 2. Install a controlled warm worker whose reap barrier stays open for
		// 800ms, then toggle hardware accel on disk so the next OCR owns teardown.
		wControlled, releaseReap := installControlledWarmWorker(t, adapter, arb, initialAccel)
		if got := arb.Status().ONNXResidentBytes; got != ocrBytes {
			t.Fatalf("ONNXResidentBytes after controlled warm install = %d, want %d", got, ocrBytes)
		}
		if _, err := SetHardwareAccel(stateDir, !initialAccel); err != nil {
			t.Fatalf("SetHardwareAccel: %v", err)
		}

		// 3. First OCR acquires launchMu and blocks inside stopProcess until releaseReap.
		firstCtx, firstCancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer firstCancel()
		firstErrCh := make(chan error, 1)
		firstDone := make(chan struct{})
		go func() {
			defer close(firstDone)
			_, oErr := adapter.OCR(firstCtx, OCRRequest{ImageBytes: pngBytes})
			firstErrCh <- oErr
		}()
		waitForStopping(t, adapter, wControlled, firstDone, 5*time.Second)
		reapStartedAt := time.Now()

		// 4. Second OCR with 100ms deadline arrives while first holds launchMu.
		secondCtx, secondCancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
		defer secondCancel()
		startedAt := time.Now()
		secondErrCh := make(chan error, 1)
		go func() {
			_, oErr := adapter.OCR(secondCtx, OCRRequest{ImageBytes: pngBytes})
			secondErrCh <- oErr
		}()

		var secondErr error
		select {
		case secondErr = <-secondErrCh:
		case <-time.After(2 * time.Second):
			releaseReap()
			firstCancel()
			t.Fatal("second OCR(100ms) hung past 2s guard while first held launchMu during reap")
		}
		elapsed := time.Since(startedAt)

		if !errors.Is(secondErr, context.DeadlineExceeded) {
			releaseReap()
			t.Fatalf("second OCR(100ms) err = %v, want context.DeadlineExceeded", secondErr)
		}
		if elapsed >= 500*time.Millisecond {
			releaseReap()
			t.Fatalf("second OCR(100ms) blocked for %v while first reaped 800ms, want < 500ms", elapsed)
		}

		// Stopping worker bytes must remain charged while worker reap is active.
		select {
		case <-firstDone:
			t.Fatalf("first OCR finished early before controlled reap barrier closed (err=%v)", <-firstErrCh)
		default:
		}
		adapter.mu.Lock()
		_, stillStopping := adapter.stopping[wControlled]
		adapter.mu.Unlock()
		if !stillStopping {
			t.Fatal("controlled worker left adapter.stopping before exited closed")
		}
		if got := arb.Status().ONNXResidentBytes; got != ocrBytes {
			t.Fatalf("ONNXResidentBytes mid-reap = %d, want %d (> 0)", got, ocrBytes)
		}

		// Complete the simulated 800ms reap window and release the exit barrier.
		if rem := 800*time.Millisecond - time.Since(reapStartedAt); rem > 0 {
			select {
			case <-firstDone:
				t.Fatalf("first OCR unblocked before reap barrier closed (err=%v)", <-firstErrCh)
			case <-time.After(rem):
			}
		}
		releaseReap()

		// 5. First OCR completes cleanly with single-owner teardown and zero double-spawn.
		select {
		case firstErr := <-firstErrCh:
			if firstErr != nil {
				t.Fatalf("first OCR failed after reap: %v", firstErr)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("timed out waiting for first OCR to complete after 800ms reap")
		}
		select {
		case <-wControlled.drained:
		case <-time.After(2 * time.Second):
			t.Fatal("controlled worker drained channel not closed after finishStoppingWorker")
		}
		if got := countLines(t, filepath.Join(ctrlDir, "spawns.log")); got != 2 {
			t.Fatalf("spawn count after replacement = %d, want 2 (no double-spawn)", got)
		}
		if got := arb.Status().ONNXResidentBytes; got != ocrBytes {
			t.Fatalf("ONNXResidentBytes after replacement = %d, want %d", got, ocrBytes)
		}
		adapter.mu.Lock()
		wReplacement := adapter.activeInst
		adapter.mu.Unlock()

		// 6. Close drains and hard-terminates replacement cleanly with zero leaked bytes or admissions.
		if err := adapter.Close(t.Context()); err != nil {
			t.Fatalf("adapter.Close: %v", err)
		}
		assertRealWorkerReaped(t, adapter, wReplacement)
		if got := arb.Status().ONNXResidentBytes; got != 0 {
			t.Fatalf("ONNXResidentBytes after Close = %d, want 0", got)
		}
		arb.mu.Lock()
		leakedAdmissions := len(arb.residentAdmissions)
		arb.mu.Unlock()
		if leakedAdmissions != 0 {
			t.Fatalf("leaked arbiter residentAdmissions = %d, want 0", leakedAdmissions)
		}
	})

	t.Run("OCRHonors100msDeadlineWhileReloadHardwareAccelReaps800ms", func(t *testing.T) {
		stateDir, baseDir, toolsDir, modDir, ctrlDir := setupR9ONNXEnv(t)
		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      Default24GBSafeBudgetBytes,
			PinnedBytes:          0,
			UnloadTimeout:        5 * time.Second,
		})
		t.Cleanup(arb.Close)

		adapter, err := NewONNXAdapter(ONNXConfig{
			StateDirectory:      stateDir,
			BaseDirectory:       baseDir,
			ToolsDirectory:      toolsDir,
			PythonPath:          "python3",
			ModuleDirectory:     modDir,
			Arbiter:             arb,
			IdleTTL:             5 * time.Minute,
			GracefulStopTimeout: 3 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewONNXAdapter: %v", err)
		}
		t.Cleanup(func() {
			closeCtx, closeCancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer closeCancel()
			_ = adapter.Close(closeCtx)
		})

		// 1. Warm a real worker and prove hard-terminated ReloadHardwareAccel reaps to 0 B.
		initialAccel := GetHardwareAccel(stateDir).Enabled
		if _, err := adapter.OCR(t.Context(), OCRRequest{ImageBytes: pngBytes}); err != nil {
			t.Fatalf("warm ONNX OCR: %v", err)
		}
		adapter.mu.Lock()
		wWarm := adapter.activeInst
		adapter.mu.Unlock()
		if got := countLines(t, filepath.Join(ctrlDir, "spawns.log")); got != 1 {
			t.Fatalf("spawn count after warm = %d, want 1", got)
		}
		adapter.ReloadHardwareAccel(!initialAccel)
		assertRealWorkerReaped(t, adapter, wWarm)
		if got := arb.Status().ONNXResidentBytes; got != 0 {
			t.Fatalf("ONNXResidentBytes after hard-terminated ReloadHardwareAccel reap = %d, want 0", got)
		}

		// 2. Install controlled warm worker so ReloadHardwareAccel holds launchMu
		// across a deterministic 800ms reap barrier on every OS.
		wControlled, releaseReap := installControlledWarmWorker(t, adapter, arb, initialAccel)
		if got := arb.Status().ONNXResidentBytes; got != ocrBytes {
			t.Fatalf("ONNXResidentBytes after controlled warm install = %d, want %d", got, ocrBytes)
		}

		reloadDone := make(chan struct{})
		go func() {
			adapter.ReloadHardwareAccel(!initialAccel)
			close(reloadDone)
		}()
		waitForStopping(t, adapter, wControlled, reloadDone, 5*time.Second)
		reapStartedAt := time.Now()

		ocrCtx, ocrCancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
		defer ocrCancel()
		startedAt := time.Now()
		ocrErrCh := make(chan error, 1)
		go func() {
			_, oErr := adapter.OCR(ocrCtx, OCRRequest{ImageBytes: pngBytes})
			ocrErrCh <- oErr
		}()

		var ocrErr error
		select {
		case ocrErr = <-ocrErrCh:
		case <-time.After(2 * time.Second):
			releaseReap()
			t.Fatal("OCR(100ms) hung past 2s guard during ReloadHardwareAccel reap")
		}
		elapsed := time.Since(startedAt)

		if !errors.Is(ocrErr, context.DeadlineExceeded) {
			releaseReap()
			t.Fatalf("OCR(100ms) during ReloadHardwareAccel err = %v, want context.DeadlineExceeded", ocrErr)
		}
		if elapsed >= 500*time.Millisecond {
			releaseReap()
			t.Fatalf("OCR(100ms) blocked for %v during 800ms ReloadHardwareAccel, want < 500ms", elapsed)
		}
		select {
		case <-reloadDone:
			t.Fatal("ReloadHardwareAccel finished early before controlled reap barrier closed")
		default:
		}
		if got := arb.Status().ONNXResidentBytes; got != ocrBytes {
			t.Fatalf("ONNXResidentBytes mid-ReloadHardwareAccel reap = %d, want %d", got, ocrBytes)
		}

		if rem := 800*time.Millisecond - time.Since(reapStartedAt); rem > 0 {
			select {
			case <-reloadDone:
				t.Fatal("ReloadHardwareAccel unblocked before reap barrier closed")
			case <-time.After(rem):
			}
		}
		releaseReap()

		select {
		case <-reloadDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for ReloadHardwareAccel to finish 800ms reap")
		}
		select {
		case <-wControlled.drained:
		case <-time.After(2 * time.Second):
			t.Fatal("controlled worker drained channel not closed after ReloadHardwareAccel")
		}
		if got := arb.Status().ONNXResidentBytes; got != 0 {
			t.Fatalf("ONNXResidentBytes after ReloadHardwareAccel reap = %d, want 0", got)
		}
		if err := adapter.Close(t.Context()); err != nil {
			t.Fatalf("adapter.Close: %v", err)
		}
		arb.mu.Lock()
		leakedAdmissions := len(arb.residentAdmissions)
		arb.mu.Unlock()
		if leakedAdmissions != 0 {
			t.Fatalf("leaked arbiter residentAdmissions = %d, want 0", leakedAdmissions)
		}
	})
}

type r9RoundTripFunc func(*http.Request) (*http.Response, error)

func (fn r9RoundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return fn(req)
}

type r9InterruptibleErrorBody struct {
	orig            io.ReadCloser
	firstChunk      []byte
	sentFirst       bool
	readEntered     chan struct{}
	readEnteredOnce sync.Once
	closed          chan struct{}
	closeOnce       sync.Once
}

func (b *r9InterruptibleErrorBody) Read(p []byte) (int, error) {
	if !b.sentFirst && len(b.firstChunk) > 0 {
		n := copy(p, b.firstChunk)
		b.firstChunk = b.firstChunk[n:]
		if len(b.firstChunk) == 0 {
			b.sentFirst = true
		}
		return n, nil
	}
	b.readEnteredOnce.Do(func() {
		close(b.readEntered)
	})
	<-b.closed
	return 0, http.ErrBodyReadAfterClose
}

func (b *r9InterruptibleErrorBody) Close() error {
	var err error
	b.closeOnce.Do(func() {
		close(b.closed)
		if b.orig != nil {
			err = b.orig.Close()
		}
	})
	return err
}

func TestR9_P3_TTSInterruptedHTTP503BodyReadPropagatesContextCanceled(t *testing.T) {
	t.Parallel()

	runCase := func(t *testing.T, stream bool) {
		t.Parallel()

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/health":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"ok":true,"status":"ok","loaded_models":[],"active_requests":0}`))
			case "/v1/tts/synthesize":
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"code":"BUSY","error":"worker busy"}`))
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(srv.Close)

		readEntered := make(chan struct{})
		var (
			bodyMu       sync.Mutex
			activeBodies []*r9InterruptibleErrorBody
		)
		t.Cleanup(func() {
			bodyMu.Lock()
			bodies := append([]*r9InterruptibleErrorBody(nil), activeBodies...)
			bodyMu.Unlock()
			for _, b := range bodies {
				_ = b.Close()
			}
		})

		baseRT := srv.Client().Transport
		httpClient := &http.Client{
			Transport: r9RoundTripFunc(func(req *http.Request) (*http.Response, error) {
				resp, err := baseRT.RoundTrip(req)
				if err == nil && req.URL.Path == "/v1/tts/synthesize" && resp.StatusCode == http.StatusServiceUnavailable {
					wrapped := &r9InterruptibleErrorBody{
						orig:        resp.Body,
						firstChunk:  []byte(`{"code":"BUSY"`),
						readEntered: readEntered,
						closed:      make(chan struct{}),
					}
					bodyMu.Lock()
					activeBodies = append(activeBodies, wrapped)
					bodyMu.Unlock()
					resp.Body = wrapped
				}
				return resp, err
			}),
		}

		workerDone := make(chan struct{})
		var closeWorkerOnce sync.Once
		closeWorker := func() { closeWorkerOnce.Do(func() { close(workerDone) }) }

		prov, err := NewAudioProvider(AudioProviderConfig{
			StateDirectory: t.TempDir(),
			HostGOOS:       "darwin",
			HostGOARCH:     "arm64",
			HTTPClient:     httpClient,
			WorkerStarter: func(_ context.Context, engine string, useGPU bool) (*managedAudioWorker, error) {
				return &managedAudioWorker{
					engine:       engine,
					baseURL:      srv.URL,
					bearerToken:  "tok-r9-p3-503",
					useGPU:       useGPU,
					loadedModels: map[string]bool{},
					done:         workerDone,
					stopFn:       closeWorker,
				}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewAudioProvider: %v", err)
		}
		t.Cleanup(func() {
			closeWorker()
			closeCtx, closeCancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer closeCancel()
			_ = prov.Close(closeCtx)
		})

		reqCtx, reqCancel := context.WithCancel(t.Context())
		defer reqCancel()

		var chunkCount atomic.Int32
		errCh := make(chan error, 1)
		go func() {
			if stream {
				_, sErr := prov.SynthesizeStream(reqCtx, localmodels.TtsSynthesizeRequest{
					ModelID: ModelIDKokoroV11,
					Input:   "cancel during 503 body read",
				}, func(_ localmodels.TtsStreamMeta, _ []byte) error {
					chunkCount.Add(1)
					return nil
				})
				errCh <- sErr
				return
			}
			_, sErr := prov.Synthesize(reqCtx, localmodels.TtsSynthesizeRequest{
				ModelID: ModelIDKokoroV11,
				Input:   "cancel during 503 body read",
			})
			errCh <- sErr
		}()

		select {
		case <-readEntered:
		case earlyErr := <-errCh:
			t.Fatalf("TTS returned before entering HTTP 503 body read: %v", earlyErr)
		case <-time.After(3 * time.Second):
			reqCancel()
			t.Fatal("timed out waiting for TTS call to enter HTTP 503 body read")
		}

		reqCancel()

		var callErr error
		select {
		case callErr = <-errCh:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for TTS call to return after cancel during HTTP 503 body read")
		}

		if !errors.Is(callErr, context.Canceled) {
			t.Fatalf("TTS interrupted HTTP 503 body read err = %v (%T), want context.Canceled", callErr, callErr)
		}
		var ttsErr *localmodels.TtsSynthesizeError
		if errors.As(callErr, &ttsErr) {
			t.Fatalf("TTS interrupted HTTP 503 body read returned TtsSynthesizeError (%+v), want raw context.Canceled", ttsErr)
		}
		if stream && chunkCount.Load() != 0 {
			t.Fatalf("SynthesizeStream emitted %d chunks on HTTP 503, want 0", chunkCount.Load())
		}

		closeCtx, closeCancel := context.WithTimeout(t.Context(), 3*time.Second)
		defer closeCancel()
		if err := prov.Close(closeCtx); err != nil {
			t.Fatalf("prov.Close: %v", err)
		}
	}

	t.Run("Synthesize", func(t *testing.T) {
		runCase(t, false)
	})
	t.Run("SynthesizeStream", func(t *testing.T) {
		runCase(t, true)
	})
}

func TestR13_P2_1_ONNXCloseWaitsForConcurrentStartupWorkerReapBeforeDetachingArbiter(t *testing.T) {
	writeSlowTermONNXServer := func(t *testing.T, modDir string) {
		t.Helper()
		serverScriptPath := filepath.Join(modDir, "localmodels_multimodal", "workers", "onnx_server.py")
		rawScript, err := os.ReadFile(filepath.Clean(serverScriptPath))
		if err != nil {
			t.Fatalf("read onnx_server.py: %v", err)
		}
		// Ignore SIGTERM during startup so GracefulStopTimeout expires and forces SIGKILL reap.
		patched := "import signal, time\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\ntime.sleep(2.0)\n" + string(rawScript)
		if err := os.WriteFile(serverScriptPath, []byte(patched), 0o600); err != nil {
			t.Fatalf("write slow-term onnx_server.py: %v", err)
		}
	}

	assertZeroOpenExits := func(t *testing.T, adapter *ONNXAdapter, arb *MemoryArbiter) {
		t.Helper()
		adapter.mu.Lock()
		openExits := 0
		checkMap := func(m map[*onnxWorkerInstance]struct{}) {
			for inst := range m {
				if inst != nil && inst.exited != nil {
					select {
					case <-inst.exited:
					default:
						openExits++
					}
				}
			}
		}
		checkMap(adapter.starting)
		checkMap(adapter.draining)
		checkMap(adapter.stopping)
		activeLeft := adapter.activeInst != nil
		adapter.mu.Unlock()

		if openExits != 0 || activeLeft {
			t.Fatalf("Close returned nil before worker reap completed: openExits=%d activeLeft=%v", openExits, activeLeft)
		}
		if !adapter.workersReaped.Load() {
			t.Fatal("expected adapter.workersReaped == true after nil Close")
		}
		if arb.HasResidentProviderForModality(ModalityONNX) {
			t.Fatal("expected ONNX resident provider detached after nil Close")
		}
	}

	waitOCRDoneAndAssertZeroONNXBytes := func(t *testing.T, ocrDone <-chan struct{}, arb *MemoryArbiter) {
		t.Helper()
		select {
		case <-ocrDone:
		case <-time.After(10 * time.Second):
			t.Fatal("timed out waiting for concurrent OCR call to return after Close")
		}
		if got := arb.Status().ONNXResidentBytes; got != 0 {
			t.Fatalf("ONNXResidentBytes after OCR join = %d, want 0", got)
		}
		arb.mu.Lock()
		remResident := len(arb.residentAdmissions)
		arb.mu.Unlock()
		if remResident != 0 {
			t.Fatalf("outstanding residentAdmissions after OCR join = %d, want 0", remResident)
		}
	}

	t.Run("DeterministicPreStartingBarrier_10x", func(t *testing.T) {
		for iter := 0; iter < 10; iter++ {
			stateDir, baseDir, toolsDir, modDir := setupControllableONNXEnv(t, "", "")
			writeSlowTermONNXServer(t, modDir)

			arb := NewMemoryArbiter(ArbiterConfig{
				HostTotalMemoryBytes: 24 * giB,
				SafeBudgetBytes:      giBFloat(15.5),
			})

			adapter, err := NewONNXAdapter(ONNXConfig{
				StateDirectory:      stateDir,
				BaseDirectory:       baseDir,
				ToolsDirectory:      toolsDir,
				PythonPath:          "python3",
				ModuleDirectory:     modDir,
				Arbiter:             arb,
				IdleTTL:             time.Minute,
				GracefulStopTimeout: time.Millisecond,
			})
			if err != nil {
				arb.Close()
				t.Fatalf("NewONNXAdapter: %v", err)
			}

			atPrePublish := make(chan struct{})
			releasePrePublish := make(chan struct{})
			var hitOnce sync.Once
			adapter.testBeforePublishStarting = func() {
				hitOnce.Do(func() {
					close(atPrePublish)
				})
				<-releasePrePublish
			}

			png := makeTestPNGBytes(t)
			ocrDone := make(chan struct{})
			go func() {
				defer close(ocrDone)
				_, _ = adapter.OCR(context.Background(), OCRRequest{ImageBytes: png})
			}()

			select {
			case <-atPrePublish:
			case <-time.After(10 * time.Second):
				close(releasePrePublish)
				arb.Close()
				t.Fatalf("iter %d: startup did not reach pre-starting barrier", iter)
			}

			// Start Close while startup has incremented stopWg and spawned the child,
			// BEFORE a.starting contains inst (so Close's initial stoppingExits is empty).
			closeDone := make(chan error, 1)
			go func() {
				closeDone <- adapter.Close(context.Background())
			}()

			deadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(deadline) {
				if adapter.isClosed() {
					break
				}
				time.Sleep(time.Millisecond)
			}
			close(releasePrePublish)

			select {
			case closeErr := <-closeDone:
				if closeErr != nil {
					arb.Close()
					t.Fatalf("iter %d: Close returned error: %v", iter, closeErr)
				}
			case <-time.After(10 * time.Second):
				arb.Close()
				t.Fatalf("iter %d: Close timed out waiting for startup worker reap", iter)
			}

			assertZeroOpenExits(t, adapter, arb)
			waitOCRDoneAndAssertZeroONNXBytes(t, ocrDone, arb)
			arb.Close()
		}
	})

	t.Run("CallerCanceledCloseRetainsArbiterUntilBackgroundReap", func(t *testing.T) {
		stateDir, baseDir, toolsDir, modDir := setupControllableONNXEnv(t, "", "")
		writeSlowTermONNXServer(t, modDir)

		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      giBFloat(15.5),
		})
		t.Cleanup(arb.Close)

		adapter, err := NewONNXAdapter(ONNXConfig{
			StateDirectory:      stateDir,
			BaseDirectory:       baseDir,
			ToolsDirectory:      toolsDir,
			PythonPath:          "python3",
			ModuleDirectory:     modDir,
			Arbiter:             arb,
			IdleTTL:             time.Minute,
			GracefulStopTimeout: 20 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewONNXAdapter: %v", err)
		}

		atPrePublish := make(chan struct{})
		releasePrePublish := make(chan struct{})
		reapEntered := make(chan struct{})
		allowReapFinish := make(chan struct{})
		var preOnce sync.Once
		var reapOnce sync.Once
		var releaseReapOnce sync.Once
		releaseReap := func() {
			releaseReapOnce.Do(func() {
				close(allowReapFinish)
			})
		}
		t.Cleanup(releaseReap)

		adapter.testBeforePublishStarting = func() {
			preOnce.Do(func() { close(atPrePublish) })
			<-releasePrePublish
		}
		adapter.testBeforeReapComplete = func() {
			reapOnce.Do(func() { close(reapEntered) })
			<-allowReapFinish
		}

		png := makeTestPNGBytes(t)
		ocrDone := make(chan struct{})
		go func() {
			defer close(ocrDone)
			_, _ = adapter.OCR(context.Background(), OCRRequest{ImageBytes: png})
		}()

		<-atPrePublish

		// Caller context expires quickly while startup is still in the pre-starting
		// window and the child reaper is held at allowReapFinish.
		shortCtx, shortCancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
		defer shortCancel()
		closeDone := make(chan error, 1)
		go func() {
			closeDone <- adapter.Close(shortCtx)
		}()

		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if adapter.isClosed() {
				break
			}
			time.Sleep(time.Millisecond)
		}
		close(releasePrePublish)

		closeErr := <-closeDone
		if !errors.Is(closeErr, context.DeadlineExceeded) {
			releaseReap()
			t.Fatalf("Close(shortCtx) err = %v, want context.DeadlineExceeded", closeErr)
		}

		select {
		case <-reapEntered:
		case <-time.After(5 * time.Second):
			releaseReap()
			t.Fatal("worker did not reach reaper barrier after SIGKILL")
		}

		// Background completion fence MUST remain independent of caller cancellation:
		// while reaper has not completed, workersReaped must be false and arbiter must stay registered.
		if adapter.workersReaped.Load() {
			releaseReap()
			t.Fatal("workersReaped became true before late startup worker finished reaping")
		}
		if !arb.HasResidentProviderForModality(ModalityONNX) {
			releaseReap()
			t.Fatal("ONNX resident provider detached before late startup worker finished reaping")
		}

		releaseReap()
		if err := adapter.Close(context.Background()); err != nil {
			t.Fatalf("second Close(context.Background()) after reap failed: %v", err)
		}
		assertZeroOpenExits(t, adapter, arb)
		waitOCRDoneAndAssertZeroONNXBytes(t, ocrDone, arb)
	})

	t.Run("OCR_100ms_10x", func(t *testing.T) {
		buf := make([]byte, 256<<10)
		for iter := 0; iter < 10; iter++ {
			stateDir, baseDir, toolsDir, modDir := setupControllableONNXEnv(t, "", "")
			writeSlowTermONNXServer(t, modDir)

			arb := NewMemoryArbiter(ArbiterConfig{
				HostTotalMemoryBytes: 24 * giB,
				SafeBudgetBytes:      giBFloat(15.5),
			})

			adapter, err := NewONNXAdapter(ONNXConfig{
				StateDirectory:      stateDir,
				BaseDirectory:       baseDir,
				ToolsDirectory:      toolsDir,
				PythonPath:          "python3",
				ModuleDirectory:     modDir,
				Arbiter:             arb,
				IdleTTL:             time.Minute,
				GracefulStopTimeout: 100 * time.Millisecond,
			})
			if err != nil {
				arb.Close()
				t.Fatalf("NewONNXAdapter: %v", err)
			}

			png := makeTestPNGBytes(t)
			ocrDone := make(chan struct{})
			go func() {
				defer close(ocrDone)
				_, _ = adapter.OCR(context.Background(), OCRRequest{ImageBytes: png})
			}()

			waitDeadline := time.Now().Add(2 * time.Second)
			for time.Now().Before(waitDeadline) {
				n := runtime.Stack(buf, true)
				if strings.Contains(string(buf[:n]), "internal/process.Start") {
					break
				}
				runtime.Gosched()
			}

			if err := adapter.Close(context.Background()); err != nil {
				arb.Close()
				t.Fatalf("iter %d: Close returned error: %v", iter, err)
			}
			assertZeroOpenExits(t, adapter, arb)
			waitOCRDoneAndAssertZeroONNXBytes(t, ocrDone, arb)
			arb.Close()
		}
	})
}

func waitForHookOrEarlyResult(t *testing.T, hookCh <-chan struct{}, errCh <-chan error, timeout time.Duration, label string) {
	t.Helper()
	select {
	case <-hookCh:
	case err := <-errCh:
		t.Fatalf("%s returned early before entering hook: %v", label, err)
	case <-time.After(timeout):
		t.Fatalf("timed out waiting for %s hook entry", label)
	}
}

func TestMemoryArbiterUnnamedAndNonShrinkingUnloadNoSpin(t *testing.T) {
	t.Parallel()

	t.Run("Acquire_UnnamedNonShrinkingUnloadFailsClosedWithoutSpinOrWaiterStarvation", func(t *testing.T) {
		t.Parallel()

		var unloadCalls atomic.Int32
		firstUnloadEntered := make(chan struct{})
		var firstUnloadOnce sync.Once
		allowFirstUnload := make(chan struct{})
		var releaseUnloadOnce sync.Once
		releaseFirstUnload := func() {
			releaseUnloadOnce.Do(func() { close(allowFirstUnload) })
		}
		defer releaseFirstUnload()

		ctrl := &hookLLMController{
			onLoaded: func(context.Context) ([]LoadedModelInfo, error) {
				return []LoadedModelInfo{
					{ID: "   ", Engine: localmodels.EngineOMLX, MemoryBytes: 10 * giB, State: "loaded"},
				}, nil
			},
			onUnload: func(_ context.Context, id string) error {
				if id != "" {
					t.Errorf("UnloadModel id = %q, want empty string", id)
				}
				firstUnloadOnce.Do(func() { close(firstUnloadEntered) })
				<-allowFirstUnload
				unloadCalls.Add(1)
				return nil
			},
		}

		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      giBFloat(15.5),
			PinnedBytes:          giBFloat(1.3),
			LLM:                  ctrl,
			UnloadTimeout:        5 * time.Second,
		})
		t.Cleanup(arb.Close)

		req1Ctx, req1Cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer req1Cancel()
		req1ErrCh := make(chan error, 1)
		go func() {
			lease, err := arb.Acquire(req1Ctx, LeaseRequest{
				Modality:           ModalityImage,
				ModelID:            PresetFlux2Klein4BID,
				EstimatedPeakBytes: 8 * giB,
			})
			if lease != nil {
				lease.Release()
			}
			req1ErrCh <- err
		}()

		waitForHookOrEarlyResult(t, firstUnloadEntered, req1ErrCh, 5*time.Second, "Acquire")

		// Queue a concurrent Coexist waiter (1.3 + 10 + 2 = 13.3 <= 15.5 GiB) behind slotBusy.
		waiterCtx, waiterCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer waiterCancel()
		waiterLeaseCh := make(chan *Lease, 1)
		waiterErrCh := make(chan error, 1)
		go func() {
			lease, err := arb.Acquire(waiterCtx, LeaseRequest{
				Modality:           ModalityImage,
				ModelID:            PresetZImageTurboID,
				EstimatedPeakBytes: 2 * giB,
			})
			if err != nil {
				waiterErrCh <- err
				return
			}
			waiterLeaseCh <- lease
		}()

		queued := false
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			arb.mu.Lock()
			waiters := len(arb.waiters)
			arb.mu.Unlock()
			if waiters == 1 {
				queued = true
				break
			}
			select {
			case wLease := <-waiterLeaseCh:
				wLease.Release()
				t.Fatalf("concurrent Acquire waiter acquired lease while slotBusy should be held")
			case wErr := <-waiterErrCh:
				t.Fatalf("concurrent Acquire waiter returned early before queueing: %v", wErr)
			default:
			}
			time.Sleep(time.Millisecond)
		}
		if !queued {
			t.Fatalf("timed out waiting for concurrent Acquire waiter to queue behind slotBusy")
		}
		releaseFirstUnload()

		var err1 error
		select {
		case err1 = <-req1ErrCh:
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for Acquire result after releasing unload gate")
		}
		if !errors.Is(err1, ErrExceedsMemoryBudget) {
			t.Fatalf("Acquire with non-shrinking unnamed model err = %v, want ErrExceedsMemoryBudget (unloadCalls=%d)", err1, unloadCalls.Load())
		}
		if got := unloadCalls.Load(); got != 1 {
			t.Fatalf("UnloadModel(\"\") calls = %d, want 1", got)
		}

		select {
		case wLease := <-waiterLeaseCh:
			if wLease.Strategy != StrategyCoexist {
				wLease.Release()
				t.Fatalf("queued waiter strategy = %s, want %s", wLease.Strategy, StrategyCoexist)
			}
			wLease.Release()
		case wErr := <-waiterErrCh:
			t.Fatalf("queued waiter failed: %v", wErr)
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for queued Acquire waiter to be granted lease")
		}
	})

	t.Run("AcquireExclusive_UnnamedNonShrinkingUnloadReleasesExclusiveAndWaiters", func(t *testing.T) {
		t.Parallel()

		for _, stubbornBytes := range []uint64{10 * giB, 2 * giB, 0} {
			t.Run(fmt.Sprintf("bytes_%d", stubbornBytes), func(t *testing.T) {
				t.Parallel()

				var unloadCalls atomic.Int32
				firstUnloadEntered := make(chan struct{})
				var unloadOnce sync.Once
				allowUnloadReturn := make(chan struct{})
				var releaseUnloadOnce sync.Once
				releaseUnload := func() {
					releaseUnloadOnce.Do(func() { close(allowUnloadReturn) })
				}
				defer releaseUnload()

				ctrl := &hookLLMController{
					onLoaded: func(context.Context) ([]LoadedModelInfo, error) {
						return []LoadedModelInfo{
							{ID: "", Engine: localmodels.EngineOMLX, MemoryBytes: stubbornBytes, State: "loaded"},
						}, nil
					},
					onUnload: func(_ context.Context, id string) error {
						if id != "" {
							t.Errorf("UnloadModel id = %q, want empty string", id)
						}
						unloadOnce.Do(func() { close(firstUnloadEntered) })
						<-allowUnloadReturn
						unloadCalls.Add(1)
						return nil
					},
				}

				arb := NewMemoryArbiter(ArbiterConfig{
					HostTotalMemoryBytes: 24 * giB,
					SafeBudgetBytes:      giBFloat(15.5),
					PinnedBytes:          giBFloat(1.3),
					LLM:                  ctrl,
					UnloadTimeout:        5 * time.Second,
				})
				t.Cleanup(arb.Close)

				exCtx, exCancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer exCancel()
				exErrCh := make(chan error, 1)
				go func() {
					lease, err := arb.AcquireExclusive(exCtx, LeaseRequest{
						Modality:           ModalityVideo,
						ModelID:            PresetWan21T2V13BID,
						EstimatedPeakBytes: 8 * giB,
					})
					if lease != nil {
						lease.Release()
					}
					exErrCh <- err
				}()

				waitForHookOrEarlyResult(t, firstUnloadEntered, exErrCh, 5*time.Second, "AcquireExclusive")
				if execErr := arb.AllowModelExecution("chat-llm", false); !errors.Is(execErr, ErrMemoryArbiterExclusiveLeaseActive) {
					t.Fatalf("while admittingExclusive active, AllowModelExecution err = %v, want ErrMemoryArbiterExclusiveLeaseActive", execErr)
				}

				// Queue both an LLM waiter (WaitForRelease) and a slot waiter.
				llmWaitCtx, llmWaitCancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer llmWaitCancel()
				llmAdmCh := make(chan error, 1)
				go func() {
					adm, admErr := arb.AdmitLLM(llmWaitCtx, LLMAdmissionRequest{
						ModelID:        "chat-llm",
						EstimatedBytes: 2 * giB,
						WaitForRelease: true,
					})
					if adm != nil {
						adm.Release()
					}
					llmAdmCh <- admErr
				}()

				slotWaitCtx, slotWaitCancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer slotWaitCancel()
				slotWaitCh := make(chan error, 1)
				go func() {
					lease, lErr := arb.Acquire(slotWaitCtx, LeaseRequest{
						Modality:           ModalityImage,
						ModelID:            PresetZImageTurboID,
						EstimatedPeakBytes: 2 * giB,
					})
					if lease != nil {
						lease.Release()
					}
					slotWaitCh <- lErr
				}()

				bothQueued := false
				deadline := time.Now().Add(5 * time.Second)
				for time.Now().Before(deadline) {
					arb.mu.Lock()
					waiters := len(arb.waiters)
					llmBlocked := arb.leaseChangedCh != nil
					arb.mu.Unlock()
					if waiters == 1 && llmBlocked {
						bothQueued = true
						break
					}
					select {
					case llmErr := <-llmAdmCh:
						t.Fatalf("AdmitLLM waiter returned early while admittingExclusive active: %v", llmErr)
					case sErr := <-slotWaitCh:
						t.Fatalf("slot Acquire waiter returned early while slotBusy held: %v", sErr)
					default:
					}
					time.Sleep(time.Millisecond)
				}
				if !bothQueued {
					t.Fatalf("timed out waiting for both AdmitLLM and slot Acquire waiters to queue")
				}

				releaseUnload()

				var exErr error
				select {
				case exErr = <-exErrCh:
				case <-time.After(5 * time.Second):
					t.Fatalf("timed out waiting for AcquireExclusive result after releasing unload gate")
				}
				if !errors.Is(exErr, ErrExceedsMemoryBudget) {
					t.Fatalf("AcquireExclusive non-shrinking unnamed err = %v, want ErrExceedsMemoryBudget (calls=%d)", exErr, unloadCalls.Load())
				}
				if got := unloadCalls.Load(); got != 1 {
					t.Fatalf("UnloadModel(\"\") calls = %d, want 1", got)
				}
				if execErr := arb.AllowModelExecution("chat-llm", false); execErr != nil {
					t.Fatalf("post-failure AllowModelExecution err = %v, want nil (admittingExclusive leaked)", execErr)
				}
				select {
				case llmErr := <-llmAdmCh:
					if llmErr != nil {
						t.Fatalf("waiting AdmitLLM starved or failed: %v", llmErr)
					}
				case <-time.After(5 * time.Second):
					t.Fatalf("timed out waiting for queued AdmitLLM waiter")
				}
				select {
				case sErr := <-slotWaitCh:
					if sErr != nil {
						t.Fatalf("waiting Acquire starved or failed: %v", sErr)
					}
				case <-time.After(5 * time.Second):
					t.Fatalf("timed out waiting for queued slot Acquire waiter")
				}
			})
		}
	})

	t.Run("CanceledContextBeforeStartDoesNotHangWaitingForHook", func(t *testing.T) {
		t.Parallel()

		for _, exclusive := range []bool{false, true} {
			name := "Acquire"
			if exclusive {
				name = "AcquireExclusive"
			}
			t.Run(name, func(t *testing.T) {
				t.Parallel()

				hookEntered := make(chan struct{})
				var hookCalls atomic.Int32
				ctrl := &hookLLMController{
					onLoaded: func(context.Context) ([]LoadedModelInfo, error) {
						hookCalls.Add(1)
						return []LoadedModelInfo{
							{ID: "", Engine: localmodels.EngineOMLX, MemoryBytes: 4 * giB, State: "loaded"},
						}, nil
					},
					onUnload: func(context.Context, string) error {
						hookCalls.Add(1)
						close(hookEntered)
						return nil
					},
				}
				arb := NewMemoryArbiter(ArbiterConfig{
					HostTotalMemoryBytes: 24 * giB,
					SafeBudgetBytes:      giBFloat(15.5),
					PinnedBytes:          0,
					LLM:                  ctrl,
				})
				t.Cleanup(arb.Close)

				ctx, cancel := context.WithCancel(context.Background())
				cancel()
				errCh := make(chan error, 1)
				go func() {
					var (
						lease *Lease
						err   error
					)
					if exclusive {
						lease, err = arb.AcquireExclusive(ctx, LeaseRequest{
							Modality:           ModalityVideo,
							ModelID:            PresetWan21T2V13BID,
							EstimatedPeakBytes: 8 * giB,
						})
					} else {
						lease, err = arb.Acquire(ctx, LeaseRequest{
							Modality:           ModalityImage,
							ModelID:            PresetFlux2Klein4BID,
							EstimatedPeakBytes: 8 * giB,
						})
					}
					if lease != nil {
						lease.Release()
					}
					errCh <- err
				}()

				select {
				case <-hookEntered:
					t.Fatalf("%s unexpectedly invoked unload hook on pre-canceled context", name)
				case err := <-errCh:
					if !errors.Is(err, context.Canceled) {
						t.Fatalf("%s pre-canceled err = %v, want context.Canceled", name, err)
					}
				case <-time.After(2 * time.Second):
					t.Fatalf("timed out waiting for pre-canceled %s to return", name)
				}
				if got := hookCalls.Load(); got != 0 {
					t.Fatalf("%s hookCalls on pre-canceled context = %d, want 0", name, got)
				}
			})
		}
	})

	t.Run("MultipleUnnamedModels_NoOpAttemptsOnceVsLegitimateShrinkAcrossArbitraryCounts", func(t *testing.T) {
		t.Parallel()

		// 1. Multiple unnamed entries (2 and 9) with no-op UnloadModel("", nil) must attempt at most ONCE.
		for _, n := range []int{2, 9} {
			for _, exclusive := range []bool{false, true} {
				var noopCalls atomic.Int32
				noopCtrl := &hookLLMController{
					onLoaded: func(context.Context) ([]LoadedModelInfo, error) {
						entries := make([]LoadedModelInfo, n)
						for i := range entries {
							entries[i] = LoadedModelInfo{
								ID:          "",
								Engine:      localmodels.EngineOMLX,
								MemoryBytes: 1 << 30,
								State:       "loaded",
							}
						}
						return entries, nil
					},
					onUnload: func(context.Context, string) error {
						noopCalls.Add(1)
						return nil
					},
				}
				noopArb := NewMemoryArbiter(ArbiterConfig{
					HostTotalMemoryBytes: 24 << 30,
					SafeBudgetBytes:      12 << 30,
					PinnedBytes:          0,
					LLM:                  noopCtrl,
				})
				t.Cleanup(noopArb.Close)

				var err error
				if exclusive {
					_, err = noopArb.AcquireExclusive(context.Background(), LeaseRequest{
						Modality:           ModalityVideo,
						ModelID:            PresetWan21T2V13BID,
						EstimatedPeakBytes: 12 << 30,
					})
				} else {
					_, err = noopArb.Acquire(context.Background(), LeaseRequest{
						Modality:           ModalityImage,
						ModelID:            PresetFlux2Klein4BID,
						EstimatedPeakBytes: 12 << 30,
					})
				}
				if !errors.Is(err, ErrExceedsMemoryBudget) {
					t.Fatalf("multi-unnamed(n=%d, exclusive=%v) no-op err = %v, want ErrExceedsMemoryBudget", n, exclusive, err)
				}
				if got := noopCalls.Load(); got != 1 {
					t.Fatalf("multi-unnamed(n=%d, exclusive=%v) no-op UnloadModel(\"\") calls = %d, want 1", n, exclusive, got)
				}
			}
		}

		// 2. Spawning/growing unnamed entries (count 2 -> 3 even when total bytes drop) fails fast in 1 call.
		for _, exclusive := range []bool{false, true} {
			var spawnCalls atomic.Int32
			spawnCtrl := &hookLLMController{
				onLoaded: func(context.Context) ([]LoadedModelInfo, error) {
					if spawnCalls.Load() == 0 {
						return []LoadedModelInfo{
							{ID: "", Engine: localmodels.EngineOMLX, MemoryBytes: 5 << 30, State: "loaded"},
							{ID: "", Engine: localmodels.EngineOMLX, MemoryBytes: 5 << 30, State: "loaded"},
						}, nil
					}
					return []LoadedModelInfo{
						{ID: "", Engine: localmodels.EngineOMLX, MemoryBytes: 2 << 30, State: "loaded"},
						{ID: "", Engine: localmodels.EngineOMLX, MemoryBytes: 2 << 30, State: "loaded"},
						{ID: "", Engine: localmodels.EngineOMLX, MemoryBytes: 2 << 30, State: "loaded"},
					}, nil
				},
				onUnload: func(context.Context, string) error {
					spawnCalls.Add(1)
					return nil
				},
			}
			spawnArb := NewMemoryArbiter(ArbiterConfig{
				HostTotalMemoryBytes: 24 << 30,
				SafeBudgetBytes:      12 << 30,
				PinnedBytes:          0,
				LLM:                  spawnCtrl,
			})
			t.Cleanup(spawnArb.Close)

			var err error
			if exclusive {
				_, err = spawnArb.AcquireExclusive(context.Background(), LeaseRequest{
					Modality:           ModalityVideo,
					ModelID:            PresetWan21T2V13BID,
					EstimatedPeakBytes: 10 << 30,
				})
			} else {
				_, err = spawnArb.Acquire(context.Background(), LeaseRequest{
					Modality:           ModalityImage,
					ModelID:            PresetFlux2Klein4BID,
					EstimatedPeakBytes: 10 << 30,
				})
			}
			if !errors.Is(err, ErrExceedsMemoryBudget) {
				t.Fatalf("spawning unnamed(exclusive=%v) err = %v, want ErrExceedsMemoryBudget", exclusive, err)
			}
			if got := spawnCalls.Load(); got != 1 {
				t.Fatalf("spawning unnamed(exclusive=%v) UnloadModel calls = %d, want 1", exclusive, got)
			}
		}

		// 3. Legitimate pop-one-per-call unnamed removals across 1, 2, 8, 9, 12, 20, and 33 entries succeed in both Acquire and AcquireExclusive.
		for _, n := range []int{1, 2, 8, 9, 12, 20, 33} {
			for _, exclusive := range []bool{false, true} {
				var popMu sync.Mutex
				popModels := make([]LoadedModelInfo, n)
				for i := range popModels {
					popModels[i] = LoadedModelInfo{
						ID:          "",
						Engine:      localmodels.EngineOMLX,
						MemoryBytes: 1 << 30,
						State:       "loaded",
					}
				}
				var popCalls atomic.Int32
				popCtrl := &hookLLMController{
					onLoaded: func(context.Context) ([]LoadedModelInfo, error) {
						popMu.Lock()
						defer popMu.Unlock()
						return append([]LoadedModelInfo(nil), popModels...), nil
					},
					onUnload: func(_ context.Context, id string) error {
						if id != "" {
							return fmt.Errorf("unexpected id %q", id)
						}
						popCalls.Add(1)
						popMu.Lock()
						if len(popModels) > 0 {
							popModels = popModels[1:]
						}
						popMu.Unlock()
						return nil
					},
				}
				budget := uint64(max(12, n)) << 30
				popArb := NewMemoryArbiter(ArbiterConfig{
					HostTotalMemoryBytes: budget * 2,
					SafeBudgetBytes:      budget,
					PinnedBytes:          0,
					LLM:                  popCtrl,
				})
				t.Cleanup(popArb.Close)

				var (
					lease        *Lease
					err          error
					wantStrategy Strategy
				)
				if exclusive {
					wantStrategy = StrategyExclusiveLease
					lease, err = popArb.AcquireExclusive(context.Background(), LeaseRequest{
						Modality:           ModalityVideo,
						ModelID:            PresetWan21T2V13BID,
						EstimatedPeakBytes: budget,
					})
				} else {
					wantStrategy = StrategySoftYield
					lease, err = popArb.Acquire(context.Background(), LeaseRequest{
						Modality:           ModalityImage,
						ModelID:            PresetFlux2Klein4BID,
						EstimatedPeakBytes: budget,
					})
				}
				if err != nil {
					t.Fatalf("legitimate unnamed pop(n=%d, exclusive=%v) failed after %d calls: %v", n, exclusive, popCalls.Load(), err)
				}
				if lease.Strategy != wantStrategy {
					lease.Release()
					t.Fatalf("pop(n=%d, exclusive=%v) strategy = %s, want %s", n, exclusive, lease.Strategy, wantStrategy)
				}
				lease.Release()
				if got := int(popCalls.Load()); got != n {
					t.Fatalf("pop(n=%d, exclusive=%v) UnloadModel calls = %d, want %d", n, exclusive, got, n)
				}
			}
		}

		// 4. Pinned unnamed entry stays charged while 9 unpinned unnamed entries pop one by one; byte-only trickle stops at 8 calls.
		for _, exclusive := range []bool{false, true} {
			var pinMu sync.Mutex
			unpinnedLeft := 9
			var pinPopCalls atomic.Int32
			pinCtrl := &hookLLMController{
				onLoaded: func(context.Context) ([]LoadedModelInfo, error) {
					pinMu.Lock()
					defer pinMu.Unlock()
					out := make([]LoadedModelInfo, 0, 1+unpinnedLeft)
					out = append(out, LoadedModelInfo{
						ID:          "",
						Engine:      localmodels.EngineOMLX,
						MemoryBytes: 2 << 30,
						Pinned:      true,
						State:       "loaded",
					})
					for range unpinnedLeft {
						out = append(out, LoadedModelInfo{
							ID:          "",
							Engine:      localmodels.EngineOMLX,
							MemoryBytes: 1 << 30,
							State:       "loaded",
						})
					}
					return out, nil
				},
				onUnload: func(_ context.Context, id string) error {
					if id != "" {
						return fmt.Errorf("unexpected id %q", id)
					}
					pinPopCalls.Add(1)
					pinMu.Lock()
					if unpinnedLeft > 0 {
						unpinnedLeft--
					}
					pinMu.Unlock()
					return nil
				},
			}
			pinArb := NewMemoryArbiter(ArbiterConfig{
				HostTotalMemoryBytes: 32 << 30,
				SafeBudgetBytes:      14 << 30,
				PinnedBytes:          0,
				LLM:                  pinCtrl,
			})
			t.Cleanup(pinArb.Close)

			var (
				lease *Lease
				err   error
			)
			if exclusive {
				lease, err = pinArb.AcquireExclusive(context.Background(), LeaseRequest{
					Modality:           ModalityVideo,
					ModelID:            PresetWan21T2V13BID,
					EstimatedPeakBytes: 12 << 30,
				})
			} else {
				lease, err = pinArb.Acquire(context.Background(), LeaseRequest{
					Modality:           ModalityImage,
					ModelID:            PresetFlux2Klein4BID,
					EstimatedPeakBytes: 12 << 30,
				})
			}
			if err != nil {
				t.Fatalf("pinned+9 unpinned unnamed(exclusive=%v) err = %v", exclusive, err)
			}
			lease.Release()
			if got := pinPopCalls.Load(); got != 9 {
				t.Fatalf("pinned+9 unpinned unnamed(exclusive=%v) calls = %d, want 9", exclusive, got)
			}
		}

		var trickleCalls atomic.Int32
		trickleCtrl := &hookLLMController{
			onLoaded: func(context.Context) ([]LoadedModelInfo, error) {
				rem := uint64(10<<30) - uint64(trickleCalls.Load())
				return []LoadedModelInfo{
					{ID: "", Engine: localmodels.EngineOMLX, MemoryBytes: rem, State: "loaded"},
				}, nil
			},
			onUnload: func(context.Context, string) error {
				trickleCalls.Add(1)
				return nil
			},
		}
		trickleArb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 << 30,
			SafeBudgetBytes:      12 << 30,
			PinnedBytes:          0,
			LLM:                  trickleCtrl,
		})
		t.Cleanup(trickleArb.Close)

		if _, err := trickleArb.Acquire(context.Background(), LeaseRequest{
			Modality:           ModalityImage,
			ModelID:            PresetFlux2Klein4BID,
			EstimatedPeakBytes: 8 << 30,
		}); !errors.Is(err, ErrExceedsMemoryBudget) {
			t.Fatalf("byte-only trickle Acquire err = %v, want ErrExceedsMemoryBudget", err)
		}
		if got := trickleCalls.Load(); got != 8 {
			t.Fatalf("byte-only trickle UnloadModel calls = %d, want 8", got)
		}
	})

	t.Run("NamedAndMixedNonShrinkingCandidatesExhaustBoundedAndReturnExceedsMemoryBudget", func(t *testing.T) {
		t.Parallel()

		// Stubborn model A (8 GiB) fails to shrink; candidate B (6 GiB) shrinks -> SoftYield for 5 GiB (1.3+8+5=14.3<=15.5) succeeds!
		var mu sync.Mutex
		models := []LoadedModelInfo{
			{ID: "stubborn-a", Engine: localmodels.EngineOMLX, MemoryBytes: 8 * giB, State: "loaded"},
			{ID: "evictable-b", Engine: localmodels.EngineOMLX, MemoryBytes: 6 * giB, State: "loaded"},
		}
		attempts := make(map[string]int)
		ctrl := &hookLLMController{
			onLoaded: func(context.Context) ([]LoadedModelInfo, error) {
				mu.Lock()
				defer mu.Unlock()
				return append([]LoadedModelInfo(nil), models...), nil
			},
			onUnload: func(_ context.Context, id string) error {
				mu.Lock()
				defer mu.Unlock()
				attempts[id]++
				if id == "evictable-b" {
					next := models[:0]
					for _, m := range models {
						if m.ID != "evictable-b" {
							next = append(next, m)
						}
					}
					models = next
				}
				return nil
			},
		}
		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      giBFloat(15.5),
			PinnedBytes:          giBFloat(1.3),
			LLM:                  ctrl,
		})
		t.Cleanup(arb.Close)

		lease, err := arb.Acquire(context.Background(), LeaseRequest{
			Modality:           ModalityImage,
			ModelID:            PresetZImageTurboID,
			EstimatedPeakBytes: 5 * giB,
		})
		if err != nil {
			t.Fatalf("Acquire falling back to second candidate failed: %v", err)
		}
		lease.Release()
		mu.Lock()
		gotA, gotB := attempts["stubborn-a"], attempts["evictable-b"]
		mu.Unlock()
		if gotA != 1 || gotB != 1 {
			t.Fatalf("attempts = (stubborn-a:%d, evictable-b:%d), want (1, 1)", gotA, gotB)
		}

		// Now only stubborn-a (8 GiB) remains: both Acquire(8 GiB) and AcquireExclusive(8 GiB) must return ErrExceedsMemoryBudget after 1 attempt each.
		ctx1, cancel1 := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel1()
		if _, err := arb.Acquire(ctx1, LeaseRequest{
			Modality:           ModalityImage,
			ModelID:            PresetFlux2Klein4BID,
			EstimatedPeakBytes: 8 * giB,
		}); !errors.Is(err, ErrExceedsMemoryBudget) {
			t.Fatalf("Acquire with stubborn named model err = %v, want ErrExceedsMemoryBudget", err)
		}
		ctx2, cancel2 := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel2()
		if _, err := arb.AcquireExclusive(ctx2, LeaseRequest{
			Modality:           ModalityVideo,
			ModelID:            PresetWan21T2V13BID,
			EstimatedPeakBytes: 5 * giB,
		}); !errors.Is(err, ErrExceedsMemoryBudget) {
			t.Fatalf("AcquireExclusive with stubborn named model err = %v, want ErrExceedsMemoryBudget", err)
		}
		mu.Lock()
		finalA := attempts["stubborn-a"]
		mu.Unlock()
		if finalA != 3 {
			t.Fatalf("stubborn-a total attempts across 3 admissions = %d, want 3 (1 per admission)", finalA)
		}

		// Even a pathological controller rotating synthetic IDs without shrinking must terminate in 32 bounded passes for both APIs.
		for _, exclusive := range []bool{false, true} {
			var rotCalls atomic.Int32
			rotCtrl := &hookLLMController{
				onLoaded: func(context.Context) ([]LoadedModelInfo, error) {
					id := fmt.Sprintf("rotating-%d", rotCalls.Load())
					return []LoadedModelInfo{
						{ID: id, Engine: localmodels.EngineOMLX, MemoryBytes: 10 * giB, State: "loaded"},
					}, nil
				},
				onUnload: func(context.Context, string) error {
					rotCalls.Add(1)
					return nil
				},
			}
			rotArb := NewMemoryArbiter(ArbiterConfig{
				HostTotalMemoryBytes: 24 * giB,
				SafeBudgetBytes:      giBFloat(15.5),
				PinnedBytes:          giBFloat(1.3),
				LLM:                  rotCtrl,
			})
			t.Cleanup(rotArb.Close)

			var rotErr error
			if exclusive {
				_, rotErr = rotArb.AcquireExclusive(context.Background(), LeaseRequest{
					Modality:           ModalityVideo,
					ModelID:            PresetWan21T2V13BID,
					EstimatedPeakBytes: 8 * giB,
				})
			} else {
				_, rotErr = rotArb.Acquire(context.Background(), LeaseRequest{
					Modality:           ModalityImage,
					ModelID:            PresetFlux2Klein4BID,
					EstimatedPeakBytes: 8 * giB,
				})
			}
			if !errors.Is(rotErr, ErrExceedsMemoryBudget) {
				t.Fatalf("rotating non-shrinking(exclusive=%v) err = %v, want ErrExceedsMemoryBudget", exclusive, rotErr)
			}
			if got := rotCalls.Load(); got != 32 {
				t.Fatalf("rotating non-shrinking(exclusive=%v) UnloadModel calls = %d, want 32", exclusive, got)
			}
		}
	})
}

func TestComputeSafeMultimodalBudgetOverflowAndExactFloor(t *testing.T) {
	t.Parallel()

	bigPctFloor := func(v, pct uint64) uint64 {
		num := new(big.Int).Mul(new(big.Int).SetUint64(v), new(big.Int).SetUint64(pct))
		quo := new(big.Int).Div(num, big.NewInt(100))
		return quo.Uint64()
	}

	// Exact Chaos QA R13 overflow reproducer: (math.MaxUint64/90)+2 = 204963823041217242
	// previously wrapped (metalWorkingSetBytes * 90) around uint64 to 164 -> 164/100 = 1 byte!
	const wrapInput uint64 = (math.MaxUint64 / 90) + 2
	if wrapInput != 204963823041217242 {
		t.Fatalf("wrapInput = %d, want 204963823041217242", wrapInput)
	}
	if got := ComputeSafeMultimodalBudget(24<<30, wrapInput); got != Default24GBSafeBudgetBytes {
		t.Fatalf("ComputeSafeMultimodalBudget(24GiB, %d) = %d, want Default24GBSafeBudgetBytes (%d)",
			wrapInput, got, Default24GBSafeBudgetBytes)
	}

	metalInputs := []uint64{
		0,
		1,
		2,
		9,
		10,
		11,
		99,
		100,
		101,
		999,
		1000,
		1 << 20,
		8 << 30,
		12 << 30,
		16 << 30,
		Default24GBSafeBudgetBytes,
		24 << 30,
		(math.MaxUint64 / 90),
		(math.MaxUint64 / 90) + 1,
		(math.MaxUint64 / 90) + 2,
		(math.MaxUint64 / 85),
		(math.MaxUint64 / 85) + 1,
		(math.MaxUint64 / 85) + 2,
		math.MaxUint64 - 99,
		math.MaxUint64 - 1,
		math.MaxUint64,
	}

	for _, metal := range metalInputs {
		for _, pct := range []uint64{0, 1, 15, 50, 85, 90, 99, 100} {
			if gotPct, wantPct := mulPercentFloor(metal, pct), bigPctFloor(metal, pct); gotPct != wantPct {
				t.Fatalf("mulPercentFloor(%d, %d) = %d, want %d", metal, pct, gotPct, wantPct)
			}
		}
		// 24 GiB tier uses 90% floor of metalWorkingSetBytes when > 0 and < Default24GBSafeBudgetBytes.
		got24 := ComputeSafeMultimodalBudget(24<<30, metal)
		want24 := Default24GBSafeBudgetBytes
		if metal > 0 {
			bound90 := bigPctFloor(metal, 90)
			if bound90 > 0 && bound90 < want24 {
				want24 = bound90
			}
		}
		if got24 != want24 {
			t.Fatalf("ComputeSafeMultimodalBudget(24GiB, %d) = %d, want %d", metal, got24, want24)
		}

		// 16 GiB and >24 GiB tiers delegate to ComputeUnifiedMemoryBudget (85% floor).
		for _, total := range []uint64{16 << 30, 64 << 30, math.MaxUint64} {
			got := ComputeSafeMultimodalBudget(total, metal)
			want := localmodels.ComputeUnifiedMemoryBudget(total, metal).SafeCeiling
			if want == 0 {
				want = Default24GBSafeBudgetBytes
			}
			if got != want {
				t.Fatalf("ComputeSafeMultimodalBudget(%d, %d) = %d, want %d", total, metal, got, want)
			}
		}
	}

	if gotZero := ComputeSafeMultimodalBudget(0, wrapInput); gotZero != Default24GBSafeBudgetBytes {
		t.Fatalf("ComputeSafeMultimodalBudget(0, %d) = %d, want %d", wrapInput, gotZero, Default24GBSafeBudgetBytes)
	}
}
