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
	"syscall"
	"time"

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

	// ONNXModelEmbeddingID is the cross-platform Qwen3-Embedding-0.6B ONNX model ID.
	ONNXModelEmbeddingID = "qwen3-embedding-0.6b-onnx"
	// ONNXModelRerankerID is the cross-platform Qwen3-Reranker-0.6B ONNX model ID.
	ONNXModelRerankerID = "qwen3-reranker-0.6b-onnx"
	// ONNXModelOCRID is the cross-platform PP-OCRv6 medium (det + rec) model ID.
	ONNXModelOCRID = "pp-ocrv6-medium"

	onnxModelEmbeddingDirName = "Qwen3-Embedding-0.6B-ONNX"
	onnxModelRerankerDirName  = "Qwen3-Reranker-0.6B-ONNX"
	onnxModelOCRDirName       = "PP-OCRv6-medium-ONNX"

	onnxAuthTokenEnvKey = "LINGER_ONNX_AUTH_TOKEN" //nolint:gosec // G101: environment variable name, not a credential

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
	cmd          *exec.Cmd
	exited       chan struct{}
	serverURL    string
	serverToken  string
	accelEnabled bool
	loadedModels map[string]bool
	inFlight     int
	stale        bool
	stopping     bool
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

	launchMu  sync.Mutex
	arbiterMu sync.Mutex
	mu        sync.Mutex
	closed    bool

	arbiter           *MemoryArbiter
	unregisterArbiter func()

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
	idleTimer       *time.Timer
	stopWg          sync.WaitGroup

	// Stable authenticated loopback proxy for LocalRetrievalClient (/v1/embeddings, /v1/rerank).
	proxyListener net.Listener
	proxyServer   *http.Server
	proxyURL      string
	proxyToken    string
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
// arbiter so MemoryArbiter accounts for ONNX worker RAM and can yield idle
// workers under unified-memory pressure. Passing nil detaches any previous
// arbiter registration. Calling AttachArbiter on a closed adapter is a no-op.
func (a *ONNXAdapter) AttachArbiter(arbiter *MemoryArbiter) {
	if a == nil {
		return
	}

	a.arbiterMu.Lock()
	defer a.arbiterMu.Unlock()

	if arbiter != nil && a.isClosed() {
		return
	}
	if a.arbiter == arbiter && (arbiter == nil || a.unregisterArbiter != nil) {
		return
	}
	if a.unregisterArbiter != nil {
		a.unregisterArbiter()
		a.arbiter = nil
		a.unregisterArbiter = nil
	}
	if arbiter == nil || a.isClosed() {
		return
	}

	unregister := arbiter.RegisterResidentProvider(ONNXResidentProviderName, ResidentProvider{
		Modality:     ModalityONNX,
		MemoryBytes:  a.residentArbiterMemoryBytes,
		ActiveModels: a.residentArbiterActiveModels,
		Evict:        a.Evict,
	})
	if a.isClosed() {
		unregister()
		return
	}
	a.arbiter = arbiter
	a.unregisterArbiter = unregister
}

// Arbiter returns the MemoryArbiter currently attached to this ONNXAdapter,
// or nil when unattached.
func (a *ONNXAdapter) Arbiter() *MemoryArbiter {
	if a == nil {
		return nil
	}
	a.arbiterMu.Lock()
	defer a.arbiterMu.Unlock()
	return a.arbiter
}

func (a *ONNXAdapter) detachArbiter() {
	if a == nil {
		return
	}
	a.arbiterMu.Lock()
	unregister := a.unregisterArbiter
	a.arbiter = nil
	a.unregisterArbiter = nil
	a.arbiterMu.Unlock()
	if unregister != nil {
		unregister()
	}
}

func (a *ONNXAdapter) residentArbiterMemoryBytes() (string, uint64) {
	if a == nil {
		return "", 0
	}
	b := a.ResidentMemoryBreakdown()
	if b.TotalBytes == 0 {
		return "", 0
	}
	if len(b.ActiveModels) == 1 {
		return b.ActiveModels[0], b.TotalBytes
	}
	return ONNXEngineID, b.TotalBytes
}

