package daemon

import (
	"bytes"
	"context"
	"crypto/rand"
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
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

const (
	localMediaGatewayDirName      = "local-media"
	localMediaGatewayFileName     = "gateway.json"
	localMediaDefaultBindAddr     = "127.0.0.1:0"
	localMediaMaxCachedBytes      = 128 << 20 // 128 MiB bounded artifact cache on 24 GiB hosts (images + short clips)
	localMediaMaxCachedItems      = 32
	localMediaArtifactTTL         = 15 * time.Minute
	localMediaMaxJSONBodyBytes    = 24 << 20 // covers up to 16 MiB base64 reference image + prompt
	localMediaMaxMultipartBytes   = 20 << 20
	localMediaMaxMultipartParts   = 32
	localMediaMaxPendingVideoJobs = 4
	localMediaUnloadActionTimeout = 20 * time.Second
)

var localMediaIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{3,127}$`)

// LocalMediaGatewayDescriptor records the live loopback endpoint and Bearer
// token written to <StateDirectory>/local-media/gateway.json (mode 0600) so
// co-located TeamHub instances can relay large images without using the 4 MiB
// WebSocket control frame channel.
type LocalMediaGatewayDescriptor struct {
	URL        string `json:"url"`
	Token      string `json:"token"`
	ComputerID string `json:"computer_id,omitempty"`
	PID        int    `json:"pid"`
	UpdatedAt  string `json:"updated_at"`
}

// LocalMediaJobRecord captures the status and integrity metadata of one local
// image or video generation job. Raw media bytes live in the bounded artifact
// store and are fetched separately via GET /v1/local-media/artifacts/{artifactId}.
type LocalMediaJobRecord struct {
	RequestID              string              `json:"request_id"`
	Modality               string              `json:"modality,omitempty"`
	Model                  string              `json:"model"`
	Status                 string              `json:"status"`
	Width                  int                 `json:"width,omitempty"`
	Height                 int                 `json:"height,omitempty"`
	FPS                    int                 `json:"fps,omitempty"`
	DurationSeconds        int                 `json:"duration_seconds,omitempty"`
	NumFrames              int                 `json:"num_frames,omitempty"`
	Steps                  int                 `json:"steps,omitempty"`
	Seed                   *int64              `json:"seed,omitempty"`
	SizeBytes              int                 `json:"size_bytes,omitempty"`
	SHA256                 string              `json:"sha256,omitempty"`
	ContentType            string              `json:"content_type,omitempty"`
	ArtifactID             string              `json:"artifact_id,omitempty"`
	ArbiterStrategy        multimodal.Strategy `json:"arbiter_strategy,omitempty"`
	YieldedModels          []string            `json:"yielded_models,omitempty"`
	YieldReason            string              `json:"yield_reason,omitempty"`
	DurationMs             int64               `json:"duration_ms,omitempty"`
	PrequantQuantBits      int                 `json:"prequant_quant_bits,omitempty"`
	SmallTextEncoderActive bool                `json:"small_text_encoder_active,omitempty"`
	Error                  string              `json:"error,omitempty"`
	CreatedAt              string              `json:"created_at"`
}

type cachedLocalMediaArtifact struct {
	id          string
	contentType string
	data        []byte
	createdAt   time.Time
}

// LocalMediaOptions configures LocalMediaService and its loopback HTTP gateway.
type LocalMediaOptions struct {
	Arbiter                 *multimodal.MemoryArbiter
	MFlux                   *multimodal.MFluxAdapter
	WanVideo                *multimodal.WanVideoAdapter
	ONNX                    *multimodal.ONNXAdapter
	Manager                 *multimodal.Manager
	ExtraPathDirs           []string
	StateDirectory          string
	ComputerID              string
	BaseDirectory           string
	ToolsDirectory          string
	PythonPath              string
	PythonResolver          func() string
	OMLXRunningProbe        func() bool
	OMLXRunningProbeContext func(ctx context.Context) bool
	OnOMLXControl           func(ctx context.Context, action string) error
	EngineTelemetryScraper  func(ctx context.Context) (localmodels.EngineTelemetrySnapshot, error)
	ListenAddress           string
	BearerToken             string
	MaxCachedBytes          int
	MaxPendingVideoJobs     int
	ArtifactTTL             time.Duration
	Now                     func() time.Time
}

// LocalMediaService owns 24 GiB multimodal arbitration, on-demand mflux image
// generation, exclusive Wan2.1 local video generation, companion non-LLM
// engine/model package management, bounded artifact caching, and an
// owner-authenticated loopback HTTP gateway.
type LocalMediaService struct {
	arbiter                *multimodal.MemoryArbiter
	yieldPublisher         *localmodels.MemoryArbiterYieldPublisher
	arbiterEventSink       atomic.Pointer[func(multimodal.ArbiterEvent)]
	mflux                  *multimodal.MFluxAdapter
	wanVideo               *multimodal.WanVideoAdapter
	onnx                   *multimodal.ONNXAdapter
	manager                *multimodal.Manager
	omlxRunningProbe       func() bool
	omlxRunningProbeCtx    func(ctx context.Context) bool
	onOMLXControl          func(ctx context.Context, action string) error
	engineTelemetryScraper func(ctx context.Context) (localmodels.EngineTelemetrySnapshot, error)
	audioMemoryProbe       func() (uint64, []string)
	stateDirectory         string
	computerID             string
	onnxInstanceID         string
	listenAddress          string
	bearerToken            string
	maxCachedBytes         int
	maxPendingVideoJobs    int
	artifactTTL            time.Duration
	now                    func() time.Time

	serviceCtx    context.Context
	serviceCancel context.CancelFunc
	videoWG       sync.WaitGroup
	onnxSyncMu    sync.Mutex

	mu               sync.Mutex
	closed           bool
	listener         net.Listener
	server           *http.Server
	gatewayURL       string
	descriptorPath   string
	pendingVideoJobs int
	jobs             map[string]LocalMediaJobRecord
	jobOrder         []string
	artifacts        map[string]cachedLocalMediaArtifact
	artifactOrder    []string
	cachedBytes      int
}

type localModelSnapshotReader interface {
	Snapshot() *wire.LocalModelsSnapshot
}

type localModelPythonProvider interface {
	ManagedPythonPath() string
}

type localModelEngineTelemetryScraper interface {
	ScrapeEngineTelemetry(ctx context.Context) (localmodels.EngineTelemetrySnapshot, error)
}

type localModelPinnedChecker interface {
	IsModelPinned(modelID string) bool
}

type localModelAuxiliaryFootprintProvider interface {
	LoadedAuxiliaryModels() []localmodels.AuxiliaryModelFootprint
}

// NewLocalMediaService builds a LocalMediaService with safe 24 GiB defaults.
func NewLocalMediaService(opts LocalMediaOptions) (*LocalMediaService, error) {
	arbiter := opts.Arbiter
	if arbiter == nil {
		hostTotal, hostMetal := localmodels.DetectHostUnifiedMemory()
		arbiter = multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
			HostTotalMemoryBytes:     hostTotal,
			HostMetalWorkingSetBytes: hostMetal,
			PinnedBytes:              multimodal.DefaultPinnedReserveBytes,
		})
	}
	extraPathDirs := append(slices.Clone(opts.ExtraPathDirs), multimodal.DefaultUserBinDirs()...)
	manager := opts.Manager
	if manager == nil && strings.TrimSpace(opts.StateDirectory) != "" {
		mgr, mgrErr := multimodal.NewManager(multimodal.ManagerConfig{
			StateDirectory:       opts.StateDirectory,
			BaseDirectory:        opts.BaseDirectory,
			ToolsDirectory:       opts.ToolsDirectory,
			PythonPath:           opts.PythonPath,
			PythonResolver:       opts.PythonResolver,
			ExtraPathDirs:        extraPathDirs,
			OnOMLXServiceControl: opts.OnOMLXControl,
		})
		if mgrErr != nil {
			slog.Warn("local_media.manager_init_failed", "error", mgrErr)
		} else {
			manager = mgr
		}
	}
	modelBaseDir := strings.TrimSpace(opts.BaseDirectory)
	if manager != nil {
		extraPathDirs = append(slices.Clone(manager.ManagedBinDirs()), extraPathDirs...)
		if modelBaseDir == "" {
			modelBaseDir = manager.BaseDirectory()
		}
	}
	mflux := opts.MFlux
	if mflux == nil {
		var err error
		mflux, err = multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
			BinaryPath:                   strings.TrimSpace(os.Getenv("LINGER_LOCAL_MEDIA_MFLUX_BIN")),
			ExtraPathDirs:                extraPathDirs,
			ModelBaseDir:                 modelBaseDir,
			Arbiter:                      arbiter,
			RequireVerifiedSecurityFloor: true,
		})
		if err != nil {
			return nil, err
		}
	}
	wanVideo := opts.WanVideo
	if wanVideo == nil {
		var err error
		wanVideo, err = multimodal.NewWanVideoAdapter(multimodal.WanVideoConfig{
			BinaryPath:    strings.TrimSpace(os.Getenv("LINGER_LOCAL_MEDIA_WAN_BIN")),
			ModelDir:      strings.TrimSpace(os.Getenv("LINGER_LOCAL_MEDIA_WAN_MODEL_DIR")),
			ModelBaseDir:  modelBaseDir,
			ExtraPathDirs: extraPathDirs,
			Arbiter:       arbiter,
		})
		if err != nil {
			return nil, err
		}
	}
	onnxAdapter := opts.ONNX
	if onnxAdapter == nil {
		var err error
		onnxAdapter, err = multimodal.NewONNXAdapter(multimodal.ONNXConfig{
			StateDirectory: opts.StateDirectory,
			BaseDirectory:  modelBaseDir,
			ToolsDirectory: opts.ToolsDirectory,
			ExtraPathDirs:  extraPathDirs,
			Arbiter:        arbiter,
		})
		if err != nil {
			return nil, err
		}
	} else if arbiter != nil {
		onnxAdapter.AttachArbiter(arbiter)
	}
	listenAddr := strings.TrimSpace(opts.ListenAddress)
	if listenAddr == "" {
		listenAddr = strings.TrimSpace(os.Getenv("LINGER_LOCAL_MEDIA_GATEWAY_ADDR"))
	}
	if listenAddr == "" {
		listenAddr = localMediaDefaultBindAddr
	}
	if err := validateLoopbackBindAddr(listenAddr); err != nil {
		return nil, err
	}
	token := strings.TrimSpace(opts.BearerToken)
	if token == "" {
		generated, err := randomHexToken(32)
		if err != nil {
			return nil, fmt.Errorf("generate local media gateway token: %w", err)
		}
		token = generated
	}
	maxCached := opts.MaxCachedBytes
	if maxCached <= 0 {
		maxCached = localMediaMaxCachedBytes
	}
	maxPendingVideos := opts.MaxPendingVideoJobs
	if maxPendingVideos <= 0 {
		maxPendingVideos = localMediaMaxPendingVideoJobs
	}
	ttl := opts.ArtifactTTL
	if ttl <= 0 {
		ttl = localMediaArtifactTTL
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	instanceID, err := randomHexToken(12)
	if err != nil {
		instanceID = fmt.Sprintf("onnx-%d-%d", os.Getpid(), time.Now().UnixNano())
	}
	serviceCtx, serviceCancel := context.WithCancel(context.Background())
	svc := &LocalMediaService{
		arbiter:                arbiter,
		mflux:                  mflux,
		wanVideo:               wanVideo,
		onnx:                   onnxAdapter,
		manager:                manager,
		omlxRunningProbe:       opts.OMLXRunningProbe,
		omlxRunningProbeCtx:    opts.OMLXRunningProbeContext,
		onOMLXControl:          opts.OnOMLXControl,
		engineTelemetryScraper: opts.EngineTelemetryScraper,
		stateDirectory:         strings.TrimSpace(opts.StateDirectory),
		computerID:             strings.TrimSpace(opts.ComputerID),
		onnxInstanceID:         instanceID,
		listenAddress:          listenAddr,
		bearerToken:            token,
		maxCachedBytes:         maxCached,
		maxPendingVideoJobs:    maxPendingVideos,
		artifactTTL:            ttl,
		now:                    nowFn,
		serviceCtx:             serviceCtx,
		serviceCancel:          serviceCancel,
		jobs:                   make(map[string]LocalMediaJobRecord),
		artifacts:              make(map[string]cachedLocalMediaArtifact),
	}
	if manager != nil {
		manager.SetOnAsyncActionSettled(func(_ multimodal.ManagerActionRequest, _ error) {
			svc.SyncONNXRetrievalFallback()
		})
	}
	if arbiter != nil {
		if strings.TrimSpace(opts.StateDirectory) != "" {
			svc.yieldPublisher = localmodels.NewDaemonMemoryArbiterYieldPublisher(opts.StateDirectory, func() bool {
				return arbiter.AllowModelExecution("", true) == nil && !arbiter.AllowSpeculativeWarmup()
			})
		}
		arbiter.SetOnEvent(func(ev multimodal.ArbiterEvent) {
			svc.yieldPublisher.ObserveArbiterYield(localmodels.MemoryArbiterYieldStrategy(ev.Kind), "")
			if fnPtr := svc.arbiterEventSink.Load(); fnPtr != nil && *fnPtr != nil {
				(*fnPtr)(ev)
			}
		})
	}
	return svc, nil
}

func resolveDefaultLocalMedia(explicit *LocalMediaService, stateDirectory string, lib LocalModelLibrary) *LocalMediaService {
	if explicit != nil {
		return explicit
	}
	if strings.TrimSpace(stateDirectory) == "" && lib == nil {
		return nil
	}
	hostTotal, hostMetal := localmodels.DetectHostUnifiedMemory()
	var arbiter *multimodal.MemoryArbiter
	var llmCtrl multimodal.LLMController
	if lib != nil {
		snapReader, hasSnap := lib.(localModelSnapshotReader)
		snapCtrl := multimodal.NewSnapshotLLMController(
			func() *wire.LocalModelsSnapshot {
				if !hasSnap {
					return nil
				}
				return snapReader.Snapshot()
			},
			func(ctx context.Context, modelID string) error {
				if arbiter != nil && arbiter.HasActiveModelUseLease(modelID, localmodels.NormalizeOMLXModelID(modelID)) {
					return fmt.Errorf("local LLM unload refused (%s): model has active inference requests", localmodels.CodeModelBusy)
				}
				deadline := time.Now().Add(localMediaUnloadActionTimeout)
				if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
					deadline = d
				}
				refusal, answered := lib.Act(ctx, localmodels.Action{
					Name:  localmodels.ActionUnload,
					Model: modelID,
				}, deadline)
				if !answered {
					return errors.New("timed out waiting for local LLM unload")
				}
				if refusal != nil {
					return fmt.Errorf("local LLM unload refused (%s): %s", refusal.Code, refusal.Detail)
				}
				return nil
			},
		)
		if pinnedChecker, ok := lib.(localModelPinnedChecker); ok {
			snapCtrl.WithPinnedCheck(pinnedChecker.IsModelPinned)
		}
		if auxProv, ok := lib.(localModelAuxiliaryFootprintProvider); ok {
			snapCtrl.WithAuxiliaryModels(func() []multimodal.LoadedModelInfo {
				auxList := auxProv.LoadedAuxiliaryModels()
				if len(auxList) == 0 {
					return nil
				}
				out := make([]multimodal.LoadedModelInfo, 0, len(auxList))
				for _, aux := range auxList {
					out = append(out, multimodal.LoadedModelInfo{
						ID:          aux.ID,
						Engine:      aux.Engine,
						MemoryBytes: aux.MemoryBytes,
						Pinned:      aux.Pinned,
						State:       aux.State,
					})
				}
				return out
			})
		}
		llmCtrl = snapCtrl
	}
	arbiter = multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes:     hostTotal,
		HostMetalWorkingSetBytes: hostMetal,
		PinnedBytes:              multimodal.DefaultPinnedReserveBytes,
		LLM:                      llmCtrl,
	})
	var pythonResolver func() string
	var engineTelemetryScraper func(ctx context.Context) (localmodels.EngineTelemetrySnapshot, error)
	if lib != nil {
		if pyProvider, ok := lib.(localModelPythonProvider); ok {
			pythonResolver = pyProvider.ManagedPythonPath
		}
		if scraper, ok := lib.(localModelEngineTelemetryScraper); ok {
			engineTelemetryScraper = scraper.ScrapeEngineTelemetry
		}
	}
	svc, err := NewLocalMediaService(LocalMediaOptions{
		Arbiter:                arbiter,
		StateDirectory:         stateDirectory,
		PythonResolver:         pythonResolver,
		EngineTelemetryScraper: engineTelemetryScraper,
	})
	if err != nil {
		slog.Warn("local_media.init_failed", "error", err)
		return nil
	}
	return svc
}

// Start binds the loopback HTTP LocalMediaGateway and publishes its descriptor
// file when StateDirectory is set. Calling Start when already started is a no-op.
func (s *LocalMediaService) Start() error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	if s.listener != nil {
		s.mu.Unlock()
		return nil
	}
	ln, err := net.Listen("tcp", s.listenAddress)
	if err != nil {
		s.mu.Unlock()
		return fmt.Errorf("listen local media gateway on %s: %w", s.listenAddress, err)
	}
	url := "http://" + ln.Addr().String()
	srv := &http.Server{
		Handler:           s.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	s.listener = ln
	s.server = srv
	s.gatewayURL = url
	s.mu.Unlock()

	if s.stateDirectory != "" {
		if err := s.writeGatewayDescriptor(url); err != nil {
			s.mu.Lock()
			s.listener = nil
			s.server = nil
			s.gatewayURL = ""
			s.mu.Unlock()
			_ = ln.Close()
			return fmt.Errorf("write local media gateway descriptor: %w", err)
		}
	}

	go func() {
		if serveErr := srv.Serve(ln); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			slog.Warn("local_media.gateway_stopped", "error", serveErr)
		}
	}()
	if s.manager != nil {
		if preErr := s.manager.PrewarmExtracted(); preErr != nil {
			slog.Debug("local_media.manager_prewarm_failed", "error", preErr)
		}
	}
	s.SyncONNXRetrievalFallback()
	return nil
}

// SetComputerID binds this gateway instance to a specific Local Computer ID
// and refreshes gateway.json if the loopback HTTP gateway is already running.
func (s *LocalMediaService) SetComputerID(computerID string) {
	if s == nil {
		return
	}
	trimmed := strings.TrimSpace(computerID)
	s.mu.Lock()
	if s.computerID == trimmed {
		s.mu.Unlock()
		return
	}
	s.computerID = trimmed
	url := s.gatewayURL
	closed := s.closed
	s.mu.Unlock()
	if !closed && url != "" && s.stateDirectory != "" {
		if err := s.writeGatewayDescriptor(url); err != nil {
			slog.Warn("local_media.gateway_descriptor_refresh_failed", "error", err)
		}
	}
}

// SyncONNXRetrievalFallback reconciles the cross-platform ONNX retrieval
// fallback descriptor at <stateDir>/local-models/omlx-runtime.json whenever
// oMLX is not active and ONNX embedding or reranking weights are installed.
func (s *LocalMediaService) SyncONNXRetrievalFallback() {
	if s == nil || s.onnx == nil || strings.TrimSpace(s.stateDirectory) == "" {
		return
	}
	s.onnxSyncMu.Lock()
	defer s.onnxSyncMu.Unlock()

	s.mu.Lock()
	closed := s.closed
	s.mu.Unlock()
	if closed {
		return
	}
	omlxActive := s.OMLXRunningContext(s.serviceCtx)
	localModelsStateDir := filepath.Join(filepath.Clean(s.stateDirectory), "local-models")

	st := s.onnx.Status()
	hasRetrievalWeights := st.Installed && (st.EmbeddingInstalled || st.RerankInstalled)
	var baseURL, token string
	if !omlxActive && hasRetrievalWeights {
		var err error
		baseURL, token, err = s.onnx.StartRetrievalProxy()
		if err != nil {
			slog.Warn("local_media.onnx_retrieval_proxy_start_failed", "error", err)
			return
		}
	}
	if _, err := localmodels.SyncONNXRetrievalFallbackDescriptor(localmodels.ONNXRetrievalFallbackOptions{
		StateDirectory:  localModelsStateDir,
		BaseURL:         baseURL,
		APIKey:          token,
		EmbeddingModel:  st.EmbeddingModel,
		RerankModel:     st.RerankModel,
		OMLXActive:      omlxActive,
		OMLXActiveProbe: func() bool { return s.OMLXRunningContext(s.serviceCtx) },
		OwnerID:         s.onnxInstanceID,
		Now:             s.now,
	}); err != nil {
		slog.Warn("local_media.onnx_retrieval_descriptor_sync_failed", "error", err)
	}
}

// GatewayURL returns the active loopback base URL, or empty if not started.
func (s *LocalMediaService) GatewayURL() string {
	if s == nil {
		return ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.gatewayURL
}

// BearerToken returns the per-process loopback Bearer token for the gateway.
func (s *LocalMediaService) BearerToken() string {
	if s == nil {
		return ""
	}
	return s.bearerToken
}

// SetOMLXController wires live oMLX running status and start/stop control after
// daemon startup initializes both LocalMediaService and OMLXBackend.
func (s *LocalMediaService) SetOMLXController(
	runningProbe func() bool,
	controlFn func(ctx context.Context, action string) error,
) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.omlxRunningProbe = runningProbe
	s.onOMLXControl = controlFn
	s.mu.Unlock()
	s.SyncONNXRetrievalFallback()
}

// SetOMLXRunningProbeContext wires a caller-context-aware oMLX running probe
// so status and telemetry paths never outlive short caller deadlines on a
// stalled loopback /health endpoint.
func (s *LocalMediaService) SetOMLXRunningProbeContext(fn func(ctx context.Context) bool) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.omlxRunningProbeCtx = fn
	s.mu.Unlock()
}

// SetEngineTelemetryScraper replaces the engine telemetry scraper used for live
// retrieval residency reconciliation (e.g., to track dynamically started oMLX
// backends after daemon startup without restarting the daemon).
func (s *LocalMediaService) SetEngineTelemetryScraper(fn func(ctx context.Context) (localmodels.EngineTelemetrySnapshot, error)) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.engineTelemetryScraper = fn
	s.mu.Unlock()
}

// SetAudioMemoryProbe wires live resident audio memory (Sherpa-ONNX + MLX Audio)
// reporting into the unified memory arbiter snapshot without spawning Python.
func (s *LocalMediaService) SetAudioMemoryProbe(fn func() (uint64, []string)) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.audioMemoryProbe = fn
	s.mu.Unlock()
}

// StatusPayload returns a lightweight JSON-friendly summary of local media
// presets, mflux/Wan2.1 installation state, companion package engine/model
// status, and 24 GiB MemoryArbiter state suitable for control-plane frames.
func (s *LocalMediaService) StatusPayload() map[string]any {
	return s.StatusPayloadContext(context.Background())
}

// Arbiter returns the MemoryArbiter coordinating unified memory for this
// local media service, or nil when unconfigured.
func (s *LocalMediaService) Arbiter() *multimodal.MemoryArbiter {
	if s == nil {
		return nil
	}
	return s.arbiter
}

// ArbiterStatus returns the current multimodal MemoryArbiter snapshot without
// performing any subprocess or network I/O.
func (s *LocalMediaService) ArbiterStatus() (multimodal.ArbiterStatus, bool) {
	if s == nil || s.arbiter == nil {
		return multimodal.ArbiterStatus{}, false
	}
	return s.arbiter.Status(), true
}

// OMLXRunning reports whether the configured oMLX probe currently observes a
// running oMLX engine instance.
func (s *LocalMediaService) OMLXRunning() bool {
	return s.OMLXRunningContext(context.Background())
}

// OMLXRunningContext reports whether the configured oMLX probe observes a
// running oMLX engine instance while respecting ctx cancellation and deadlines.
func (s *LocalMediaService) OMLXRunningContext(ctx context.Context) bool {
	if s == nil {
		return false
	}
	if ctx != nil && ctx.Err() != nil {
		return false
	}
	s.mu.Lock()
	probeCtx := s.omlxRunningProbeCtx
	probe := s.omlxRunningProbe
	s.mu.Unlock()
	if probeCtx != nil {
		if ctx == nil {
			ctx = context.Background()
		}
		return probeCtx(ctx)
	}
	if probe == nil {
		return false
	}
	return probe()
}

// ONNXResidentMemoryBreakdown returns an atomic single-lock breakdown of active
// ONNX worker memory split across retrieval (embedding/reranker) and
// non-retrieval (such as PP-OCRv6) models. Never spawns Python.
func (s *LocalMediaService) ONNXResidentMemoryBreakdown() multimodal.ONNXResidentMemoryBreakdown {
	if s == nil || s.onnx == nil {
		return multimodal.ONNXResidentMemoryBreakdown{}
	}
	return s.onnx.ResidentMemoryBreakdown()
}

// ONNXRetrievalResidentMemory returns estimated resident RAM held specifically
// by currently loaded ONNX retrieval models (embedding and reranker), or 0 when
// the ONNX worker is idle/stopped. Never spawns Python.
func (s *LocalMediaService) ONNXRetrievalResidentMemory() (uint64, []string) {
	b := s.ONNXResidentMemoryBreakdown()
	if len(b.RetrievalModels) == 0 {
		return 0, nil
	}
	return b.RetrievalBytes, b.RetrievalModels
}

// ONNXNonRetrievalResidentMemory returns estimated resident RAM held by active
// non-retrieval ONNX models (such as PP-OCRv6), excluding retrieval models so
// hardware monitor reconciliation never double-counts them.
func (s *LocalMediaService) ONNXNonRetrievalResidentMemory() uint64 {
	return s.ONNXResidentMemoryBreakdown().NonRetrievalBytes
}

const pinnedRetrievalProbeTimeout = 600 * time.Millisecond

func (s *LocalMediaService) reconcilePinnedRetrievalResidency(
	ctx context.Context,
	mgrStatus *multimodal.ManagerStatus,
	onnxBreakdown multimodal.ONNXResidentMemoryBreakdown,
) (multimodal.ReconciledPinnedRetrieval, *localmodels.EngineOMLXRuntimeStatus, bool) {
	if s == nil {
		return multimodal.ReconcilePinnedRetrieval(multimodal.OMLXRetrievalObservation{Known: false}, onnxBreakdown), nil, false
	}
	s.mu.Lock()
	hasProbe := s.omlxRunningProbeCtx != nil || s.omlxRunningProbe != nil
	scraper := s.engineTelemetryScraper
	s.mu.Unlock()

	hasManagedOMLXInventory := false
	omlxInstalledInMgr := false
	installedOMLXRetrievalCount := 0
	if mgrStatus != nil {
		for _, eng := range mgrStatus.Engines {
			if eng.ID == "omlx" {
				hasManagedOMLXInventory = true
				omlxInstalledInMgr = eng.Installed
				break
			}
		}
		for _, mdl := range mgrStatus.Models {
			if mdl.Modality == "retrieval" && mdl.Engine == "omlx" && mdl.Installed {
				installedOMLXRetrievalCount++
			}
		}
	}

	var (
		omlxObs       multimodal.OMLXRetrievalObservation
		scrapedOMLX   *localmodels.EngineOMLXRuntimeStatus
		scrapeInvoked bool
	)
	if scraper != nil {
		scrapeInvoked = true
		probeCtx := ctx
		if probeCtx == nil {
			probeCtx = context.Background()
		}
		boundedCtx, cancel := context.WithTimeout(probeCtx, pinnedRetrievalProbeTimeout)
		snap, err := scraper(boundedCtx)
		cancel()
		if snap.OMLX != nil {
			copied := *snap.OMLX
			scrapedOMLX = &copied
		}
		switch {
		case err != nil:
			omlxObs = multimodal.OMLXRetrievalObservation{Known: false}
		case snap.OMLX != nil:
			omlxObs = multimodal.ObserveOMLXRetrievalFromStatus(snap.OMLX)
		case hasProbe:
			if !s.OMLXRunningContext(probeCtx) {
				omlxObs = multimodal.OMLXRetrievalObservation{Known: true, Bytes: 0, Measured: true}
			} else {
				omlxObs = multimodal.OMLXRetrievalObservation{Known: false}
			}
		case hasManagedOMLXInventory && (!omlxInstalledInMgr || installedOMLXRetrievalCount == 0):
			omlxObs = multimodal.OMLXRetrievalObservation{Known: true, Bytes: 0, Measured: true}
		default:
			omlxObs = multimodal.OMLXRetrievalObservation{Known: false}
		}
	} else {
		switch {
		case hasProbe && !s.OMLXRunningContext(ctx):
			omlxObs = multimodal.OMLXRetrievalObservation{Known: true, Bytes: 0, Measured: true}
		case !hasProbe && hasManagedOMLXInventory && (!omlxInstalledInMgr || installedOMLXRetrievalCount == 0):
			omlxObs = multimodal.OMLXRetrievalObservation{Known: true, Bytes: 0, Measured: true}
		default:
			omlxObs = multimodal.OMLXRetrievalObservation{Known: false}
		}
	}

	return multimodal.ReconcilePinnedRetrieval(omlxObs, onnxBreakdown), scrapedOMLX, scrapeInvoked
}

// SetArbiterEventSink wires a structured event observer for MemoryArbiter
// SoftYield and ExclusiveLease transitions.
func (s *LocalMediaService) SetArbiterEventSink(fn func(multimodal.ArbiterEvent)) {
	if s == nil || s.arbiter == nil {
		return
	}
	if fn == nil {
		s.arbiterEventSink.Store(nil)
		return
	}
	s.arbiterEventSink.Store(&fn)
}

// HardwareAccelStatus returns the current hardware acceleration preference and
// host accelerator probe without spawning Python.
func (s *LocalMediaService) HardwareAccelStatus() multimodal.HardwareAccelStatus {
	if s == nil {
		return multimodal.GetHardwareAccel("")
	}
	if s.manager != nil {
		return s.manager.GetHardwareAccel()
	}
	return multimodal.GetHardwareAccel(s.stateDirectory)
}

// SetHardwareAccel persists the hardware acceleration toggle on this computer.
func (s *LocalMediaService) SetHardwareAccel(enabled bool) (multimodal.HardwareAccelStatus, error) {
	return s.SetHardwareAccelWithSeq(enabled, 0)
}

// SetHardwareAccelWithSeq persists the hardware acceleration toggle with
// monotonic sequence protection against out-of-order writes.
func (s *LocalMediaService) SetHardwareAccelWithSeq(enabled bool, seq int64) (multimodal.HardwareAccelStatus, error) {
	if s == nil {
		return multimodal.SetHardwareAccelWithSeq("", enabled, seq)
	}
	var (
		status multimodal.HardwareAccelStatus
		err    error
	)
	if s.manager != nil {
		status, err = s.manager.SetHardwareAccelWithSeq(enabled, seq)
	} else {
		status, err = multimodal.SetHardwareAccelWithSeq(s.stateDirectory, enabled, seq)
	}
	if err == nil && s.onnx != nil {
		s.onnx.ReloadHardwareAccel(status.Enabled)
	}
	return status, err
}

// StatusPayloadContext returns the live local multimodal status payload using ctx.
func (s *LocalMediaService) StatusPayloadContext(ctx context.Context) map[string]any {
	return s.statusPayloadWithManagerStatus(ctx, nil)
}

func (s *LocalMediaService) statusPayloadWithManagerStatus(ctx context.Context, precomputed *multimodal.ManagerStatus) map[string]any {
	if s == nil {
		return map[string]any{
			"available":            false,
			"installed":            false,
			"management_available": false,
			"platform_supported":   false,
			"models":               multimodal.BuiltinImagePresets(),
			"video_models":         multimodal.BuiltinVideoPresets(),
		}
	}
	mf := s.mflux.StatusContext(ctx)
	wv := s.wanVideo.Status()
	ox := s.onnx.Status()
	// Capture one consistent arbiter snapshot generation containing live LLMs,
	// active reservations, ONNX, and Audio resident providers together so
	// TotalResidentBytes and all breakdown fields come from a single generation.
	arb := s.arbiter.Status()
	var onnxBreakdown multimodal.ONNXResidentMemoryBreakdown
	if s.arbiter.HasResidentProviderForModality(multimodal.ModalityONNX) {
		onnxBreakdown = multimodal.ONNXBreakdownFromActiveModels(arb.ONNXActiveModels, arb.ONNXResidentBytes)
	} else if s.onnx != nil {
		onnxBreakdown = s.onnx.ResidentMemoryBreakdown()
		arb.ONNXResidentBytes = onnxBreakdown.TotalBytes
		arb.ONNXActiveModels = onnxBreakdown.ActiveModels
		arb.TotalResidentBytes = multimodal.ComputeArbiterTotalResidentBytes(arb, 0)
	}
	if !s.arbiter.HasResidentProviderForModality(multimodal.ModalityAudio) {
		s.mu.Lock()
		audioProbe := s.audioMemoryProbe
		s.mu.Unlock()
		if audioProbe != nil {
			audioBytes, audioModels := audioProbe()
			arb.AudioResidentBytes = audioBytes
			arb.AudioActiveModels = audioModels
			if arb.ActiveModality == string(multimodal.ModalityAudio) && arb.ActiveMultimodalBytes > 0 {
				arb.ActiveAudioOverlapBytes = multimodal.EstimateAudioLeaseOverlapBytes(audioBytes, audioModels)
			}
			arb.TotalResidentBytes = multimodal.ComputeArbiterTotalResidentBytes(arb, 0)
		}
	}
	// Merge an active Audio lease into audio_resident_bytes ONLY against its
	// matching audio provider overlap, preserving distinct resident audio
	// engines (such as Sherpa-ONNX alongside MLX Audio) without changing
	// TotalResidentBytes.
	if arb.ActiveModality == string(multimodal.ModalityAudio) && arb.ActiveMultimodalBytes > 0 {
		overlap := min(arb.ActiveAudioOverlapBytes, arb.AudioResidentBytes)
		nonOverlapping := arb.AudioResidentBytes - overlap
		arb.AudioResidentBytes = nonOverlapping + max(arb.ActiveMultimodalBytes, overlap)
		arb.ActiveMultimodalBytes = 0
		arb.ActiveAudioOverlapBytes = 0
	}
	if arb.ONNXResidentBytes > 0 || arb.AudioResidentBytes > 0 {
		arb.ResidentMemoryEstimated = true
	}
	var resolvedMgrStatus *multimodal.ManagerStatus
	if precomputed != nil {
		copied := *precomputed
		resolvedMgrStatus = &copied
	} else if s.manager != nil {
		if mgrStatus, err := s.manager.Status(ctx); err == nil {
			resolvedMgrStatus = &mgrStatus
		} else {
			slog.Debug("local_media.manager_status_failed", "error", err)
		}
	}
	reconciled, scrapedOMLX, scrapeInvoked := s.reconcilePinnedRetrievalResidency(ctx, resolvedMgrStatus, onnxBreakdown)
	if resolvedMgrStatus != nil {
		s.overlayLiveEngineStates(ctx, resolvedMgrStatus, mf.Running, wv.Running, ox.Running, scrapedOMLX, scrapeInvoked)
	}
	arb.PinnedResidentBytes = reconciled.ResidentBytes
	arb.PinnedResidentBasis = reconciled.Basis
	arb.PinnedActiveModels = reconciled.ActiveModels
	arb.ONNXRetrievalResidentBytes = reconciled.ONNXOverlapBytes

	payload := map[string]any{
		"available":            true,
		"installed":            mf.Installed,
		"install_hint":         mf.InstallHint,
		"running":              mf.Running,
		"attached":             mf.Attached,
		"active_model":         mf.ActiveModel,
		"idle_ttl_seconds":     mf.IdleTTLSeconds,
		"preset_availability":  mf.PresetAvailability,
		"gateway_url":          s.GatewayURL(),
		"arbiter":              arb,
		"models":               mf.Presets,
		"management_available": false,
		"platform_supported":   runtime.GOOS == "darwin" || runtime.GOOS == "linux" || runtime.GOOS == "windows",
		"hardware_accel":       s.HardwareAccelStatus(),
		"onnx":                 ox,
		"ocr":                  localMediaOCRStatus(ox, onnxBreakdown),
		"video": map[string]any{
			"installed":    wv.Installed,
			"install_hint": wv.InstallHint,
			"running":      wv.Running,
			"attached":     wv.Attached,
			"active_model": wv.ActiveModel,
			"models":       wv.Presets,
		},
		"video_models": wv.Presets,
	}
	applyMFluxSecurityStatusToPayload(payload, mf)
	if resolvedMgrStatus != nil {
		payload["management_available"] = true
		payload["platform_supported"] = resolvedMgrStatus.Platform.Supported
		payload["managed_engines"] = resolvedMgrStatus.Engines
		payload["managed_models"] = resolvedMgrStatus.Models
		if resolvedMgrStatus.CustomModels != nil {
			payload["custom_models"] = resolvedMgrStatus.CustomModels
		}
	}
	return payload
}

func (s *LocalMediaService) overlayLiveEngineStates(
	ctx context.Context,
	status *multimodal.ManagerStatus,
	mfluxRunning bool,
	wanRunning bool,
	onnxRunning bool,
	scrapedOMLX *localmodels.EngineOMLXRuntimeStatus,
	scrapeInvoked bool,
) {
	if status == nil {
		return
	}
	var omlxRunning bool
	switch {
	case scrapedOMLX != nil:
		omlxRunning = scrapedOMLX.Healthy || scrapedOMLX.ProcessRunning
	case !scrapeInvoked:
		omlxRunning = s.OMLXRunningContext(ctx)
	default:
		// Scrape already ran with caller ctx (e.g., returned no oMLX backend or
		// timed out); only probe when ctx is still live and no backend was scraped.
		omlxRunning = s.OMLXRunningContext(ctx)
	}
	for i := range status.Engines {
		switch status.Engines[i].ID {
		case "omlx":
			status.Engines[i].Running = omlxRunning
		case "mflux":
			status.Engines[i].Running = mfluxRunning
		case "mlx-video":
			status.Engines[i].Running = wanRunning
		case multimodal.ONNXEngineID:
			status.Engines[i].Running = onnxRunning
		}
	}
}

// Manage executes one owner-initiated non-LLM multimodal engine or model action
// (install/uninstall/start/stop/download/remove/cancel) via the companion manager.
func (s *LocalMediaService) Manage(ctx context.Context, rawPayload json.RawMessage) (map[string]any, error) {
	if s == nil || s.manager == nil {
		return nil, &multimodal.ManagerActionError{
			Code:    "MANAGER_UNAVAILABLE",
			Message: "Local multimodal management is not available on this computer.",
		}
	}
	var req multimodal.ManagerActionRequest
	if err := json.Unmarshal(rawPayload, &req); err != nil {
		return nil, &multimodal.ManagerActionError{
			Code:    "INVALID_REQUEST",
			Message: "Invalid multimodal management payload.",
		}
	}
	norm, err := multimodal.ValidateActionRequest(req)
	if err != nil {
		return nil, err
	}
	if norm.TargetType == "engine" && (norm.Action == "start" || norm.Action == "stop") {
		s.mu.Lock()
		ctrlFn := s.onOMLXControl
		s.mu.Unlock()
		if ctrlFn != nil {
			if err := ctrlFn(ctx, norm.Action); err != nil {
				var mmErr *multimodal.ManagerActionError
				if errors.As(err, &mmErr) {
					return nil, mmErr
				}
				return nil, &multimodal.ManagerActionError{
					Code:    "ENGINE_CONTROL_FAILED",
					Message: err.Error(),
				}
			}
			s.SyncONNXRetrievalFallback()
			return map[string]any{
				"accepted": true,
				"status":   s.StatusPayloadContext(ctx),
			}, nil
		}
	}
	mgrStatus, err := s.manager.Act(ctx, norm)
	if err != nil {
		return nil, err
	}
	s.SyncONNXRetrievalFallback()
	return map[string]any{
		"accepted": true,
		"status":   s.statusPayloadWithManagerStatus(ctx, &mgrStatus),
	}, nil
}

// OCR executes local PP-OCRv6 inference from a JSON control payload
// (`{image_base64, mime_type?, model?}`).
func (s *LocalMediaService) OCR(ctx context.Context, rawPayload json.RawMessage) (map[string]any, error) {
	if s == nil || s.onnx == nil {
		return nil, &multimodal.ManagerActionError{
			Code:    "OCR_UNAVAILABLE",
			Message: "Local OCR runtime is not configured on this computer.",
		}
	}
	var body struct {
		ImageBase64 string `json:"image_base64"`
		MimeType    string `json:"mime_type,omitempty"`
		Model       string `json:"model,omitempty"`
	}
	if len(rawPayload) == 0 || json.Unmarshal(rawPayload, &body) != nil {
		return nil, &multimodal.ManagerActionError{
			Code:    "INVALID_INPUT",
			Message: "Invalid local OCR request payload.",
		}
	}
	imgBytes, err := decodeBase64OCRImage(body.ImageBase64)
	if err != nil {
		_, code := classifyLocalMediaError(err)
		return nil, &multimodal.ManagerActionError{
			Code:    code,
			Message: err.Error(),
		}
	}
	res, err := s.onnx.OCR(ctx, multimodal.OCRRequest{
		ImageBytes: imgBytes,
		MimeType:   strings.TrimSpace(body.MimeType),
		Model:      strings.TrimSpace(body.Model),
	})
	if err != nil {
		_, code, msg := safeLocalMediaError(err)
		return nil, &multimodal.ManagerActionError{
			Code:    code,
			Message: msg,
		}
	}
	return map[string]any{
		"text":       res.Text,
		"lines":      res.Lines,
		"latency_ms": res.LatencyMs,
		"provider":   res.Provider,
		"model":      res.Model,
	}, nil
}

// ListCustomModels returns read-only custom model registrations (zero disk writes).
func (s *LocalMediaService) ListCustomModels(ctx context.Context) (map[string]any, error) {
	if s == nil || s.manager == nil {
		return map[string]any{
			"available": false,
			"models":    []multimodal.CustomModelView{},
		}, nil
	}
	models, err := s.manager.ListCustomModels(ctx)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"available": true,
		"models":    models,
	}, nil
}

// ProbeCustomModel inspects a remote HuggingFace/ModelScope repo tree.
func (s *LocalMediaService) ProbeCustomModel(ctx context.Context, rawPayload json.RawMessage) (map[string]any, error) {
	if s == nil || s.manager == nil {
		return nil, &multimodal.ManagerActionError{
			Code:    "MANAGER_UNAVAILABLE",
			Message: "Local multimodal management is not available on this computer.",
		}
	}
	var req multimodal.CustomModelProbeRequest
	if len(rawPayload) == 0 || json.Unmarshal(rawPayload, &req) != nil {
		return nil, &multimodal.ManagerActionError{
			Code:    "INVALID_REQUEST",
			Message: "Invalid custom model probe payload.",
		}
	}
	res, err := s.manager.ProbeCustomModel(ctx, req)
	if err != nil {
		return nil, err
	}
	return marshalToJSONMap(res)
}

// InstallCustomModel registers a local weights directory (read-only reference)
// or starts a managed remote download from HuggingFace/ModelScope.
func (s *LocalMediaService) InstallCustomModel(ctx context.Context, rawPayload json.RawMessage) (map[string]any, error) {
	if s == nil || s.manager == nil {
		return nil, &multimodal.ManagerActionError{
			Code:    "MANAGER_UNAVAILABLE",
			Message: "Local multimodal management is not available on this computer.",
		}
	}
	var req multimodal.CustomModelInstallRequest
	if len(rawPayload) == 0 || json.Unmarshal(rawPayload, &req) != nil {
		return nil, &multimodal.ManagerActionError{
			Code:    "INVALID_REQUEST",
			Message: "Invalid custom model install payload.",
		}
	}
	model, models, err := s.manager.InstallCustomModel(ctx, req)
	if err != nil {
		return nil, err
	}
	out := map[string]any{
		"accepted": true,
		"models":   models,
	}
	if model != nil {
		out["model"] = model
	}
	return out, nil
}

// RemoveCustomModel removes or cancels a custom model registration.
// Decodes strictly with DisallowUnknownFields so field-name mismatches fail
// closed instead of silently defaulting to destructive deletion.
func (s *LocalMediaService) RemoveCustomModel(ctx context.Context, rawPayload json.RawMessage) (map[string]any, error) {
	if s == nil || s.manager == nil {
		return nil, &multimodal.ManagerActionError{
			Code:    "MANAGER_UNAVAILABLE",
			Message: "Local multimodal management is not available on this computer.",
		}
	}
	var req multimodal.CustomModelRemoveRequest
	if len(bytes.TrimSpace(rawPayload)) == 0 {
		return nil, &multimodal.ManagerActionError{
			Code:    "INVALID_REQUEST",
			Message: "Invalid custom model remove payload.",
		}
	}
	dec := json.NewDecoder(bytes.NewReader(rawPayload))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		return nil, &multimodal.ManagerActionError{
			Code:    "INVALID_REQUEST",
			Message: "Invalid custom model remove payload.",
		}
	}
	res, models, err := s.manager.RemoveCustomModel(ctx, req)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"removed":           res.Removed,
		"id":                res.ID,
		"origin":            res.Origin,
		"deleted_files":     res.DeletedFiles,
		"cancelled":         res.Cancelled,
		"already_installed": res.AlreadyInstalled,
		"models":            models,
	}, nil
}

// Close shuts down the HTTP gateway, removes the descriptor file, stops any
// running mflux/Wan2.1 workers, waits for async video jobs to finish, and
// closes the MemoryArbiter.
func (s *LocalMediaService) Close(ctx context.Context) error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	s.closed = true
	srv := s.server
	descPath := s.descriptorPath
	s.server = nil
	s.listener = nil
	s.gatewayURL = ""
	s.descriptorPath = ""
	s.mu.Unlock()

	if s.serviceCancel != nil {
		s.serviceCancel()
	}

	var errs []error
	if srv != nil {
		if err := srv.Shutdown(ctx); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errs = append(errs, err)
		}
	}
	if descPath != "" {
		_ = os.Remove(descPath)
	}
	if s.wanVideo != nil {
		if err := s.wanVideo.Close(ctx); err != nil {
			errs = append(errs, err)
		}
	}
	if s.mflux != nil {
		if err := s.mflux.Close(ctx); err != nil {
			errs = append(errs, err)
		}
	}
	if s.onnx != nil {
		if err := s.onnx.Close(ctx); err != nil {
			errs = append(errs, err)
		}
	}
	if s.manager != nil {
		if err := s.manager.Close(ctx); err != nil {
			errs = append(errs, err)
		}
	}
	if strings.TrimSpace(s.stateDirectory) != "" {
		s.onnxSyncMu.Lock()
		localModelsStateDir := filepath.Join(filepath.Clean(s.stateDirectory), "local-models")
		if revErr := localmodels.RevokeONNXRetrievalFallbackDescriptor(localModelsStateDir, s.onnxInstanceID); revErr != nil {
			errs = append(errs, revErr)
		}
		s.onnxSyncMu.Unlock()
	}
	if s.arbiter != nil {
		s.arbiter.Close()
	}
	if s.yieldPublisher != nil {
		_ = s.yieldPublisher.Close(ctx)
	}
	done := make(chan struct{})
	go func() {
		s.videoWG.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-ctx.Done():
		errs = append(errs, ctx.Err())
	}
	return errors.Join(errs...)
}

// ImageStatus reports mflux availability and per-preset readiness for
// local image generation consumers such as Unified Gateway.
func (s *LocalMediaService) ImageStatus() multimodal.MFluxStatus {
	return s.ImageStatusContext(context.Background())
}

// ImageStatusContext reports mflux availability and per-preset readiness using
// ctx so runtime probes stop when the caller cancels.
func (s *LocalMediaService) ImageStatusContext(ctx context.Context) multimodal.MFluxStatus {
	if s == nil || s.mflux == nil {
		return multimodal.MFluxStatus{
			Installed:      false,
			InstallHint:    multimodal.MFluxInstallHint,
			IdleTTLSeconds: int(multimodal.DefaultMFluxIdleTTL.Seconds()),
			Presets:        multimodal.BuiltinImagePresets(),
		}
	}
	return s.mflux.StatusContext(ctx)
}

// GenerateImage runs a local mflux image generation request under MemoryArbiter
// coordination without going through the loopback HTTP descriptor.
func (s *LocalMediaService) GenerateImage(ctx context.Context, req multimodal.ImageGenerateRequest) (multimodal.ImageGenerateResult, error) {
	if s == nil || s.mflux == nil {
		return multimodal.ImageGenerateResult{}, &multimodal.MFluxNotInstalledError{Hint: multimodal.MFluxInstallHint}
	}
	return s.mflux.Generate(ctx, req)
}

// Handler returns the authenticated HTTP handler serving the local media API.
func (s *LocalMediaService) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/local-media/models", s.handleModels)
	mux.HandleFunc("/v1/local-media/status", s.handleModels)
	mux.HandleFunc("/v1/local-media/images/generations", s.handleGenerateImage)
	mux.HandleFunc("/v1/local-media/videos/generations", s.handleGenerateVideo)
	mux.HandleFunc("/v1/local-media/ocr", s.handleOCR)
	mux.HandleFunc("/v1/local-media/jobs/", s.handleJob)
	mux.HandleFunc("/v1/local-media/artifacts/", s.handleArtifact)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != "" && !isLoopbackRequestHost(r.Host) {
			writeLocalMediaError(w, http.StatusForbidden, "FORBIDDEN_HOST", "Local media gateway accepts loopback Host headers only.")
			return
		}
		if r.Header.Get("Origin") != "" {
			writeLocalMediaError(w, http.StatusForbidden, "FORBIDDEN_ORIGIN", "Cross-origin browser requests to the local media gateway are forbidden.")
			return
		}
		if !s.authorizeRequest(r) {
			writeLocalMediaError(w, http.StatusUnauthorized, "UNAUTHENTICATED", "Valid local media gateway Bearer token is required.")
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func (s *LocalMediaService) authorizeRequest(r *http.Request) bool {
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if !strings.HasPrefix(auth, "Bearer ") {
		return false
	}
	got := strings.TrimSpace(strings.TrimPrefix(auth, "Bearer "))
	if got == "" || s.bearerToken == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(s.bearerToken)) == 1
}

func localMediaOCRStatus(ox multimodal.ONNXStatus, breakdown multimodal.ONNXResidentMemoryBreakdown) map[string]any {
	ocrModelID := strings.TrimSpace(ox.OCRModel)
	if ocrModelID == "" {
		ocrModelID = multimodal.ONNXModelOCRID
	}
	ocrLoaded := slices.Contains(breakdown.ActiveModels, ocrModelID)
	return map[string]any{
		"installed":       ox.Installed && ox.OCRInstalled,
		"engine_ready":    ox.Installed,
		"model_installed": ox.OCRInstalled,
		"running":         ocrLoaded,
		"loaded":          ocrLoaded,
		"active_provider": ox.ActiveProvider,
		"model":           ox.OCRModel,
	}
}

func (s *LocalMediaService) handleModels(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeLocalMediaError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Use GET for local media models.")
		return
	}
	// Gateway catalog lookups only need ONNX availability. Full status
	// also starts a manager command and probes unrelated engines.
	if r.URL.Path == "/v1/local-media/status" && r.URL.Query().Get("scope") == "ocr" {
		writeLocalMediaJSON(w, http.StatusOK, map[string]any{"ocr": localMediaOCRStatus(s.onnx.Status(), s.ONNXResidentMemoryBreakdown())})
		return
	}
	writeLocalMediaJSON(w, http.StatusOK, s.StatusPayloadContext(r.Context()))
}

type localMediaGenerateBody struct {
	Model                string   `json:"model"`
	Prompt               string   `json:"prompt"`
	NegativePrompt       string   `json:"negative_prompt,omitempty"`
	Width                int      `json:"width,omitempty"`
	Height               int      `json:"height,omitempty"`
	Steps                int      `json:"steps,omitempty"`
	Guidance             *float64 `json:"guidance,omitempty"`
	Seed                 *int64   `json:"seed,omitempty"`
	QuantBits            int      `json:"quant_bits,omitempty"`
	SmallTextEncoder     *bool    `json:"small_text_encoder,omitempty"`
	LocalFilesOnly       bool     `json:"local_files_only,omitempty"`
	ReferenceImageBase64 string   `json:"reference_image_base64,omitempty"`
	DisallowSoftYield    bool     `json:"disallow_soft_yield,omitempty"`
}

func (s *LocalMediaService) handleGenerateImage(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeLocalMediaError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Use POST for local image generation.")
		return
	}
	req, err := parseGenerateImageHTTPRequest(w, r)
	if err != nil {
		writeLocalMediaError(w, http.StatusBadRequest, "INVALID_INPUT", err.Error())
		return
	}

	res, err := s.mflux.Generate(r.Context(), req)
	if err != nil {
		status, code, msg := safeLocalMediaError(err)
		writeLocalMediaError(w, status, code, msg)
		return
	}

	requestID, err := randomPrefixedID("limg_")
	if err != nil {
		writeLocalMediaError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to allocate job ID.")
		return
	}
	artifactID, err := randomPrefixedID("lart_")
	if err != nil {
		writeLocalMediaError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to allocate artifact ID.")
		return
	}

	record := LocalMediaJobRecord{
		RequestID:              requestID,
		Modality:               string(multimodal.ModalityImage),
		Model:                  res.Model,
		Status:                 "completed",
		Width:                  res.Width,
		Height:                 res.Height,
		Steps:                  res.Steps,
		Seed:                   res.Seed,
		SizeBytes:              res.SizeBytes,
		SHA256:                 res.SHA256,
		ContentType:            res.ContentType,
		ArtifactID:             artifactID,
		ArbiterStrategy:        res.ArbiterStrategy,
		YieldedModels:          res.YieldedModels,
		YieldReason:            res.YieldReason,
		DurationMs:             res.DurationMs,
		PrequantQuantBits:      res.PrequantQuantBits,
		SmallTextEncoderActive: res.SmallTextEncoderActive,
		CreatedAt:              res.CreatedAt.UTC().Format(time.RFC3339),
	}
	s.storeResult(record, cachedLocalMediaArtifact{
		id:          artifactID,
		contentType: res.ContentType,
		data:        res.ImageBytes,
		createdAt:   s.now().UTC(),
	})

	writeLocalMediaJSON(w, http.StatusOK, record)
}

func (s *LocalMediaService) handleOCR(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeLocalMediaError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Use POST for local OCR.")
		return
	}
	if s == nil || s.onnx == nil {
		writeLocalMediaError(w, http.StatusServiceUnavailable, "OCR_UNAVAILABLE", "Local OCR service is unavailable.")
		return
	}
	req, err := parseOCRHTTPRequest(w, r)
	if err != nil {
		status, code := classifyLocalMediaError(err)
		writeLocalMediaError(w, status, code, err.Error())
		return
	}
	res, err := s.onnx.OCR(r.Context(), req)
	if err != nil {
		status, code, msg := safeLocalMediaError(err)
		writeLocalMediaError(w, status, code, msg)
		return
	}
	writeLocalMediaJSON(w, http.StatusOK, res)
}

func decodeBase64OCRImage(raw string) ([]byte, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, fmt.Errorf("%w: image_base64 is required", multimodal.ErrInvalidOCRRequest)
	}
	if strings.HasPrefix(trimmed, "data:") {
		if idx := strings.IndexByte(trimmed, ','); idx >= 0 {
			trimmed = strings.TrimSpace(trimmed[idx+1:])
		}
	}
	effectiveLen := len(trimmed)
	if strings.ContainsAny(trimmed, "\r\n") {
		effectiveLen -= strings.Count(trimmed, "\r") + strings.Count(trimmed, "\n")
	}
	if effectiveLen == 0 {
		return nil, fmt.Errorf("%w: image_base64 is required", multimodal.ErrInvalidOCRRequest)
	}
	if base64.StdEncoding.DecodedLen(effectiveLen) > multimodal.MaxOCRImageBytes+4 {
		return nil, fmt.Errorf("%w: image exceeds %d byte limit", multimodal.ErrOCRPayloadTooLarge, multimodal.MaxOCRImageBytes)
	}
	decoded, err := base64.StdEncoding.DecodeString(trimmed)
	if err != nil {
		return nil, fmt.Errorf("%w: image_base64 must be valid standard base64", multimodal.ErrInvalidOCRRequest)
	}
	if len(decoded) == 0 {
		return nil, fmt.Errorf("%w: image payload is empty", multimodal.ErrInvalidOCRRequest)
	}
	if len(decoded) > multimodal.MaxOCRImageBytes {
		return nil, fmt.Errorf("%w: image exceeds %d byte limit", multimodal.ErrOCRPayloadTooLarge, multimodal.MaxOCRImageBytes)
	}
	return decoded, nil
}

func parseOCRHTTPRequest(w http.ResponseWriter, r *http.Request) (multimodal.OCRRequest, error) {
	ct := strings.ToLower(strings.TrimSpace(strings.Split(r.Header.Get("Content-Type"), ";")[0]))
	switch {
	case ct == "multipart/form-data":
		r.Body = http.MaxBytesReader(w, r.Body, localMediaMaxMultipartBytes)
		mr, err := r.MultipartReader()
		if err != nil {
			return multimodal.OCRRequest{}, fmt.Errorf("%w: invalid multipart OCR request", multimodal.ErrInvalidOCRRequest)
		}
		var req multimodal.OCRRequest
		partCount := 0
		for {
			part, nextErr := mr.NextPart()
			if errors.Is(nextErr, io.EOF) {
				break
			}
			if nextErr != nil {
				var maxErr *http.MaxBytesError
				if errors.As(nextErr, &maxErr) {
					return multimodal.OCRRequest{}, fmt.Errorf("%w: multipart OCR request exceeds size limit", multimodal.ErrOCRPayloadTooLarge)
				}
				return multimodal.OCRRequest{}, fmt.Errorf("%w: invalid multipart OCR request", multimodal.ErrInvalidOCRRequest)
			}
			partCount++
			if partCount > localMediaMaxMultipartParts {
				_ = part.Close()
				return multimodal.OCRRequest{}, fmt.Errorf("%w: multipart request contains too many parts", multimodal.ErrInvalidOCRRequest)
			}
			name := part.FormName()
			if name == "image" || name == "file" {
				raw, readErr := io.ReadAll(io.LimitReader(part, multimodal.MaxOCRImageBytes+1))
				_ = part.Close()
				if readErr != nil {
					var maxErr *http.MaxBytesError
					if errors.As(readErr, &maxErr) {
						return multimodal.OCRRequest{}, fmt.Errorf("%w: OCR image exceeds 12 MiB limit", multimodal.ErrOCRPayloadTooLarge)
					}
					return multimodal.OCRRequest{}, fmt.Errorf("%w: failed to read OCR image part", multimodal.ErrInvalidOCRRequest)
				}
				if len(raw) > multimodal.MaxOCRImageBytes {
					return multimodal.OCRRequest{}, fmt.Errorf("%w: OCR image exceeds 12 MiB limit", multimodal.ErrOCRPayloadTooLarge)
				}
				req.ImageBytes = raw
				continue
			}
			valBytes, readErr := io.ReadAll(io.LimitReader(part, 1024))
			_ = part.Close()
			if readErr != nil {
				return multimodal.OCRRequest{}, fmt.Errorf("%w: failed to read multipart field", multimodal.ErrInvalidOCRRequest)
			}
			if name == "model" {
				req.Model = strings.TrimSpace(string(valBytes))
			} else if name == "mime_type" {
				req.MimeType = strings.TrimSpace(string(valBytes))
			}
		}
		if len(req.ImageBytes) == 0 {
			return multimodal.OCRRequest{}, fmt.Errorf("%w: image file part is required", multimodal.ErrInvalidOCRRequest)
		}
		return req, nil
	case strings.HasPrefix(ct, "image/") || ct == "application/octet-stream":
		raw, err := io.ReadAll(io.LimitReader(r.Body, multimodal.MaxOCRImageBytes+1))
		if err != nil {
			return multimodal.OCRRequest{}, fmt.Errorf("%w: failed to read image body", multimodal.ErrInvalidOCRRequest)
		}
		if len(raw) == 0 {
			return multimodal.OCRRequest{}, fmt.Errorf("%w: image payload is empty", multimodal.ErrInvalidOCRRequest)
		}
		if len(raw) > multimodal.MaxOCRImageBytes {
			return multimodal.OCRRequest{}, fmt.Errorf("%w: OCR image exceeds 12 MiB limit", multimodal.ErrOCRPayloadTooLarge)
		}
		return multimodal.OCRRequest{ImageBytes: raw, MimeType: ct}, nil
	default:
		rawBody, err := io.ReadAll(io.LimitReader(r.Body, localMediaMaxJSONBodyBytes+1))
		if err != nil {
			return multimodal.OCRRequest{}, fmt.Errorf("%w: failed to read JSON request body", multimodal.ErrInvalidOCRRequest)
		}
		if len(rawBody) > localMediaMaxJSONBodyBytes {
			return multimodal.OCRRequest{}, fmt.Errorf("%w: JSON request body exceeds size limit", multimodal.ErrOCRPayloadTooLarge)
		}
		var body struct {
			ImageBase64 string `json:"image_base64"`
			MimeType    string `json:"mime_type,omitempty"`
			Model       string `json:"model,omitempty"`
		}
		if err := json.Unmarshal(rawBody, &body); err != nil {
			return multimodal.OCRRequest{}, fmt.Errorf("%w: invalid JSON request body", multimodal.ErrInvalidOCRRequest)
		}
		imgBytes, err := decodeBase64OCRImage(body.ImageBase64)
		if err != nil {
			return multimodal.OCRRequest{}, err
		}
		return multimodal.OCRRequest{
			ImageBytes: imgBytes,
			MimeType:   strings.TrimSpace(body.MimeType),
			Model:      strings.TrimSpace(body.Model),
		}, nil
	}
}

type localMediaVideoGenerateBody struct {
	Model             string   `json:"model"`
	Prompt            string   `json:"prompt"`
	NegativePrompt    string   `json:"negative_prompt,omitempty"`
	Width             int      `json:"width,omitempty"`
	Height            int      `json:"height,omitempty"`
	FPS               int      `json:"fps,omitempty"`
	DurationSeconds   int      `json:"duration_seconds,omitempty"`
	NumFrames         int      `json:"num_frames,omitempty"`
	Steps             int      `json:"steps,omitempty"`
	Guidance          *float64 `json:"guidance,omitempty"`
	Seed              *int64   `json:"seed,omitempty"`
	DisallowSoftYield bool     `json:"disallow_soft_yield,omitempty"`
}

func (s *LocalMediaService) handleGenerateVideo(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeLocalMediaError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Use POST for local video generation.")
		return
	}
	rawBody, err := io.ReadAll(io.LimitReader(r.Body, localMediaMaxJSONBodyBytes+1))
	if err != nil {
		writeLocalMediaError(w, http.StatusBadRequest, "INVALID_INPUT", "failed to read JSON request body")
		return
	}
	if len(rawBody) > localMediaMaxJSONBodyBytes {
		writeLocalMediaError(w, http.StatusBadRequest, "INVALID_INPUT", "JSON request body exceeds size limit")
		return
	}
	var body localMediaVideoGenerateBody
	if err := json.Unmarshal(rawBody, &body); err != nil {
		writeLocalMediaError(w, http.StatusBadRequest, "INVALID_INPUT", "invalid JSON request body")
		return
	}

	req := multimodal.VideoGenerateRequest{
		Model:             body.Model,
		Prompt:            body.Prompt,
		NegativePrompt:    body.NegativePrompt,
		Width:             body.Width,
		Height:            body.Height,
		FPS:               body.FPS,
		DurationSeconds:   body.DurationSeconds,
		NumFrames:         body.NumFrames,
		Steps:             body.Steps,
		Guidance:          body.Guidance,
		Seed:              body.Seed,
		DisallowSoftYield: body.DisallowSoftYield,
	}

	// Validate request, reject 14B OOM models, and verify worker installation
	// synchronously BEFORE queueing or unloading any resident LLM.
	normalized, preset, err := s.wanVideo.Preflight(req)
	if err != nil {
		status, code, msg := safeLocalMediaError(err)
		writeLocalMediaError(w, status, code, msg)
		return
	}

	requestID, err := randomPrefixedID("lvid_")
	if err != nil {
		writeLocalMediaError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to allocate job ID.")
		return
	}

	createdAt := s.now().UTC()
	queued := LocalMediaJobRecord{
		RequestID:       requestID,
		Modality:        string(multimodal.ModalityVideo),
		Model:           preset.ID,
		Status:          "queued",
		Width:           normalized.Width,
		Height:          normalized.Height,
		FPS:             normalized.FPS,
		DurationSeconds: normalized.DurationSeconds,
		NumFrames:       normalized.NumFrames,
		Steps:           normalized.Steps,
		Seed:            normalized.Seed,
		ArbiterStrategy: multimodal.StrategyExclusiveLease,
		CreatedAt:       createdAt.Format(time.RFC3339),
	}

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		writeLocalMediaError(w, http.StatusServiceUnavailable, "LOCAL_MEDIA_UNAVAILABLE", "Local media service is shutting down.")
		return
	}
	if s.pendingVideoJobs >= s.maxPendingVideoJobs {
		s.mu.Unlock()
		writeLocalMediaError(w, http.StatusTooManyRequests, "LOCAL_MEDIA_BUSY", "Too many concurrent local video generation jobs queued.")
		return
	}
	s.pendingVideoJobs++
	s.upsertJobLocked(queued)
	s.videoWG.Add(1)
	s.mu.Unlock()

	go s.runAsyncVideoJob(requestID, normalized, createdAt)

	writeLocalMediaJSON(w, http.StatusAccepted, queued)
}

func (s *LocalMediaService) runAsyncVideoJob(requestID string, req multimodal.VideoGenerateRequest, startedAt time.Time) {
	defer func() {
		s.mu.Lock()
		if s.pendingVideoJobs > 0 {
			s.pendingVideoJobs--
		}
		s.mu.Unlock()
		s.videoWG.Done()
	}()

	s.mu.Lock()
	if rec, ok := s.jobs[requestID]; ok {
		rec.Status = "running"
		s.jobs[requestID] = rec
	}
	s.mu.Unlock()

	res, err := s.wanVideo.Generate(s.serviceCtx, req)
	if err != nil {
		_, _, safeMsg := safeLocalMediaError(err)
		s.mu.Lock()
		if rec, ok := s.jobs[requestID]; ok {
			rec.Status = "failed"
			rec.Error = safeMsg
			rec.DurationMs = max(int64(0), s.now().UTC().Sub(startedAt).Milliseconds())
			s.jobs[requestID] = rec
		}
		s.mu.Unlock()
		return
	}

	artifactID, idErr := randomPrefixedID("lart_")
	if idErr != nil {
		s.mu.Lock()
		if rec, ok := s.jobs[requestID]; ok {
			rec.Status = "failed"
			rec.Error = "failed to allocate artifact ID"
			rec.DurationMs = max(int64(0), s.now().UTC().Sub(startedAt).Milliseconds())
			s.jobs[requestID] = rec
		}
		s.mu.Unlock()
		return
	}

	completed := LocalMediaJobRecord{
		RequestID:       requestID,
		Modality:        string(multimodal.ModalityVideo),
		Model:           res.Model,
		Status:          "completed",
		Width:           res.Width,
		Height:          res.Height,
		FPS:             res.FPS,
		DurationSeconds: res.DurationSeconds,
		NumFrames:       res.NumFrames,
		Steps:           res.Steps,
		Seed:            res.Seed,
		SizeBytes:       res.SizeBytes,
		SHA256:          res.SHA256,
		ContentType:     res.ContentType,
		ArtifactID:      artifactID,
		ArbiterStrategy: res.ArbiterStrategy,
		YieldedModels:   res.YieldedModels,
		YieldReason:     res.YieldReason,
		DurationMs:      res.DurationMs,
		CreatedAt:       startedAt.Format(time.RFC3339),
	}
	s.storeResult(completed, cachedLocalMediaArtifact{
		id:          artifactID,
		contentType: res.ContentType,
		data:        res.VideoBytes,
		createdAt:   s.now().UTC(),
	})
}

func (s *LocalMediaService) handleJob(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeLocalMediaError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Use GET for local media jobs.")
		return
	}
	jobID := strings.TrimPrefix(r.URL.Path, "/v1/local-media/jobs/")
	if !localMediaIDPattern.MatchString(jobID) {
		writeLocalMediaError(w, http.StatusBadRequest, "INVALID_INPUT", "Invalid local media job ID.")
		return
	}
	s.mu.Lock()
	s.evictExpiredLocked()
	job, ok := s.jobs[jobID]
	s.mu.Unlock()
	if !ok {
		writeLocalMediaError(w, http.StatusNotFound, "NOT_FOUND", "Local media job not found or expired.")
		return
	}
	writeLocalMediaJSON(w, http.StatusOK, job)
}

func (s *LocalMediaService) handleArtifact(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeLocalMediaError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Use GET for local media artifacts.")
		return
	}
	artifactID := strings.TrimPrefix(r.URL.Path, "/v1/local-media/artifacts/")
	if !localMediaIDPattern.MatchString(artifactID) {
		writeLocalMediaError(w, http.StatusBadRequest, "INVALID_INPUT", "Invalid local media artifact ID.")
		return
	}
	s.mu.Lock()
	s.evictExpiredLocked()
	art, ok := s.artifacts[artifactID]
	s.mu.Unlock()
	if !ok {
		writeLocalMediaError(w, http.StatusNotFound, "NOT_FOUND", "Local media artifact not found or expired.")
		return
	}
	w.Header().Set("Content-Type", art.contentType)
	w.Header().Set("Content-Length", strconv.Itoa(len(art.data)))
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(art.data)
}

func (s *LocalMediaService) upsertJobLocked(job LocalMediaJobRecord) {
	_, existed := s.jobs[job.RequestID]
	s.jobs[job.RequestID] = job
	if !existed {
		s.jobOrder = append(s.jobOrder, job.RequestID)
		for len(s.jobOrder) > localMediaMaxCachedItems {
			evictIdx := -1
			for i, id := range s.jobOrder {
				rec, ok := s.jobs[id]
				if !ok || (rec.Status != "queued" && rec.Status != "running") {
					evictIdx = i
					break
				}
			}
			if evictIdx < 0 {
				break
			}
			evicted := s.jobOrder[evictIdx]
			copy(s.jobOrder[evictIdx:], s.jobOrder[evictIdx+1:])
			s.jobOrder[len(s.jobOrder)-1] = ""
			s.jobOrder = s.jobOrder[:len(s.jobOrder)-1]
			delete(s.jobs, evicted)
		}
	}
}

func (s *LocalMediaService) storeResult(job LocalMediaJobRecord, art cachedLocalMediaArtifact) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.evictExpiredLocked()

	s.upsertJobLocked(job)

	s.artifacts[art.id] = art
	s.artifactOrder = append(s.artifactOrder, art.id)
	s.cachedBytes += len(art.data)
	for len(s.artifactOrder) > 1 && (len(s.artifactOrder) > localMediaMaxCachedItems || s.cachedBytes > s.maxCachedBytes) {
		oldest := s.artifactOrder[0]
		s.artifactOrder[0] = ""
		s.artifactOrder = s.artifactOrder[1:]
		if removed, ok := s.artifacts[oldest]; ok {
			s.cachedBytes -= len(removed.data)
			delete(s.artifacts, oldest)
		}
	}
}

func (s *LocalMediaService) evictExpiredLocked() {
	cutoff := s.now().UTC().Add(-s.artifactTTL)
	kept := s.artifactOrder[:0]
	for _, id := range s.artifactOrder {
		art, ok := s.artifacts[id]
		if !ok {
			continue
		}
		if art.createdAt.Before(cutoff) {
			s.cachedBytes -= len(art.data)
			delete(s.artifacts, id)
			continue
		}
		kept = append(kept, id)
	}
	s.artifactOrder = kept
}

func (s *LocalMediaService) writeGatewayDescriptor(gatewayURL string) error {
	dir := filepath.Join(s.stateDirectory, localMediaGatewayDirName)
	if info, err := os.Lstat(dir); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("local media gateway directory %q is a symlink or non-directory", dir)
		}
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if runtime.GOOS != "windows" {
		//nolint:gosec // G302: owner-only directory requires execute bit (0o700) to traverse.
		if err := os.Chmod(dir, 0o700); err != nil {
			return err
		}
	}
	target := filepath.Join(dir, localMediaGatewayFileName)
	if info, err := os.Lstat(target); err == nil && info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("local media gateway descriptor %q is a symlink", target)
	}
	s.mu.Lock()
	computerID := s.computerID
	s.mu.Unlock()
	desc := LocalMediaGatewayDescriptor{
		URL:        gatewayURL,
		Token:      s.bearerToken,
		ComputerID: computerID,
		PID:        os.Getpid(),
		UpdatedAt:  s.now().UTC().Format(time.RFC3339),
	}
	data, err := json.MarshalIndent(desc, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, "gateway-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, target); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	s.mu.Lock()
	s.descriptorPath = target
	s.mu.Unlock()
	return nil
}

func parseGenerateImageHTTPRequest(w http.ResponseWriter, r *http.Request) (multimodal.ImageGenerateRequest, error) {
	ct := strings.ToLower(strings.TrimSpace(strings.Split(r.Header.Get("Content-Type"), ";")[0]))
	if ct == "multipart/form-data" {
		r.Body = http.MaxBytesReader(w, r.Body, localMediaMaxMultipartBytes)
		mr, err := r.MultipartReader()
		if err != nil {
			return multimodal.ImageGenerateRequest{}, errors.New("invalid multipart image generation payload")
		}
		var req multimodal.ImageGenerateRequest
		partCount := 0
		for {
			part, nextErr := mr.NextPart()
			if errors.Is(nextErr, io.EOF) {
				break
			}
			if nextErr != nil {
				return multimodal.ImageGenerateRequest{}, errors.New("invalid multipart image generation payload")
			}
			partCount++
			if partCount > localMediaMaxMultipartParts {
				_ = part.Close()
				return multimodal.ImageGenerateRequest{}, errors.New("multipart request contains too many parts")
			}
			name := part.FormName()
			if name == "image" {
				raw, readErr := io.ReadAll(io.LimitReader(part, multimodal.MaxReferenceImageBytes+1))
				_ = part.Close()
				if readErr != nil {
					return multimodal.ImageGenerateRequest{}, errors.New("failed to read reference image")
				}
				if len(raw) > multimodal.MaxReferenceImageBytes {
					return multimodal.ImageGenerateRequest{}, errors.New("reference image exceeds size limit")
				}
				req.ReferenceImageBytes = raw
				continue
			}
			rawVal, readErr := io.ReadAll(io.LimitReader(part, multimodal.MaxPromptLength+1))
			_ = part.Close()
			if readErr != nil || len(rawVal) > multimodal.MaxPromptLength {
				return multimodal.ImageGenerateRequest{}, errors.New("multipart field exceeds size limit")
			}
			val := strings.TrimSpace(string(rawVal))
			switch name {
			case "model":
				req.Model = val
			case "prompt":
				req.Prompt = string(rawVal)
			case "negative_prompt":
				req.NegativePrompt = string(rawVal)
			case "width":
				if val != "" {
					v, convErr := strconv.Atoi(val)
					if convErr != nil {
						return multimodal.ImageGenerateRequest{}, errors.New("width must be an integer")
					}
					req.Width = v
				}
			case "height":
				if val != "" {
					v, convErr := strconv.Atoi(val)
					if convErr != nil {
						return multimodal.ImageGenerateRequest{}, errors.New("height must be an integer")
					}
					req.Height = v
				}
			case "steps":
				if val != "" {
					v, convErr := strconv.Atoi(val)
					if convErr != nil {
						return multimodal.ImageGenerateRequest{}, errors.New("steps must be an integer")
					}
					req.Steps = v
				}
			case "guidance":
				if val != "" {
					v, convErr := strconv.ParseFloat(val, 64)
					if convErr != nil {
						return multimodal.ImageGenerateRequest{}, errors.New("guidance must be a number")
					}
					req.Guidance = &v
				}
			case "seed":
				if val != "" {
					v, convErr := strconv.ParseInt(val, 10, 64)
					if convErr != nil {
						return multimodal.ImageGenerateRequest{}, errors.New("seed must be an integer")
					}
					req.Seed = &v
				}
			}
		}
		return req, nil
	}

	rawBody, err := io.ReadAll(io.LimitReader(r.Body, localMediaMaxJSONBodyBytes+1))
	if err != nil {
		return multimodal.ImageGenerateRequest{}, errors.New("failed to read JSON request body")
	}
	if len(rawBody) > localMediaMaxJSONBodyBytes {
		return multimodal.ImageGenerateRequest{}, errors.New("JSON request body exceeds size limit")
	}
	var body localMediaGenerateBody
	if err := json.Unmarshal(rawBody, &body); err != nil {
		return multimodal.ImageGenerateRequest{}, errors.New("invalid JSON request body")
	}
	var refBytes []byte
	if b64 := strings.TrimSpace(body.ReferenceImageBase64); b64 != "" {
		if base64.StdEncoding.DecodedLen(len(b64)) > multimodal.MaxReferenceImageBytes+3 {
			return multimodal.ImageGenerateRequest{}, errors.New("reference image exceeds size limit")
		}
		decoded, decErr := base64.StdEncoding.DecodeString(b64)
		if decErr != nil {
			return multimodal.ImageGenerateRequest{}, errors.New("reference_image_base64 must be valid standard base64")
		}
		refBytes = decoded
	}
	return multimodal.ImageGenerateRequest{
		Model:               body.Model,
		Prompt:              body.Prompt,
		NegativePrompt:      body.NegativePrompt,
		Width:               body.Width,
		Height:              body.Height,
		Steps:               body.Steps,
		Guidance:            body.Guidance,
		Seed:                body.Seed,
		QuantBits:           body.QuantBits,
		SmallTextEncoder:    body.SmallTextEncoder,
		LocalFilesOnly:      body.LocalFilesOnly,
		ReferenceImageBytes: refBytes,
		DisallowSoftYield:   body.DisallowSoftYield,
	}, nil
}

func safeLocalMediaError(err error) (int, string, string) {
	if arbCode, _, isArb := localmodels.IsMemoryArbiterError(err); isArb {
		return http.StatusServiceUnavailable, arbCode, localmodels.MemoryArbiterSafeMessage(arbCode)
	}
	if arbCode, _, isArb := multimodal.ArbiterErrorCode(err); isArb {
		return http.StatusServiceUnavailable, arbCode, localmodels.MemoryArbiterSafeMessage(arbCode)
	}
	if errors.Is(err, multimodal.ErrArbiterClosed) {
		return http.StatusServiceUnavailable, "LOCAL_MEDIA_UNAVAILABLE", "Local media service is shutting down."
	}
	status, code := classifyLocalMediaError(err)
	return status, code, err.Error()
}

func classifyLocalMediaError(err error) (int, string) {
	if arbCode, _, isArb := localmodels.IsMemoryArbiterError(err); isArb {
		return http.StatusServiceUnavailable, arbCode
	}
	if arbCode, _, isArb := multimodal.ArbiterErrorCode(err); isArb {
		return http.StatusServiceUnavailable, arbCode
	}
	if status, code, ok := classifyMFluxSecurityError(err); ok {
		return status, code
	}
	switch {
	case errors.Is(err, multimodal.ErrONNXAirgapBlocked):
		return http.StatusConflict, airgap.ErrorCodeBlocked
	case errors.Is(err, multimodal.ErrOCRPayloadTooLarge):
		return http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE"
	case errors.Is(err, multimodal.ErrUnknownImagePreset),
		errors.Is(err, multimodal.ErrInvalidImageRequest),
		errors.Is(err, multimodal.ErrUnknownVideoPreset),
		errors.Is(err, multimodal.ErrInvalidVideoRequest),
		errors.Is(err, multimodal.ErrInvalidOCRRequest),
		errors.Is(err, multimodal.ErrInvalidLeaseRequest):
		return http.StatusBadRequest, "INVALID_INPUT"
	case errors.Is(err, multimodal.ErrMFluxNotInstalled),
		errors.Is(err, multimodal.ErrWanVideoNotInstalled),
		errors.Is(err, multimodal.ErrONNXNotInstalled),
		errors.Is(err, multimodal.ErrONNXModelNotInstalled):
		return http.StatusServiceUnavailable, "LOCAL_MEDIA_NOT_INSTALLED"
	case errors.Is(err, multimodal.ErrUnsupportedHeavyVideoModel):
		return http.StatusConflict, "MEMORY_BUDGET_EXCEEDED"
	case errors.Is(err, multimodal.ErrArbiterClosed):
		return http.StatusServiceUnavailable, "LOCAL_MEDIA_UNAVAILABLE"
	case errors.Is(err, context.DeadlineExceeded):
		return http.StatusGatewayTimeout, "LOCAL_MEDIA_TIMEOUT"
	default:
		return http.StatusBadGateway, "LOCAL_MEDIA_FAILED"
	}
}

func isLoopbackRequestHost(requestHost string) bool {
	trimmed := strings.TrimSpace(requestHost)
	if trimmed == "" {
		return false
	}
	host, _, err := net.SplitHostPort(trimmed)
	if err != nil {
		host = trimmed
	}
	host = strings.TrimRight(strings.ToLower(strings.TrimSpace(host)), ".")
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(strings.TrimPrefix(strings.TrimSuffix(host, "]"), "["))
	return ip != nil && ip.IsLoopback()
}

func validateLoopbackBindAddr(addr string) error {
	host, portStr, err := net.SplitHostPort(strings.TrimSpace(addr))
	if err != nil {
		return fmt.Errorf("local media gateway bind address %q must be host:port", addr)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 0 || port > 65535 {
		return fmt.Errorf("local media gateway port %q is invalid", portStr)
	}
	if !strings.EqualFold(host, "localhost") {
		ip := net.ParseIP(strings.TrimPrefix(strings.TrimSuffix(host, "]"), "["))
		if ip == nil || !ip.IsLoopback() {
			return fmt.Errorf("local media gateway bind host %q must be a loopback address", host)
		}
	}
	return nil
}

func randomHexToken(numBytes int) (string, error) {
	buf := make([]byte, numBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

func randomPrefixedID(prefix string) (string, error) {
	tok, err := randomHexToken(12)
	if err != nil {
		return "", err
	}
	return prefix + tok, nil
}

func writeLocalMediaJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeLocalMediaError(w http.ResponseWriter, status int, code, message string) {
	errObj := map[string]any{
		"code":    code,
		"message": message,
	}
	if status == http.StatusServiceUnavailable &&
		(localmodels.IsMemoryArbiterRefusalCode(code) || strings.EqualFold(strings.TrimSpace(code), "SOFT_YIELD_FAILED")) {
		w.Header().Set("Retry-After", "2")
		errObj["retryable"] = true
	} else if status == http.StatusServiceUnavailable || status == http.StatusTooManyRequests {
		w.Header().Set("Retry-After", "2")
	}
	writeLocalMediaJSON(w, status, map[string]any{
		"error": errObj,
	})
}
