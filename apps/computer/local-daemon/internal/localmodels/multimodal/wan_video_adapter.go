package multimodal

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	// PresetWan21T2V13BID is the curated Apache-2.0 MLX short-clip video preset
	// sized for 24 GiB Apple Silicon Macs (~6.5 GiB peak under ExclusiveLease).
	PresetWan21T2V13BID = "wan2.1-t2v-1.3b"

	// DefaultWanVideoHost enforces loopback-only binding for managed MLX video workers.
	DefaultWanVideoHost = "127.0.0.1"
	// DefaultWanStartupTimeout bounds waiting for an on-demand Wan2.1 MLX worker
	// to report healthy on loopback.
	DefaultWanStartupTimeout = 30 * time.Second
	// DefaultWanRequestTimeout bounds a single local short-clip video render.
	DefaultWanRequestTimeout = 10 * time.Minute
	// DefaultWanGracefulStopTimeout bounds graceful worker shutdown before kill.
	DefaultWanGracefulStopTimeout = 5 * time.Second

	// MaxGeneratedVideoBytes caps generated short-clip MP4/WebM payloads (64 MiB).
	MaxGeneratedVideoBytes = 64 << 20
	// MinVideoDimension is the smallest allowed generated video edge in pixels.
	MinVideoDimension = 256
	// MaxVideoWidth caps generated video width on 24 GiB unified memory hosts.
	MaxVideoWidth = 1280
	// MaxVideoHeight caps generated video height on 24 GiB unified memory hosts.
	MaxVideoHeight = 720
	// MinVideoFPS is the lowest supported frame rate for local short clips.
	MinVideoFPS = 8
	// MaxVideoFPS is the highest supported frame rate for local short clips.
	MaxVideoFPS = 24
	// MinVideoDurationSeconds is the shortest local short-clip duration.
	MinVideoDurationSeconds = 1
	// MaxVideoDurationSeconds caps clip duration to stay safely inside 24 GiB Metal RAM.
	MaxVideoDurationSeconds = 5
	// MaxVideoInferenceSteps bounds video diffusion steps to prevent runaway compute.
	MaxVideoInferenceSteps = 50

	// WanVideoInstallHint provides actionable setup guidance when no local MLX
	// Wan2.1 video worker executable is installed.
	WanVideoInstallHint = "Local MLX video worker for Wan2.1-T2V-1.3B is not installed on this computer. Install an MLX Wan2.1 worker (for example `uv tool install mlx-video`) or set LINGER_LOCAL_MEDIA_WAN_BIN to an existing executable, then retry `teamhub video-gen --provider local --model wan2.1-t2v-1.3b`."
)

var (
	// ErrWanVideoNotInstalled reports that no local MLX video worker executable was found.
	ErrWanVideoNotInstalled = errors.New("local wan video worker binary is not installed")
	// ErrUnknownVideoPreset reports an unsupported local video preset ID.
	ErrUnknownVideoPreset = errors.New("unknown local video model preset")
	// ErrUnsupportedHeavyVideoModel reports a 14B-class or high-VRAM video model
	// explicitly blocked on 24 GiB Apple Silicon hosts to prevent Metal OOM.
	ErrUnsupportedHeavyVideoModel = errors.New("video model exceeds 24 GB unified memory ceiling")
	// ErrInvalidVideoRequest reports malformed video generation parameters.
	ErrInvalidVideoRequest = errors.New("invalid local video generation request")
	// ErrInvalidWanConfig reports unsafe or malformed WanVideoAdapter configuration.
	ErrInvalidWanConfig = errors.New("invalid wan video adapter configuration")
	// ErrWanWorkerFailed reports a worker launch, exit, or HTTP execution failure.
	ErrWanWorkerFailed = errors.New("wan video worker request failed")
)

// heavyVideoModelPatterns lists 14B-class and high-VRAM video models that
// inevitably trigger Metal OOM or severe swap thrashing on 24 GiB Macs.
var heavyVideoModelPatterns = []string{
	"14b",
	"wan2.2",
	"hunyuan",
	"skyreels",
	"mochi-1",
	"cogvideox-5b",
}

// WanVideoNotInstalledError wraps ErrWanVideoNotInstalled with actionable setup guidance.
type WanVideoNotInstalledError struct {
	Binary string
	Hint   string
}

