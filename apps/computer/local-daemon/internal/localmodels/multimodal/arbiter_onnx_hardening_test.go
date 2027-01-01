package multimodal

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

func TestHardeningMemoryArbiterNonEvictableResidentBudgetEnforcement(t *testing.T) {
	t.Run("SoftYieldRejectsOverBudgetWithoutUnloadingLLM", func(t *testing.T) {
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
		arbiter.RegisterResidentProvider("non_evictable_audio", ResidentProvider{
			Modality: ModalityAudio,
			MemoryBytes: func() (string, uint64) {
				return "pinned-audio-worker", 3 * giB
			},
			Evict: nil, // Cannot be evicted.
		})

		// 1.3 GiB pinned + 3.0 GiB non-evictable + 12.0 GiB image = 16.3 GiB > 15.5 GiB safe budget.
		_, err := arbiter.Acquire(t.Context(), LeaseRequest{
			Modality:           ModalityImage,
			ModelID:            PresetFlux2Klein4BID,
			EstimatedPeakBytes: 12 * giB,
		})
		if !errors.Is(err, ErrExceedsMemoryBudget) {
			t.Fatalf("Acquire over-budget with non-evictable resident err = %v, want ErrExceedsMemoryBudget", err)
		}
		if unloaded := llm.unloadedIDs(); len(unloaded) != 0 {
			t.Fatalf("over-budget request must not unload LLM, unloaded=%v", unloaded)
		}
	})

	t.Run("SoftYieldStillUnloadsLLMWhenNonEvictableResidentKeepsFootprintOverBudget", func(t *testing.T) {
		llm := &fakeLLMController{
			models: []LoadedModelInfo{
				{ID: "qwen3.5-9b-oq4e", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(6.5), State: "loaded"},
			},
		}
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          giBFloat(1.3),
			LLM:                  llm,
		})
		arbiter.RegisterResidentProvider("non_evictable_audio", ResidentProvider{
			Modality: ModalityAudio,
			MemoryBytes: func() (string, uint64) {
				return "pinned-audio-worker", 3 * giB
			},
			Evict: nil,
		})

		// 1.3 pinned + 3.0 non-evictable + 6.5 LLM + 5.5 image = 16.3 GiB > 15.5 GiB.
		// Without the 6.5 GiB LLM: 1.3 + 3.0 + 5.5 = 9.8 GiB <= 15.5 GiB.
		// Arbiter must NOT subtract the un-evicted 3.0 GiB resident and MUST unload the LLM.
		lease, err := arbiter.Acquire(t.Context(), LeaseRequest{
			Modality:           ModalityImage,
			ModelID:            PresetZImageTurboID,
			EstimatedPeakBytes: giBFloat(5.5),
		})
		if err != nil {
			t.Fatalf("Acquire soft yield: %v", err)
		}
		defer lease.Release()

		if lease.Strategy != StrategySoftYield {
			t.Fatalf("strategy = %s, want %s", lease.Strategy, StrategySoftYield)
		}
		if unloaded := llm.unloadedIDs(); len(unloaded) != 1 || unloaded[0] != "qwen3.5-9b-oq4e" {
			t.Fatalf("expected LLM to be unloaded to stay within 15.5 GiB budget, unloaded=%v", unloaded)
		}
	})

	t.Run("ExclusiveLeaseRejectsOverBudgetWithNonEvictableResidentWithoutEvicting", func(t *testing.T) {
		var evictableEvicted atomic.Int32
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
		arbiter.RegisterResidentProvider("non_evictable_resident", ResidentProvider{
			Modality: ModalityAudio,
			MemoryBytes: func() (string, uint64) {
				return "locked-resident", 3 * giB
			},
			Evict: nil,
		})
		arbiter.RegisterResidentProvider("evictable_audio", ResidentProvider{
			Modality: ModalityAudio,
			MemoryBytes: func() (string, uint64) {
				return "lx-qwen3-asr", 2 * giB
			},
			Evict: func(context.Context) error {
				evictableEvicted.Add(1)
				return nil
			},
		})

		// 1.3 pinned + 3.0 non-evictable + 12.0 exclusive video = 16.3 GiB > 15.5 GiB.
		_, err := arbiter.AcquireExclusive(t.Context(), LeaseRequest{
			Modality:           ModalityVideo,
			ModelID:            PresetWan21T2V13BID,
			EstimatedPeakBytes: 12 * giB,
		})
		if !errors.Is(err, ErrExceedsMemoryBudget) {
			t.Fatalf("AcquireExclusive over-budget err = %v, want ErrExceedsMemoryBudget", err)
		}
		if evictableEvicted.Load() != 0 {
			t.Fatalf("over-budget exclusive request evicted %d resident(s), want 0", evictableEvicted.Load())
		}
		if unloaded := llm.unloadedIDs(); len(unloaded) != 0 {
			t.Fatalf("over-budget exclusive request unloaded LLMs %v, want none", unloaded)
		}
	})

	t.Run("SoftYieldEvictsEvictableResidentAndKeepsLLMWhenRemainingFitsWithNonEvictable", func(t *testing.T) {
		var evictableEvicted atomic.Int32
		llm := &fakeLLMController{
			models: []LoadedModelInfo{
				{ID: "qwen3.5-9b-oq4e", Engine: localmodels.EngineOMLX, MemoryBytes: 6 * giB, State: "loaded"},
			},
		}
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          giBFloat(1.0),
			LLM:                  llm,
		})
		arbiter.RegisterResidentProvider("non_evictable", ResidentProvider{
			Modality: ModalityAudio,
			MemoryBytes: func() (string, uint64) {
				return "locked-resident", 2 * giB
			},
			Evict: nil,
		})
		arbiter.RegisterResidentProvider("evictable_audio", ResidentProvider{
			Modality: ModalityAudio,
			MemoryBytes: func() (string, uint64) {
				if evictableEvicted.Load() > 0 {
					return "", 0
				}
				return "lx-qwen3-asr", 3 * giB
			},
			Evict: func(context.Context) error {
				evictableEvicted.Add(1)
				return nil
			},
		})

		// 1.0 pinned + 2.0 non-evictable + 3.0 evictable + 6.0 LLM + 5.5 image = 17.5 GiB > 15.5 GiB.
		// Evicting 3.0 evictable leaves 1.0 + 2.0 + 6.0 + 5.5 = 14.5 GiB <= 15.5 GiB -> LLM stays loaded!
		lease, err := arbiter.Acquire(t.Context(), LeaseRequest{
			Modality:           ModalityImage,
			ModelID:            PresetZImageTurboID,
			EstimatedPeakBytes: giBFloat(5.5),
		})
		if err != nil {
			t.Fatalf("Acquire soft yield mixed residents: %v", err)
		}
		defer lease.Release()

		if lease.Strategy != StrategySoftYield {
			t.Fatalf("strategy = %s, want %s", lease.Strategy, StrategySoftYield)
		}
		if evictableEvicted.Load() != 1 {
			t.Fatalf("evictableEvicted = %d, want 1", evictableEvicted.Load())
		}
		if unloaded := llm.unloadedIDs(); len(unloaded) != 0 {
			t.Fatalf("LLM should remain loaded after evicting conflicting resident, unloaded=%v", unloaded)
		}
	})
}

