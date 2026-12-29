package multimodal

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	localmodelsmultimodal "github.com/simplexai-labs/linger/localmodels-multimodal"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	// ONNXEngineID is the managed engine ID for cross-platform ONNX Runtime.
	ONNXEngineID = "onnx-runtime"
	// ONNXResidentProviderName identifies ONNXAdapter in MemoryArbiter resident tracking.
	ONNXResidentProviderName = "onnx_adapter"
	// ONNXLauncherName is the verified launcher marker written into the managed venv.
	ONNXLauncherName = "linger-onnx-server"

	// onnxConservativeWorkerFloorBytes ensures a live, starting, or stopping
	// ONNX worker subprocess is never reported as 0 bytes to MemoryArbiter even
	// before a specific model ID is tagged.
	onnxConservativeWorkerFloorBytes uint64 = 256 << 20

	// ONNXModelEmbeddingID is the cross-platform Qwen3-Embedding-0.6B ONNX model ID.
	ONNXModelEmbeddingID = "qwen3-embedding-0.6b-onnx"
	// ONNXModelRerankerID is the cross-platform Qwen3-Reranker-0.6B ONNX model ID.
	ONNXModelRerankerID = "qwen3-reranker-0.6b-onnx"
	// ONNXModelOCRID is the cross-platform PP-OCRv6 medium (det + rec) model ID.
	ONNXModelOCRID = "pp-ocrv6-medium"

	onnxModelEmbeddingDirName = "Qwen3-Embedding-0.6B-ONNX"
	onnxModelRerankerDirName  = "Qwen3-Reranker-0.6B-ONNX"
	onnxModelOCRDirName       = "PP-OCRv6-medium-ONNX"

	onnxAuthTokenEnvKey           = "LINGER_ONNX_AUTH_TOKEN" //nolint:gosec // G101: environment variable name, not a credential
	onnxEmbedMicroBatchSizeEnvKey = "LINGER_ONNX_EMBED_MICRO_BATCH_SIZE"

	// MaxOCRImageBytes caps raw input image bytes accepted by the local OCR service (12 MiB).
	MaxOCRImageBytes = 12 << 20
	// MaxONNXProxyBodyBytes caps retrieval proxy JSON bodies (4 MiB).
	MaxONNXProxyBodyBytes = 4 << 20
	// MaxONNXResponseBytes caps JSON responses read back from the loopback ONNX server (8 MiB).
	MaxONNXResponseBytes = 8 << 20

	// DefaultONNXIdleTTL is the idle lifetime after which onnx_server.py exits
	// to release RAM while keeping the Go loopback retrieval proxy alive.
	DefaultONNXIdleTTL = 5 * time.Minute
	// DefaultONNXStartupTimeout bounds waiting for onnx_server.py to emit its ready line.
	DefaultONNXStartupTimeout = 30 * time.Second
	// DefaultONNXRequestTimeout bounds a single ONNX embedding/rerank/OCR call.
	DefaultONNXRequestTimeout = 60 * time.Second
	// DefaultONNXGracefulStopTimeout bounds graceful shutdown before SIGKILL.
	DefaultONNXGracefulStopTimeout = 5 * time.Second
	onnxHealthProbeTimeout         = 2 * time.Second
	onnxPreEvictHealthTimeout      = 350 * time.Millisecond

	// ONNXInstallHint guides users when onnx-runtime is not installed locally.
	ONNXInstallHint = "Install ONNX Runtime in Settings > Models > Local model to enable cross-platform embeddings, reranking, and PP-OCRv6 local OCR."
)

var (
	// ErrONNXNotInstalled reports that the managed onnx-runtime engine is not installed.
	ErrONNXNotInstalled = errors.New("onnx-runtime engine is not installed")
	// ErrONNXModelNotInstalled reports that the requested ONNX model weights are absent or incomplete.
	ErrONNXModelNotInstalled = errors.New("required local ONNX model weights are not installed")
	// ErrONNXAirgapBlocked reports that air-gapped mode blocks missing local ONNX engine/model fetch.
	ErrONNXAirgapBlocked = errors.New("local ONNX inference blocked by air-gapped mode")
	// ErrInvalidOCRRequest reports invalid or unsupported OCR input bytes.
	ErrInvalidOCRRequest = errors.New("invalid local OCR request")
	// ErrOCRPayloadTooLarge reports an OCR input exceeding size or resolution bounds (HTTP 413).
	ErrOCRPayloadTooLarge = errors.New("local OCR payload exceeds size limit")
	// ErrONNXServerFailed reports a loopback ONNX server launch or inference failure.
	ErrONNXServerFailed = errors.New("local ONNX inference server failed")

	errONNXArbiterRebound = errors.New("onnx adapter arbiter binding changed")
)

// ONNXConfig configures an ONNXAdapter managing the loopback onnx_server.py worker.
type ONNXConfig struct {
	StateDirectory      string
	BaseDirectory       string
	ToolsDirectory      string
	PythonPath          string
	ModuleDirectory     string
	ExtraPathDirs       []string
	Arbiter             *MemoryArbiter
	IdleTTL             time.Duration
	StartupTimeout      time.Duration
	RequestTimeout      time.Duration
	GracefulStopTimeout time.Duration
	HTTPClient          *http.Client
	Now                 func() time.Time
}

// ONNXStatus summarizes live ONNX Runtime engine, model, and hardware provider state.
type ONNXStatus struct {
	Installed            bool   `json:"installed"`
	InstallHint          string `json:"install_hint,omitempty"`
	Running              bool   `json:"running"`
	ActiveProvider       string `json:"active_provider,omitempty"`
	HardwareAccelEnabled bool   `json:"hardware_accel_enabled"`
	OCRInstalled         bool   `json:"ocr_installed"`
	EmbeddingInstalled   bool   `json:"embedding_installed"`
	RerankInstalled      bool   `json:"rerank_installed"`
	OCRModel             string `json:"ocr_model,omitempty"`
	EmbeddingModel       string `json:"embedding_model,omitempty"`
	RerankModel          string `json:"rerank_model,omitempty"`
	RetrievalProxyURL    string `json:"retrieval_proxy_url,omitempty"`
}

// OCRRequest holds validated raw image bytes for local PP-OCRv6 recognition.
type OCRRequest struct {
	ImageBytes []byte
	MimeType   string
	Model      string
}

// OCRLine holds one recognized text line, its confidence score, and polygon box.
type OCRLine struct {
	Text       string  `json:"text"`
	Confidence float64 `json:"confidence"`
	Box        [][]int `json:"box"`
}

// OCRResult holds recognized text, per-line detections, latency, provider, and model ID.
type OCRResult struct {
	Text      string    `json:"text"`
	Lines     []OCRLine `json:"lines"`
	LatencyMs int64     `json:"latency_ms"`
	Provider  string    `json:"provider"`
	Model     string    `json:"model"`
}

type onnxWorkerInstance struct {
	cmd                  *exec.Cmd
	exited               chan struct{}
	drained              chan struct{}
	drainedOnce          sync.Once
	evictCancel          context.CancelFunc
	serverURL            string
	serverToken          string
	accelEnabled         bool
	loadedModels         map[string]bool
	modelLoadGen         map[string]uint64
	workerEpoch          uint64
	pendingModels        map[string]int
	uncertainModels      map[string]struct{}
	reconcileNeeded      map[string]bool
	reconcileEpoch       uint64
	reconcileRetryActive bool
	lastRequestedModel   string
	inFlight             int
	stale                bool
	stopping             bool
	reaped               bool
}

func (w *onnxWorkerInstance) bumpWorkerEpoch() uint64 {
	if w == nil {
		return 0
	}
	w.workerEpoch++
	return w.workerEpoch
}

func (w *onnxWorkerInstance) bumpModelLoadGen(modelID string) uint64 {
	if w == nil {
		return 0
	}
	w.workerEpoch++
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return 0
	}
	if w.modelLoadGen == nil {
		w.modelLoadGen = make(map[string]uint64)
	}
	w.modelLoadGen[trimmed]++
	return w.modelLoadGen[trimmed]
}

func (w *onnxWorkerInstance) markModelUncertain(modelID string) {
	trimmed := strings.TrimSpace(modelID)
	if w == nil || trimmed == "" {
		return
	}
	if w.uncertainModels == nil {
		w.uncertainModels = make(map[string]struct{})
	}
	w.uncertainModels[trimmed] = struct{}{}
}

func (w *onnxWorkerInstance) hasUncertainModels() bool {
	return w != nil && len(w.uncertainModels) > 0
}

func (w *onnxWorkerInstance) hasInFlightLocked() bool {
	if w == nil {
		return false
	}
	if w.inFlight > 0 {
		return true
	}
	for _, count := range w.pendingModels {
		if count > 0 {
			return true
		}
	}
	return false
}

func (w *onnxWorkerInstance) closeDrained() {
	if w == nil || w.drained == nil {
		return
	}
	w.drainedOnce.Do(func() {
		close(w.drained)
	})
}

func (w *onnxWorkerInstance) waitChan() chan struct{} {
	if w == nil {
		return nil
	}
	if w.exited != nil {
		return w.exited
	}
	return w.drained
}

type onnxArbiterBinding struct {
	arbiter *MemoryArbiter
	epoch   uint64
}

// ONNXAdapter manages the isolated loopback onnx_server.py worker with lazy
// start, idle reclamation, per-process Bearer auth, offline inference isolation,
// hardware acceleration hot-reload, and an authenticated loopback retrieval
// proxy for zero-modification Memory/Wiki fallback when oMLX is absent.
type ONNXAdapter struct {
	cfg                 ONNXConfig
	stateDir            string
	baseDir             string
	toolsDir            string
	modelsRoot          string
	extraPathDirs       []string
	idleTTL             time.Duration
	startupTimeout      time.Duration
	requestTimeout      time.Duration
	gracefulStopTimeout time.Duration
	client              *http.Client
	now                 func() time.Time

	extractOnce        sync.Once
	extractedModuleDir string
	extractErr         error

	// Lock hierarchy:
	//   launchMu -> mu (launchMu is a zero-value-safe context-cancellable gate)
	//   arbiterMu -> arbiter.mu
	// mu and arbiterMu are strictly disjoint and must never be nested in either
	// direction; arbiter methods are never invoked while holding mu. closed,
	// workersReaped, and arbiterBinding provide lock-free reads.
	launchMu      audioStartGate
	arbiterMu     sync.Mutex
	mu            sync.Mutex
	closed        atomic.Bool
	workersReaped atomic.Bool

	arbiter           *MemoryArbiter
	arbiterBindEpoch  uint64
	arbiterBinding    atomic.Pointer[onnxArbiterBinding]
	unregisterArbiter func()
	evictEpoch        uint64

	// Adapter-scoped lifecycle context canceled by Close to abort in-flight
	// worker startups promptly; lazily initialized if struct is zero-valued.
	closeCtx    context.Context
	closeCancel context.CancelFunc
	// workersDone is created on the first Close transition and closed once all
	// in-flight startups and worker stop operations tracked by stopWg finish.
	workersDone chan struct{}

	// Managed Python onnx_server.py child state.
	cmd             *exec.Cmd
	exited          chan struct{}
	serverURL       string
	serverToken     string
	activeProvider  string
	runningAccel    bool
	hasRunningAccel bool
	loadedModels    map[string]bool
	inFlight        int
	activeInst      *onnxWorkerInstance
	starting        map[*onnxWorkerInstance]struct{}
	draining        map[*onnxWorkerInstance]struct{}
	stopping        map[*onnxWorkerInstance]struct{}
	idleTimer       *time.Timer
	stopWg          sync.WaitGroup

	// Stable authenticated loopback proxy for LocalRetrievalClient (/v1/embeddings, /v1/rerank).
	proxyListener net.Listener
	proxyServer   *http.Server
	proxyURL      string
	proxyToken    string

	// Optional deterministic test synchronization hooks (nil in production).
	testBeforePublishStarting func()
	testBeforeReapComplete    func()
}