// Error returns a human-readable installation guidance message.
func (e *WanVideoNotInstalledError) Error() string {
	if e == nil {
		return WanVideoInstallHint
	}
	if strings.TrimSpace(e.Hint) != "" {
		return e.Hint
	}
	return WanVideoInstallHint
}

// Unwrap allows errors.Is(err, ErrWanVideoNotInstalled).
func (e *WanVideoNotInstalledError) Unwrap() error {
	return ErrWanVideoNotInstalled
}

// VideoPreset describes one vetted Apache-2.0 local MLX video generation model.
type VideoPreset struct {
	ID                     string `json:"id"`
	Name                   string `json:"name"`
	UpstreamModel          string `json:"upstream_model"`
	License                string `json:"license"`
	Quantization           string `json:"quantization"`
	EstimatedDiskBytes     uint64 `json:"estimated_disk_bytes"`
	EstimatedPeakBytes     uint64 `json:"estimated_peak_bytes"`
	DefaultWidth           int    `json:"default_width"`
	DefaultHeight          int    `json:"default_height"`
	DefaultFPS             int    `json:"default_fps"`
	DefaultDurationSeconds int    `json:"default_duration_seconds"`
	DefaultSteps           int    `json:"default_steps"`
	RequiresExclusiveLease bool   `json:"requires_exclusive_lease"`
	Default                bool   `json:"default"`
	Description            string `json:"description"`
}

// BuiltinVideoPresets returns the curated Apache-2.0 MLX short-clip video presets
// safe to run under ExclusiveLease on 24 GiB Apple Silicon Macs.
func BuiltinVideoPresets() []VideoPreset {
	return []VideoPreset{
		{
			ID:                     PresetWan21T2V13BID,
			Name:                   "Wan2.1-T2V-1.3B (MLX)",
			UpstreamModel:          "Wan-AI/Wan2.1-T2V-1.3B",
			License:                "Apache-2.0",
			Quantization:           "4-bit/8-bit staged",
			EstimatedDiskBytes:     5153960755,              // ~4.8 GiB
			EstimatedPeakBytes:     (6 << 30) + (512 << 20), // ~6.5 GiB staged peak (umT5 4-bit + DiT 8-bit + VAE)
			DefaultWidth:           832,
			DefaultHeight:          480,
			DefaultFPS:             16,
			DefaultDurationSeconds: 3,
			DefaultSteps:           30,
			RequiresExclusiveLease: true,
			Default:                true,
			Description:            "Apache-2.0 MLX short-clip text-to-video (~6.5 GiB peak, 832x480). Runs under ExclusiveLease (unloads active LLM, releases Metal immediately on worker exit, restores LLM via oMLX SSD KV).",
		},
	}
}

// LookupVideoPreset finds a built-in Apache-2.0 local video preset by ID.
func LookupVideoPreset(modelID string) (VideoPreset, bool) {
	trimmed := strings.TrimSpace(modelID)
	for _, preset := range BuiltinVideoPresets() {
		if preset.ID == trimmed {
			return preset, true
		}
	}
	return VideoPreset{}, false
}

// IsRejectedHeavyVideoModel reports whether modelID names a 14B-class or
// high-VRAM video model known to OOM on 24 GiB Apple Silicon unified memory.
func IsRejectedHeavyVideoModel(modelID string) bool {
	lower := strings.ToLower(strings.TrimSpace(modelID))
	if lower == "" {
		return false
	}
	for _, pattern := range heavyVideoModelPatterns {
		if strings.Contains(lower, pattern) {
			return true
		}
	}
	return false
}

// WanVideoConfig configures an exclusive one-shot Wan2.1-T2V-1.3B MLX worker adapter.
type WanVideoConfig struct {
	// BinaryPath names the local MLX video worker executable (default probes
	// "mlx-video", "mlx_video", and "mlx-diffuser"). Rejects traversal and shell metacharacters.
	BinaryPath string
	// BaseURL optionally attaches to an already-running loopback HTTP worker
	// (strictly 127.0.0.1 / localhost / ::1 with explicit port). Leave empty
	// for one-shot managed subprocess execution that exits immediately after rendering.
	BaseURL string
	// Port optionally pins the loopback TCP port (0 allocates an ephemeral port).
	Port int
	// StartupTimeout bounds waiting for the launched worker to pass /health.
	StartupTimeout time.Duration
	// RequestTimeout bounds one short-clip video render HTTP round-trip.
	RequestTimeout time.Duration
	// GracefulStopTimeout bounds waiting for worker exit before SIGKILL.
	GracefulStopTimeout time.Duration
	// Arbiter coordinates 24 GiB unified memory via ExclusiveLease before launch.
	Arbiter *MemoryArbiter
	// HTTPClient optionally overrides the loopback HTTP client (tests).
	HTTPClient *http.Client
	// LookPath optionally overrides exec.LookPath (tests).
	LookPath func(file string) (string, error)
	// ExtraArgs appends validated non-network CLI arguments to the worker.
	ExtraArgs []string
	// Env optionally appends validated KEY=VALUE environment entries to the
	// isolated worker environment (never inheriting ambient host secrets).
	Env []string
	// Now overrides time.Now (tests).
	Now func() time.Time
}