func TestHardeningMemoryArbiterUint64OverflowRejection(t *testing.T) {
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

	// Choose a peak value that wraps around uint64 when added to pinnedBytes (1.3 GiB).
	overflowPeak := math.MaxUint64 - giB + 1
	_, err := arbiter.Acquire(t.Context(), LeaseRequest{
		Modality:           ModalityImage,
		ModelID:            PresetFlux2Klein4BID,
		EstimatedPeakBytes: overflowPeak,
	})
	if !errors.Is(err, ErrExceedsMemoryBudget) {
		t.Fatalf("Acquire overflow peak err = %v, want ErrExceedsMemoryBudget", err)
	}
	if _, exErr := arbiter.AcquireExclusive(t.Context(), LeaseRequest{
		Modality:           ModalityVideo,
		ModelID:            PresetWan21T2V13BID,
		EstimatedPeakBytes: overflowPeak,
	}); !errors.Is(exErr, ErrExceedsMemoryBudget) {
		t.Fatalf("AcquireExclusive overflow peak err = %v, want ErrExceedsMemoryBudget", exErr)
	}
	if unloaded := llm.unloadedIDs(); len(unloaded) != 0 {
		t.Fatalf("overflow request unloaded LLMs %v, want none", unloaded)
	}
}

type blockingLLMController struct {
	entered chan struct{}
	release chan struct{}
}