func (a *ONNXAdapter) residentArbiterActiveModels() []string {
	if a == nil {
		return nil
	}
	return a.ResidentMemoryBreakdown().ActiveModels
}

// Evict releases resident ONNX worker memory for MemoryArbiter pressure or
// exclusive multimodal leases. An idle worker is stopped immediately; a worker
// with active in-flight calls is detached to drain cleanly without aborting
// active requests while Evict waits until detached workers exit or ctx expires.
// Safe to call concurrently with Close and in-flight inference.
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
	if a.closed {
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
	closeCtx, _ := a.ensureCloseContextLocked()
	stopInst, legacyCmd, legacyExited := a.detachActiveServerLocked(true)
	waitExited := make([]chan struct{}, 0, len(a.draining))
	busyWithoutExitChan := false
	for inst := range a.draining {
		if inst == nil {
			continue
		}
		if inst.exited != nil {
			waitExited = append(waitExited, inst.exited)
		} else if inst.inFlight > 0 {
			busyWithoutExitChan = true
		}
	}
	a.mu.Unlock()

	var errs []error
	if stopInst != nil {
		stopErr := a.stopDetachedProcess(ctx, closeCtx, stopInst.cmd, stopInst.exited)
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

	if busyWithoutExitChan {
		errs = append(errs, errors.New("onnx worker has active in-flight calls and cannot be evicted immediately"))
		return errors.Join(errs...)
	}

	for _, ch := range waitExited {
		select {
		case <-ch:
		case <-ctx.Done():
			errs = append(errs, fmt.Errorf("onnx worker still draining in-flight calls: %w", ctx.Err()))
			return errors.Join(errs...)
		}
	}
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

// ResidentMemoryBreakdown returns an atomic single-lock split of active ONNX
// worker memory across retrieval (embedding/reranker) and non-retrieval (OCR)
// models. Never spawns Python or fakes non-zero numbers.
func (a *ONNXAdapter) ResidentMemoryBreakdown() ONNXResidentMemoryBreakdown {
	if a == nil {
		return ONNXResidentMemoryBreakdown{}
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	var out ONNXResidentMemoryBreakdown
	seenActive := make(map[string]struct{})
	seenRetrieval := make(map[string]struct{})
	seenNonRetrieval := make(map[string]struct{})
	addModels := func(models map[string]bool) {
		for modelID, loaded := range models {
			if !loaded {
				continue
			}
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
	}
	if a.cmd != nil && a.serverURL != "" {
		addModels(a.loadedModels)
	}
	for inst := range a.draining {
		if inst != nil && inst.cmd != nil && inst.serverURL != "" {
			addModels(inst.loadedModels)
		}
	}
	slices.Sort(out.ActiveModels)
	slices.Sort(out.RetrievalModels)
	slices.Sort(out.NonRetrievalModels)
	return out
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
	if a.closed {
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
	if a.closed {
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
	a.launchMu.Lock()
	defer a.launchMu.Unlock()

	a.mu.Lock()
	if a.closed || a.cmd == nil || (a.hasRunningAccel && a.runningAccel == enabled) {
		a.mu.Unlock()
		return
	}
	stopInst, legacyCmd, legacyExited := a.detachActiveServerLocked(true)
	a.mu.Unlock()

	if stopInst != nil {
		defer a.stopWg.Done()
		stopCtx, cancel := context.WithTimeout(context.Background(), a.effectiveGracefulStopTimeout())
		defer cancel()
		_ = a.stopProcess(stopCtx, stopInst.cmd, stopInst.exited)
		return
	}
	if legacyCmd != nil {
		defer a.stopWg.Done()
		stopCtx, cancel := context.WithTimeout(context.Background(), a.effectiveGracefulStopTimeout())
		defer cancel()
		_ = a.stopProcess(stopCtx, legacyCmd, legacyExited)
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

	baseURL, token, inst, releaseCall, err := a.acquireServer(ctx)
	if err != nil {
		return OCRResult{}, err
	}
	defer releaseCall()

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

	resp, err := a.client.Do(httpReq)
	if err != nil {
		return OCRResult{}, fmt.Errorf("%w: OCR request failed: %w", ErrONNXServerFailed, err)
	}
	defer func() { _ = resp.Body.Close() }()

	rawBody, readErr := io.ReadAll(io.LimitReader(resp.Body, MaxONNXResponseBytes+1))
	if readErr != nil {
		return OCRResult{}, fmt.Errorf("%w: read OCR response: %w", ErrONNXServerFailed, readErr)
	}
	if len(rawBody) > MaxONNXResponseBytes {
		return OCRResult{}, fmt.Errorf("%w: OCR response exceeded size limit", ErrONNXServerFailed)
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
	return result, nil
}

// Close shuts down the retrieval proxy, cancels any in-flight worker startups,
// and terminates and reaps all starting, active, and draining onnx_server.py
// child processes and process groups cleanly.
func (a *ONNXAdapter) Close(ctx context.Context) error {
	if a == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	type processRef struct {
		cmd    *exec.Cmd
		exited chan struct{}
	}
	var (
		firstClose   bool
		proxySrv     *http.Server
		toStop       []processRef
		startingRefs []processRef
		workersDone  chan struct{}
	)

	a.mu.Lock()
	firstClose = !a.closed
	a.closed = true
	_, closeCancel := a.ensureCloseContextLocked()
	closeCancel()
	if a.workersDone == nil {
		a.workersDone = make(chan struct{})
		if !firstClose {
			// Struct had closed=true set directly without going through Close;
			// wait on any pre-existing stopWg entries once.
			wd := a.workersDone
			go func() {
				a.stopWg.Wait()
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
				a.activeInst.stopping = true
				toStop = append(toStop, processRef{cmd: a.activeInst.cmd, exited: a.activeInst.exited})
			}
		} else if a.cmd != nil {
			toStop = append(toStop, processRef{cmd: a.cmd, exited: a.exited})
		}
		a.clearServerLocked()
		for inst := range a.draining {
			if inst != nil && !inst.stopping {
				inst.stopping = true
				toStop = append(toStop, processRef{cmd: inst.cmd, exited: inst.exited})
			}
		}
		a.draining = nil
		for inst := range a.starting {
			if inst != nil {
				inst.stopping = true
				startingRefs = append(startingRefs, processRef{cmd: inst.cmd, exited: inst.exited})
			}
		}
		a.starting = nil
		if len(toStop) > 0 {
			a.stopWg.Add(len(toStop))
		}
	}
	a.mu.Unlock()

	if !firstClose {
		a.detachArbiter()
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

	a.detachArbiter()

	allRefs := make([]processRef, 0, len(toStop)+len(startingRefs))
	allRefs = append(allRefs, toStop...)
	allRefs = append(allRefs, startingRefs...)

	// Signal every active, draining, and starting worker immediately before
	// waiting or shutting down the proxy so termination is triggered even if
	// ctx is already canceled.
	for _, ref := range allRefs {
		if ref.cmd != nil {
			_ = process.Signal(ref.cmd, syscall.SIGTERM)
		}
	}

	stopErrCh := make(chan error, len(toStop))
	for _, ref := range toStop {
		go func(r processRef) {
			defer a.stopWg.Done()
			stopCtx, cancel := context.WithTimeout(context.Background(), a.effectiveGracefulStopTimeout())
			defer cancel()
			if err := a.stopProcess(stopCtx, r.cmd, r.exited); err != nil {
				stopErrCh <- err
			}
		}(ref)
	}

	go func() {
		a.stopWg.Wait()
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
		for _, ref := range allRefs {
			if ref.cmd != nil {
				_ = process.Signal(ref.cmd, syscall.SIGKILL)
			}
		}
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
		for _, ref := range allRefs {
			if ref.cmd != nil {
				_ = process.Signal(ref.cmd, syscall.SIGKILL)
			}
		}
		if err := ctx.Err(); err != nil && !hasErr(err) {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func (a *ONNXAdapter) ensureCloseContextLocked() (context.Context, context.CancelFunc) {
	if a.closeCtx == nil {
		a.closeCtx, a.closeCancel = context.WithCancel(context.Background())
		if a.closed {
			a.closeCancel()
		}
	}
	return a.closeCtx, a.closeCancel
}

func (a *ONNXAdapter) isClosed() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.closed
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

		baseURL, token, inst, releaseCall, err := a.acquireServer(r.Context())
		if err != nil {
			writeONNXProxyError(w, http.StatusServiceUnavailable, "ONNX_SERVER_UNAVAILABLE", err.Error())
			return
		}
		defer releaseCall()

		callCtx, cancel := context.WithTimeout(r.Context(), a.requestTimeout)
		defer cancel()
		upReq, err := http.NewRequestWithContext(callCtx, http.MethodPost, baseURL+upstreamPath, bytes.NewReader(body))
		if err != nil {
			writeONNXProxyError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to build upstream request.")
			return
		}
		upReq.Header.Set("Content-Type", "application/json")
		upReq.Header.Set("Authorization", "Bearer "+token)

		upResp, err := a.client.Do(upReq)
		if err != nil {
			writeONNXProxyError(w, http.StatusBadGateway, "ONNX_UPSTREAM_FAILED", "Local ONNX server failed to respond.")
			return
		}
		defer func() { _ = upResp.Body.Close() }()

		respBody, readErr := io.ReadAll(io.LimitReader(upResp.Body, MaxONNXResponseBytes+1))
		if readErr != nil || len(respBody) > MaxONNXResponseBytes {
			writeONNXProxyError(w, http.StatusBadGateway, "ONNX_UPSTREAM_FAILED", "Local ONNX server response could not be read.")
			return
		}
		if upResp.StatusCode == http.StatusOK {
			var providerProbe struct {
				Provider string `json:"provider"`
			}
			provider := ""
			if json.Unmarshal(respBody, &providerProbe) == nil {
				provider = strings.TrimSpace(providerProbe.Provider)
			}
			a.recordModelLoaded(inst, requiredModelID, provider)
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(upResp.StatusCode)
		_, _ = w.Write(respBody)
	}
}

func (a *ONNXAdapter) recordModelLoaded(inst *onnxWorkerInstance, modelID, provider string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if inst != nil {
		if inst.loadedModels == nil {
			inst.loadedModels = make(map[string]bool)
		}
		inst.loadedModels[modelID] = true
	}
	if a.activeInst != inst || a.cmd == nil || a.serverURL == "" {
		return
	}
	if a.loadedModels == nil {
		a.loadedModels = make(map[string]bool)
	}
	a.loadedModels[modelID] = true
	if trimmed := strings.TrimSpace(provider); trimmed != "" {
		a.activeProvider = trimmed
	}
}

func (a *ONNXAdapter) detachActiveServerLocked(drainIfBusy bool) (stopInst *onnxWorkerInstance, legacyCmd *exec.Cmd, legacyExited chan struct{}) {
	if a.closed {
		return nil, nil, nil
	}
	inst := a.activeInst
	cmd := a.cmd
	exited := a.exited
	a.clearServerLocked()
	if inst != nil {
		if drainIfBusy && inst.inFlight > 0 {
			inst.stale = true
			if a.draining == nil {
				a.draining = make(map[*onnxWorkerInstance]struct{})
			}
			a.draining[inst] = struct{}{}
			return nil, nil, nil
		}
		if !inst.stopping {
			inst.stopping = true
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
	if arb := a.Arbiter(); arb != nil {
		if admErr := arb.CheckResidentAdmission(ModalityONNX); admErr != nil {
			return "", "", nil, nil, fmt.Errorf("%w: %w", ErrONNXServerFailed, admErr)
		}
	}
	desiredAccel := GetHardwareAccel(a.stateDir).Enabled

	// Fast path: reuse healthy running child if hardware accel setting matches.
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return "", "", nil, nil, errors.New("onnx adapter is closed")
	}
	if a.cmd != nil && a.serverURL != "" && a.hasRunningAccel && a.runningAccel == desiredAccel {
		active := a.activeInst
		a.inFlight++
		if active != nil {
			active.inFlight++
		}
		a.stopIdleTimerLocked()
		u, tok := a.serverURL, a.serverToken
		a.mu.Unlock()
		return u, tok, active, func() { a.releaseCall(active) }, nil
	}
	a.mu.Unlock()

	a.launchMu.Lock()
	defer a.launchMu.Unlock()

	desiredAccel = GetHardwareAccel(a.stateDir).Enabled
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return "", "", nil, nil, errors.New("onnx adapter is closed")
	}
	if a.cmd != nil && a.serverURL != "" {
		if a.hasRunningAccel && a.runningAccel == desiredAccel {
			active := a.activeInst
			a.inFlight++
			if active != nil {
				active.inFlight++
			}
			a.stopIdleTimerLocked()
			u, tok := a.serverURL, a.serverToken
			a.mu.Unlock()
			return u, tok, active, func() { a.releaseCall(active) }, nil
		}
		// Hardware acceleration preference toggled: detach current worker to stop
		// immediately if idle or drain cleanly if requests are still in flight.
		stopInst, legacyCmd, legacyExited := a.detachActiveServerLocked(true)
		a.mu.Unlock()
		if stopInst != nil {
			stopCtx, cancel := context.WithTimeout(context.Background(), a.effectiveGracefulStopTimeout())
			_ = a.stopProcess(stopCtx, stopInst.cmd, stopInst.exited)
			cancel()
			a.stopWg.Done()
		} else if legacyCmd != nil {
			stopCtx, cancel := context.WithTimeout(context.Background(), a.effectiveGracefulStopTimeout())
			_ = a.stopProcess(stopCtx, legacyCmd, legacyExited)
			cancel()
			a.stopWg.Done()
		}
	} else {
		a.mu.Unlock()
	}

	if arb := a.Arbiter(); arb != nil {
		if admErr := arb.CheckResidentAdmission(ModalityONNX); admErr != nil {
			return "", "", nil, nil, fmt.Errorf("%w: %w", ErrONNXServerFailed, admErr)
		}
	}
	started, err := a.startServerLocked(ctx, desiredAccel)
	if err != nil {
		return "", "", nil, nil, err
	}
	return started.serverURL, started.serverToken, started, func() { a.releaseCall(started) }, nil
}

func (a *ONNXAdapter) releaseCall(inst *onnxWorkerInstance) {
	var toStop *onnxWorkerInstance
	a.mu.Lock()
	if inst != nil && inst.inFlight > 0 {
		inst.inFlight--
	}
	if a.activeInst == inst {
		if a.inFlight > 0 {
			a.inFlight--
		}
		if a.inFlight == 0 && !a.closed && a.cmd != nil {
			a.resetIdleTimerLocked()
		}
	} else if !a.closed && inst != nil && inst.stale && inst.inFlight == 0 && !inst.stopping {
		inst.stopping = true
		a.stopWg.Add(1)
		toStop = inst
	}
	a.mu.Unlock()

	if toStop != nil {
		go func() {
			defer a.stopWg.Done()
			stopCtx, cancel := context.WithTimeout(context.Background(), a.effectiveGracefulStopTimeout())
			_ = a.stopProcess(stopCtx, toStop.cmd, toStop.exited)
			cancel()
			a.mu.Lock()
			delete(a.draining, toStop)
			a.mu.Unlock()
		}()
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
	if a.closed || a.cmd != expectedCmd || a.inFlight > 0 || (a.activeInst != nil && a.activeInst.inFlight > 0) {
		a.mu.Unlock()
		return
	}
	stopInst, legacyCmd, legacyExited := a.detachActiveServerLocked(false)
	a.mu.Unlock()

	if stopInst != nil {
		defer a.stopWg.Done()
		stopCtx, cancel := context.WithTimeout(context.Background(), a.effectiveGracefulStopTimeout())
		defer cancel()
		_ = a.stopProcess(stopCtx, stopInst.cmd, stopInst.exited)
		return
	}
	if legacyCmd != nil {
		defer a.stopWg.Done()
		stopCtx, cancel := context.WithTimeout(context.Background(), a.effectiveGracefulStopTimeout())
		defer cancel()
		_ = a.stopProcess(stopCtx, legacyCmd, legacyExited)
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

func (a *ONNXAdapter) startServerLocked(ctx context.Context, hardwareAccelEnabled bool) (*onnxWorkerInstance, error) {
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
	extraEnv := []string{
		"PYTHONNOUSERSITE=1",
		"PYTHONDONTWRITEBYTECODE=1",
		"PYTHONUTF8=1",
		"PYTHONIOENCODING=utf-8",
	}
	env := buildIsolatedCLIEnv(os.Environ(), extraEnv, py, a.extraPathDirs)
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

	// Check a.closed under a.mu immediately before process.Start and register
	// this startup attempt with stopWg so a concurrent Close cannot return nil
	// before this launch either aborts or terminates and reaps its child.
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		_ = stdoutPipe.Close()
		return nil, errors.New("onnx adapter is closed")
	}
	closeCtx, _ := a.ensureCloseContextLocked()
	a.stopWg.Add(1)
	a.mu.Unlock()

	startupTracked := true
	releaseStartupTrack := func() {
		if startupTracked {
			startupTracked = false
			a.stopWg.Done()
		}
	}
	defer releaseStartupTrack()

	if err := process.Start(cmd); err != nil {
		_ = stdoutPipe.Close()
		return nil, fmt.Errorf("%w: start onnx_server: %w", ErrONNXServerFailed, err)
	}

	exited := make(chan struct{})
	inst := &onnxWorkerInstance{
		cmd:          cmd,
		exited:       exited,
		serverToken:  token,
		accelEnabled: hardwareAccelEnabled,
		loadedModels: make(map[string]bool),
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
	// ready scanner is still reading.
	go func() {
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
		_ = process.Signal(cmd, syscall.SIGKILL)
		_ = process.WaitEmpty(cmd, 2*time.Second)
		process.Release(cmd)
		if !sentReady {
			if scanErr != nil {
				readErrCh <- scanErr
			} else {
				readErrCh <- errors.New("onnx_server exited before emitting ready event")
			}
		}
		a.mu.Lock()
		if a.activeInst == inst || a.cmd == cmd {
			a.clearServerLocked()
		}
		delete(a.starting, inst)
		delete(a.draining, inst)
		a.mu.Unlock()
	}()

	// Register the live starting worker before blocking on the ready handshake
	// so concurrent Close sees and signals this process immediately.
	a.mu.Lock()
	if a.closed {
		inst.stopping = true
		a.mu.Unlock()
		stopCtx, stopCancel := context.WithTimeout(context.Background(), a.effectiveGracefulStopTimeout())
		_ = a.stopProcess(stopCtx, cmd, exited)
		stopCancel()
		return nil, errors.New("onnx adapter closed during startup")
	}
	if a.starting == nil {
		a.starting = make(map[*onnxWorkerInstance]struct{})
	}
	a.starting[inst] = struct{}{}
	a.mu.Unlock()

	unregisterStarting := func() {
		a.mu.Lock()
		delete(a.starting, inst)
		a.mu.Unlock()
	}

	startCtx, cancel := context.WithTimeout(ctx, a.effectiveStartupTimeout())
	defer cancel()
	stopCloseCancel := context.AfterFunc(closeCtx, cancel)
	defer stopCloseCancel()

	var ready readyMsg
	select {
	case ready = <-readyCh:
	case readErr := <-readErrCh:
		unregisterStarting()
		stopCtx, stopCancel := context.WithTimeout(context.Background(), a.effectiveGracefulStopTimeout())
		_ = a.stopProcess(stopCtx, cmd, exited)
		stopCancel()
		if closeCtx.Err() != nil {
			return nil, errors.New("onnx adapter closed during startup")
		}
		return nil, fmt.Errorf("%w: %s", ErrONNXServerFailed, formatCLIExitError(readErr, stderrBuf.String()))
	case <-exited:
		unregisterStarting()
		if closeCtx.Err() != nil {
			return nil, errors.New("onnx adapter closed during startup")
		}
		return nil, fmt.Errorf("%w: exited during startup: %s", ErrONNXServerFailed, sanitizeCLIDiagnostic(stderrBuf.String()))
	case <-closeCtx.Done():
		unregisterStarting()
		stopCtx, stopCancel := context.WithTimeout(context.Background(), a.effectiveGracefulStopTimeout())
		_ = a.stopProcess(stopCtx, cmd, exited)
		stopCancel()
		return nil, errors.New("onnx adapter closed during startup")
	case <-startCtx.Done():
		unregisterStarting()
		stopCtx, stopCancel := context.WithTimeout(context.Background(), a.effectiveGracefulStopTimeout())
		_ = a.stopProcess(stopCtx, cmd, exited)
		stopCancel()
		if closeCtx.Err() != nil {
			return nil, errors.New("onnx adapter closed during startup")
		}
		return nil, fmt.Errorf("%w: startup timed out: %w", ErrONNXServerFailed, startCtx.Err())
	}

	rawURL := fmt.Sprintf("http://127.0.0.1:%d", ready.Port)
	validURL := validatedLoopbackHTTPURL(rawURL)
	if validURL == "" {
		unregisterStarting()
		stopCtx, stopCancel := context.WithTimeout(context.Background(), a.effectiveGracefulStopTimeout())
		_ = a.stopProcess(stopCtx, cmd, exited)
		stopCancel()
		return nil, fmt.Errorf("%w: server reported non-loopback address", ErrONNXServerFailed)
	}
	if arb := a.Arbiter(); arb != nil {
		if admErr := arb.CheckResidentAdmission(ModalityONNX); admErr != nil {
			unregisterStarting()
			stopCtx, stopCancel := context.WithTimeout(context.Background(), a.effectiveGracefulStopTimeout())
			_ = a.stopProcess(stopCtx, cmd, exited)
			stopCancel()
			return nil, fmt.Errorf("%w: %w", ErrONNXServerFailed, admErr)
		}
	}

	a.mu.Lock()
	delete(a.starting, inst)
	if a.closed || inst.stopping {
		inst.stopping = true
		a.mu.Unlock()
		stopCtx, stopCancel := context.WithTimeout(context.Background(), a.effectiveGracefulStopTimeout())
		_ = a.stopProcess(stopCtx, cmd, exited)
		stopCancel()
		return nil, errors.New("onnx adapter closed during startup")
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
	releaseStartupTrack()
	a.mu.Unlock()
	return inst, nil
}

func (a *ONNXAdapter) stopProcess(ctx context.Context, cmd *exec.Cmd, exited chan struct{}) error {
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
	_ = process.Signal(cmd, syscall.SIGTERM)
	if exited == nil {
		_ = process.Signal(cmd, syscall.SIGKILL)
		return nil
	}
	waitCtx, cancel := context.WithTimeout(ctx, a.effectiveGracefulStopTimeout())
	defer cancel()
	select {
	case <-exited:
		return nil
	case <-waitCtx.Done():
		_ = process.Signal(cmd, syscall.SIGKILL)
		killTimer := time.NewTimer(2 * time.Second)
		defer killTimer.Stop()
		select {
		case <-exited:
			return nil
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
	writeONNXProxyJSON(w, status, map[string]any{
		"error": map[string]string{
			"code":    code,
			"message": message,
		},
	})
}