// Validate checks loopback-only bindings, port bounds, and executable safety.
func (c WanVideoConfig) Validate() error {
	if strings.TrimSpace(c.BaseURL) != "" {
		if validatedLoopbackHTTPURL(c.BaseURL) == "" {
			return fmt.Errorf("%w: base_url must be a direct loopback HTTP URL with an explicit port", ErrInvalidWanConfig)
		}
	}
	if c.Port < 0 || c.Port > 65535 {
		return fmt.Errorf("%w: port %d is out of range", ErrInvalidWanConfig, c.Port)
	}
	if bin := strings.TrimSpace(c.BinaryPath); bin != "" {
		if err := validateExecutableToken(bin); err != nil {
			return fmt.Errorf("%w: %w", ErrInvalidWanConfig, err)
		}
	}
	if err := validateSidecarExtraArgs(c.ExtraArgs); err != nil {
		return fmt.Errorf("%w: %w", ErrInvalidWanConfig, err)
	}
	if err := validateSidecarExtraEnv(c.Env); err != nil {
		return fmt.Errorf("%w: %w", ErrInvalidWanConfig, err)
	}
	return nil
}

// VideoGenerateRequest describes one local short-clip text-to-video job.
type VideoGenerateRequest struct {
	Model             string
	Prompt            string
	NegativePrompt    string
	Width             int
	Height            int
	FPS               int
	DurationSeconds   int
	NumFrames         int
	Steps             int
	Guidance          *float64
	Seed              *int64
	DisallowSoftYield bool
}

// VideoGenerateResult holds generated video bytes, integrity metadata, and
// ExclusiveLease arbitration telemetry.
type VideoGenerateResult struct {
	Model           string      `json:"model"`
	VideoBytes      []byte      `json:"-"`
	ContentType     string      `json:"content_type"`
	Width           int         `json:"width"`
	Height          int         `json:"height"`
	FPS             int         `json:"fps"`
	DurationSeconds int         `json:"duration_seconds"`
	NumFrames       int         `json:"num_frames"`
	Steps           int         `json:"steps"`
	Seed            *int64      `json:"seed,omitempty"`
	SizeBytes       int         `json:"size_bytes"`
	SHA256          string      `json:"sha256"`
	ArbiterStrategy Strategy    `json:"arbiter_strategy,omitempty"`
	YieldedModels   []string    `json:"yielded_models,omitempty"`
	YieldReason     string      `json:"yield_reason,omitempty"`
	DurationMs      int64       `json:"duration_ms"`
	CreatedAt       time.Time   `json:"created_at"`
	Preset          VideoPreset `json:"preset"`
}

// WanVideoStatus summarizes local video worker availability and active state.
type WanVideoStatus struct {
	Installed   bool          `json:"installed"`
	InstallHint string        `json:"install_hint,omitempty"`
	Running     bool          `json:"running"`
	Attached    bool          `json:"attached"`
	ActiveModel string        `json:"active_model,omitempty"`
	Presets     []VideoPreset `json:"presets"`
}

// WanVideoAdapter executes Wan2.1-T2V-1.3B short-clip generation under an
// ExclusiveLease and terminates the managed MLX worker process immediately on
// job completion so 100% of Metal memory returns to macOS before releasing the lease.
type WanVideoAdapter struct {
	cfg                 WanVideoConfig
	attachedBaseURL     string
	startupTimeout      time.Duration
	requestTimeout      time.Duration
	gracefulStopTimeout time.Duration
	arbiter             *MemoryArbiter
	client              *http.Client
	lookPath            func(string) (string, error)
	now                 func() time.Time

	launchMu    sync.Mutex
	mu          sync.Mutex
	closed      bool
	cmd         *exec.Cmd
	exited      chan struct{}
	activeModel string
}