func (b *blockingLLMController) LoadedModels(context.Context) ([]LoadedModelInfo, error) {
	close(b.entered)
	<-b.release
	return []LoadedModelInfo{
		{ID: "gpt-oss-20b", Engine: localmodels.EngineOMLX, MemoryBytes: 13 * giB, State: "loaded"},
	}, nil
}

func (b *blockingLLMController) UnloadModel(context.Context, string) error {
	return nil
}

func TestHardeningMemoryArbiterCloseDuringAdmitRejectsLease(t *testing.T) {
	ctrl := &blockingLLMController{
		entered: make(chan struct{}),
		release: make(chan struct{}),
	}
	var eventsFired atomic.Int32
	arbiter := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		PinnedBytes:          giBFloat(1.3),
		LLM:                  ctrl,
		OnEvent: func(ArbiterEvent) {
			eventsFired.Add(1)
		},
	})

	errCh := make(chan error, 1)
	go func() {
		lease, err := arbiter.Acquire(t.Context(), LeaseRequest{
			Modality:           ModalityImage,
			ModelID:            PresetFlux2Klein4BID,
			EstimatedPeakBytes: 10 * giB,
		})
		if lease != nil {
			lease.Release()
		}
		errCh <- err
	}()

	<-ctrl.entered
	arbiter.Close()
	close(ctrl.release)

	err := <-errCh
	if !errors.Is(err, ErrArbiterClosed) {
		t.Fatalf("Acquire racing with Close() err = %v, want ErrArbiterClosed", err)
	}
	if st := arbiter.Status(); st.ActiveLeases != 0 {
		t.Fatalf("closed arbiter has ActiveLeases = %d, want 0", st.ActiveLeases)
	}
	if eventsFired.Load() != 0 {
		t.Fatalf("closed arbiter emitted %d OnEvent callback(s), want 0", eventsFired.Load())
	}
}