// NewONNXAdapter constructs an ONNXAdapter rooted under cfg.StateDirectory.
func NewONNXAdapter(cfg ONNXConfig) (*ONNXAdapter, error) {
	cleanState := strings.TrimSpace(cfg.StateDirectory)
	if cleanState != "" {
		cleanState = filepath.Clean(cleanState)
	}
	baseDir := strings.TrimSpace(cfg.BaseDirectory)
	if baseDir == "" && cleanState != "" {
		baseDir = filepath.Join(cleanState, "local-models", "models")
	} else if baseDir != "" {
		baseDir = filepath.Clean(baseDir)
	}
	toolsDir := strings.TrimSpace(cfg.ToolsDirectory)
	if toolsDir == "" && cleanState != "" {
		toolsDir = filepath.Join(cleanState, "local-models", "tools")
	} else if toolsDir != "" {
		toolsDir = filepath.Clean(toolsDir)
	}
	modelsRoot := ""
	if baseDir != "" {
		modelsRoot = filepath.Join(baseDir, "multimodal", ONNXEngineID)
	}

	idleTTL := cfg.IdleTTL
	if idleTTL <= 0 {
		idleTTL = DefaultONNXIdleTTL
	}
	startupTimeout := cfg.StartupTimeout
	if startupTimeout <= 0 {
		startupTimeout = DefaultONNXStartupTimeout
	}
	requestTimeout := cfg.RequestTimeout
	if requestTimeout <= 0 {
		requestTimeout = DefaultONNXRequestTimeout
	}
	gracefulStop := cfg.GracefulStopTimeout
	if gracefulStop <= 0 {
		gracefulStop = DefaultONNXGracefulStopTimeout
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	closeCtx, closeCancel := context.WithCancel(context.Background())

	adapter := &ONNXAdapter{
		cfg:                 cfg,
		stateDir:            cleanState,
		baseDir:             baseDir,
		toolsDir:            toolsDir,
		modelsRoot:          modelsRoot,
		extraPathDirs:       dedupeCleanDirs(append(slices.Clone(cfg.ExtraPathDirs), DefaultUserBinDirs()...)),
		idleTTL:             idleTTL,
		startupTimeout:      startupTimeout,
		requestTimeout:      requestTimeout,
		gracefulStopTimeout: gracefulStop,
		client:              wrapLoopbackHTTPClient(cfg.HTTPClient, requestTimeout),
		now:                 nowFn,
		closeCtx:            closeCtx,
		closeCancel:         closeCancel,
	}
	if cfg.Arbiter != nil {
		adapter.AttachArbiter(cfg.Arbiter)
	}
	return adapter, nil
}

// AttachArbiter registers ONNXAdapter as an evictable ResidentProvider on
// arbiter so MemoryArbiter accounts for ONNX worker RAM (including starting,
// active, draining, and stopping workers) and yields workers cleanly under
// unified-memory pressure. Passing nil detaches any previous registration once
// closing workers are reaped. Never acquires a.mu under a.arbiterMu.
func (a *ONNXAdapter) AttachArbiter(arbiter *MemoryArbiter) {
	if a == nil {
		return
	}
	a.arbiterMu.Lock()
	defer a.arbiterMu.Unlock()

	if a.closed.Load() {
		if arbiter == nil && a.workersReaped.Load() && a.unregisterArbiter != nil {
			a.unregisterArbiter()
			a.arbiter = nil
			a.unregisterArbiter = nil
			a.arbiterBindEpoch++
			a.arbiterBinding.Store(&onnxArbiterBinding{arbiter: nil, epoch: a.arbiterBindEpoch})
		}
		return
	}
	if a.arbiter == arbiter && (arbiter == nil || a.unregisterArbiter != nil) {
		return
	}
	oldUnregister := a.unregisterArbiter
	if arbiter == nil {
		if oldUnregister != nil {
			oldUnregister()
		}
		a.arbiter = nil
		a.unregisterArbiter = nil
		a.arbiterBindEpoch++
		a.arbiterBinding.Store(&onnxArbiterBinding{arbiter: nil, epoch: a.arbiterBindEpoch})
		return
	}
	// Register the replacement arbiter BEFORE unregistering the previous one so
	// stalling on the old arbiter's mutex while Close runs can never drop both
	// registrations before worker subprocesses finish being reaped.
	newUnregister := arbiter.RegisterResidentProvider(ONNXResidentProviderName, ResidentProvider{
		Modality:       ModalityONNX,
		SnapshotDetail: a.residentArbiterSnapshotDetail,
		Snapshot:       a.residentArbiterSnapshot,
		MemoryBytes:    a.residentArbiterMemoryBytes,
		ActiveModels:   a.residentArbiterActiveModels,
		Reconcile:      a.reconcileResidentHealth,
		Evict:          a.Evict,
	})
	// Only undo immediately if Close has already reaped all workers; if Close
	// is still reaping stopping workers, retain registration so detachArbiter()
	// runs after all child processes exit.
	if a.workersReaped.Load() {
		newUnregister()
		a.arbiter = nil
		a.unregisterArbiter = nil
		a.arbiterBindEpoch++
		a.arbiterBinding.Store(&onnxArbiterBinding{arbiter: nil, epoch: a.arbiterBindEpoch})
		if oldUnregister != nil {
			oldUnregister()
		}
		return
	}
	a.arbiter = arbiter
	a.unregisterArbiter = newUnregister
	a.arbiterBindEpoch++
	a.arbiterBinding.Store(&onnxArbiterBinding{arbiter: arbiter, epoch: a.arbiterBindEpoch})
	if oldUnregister != nil {
		oldUnregister()
	}
}

func (a *ONNXAdapter) currentArbiterBinding() (*MemoryArbiter, uint64) {
	if a == nil {
		return nil, 0
	}
	b := a.arbiterBinding.Load()
	if b == nil {
		return nil, 0
	}
	return b.arbiter, b.epoch
}

// Arbiter returns the MemoryArbiter currently attached to this ONNXAdapter
// without acquiring a.arbiterMu or a.mu.
func (a *ONNXAdapter) Arbiter() *MemoryArbiter {
	arb, _ := a.currentArbiterBinding()
	return arb
}

func (a *ONNXAdapter) detachArbiter() {
	if a == nil {
		return
	}
	a.arbiterMu.Lock()
	unregister := a.unregisterArbiter
	a.arbiter = nil
	a.unregisterArbiter = nil
	a.arbiterBindEpoch++
	a.arbiterBinding.Store(&onnxArbiterBinding{arbiter: nil, epoch: a.arbiterBindEpoch})
	a.arbiterMu.Unlock()
	if unregister != nil {
		unregister()
	}
}

func (a *ONNXAdapter) notifyArbiterResidentChanged() {
	if arb := a.Arbiter(); arb != nil {
		arb.NotifyResidentChanged()
	}
}

// ONNXBreakdownFromActiveModels derives a consistent retrieval/non-retrieval
// ONNXResidentMemoryBreakdown from a single snapshot generation's active model
// list and total resident bytes without performing a second lock read.
func ONNXBreakdownFromActiveModels(activeModels []string, reportedTotalBytes uint64) ONNXResidentMemoryBreakdown {
	var out ONNXResidentMemoryBreakdown
	if len(activeModels) == 0 && reportedTotalBytes == 0 {
		return out
	}
	seen := make(map[string]struct{}, len(activeModels))
	for _, raw := range activeModels {
		id := strings.TrimSpace(raw)
		if id == "" || id == ONNXEngineID {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		bytes := onnxModelEstimatedBytes(id)
		out.TotalBytes += bytes
		out.ActiveModels = append(out.ActiveModels, id)
		if isONNXRetrievalModelID(id) {
			out.RetrievalBytes += bytes
			out.RetrievalModels = append(out.RetrievalModels, id)
		} else {
			out.NonRetrievalBytes += bytes
			out.NonRetrievalModels = append(out.NonRetrievalModels, id)
		}
	}
	if reportedTotalBytes > out.TotalBytes {
		extra := reportedTotalBytes - out.TotalBytes
		out.TotalBytes = reportedTotalBytes
		out.NonRetrievalBytes += extra
	}
	slices.Sort(out.ActiveModels)
	slices.Sort(out.RetrievalModels)
	slices.Sort(out.NonRetrievalModels)
	return out
}

func onnxResidentGeneration(accelEnabled bool, evictEpoch uint64) string {
	return fmt.Sprintf("accel=%t:epoch=%d", accelEnabled, evictEpoch)
}

func (a *ONNXAdapter) residentArbiterSnapshotDetail() ResidentProviderSnapshot {
	if a == nil {
		return ResidentProviderSnapshot{}
	}
	a.mu.Lock()
	b, hasUntaggedWorker := a.residentMemoryBreakdownLocked()
	var reusableGen string
	var reusableModels []string
	var reusableBytes uint64
	collectReusable := func(inst *onnxWorkerInstance, countBytes bool) {
		if inst == nil || inst.stale || inst.stopping || inst.reaped {
			return
		}
		reusableGen = onnxResidentGeneration(inst.accelEnabled, a.evictEpoch)
		seen := make(map[string]struct{}, len(inst.loadedModels)+len(inst.pendingModels))
		for id, loaded := range inst.loadedModels {
			if loaded && strings.TrimSpace(id) != "" {
				seen[id] = struct{}{}
			}
		}
		for id, count := range inst.pendingModels {
			if count > 0 && strings.TrimSpace(id) != "" {
				seen[id] = struct{}{}
			}
		}
		for id := range seen {
			reusableModels = append(reusableModels, id)
			if countBytes {
				reusableBytes = saturatingAddUint64(reusableBytes, onnxModelEstimatedBytes(id))
			}
		}
		if countBytes && reusableBytes == 0 {
			if fallback := strings.TrimSpace(inst.lastRequestedModel); fallback != "" {
				reusableBytes = onnxModelEstimatedBytes(fallback)
			} else if inst.cmd != nil || inst.serverURL != "" || inst.inFlight > 0 {
				reusableBytes = onnxConservativeWorkerFloorBytes
			}
		}
	}
	if a.activeInst != nil && !a.activeInst.stale && !a.activeInst.stopping && !a.activeInst.reaped {
		collectReusable(a.activeInst, true)
	} else if a.cmd != nil && a.serverURL != "" && a.hasRunningAccel {
		reusableGen = onnxResidentGeneration(a.runningAccel, a.evictEpoch)
		for id, loaded := range a.loadedModels {
			if loaded && strings.TrimSpace(id) != "" {
				reusableModels = append(reusableModels, id)
				reusableBytes = saturatingAddUint64(reusableBytes, onnxModelEstimatedBytes(id))
			}
		}
		if reusableBytes == 0 {
			reusableBytes = onnxConservativeWorkerFloorBytes
		}
	} else {
		for inst := range a.starting {
			if inst != nil && !inst.stale && !inst.stopping && !inst.reaped {
				collectReusable(inst, false)
				break
			}
		}
	}
	a.mu.Unlock()
	slices.Sort(reusableModels)

	if b.TotalBytes > 0 {
		modelID := ONNXEngineID
		if len(b.ActiveModels) == 1 {
			modelID = b.ActiveModels[0]
		}
		return ResidentProviderSnapshot{
			ModelID:            modelID,
			Bytes:              b.TotalBytes,
			ReusableBytes:      min(reusableBytes, b.TotalBytes),
			Active:             true,
			ActiveModels:       b.ActiveModels,
			ReusableGeneration: reusableGen,
			ReusableModels:     reusableModels,
		}
	}
	if hasUntaggedWorker {
		return ResidentProviderSnapshot{
			ModelID:            ONNXEngineID,
			Bytes:              onnxConservativeWorkerFloorBytes,
			ReusableBytes:      min(reusableBytes, onnxConservativeWorkerFloorBytes),
			Active:             true,
			ReusableGeneration: reusableGen,
			ReusableModels:     reusableModels,
		}
	}
	return ResidentProviderSnapshot{}
}

func (a *ONNXAdapter) residentArbiterSnapshot() (modelID string, bytes uint64, activeModels []string) {
	detail := a.residentArbiterSnapshotDetail()
	return detail.ModelID, detail.Bytes, detail.ActiveModels
}

func (a *ONNXAdapter) residentArbiterMemoryBytes() (string, uint64) {
	modelID, bytes, _ := a.residentArbiterSnapshot()
	return modelID, bytes
}

func (a *ONNXAdapter) residentArbiterActiveModels() []string {
	_, _, models := a.residentArbiterSnapshot()
	return models
}

// Evict releases resident ONNX worker memory for MemoryArbiter pressure or
// exclusive multimodal leases. Starting workers are canceled and reaped; idle
// workers are stopped immediately; busy workers are detached to drain cleanly
// without aborting active requests while Evict waits on an exit barrier until
// all starting, draining, and stopping workers have exited and been reaped.
func (a *ONNXAdapter) Evict(ctx context.Context) error {
	if a == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}

	a.mu.Lock()
	if a.closed.Load() {
		workersDone := a.workersDone
		a.mu.Unlock()
		if workersDone == nil {
			return nil
		}
		select {
		case <-workersDone:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	a.evictEpoch++
	closeCtx, _ := a.ensureCloseContextLocked()

	var startingCancels []context.CancelFunc
	var startingToSignal []*onnxWorkerInstance
	for inst := range a.starting {
		if inst == nil {
			continue
		}
		inst.stopping = true
		if inst.cmd != nil {
			a.markStoppingLocked(inst)
			startingToSignal = append(startingToSignal, inst)
		}
		if inst.evictCancel != nil {
			startingCancels = append(startingCancels, inst.evictCancel)
		}
	}

	stopInst, legacyCmd, legacyExited := a.detachActiveServerLocked(true)

	waitChans := make([]chan struct{}, 0, len(a.starting)+len(a.draining)+len(a.stopping)+1)
	seenCh := make(map[chan struct{}]struct{})
	addWait := func(ch chan struct{}) {
		if ch == nil {
			return
		}
		if _, dup := seenCh[ch]; dup {
			return
		}
		seenCh[ch] = struct{}{}
		waitChans = append(waitChans, ch)
	}
	if stopInst != nil {
		addWait(stopInst.waitChan())
	} else if legacyExited != nil {
		addWait(legacyExited)
	}
	for inst := range a.starting {
		addWait(inst.waitChan())
	}
	for inst := range a.draining {
		addWait(inst.waitChan())
	}
	for inst := range a.stopping {
		addWait(inst.waitChan())
	}
	a.mu.Unlock()

	for _, cancel := range startingCancels {
		cancel()
	}
	for _, inst := range startingToSignal {
		if inst.cmd != nil {
			_ = process.Signal(inst.cmd, syscall.SIGTERM)
		}
	}

	var errs []error
	if stopInst != nil {
		stopErr := a.stopDetachedProcess(ctx, closeCtx, stopInst.cmd, stopInst.exited)
		a.finishStoppingWorker(stopInst)
		a.stopWg.Done()
		if stopErr != nil {
			errs = append(errs, stopErr)
		}
	} else if legacyCmd != nil {
		stopErr := a.stopDetachedProcess(ctx, closeCtx, legacyCmd, legacyExited)
		a.stopWg.Done()
		if stopErr != nil {
			errs = append(errs, stopErr)
		}
	}

	for _, ch := range waitChans {
		select {
		case <-ch:
			continue
		default:
		}
		select {
		case <-ch:
		case <-ctx.Done():
			errs = append(errs, fmt.Errorf("onnx worker still exiting or draining in-flight calls: %w", ctx.Err()))
			return errors.Join(errs...)
		}
	}
	a.notifyArbiterResidentChanged()
	return errors.Join(errs...)
}

func (a *ONNXAdapter) stopDetachedProcess(ctx, closeCtx context.Context, cmd *exec.Cmd, exited chan struct{}) error {
	stopCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	if closeCtx != nil {
		stopAfter := context.AfterFunc(closeCtx, cancel)
		defer stopAfter()
	}
	return a.stopProcess(stopCtx, cmd, exited)
}

func (a *ONNXAdapter) markStoppingLocked(inst *onnxWorkerInstance) {
	if inst == nil {
		return
	}
	inst.stopping = true
	if inst.reaped {
		delete(a.starting, inst)
		delete(a.draining, inst)
		delete(a.stopping, inst)
		return
	}
	if a.stopping == nil {
		a.stopping = make(map[*onnxWorkerInstance]struct{})
	}
	a.stopping[inst] = struct{}{}
}

func (a *ONNXAdapter) finishStoppingWorker(inst *onnxWorkerInstance) {
	if inst == nil {
		return
	}
	// When inst has a live OS process reaper goroutine (inst.exited != nil),
	// keep inst in a.stopping until exited closes so stopping-worker memory
	// accounting remains active until the OS process is actually reaped.
	if inst.exited != nil {
		select {
		case <-inst.exited:
		default:
			return
		}
	}
	a.mu.Lock()
	delete(a.starting, inst)
	delete(a.draining, inst)
	delete(a.stopping, inst)
	a.mu.Unlock()
	inst.closeDrained()
	a.notifyArbiterResidentChanged()
}

// Installed reports whether the managed onnx-runtime Python environment (or an
// explicit test PythonPath override) is present and ready.
func (a *ONNXAdapter) Installed() bool {
	if a == nil {
		return false
	}
	_, ok := a.resolveVenvPython()
	return ok
}

// Running reports whether the managed onnx_server.py child process is currently alive.
func (a *ONNXAdapter) Running() bool {
	if a == nil {
		return false
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.cmd != nil && a.serverURL != ""
}

// ModelInstalled verifies that local weights for modelID exist on disk, contain
// no symlinks or leftover .part files, pass manifest validation when present,
// and contain at least one non-empty weight file.
func (a *ONNXAdapter) ModelInstalled(modelID string) bool {
	if a == nil || a.modelsRoot == "" {
		return false
	}
	dirName := onnxModelDirName(modelID)
	if dirName == "" {
		return false
	}
	candidate := filepath.Join(a.modelsRoot, dirName)
	if !verifyLocalModelWeightsDir(a.baseDir, candidate) {
		return false
	}
	if modelID == ONNXModelOCRID {
		// Enforce 1:1 parity with Python's v2 composite manifest verification
		// (_probe_managed_model / _manifest_covers_artifacts): managed multi-repo
		// models require a valid v2 .complete.json covering both det and rec
		// repos with exact revision, required files, non-zero sizes, summary
		// counts/bytes, and verified SHA-256 digests on small/config files.
		if !verifyCompositeManifest(a.baseDir, candidate, []expectedCompositeArtifact{
			{
				RepoID:   "PaddlePaddle/PP-OCRv6_medium_det_onnx",
				Subdir:   "det",
				Revision: "main",
				Files:    []string{"inference.onnx", "inference.yml"},
			},
			{
				RepoID:   "PaddlePaddle/PP-OCRv6_medium_rec_onnx",
				Subdir:   "rec",
				Revision: "main",
				Files:    []string{"inference.onnx", "inference.yml"},
			},
		}) {
			return false
		}
		// Composite PP-OCRv6 pack must have both det and rec ONNX weights + configs.
		for _, rel := range []string{
			filepath.Join("det", "inference.onnx"),
			filepath.Join("det", "inference.yml"),
			filepath.Join("rec", "inference.onnx"),
			filepath.Join("rec", "inference.yml"),
		} {
			full := filepath.Join(candidate, rel)
			if ensureNoSymlinkPath(a.baseDir, full) != nil {
				return false
			}
			info, err := os.Lstat(full)
			if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Size() <= 0 {
				return false
			}
		}
	}
	return true
}

const maxInlineSHA256VerifyBytes int64 = 4 << 20 // 4 MiB: verifies configs/vocabs/small fixtures without re-hashing multi-hundred-MB weights on every Status()

type expectedCompositeArtifact struct {
	RepoID   string
	Subdir   string
	Revision string
	Files    []string
}

func isValidSHA256Hex(raw string) bool {
	s := strings.TrimSpace(raw)
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		isHex := (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
		if !isHex {
			return false
		}
	}
	return true
}

func fileMatchesSHA256Hex(path, expectedHex string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer func() { _ = f.Close() }()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return false
	}
	actual := hex.EncodeToString(h.Sum(nil))
	return strings.EqualFold(actual, strings.TrimSpace(expectedHex))
}

// verifyCompositeManifest enforces that a multi-repo model directory has a
// valid v2 .complete.json manifest whose artifacts array covers every expected
// (repo_id, subdir, revision, required files) component with non-empty verified
// sizes, exact summary counters/totals when present, and real SHA-256 digest
// verification for files up to maxInlineSHA256VerifyBytes (matching
// packages/localmodels-multimodal/models.py:_manifest_covers_artifacts).
func verifyCompositeManifest(baseDir, candidateDir string, expected []expectedCompositeArtifact) bool {
	if len(expected) == 0 {
		return true
	}
	cleanCandidate := filepath.Clean(candidateDir)
	manifestPath := filepath.Join(cleanCandidate, ".complete.json")
	mInfo, mErr := os.Lstat(manifestPath)
	if mErr != nil {
		return false
	}
	if ensureNoSymlinkPath(baseDir, manifestPath) != nil || mInfo.Mode()&os.ModeSymlink != 0 || !mInfo.Mode().IsRegular() || mInfo.Size() <= 0 || mInfo.Size() > 256<<10 {
		return false
	}
	raw, err := os.ReadFile(manifestPath)
	if err != nil || len(raw) == 0 || len(raw) > 256<<10 {
		return false
	}
	var manifest struct {
		SchemaVersion int    `json:"schema_version"`
		FileCount     *int   `json:"file_count"`
		BytesTotal    *int64 `json:"bytes_total"`
		TotalBytes    *int64 `json:"total_bytes"`
		Artifacts     []struct {
			RepoID     string `json:"repo_id"`
			Subdir     string `json:"subdir"`
			Revision   string `json:"revision"`
			FileCount  *int   `json:"file_count"`
			BytesTotal *int64 `json:"bytes_total"`
			TotalBytes *int64 `json:"total_bytes"`
			Files      []struct {
				Path   string `json:"path"`
				Size   *int64 `json:"size"`
				SHA256 string `json:"sha256"`
			} `json:"files"`
		} `json:"artifacts"`
	}
	if json.Unmarshal(raw, &manifest) != nil {
		return false
	}
	if manifest.SchemaVersion != 2 || len(manifest.Artifacts) != len(expected) {
		return false
	}
	type artKey struct {
		repoID string
		subdir string
	}
	expectedByKey := make(map[artKey]expectedCompositeArtifact, len(expected))
	for _, exp := range expected {
		expectedByKey[artKey{repoID: exp.RepoID, subdir: exp.Subdir}] = exp
	}
	found := make(map[artKey]bool, len(manifest.Artifacts))
	totalListedFiles := 0
	var totalListedBytes int64
	for _, art := range manifest.Artifacts {
		repo := strings.TrimSpace(art.RepoID)
		sub := strings.TrimSpace(art.Subdir)
		rev := strings.TrimSpace(art.Revision)
		if repo == "" || rev == "" || len(art.Files) == 0 {
			return false
		}
		if sub != "" && !isSafeRelModelPath(sub) {
			return false
		}
		k := artKey{repoID: repo, subdir: sub}
		exp, ok := expectedByKey[k]
		if !ok || found[k] {
			return false
		}
		expRev := strings.TrimSpace(exp.Revision)
		if expRev == "" {
			expRev = "main"
		}
		if rev != expRev {
			return false
		}
		hasWeight := false
		listedPaths := make(map[string]bool, len(art.Files))
		var artifactBytes int64
		for _, f := range art.Files {
			relPath := strings.TrimSpace(f.Path)
			if !isSafeRelModelPath(relPath) {
				return false
			}
			lowerRel := strings.ToLower(relPath)
			if strings.HasSuffix(lowerRel, ".part") || strings.HasSuffix(lowerRel, ".part.meta.json") {
				return false
			}
			if listedPaths[relPath] {
				return false
			}
			if f.Size == nil || *f.Size <= 0 {
				return false
			}
			if !isValidSHA256Hex(f.SHA256) {
				return false
			}
			full := filepath.Join(cleanCandidate, filepath.FromSlash(relPath))
			if sub != "" {
				full = filepath.Join(cleanCandidate, filepath.FromSlash(sub), filepath.FromSlash(relPath))
			}
			if ensureNoSymlinkPath(cleanCandidate, full) != nil {
				return false
			}
			fInfo, fErr := os.Lstat(full)
			if fErr != nil || fInfo.Mode()&os.ModeSymlink != 0 || !fInfo.Mode().IsRegular() || fInfo.Size() <= 0 {
				return false
			}
			if fInfo.Size() != *f.Size {
				return false
			}
			if fInfo.Size() <= maxInlineSHA256VerifyBytes && !fileMatchesSHA256Hex(full, f.SHA256) {
				return false
			}
			ext := strings.ToLower(filepath.Ext(relPath))
			if ext == ".onnx" || ext == ".ort" || ext == ".safetensors" || ext == ".gguf" || ext == ".bin" {
				hasWeight = true
			}
			artifactBytes += *f.Size
			listedPaths[relPath] = true
		}
		if !hasWeight {
			return false
		}
		if art.FileCount != nil && *art.FileCount != len(art.Files) {
			return false
		}
		if art.BytesTotal != nil && *art.BytesTotal != artifactBytes {
			return false
		}
		if art.TotalBytes != nil && *art.TotalBytes != artifactBytes {
			return false
		}
		for _, reqFile := range exp.Files {
			reqClean := strings.TrimSpace(reqFile)
			if reqClean != "" && !listedPaths[reqClean] {
				return false
			}
		}
		totalListedFiles += len(art.Files)
		totalListedBytes += artifactBytes
		found[k] = true
	}
	if manifest.FileCount != nil && *manifest.FileCount != totalListedFiles {
		return false
	}
	if manifest.BytesTotal != nil && *manifest.BytesTotal != totalListedBytes {
		return false
	}
	if manifest.TotalBytes != nil && *manifest.TotalBytes != totalListedBytes {
		return false
	}
	for _, exp := range expected {
		if !found[artKey{repoID: exp.RepoID, subdir: exp.Subdir}] {
			return false
		}
	}
	return true
}

func onnxModelDirName(modelID string) string {
	switch strings.TrimSpace(modelID) {
	case ONNXModelEmbeddingID:
		return onnxModelEmbeddingDirName
	case ONNXModelRerankerID:
		return onnxModelRerankerDirName
	case ONNXModelOCRID:
		return onnxModelOCRDirName
	default:
		return ""
	}
}

// ONNXResidentMemoryBreakdown captures total, retrieval-only, and non-retrieval
// estimated ONNX worker resident memory atomically under a single adapter lock.
type ONNXResidentMemoryBreakdown struct {
	TotalBytes         uint64
	ActiveModels       []string
	RetrievalBytes     uint64
	RetrievalModels    []string
	NonRetrievalBytes  uint64
	NonRetrievalModels []string
}

func isONNXRetrievalModelID(modelID string) bool {
	return modelID == ONNXModelEmbeddingID || modelID == ONNXModelRerankerID
}

func onnxModelEstimatedBytes(modelID string) uint64 {
	switch modelID {
	case ONNXModelEmbeddingID:
		return 750_000_000
	case ONNXModelRerankerID:
		return 645_864_371
	case ONNXModelOCRID:
		return 512 << 20
	default:
		return 256 << 20
	}
}

// ResidentMemoryBreakdown returns an atomic single-lock split of active,
// starting, draining, and stopping ONNX worker memory across retrieval
// (embedding/reranker) and non-retrieval (OCR) models. Never spawns Python or
// drops stopping worker accounting before the process is reaped.
func (a *ONNXAdapter) ResidentMemoryBreakdown() ONNXResidentMemoryBreakdown {
	if a == nil {
		return ONNXResidentMemoryBreakdown{}
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	b, _ := a.residentMemoryBreakdownLocked()
	return b
}

func (a *ONNXAdapter) residentMemoryBreakdownLocked() (ONNXResidentMemoryBreakdown, bool) {
	var out ONNXResidentMemoryBreakdown
	hasUntaggedWorker := false
	seenActive := make(map[string]struct{})
	seenRetrieval := make(map[string]struct{})
	seenNonRetrieval := make(map[string]struct{})
	seenInst := make(map[*onnxWorkerInstance]struct{})

	addModel := func(modelID string) {
		bytes := onnxModelEstimatedBytes(modelID)
		out.TotalBytes += bytes
		if _, ok := seenActive[modelID]; !ok {
			seenActive[modelID] = struct{}{}
			out.ActiveModels = append(out.ActiveModels, modelID)
		}
		if isONNXRetrievalModelID(modelID) {
			out.RetrievalBytes += bytes
			if _, ok := seenRetrieval[modelID]; !ok {
				seenRetrieval[modelID] = struct{}{}
				out.RetrievalModels = append(out.RetrievalModels, modelID)
			}
		} else {
			out.NonRetrievalBytes += bytes
			if _, ok := seenNonRetrieval[modelID]; !ok {
				seenNonRetrieval[modelID] = struct{}{}
				out.NonRetrievalModels = append(out.NonRetrievalModels, modelID)
			}
		}
	}

	addWorker := func(inst *onnxWorkerInstance) {
		if inst == nil {
			return
		}
		if _, dup := seenInst[inst]; dup {
			return
		}
		seenInst[inst] = struct{}{}
		perWorker := make(map[string]struct{}, len(inst.loadedModels)+len(inst.pendingModels))
		for modelID, loaded := range inst.loadedModels {
			if loaded && strings.TrimSpace(modelID) != "" {
				perWorker[modelID] = struct{}{}
			}
		}
		for modelID, count := range inst.pendingModels {
			if count > 0 && strings.TrimSpace(modelID) != "" {
				perWorker[modelID] = struct{}{}
			}
		}
		if len(perWorker) == 0 {
			if fallback := strings.TrimSpace(inst.lastRequestedModel); fallback != "" {
				perWorker[fallback] = struct{}{}
			} else if inst.cmd != nil || inst.serverURL != "" || inst.inFlight > 0 || inst.stopping {
				hasUntaggedWorker = true
			}
		}
		for modelID := range perWorker {
			addModel(modelID)
		}
	}

	if a.activeInst != nil {
		addWorker(a.activeInst)
	} else if a.cmd != nil && a.serverURL != "" {
		added := false
		for modelID, loaded := range a.loadedModels {
			if loaded && strings.TrimSpace(modelID) != "" {
				addModel(modelID)
				added = true
			}
		}
		if !added {
			hasUntaggedWorker = true
		}
	}
	for inst := range a.starting {
		addWorker(inst)
	}
	for inst := range a.draining {
		addWorker(inst)
	}
	for inst := range a.stopping {
		addWorker(inst)
	}
	slices.Sort(out.ActiveModels)
	slices.Sort(out.RetrievalModels)
	slices.Sort(out.NonRetrievalModels)
	return out, hasUntaggedWorker
}

// ResidentMemory returns the real estimated resident RAM used by currently
// loaded ONNX models when the loopback onnx_server.py worker is alive, or 0
// when unloaded/idle. Never spawns Python or fakes non-zero numbers.
func (a *ONNXAdapter) ResidentMemory() (uint64, []string) {
	b := a.ResidentMemoryBreakdown()
	if len(b.ActiveModels) == 0 {
		return 0, nil
	}
	return b.TotalBytes, b.ActiveModels
}

// RetrievalResidentMemory returns estimated resident RAM held specifically by
// currently loaded ONNX retrieval models (embedding and reranker), or 0 when
// unloaded/idle.
func (a *ONNXAdapter) RetrievalResidentMemory() (uint64, []string) {
	b := a.ResidentMemoryBreakdown()
	if len(b.RetrievalModels) == 0 {
		return 0, nil
	}
	return b.RetrievalBytes, b.RetrievalModels
}

// Status returns a live summary of ONNX Runtime, installed models, active EP,
// and retrieval proxy availability without spawning Python.
func (a *ONNXAdapter) Status() ONNXStatus {
	if a == nil {
		return ONNXStatus{
			Installed:   false,
			InstallHint: ONNXInstallHint,
		}
	}
	installed := a.Installed()
	ocrOK := a.ModelInstalled(ONNXModelOCRID)
	embOK := a.ModelInstalled(ONNXModelEmbeddingID)
	rerankOK := a.ModelInstalled(ONNXModelRerankerID)
	accel := GetHardwareAccel(a.stateDir)

	a.mu.Lock()
	running := a.cmd != nil && a.serverURL != ""
	provider := a.activeProvider
	proxyURL := a.proxyURL
	a.mu.Unlock()

	st := ONNXStatus{
		Installed:            installed,
		Running:              running,
		ActiveProvider:       provider,
		HardwareAccelEnabled: accel.Enabled,
		OCRInstalled:         ocrOK,
		EmbeddingInstalled:   embOK,
		RerankInstalled:      rerankOK,
		RetrievalProxyURL:    proxyURL,
	}
	if !installed {
		st.InstallHint = ONNXInstallHint
	}
	if ocrOK {
		st.OCRModel = ONNXModelOCRID
	}
	if embOK {
		st.EmbeddingModel = ONNXModelEmbeddingID
	}
	if rerankOK {
		st.RerankModel = ONNXModelRerankerID
	}
	return st
}

// StartRetrievalProxy starts the stable loopback HTTP proxy serving
// /v1/embeddings and /v1/rerank with Bearer token auth, lazily starting and
// idle-reclaiming onnx_server.py behind the scenes. Safe to call multiple times.
func (a *ONNXAdapter) StartRetrievalProxy() (baseURL, token string, err error) {
	if a == nil {
		return "", "", errors.New("onnx adapter is nil")
	}
	a.mu.Lock()
	if a.closed.Load() {
		a.mu.Unlock()
		return "", "", errors.New("onnx adapter is closed")
	}
	if a.proxyListener != nil && a.proxyURL != "" && a.proxyToken != "" {
		u, tok := a.proxyURL, a.proxyToken
		a.mu.Unlock()
		return u, tok, nil
	}
	a.mu.Unlock()

	tok, err := randomONNXToken(32)
	if err != nil {
		return "", "", fmt.Errorf("generate onnx retrieval proxy token: %w", err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", "", fmt.Errorf("listen onnx retrieval proxy: %w", err)
	}
	url := "http://" + ln.Addr().String()
	srv := &http.Server{
		Handler:           a.retrievalProxyHandler(tok),
		ReadHeaderTimeout: 10 * time.Second,
	}

	a.mu.Lock()
	if a.closed.Load() {
		a.mu.Unlock()
		_ = ln.Close()
		return "", "", errors.New("onnx adapter is closed")
	}
	if a.proxyListener != nil && a.proxyURL != "" && a.proxyToken != "" {
		u, existingTok := a.proxyURL, a.proxyToken
		a.mu.Unlock()
		_ = ln.Close()
		return u, existingTok, nil
	}
	a.proxyListener = ln
	a.proxyServer = srv
	a.proxyURL = url
	a.proxyToken = tok
	a.mu.Unlock()

	go func() {
		if serveErr := srv.Serve(ln); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			slog.Warn("onnx_adapter.retrieval_proxy_stopped", "error", serveErr)
		}
	}()
	return url, tok, nil
}

// RetrievalProxyCredentials returns the live retrieval proxy loopback URL and
// Bearer token if started, or empty strings otherwise.
func (a *ONNXAdapter) RetrievalProxyCredentials() (baseURL, token string) {
	if a == nil {
		return "", ""
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.proxyURL, a.proxyToken
}

// ReloadHardwareAccel notifies the adapter that hardware_accel.json changed.
// If onnx_server.py is currently running with a different acceleration setting,
// an idle server is stopped immediately while a server with in-flight requests
// is detached to drain cleanly and exit once its active calls finish.
func (a *ONNXAdapter) ReloadHardwareAccel(enabled bool) {
	if a == nil || a.isClosed() {
		return
	}
	releaseLaunch, err := a.launchMu.acquire(context.Background())
	if err != nil {
		return
	}
	defer releaseLaunch()

	a.mu.Lock()
	if a.closed.Load() || a.cmd == nil || (a.hasRunningAccel && a.runningAccel == enabled) {
		a.mu.Unlock()
		return
	}
	stopInst, legacyCmd, legacyExited := a.detachActiveServerLocked(true)
	a.mu.Unlock()

	if stopInst != nil {
		defer a.stopWg.Done()
		_ = a.stopProcess(context.Background(), stopInst.cmd, stopInst.exited)
		a.finishStoppingWorker(stopInst)
		return
	}
	if legacyCmd != nil {
		defer a.stopWg.Done()
		_ = a.stopProcess(context.Background(), legacyCmd, legacyExited)
	}
}

// OCR validates image bytes, ensures local PP-OCRv6 weights and onnx-runtime
// are installed (refusing with zero outbound traffic when missing), lazily
// starts onnx_server.py, and returns recognized lines, confidence, latency,
// and active ONNX execution provider.
func (a *ONNXAdapter) OCR(ctx context.Context, req OCRRequest) (OCRResult, error) {
	if a == nil {
		return OCRResult{}, errors.New("onnx adapter is nil")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if a.isClosed() {
		return OCRResult{}, errors.New("onnx adapter is closed")
	}
	if len(req.ImageBytes) == 0 {
		return OCRResult{}, fmt.Errorf("%w: image payload is empty", ErrInvalidOCRRequest)
	}
	if len(req.ImageBytes) > MaxOCRImageBytes {
		return OCRResult{}, fmt.Errorf("%w: image exceeds %d byte limit", ErrOCRPayloadTooLarge, MaxOCRImageBytes)
	}
	detectedMime, ok := detectOCRImageMimeType(req.ImageBytes)
	if !ok {
		return OCRResult{}, fmt.Errorf("%w: image must be PNG, JPEG, WebP, BMP, or TIFF", ErrInvalidOCRRequest)
	}
	if reqModel := strings.TrimSpace(req.Model); reqModel != "" && reqModel != ONNXModelOCRID {
		return OCRResult{}, fmt.Errorf("%w: unsupported local OCR model %q (supported: %s)", ErrInvalidOCRRequest, reqModel, ONNXModelOCRID)
	}
	if !a.Installed() {
		if airgap.Enabled() {
			airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, networkactivity.SourceModel, "ocr_engine_install", "pypi.org")
			return OCRResult{}, fmt.Errorf("%w: local ONNX Runtime engine is not installed locally", ErrONNXAirgapBlocked)
		}
		return OCRResult{}, fmt.Errorf("%w: %s", ErrONNXNotInstalled, ONNXInstallHint)
	}
	if !a.ModelInstalled(ONNXModelOCRID) {
		if airgap.Enabled() {
			airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, networkactivity.SourceModel, "ocr_inference_weight_fetch", "huggingface.co")
			return OCRResult{}, fmt.Errorf("%w: local PP-OCRv6 weights are not installed locally", ErrONNXAirgapBlocked)
		}
		return OCRResult{}, fmt.Errorf("%w: download %s in Settings > Models > Local model first", ErrONNXModelNotInstalled, ONNXModelOCRID)
	}

	baseURL, token, inst, finishCall, err := a.acquireServerForModel(ctx, ONNXModelOCRID)
	if err != nil {
		return OCRResult{}, err
	}
	dispatched := false
	succeeded := false
	completeHTTP := false
	defer func() { finishCall(dispatched && !succeeded, completeHTTP) }()

	callCtx, cancel := context.WithTimeout(ctx, a.requestTimeout)
	defer cancel()

	var httpReq *http.Request
	if strings.TrimSpace(req.Model) != "" {
		payload, encErr := json.Marshal(map[string]any{
			"image_base64": base64.StdEncoding.EncodeToString(req.ImageBytes),
			"mime_type":    detectedMime,
			"model":        strings.TrimSpace(req.Model),
		})
		if encErr != nil {
			return OCRResult{}, fmt.Errorf("%w: encode OCR payload: %w", ErrONNXServerFailed, encErr)
		}
		httpReq, err = http.NewRequestWithContext(callCtx, http.MethodPost, baseURL+"/v1/ocr", bytes.NewReader(payload))
		if err != nil {
			return OCRResult{}, fmt.Errorf("%w: build OCR request: %w", ErrONNXServerFailed, err)
		}
		httpReq.Header.Set("Content-Type", "application/json")
	} else {
		httpReq, err = http.NewRequestWithContext(callCtx, http.MethodPost, baseURL+"/v1/ocr", bytes.NewReader(req.ImageBytes))
		if err != nil {
			return OCRResult{}, fmt.Errorf("%w: build OCR request: %w", ErrONNXServerFailed, err)
		}
		httpReq.Header.Set("Content-Type", detectedMime)
	}
	httpReq.Header.Set("Authorization", "Bearer "+token)
	if ctxErr := callCtx.Err(); ctxErr != nil {
		return OCRResult{}, fmt.Errorf("%w: OCR request failed: %w", ErrONNXServerFailed, ctxErr)
	}
	a.markModelDispatched(inst, ONNXModelOCRID)
	dispatched = true

	resp, err := a.client.Do(httpReq)
	if err != nil {
		return OCRResult{}, fmt.Errorf("%w: OCR request failed: %w", ErrONNXServerFailed, err)
	}
	rawBody, readErr := io.ReadAll(io.LimitReader(resp.Body, MaxONNXResponseBytes+1))
	_ = resp.Body.Close()
	if readErr != nil {
		return OCRResult{}, fmt.Errorf("%w: read OCR response: %w", ErrONNXServerFailed, readErr)
	}
	if len(rawBody) > MaxONNXResponseBytes {
		return OCRResult{}, fmt.Errorf("%w: OCR response exceeded size limit", ErrONNXServerFailed)
	}
	if callCtx.Err() == nil {
		completeHTTP = true
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := extractONNXErrorMessage(rawBody)
		if resp.StatusCode == http.StatusRequestEntityTooLarge {
			return OCRResult{}, fmt.Errorf("%w: %s", ErrOCRPayloadTooLarge, msg)
		}
		if resp.StatusCode == http.StatusBadRequest {
			return OCRResult{}, fmt.Errorf("%w: %s", ErrInvalidOCRRequest, msg)
		}
		return OCRResult{}, fmt.Errorf("%w: HTTP %d: %s", ErrONNXServerFailed, resp.StatusCode, msg)
	}

	var result OCRResult
	if err := json.Unmarshal(rawBody, &result); err != nil {
		return OCRResult{}, fmt.Errorf("%w: decode OCR response: %w", ErrONNXServerFailed, err)
	}
	if result.Lines == nil {
		result.Lines = []OCRLine{}
	}
	a.recordModelLoaded(inst, ONNXModelOCRID, result.Provider)
	succeeded = true
	return result, nil
}

// Close shuts down the retrieval proxy, cancels any in-flight worker startups,
// and terminates and reaps all starting, active, draining, and stopping
// onnx_server.py child processes and process groups cleanly. ResidentProvider
// registration on MemoryArbiter is retained until all child processes have
// exited and been reaped, while new requests are blocked immediately.
func (a *ONNXAdapter) Close(ctx context.Context) error {
	if a == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	type processRef struct {
		inst   *onnxWorkerInstance
		cmd    *exec.Cmd
		exited chan struct{}
	}
	var (
		firstClose    bool
		proxySrv      *http.Server
		toStop        []processRef
		startingRefs  []processRef
		stoppingRefs  []processRef
		stoppingExits []chan struct{}
		workersDone   chan struct{}
	)

	seenExit := make(map[chan struct{}]struct{})
	addExit := func(ch chan struct{}) {
		if ch == nil {
			return
		}
		if _, dup := seenExit[ch]; dup {
			return
		}
		seenExit[ch] = struct{}{}
		stoppingExits = append(stoppingExits, ch)
	}

	a.mu.Lock()
	firstClose = !a.closed.Load()
	a.closed.Store(true)
	_, closeCancel := a.ensureCloseContextLocked()
	closeCancel()
	if a.workersDone == nil {
		a.workersDone = make(chan struct{})
		if !firstClose {
			// Struct had closed set directly without going through Close;
			// wait on any pre-existing stopWg entries once before detaching.
			wd := a.workersDone
			go func() {
				a.stopWg.Wait()
				a.workersReaped.Store(true)
				a.detachArbiter()
				close(wd)
			}()
		}
	}
	workersDone = a.workersDone
	if firstClose {
		proxySrv = a.proxyServer
		a.proxyServer = nil
		a.proxyListener = nil
		a.proxyURL = ""
		a.proxyToken = ""
		if proxySrv != nil {
			a.stopWg.Add(1)
		}
		if a.activeInst != nil {
			if !a.activeInst.stopping {
				a.markStoppingLocked(a.activeInst)
				toStop = append(toStop, processRef{inst: a.activeInst, cmd: a.activeInst.cmd, exited: a.activeInst.exited})
			}
			addExit(a.activeInst.exited)
		} else if a.cmd != nil {
			toStop = append(toStop, processRef{cmd: a.cmd, exited: a.exited})
			addExit(a.exited)
		}
		a.clearServerLocked()
		for inst := range a.draining {
			if inst != nil && !inst.stopping {
				a.markStoppingLocked(inst)
				toStop = append(toStop, processRef{inst: inst, cmd: inst.cmd, exited: inst.exited})
			}
			if inst != nil {
				addExit(inst.exited)
			}
		}
		a.draining = nil
		for inst := range a.starting {
			if inst != nil {
				a.markStoppingLocked(inst)
				if inst.evictCancel != nil {
					inst.evictCancel()
				}
				startingRefs = append(startingRefs, processRef{inst: inst, cmd: inst.cmd, exited: inst.exited})
				addExit(inst.exited)
			}
		}
		a.starting = nil
		for inst := range a.stopping {
			if inst != nil {
				addExit(inst.exited)
				if inst.cmd != nil {
					stoppingRefs = append(stoppingRefs, processRef{inst: inst, cmd: inst.cmd, exited: inst.exited})
				}
			}
		}
		if len(toStop) > 0 {
			a.stopWg.Add(len(toStop))
		}
	}
	a.mu.Unlock()

	if !firstClose {
		if err := ctx.Err(); err != nil {
			return err
		}
		select {
		case <-workersDone:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}

	allRefs := make([]processRef, 0, len(toStop)+len(startingRefs)+len(stoppingRefs))
	allRefs = append(allRefs, toStop...)
	allRefs = append(allRefs, startingRefs...)
	allRefs = append(allRefs, stoppingRefs...)

	// Signal every active, draining, starting, and stopping worker immediately
	// before waiting or shutting down the proxy so termination is triggered
	// even if ctx is already canceled.
	for _, ref := range allRefs {
		if ref.cmd != nil {
			_ = process.Signal(ref.cmd, syscall.SIGTERM)
		}
	}

	stopErrCh := make(chan error, len(toStop))
	for _, ref := range toStop {
		go func(r processRef) {
			defer a.stopWg.Done()
			if err := a.stopProcessWithSignal(context.Background(), r.cmd, r.exited, false); err != nil {
				stopErrCh <- err
			}
			a.finishStoppingWorker(r.inst)
		}(ref)
	}

	killRemaining := func() {
		for _, ref := range allRefs {
			if ref.cmd != nil {
				_ = process.Signal(ref.cmd, syscall.SIGKILL)
			}
		}
		var lateCmds []*exec.Cmd
		a.mu.Lock()
		for inst := range a.starting {
			if inst != nil && inst.cmd != nil {
				lateCmds = append(lateCmds, inst.cmd)
			}
		}
		for inst := range a.draining {
			if inst != nil && inst.cmd != nil {
				lateCmds = append(lateCmds, inst.cmd)
			}
		}
		for inst := range a.stopping {
			if inst != nil && inst.cmd != nil {
				lateCmds = append(lateCmds, inst.cmd)
			}
		}
		a.mu.Unlock()
		for _, c := range lateCmds {
			_ = process.Signal(c, syscall.SIGKILL)
		}
	}

	go func() {
		a.stopWg.Wait()
		for _, ch := range stoppingExits {
			<-ch
		}
		for {
			var pending []chan struct{}
			collectOpen := func(m map[*onnxWorkerInstance]struct{}) {
				for inst := range m {
					if inst == nil || inst.exited == nil {
						delete(m, inst)
						continue
					}
					select {
					case <-inst.exited:
						delete(m, inst)
					default:
						pending = append(pending, inst.exited)
					}
				}
			}
			a.mu.Lock()
			collectOpen(a.starting)
			collectOpen(a.draining)
			collectOpen(a.stopping)
			a.mu.Unlock()
			if len(pending) == 0 {
				break
			}
			for _, ch := range pending {
				<-ch
			}
		}
		a.workersReaped.Store(true)
		a.detachArbiter()
		close(workersDone)
	}()

	var errs []error
	if proxySrv != nil {
		func() {
			defer a.stopWg.Done()
			if err := proxySrv.Shutdown(ctx); err != nil && !errors.Is(err, http.ErrServerClosed) {
				_ = proxySrv.Close()
				errs = append(errs, err)
			}
		}()
	}

	hasErr := func(target error) bool {
		return slices.ContainsFunc(errs, func(e error) bool {
			return errors.Is(e, target)
		})
	}

	if err := ctx.Err(); err != nil {
		killRemaining()
		if !hasErr(err) {
			errs = append(errs, err)
		}
		return errors.Join(errs...)
	}

	select {
	case <-workersDone:
		close(stopErrCh)
		for err := range stopErrCh {
			errs = append(errs, err)
		}
	case <-ctx.Done():
		killRemaining()
		if err := ctx.Err(); err != nil && !hasErr(err) {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func (a *ONNXAdapter) ensureCloseContextLocked() (context.Context, context.CancelFunc) {
	if a.closeCtx == nil {
		a.closeCtx, a.closeCancel = context.WithCancel(context.Background())
		if a.closed.Load() {
			a.closeCancel()
		}
	}
	return a.closeCtx, a.closeCancel
}

func (a *ONNXAdapter) isClosed() bool {
	return a.closed.Load()
}

func (a *ONNXAdapter) effectiveGracefulStopTimeout() time.Duration {
	if a.gracefulStopTimeout > 0 {
		return a.gracefulStopTimeout
	}
	return DefaultONNXGracefulStopTimeout
}

func (a *ONNXAdapter) effectiveStartupTimeout() time.Duration {
	if a.startupTimeout > 0 {
		return a.startupTimeout
	}
	return DefaultONNXStartupTimeout
}

func (a *ONNXAdapter) retrievalProxyHandler(expectedToken string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", a.handleProxyHealth)
	mux.HandleFunc("/v1/embeddings", a.handleProxyRetrieval("/v1/embeddings", ONNXModelEmbeddingID))
	mux.HandleFunc("/v1/rerank", a.handleProxyRetrieval("/v1/rerank", ONNXModelRerankerID))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != "" && !isLoopbackHostHeader(r.Host) {
			writeONNXProxyError(w, http.StatusForbidden, "FORBIDDEN_HOST", "ONNX retrieval proxy accepts loopback Host headers only.")
			return
		}
		if r.Header.Get("Origin") != "" {
			writeONNXProxyError(w, http.StatusForbidden, "FORBIDDEN_ORIGIN", "Cross-origin requests are forbidden.")
			return
		}
		auth := strings.TrimSpace(r.Header.Get("Authorization"))
		if !strings.HasPrefix(auth, "Bearer ") {
			writeONNXProxyError(w, http.StatusUnauthorized, "UNAUTHENTICATED", "Valid Bearer token is required.")
			return
		}
		got := strings.TrimSpace(strings.TrimPrefix(auth, "Bearer "))
		if got == "" || subtle.ConstantTimeCompare([]byte(got), []byte(expectedToken)) != 1 {
			writeONNXProxyError(w, http.StatusUnauthorized, "UNAUTHENTICATED", "Invalid Bearer token.")
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func (a *ONNXAdapter) handleProxyHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeONNXProxyError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Use GET for /health.")
		return
	}
	st := a.Status()
	writeONNXProxyJSON(w, http.StatusOK, map[string]any{
		"ok":                     st.Installed,
		"status":                 "ok",
		"provider":               st.ActiveProvider,
		"hardware_accel_enabled": st.HardwareAccelEnabled,
		"embedding_installed":    st.EmbeddingInstalled,
		"rerank_installed":       st.RerankInstalled,
		"ocr_installed":          st.OCRInstalled,
	})
}

func (a *ONNXAdapter) handleProxyRetrieval(upstreamPath, requiredModelID string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeONNXProxyError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Use POST for "+upstreamPath)
			return
		}
		if a.isClosed() {
			writeONNXProxyError(w, http.StatusServiceUnavailable, "ONNX_SERVER_UNAVAILABLE", "onnx adapter is closed")
			return
		}
		if !a.Installed() || !a.ModelInstalled(requiredModelID) {
			if airgap.Enabled() {
				airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, networkactivity.SourceModel, "onnx_retrieval_weight_fetch", "huggingface.co")
				writeONNXProxyError(w, http.StatusConflict, airgap.ErrorCodeBlocked, "Air-Gapped Mode is active: required local ONNX model is not installed locally.")
				return
			}
			writeONNXProxyError(w, http.StatusServiceUnavailable, "MODEL_NOT_INSTALLED", "Required local ONNX model is not installed.")
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, MaxONNXProxyBodyBytes)
		body, err := io.ReadAll(r.Body)
		if err != nil {
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) {
				writeONNXProxyError(w, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Request body exceeds size limit.")
				return
			}
			writeONNXProxyError(w, http.StatusBadRequest, "INVALID_REQUEST", "Failed to read request body.")
			return
		}

		baseURL, token, inst, finishCall, err := a.acquireServerForModel(r.Context(), requiredModelID)
		if err != nil {
			if code, _, isArb := localmodels.IsMemoryArbiterError(err); isArb {
				writeONNXProxyError(w, http.StatusServiceUnavailable, code, localmodels.MemoryArbiterSafeMessage(code))
				return
			}
			writeONNXProxyError(w, http.StatusServiceUnavailable, "ONNX_SERVER_UNAVAILABLE", "Local ONNX server is temporarily unavailable.")
			return
		}
		dispatched := false
		succeeded := false
		completeHTTP := false
		defer func() { finishCall(dispatched && !succeeded, completeHTTP) }()

		callCtx, cancel := context.WithTimeout(r.Context(), a.requestTimeout)
		defer cancel()
		upReq, err := http.NewRequestWithContext(callCtx, http.MethodPost, baseURL+upstreamPath, bytes.NewReader(body))
		if err != nil {
			finishCall(false, false)
			writeONNXProxyError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to build upstream request.")
			return
		}
		upReq.Header.Set("Content-Type", "application/json")
		upReq.Header.Set("Authorization", "Bearer "+token)
		if callCtx.Err() != nil {
			finishCall(false, false)
			writeONNXProxyError(w, http.StatusBadGateway, "ONNX_UPSTREAM_FAILED", "Local ONNX server failed to respond.")
			return
		}
		a.markModelDispatched(inst, requiredModelID)
		dispatched = true

		upResp, err := a.client.Do(upReq)
		if err != nil {
			finishCall(true, false)
			writeONNXProxyError(w, http.StatusBadGateway, "ONNX_UPSTREAM_FAILED", "Local ONNX server failed to respond.")
			return
		}
		respBody, readErr := io.ReadAll(io.LimitReader(upResp.Body, MaxONNXResponseBytes+1))
		_ = upResp.Body.Close()
		if readErr != nil || len(respBody) > MaxONNXResponseBytes {
			finishCall(true, false)
			writeONNXProxyError(w, http.StatusBadGateway, "ONNX_UPSTREAM_FAILED", "Local ONNX server response could not be read.")
			return
		}
		completeHTTP = callCtx.Err() == nil
		if upResp.StatusCode == http.StatusOK {
			var providerProbe struct {
				Provider string `json:"provider"`
			}
			provider := ""
			if json.Unmarshal(respBody, &providerProbe) == nil {
				provider = strings.TrimSpace(providerProbe.Provider)
			}
			a.recordModelLoaded(inst, requiredModelID, provider)
			succeeded = true
			finishCall(false, completeHTTP)
		} else {
			finishCall(true, completeHTTP)
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(upResp.StatusCode)
		_, _ = w.Write(respBody)
	}
}

// markModelDispatched records conservative resident accounting for modelID
// immediately before dispatching an HTTP call to inst, ensuring any post-
// dispatch HTTP error (such as 400/500), timeout, or cancel retains the model's
// charge until a generation-matched /health confirms it is unloaded or the
// worker subprocess is reaped.
func (a *ONNXAdapter) markModelDispatched(inst *onnxWorkerInstance, modelID string) {
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if inst != nil && !inst.reaped {
		if inst.loadedModels == nil {
			inst.loadedModels = make(map[string]bool)
		}
		inst.loadedModels[trimmed] = true
		inst.bumpModelLoadGen(trimmed)
	}
	if a.activeInst != inst || a.cmd == nil || a.serverURL == "" {
		return
	}
	if a.loadedModels == nil {
		a.loadedModels = make(map[string]bool)
	}
	a.loadedModels[trimmed] = true
}

func (a *ONNXAdapter) recordModelLoaded(inst *onnxWorkerInstance, modelID, provider string) {
	trimmed := strings.TrimSpace(modelID)
	a.mu.Lock()
	defer a.mu.Unlock()
	if inst != nil && !inst.reaped && trimmed != "" {
		if inst.loadedModels == nil {
			inst.loadedModels = make(map[string]bool)
		}
		inst.loadedModels[trimmed] = true
		delete(inst.reconcileNeeded, trimmed)
		inst.bumpModelLoadGen(trimmed)
	}
	if a.activeInst != inst || a.cmd == nil || a.serverURL == "" {
		return
	}
	if trimmed != "" {
		if a.loadedModels == nil {
			a.loadedModels = make(map[string]bool)
		}
		a.loadedModels[trimmed] = true
	}
	if trimmedProv := strings.TrimSpace(provider); trimmedProv != "" {
		a.activeProvider = trimmedProv
	}
}

type onnxWorkerHealth struct {
	loadedModels   map[string]bool
	activeRequests *int
}

func (a *ONNXAdapter) queryWorkerHealth(ctx context.Context, baseURL, token string) (onnxWorkerHealth, bool) {
	if a == nil || strings.TrimSpace(baseURL) == "" {
		return onnxWorkerHealth{}, false
	}
	if ctx == nil {
		ctx = context.Background()
	}
	a.mu.Lock()
	closeCtx, _ := a.ensureCloseContextLocked()
	a.mu.Unlock()
	healthCtx, cancel := context.WithTimeout(ctx, onnxHealthProbeTimeout)
	defer cancel()
	stopCloseCancel := context.AfterFunc(closeCtx, cancel)
	defer stopCloseCancel()

	req, err := http.NewRequestWithContext(healthCtx, http.MethodGet, baseURL+"/health", nil)
	if err != nil {
		return onnxWorkerHealth{}, false
	}
	// Use a fresh connection so /health enters Python's single-threaded accept
	// loop strictly behind any previously written request.
	req.Close = true
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := a.client.Do(req)
	if err != nil {
		return onnxWorkerHealth{}, false
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return onnxWorkerHealth{}, false
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	if err != nil {
		return onnxWorkerHealth{}, false
	}
	var payload map[string]json.RawMessage
	if json.Unmarshal(raw, &payload) != nil {
		return onnxWorkerHealth{}, false
	}
	if okRaw, exists := payload["ok"]; exists {
		var okFlag bool
		if json.Unmarshal(okRaw, &okFlag) != nil || !okFlag {
			return onnxWorkerHealth{}, false
		}
	}
	loadedRaw, exists := payload["loaded_models"]
	if !exists {
		return onnxWorkerHealth{}, false
	}
	trimmedRaw := bytes.TrimSpace(loadedRaw)
	if len(trimmedRaw) == 0 || bytes.Equal(trimmedRaw, []byte("null")) {
		return onnxWorkerHealth{}, false
	}
	var parsed []string
	if json.Unmarshal(trimmedRaw, &parsed) != nil || parsed == nil {
		return onnxWorkerHealth{}, false
	}
	loaded := make(map[string]bool, len(parsed))
	for _, rawID := range parsed {
		if id := strings.TrimSpace(rawID); id != "" {
			loaded[id] = true
		}
	}
	out := onnxWorkerHealth{loadedModels: loaded}
	if activeReqRaw, hasActive := payload["active_requests"]; hasActive {
		trimmedActive := bytes.TrimSpace(activeReqRaw)
		if len(trimmedActive) > 0 && !bytes.Equal(trimmedActive, []byte("null")) {
			var parsedActive int
			if json.Unmarshal(trimmedActive, &parsedActive) != nil || parsedActive < 0 {
				return onnxWorkerHealth{}, false
			}
			out.activeRequests = &parsedActive
		}
	}
	return out, true
}

func (a *ONNXAdapter) reconcileModelHealth(
	ctx context.Context,
	inst *onnxWorkerInstance,
	healthURL string,
	healthTok string,
	modelID string,
	expectedLoadGen uint64,
) bool {
	if a == nil || inst == nil || strings.TrimSpace(modelID) == "" {
		return false
	}
	a.mu.Lock()
	if a.closed.Load() ||
		a.activeInst != inst ||
		inst.stale || inst.stopping || inst.reaped ||
		inst.hasInFlightLocked() {
		a.mu.Unlock()
		return false
	}
	startEpoch := inst.workerEpoch
	a.mu.Unlock()
	return a.reconcileModelHealthWithEpoch(ctx, inst, healthURL, healthTok, modelID, expectedLoadGen, startEpoch)
}

func (a *ONNXAdapter) reconcileModelHealthWithEpoch(
	ctx context.Context,
	inst *onnxWorkerInstance,
	healthURL string,
	healthTok string,
	modelID string,
	expectedLoadGen uint64,
	startEpoch uint64,
) bool {
	trimmed := strings.TrimSpace(modelID)
	if a == nil || inst == nil || trimmed == "" {
		return false
	}
	health, ok := a.queryWorkerHealth(ctx, healthURL, healthTok)
	if !ok {
		return false
	}
	if health.activeRequests != nil && *health.activeRequests > 0 {
		return false
	}
	var (
		reconciled    bool
		notifyArbiter bool
	)
	a.mu.Lock()
	if !a.closed.Load() &&
		a.activeInst == inst &&
		!inst.stale && !inst.stopping && !inst.reaped &&
		!inst.hasInFlightLocked() &&
		inst.workerEpoch == startEpoch {
		var curGen uint64
		if inst.modelLoadGen != nil {
			curGen = inst.modelLoadGen[trimmed]
		}
		if curGen == expectedLoadGen {
			if inst.hasUncertainModels() && (health.activeRequests == nil || *health.activeRequests != 0) {
				// Fail closed: uncertain/unanswered dispatches require an
				// explicit active_requests==0 fence before /health may clear
				// conservative residency.
				a.mu.Unlock()
				return false
			}
			reconciled = true
			if health.activeRequests != nil && *health.activeRequests == 0 {
				inst.uncertainModels = nil
				for id, loaded := range inst.loadedModels {
					if loaded && !health.loadedModels[id] {
						delete(inst.loadedModels, id)
						notifyArbiter = true
						if a.loadedModels != nil && a.loadedModels[id] {
							delete(a.loadedModels, id)
						}
						if inst.lastRequestedModel == id {
							inst.lastRequestedModel = ""
						}
					}
				}
				inst.reconcileNeeded = nil
			} else {
				delete(inst.reconcileNeeded, trimmed)
				if !health.loadedModels[trimmed] {
					if inst.loadedModels[trimmed] {
						delete(inst.loadedModels, trimmed)
						notifyArbiter = true
					}
					if a.loadedModels != nil && a.loadedModels[trimmed] {
						delete(a.loadedModels, trimmed)
						notifyArbiter = true
					}
					if inst.lastRequestedModel == trimmed {
						inst.lastRequestedModel = ""
					}
				}
			}
		}
	}
	a.mu.Unlock()
	if notifyArbiter {
		a.notifyArbiterResidentChanged()
	}
	return reconciled
}

// reconcileWorkerHealth runs a post-epoch worker-idle /health reconciliation
// against the active ONNX worker, skipping targets with pending/in-flight
// requests and clearing conservatively retained models only when /health
// explicitly reports them absent at the exact matching workerEpoch and
// per-model load generations with zero in-flight requests and active_requests
// fence whenever uncertainModels is non-empty.
func (a *ONNXAdapter) reconcileWorkerHealth(ctx context.Context) bool {
	if a == nil {
		return false
	}
	a.mu.Lock()
	inst := a.activeInst
	if a.closed.Load() || inst == nil || inst.stale || inst.stopping || inst.reaped ||
		strings.TrimSpace(inst.serverURL) == "" ||
		inst.hasInFlightLocked() {
		a.mu.Unlock()
		return false
	}
	healthURL := inst.serverURL
	healthTok := inst.serverToken
	startEpoch := inst.workerEpoch
	expectedGens := make(map[string]uint64, len(inst.loadedModels)+len(inst.uncertainModels)+len(inst.reconcileNeeded))
	recordGen := func(id string) {
		trimmed := strings.TrimSpace(id)
		if trimmed == "" {
			return
		}
		if _, dup := expectedGens[trimmed]; dup {
			return
		}
		if inst.modelLoadGen != nil {
			expectedGens[trimmed] = inst.modelLoadGen[trimmed]
		} else {
			expectedGens[trimmed] = 0
		}
	}
	for id, isLoaded := range inst.loadedModels {
		if isLoaded {
			recordGen(id)
		}
	}
	for id := range inst.uncertainModels {
		recordGen(id)
	}
	for id, needed := range inst.reconcileNeeded {
		if needed {
			recordGen(id)
		}
	}
	a.mu.Unlock()
	if len(expectedGens) == 0 {
		return false
	}
	health, ok := a.queryWorkerHealth(ctx, healthURL, healthTok)
	if !ok {
		return false
	}
	if health.activeRequests != nil && *health.activeRequests > 0 {
		return false
	}
	var (
		reconciled    bool
		notifyArbiter bool
	)
	a.mu.Lock()
	if !a.closed.Load() &&
		a.activeInst == inst &&
		!inst.stale && !inst.stopping && !inst.reaped &&
		!inst.hasInFlightLocked() &&
		inst.workerEpoch == startEpoch {
		if inst.hasUncertainModels() && (health.activeRequests == nil || *health.activeRequests != 0) {
			a.mu.Unlock()
			return false
		}
		if health.activeRequests != nil && *health.activeRequests == 0 {
			inst.uncertainModels = nil
		}
		for id, expGen := range expectedGens {
			var curGen uint64
			if inst.modelLoadGen != nil {
				curGen = inst.modelLoadGen[id]
			}
			if curGen != expGen {
				continue
			}
			reconciled = true
			delete(inst.reconcileNeeded, id)
			if !health.loadedModels[id] {
				if inst.loadedModels[id] {
					delete(inst.loadedModels, id)
					notifyArbiter = true
				}
				if a.loadedModels != nil && a.loadedModels[id] {
					delete(a.loadedModels, id)
					notifyArbiter = true
				}
				if inst.lastRequestedModel == id {
					inst.lastRequestedModel = ""
				}
			}
		}
		if health.activeRequests != nil && *health.activeRequests == 0 {
			inst.reconcileNeeded = nil
		}
	}
	a.mu.Unlock()
	if notifyArbiter {
		a.notifyArbiterResidentChanged()
	}
	return reconciled
}

func (a *ONNXAdapter) reconcileResidentHealth(ctx context.Context) bool {
	if a == nil {
		return false
	}
	a.mu.Lock()
	inst := a.activeInst
	if a.closed.Load() || inst == nil || inst.stale || inst.stopping || inst.reaped ||
		strings.TrimSpace(inst.serverURL) == "" ||
		len(inst.reconcileNeeded) == 0 ||
		inst.hasInFlightLocked() {
		a.mu.Unlock()
		return false
	}
	prevBreakdown, _ := a.residentMemoryBreakdownLocked()
	prevBytes := prevBreakdown.TotalBytes
	a.mu.Unlock()

	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return false
	}
	probeCtx, cancel := context.WithTimeout(ctx, onnxPreEvictHealthTimeout)
	defer cancel()
	_ = a.reconcileWorkerHealth(probeCtx)
	if ctx.Err() != nil {
		return false
	}
	a.mu.Lock()
	curBreakdown, _ := a.residentMemoryBreakdownLocked()
	curBytes := curBreakdown.TotalBytes
	a.mu.Unlock()
	return curBytes < prevBytes
}

func (a *ONNXAdapter) scheduleHealthReconcileRetry(inst *onnxWorkerInstance) {
	if a == nil || inst == nil {
		return
	}
	a.mu.Lock()
	if a.closed.Load() ||
		a.activeInst != inst ||
		inst.stale || inst.stopping || inst.reaped ||
		strings.TrimSpace(inst.serverURL) == "" ||
		len(inst.reconcileNeeded) == 0 ||
		inst.reconcileRetryActive {
		a.mu.Unlock()
		return
	}
	inst.reconcileRetryActive = true
	startEpoch := inst.reconcileEpoch
	exited := inst.exited
	closeCtx, _ := a.ensureCloseContextLocked()
	a.stopWg.Add(1)
	a.mu.Unlock()

	go func() {
		defer a.stopWg.Done()
		defer func() {
			a.mu.Lock()
			inst.reconcileRetryActive = false
			a.mu.Unlock()
		}()
		backoffs := []time.Duration{
			50 * time.Millisecond,
			100 * time.Millisecond,
			250 * time.Millisecond,
			500 * time.Millisecond,
			1 * time.Second,
		}
		for {
			for _, delay := range backoffs {
				timer := time.NewTimer(delay)
				select {
				case <-closeCtx.Done():
					timer.Stop()
					return
				case <-exited:
					timer.Stop()
					return
				case <-timer.C:
				}
				a.mu.Lock()
				stillValid := !a.closed.Load() &&
					a.activeInst == inst &&
					!inst.stale && !inst.stopping && !inst.reaped &&
					len(inst.reconcileNeeded) > 0
				busy := inst.hasInFlightLocked()
				a.mu.Unlock()
				if !stillValid {
					return
				}
				if busy {
					continue
				}
				if a.reconcileWorkerHealth(closeCtx) {
					a.mu.Lock()
					done := len(inst.reconcileNeeded) == 0
					a.mu.Unlock()
					if done {
						return
					}
				}
			}
			a.mu.Lock()
			retryAgain := !a.closed.Load() &&
				a.activeInst == inst &&
				!inst.stale && !inst.stopping && !inst.reaped &&
				len(inst.reconcileNeeded) > 0 &&
				inst.reconcileEpoch != startEpoch
			if retryAgain {
				startEpoch = inst.reconcileEpoch
			}
			a.mu.Unlock()
			if !retryAgain {
				return
			}
		}
	}()
}

func (a *ONNXAdapter) detachActiveServerLocked(drainIfBusy bool) (stopInst *onnxWorkerInstance, legacyCmd *exec.Cmd, legacyExited chan struct{}) {
	if a.closed.Load() {
		return nil, nil, nil
	}
	inst := a.activeInst
	cmd := a.cmd
	exited := a.exited
	a.clearServerLocked()
	if inst != nil {
		if drainIfBusy && inst.inFlight > 0 {
			inst.stale = true
			if inst.drained == nil {
				inst.drained = make(chan struct{})
			}
			if a.draining == nil {
				a.draining = make(map[*onnxWorkerInstance]struct{})
			}
			a.draining[inst] = struct{}{}
			return nil, nil, nil
		}
		if !inst.stopping {
			if inst.drained == nil {
				inst.drained = make(chan struct{})
			}
			a.markStoppingLocked(inst)
			a.stopWg.Add(1)
			return inst, nil, nil
		}
		return nil, nil, nil
	}
	if cmd != nil {
		a.stopWg.Add(1)
		return nil, cmd, exited
	}
	return nil, nil, nil
}

func (a *ONNXAdapter) acquireServer(ctx context.Context) (baseURL, token string, inst *onnxWorkerInstance, release func(), err error) {
	baseURL, token, inst, finish, err := a.acquireServerForModel(ctx, "")
	if err != nil {
		return "", "", nil, nil, err
	}
	return baseURL, token, inst, func() { finish(false, false) }, nil
}

func (a *ONNXAdapter) makeFinishCall(inst *onnxWorkerInstance, modelID string) func(reconcileHealth bool, completeHTTPResp bool) {
	var once sync.Once
	return func(reconcileHealth bool, completeHTTPResp bool) {
		once.Do(func() {
			a.releaseCallWithReconcile(inst, modelID, reconcileHealth, completeHTTPResp)
		})
	}
}

func (a *ONNXAdapter) acquireServerForModel(ctx context.Context, targetModelID string) (baseURL, token string, inst *onnxWorkerInstance, finish func(reconcileHealth bool, completeHTTPResp bool), err error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if ctxErr := ctx.Err(); ctxErr != nil {
		return "", "", nil, nil, ctxErr
	}
	desiredAccel := GetHardwareAccel(a.stateDir).Enabled
	trimmedModel := strings.TrimSpace(targetModelID)
	requiredDelta := onnxConservativeWorkerFloorBytes
	if trimmedModel != "" {
		requiredDelta = onnxModelEstimatedBytes(trimmedModel)
	}

	// Determine whether this request needs incremental ONNX memory (cold start
	// or loading a new model ID onto an already-running worker) and atomically
	// reserve with the currently bound MemoryArbiter BEFORE spawning or
	// executing the first request. Track the exact arbiter instance and binding
	// epoch so AttachArbiter rebinding always releases stale admissions and
	// re-admits against the replacement arbiter.
	var (
		resAdm            *ResidentAdmission
		admittedArb       *MemoryArbiter
		admittedBindEpoch uint64
		admittedDelta     uint64
		admittedGen       string
	)
	releaseAdm := func() {
		if resAdm != nil {
			resAdm.Release()
			resAdm = nil
		}
		admittedArb = nil
		admittedBindEpoch = 0
		admittedDelta = 0
		admittedGen = ""
	}
	defer releaseAdm()

	bindingMatches := func(arb *MemoryArbiter, bindEpoch uint64) bool {
		return arb == admittedArb && bindEpoch == admittedBindEpoch
	}

	admitDelta := func(arb *MemoryArbiter, bindEpoch uint64, delta uint64, gen string) error {
		releaseAdm()
		adm, admErr := arb.AdmitResident(ctx, ResidentAdmissionRequest{
			ProviderName:     ONNXResidentProviderName,
			Modality:         ModalityONNX,
			ModelID:          trimmedModel,
			Generation:       gen,
			IncrementalBytes: delta,
		})
		if admErr != nil {
			return fmt.Errorf("%w: %w", ErrONNXServerFailed, admErr)
		}
		resAdm = adm
		admittedArb = arb
		admittedBindEpoch = bindEpoch
		admittedDelta = delta
		admittedGen = gen
		return nil
	}

	if curArb, curEpoch := a.currentArbiterBinding(); curArb != nil {
		a.mu.Lock()
		evictEpoch := a.evictEpoch
		compatibleActive := a.activeInst != nil && !a.activeInst.stale && !a.activeInst.stopping &&
			a.cmd != nil && a.serverURL != "" &&
			a.hasRunningAccel && a.runningAccel == desiredAccel
		alreadyAccounted := compatibleActive && trimmedModel != "" &&
			(a.activeInst.loadedModels[trimmedModel] || a.activeInst.pendingModels[trimmedModel] > 0)
		// When an incompatible worker is completely idle, stop it under launchMu
		// first so its freed RAM is reflected before admitting the new generation.
		hasIdleIncompatible := a.cmd != nil && a.hasRunningAccel && a.runningAccel != desiredAccel &&
			(a.activeInst == nil || a.activeInst.inFlight == 0)
		a.mu.Unlock()
		if !hasIdleIncompatible {
			delta := requiredDelta
			if alreadyAccounted {
				delta = 0
			}
			if err := admitDelta(curArb, curEpoch, delta, onnxResidentGeneration(desiredAccel, evictEpoch)); err != nil {
				return "", "", nil, nil, err
			}
		}
	}

	// Fast path: reuse healthy running child if hardware accel setting matches
	// and our arbiter admission covers the currently bound arbiter instance,
	// binding epoch, and incremental footprint for targetModelID. Never call
	// arbiter methods while holding a.mu.
	if curArb, curEpoch := a.currentArbiterBinding(); curArb == nil || bindingMatches(curArb, curEpoch) {
		if curArb != nil {
			if admErr := curArb.CheckResidentAdmission(ModalityONNX); admErr != nil {
				return "", "", nil, nil, fmt.Errorf("%w: %w", ErrONNXServerFailed, admErr)
			}
		}
		var (
			fastURL    string
			fastTok    string
			fastActive *onnxWorkerInstance
			fastTaken  bool
		)
		a.mu.Lock()
		if a.closed.Load() {
			a.mu.Unlock()
			return "", "", nil, nil, errors.New("onnx adapter is closed")
		}
		liveArb, liveEpoch := a.currentArbiterBinding()
		if a.cmd != nil && a.serverURL != "" && a.hasRunningAccel && a.runningAccel == desiredAccel &&
			liveArb == curArb && liveEpoch == curEpoch {
			active := a.activeInst
			curGen := onnxResidentGeneration(desiredAccel, a.evictEpoch)
			modelAlreadyAccounted := active != nil && !active.stale && !active.stopping && trimmedModel != "" &&
				(active.loadedModels[trimmedModel] || active.pendingModels[trimmedModel] > 0)
			if liveArb == nil || (bindingMatches(liveArb, liveEpoch) && admittedGen == curGen && (admittedDelta >= requiredDelta || modelAlreadyAccounted)) {
				a.inFlight++
				if active != nil {
					active.inFlight++
					if trimmedModel != "" {
						if active.pendingModels == nil {
							active.pendingModels = make(map[string]int)
						}
						active.pendingModels[trimmedModel]++
						active.lastRequestedModel = trimmedModel
						active.bumpModelLoadGen(trimmedModel)
					} else {
						active.bumpWorkerEpoch()
					}
				}
				a.stopIdleTimerLocked()
				fastURL, fastTok, fastActive, fastTaken = a.serverURL, a.serverToken, active, true
			}
		}
		a.mu.Unlock()
		if fastTaken {
			afterArb, afterEpoch := a.currentArbiterBinding()
			if afterArb != nil {
				if !bindingMatches(afterArb, afterEpoch) {
					a.releaseCall(fastActive, trimmedModel)
					releaseAdm()
				} else if admErr := afterArb.CheckResidentAdmission(ModalityONNX); admErr != nil {
					a.releaseCall(fastActive, trimmedModel)
					return "", "", nil, nil, fmt.Errorf("%w: %w", ErrONNXServerFailed, admErr)
				} else {
					return fastURL, fastTok, fastActive, a.makeFinishCall(fastActive, trimmedModel), nil
				}
			} else {
				return fastURL, fastTok, fastActive, a.makeFinishCall(fastActive, trimmedModel), nil
			}
		}
	}

	releaseLaunch, gateErr := a.launchMu.acquire(ctx)
	if gateErr != nil {
		return "", "", nil, nil, gateErr
	}
	defer releaseLaunch()

	for {
		desiredAccel = GetHardwareAccel(a.stateDir).Enabled
		if curArb, _ := a.currentArbiterBinding(); curArb == nil && resAdm != nil {
			releaseAdm()
		}
		a.mu.Lock()
		if a.closed.Load() {
			a.mu.Unlock()
			return "", "", nil, nil, errors.New("onnx adapter is closed")
		}
		if a.cmd != nil && a.serverURL != "" {
			if a.hasRunningAccel && a.runningAccel == desiredAccel {
				liveArb, liveEpoch := a.currentArbiterBinding()
				curGen := onnxResidentGeneration(desiredAccel, a.evictEpoch)
				active := a.activeInst
				modelAlreadyAccounted := active != nil && !active.stale && !active.stopping && trimmedModel != "" &&
					(active.loadedModels[trimmedModel] || active.pendingModels[trimmedModel] > 0)
				if liveArb != nil && (!bindingMatches(liveArb, liveEpoch) || admittedGen != curGen || (!modelAlreadyAccounted && admittedDelta < requiredDelta)) {
					delta := requiredDelta
					if modelAlreadyAccounted {
						delta = 0
					}
					a.mu.Unlock()
					if err := admitDelta(liveArb, liveEpoch, delta, curGen); err != nil {
						return "", "", nil, nil, err
					}
					continue
				}
				a.inFlight++
				if active != nil {
					active.inFlight++
					if trimmedModel != "" {
						if active.pendingModels == nil {
							active.pendingModels = make(map[string]int)
						}
						active.pendingModels[trimmedModel]++
						active.lastRequestedModel = trimmedModel
						active.bumpModelLoadGen(trimmedModel)
					} else {
						active.bumpWorkerEpoch()
					}
				}
				a.stopIdleTimerLocked()
				u, tok := a.serverURL, a.serverToken
				a.mu.Unlock()
				afterArb, afterEpoch := a.currentArbiterBinding()
				if afterArb != nil {
					if !bindingMatches(afterArb, afterEpoch) {
						a.releaseCall(active, trimmedModel)
						releaseAdm()
						continue
					}
					if admErr := afterArb.CheckResidentAdmission(ModalityONNX); admErr != nil {
						a.releaseCall(active, trimmedModel)
						return "", "", nil, nil, fmt.Errorf("%w: %w", ErrONNXServerFailed, admErr)
					}
				}
				return u, tok, active, a.makeFinishCall(active, trimmedModel), nil
			}
			// Hardware acceleration preference toggled: detach current worker to stop
			// immediately if idle or drain cleanly if requests are still in flight.
			stopInst, legacyCmd, legacyExited := a.detachActiveServerLocked(true)
			a.mu.Unlock()
			if stopInst != nil {
				_ = a.stopProcess(context.Background(), stopInst.cmd, stopInst.exited)
				a.finishStoppingWorker(stopInst)
				a.stopWg.Done()
			} else if legacyCmd != nil {
				_ = a.stopProcess(context.Background(), legacyCmd, legacyExited)
				a.stopWg.Done()
			}
		} else {
			a.mu.Unlock()
		}

		// Ensure our reservation explicitly covers the currently bound arbiter
		// instance, binding epoch, and new worker generation (never
		// deduplicating against draining/stopping older generations).
		curArb, curEpoch := a.currentArbiterBinding()
		if curArb != nil {
			a.mu.Lock()
			curGen := onnxResidentGeneration(desiredAccel, a.evictEpoch)
			a.mu.Unlock()
			if !bindingMatches(curArb, curEpoch) || admittedGen != curGen || admittedDelta < requiredDelta {
				if err := admitDelta(curArb, curEpoch, requiredDelta, curGen); err != nil {
					return "", "", nil, nil, err
				}
			}
			if admErr := curArb.CheckResidentAdmission(ModalityONNX); admErr != nil {
				return "", "", nil, nil, fmt.Errorf("%w: %w", ErrONNXServerFailed, admErr)
			}
		} else if resAdm != nil {
			releaseAdm()
		}
		started, err := a.startServerLocked(ctx, desiredAccel, trimmedModel, admittedArb, admittedBindEpoch)
		if errors.Is(err, errONNXArbiterRebound) {
			releaseAdm()
			continue
		}
		if err != nil {
			return "", "", nil, nil, err
		}
		afterArb, afterEpoch := a.currentArbiterBinding()
		if afterArb != nil && !bindingMatches(afterArb, afterEpoch) {
			// Arbiter rebound right after startup installed started: detach it
			// if we are its only caller, release stale admission, and re-admit
			// against the replacement arbiter.
			var stopInst *onnxWorkerInstance
			a.mu.Lock()
			if a.activeInst == started && started.inFlight == 1 && !started.stopping {
				a.clearServerLocked()
				started.stale = true
				started.inFlight = 0
				delete(started.pendingModels, trimmedModel)
				a.markStoppingLocked(started)
				a.stopWg.Add(1)
				stopInst = started
			}
			a.mu.Unlock()
			if stopInst != nil {
				_ = a.stopProcess(context.Background(), stopInst.cmd, stopInst.exited)
				a.finishStoppingWorker(stopInst)
				a.stopWg.Done()
			} else {
				a.releaseCall(started, trimmedModel)
			}
			releaseAdm()
			continue
		}
		if afterArb != nil {
			if admErr := afterArb.CheckResidentAdmission(ModalityONNX); admErr != nil {
				a.releaseCall(started, trimmedModel)
				return "", "", nil, nil, fmt.Errorf("%w: %w", ErrONNXServerFailed, admErr)
			}
		}
		return started.serverURL, started.serverToken, started, a.makeFinishCall(started, trimmedModel), nil
	}
}

func (a *ONNXAdapter) releaseCall(inst *onnxWorkerInstance, modelID string) {
	a.releaseCallWithReconcile(inst, modelID, false, false)
}

func (a *ONNXAdapter) releaseCallWithReconcile(inst *onnxWorkerInstance, modelID string, reconcileHealth bool, completeHTTPResp bool) {
	var (
		toStop               *onnxWorkerInstance
		needsHealthReconcile bool
		needsDeferredRetry   bool
		healthURL            string
		healthTok            string
		expectedLoadGen      uint64
		startEpoch           uint64
	)
	trimmedModel := strings.TrimSpace(modelID)
	a.mu.Lock()
	if inst != nil {
		if inst.inFlight > 0 {
			inst.inFlight--
		}
		if trimmedModel != "" && inst.pendingModels != nil {
			if inst.pendingModels[trimmedModel] > 1 {
				inst.pendingModels[trimmedModel]--
			} else {
				delete(inst.pendingModels, trimmedModel)
			}
		}
	}
	if a.activeInst == inst {
		if a.inFlight > 0 {
			a.inFlight--
		}
		if a.inFlight == 0 && !a.closed.Load() && a.cmd != nil {
			a.resetIdleTimerLocked()
		}
		if reconcileHealth && !a.closed.Load() && inst != nil && trimmedModel != "" &&
			!inst.stale && !inst.stopping && !inst.reaped &&
			strings.TrimSpace(inst.serverURL) != "" {
			if inst.loadedModels == nil {
				inst.loadedModels = make(map[string]bool)
			}
			inst.loadedModels[trimmedModel] = true
			if a.loadedModels == nil {
				a.loadedModels = make(map[string]bool)
			}
			a.loadedModels[trimmedModel] = true
			// Advance both workerEpoch and modelLoadGen on every dispatch
			// failure/cancel/timeout so any /health probe captured before or
			// during this POST is guaranteed rejected.
			expectedLoadGen = inst.bumpModelLoadGen(trimmedModel)
			startEpoch = inst.workerEpoch
			if inst.reconcileNeeded == nil {
				inst.reconcileNeeded = make(map[string]bool)
			}
			inst.reconcileNeeded[trimmedModel] = true
			inst.reconcileEpoch++
			if !completeHTTPResp {
				inst.markModelUncertain(trimmedModel)
			}
			if !inst.hasInFlightLocked() {
				needsHealthReconcile = true
				healthURL = inst.serverURL
				healthTok = inst.serverToken
			} else {
				needsDeferredRetry = true
			}
		} else if !reconcileHealth && !a.closed.Load() && inst != nil &&
			!inst.stale && !inst.stopping && !inst.reaped &&
			strings.TrimSpace(inst.serverURL) != "" &&
			len(inst.reconcileNeeded) > 0 {
			needsDeferredRetry = true
		}
	} else if !a.closed.Load() && inst != nil && inst.stale && inst.inFlight == 0 && !inst.stopping {
		a.markStoppingLocked(inst)
		a.stopWg.Add(1)
		toStop = inst
	}
	a.mu.Unlock()

	if toStop != nil {
		go func() {
			defer a.stopWg.Done()
			_ = a.stopProcess(context.Background(), toStop.cmd, toStop.exited)
			a.finishStoppingWorker(toStop)
		}()
		return
	}
	if needsHealthReconcile {
		if !a.reconcileModelHealthWithEpoch(context.Background(), inst, healthURL, healthTok, trimmedModel, expectedLoadGen, startEpoch) {
			a.scheduleHealthReconcileRetry(inst)
		}
		return
	}
	if needsDeferredRetry {
		a.scheduleHealthReconcileRetry(inst)
	}
}

func (a *ONNXAdapter) stopIdleTimerLocked() {
	if a.idleTimer != nil {
		a.idleTimer.Stop()
		a.idleTimer = nil
	}
}

func (a *ONNXAdapter) resetIdleTimerLocked() {
	a.stopIdleTimerLocked()
	if a.idleTTL <= 0 || a.cmd == nil {
		return
	}
	expectedCmd := a.cmd
	a.idleTimer = time.AfterFunc(a.idleTTL, func() {
		a.reclaimIfIdle(expectedCmd)
	})
}

func (a *ONNXAdapter) reclaimIfIdle(expectedCmd *exec.Cmd) {
	a.mu.Lock()
	if a.closed.Load() || a.cmd != expectedCmd || a.inFlight > 0 || (a.activeInst != nil && a.activeInst.inFlight > 0) {
		a.mu.Unlock()
		return
	}
	stopInst, legacyCmd, legacyExited := a.detachActiveServerLocked(false)
	a.mu.Unlock()

	if stopInst != nil {
		defer a.stopWg.Done()
		_ = a.stopProcess(context.Background(), stopInst.cmd, stopInst.exited)
		a.finishStoppingWorker(stopInst)
		return
	}
	if legacyCmd != nil {
		defer a.stopWg.Done()
		_ = a.stopProcess(context.Background(), legacyCmd, legacyExited)
	}
}

func (a *ONNXAdapter) clearServerLocked() {
	a.stopIdleTimerLocked()
	a.cmd = nil
	a.exited = nil
	a.serverURL = ""
	a.serverToken = ""
	a.activeProvider = ""
	a.hasRunningAccel = false
	a.loadedModels = nil
	a.inFlight = 0
	a.activeInst = nil
}

func (a *ONNXAdapter) resolveVenvPython() (string, bool) {
	if configured := strings.TrimSpace(a.cfg.PythonPath); configured != "" {
		if isExecutableFile(configured) {
			return configured, true
		}
		if resolved, err := LookPathWithFallback(configured, a.extraPathDirs); err == nil {
			return resolved, true
		}
		return "", false
	}
	if a.toolsDir == "" {
		return "", false
	}
	binSubdir := "bin"
	pyName := "python"
	launcherName := ONNXLauncherName
	if runtime.GOOS == "windows" {
		binSubdir = "Scripts"
		pyName = "python.exe"
		launcherName = ONNXLauncherName + ".cmd"
	}
	binDir := filepath.Join(a.toolsDir, "multimodal", ONNXEngineID, "venv", binSubdir)
	if ensureNoSymlinkPath(a.toolsDir, binDir) != nil {
		return "", false
	}
	launcher := filepath.Join(binDir, launcherName)
	if !isExecutableFile(launcher) {
		return "", false
	}
	py := filepath.Join(binDir, pyName)
	if !isExecutableFile(py) {
		return "", false
	}
	return py, true
}

func (a *ONNXAdapter) resolveModuleDir() (string, error) {
	if configured := strings.TrimSpace(a.cfg.ModuleDirectory); configured != "" {
		return filepath.Clean(configured), nil
	}
	a.extractOnce.Do(func() {
		extracted, err := localmodelsmultimodal.EnsureExtracted(a.stateDir)
		if err != nil {
			a.extractErr = err
			return
		}
		a.extractedModuleDir = extracted
	})
	if a.extractErr != nil {
		return "", a.extractErr
	}
	return a.extractedModuleDir, nil
}

func (a *ONNXAdapter) startServerLocked(
	ctx context.Context,
	hardwareAccelEnabled bool,
	targetModelID string,
	admittedArb *MemoryArbiter,
	admittedBindEpoch uint64,
) (*onnxWorkerInstance, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if a.isClosed() {
		return nil, errors.New("onnx adapter is closed")
	}
	py, ok := a.resolveVenvPython()
	if !ok {
		return nil, fmt.Errorf("%w: %s", ErrONNXNotInstalled, ONNXInstallHint)
	}
	modDir, err := a.resolveModuleDir()
	if err != nil {
		return nil, fmt.Errorf("%w: extract multimodal package: %w", ErrONNXServerFailed, err)
	}
	token, err := randomONNXToken(32)
	if err != nil {
		return nil, fmt.Errorf("%w: generate auth token: %w", ErrONNXServerFailed, err)
	}

	accelMode := "cpu"
	if hardwareAccelEnabled {
		accelMode = "gpu"
	}
	args := []string{
		"-P", "-s", "-m", "localmodels_multimodal.workers.onnx_server",
		"--host", "127.0.0.1",
		"--port", "0",
		"--models-root", a.modelsRoot,
		"--hardware-accel-mode", accelMode,
	}
	if a.stateDir != "" {
		args = append(args, "--state-dir", a.stateDir)
	}

	cmd := exec.Command(py, args...)
	cmd.Dir = modDir
	hostEnv := os.Environ()
	extraEnv := []string{
		"PYTHONNOUSERSITE=1",
		"PYTHONDONTWRITEBYTECODE=1",
		"PYTHONUTF8=1",
		"PYTHONIOENCODING=utf-8",
	}
	if val := onnxForwardedSetting(hostEnv, onnxEmbedMicroBatchSizeEnvKey); val != "" {
		extraEnv = append(extraEnv, onnxEmbedMicroBatchSizeEnvKey+"="+val)
	}
	env := buildIsolatedCLIEnv(hostEnv, extraEnv, py, a.extraPathDirs)
	env = appendOfflineInferenceEnv(env)
	env = append(
		env,
		"PYTHONPATH="+modDir,
		onnxAuthTokenEnvKey+"="+token,
		process.EnvManaged+"=1",
		process.EnvDaemonInstance+"="+process.CurrentDaemonInstanceID(),
		process.EnvDaemonPID+"="+strconv.Itoa(os.Getpid()),
		process.EnvOperationID+"="+randomMultimodalOpID(),
	)
	cmd.Env = env
	process.Prepare(cmd)

	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("%w: stdout pipe: %w", ErrONNXServerFailed, err)
	}
	stderrBuf := newBoundedOutputBuffer(maxCapturedCLIOutputBytes)
	cmd.Stderr = stderrBuf

	// Check a.closed and arbiter binding under a.mu immediately before
	// process.Start and register this startup attempt with stopWg so a
	// concurrent Close cannot return nil before this launch either aborts or
	// terminates and reaps its child, and a concurrent AttachArbiter forces
	// re-admission before spawning.
	a.mu.Lock()
	if a.closed.Load() {
		a.mu.Unlock()
		_ = stdoutPipe.Close()
		return nil, errors.New("onnx adapter is closed")
	}
	if liveArb, liveEpoch := a.currentArbiterBinding(); liveArb != nil && (liveArb != admittedArb || liveEpoch != admittedBindEpoch) {
		a.mu.Unlock()
		_ = stdoutPipe.Close()
		return nil, errONNXArbiterRebound
	}
	startEvictEpoch := a.evictEpoch
	closeCtx, _ := a.ensureCloseContextLocked()
	a.stopWg.Add(1)
	a.mu.Unlock()

	var inst *onnxWorkerInstance
	startupTracked := true
	handoffStartupTrackLocked := func() {
		if startupTracked {
			startupTracked = false
			a.stopWg.Done()
		}
	}
	releaseStartupTrack := func() {
		if !startupTracked {
			return
		}
		startupTracked = false
		if inst != nil && inst.exited != nil {
			select {
			case <-inst.exited:
				a.finishStoppingWorker(inst)
				a.stopWg.Done()
			default:
				a.mu.Lock()
				a.markStoppingLocked(inst)
				a.mu.Unlock()
				if inst.cmd != nil {
					_ = process.Signal(inst.cmd, syscall.SIGKILL)
				}
				go func(w *onnxWorkerInstance) {
					<-w.exited
					a.finishStoppingWorker(w)
					a.stopWg.Done()
				}(inst)
			}
			return
		}
		a.stopWg.Done()
	}
	defer releaseStartupTrack()

	if err := process.Start(cmd); err != nil {
		_ = stdoutPipe.Close()
		return nil, fmt.Errorf("%w: start onnx_server: %w", ErrONNXServerFailed, err)
	}

	exited := make(chan struct{})
	drained := make(chan struct{})
	startCtx, cancel := context.WithTimeout(ctx, a.effectiveStartupTimeout())
	defer cancel()
	pending := make(map[string]int, 1)
	loadGen := make(map[string]uint64, 1)
	if trimmed := strings.TrimSpace(targetModelID); trimmed != "" {
		pending[trimmed] = 1
		loadGen[trimmed] = 1
	}
	inst = &onnxWorkerInstance{
		cmd:                cmd,
		exited:             exited,
		drained:            drained,
		evictCancel:        cancel,
		serverToken:        token,
		accelEnabled:       hardwareAccelEnabled,
		loadedModels:       make(map[string]bool),
		modelLoadGen:       loadGen,
		workerEpoch:        1,
		pendingModels:      pending,
		lastRequestedModel: strings.TrimSpace(targetModelID),
	}

	type readyMsg struct {
		Event    string `json:"event"`
		Host     string `json:"host"`
		Port     int    `json:"port"`
		Provider string `json:"provider"`
	}
	readyCh := make(chan readyMsg, 1)
	readErrCh := make(chan error, 1)

	// Drain stdoutPipe completely before calling process.Wait(cmd) to satisfy
	// os/exec.Cmd.StdoutPipe's contract and avoid closing the pipe fd while the
	// ready scanner is still reading. Stopping-worker accounting stays active
	// until process.Wait/WaitEmpty/Release reap the OS process.
	go func() {
		defer a.notifyArbiterResidentChanged()
		defer inst.closeDrained()
		defer close(exited)
		scanner := bufio.NewScanner(stdoutPipe)
		scanner.Buffer(make([]byte, 1024), 64<<10)
		sentReady := false
		for scanner.Scan() {
			line := bytes.TrimSpace(scanner.Bytes())
			if len(line) == 0 {
				continue
			}
			var msg readyMsg
			if json.Unmarshal(line, &msg) == nil && msg.Event == "ready" && msg.Port > 0 {
				if !sentReady {
					sentReady = true
					readyCh <- msg
				}
				break
			}
		}
		scanErr := scanner.Err()
		_, _ = io.Copy(io.Discard, stdoutPipe)
		_ = process.Wait(cmd)
		if !process.WaitEmpty(cmd, 0) {
			_ = process.Signal(cmd, syscall.SIGKILL)
			_ = process.WaitEmpty(cmd, 2*time.Second)
		}
		process.Release(cmd)
		if !sentReady {
			if scanErr != nil {
				readErrCh <- scanErr
			} else {
				readErrCh <- errors.New("onnx_server exited before emitting ready event")
			}
		}
		if fn := a.testBeforeReapComplete; fn != nil {
			fn()
		}
		a.mu.Lock()
		inst.reaped = true
		if a.activeInst == inst || a.cmd == cmd {
			a.clearServerLocked()
		}
		delete(a.starting, inst)
		delete(a.draining, inst)
		delete(a.stopping, inst)
		a.mu.Unlock()
	}()

	if fn := a.testBeforePublishStarting; fn != nil {
		fn()
	}

	// Register the live starting worker before blocking on the ready handshake
	// so concurrent Close, Evict, and MemoryArbiter accounting immediately see
	// its pre-execution footprint and can signal it.
	a.mu.Lock()
	if inst.reaped {
		a.mu.Unlock()
		if closeCtx.Err() != nil {
			return nil, errors.New("onnx adapter closed during startup")
		}
		return nil, fmt.Errorf("%w: exited during startup: %s", ErrONNXServerFailed, sanitizeCLIDiagnostic(stderrBuf.String()))
	}
	if a.closed.Load() || a.evictEpoch != startEvictEpoch {
		closedNow := a.closed.Load()
		a.markStoppingLocked(inst)
		a.mu.Unlock()
		_ = a.stopProcess(context.Background(), cmd, exited)
		a.finishStoppingWorker(inst)
		if closedNow {
			return nil, errors.New("onnx adapter closed during startup")
		}
		return nil, fmt.Errorf("%w: evicted during startup", ErrONNXServerFailed)
	}
	if a.starting == nil {
		a.starting = make(map[*onnxWorkerInstance]struct{})
	}
	a.starting[inst] = struct{}{}
	a.mu.Unlock()

	moveStartingToStopping := func() {
		a.mu.Lock()
		delete(a.starting, inst)
		a.markStoppingLocked(inst)
		a.mu.Unlock()
	}

	stopCloseCancel := context.AfterFunc(closeCtx, cancel)
	defer stopCloseCancel()

	var ready readyMsg
	select {
	case ready = <-readyCh:
	case readErr := <-readErrCh:
		moveStartingToStopping()
		_ = a.stopProcess(context.Background(), cmd, exited)
		a.finishStoppingWorker(inst)
		if closeCtx.Err() != nil {
			return nil, errors.New("onnx adapter closed during startup")
		}
		return nil, fmt.Errorf("%w: %s", ErrONNXServerFailed, formatCLIExitError(readErr, stderrBuf.String()))
	case <-exited:
		a.finishStoppingWorker(inst)
		if closeCtx.Err() != nil {
			return nil, errors.New("onnx adapter closed during startup")
		}
		return nil, fmt.Errorf("%w: exited during startup: %s", ErrONNXServerFailed, sanitizeCLIDiagnostic(stderrBuf.String()))
	case <-closeCtx.Done():
		moveStartingToStopping()
		_ = a.stopProcess(context.Background(), cmd, exited)
		a.finishStoppingWorker(inst)
		return nil, errors.New("onnx adapter closed during startup")
	case <-startCtx.Done():
		moveStartingToStopping()
		_ = a.stopProcess(context.Background(), cmd, exited)
		a.finishStoppingWorker(inst)
		if closeCtx.Err() != nil {
			return nil, errors.New("onnx adapter closed during startup")
		}
		if a.isEvictedSince(startEvictEpoch) {
			return nil, fmt.Errorf("%w: evicted during startup", ErrONNXServerFailed)
		}
		return nil, fmt.Errorf("%w: startup timed out: %w", ErrONNXServerFailed, startCtx.Err())
	}

	rawURL := fmt.Sprintf("http://127.0.0.1:%d", ready.Port)
	validURL := validatedLoopbackHTTPURL(rawURL)
	if validURL == "" {
		moveStartingToStopping()
		_ = a.stopProcess(context.Background(), cmd, exited)
		a.finishStoppingWorker(inst)
		return nil, fmt.Errorf("%w: server reported non-loopback address", ErrONNXServerFailed)
	}

	var arbBlockedErr error
	preArb, preEpoch := a.currentArbiterBinding()
	if preArb != nil {
		if preArb != admittedArb || preEpoch != admittedBindEpoch {
			moveStartingToStopping()
			_ = a.stopProcess(context.Background(), cmd, exited)
			a.finishStoppingWorker(inst)
			return nil, errONNXArbiterRebound
		}
		arbBlockedErr = preArb.CheckResidentAdmission(ModalityONNX)
	}
	a.mu.Lock()
	delete(a.starting, inst)
	curArb, curEpoch := a.currentArbiterBinding()
	rebound := curArb != nil && (curArb != admittedArb || curEpoch != admittedBindEpoch)
	if a.closed.Load() || inst.stopping || inst.reaped || a.evictEpoch != startEvictEpoch || arbBlockedErr != nil || rebound {
		closedNow := a.closed.Load()
		a.markStoppingLocked(inst)
		a.mu.Unlock()
		_ = a.stopProcess(context.Background(), cmd, exited)
		a.finishStoppingWorker(inst)
		if rebound {
			return nil, errONNXArbiterRebound
		}
		if arbBlockedErr != nil {
			return nil, fmt.Errorf("%w: %w", ErrONNXServerFailed, arbBlockedErr)
		}
		if closedNow {
			return nil, errors.New("onnx adapter closed during startup")
		}
		return nil, fmt.Errorf("%w: evicted during startup", ErrONNXServerFailed)
	}
	select {
	case <-exited:
		a.mu.Unlock()
		return nil, fmt.Errorf("%w: server exited before serving request", ErrONNXServerFailed)
	default:
	}
	inst.serverURL = validURL
	inst.inFlight = 1
	a.cmd = cmd
	a.exited = exited
	a.serverURL = validURL
	a.serverToken = token
	a.activeProvider = strings.TrimSpace(ready.Provider)
	a.runningAccel = hardwareAccelEnabled
	a.hasRunningAccel = true
	a.loadedModels = make(map[string]bool)
	a.inFlight = 1
	a.activeInst = inst
	a.stopIdleTimerLocked()
	// Hand off from startup tracking to activeInst atomically under a.mu while
	// !a.closed so a subsequent Close cannot miss inst or observe stopWg == 0 early.
	handoffStartupTrackLocked()
	a.mu.Unlock()
	return inst, nil
}

func (a *ONNXAdapter) isEvictedSince(epoch uint64) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.evictEpoch != epoch
}

func (a *ONNXAdapter) stopProcess(ctx context.Context, cmd *exec.Cmd, exited chan struct{}) error {
	return a.stopProcessWithSignal(ctx, cmd, exited, true)
}

func (a *ONNXAdapter) stopProcessWithSignal(ctx context.Context, cmd *exec.Cmd, exited chan struct{}, sendTerm bool) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if cmd == nil {
		return nil
	}
	if exited != nil {
		select {
		case <-exited:
			return nil
		default:
		}
	}
	if sendTerm {
		_ = process.Signal(cmd, syscall.SIGTERM)
	}
	if exited == nil {
		_ = process.Signal(cmd, syscall.SIGKILL)
		return nil
	}
	grace := a.effectiveGracefulStopTimeout()
	if deadline, ok := ctx.Deadline(); ok {
		if rem := time.Until(deadline); rem > 0 {
			if half := rem / 2; half < grace {
				grace = half
			}
		} else {
			grace = 0
		}
	}
	var waitCtx context.Context
	var cancel context.CancelFunc
	if grace > 0 {
		waitCtx, cancel = context.WithTimeout(ctx, grace)
	} else {
		waitCtx, cancel = context.WithCancel(ctx)
		cancel()
	}
	defer cancel()
	select {
	case <-exited:
		return nil
	case <-waitCtx.Done():
		_ = process.Signal(cmd, syscall.SIGKILL)
		select {
		case <-exited:
			return nil
		default:
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		killTimer := time.NewTimer(2 * time.Second)
		defer killTimer.Stop()
		select {
		case <-exited:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		case <-killTimer.C:
			return errors.New("timed out waiting for onnx_server process to exit")
		}
	}
}

func randomONNXToken(numBytes int) (string, error) {
	if numBytes <= 0 {
		numBytes = 32
	}
	buf := make([]byte, numBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

func detectOCRImageMimeType(raw []byte) (string, bool) {
	if len(raw) < 4 {
		return "", false
	}
	if bytes.HasPrefix(raw, []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a}) {
		return "image/png", true
	}
	if bytes.HasPrefix(raw, []byte{0xff, 0xd8, 0xff}) {
		return "image/jpeg", true
	}
	if len(raw) >= 12 && bytes.Equal(raw[:4], []byte("RIFF")) && bytes.Equal(raw[8:12], []byte("WEBP")) {
		return "image/webp", true
	}
	if bytes.HasPrefix(raw, []byte("BM")) {
		return "image/bmp", true
	}
	if bytes.HasPrefix(raw, []byte{'I', 'I', '*', 0x00}) || bytes.HasPrefix(raw, []byte{'M', 'M', 0x00, '*'}) {
		return "image/tiff", true
	}
	return "", false
}

func extractONNXErrorMessage(raw []byte) string {
	var doc struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal(raw, &doc) == nil && strings.TrimSpace(doc.Error.Message) != "" {
		return strings.TrimSpace(doc.Error.Message)
	}
	return sanitizeCLIDiagnostic(string(raw))
}

func isLoopbackHostHeader(hostHeader string) bool {
	trimmed := strings.TrimSpace(hostHeader)
	if trimmed == "" {
		return true
	}
	host := trimmed
	if h, _, err := net.SplitHostPort(trimmed); err == nil {
		host = h
	}
	host = strings.Trim(strings.ToLower(host), "[]")
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func writeONNXProxyJSON(w http.ResponseWriter, status int, payload any) {
	encoded, err := json.Marshal(payload)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_, _ = w.Write(encoded)
}

func writeONNXProxyError(w http.ResponseWriter, status int, code, message string) {
	errObj := map[string]any{
		"code":    code,
		"message": message,
	}
	if status == http.StatusServiceUnavailable && localmodels.IsMemoryArbiterRefusalCode(code) {
		w.Header().Set("Retry-After", "2")
		errObj["retryable"] = true
	} else if status == http.StatusServiceUnavailable || status == http.StatusTooManyRequests {
		w.Header().Set("Retry-After", "2")
	}
	writeONNXProxyJSON(w, status, map[string]any{
		"error": errObj,
	})
}

// onnxForwardedSetting returns a trimmed allowlisted host setting for the ONNX
// worker subprocess while rejecting control characters.
func onnxForwardedSetting(hostEnv []string, key string) string {
	for _, entry := range hostEnv {
		k, v, ok := strings.Cut(entry, "=")
		if !ok || !strings.EqualFold(strings.TrimSpace(k), key) {
			continue
		}
		if strings.ContainsAny(v, "\x00\r\n") {
			return ""
		}
		return strings.TrimSpace(v)
	}
	return ""
}