// NewWanVideoAdapter constructs a validated WanVideoAdapter.
func NewWanVideoAdapter(cfg WanVideoConfig) (*WanVideoAdapter, error) {
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	startupTimeout := cfg.StartupTimeout
	if startupTimeout <= 0 {
		startupTimeout = DefaultWanStartupTimeout
	}
	requestTimeout := cfg.RequestTimeout
	if requestTimeout <= 0 {
		requestTimeout = DefaultWanRequestTimeout
	}
	gracefulStop := cfg.GracefulStopTimeout
	if gracefulStop <= 0 {
		gracefulStop = DefaultWanGracefulStopTimeout
	}
	httpClient := wrapLoopbackHTTPClient(cfg.HTTPClient, requestTimeout)
	lookPath := cfg.LookPath
	if lookPath == nil {
		lookPath = exec.LookPath
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	attached := ""
	if strings.TrimSpace(cfg.BaseURL) != "" {
		attached = validatedLoopbackHTTPURL(cfg.BaseURL)
	}
	return &WanVideoAdapter{
		cfg:                 cfg,
		attachedBaseURL:     attached,
		startupTimeout:      startupTimeout,
		requestTimeout:      requestTimeout,
		gracefulStopTimeout: gracefulStop,
		arbiter:             cfg.Arbiter,
		client:              httpClient,
		lookPath:            lookPath,
		now:                 nowFn,
	}, nil
}

// Status reports whether a local Wan2.1 MLX worker is installed, currently
// running, and lists all curated 24 GiB video presets.
func (a *WanVideoAdapter) Status() WanVideoStatus {
	if a == nil {
		return WanVideoStatus{
			Installed:   false,
			InstallHint: WanVideoInstallHint,
			Presets:     BuiltinVideoPresets(),
		}
	}
	_, installErr := a.resolveBinary()
	installed := a.attachedBaseURL != "" || installErr == nil

	a.mu.Lock()
	running := a.cmd != nil || a.attachedBaseURL != ""
	activeModel := a.activeModel
	a.mu.Unlock()

	hint := ""
	if !installed {
		hint = WanVideoInstallHint
	}
	return WanVideoStatus{
		Installed:   installed,
		InstallHint: hint,
		Running:     running,
		Attached:    a.attachedBaseURL != "",
		ActiveModel: activeModel,
		Presets:     BuiltinVideoPresets(),
	}
}

// Running reports whether a managed Wan2.1 worker subprocess is currently alive.
func (a *WanVideoAdapter) Running() bool {
	if a == nil {
		return false
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.cmd != nil
}

// Preflight validates req, rejects 14B OOM models, and verifies worker binary
// availability WITHOUT acquiring ExclusiveLease or unloading any active LLM.
func (a *WanVideoAdapter) Preflight(req VideoGenerateRequest) (VideoGenerateRequest, VideoPreset, error) {
	if a == nil {
		return VideoGenerateRequest{}, VideoPreset{}, errors.New("wan video adapter is nil")
	}
	normalized, preset, err := normalizeVideoRequest(req)
	if err != nil {
		return VideoGenerateRequest{}, VideoPreset{}, err
	}
	if a.attachedBaseURL == "" {
		if _, binErr := a.resolveBinary(); binErr != nil {
			return VideoGenerateRequest{}, VideoPreset{}, binErr
		}
	}
	return normalized, preset, nil
}

// Generate validates req, verifies worker availability before unloading any LLM,
// acquires an ExclusiveLease from MemoryArbiter, launches a one-shot loopback
// Wan2.1 MLX worker, collects verified MP4/WebM bytes, and terminates the worker
// process BEFORE releasing the ExclusiveLease so Metal memory returns immediately.
func (a *WanVideoAdapter) Generate(ctx context.Context, req VideoGenerateRequest) (VideoGenerateResult, error) {
	normalized, preset, err := a.Preflight(req)
	if err != nil {
		return VideoGenerateResult{}, err
	}

	var lease *Lease
	if a.arbiter != nil {
		lease, err = a.arbiter.AcquireExclusive(ctx, LeaseRequest{
			Modality:           ModalityVideo,
			ModelID:            preset.ID,
			EstimatedPeakBytes: preset.EstimatedPeakBytes,
			RequireExclusive:   true,
			DisallowSoftYield:  normalized.DisallowSoftYield,
		})
		if err != nil {
			return VideoGenerateResult{}, err
		}
		defer lease.Release()
	}

	startedAt := a.now().UTC()
	videoBytes, contentType, err := a.runOneShotWorker(ctx, preset, normalized)
	if err != nil {
		return VideoGenerateResult{}, err
	}

	sum := sha256.Sum256(videoBytes)
	res := VideoGenerateResult{
		Model:           preset.ID,
		VideoBytes:      videoBytes,
		ContentType:     contentType,
		Width:           normalized.Width,
		Height:          normalized.Height,
		FPS:             normalized.FPS,
		DurationSeconds: normalized.DurationSeconds,
		NumFrames:       normalized.NumFrames,
		Steps:           normalized.Steps,
		Seed:            normalized.Seed,
		SizeBytes:       len(videoBytes),
		SHA256:          hex.EncodeToString(sum[:]),
		DurationMs:      max(int64(0), a.now().UTC().Sub(startedAt).Milliseconds()),
		CreatedAt:       a.now().UTC(),
		Preset:          preset,
	}
	if lease != nil {
		res.ArbiterStrategy = lease.Strategy
		res.YieldedModels = slices.Clone(lease.YieldedModels)
		res.YieldReason = lease.YieldReason
	}
	return res, nil
}

// Close immediately terminates any running managed Wan2.1 worker subprocess.
func (a *WanVideoAdapter) Close(ctx context.Context) error {
	if a == nil {
		return nil
	}
	a.mu.Lock()
	a.closed = true
	cmd := a.cmd
	exited := a.exited
	a.cmd = nil
	a.exited = nil
	a.activeModel = ""
	a.mu.Unlock()

	return a.stopProcess(ctx, cmd, exited)
}

func (a *WanVideoAdapter) resolveBinary() (string, error) {
	if configured := strings.TrimSpace(a.cfg.BinaryPath); configured != "" {
		if err := validateExecutableToken(configured); err != nil {
			return "", fmt.Errorf("%w: %w", ErrInvalidWanConfig, err)
		}
		if filepath.IsAbs(configured) {
			info, err := os.Stat(configured)
			if err != nil || info.IsDir() {
				return "", &WanVideoNotInstalledError{Binary: configured, Hint: WanVideoInstallHint}
			}
			return configured, nil
		}
		resolved, err := a.lookPath(configured)
		if err != nil {
			return "", &WanVideoNotInstalledError{Binary: configured, Hint: WanVideoInstallHint}
		}
		return resolved, nil
	}
	for _, candidate := range []string{"mlx-video", "mlx_video", "mlx-diffuser"} {
		if resolved, err := a.lookPath(candidate); err == nil && strings.TrimSpace(resolved) != "" {
			return resolved, nil
		}
	}
	return "", &WanVideoNotInstalledError{Binary: "mlx-video", Hint: WanVideoInstallHint}
}

func (a *WanVideoAdapter) runOneShotWorker(
	ctx context.Context,
	preset VideoPreset,
	req VideoGenerateRequest,
) ([]byte, string, error) {
	if a.attachedBaseURL != "" {
		a.mu.Lock()
		if a.closed {
			a.mu.Unlock()
			return nil, "", errors.New("wan video adapter is closed")
		}
		a.activeModel = preset.ID
		a.mu.Unlock()
		defer func() {
			a.mu.Lock()
			a.activeModel = ""
			a.mu.Unlock()
		}()
		return a.invokeWorker(ctx, a.attachedBaseURL, preset, req)
	}

	a.launchMu.Lock()
	defer a.launchMu.Unlock()

	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return nil, "", errors.New("wan video adapter is closed")
	}
	a.mu.Unlock()

	bin, err := a.resolveBinary()
	if err != nil {
		return nil, "", err
	}

	port := a.cfg.Port
	if port == 0 {
		allocated, portErr := allocateLoopbackPort()
		if portErr != nil {
			return nil, "", fmt.Errorf("%w: allocate loopback port: %w", ErrWanWorkerFailed, portErr)
		}
		port = allocated
	}

	args := buildWanWorkerServeArgs(preset, port, a.cfg.ExtraArgs)
	cmd := exec.Command(bin, args...)
	cmd.Env = buildIsolatedSidecarEnv(os.Environ(), a.cfg.Env)
	if err := process.Start(cmd); err != nil {
		return nil, "", fmt.Errorf("%w: start wan video worker: %w", ErrWanWorkerFailed, err)
	}

	exited := make(chan struct{})
	workerURL := fmt.Sprintf("http://%s:%d", DefaultWanVideoHost, port)

	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		go func() {
			_ = cmd.Wait()
			_ = process.Signal(cmd, syscall.SIGKILL)
			_ = process.WaitEmpty(cmd, 2*time.Second)
			process.Release(cmd)
			close(exited)
		}()
		_ = a.stopProcess(context.Background(), cmd, exited)
		return nil, "", errors.New("wan video adapter closed during startup")
	}
	a.cmd = cmd
	a.exited = exited
	a.activeModel = preset.ID
	a.mu.Unlock()

	go func() {
		_ = cmd.Wait()
		_ = process.Signal(cmd, syscall.SIGKILL)
		_ = process.WaitEmpty(cmd, 2*time.Second)
		process.Release(cmd)
		a.mu.Lock()
		if a.cmd == cmd {
			a.cmd = nil
			a.exited = nil
			a.activeModel = ""
		}
		a.mu.Unlock()
		close(exited)
	}()

	// Always terminate and wait for full process exit BEFORE returning so 100%
	// of Metal unified memory is released back to macOS prior to lease.Release().
	defer func() {
		stopCtx, cancel := context.WithTimeout(context.Background(), a.gracefulStopTimeout)
		defer cancel()
		_ = a.stopProcess(stopCtx, cmd, exited)
	}()

	if err := a.waitForReady(ctx, workerURL, exited); err != nil {
		return nil, "", err
	}

	return a.invokeWorker(ctx, workerURL, preset, req)
}