func setupControllableONNXEnv(t *testing.T, startedFile, releaseFile string) (stateDir, baseDir, toolsDir, modDir string) {
	t.Helper()
	stateDir, baseDir, toolsDir, modDir = setupStubONNXEnv(t, true, true, true)
	pkgDir := filepath.Join(modDir, "localmodels_multimodal", "workers")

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
STARTED_FILE = %q
RELEASE_FILE = %q

def wait_if_gpu():
    if args.hardware_accel_mode != "gpu":
        return
    if STARTED_FILE:
        with open(STARTED_FILE, "w", encoding="utf-8") as fp:
            fp.write(str(os.getpid()))
    if RELEASE_FILE:
        deadline = time.time() + 10.0
        while not os.path.exists(RELEASE_FILE) and time.time() < deadline:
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
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length)
        wait_if_gpu()
        if self.path == "/v1/ocr":
            self._send(200, {
                "text": "LingerX OCR OK",
                "lines": [{"text": "LingerX OCR OK", "confidence": 0.99, "box": [[0,0],[32,0],[32,16],[0,16]]}],
                "latency_ms": 10,
                "provider": PROVIDER,
                "model": "pp-ocrv6-medium",
            })
            return
        if self.path == "/v1/embeddings":
            doc = json.loads(raw.decode("utf-8"))
            inp = doc.get("input", [])
            if isinstance(inp, str):
                inp = [inp]
            vec = [1.0] + [0.0] * 1023
            self._send(200, {
                "object": "list",
                "model": "qwen3-embedding-0.6b-onnx",
                "provider": PROVIDER,
                "data": [{"object": "embedding", "index": i, "embedding": vec} for i in range(len(inp))],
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
`, startedFile, releaseFile)

	if err := os.WriteFile(filepath.Join(pkgDir, "onnx_server.py"), []byte(stubServer), 0o600); err != nil {
		t.Fatalf("write controllable onnx_server.py: %v", err)
	}
	return stateDir, baseDir, toolsDir, modDir
}

func waitForFile(t *testing.T, path string, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for marker file %s", path)
}

func TestHardeningONNXAdapterReloadHardwareAccelDrainsInFlight(t *testing.T) {
	syncDir := t.TempDir()
	startedFile := filepath.Join(syncDir, "started")
	releaseFile := filepath.Join(syncDir, "release")

	stateDir, baseDir, toolsDir, modDir := setupControllableONNXEnv(t, startedFile, releaseFile)
	adapter, err := NewONNXAdapter(ONNXConfig{
		StateDirectory:  stateDir,
		BaseDirectory:   baseDir,
		ToolsDirectory:  toolsDir,
		PythonPath:      resolveArbiterTestPython3(t),
		ModuleDirectory: modDir,
		IdleTTL:         30 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewONNXAdapter: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	pngBytes := makeTestPNGBytes(t)
	type ocrOutcome struct {
		res OCRResult
		err error
	}
	firstDone := make(chan ocrOutcome, 1)
	go func() {
		res, ocrErr := adapter.OCR(context.Background(), OCRRequest{ImageBytes: pngBytes})
		firstDone <- ocrOutcome{res: res, err: ocrErr}
	}()

	// Wait until Request 1 is actively executing inside the GPU-mode onnx_server.
	waitForFile(t, startedFile, 10*time.Second)

	// Toggle hardware acceleration OFF while Request 1 is mid-flight.
	if _, err := SetHardwareAccel(stateDir, false); err != nil {
		t.Fatalf("SetHardwareAccel(false): %v", err)
	}
	adapter.ReloadHardwareAccel(false)

	// Launch Request 2 immediately on the new CPU EP worker while Request 1 is still draining.
	res2, err := adapter.OCR(context.Background(), OCRRequest{ImageBytes: pngBytes})
	if err != nil {
		t.Fatalf("Request 2 OCR after ReloadHardwareAccel(false): %v", err)
	}
	if res2.Provider != "CPUExecutionProvider" {
		t.Fatalf("Request 2 provider = %q, want CPUExecutionProvider", res2.Provider)
	}

	// Unblock Request 1: it must complete cleanly (not killed mid-flight by ReloadHardwareAccel).
	if err := os.WriteFile(releaseFile, []byte("go"), 0o600); err != nil {
		t.Fatalf("write releaseFile: %v", err)
	}
	out1 := <-firstDone
	if out1.err != nil {
		t.Fatalf("in-flight Request 1 failed across ReloadHardwareAccel: %v", out1.err)
	}
	if out1.res.Provider != "CoreMLExecutionProvider" {
		t.Fatalf("Request 1 provider = %q, want CoreMLExecutionProvider", out1.res.Provider)
	}

	// After Request 1 drains, adapter active provider must remain CPUExecutionProvider
	// (stale Request 1 must NOT overwrite the active CPU worker's provider or loadedModels).
	if st := adapter.Status(); st.ActiveProvider != "CPUExecutionProvider" {
		t.Fatalf("Status().ActiveProvider = %q, want CPUExecutionProvider", st.ActiveProvider)
	}

	// Draining GPU worker must exit and be removed cleanly, leaving only the active CPU worker's OCR bytes.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		adapter.mu.Lock()
		drainingCount := len(adapter.draining)
		adapter.mu.Unlock()
		if drainingCount == 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	adapter.mu.Lock()
	drainingCount := len(adapter.draining)
	adapter.mu.Unlock()
	if drainingCount != 0 {
		t.Fatalf("stale draining workers remaining = %d, want 0", drainingCount)
	}
	breakdown := adapter.ResidentMemoryBreakdown()
	if breakdown.TotalBytes != onnxModelEstimatedBytes(ONNXModelOCRID) || breakdown.NonRetrievalBytes != breakdown.TotalBytes || breakdown.RetrievalBytes != 0 {
		t.Fatalf("unexpected ResidentMemoryBreakdown after drain: %+v", breakdown)
	}
}

func TestHardeningONNXAdapterCloseTerminatesDrainingWorker(t *testing.T) {
	syncDir := t.TempDir()
	startedFile := filepath.Join(syncDir, "started")
	releaseFile := filepath.Join(syncDir, "release")

	stateDir, baseDir, toolsDir, modDir := setupControllableONNXEnv(t, startedFile, releaseFile)
	adapter, err := NewONNXAdapter(ONNXConfig{
		StateDirectory:      stateDir,
		BaseDirectory:       baseDir,
		ToolsDirectory:      toolsDir,
		PythonPath:          resolveArbiterTestPython3(t),
		ModuleDirectory:     modDir,
		GracefulStopTimeout: 500 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewONNXAdapter: %v", err)
	}

	pngBytes := makeTestPNGBytes(t)
	firstDone := make(chan error, 1)
	go func() {
		_, ocrErr := adapter.OCR(context.Background(), OCRRequest{ImageBytes: pngBytes})
		firstDone <- ocrErr
	}()

	waitForFile(t, startedFile, 10*time.Second)

	// Detach worker into draining state while Request 1 is still blocked inside the server.
	if _, err := SetHardwareAccel(stateDir, false); err != nil {
		t.Fatalf("SetHardwareAccel(false): %v", err)
	}
	adapter.ReloadHardwareAccel(false)

	adapter.mu.Lock()
	drainingBeforeClose := len(adapter.draining)
	adapter.mu.Unlock()
	if drainingBeforeClose != 1 {
		t.Fatalf("draining workers before Close = %d, want 1", drainingBeforeClose)
	}

	// Close must forcefully stop the draining worker cleanly without hanging or leaking it.
	closeCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if closeErr := adapter.Close(closeCtx); closeErr != nil {
		t.Fatalf("Close with draining worker: %v", closeErr)
	}

	select {
	case <-firstDone:
	case <-time.After(5 * time.Second):
		t.Fatal("in-flight OCR did not unblock after Close terminated draining worker")
	}

	adapter.mu.Lock()
	drainingAfterClose := len(adapter.draining)
	adapter.mu.Unlock()
	if drainingAfterClose != 0 {
		t.Fatalf("draining workers after Close = %d, want 0", drainingAfterClose)
	}
}

func TestHardeningONNXAdapterConcurrentAccelToggleDuringInFlightProxy(t *testing.T) {
	syncDir := t.TempDir()
	startedFile := filepath.Join(syncDir, "started")
	releaseFile := filepath.Join(syncDir, "release")

	stateDir, baseDir, toolsDir, modDir := setupControllableONNXEnv(t, startedFile, releaseFile)
	adapter, err := NewONNXAdapter(ONNXConfig{
		StateDirectory:  stateDir,
		BaseDirectory:   baseDir,
		ToolsDirectory:  toolsDir,
		PythonPath:      resolveArbiterTestPython3(t),
		ModuleDirectory: modDir,
		IdleTTL:         30 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewONNXAdapter: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	proxyURL, token, err := adapter.StartRetrievalProxy()
	if err != nil {
		t.Fatalf("StartRetrievalProxy: %v", err)
	}

	postEmbed := func() (int, string, error) {
		req, reqErr := http.NewRequest(http.MethodPost, proxyURL+"/v1/embeddings", strings.NewReader(`{"input":["hello"]}`))
		if reqErr != nil {
			return 0, "", reqErr
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+token)
		resp, doErr := http.DefaultClient.Do(req)
		if doErr != nil {
			return 0, "", doErr
		}
		defer func() { _ = resp.Body.Close() }()
		var doc struct {
			Provider string `json:"provider"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&doc)
		return resp.StatusCode, doc.Provider, nil
	}

	type proxyOutcome struct {
		status   int
		provider string
		err      error
	}
	firstDone := make(chan proxyOutcome, 1)
	go func() {
		st, prov, callErr := postEmbed()
		firstDone <- proxyOutcome{status: st, provider: prov, err: callErr}
	}()

	waitForFile(t, startedFile, 10*time.Second)

	// Toggle hardware_accel.json WITHOUT calling ReloadHardwareAccel first:
	// Request 2 hits acquireServer's accel-mismatch path while Request 1 is still active.
	if _, err := SetHardwareAccel(stateDir, false); err != nil {
		t.Fatalf("SetHardwareAccel(false): %v", err)
	}
	st2, prov2, err2 := postEmbed()
	if err2 != nil || st2 != http.StatusOK || prov2 != "CPUExecutionProvider" {
		t.Fatalf("Request 2 proxy embedding = (status=%d, provider=%q, err=%v), want (200, CPUExecutionProvider, nil)", st2, prov2, err2)
	}

	if err := os.WriteFile(releaseFile, []byte("go"), 0o600); err != nil {
		t.Fatalf("write releaseFile: %v", err)
	}
	out1 := <-firstDone
	if out1.err != nil || out1.status != http.StatusOK || out1.provider != "CoreMLExecutionProvider" {
		t.Fatalf("in-flight Request 1 proxy embedding = (status=%d, provider=%q, err=%v), want (200, CoreMLExecutionProvider, nil)",
			out1.status, out1.provider, out1.err)
	}
	if st := adapter.Status(); st.ActiveProvider != "CPUExecutionProvider" {
		t.Fatalf("Status().ActiveProvider = %q, want CPUExecutionProvider", st.ActiveProvider)
	}
}