func (a *WanVideoAdapter) waitForReady(ctx context.Context, baseURL string, exited <-chan struct{}) error {
	waitCtx, cancel := context.WithTimeout(ctx, a.startupTimeout)
	defer cancel()

	ticker := time.NewTicker(40 * time.Millisecond)
	defer ticker.Stop()

	for {
		if a.probeHealth(waitCtx, baseURL) {
			return nil
		}
		select {
		case <-exited:
			return fmt.Errorf("%w: wan video worker exited before becoming ready", ErrWanWorkerFailed)
		case <-waitCtx.Done():
			return fmt.Errorf("%w: timed out waiting for wan video worker readiness: %w", ErrWanWorkerFailed, waitCtx.Err())
		case <-ticker.C:
		}
	}
}

func (a *WanVideoAdapter) probeHealth(ctx context.Context, baseURL string) bool {
	for _, suffix := range []string{"/health", "/v1/models"} {
		probeCtx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
		req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, baseURL+suffix, nil)
		if err != nil {
			cancel()
			continue
		}
		resp, err := a.client.Do(req)
		cancel()
		if err != nil {
			continue
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		if resp.StatusCode == http.StatusOK {
			return true
		}
	}
	return false
}

func (a *WanVideoAdapter) invokeWorker(
	ctx context.Context,
	baseURL string,
	preset VideoPreset,
	req VideoGenerateRequest,
) ([]byte, string, error) {
	if validatedLoopbackHTTPURL(baseURL) == "" {
		return nil, "", fmt.Errorf("%w: refusing non-loopback video worker target", ErrWanWorkerFailed)
	}

	reqCtx, cancel := context.WithTimeout(ctx, a.requestTimeout)
	defer cancel()

	payload := map[string]any{
		"model":            preset.UpstreamModel,
		"prompt":           req.Prompt,
		"width":            req.Width,
		"height":           req.Height,
		"fps":              req.FPS,
		"duration_seconds": req.DurationSeconds,
		"num_frames":       req.NumFrames,
		"steps":            req.Steps,
		"response_format":  "b64_json",
	}
	if req.NegativePrompt != "" {
		payload["negative_prompt"] = req.NegativePrompt
	}
	if req.Guidance != nil {
		payload["guidance"] = *req.Guidance
	}
	if req.Seed != nil {
		payload["seed"] = *req.Seed
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return nil, "", fmt.Errorf("encode wan video request: %w", err)
	}

	httpReq, err := http.NewRequestWithContext(reqCtx, http.MethodPost, baseURL+"/v1/videos/generations", bytes.NewReader(encoded))
	if err != nil {
		return nil, "", fmt.Errorf("build wan video request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")

	resp, err := a.client.Do(httpReq)
	if err != nil {
		return nil, "", fmt.Errorf("%w: %w", ErrWanWorkerFailed, err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return nil, "", fmt.Errorf("%w: worker returned HTTP %d: %s", ErrWanWorkerFailed, resp.StatusCode, strings.TrimSpace(string(errBody)))
	}

	ct := strings.ToLower(strings.TrimSpace(strings.Split(resp.Header.Get("Content-Type"), ";")[0]))
	if strings.HasPrefix(ct, "video/") || ct == "application/octet-stream" {
		raw, readErr := readBoundedVideo(resp.Body, MaxGeneratedVideoBytes)
		if readErr != nil {
			return nil, "", readErr
		}
		detected, ok := detectVideoMimeType(raw)
		if !ok {
			return nil, "", fmt.Errorf("%w: worker returned unsupported video bytes", ErrWanWorkerFailed)
		}
		return raw, detected, nil
	}

	maxJSONBytes := int64(((MaxGeneratedVideoBytes+2)/3)*4) + (256 << 10)
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxJSONBytes+1))
	if err != nil {
		return nil, "", fmt.Errorf("%w: read video response: %w", ErrWanWorkerFailed, err)
	}
	if int64(len(body)) > maxJSONBytes {
		return nil, "", fmt.Errorf("%w: video response exceeds %d byte limit", ErrWanWorkerFailed, MaxGeneratedVideoBytes)
	}

	var envelope struct {
		B64JSON string `json:"b64_json"`
		Data    []struct {
			B64JSON string `json:"b64_json"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		return nil, "", fmt.Errorf("%w: decode video JSON response: %w", ErrWanWorkerFailed, err)
	}
	rawB64 := strings.TrimSpace(envelope.B64JSON)
	if rawB64 == "" && len(envelope.Data) > 0 {
		rawB64 = strings.TrimSpace(envelope.Data[0].B64JSON)
	}
	if rawB64 == "" {
		return nil, "", fmt.Errorf("%w: worker response contained no video data", ErrWanWorkerFailed)
	}
	decoded, err := base64.StdEncoding.DecodeString(rawB64)
	if err != nil {
		return nil, "", fmt.Errorf("%w: decode base64 video: %w", ErrWanWorkerFailed, err)
	}
	if len(decoded) == 0 || len(decoded) > MaxGeneratedVideoBytes {
		return nil, "", fmt.Errorf("%w: decoded video size %d is out of bounds", ErrWanWorkerFailed, len(decoded))
	}
	detected, ok := detectVideoMimeType(decoded)
	if !ok {
		return nil, "", fmt.Errorf("%w: decoded payload is not a valid MP4 or WebM video", ErrWanWorkerFailed)
	}
	return decoded, detected, nil
}

func (a *WanVideoAdapter) stopProcess(ctx context.Context, cmd *exec.Cmd, exited <-chan struct{}) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	_ = signalSidecarGroupStop(cmd)
	if exited == nil {
		return nil
	}
	timer := time.NewTimer(a.gracefulStopTimeout)
	defer timer.Stop()
	select {
	case <-exited:
		return nil
	case <-timer.C:
		_ = killSidecarGroup(cmd)
		<-exited
		return nil
	case <-ctx.Done():
		_ = killSidecarGroup(cmd)
		<-exited
		return ctx.Err()
	}
}

func buildWanWorkerServeArgs(preset VideoPreset, port int, extra []string) []string {
	args := make([]string, 0, 12+len(extra))
	args = append(args,
		"serve",
		"--host", DefaultWanVideoHost,
		"--port", strconv.Itoa(port),
		"--model", preset.UpstreamModel,
	)
	for _, arg := range extra {
		if trimmed := strings.TrimSpace(arg); trimmed != "" {
			args = append(args, trimmed)
		}
	}
	return args
}

func normalizeVideoRequest(req VideoGenerateRequest) (VideoGenerateRequest, VideoPreset, error) {
	modelID := strings.TrimSpace(req.Model)
	if modelID == "" {
		modelID = PresetWan21T2V13BID
	}
	if IsRejectedHeavyVideoModel(modelID) {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf(
			"%w: %q is a 14B-class/heavy video model that triggers Metal OOM on 24 GB Macs; use %s instead",
			ErrUnsupportedHeavyVideoModel, modelID, PresetWan21T2V13BID,
		)
	}
	preset, ok := LookupVideoPreset(modelID)
	if !ok {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf(
			"%w: %q (supported: %s)",
			ErrUnknownVideoPreset, modelID, PresetWan21T2V13BID,
		)
	}
	prompt := strings.TrimSpace(req.Prompt)
	if prompt == "" || len(prompt) > MaxPromptLength || strings.ContainsRune(prompt, '\x00') || !utf8.ValidString(prompt) {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf("%w: prompt must be non-empty UTF-8 up to %d characters without NUL", ErrInvalidVideoRequest, MaxPromptLength)
	}
	if len(req.NegativePrompt) > MaxPromptLength || strings.ContainsRune(req.NegativePrompt, '\x00') || !utf8.ValidString(req.NegativePrompt) {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf("%w: negative_prompt is invalid", ErrInvalidVideoRequest)
	}

	width := req.Width
	if width == 0 {
		width = preset.DefaultWidth
	}
	height := req.Height
	if height == 0 {
		height = preset.DefaultHeight
	}
	if width < MinVideoDimension || width > MaxVideoWidth || width%16 != 0 {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf("%w: width must be between %d and %d and divisible by 16", ErrInvalidVideoRequest, MinVideoDimension, MaxVideoWidth)
	}
	if height < MinVideoDimension || height > MaxVideoHeight || height%16 != 0 {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf("%w: height must be between %d and %d and divisible by 16", ErrInvalidVideoRequest, MinVideoDimension, MaxVideoHeight)
	}

	fps := req.FPS
	if fps == 0 {
		fps = preset.DefaultFPS
	}
	if fps < MinVideoFPS || fps > MaxVideoFPS {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf("%w: fps must be between %d and %d", ErrInvalidVideoRequest, MinVideoFPS, MaxVideoFPS)
	}

	duration := req.DurationSeconds
	if duration == 0 {
		duration = preset.DefaultDurationSeconds
	}
	if duration < MinVideoDurationSeconds || duration > MaxVideoDurationSeconds {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf("%w: duration_seconds must be between %d and %d on 24 GB hosts", ErrInvalidVideoRequest, MinVideoDurationSeconds, MaxVideoDurationSeconds)
	}

	numFrames := req.NumFrames
	if numFrames == 0 {
		// Wan2.1 temporal VAE uses 4k+1 frames (for example 49 frames for 3s @ 16fps).
		raw := duration * fps
		numFrames = ((raw + 3) / 4 * 4) + 1
	}
	maxFrames := MaxVideoDurationSeconds*MaxVideoFPS + 1
	if numFrames < 5 || numFrames > maxFrames {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf("%w: num_frames must be between 5 and %d", ErrInvalidVideoRequest, maxFrames)
	}

	steps := req.Steps
	if steps == 0 {
		steps = preset.DefaultSteps
	}
	if steps < 1 || steps > MaxVideoInferenceSteps {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf("%w: steps must be between 1 and %d", ErrInvalidVideoRequest, MaxVideoInferenceSteps)
	}
	if req.Guidance != nil && (math.IsNaN(*req.Guidance) || math.IsInf(*req.Guidance, 0) || *req.Guidance < 0 || *req.Guidance > 30) {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf("%w: guidance must be between 0 and 30", ErrInvalidVideoRequest)
	}
	if req.Seed != nil && *req.Seed < 0 {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf("%w: seed must be non-negative", ErrInvalidVideoRequest)
	}

	normalized := req
	normalized.Model = preset.ID
	normalized.Prompt = prompt
	normalized.NegativePrompt = strings.TrimSpace(req.NegativePrompt)
	normalized.Width = width
	normalized.Height = height
	normalized.FPS = fps
	normalized.DurationSeconds = duration
	normalized.NumFrames = numFrames
	normalized.Steps = steps
	return normalized, preset, nil
}

func readBoundedVideo(r io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, fmt.Errorf("%w: read video bytes: %w", ErrWanWorkerFailed, err)
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("%w: video exceeds %d byte limit", ErrWanWorkerFailed, limit)
	}
	if len(data) == 0 {
		return nil, fmt.Errorf("%w: empty video body", ErrWanWorkerFailed)
	}
	return data, nil
}

// DetectVideoMimeType inspects leading container magic bytes and returns the
// verified video MIME type (video/mp4 or video/webm).
func DetectVideoMimeType(data []byte) (string, bool) {
	return detectVideoMimeType(data)
}

func detectVideoMimeType(data []byte) (string, bool) {
	if len(data) >= 12 && string(data[4:8]) == "ftyp" {
		return "video/mp4", true
	}
	if len(data) >= 4 &&
		data[0] == 0x1A && data[1] == 0x45 && data[2] == 0xDF && data[3] == 0xA3 {
		return "video/webm", true
	}
	return "", false
}