func TestHardeningONNXAdapterStartupStdoutPipeNoRace(t *testing.T) {
	stateDir, baseDir, toolsDir, modDir := setupStubONNXEnv(t, true, false, false)
	pngBytes := makeTestPNGBytes(t)

	var wg sync.WaitGroup
	for i := range 3 {
		wg.Add(1)
		go func(iter int) {
			defer wg.Done()
			adapter, err := NewONNXAdapter(ONNXConfig{
				StateDirectory:  stateDir,
				BaseDirectory:   baseDir,
				ToolsDirectory:  toolsDir,
				PythonPath:      resolveArbiterTestPython3(t),
				ModuleDirectory: modDir,
				IdleTTL:         100 * time.Millisecond,
			})
			if err != nil {
				t.Errorf("iter %d NewONNXAdapter: %v", iter, err)
				return
			}
			defer func() { _ = adapter.Close(context.Background()) }()
			res, err := adapter.OCR(context.Background(), OCRRequest{ImageBytes: pngBytes})
			if err != nil {
				t.Errorf("iter %d OCR: %v", iter, err)
				return
			}
			if res.Text != "LingerX OCR OK" {
				t.Errorf("iter %d OCR text = %q, want LingerX OCR OK", iter, res.Text)
			}
		}(i)
	}
	wg.Wait()
}
