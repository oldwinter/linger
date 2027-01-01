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
	"mime/multipart"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	// PresetFlux2Klein4BID is the fast default Apache-2.0 4-bit MLX image preset
	// supporting both text-to-image and instruction-based image editing.
	PresetFlux2Klein4BID = "flux2-klein-4b"
	// PresetZImageTurboID is the low-memory Apache-2.0 4-bit MLX image preset
	// (5.5 GiB peak) that coexists with a 9B LLM on 24 GB Macs and excels at
	// bilingual Chinese/English text rendering.
	PresetZImageTurboID = "z-image-turbo"

	// MFluxFlux2CLI is the upstream filipstrand/mflux v0.24.0 CLI entrypoint for
	// FLUX.2 Klein 4B text-to-image generation.
	MFluxFlux2CLI = "mflux-generate-flux2"
	// MFluxFlux2EditCLI is the upstream filipstrand/mflux v0.24.0 CLI entrypoint
	// for FLUX.2 Klein 4B instruction-based image editing (--image-paths).
	MFluxFlux2EditCLI = "mflux-generate-flux2-edit"
	// MFluxZImageTurboCLI is the upstream filipstrand/mflux v0.24.0 CLI entrypoint
	// for Z-Image-Turbo text-to-image generation.
	MFluxZImageTurboCLI = "mflux-generate-z-image-turbo"

	// DefaultMFluxHost enforces loopback binding for the managed mflux sidecar.
	DefaultMFluxHost = "127.0.0.1"
	// DefaultMFluxIdleTTL is the idle lifetime after which the managed mflux
	// sidecar process is terminated to return 100% of Metal memory to macOS.
	DefaultMFluxIdleTTL = 60 * time.Second
	// DefaultMFluxStartupTimeout bounds waiting for an on-demand mflux sidecar
	// to report healthy on loopback.
	DefaultMFluxStartupTimeout = 30 * time.Second
	// DefaultMFluxRequestTimeout bounds a single local image generation request.
	DefaultMFluxRequestTimeout = 180 * time.Second
	// DefaultMFluxGracefulStopTimeout bounds graceful shutdown before SIGKILL.
	DefaultMFluxGracefulStopTimeout = 5 * time.Second

	// MaxGeneratedImageBytes caps generated image responses (20 MiB).
	MaxGeneratedImageBytes = 20 << 20
	// MaxReferenceImageBytes caps input reference images for editing (16 MiB).
	MaxReferenceImageBytes = 16 << 20
	// MaxPromptLength caps image prompt characters.
	MaxPromptLength = 100000
	// MinImageDimension is the smallest allowed generated image edge in pixels.
	MinImageDimension = 256
	// MaxImageDimension is the largest allowed generated image edge in pixels.
	MaxImageDimension = 2048
	// MaxInferenceSteps bounds diffusion steps to prevent runaway compute.
	MaxInferenceSteps = 50

	// MFluxInstallHint provides clear, actionable installation instructions when
	// mflux is not installed on the host machine.
	MFluxInstallHint = "mflux is not installed on this computer. Install mflux >= 0.25.0 (Python >= 3.11, Pillow >= 13.0.0) on Apple Silicon macOS with `uv tool install mflux --with 'pillow>=13.0.0'` (or `pipx install 'mflux>=0.25.0'`), or set LINGER_LOCAL_MEDIA_MFLUX_BIN to an existing mflux executable, then retry `teamhub image-gen --provider local`."
)

var (
	// ErrMFluxNotInstalled reports that no mflux executable was found.
	ErrMFluxNotInstalled = errors.New("mflux binary is not installed")
	// ErrUnknownImagePreset reports an unsupported local image preset ID.
	ErrUnknownImagePreset = errors.New("unknown local image model preset")
	// ErrInvalidImageRequest reports malformed generation parameters or inputs.
	ErrInvalidImageRequest = errors.New("invalid local image generation request")
	// ErrInvalidMFluxConfig reports unsafe or malformed adapter configuration.
	ErrInvalidMFluxConfig = errors.New("invalid mflux adapter configuration")
	// ErrMFluxSidecarFailed reports a sidecar launch or HTTP execution failure.
	ErrMFluxSidecarFailed = errors.New("mflux sidecar request failed")
)

// MFluxNotInstalledError wraps ErrMFluxNotInstalled with actionable setup text.
type MFluxNotInstalledError struct {
	Binary string
	Hint   string
}

// Error returns a human-readable installation guidance message.
func (e *MFluxNotInstalledError) Error() string {
	if e == nil {
		return MFluxInstallHint
	}
	if strings.TrimSpace(e.Hint) != "" {
		return e.Hint
	}
	return MFluxInstallHint
}

// Unwrap allows errors.Is(err, ErrMFluxNotInstalled).
func (e *MFluxNotInstalledError) Unwrap() error {
	return ErrMFluxNotInstalled
}

// ImagePreset describes one vetted local MLX image generation model (per-preset
// license is declared in License).
type ImagePreset struct {
	ID                       string `json:"id"`
	Name                     string `json:"name"`
	UpstreamModel            string `json:"upstream_model"`
	UpstreamRepoID           string `json:"upstream_repo_id,omitempty"`
	PreQuantizedRepoPattern  string `json:"prequantized_repo_pattern,omitempty"`
	License                  string `json:"license"`
	Quantization             string `json:"quantization"`
	EstimatedDiskBytes       uint64 `json:"estimated_disk_bytes"`
	EstimatedPeakBytes       uint64 `json:"estimated_peak_bytes"`
	DefaultWidth             int    `json:"default_width"`
	DefaultHeight            int    `json:"default_height"`
	DefaultSteps             int    `json:"default_steps"`
	SupportsEdit             bool   `json:"supports_edit"`
	SupportsSmallTextEncoder bool   `json:"supports_small_text_encoder,omitempty"`
	NoVAE                    bool   `json:"no_vae,omitempty"`
	MinMFluxVersion          string `json:"min_mflux_version,omitempty"`
	Default                  bool   `json:"default"`
	Description              string `json:"description"`
}

// BuiltinImagePresets returns the curated local MLX image presets tuned for
// Apple Silicon Macs (including mflux v0.25.0 Qwen-Image-2.1 and Iris-3B).
// Per-preset licensing is declared on each ImagePreset.License field.
func BuiltinImagePresets() []ImagePreset {
	base := []ImagePreset{
		{
			ID:                      PresetFlux2Klein4BID,
			Name:                    "FLUX.2 Klein 4B (4-bit MLX)",
			UpstreamModel:           "flux2-klein-4b",
			UpstreamRepoID:          "black-forest-labs/FLUX.2-klein-4B",
			PreQuantizedRepoPattern: "mflux-community/flux2-klein-4b-mflux-q{bits}",
			License:                 "Apache-2.0",
			Quantization:            "4-bit",
			EstimatedDiskBytes:      4617089843,               // ~4.3 GiB
			EstimatedPeakBytes:      (10 << 30) + (512 << 20), // 10.5 GiB peak (soft-yields 20B LLM on 24 GiB)
			DefaultWidth:            1024,
			DefaultHeight:           1024,
			DefaultSteps:            4,
			SupportsEdit:            true,
			Default:                 true,
			Description:             "Fast 4-bit MLX default for 24 GB Apple Silicon (~15-16s for 1024x1024). Supports text-to-image and instruction-based image editing.",
		},
		{
			ID:                      PresetZImageTurboID,
			Name:                    "Z-Image-Turbo (4-bit MLX)",
			UpstreamModel:           "z-image-turbo",
			UpstreamRepoID:          "Tongyi-MAI/Z-Image-Turbo",
			PreQuantizedRepoPattern: "mflux-community/z-image-turbo-mflux-q{bits}",
			License:                 "Apache-2.0",
			Quantization:            "4-bit",
			EstimatedDiskBytes:      5905580032,              // ~5.5 GiB
			EstimatedPeakBytes:      (5 << 30) + (512 << 20), // 5.5 GiB peak (coexists with 9B LLM on 24 GiB)
			DefaultWidth:            1024,
			DefaultHeight:           1024,
			DefaultSteps:            9,
			SupportsEdit:            false,
			Default:                 false,
			Description:             "Low-memory 4-bit MLX preset (5.5 GiB peak, coexists with a 9B LLM on 24 GB Macs) with strong Chinese and English text rendering.",
		},
	}
	return append(base, frontierImagePresets()...)
}

// LookupImagePreset finds a built-in local image preset by ID.
func LookupImagePreset(modelID string) (ImagePreset, bool) {
	trimmed := strings.TrimSpace(modelID)
	for _, preset := range BuiltinImagePresets() {
		if preset.ID == trimmed {
			return preset, true
		}
	}
	return ImagePreset{}, false
}

// MFluxConfig configures an mflux adapter that runs upstream filipstrand/mflux
// v0.24.0 one-shot CLIs by default, or attaches to an existing loopback HTTP
// sidecar when BaseURL is provided.
type MFluxConfig struct {
	// BinaryPath optionally overrides the mflux executable for all presets
	// (for example via LINGER_LOCAL_MEDIA_MFLUX_BIN or tests). When empty,
	// each preset resolves its real upstream mflux CLI binary
	// (`mflux-generate-flux2`, `mflux-generate-flux2-edit`,
	// `mflux-generate-z-image-turbo`). Must not contain shell metacharacters
	// or path traversal.
	BinaryPath string
	// BaseURL optionally attaches to an already-running loopback mflux HTTP
	// server (strictly 127.0.0.1 / localhost / ::1 with explicit port), such as
	// mfluxible or mflux-server. Leave empty for controlled one-shot CLI runs.
	BaseURL string
	// Port is retained for configuration compatibility and validated in [0, 65535].
	Port int
	// IdleTTL is retained for status reporting compatibility. Defaults to 60s;
	// one-shot CLI runs release 100% of Metal memory immediately on exit.
	IdleTTL time.Duration
	// StartupTimeout is retained for configuration compatibility.
	StartupTimeout time.Duration
	// RequestTimeout bounds one local image generation CLI run or HTTP call.
	RequestTimeout time.Duration
	// GracefulStopTimeout bounds waiting for graceful process-group exit before SIGKILL.
	GracefulStopTimeout time.Duration
	// Arbiter optionally coordinates 24 GiB unified memory before generation.
	Arbiter *MemoryArbiter
	// HTTPClient optionally overrides the loopback HTTP client (attached mode / tests).
	HTTPClient *http.Client
	// LookPath optionally overrides executable discovery (tests). When nil,
	// discovery searches PATH plus ExtraPathDirs and DefaultUserBinDirs
	// (~/.local/bin, /opt/homebrew/bin, /usr/local/bin).
	LookPath func(file string) (string, error)
	// ExtraPathDirs optionally lists extra directories searched before
	// DefaultUserBinDirs when LookPath is nil (for example macOS login-shell PATH).
	ExtraPathDirs []string
	// ModelBaseDir optionally names the root directory where managed mflux
	// weights live (<ModelBaseDir>/multimodal/mflux/<preset-id>). When a preset's
	// local quantized weights exist there, mflux receives `--model <dir>
	// --base-model <preset>` instead of downloading from Hugging Face on demand.
	ModelBaseDir string
	// ExtraArgs appends validated non-network CLI arguments to the mflux CLI.
	ExtraArgs []string
	// Env optionally appends validated KEY=VALUE environment entries to the
	// isolated CLI environment (never inheriting ambient host secrets).
	Env []string
	// HostTotalMemoryBytes optionally overrides physical unified memory size for
	// deterministic memory-tier quantization selection (falls back to Arbiter).
	HostTotalMemoryBytes uint64
	// RuntimeProbe optionally overrides mflux/Python/Pillow version probing.
	RuntimeProbe func(ctx context.Context, binaryPath string) (MFluxRuntimeProbe, error)
	// ProbeTimeout bounds default Python/Pillow runtime version probing.
	ProbeTimeout time.Duration
	// RequireVerifiedSecurityFloor fails closed when Python/Pillow versions
	// cannot be probed (off by default so mock test binaries keep working).
	RequireVerifiedSecurityFloor bool
	// Now overrides time.Now (tests).
	Now func() time.Time
}

// Validate checks loopback-only bindings, port bounds, and command safety.
func (c MFluxConfig) Validate() error {
	if strings.TrimSpace(c.BaseURL) != "" {
		if validatedLoopbackHTTPURL(c.BaseURL) == "" {
			return fmt.Errorf("%w: base_url must be a direct loopback HTTP URL with an explicit port", ErrInvalidMFluxConfig)
		}
	}
	if c.Port < 0 || c.Port > 65535 {
		return fmt.Errorf("%w: port %d is out of range", ErrInvalidMFluxConfig, c.Port)
	}
	if bin := strings.TrimSpace(c.BinaryPath); bin != "" {
		if err := validateExecutableToken(bin); err != nil {
			return fmt.Errorf("%w: %w", ErrInvalidMFluxConfig, err)
		}
	}
	if baseDir := strings.TrimSpace(c.ModelBaseDir); baseDir != "" {
		if err := validateSafeConfigDirPath("model_base_dir", baseDir); err != nil {
			return fmt.Errorf("%w: %w", ErrInvalidMFluxConfig, err)
		}
	}
	if err := validateSidecarExtraArgs(c.ExtraArgs); err != nil {
		return fmt.Errorf("%w: %w", ErrInvalidMFluxConfig, err)
	}
	if err := validateSidecarExtraEnv(c.Env); err != nil {
		return fmt.Errorf("%w: %w", ErrInvalidMFluxConfig, err)
	}
	return nil
}

// ImageGenerateRequest describes one local image generation or edit call.
type ImageGenerateRequest struct {
	Model                  string
	Prompt                 string
	NegativePrompt         string
	Width                  int
	Height                 int
	Steps                  int
	Guidance               *float64
	Seed                   *int64
	Quantization           string
	SmallTextEncoder       *bool
	ReferenceImageBytes    []byte
	ReferenceImageMimeType string
	DisallowSoftYield      bool
}

// ImageGenerateResult holds generated image bytes, integrity metadata, and
// MemoryArbiter decision telemetry.
type ImageGenerateResult struct {
	Model                string      `json:"model"`
	ImageBytes           []byte      `json:"-"`
	ContentType          string      `json:"content_type"`
	Width                int         `json:"width"`
	Height               int         `json:"height"`
	Steps                int         `json:"steps"`
	Seed                 *int64      `json:"seed,omitempty"`
	Quantization         string      `json:"quantization,omitempty"`
	QuantizationClamped  bool        `json:"quantization_clamped,omitempty"`
	QuantizationWarning  string      `json:"quantization_warning,omitempty"`
	PrequantizedFastPath bool        `json:"prequantized_fast_path,omitempty"`
	ResolvedRepoID       string      `json:"resolved_repo_id,omitempty"`
	SmallTextEncoder     bool        `json:"small_text_encoder,omitempty"`
	SizeBytes            int         `json:"size_bytes"`
	SHA256               string      `json:"sha256"`
	ArbiterStrategy      Strategy    `json:"arbiter_strategy,omitempty"`
	YieldedModels        []string    `json:"yielded_models,omitempty"`
	YieldReason          string      `json:"yield_reason,omitempty"`
	DurationMs           int64       `json:"duration_ms"`
	CreatedAt            time.Time   `json:"created_at"`
	Preset               ImagePreset `json:"preset"`
}

// MFluxStatus summarizes local image runtime availability, v0.25.0 capabilities,
// security-floor compliance, and per-preset readiness.
type MFluxStatus struct {
	Installed               bool                      `json:"installed"`
	InstallHint             string                    `json:"install_hint,omitempty"`
	Running                 bool                      `json:"running"`
	Attached                bool                      `json:"attached"`
	ActiveModel             string                    `json:"active_model,omitempty"`
	IdleTTLSeconds          int                       `json:"idle_ttl_seconds"`
	PresetAvailability      map[string]bool           `json:"preset_availability,omitempty"`
	Presets                 []ImagePreset             `json:"presets"`
	MFluxVersion            string                    `json:"mflux_version,omitempty"`
	PythonVersion           string                    `json:"python_version,omitempty"`
	PillowVersion           string                    `json:"pillow_version,omitempty"`
	PillowVulnerable        *bool                     `json:"pillow_vulnerable,omitempty"`
	SecurityFloorOK         *bool                     `json:"security_floor_ok,omitempty"`
	SecurityAdvisories      []MFluxSecurityAdvisory   `json:"security_advisories,omitempty"`
	SecurityRemediation     string                    `json:"security_remediation,omitempty"`
	PrequantizedSupported   *bool                     `json:"prequantized_supported,omitempty"`
	RecommendedQuantTier    string                    `json:"recommended_quant_tier,omitempty"`
	SmallTextEncoderDefault *bool                     `json:"small_text_encoder_default,omitempty"`
	SupportedFrontierModels []string                  `json:"supported_frontier_models,omitempty"`
	Capabilities            *MFluxRuntimeCapabilities `json:"capabilities,omitempty"`
}

// MFluxAdapter runs upstream filipstrand/mflux v0.24.0 one-shot CLIs under
// 24 GiB MemoryArbiter coordination (or relays to an attached loopback HTTP
// server when BaseURL is configured).
type MFluxAdapter struct {
	cfg                  MFluxConfig
	attachedBaseURL      string
	idleTTL              time.Duration
	requestTimeout       time.Duration
	gracefulStopTimeout  time.Duration
	arbiter              *MemoryArbiter
	client               *http.Client
	lookPath             func(string) (string, error)
	extraPathDirs        []string
	now                  func() time.Time
	testPrepareTracker   func(*exec.Cmd, *managedCommandTracker)
	testAfterWaiterStart func(<-chan struct{})

	closeCtx    context.Context
	closeCancel context.CancelFunc
	inFlightWg  sync.WaitGroup
	cleanup     supervisedCleanupTracker

	oneShotGate oneShotAdmissionGate
	probeMu     sync.Mutex
	probeCache  map[string]cachedMFluxProbe
	launchMu    sync.Mutex
	mu          sync.Mutex
	closed      bool
	cmd         *exec.Cmd
	exited      chan struct{}
	cmdDetached bool
	activeModel string
	inFlight    int
}

// NewMFluxAdapter constructs a validated MFluxAdapter.
func NewMFluxAdapter(cfg MFluxConfig) (*MFluxAdapter, error) {
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	idleTTL := cfg.IdleTTL
	if idleTTL <= 0 {
		idleTTL = DefaultMFluxIdleTTL
	}
	requestTimeout := cfg.RequestTimeout
	if requestTimeout <= 0 {
		requestTimeout = DefaultMFluxRequestTimeout
	}
	gracefulStop := cfg.GracefulStopTimeout
	if gracefulStop <= 0 {
		gracefulStop = DefaultMFluxGracefulStopTimeout
	}
	httpClient := wrapLoopbackHTTPClient(cfg.HTTPClient, requestTimeout)
	extraPathDirs := dedupeCleanDirs(append(slices.Clone(cfg.ExtraPathDirs), extractPathDirsFromEnv(cfg.Env)...))
	lookPath := cfg.LookPath
	if lookPath == nil {
		lookPath = func(file string) (string, error) {
			return LookPathWithFallback(file, extraPathDirs)
		}
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	attached := ""
	if strings.TrimSpace(cfg.BaseURL) != "" {
		attached = validatedLoopbackHTTPURL(cfg.BaseURL)
	}
	closeCtx, closeCancel := context.WithCancel(context.Background())
	return &MFluxAdapter{
		cfg:                 cfg,
		attachedBaseURL:     attached,
		idleTTL:             idleTTL,
		requestTimeout:      requestTimeout,
		gracefulStopTimeout: gracefulStop,
		arbiter:             cfg.Arbiter,
		client:              httpClient,
		lookPath:            lookPath,
		extraPathDirs:       extraPathDirs,
		now:                 nowFn,
		closeCtx:            closeCtx,
		closeCancel:         closeCancel,
	}, nil
}

// Installed reports whether an attached mflux HTTP server is configured or at
// least one built-in preset's mflux CLI binary is available on this computer.
func (a *MFluxAdapter) Installed() bool {
	if a == nil {
		return false
	}
	if a.attachedBaseURL != "" {
		return true
	}
	for _, preset := range BuiltinImagePresets() {
		if _, err := a.ResolveBinaryForPreset(preset.ID, false); err == nil {
			return true
		}
	}
	return false
}

// Status reports whether mflux is installed, per-preset CLI availability,
// currently running state, v0.25.0 capabilities, security-floor status, and
// all supported presets. Never crashes when mflux is missing.
func (a *MFluxAdapter) Status() MFluxStatus {
	presets := BuiltinImagePresets()
	if a == nil {
		st := MFluxStatus{
			Installed:      false,
			InstallHint:    MFluxInstallHint,
			IdleTTLSeconds: int(DefaultMFluxIdleTTL.Seconds()),
			Presets:        presets,
		}
		_, st.PresetAvailability = a.populateStatusFromProbes(&st, presets)
		return st
	}

	var st MFluxStatus
	installed, presetAvail := a.populateStatusFromProbes(&st, presets)

	a.mu.Lock()
	running := a.cmd != nil || (!a.closed && a.attachedBaseURL != "")
	activeModel := a.activeModel
	a.mu.Unlock()

	st.Installed = installed
	if !installed {
		st.InstallHint = MFluxInstallHint
	}
	st.Running = running
	st.Attached = a.attachedBaseURL != ""
	st.ActiveModel = activeModel
	st.IdleTTLSeconds = max(1, int(a.idleTTL.Seconds()))
	st.PresetAvailability = presetAvail
	st.Presets = presets
	return st
}

// Running reports whether a managed mflux CLI subprocess is currently active.
func (a *MFluxAdapter) Running() bool {
	if a == nil {
		return false
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.cmd != nil
}

func (a *MFluxAdapter) isClosed() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.closed
}

func (a *MFluxAdapter) beginInFlight(modelID string, setActiveModel bool) (func(), context.Context, error) {
	return beginAdapterInFlight(
		&a.mu, &a.closed, &a.cmd, &a.cmdDetached, &a.closeCtx, &a.closeCancel,
		&a.inFlight, &a.activeModel, &a.inFlightWg,
		modelID, setActiveModel, "mflux adapter is closed", ErrMFluxSidecarFailed,
	)
}

// Generate validates req, verifies the target preset CLI and offline weight
// availability before unloading any LLM, enforces scaled MemoryArbiter budgets
// (Coexist/SoftYield), and executes either the attached loopback HTTP server
// or a controlled one-shot upstream mflux CLI subprocess that reaps its entire
// process tree before releasing the MemoryArbiter lease.
func (a *MFluxAdapter) Generate(ctx context.Context, req ImageGenerateRequest) (ImageGenerateResult, error) {
	if a == nil {
		return ImageGenerateResult{}, errors.New("mflux adapter is nil")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return ImageGenerateResult{}, err
	}
	if a.isClosed() {
		return ImageGenerateResult{}, errors.New("mflux adapter is closed")
	}
	normalized, preset, err := normalizeImageRequest(req)
	if err != nil {
		return ImageGenerateResult{}, err
	}
	isEdit := len(normalized.ReferenceImageBytes) > 0

	// Verify mflux executable, security/runtime floor, preset version floor, and
	// airgap local-weight availability BEFORE asking MemoryArbiter to soft-yield
	// any resident LLM so preflight failures never evict the user's loaded model.
	resolvedBin, localModelPath, plan, err := a.preflightGeneratePlan(ctx, preset, normalized, isEdit)
	if err != nil {
		return ImageGenerateResult{}, err
	}

	finishInFlight, closeCtx, err := a.beginInFlight(preset.ID, a.attachedBaseURL != "")
	if err != nil {
		return ImageGenerateResult{}, err
	}
	defer finishInFlight()

	if a.attachedBaseURL == "" {
		releaseOneShot, gateErr := a.oneShotGate.acquire(
			ctx, closeCtx, &a.mu, &a.closed, &a.cmd, "mflux adapter is closed", ErrMFluxSidecarFailed,
		)
		if gateErr != nil {
			return ImageGenerateResult{}, gateErr
		}
		defer releaseOneShot()
	}

	execCtx, execCancel := context.WithCancel(ctx)
	stopCloseWatch := context.AfterFunc(closeCtx, execCancel)
	defer stopCloseWatch()
	defer execCancel()

	var lease *Lease
	leaseTransferred := false
	if a.arbiter != nil {
		lease, err = a.arbiter.Acquire(execCtx, LeaseRequest{
			Modality:           ModalityImage,
			ModelID:            preset.ID,
			EstimatedPeakBytes: plan.EstimatedPeakBytes,
			DisallowSoftYield:  normalized.DisallowSoftYield,
		})
		if err != nil {
			return ImageGenerateResult{}, err
		}
		defer func() {
			if !leaseTransferred {
				lease.Release()
			}
		}()
	}

	startedAt := a.now().UTC()
	var imgBytes []byte
	var contentType string
	var cleanupSup *unconfirmedCommandCleanup
	var peerMeta *attachedSidecarMeta
	if a.attachedBaseURL != "" {
		imgBytes, contentType, peerMeta, err = a.invokeSidecar(execCtx, a.attachedBaseURL, preset, normalized, plan)
	} else {
		imgBytes, contentType, cleanupSup, err = a.runOneShotCLISupervisedWithPlan(execCtx, resolvedBin, preset, normalized, plan, localModelPath)
	}
	leaseTransferred, err = a.cleanup.handOff(lease, ErrMFluxSidecarFailed, cleanupSup, err)
	if err != nil {
		return ImageGenerateResult{}, err
	}

	sum := sha256.Sum256(imgBytes)
	res := ImageGenerateResult{
		Model:       preset.ID,
		ImageBytes:  imgBytes,
		ContentType: contentType,
		Width:       normalized.Width,
		Height:      normalized.Height,
		Steps:       normalized.Steps,
		Seed:        normalized.Seed,
		SizeBytes:   len(imgBytes),
		SHA256:      hex.EncodeToString(sum[:]),
		DurationMs:  max(int64(0), a.now().UTC().Sub(startedAt).Milliseconds()),
		CreatedAt:   a.now().UTC(),
		Preset:      preset,
	}
	if a.attachedBaseURL != "" {
		applyAttachedPeerMeta(&res, peerMeta)
	} else {
		res.Quantization = plan.QuantTier
		res.QuantizationClamped = plan.QuantClamped
		res.QuantizationWarning = plan.QuantWarning
		res.PrequantizedFastPath = plan.PrequantizedFastPath
		res.ResolvedRepoID = plan.ResolvedRepoID
		res.SmallTextEncoder = plan.SmallTextEncoder
	}
	if lease != nil {
		res.ArbiterStrategy = lease.Strategy
		res.YieldedModels = slices.Clone(lease.YieldedModels)
		res.YieldReason = lease.YieldReason
	}
	return res, nil
}

// Close immediately terminates any active managed mflux CLI subprocess and its
// process tree, cancels in-flight attached HTTP calls, and waits for active
// Generate calls to release their MemoryArbiter leases.
func (a *MFluxAdapter) Close(ctx context.Context) error {
	if a == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	a.mu.Lock()
	a.closed = true
	cmd := a.cmd
	exited := a.exited
	if a.cmd == nil && a.inFlight == 0 {
		a.activeModel = ""
	}
	cancel := a.closeCancel
	a.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	stopErr := a.stopProcess(ctx, cmd, exited)
	return waitSupervisedAdapterClose(ctx, stopErr, &a.inFlightWg, &a.cleanup)
}

// ResolveBinaryForPreset locates the executable for presetID (and edit mode).
// If BinaryPath (or LINGER_LOCAL_MEDIA_MFLUX_BIN) is explicitly configured, it
// is validated and resolved directly. Otherwise the real upstream mflux v0.24.0
// family CLI (`mflux-generate-flux2`, `mflux-generate-flux2-edit`, or
// `mflux-generate-z-image-turbo`) is looked up via LookPath (which by default
// also checks ~/.local/bin, /opt/homebrew/bin, and /usr/local/bin).
func (a *MFluxAdapter) ResolveBinaryForPreset(presetID string, isEdit bool) (string, error) {
	if a == nil {
		return "", &MFluxNotInstalledError{Binary: MFluxFlux2CLI, Hint: MFluxInstallHint}
	}
	trimmedPreset := strings.TrimSpace(presetID)
	if trimmedPreset == "" {
		trimmedPreset = PresetFlux2Klein4BID
	}
	preset, ok := LookupImagePreset(trimmedPreset)
	if !ok {
		return "", fmt.Errorf("%w: %q (supported: %s, %s, %s, %s)",
			ErrUnknownImagePreset, trimmedPreset, PresetFlux2Klein4BID, PresetZImageTurboID, PresetQwenImage21ID, PresetIris3BID)
	}
	if isEdit && !preset.SupportsEdit {
		return "", fmt.Errorf("%w: model %q does not support reference image editing; use %s",
			ErrInvalidImageRequest, preset.ID, PresetFlux2Klein4BID)
	}

	if configured := strings.TrimSpace(a.cfg.BinaryPath); configured != "" {
		if err := validateExecutableToken(configured); err != nil {
			return "", fmt.Errorf("%w: %w", ErrInvalidMFluxConfig, err)
		}
		if filepath.IsAbs(configured) {
			if !isRegularExecutableBinary(configured) {
				return "", &MFluxNotInstalledError{Binary: configured, Hint: MFluxInstallHint}
			}
			return configured, nil
		}
		resolved, err := a.lookPath(configured)
		if err != nil || strings.TrimSpace(resolved) == "" {
			return "", &MFluxNotInstalledError{Binary: configured, Hint: MFluxInstallHint}
		}
		return resolved, nil
	}

	candidate := upstreamMFluxBinaryForPreset(preset.ID, isEdit)
	if resolved, err := a.lookPath(candidate); err == nil && strings.TrimSpace(resolved) != "" {
		return resolved, nil
	}
	return "", &MFluxNotInstalledError{Binary: candidate, Hint: MFluxInstallHint}
}

func upstreamMFluxBinaryForPreset(presetID string, isEdit bool) string {
	switch presetID {
	case PresetZImageTurboID:
		return MFluxZImageTurboCLI
	case PresetQwenImage21ID:
		return MFluxQwenImageCLI
	case PresetIris3BID:
		return MFluxIrisCLI
	case PresetFlux2Klein4BID:
		if isEdit {
			return MFluxFlux2EditCLI
		}
		return MFluxFlux2CLI
	default:
		return MFluxFlux2CLI
	}
}

func (a *MFluxAdapter) runOneShotCLISupervised(
	ctx context.Context,
	bin string,
	preset ImagePreset,
	req ImageGenerateRequest,
) ([]byte, string, *unconfirmedCommandCleanup, error) {
	localModelPath := a.resolveLocalModelPath(preset)
	plan := MFluxExecutionPlan{
		PresetID:             preset.ID,
		QuantTier:            MFluxQuantTierQ4,
		QuantBits:            MFluxQuantBitsQ4,
		PrequantizedFastPath: strings.TrimSpace(localModelPath) != "",
	}
	return a.runOneShotCLISupervisedWithPlan(ctx, bin, preset, req, plan, localModelPath)
}

func (a *MFluxAdapter) runOneShotCLISupervisedWithPlan(
	ctx context.Context,
	bin string,
	preset ImagePreset,
	req ImageGenerateRequest,
	plan MFluxExecutionPlan,
	localModelPath string,
) ([]byte, string, *unconfirmedCommandCleanup, error) {
	a.launchMu.Lock()
	defer a.launchMu.Unlock()

	if err := checkOneShotLaunchAllowed(&a.mu, &a.closed, &a.cmd, "mflux adapter is closed", ErrMFluxSidecarFailed); err != nil {
		return nil, "", nil, err
	}

	if strings.TrimSpace(localModelPath) == "" {
		localModelPath = a.resolveLocalModelPathForQuant(preset, plan.QuantTier)
	}
	if airgap.Enabled() && strings.TrimSpace(localModelPath) == "" {
		airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, networkactivity.SourceModel, "image_inference_weight_fetch", "huggingface.co")
		return nil, "", nil, fmt.Errorf("%w: %s: local weights for %s are not installed locally", ErrMFluxSidecarFailed, airgap.ErrorCodeBlocked, preset.ID)
	}

	tmpDir, err := createSecureTempDir("linger-mflux-*")
	if err != nil {
		return nil, "", nil, fmt.Errorf("%w: create temporary working directory: %w", ErrMFluxSidecarFailed, err)
	}
	cleanupTmpOnReturn := true
	defer func() {
		if cleanupTmpOnReturn {
			_ = os.RemoveAll(tmpDir)
		}
	}()

	refImagePath := ""
	if len(req.ReferenceImageBytes) > 0 {
		ext := imageExtensionForMime(req.ReferenceImageMimeType)
		refImagePath, err = writeExclusiveTempInputFile(tmpDir, "reference."+ext, req.ReferenceImageBytes)
		if err != nil {
			return nil, "", nil, fmt.Errorf("%w: write reference image temp file: %w", ErrMFluxSidecarFailed, err)
		}
	}
	const outputRelName = "output.png"
	outputPath := filepath.Join(tmpDir, outputRelName)
	args := buildMFluxCLIArgsWithPlan(preset, req, outputPath, refImagePath, localModelPath, plan, a.cfg.ExtraArgs)
	outputBuf := newBoundedOutputBuffer(maxCapturedCLIOutputBytes)
	cmd := exec.Command(bin, args...)
	cmd.Env = buildTrackedMultimodalCLIEnv(os.Environ(), a.cfg.Env, bin, a.extraPathDirs)
	cmd.WaitDelay = defaultMultimodalPipeWaitDelay
	cmd.Stdout = outputBuf
	cmd.Stderr = outputBuf
	process.Prepare(cmd)
	if a.isClosed() {
		return nil, "", nil, errors.New("mflux adapter is closed")
	}
	if startErr := startManagedCommand(cmd, outputBuf, a.testPrepareTracker, process.Start); startErr != nil {
		return nil, "", nil, fmt.Errorf("%w: start mflux CLI: %w", ErrMFluxSidecarFailed, startErr)
	}

	waiter := newManagedCommandWaiter(cmd, tmpDir)
	a.mu.Lock()
	closedDuringStart := a.closed
	a.cmd, a.exited, a.cmdDetached, a.activeModel = cmd, waiter.exited, false, preset.ID
	a.mu.Unlock()
	waiter.start(func() {
		a.mu.Lock()
		if a.cmd == cmd {
			a.cmd, a.exited, a.cmdDetached = nil, nil, false
			if a.attachedBaseURL == "" || a.inFlight == 0 {
				a.activeModel = ""
			}
		}
		a.mu.Unlock()
	})
	if a.testAfterWaiterStart != nil {
		a.testAfterWaiterStart(waiter.exited)
	}

	if closedDuringStart {
		cleanupSup, detached := waiter.stopAndAwaitBounded(a.gracefulStopTimeout)
		markManagedSlotDetached(&a.mu, &a.cmd, &a.cmdDetached, cmd, detached)
		cleanupTmpOnReturn = !detached
		return nil, "", cleanupSup, errors.New("mflux adapter closed during startup")
	}

	reqCtx, cancel := context.WithTimeout(ctx, a.requestTimeout)
	defer cancel()

	var cleanupSup *unconfirmedCommandCleanup
	select {
	case <-waiter.exited:
		var waitErr error
		cleanupSup, waitErr = waiter.waitResult()
		if waitErr != nil && !waitErrSucceededAfterPipeDelay(waitErr, cmd, reqCtx.Err()) {
			return nil, "", cleanupSup, fmt.Errorf("%w: mflux CLI failed: %s", ErrMFluxSidecarFailed, formatCLIExitError(waitErr, outputBuf.String()))
		}
	case <-reqCtx.Done():
		var detached bool
		cleanupSup, detached = waiter.stopAndAwaitBounded(a.gracefulStopTimeout)
		markManagedSlotDetached(&a.mu, &a.cmd, &a.cmdDetached, cmd, detached)
		cleanupTmpOnReturn = !detached
		cause := reqCtx.Err()
		if ctx.Err() != nil {
			cause = ctx.Err()
		}
		return nil, "", cleanupSup, fmt.Errorf("%w: %w", ErrMFluxSidecarFailed, cause)
	}

	raw, err := readSingleLinkConfinementOutput(tmpDir, outputRelName, MaxGeneratedImageBytes, ErrMFluxSidecarFailed)
	if err != nil {
		return nil, "", cleanupSup, err
	}
	detected, ok := detectImageMimeType(raw)
	if !ok {
		return nil, "", cleanupSup, fmt.Errorf("%w: mflux output is not a valid PNG, JPEG, or WebP image", ErrMFluxSidecarFailed)
	}
	return raw, detected, cleanupSup, nil
}

type attachedSidecarMeta struct {
	Quantization         string `json:"quantization"`
	PrequantizedFastPath *bool  `json:"prequantized_fast_path"`
	ResolvedRepoID       string `json:"resolved_repo_id"`
	SmallTextEncoder     *bool  `json:"small_text_encoder"`
}

func applyAttachedPeerMeta(res *ImageGenerateResult, meta *attachedSidecarMeta) {
	if res == nil || meta == nil {
		return
	}
	if q, err := ParseMFluxQuantTier(meta.Quantization); err == nil && q != "" {
		res.Quantization = q
	}
	if meta.PrequantizedFastPath != nil {
		res.PrequantizedFastPath = *meta.PrequantizedFastPath
	}
	if IsSafeHFRepoID(meta.ResolvedRepoID) {
		res.ResolvedRepoID = strings.TrimSpace(meta.ResolvedRepoID)
	}
	if meta.SmallTextEncoder != nil {
		res.SmallTextEncoder = *meta.SmallTextEncoder
	}
}

func (a *MFluxAdapter) invokeSidecar(
	ctx context.Context,
	baseURL string,
	preset ImagePreset,
	req ImageGenerateRequest,
	plan MFluxExecutionPlan,
) ([]byte, string, *attachedSidecarMeta, error) {
	if validatedLoopbackHTTPURL(baseURL) == "" {
		return nil, "", nil, fmt.Errorf("%w: refusing non-loopback sidecar target", ErrMFluxSidecarFailed)
	}

	reqCtx, cancel := context.WithTimeout(ctx, a.requestTimeout)
	defer cancel()

	var httpReq *http.Request
	var err error
	if len(req.ReferenceImageBytes) > 0 {
		httpReq, err = buildEditHTTPRequest(reqCtx, baseURL+"/v1/images/edits", preset, req, plan)
	} else {
		httpReq, err = buildGenerateHTTPRequest(reqCtx, baseURL+"/v1/images/generations", preset, req, plan)
	}
	if err != nil {
		return nil, "", nil, err
	}

	client := *a.client
	client.Transport = networkactivity.DeviceTransport(client.Transport, "media", "unknown", false)
	resp, err := client.Do(httpReq)
	if err != nil {
		return nil, "", nil, fmt.Errorf("%w: %w", ErrMFluxSidecarFailed, err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return nil, "", nil, fmt.Errorf("%w: sidecar returned HTTP %d: %s", ErrMFluxSidecarFailed, resp.StatusCode, sanitizeSidecarHTTPErrorBody(errBody))
	}

	ct := strings.ToLower(strings.TrimSpace(strings.Split(resp.Header.Get("Content-Type"), ";")[0]))
	if strings.HasPrefix(ct, "image/") {
		raw, readErr := readBoundedImage(resp.Body, MaxGeneratedImageBytes)
		if readErr != nil {
			return nil, "", nil, readErr
		}
		detected, ok := detectImageMimeType(raw)
		if !ok {
			return nil, "", nil, fmt.Errorf("%w: sidecar returned unsupported image bytes", ErrMFluxSidecarFailed)
		}
		return raw, detected, nil, nil
	}

	// OpenAI-compatible JSON envelope: { "data": [ { "b64_json": "..." } ] }.
	maxJSONBytes := int64(((MaxGeneratedImageBytes+2)/3)*4) + (256 << 10)
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxJSONBytes+1))
	if err != nil {
		return nil, "", nil, fmt.Errorf("%w: read response: %w", ErrMFluxSidecarFailed, err)
	}
	if int64(len(body)) > maxJSONBytes {
		return nil, "", nil, fmt.Errorf("%w: image response exceeds %d byte limit", ErrMFluxSidecarFailed, MaxGeneratedImageBytes)
	}

	var envelope struct {
		Data []struct {
			B64JSON string `json:"b64_json"`
		} `json:"data"`
		attachedSidecarMeta
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		return nil, "", nil, fmt.Errorf("%w: decode JSON response: %w", ErrMFluxSidecarFailed, err)
	}
	if len(envelope.Data) == 0 || strings.TrimSpace(envelope.Data[0].B64JSON) == "" {
		return nil, "", nil, fmt.Errorf("%w: sidecar response contained no image data", ErrMFluxSidecarFailed)
	}
	decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(envelope.Data[0].B64JSON))
	if err != nil {
		return nil, "", nil, fmt.Errorf("%w: decode base64 image: %w", ErrMFluxSidecarFailed, err)
	}
	if len(decoded) == 0 || len(decoded) > MaxGeneratedImageBytes {
		return nil, "", nil, fmt.Errorf("%w: decoded image size %d is out of bounds", ErrMFluxSidecarFailed, len(decoded))
	}
	detected, ok := detectImageMimeType(decoded)
	if !ok {
		return nil, "", nil, fmt.Errorf("%w: decoded payload is not a valid PNG, JPEG, or WebP image", ErrMFluxSidecarFailed)
	}
	meta := envelope.attachedSidecarMeta
	return decoded, detected, &meta, nil
}

func (a *MFluxAdapter) stopProcess(ctx context.Context, cmd *exec.Cmd, exited <-chan struct{}) error {
	return stopManagedProcess(ctx, cmd, exited, a.gracefulStopTimeout)
}

// buildMFluxCLIArgs builds upstream filipstrand/mflux v0.24.0 CLI arguments
// while enforcing model-specific CLI guardrails:
//   - FLUX.2 Klein 4B (`mflux-generate-flux2` / `mflux-generate-flux2-edit`):
//     never passes `--negative-prompt` (listed in upstream REJECTED_OPTIONS),
//     and omits `--guidance` unless explicitly 1.0 (distilled checkpoints fail
//     on any guidance != 1.0).
//   - Z-Image-Turbo (`mflux-generate-z-image-turbo`): omits both
//     `--negative-prompt` and `--guidance` (ignored/unsupported by upstream).
func (a *MFluxAdapter) resolveLocalModelPath(preset ImagePreset) string {
	baseDir := strings.TrimSpace(a.cfg.ModelBaseDir)
	if baseDir == "" {
		return ""
	}
	candidate := filepath.Join(filepath.Clean(baseDir), "multimodal", "mflux", preset.ID)
	if !verifyLocalModelWeightsDir(baseDir, candidate) {
		return ""
	}
	return candidate
}

func buildMFluxCLIArgs(
	preset ImagePreset,
	req ImageGenerateRequest,
	outputPath string,
	refImagePath string,
	extra []string,
) []string {
	return buildMFluxCLIArgsWithPath(preset, req, outputPath, refImagePath, "", extra)
}

func buildMFluxCLIArgsWithPath(
	preset ImagePreset,
	req ImageGenerateRequest,
	outputPath string,
	refImagePath string,
	localModelPath string,
	extra []string,
) []string {
	return buildMFluxCLIArgsWithPlan(preset, req, outputPath, refImagePath, localModelPath, MFluxExecutionPlan{
		PresetID:             preset.ID,
		QuantTier:            MFluxQuantTierQ4,
		QuantBits:            MFluxQuantBitsQ4,
		PrequantizedFastPath: strings.TrimSpace(localModelPath) != "",
	}, extra)
}

func buildGenerateHTTPRequest(
	ctx context.Context,
	endpoint string,
	preset ImagePreset,
	req ImageGenerateRequest,
	plan MFluxExecutionPlan,
) (*http.Request, error) {
	payload := map[string]any{
		"model":           preset.UpstreamModel,
		"prompt":          req.Prompt,
		"size":            fmt.Sprintf("%dx%d", req.Width, req.Height),
		"width":           req.Width,
		"height":          req.Height,
		"steps":           req.Steps,
		"response_format": "b64_json",
		"n":               1,
	}
	if plan.QuantTier != "" {
		payload["quantization"] = plan.QuantTier
	}
	if preset.SupportsSmallTextEncoder {
		payload["small_text_encoder"] = plan.SmallTextEncoder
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
		return nil, fmt.Errorf("encode mflux request: %w", err)
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(encoded))
	if err != nil {
		return nil, fmt.Errorf("build mflux request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	return httpReq, nil
}

func buildEditHTTPRequest(
	ctx context.Context,
	endpoint string,
	preset ImagePreset,
	req ImageGenerateRequest,
	plan MFluxExecutionPlan,
) (*http.Request, error) {
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	fields := map[string]string{
		"model":           preset.UpstreamModel,
		"prompt":          req.Prompt,
		"size":            fmt.Sprintf("%dx%d", req.Width, req.Height),
		"width":           strconv.Itoa(req.Width),
		"height":          strconv.Itoa(req.Height),
		"steps":           strconv.Itoa(req.Steps),
		"response_format": "b64_json",
		"n":               "1",
	}
	if plan.QuantTier != "" {
		fields["quantization"] = plan.QuantTier
	}
	if preset.SupportsSmallTextEncoder {
		fields["small_text_encoder"] = strconv.FormatBool(plan.SmallTextEncoder)
	}
	if req.NegativePrompt != "" {
		fields["negative_prompt"] = req.NegativePrompt
	}
	if req.Guidance != nil {
		fields["guidance"] = strconv.FormatFloat(*req.Guidance, 'f', -1, 64)
	}
	if req.Seed != nil {
		fields["seed"] = strconv.FormatInt(*req.Seed, 10)
	}
	for key, val := range fields {
		if err := writer.WriteField(key, val); err != nil {
			return nil, fmt.Errorf("write multipart field %s: %w", key, err)
		}
	}
	ext := imageExtensionForMime(req.ReferenceImageMimeType)
	part, err := writer.CreateFormFile("image", "reference."+ext)
	if err != nil {
		return nil, fmt.Errorf("create reference image part: %w", err)
	}
	if _, err := part.Write(req.ReferenceImageBytes); err != nil {
		return nil, fmt.Errorf("write reference image part: %w", err)
	}
	if err := writer.Close(); err != nil {
		return nil, fmt.Errorf("close multipart form: %w", err)
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, &buf)
	if err != nil {
		return nil, fmt.Errorf("build mflux edit request: %w", err)
	}
	httpReq.Header.Set("Content-Type", writer.FormDataContentType())
	return httpReq, nil
}

func normalizeImageRequest(req ImageGenerateRequest) (ImageGenerateRequest, ImagePreset, error) {
	modelID := strings.TrimSpace(req.Model)
	if modelID == "" {
		modelID = PresetFlux2Klein4BID
	}
	preset, ok := LookupImagePreset(modelID)
	if !ok {
		return ImageGenerateRequest{}, ImagePreset{}, fmt.Errorf("%w: %q (supported: %s, %s, %s, %s)",
			ErrUnknownImagePreset, modelID, PresetFlux2Klein4BID, PresetZImageTurboID, PresetQwenImage21ID, PresetIris3BID)
	}
	quantTier, quantErr := ParseMFluxQuantTier(req.Quantization)
	if quantErr != nil {
		return ImageGenerateRequest{}, ImagePreset{}, quantErr
	}
	prompt := strings.TrimSpace(req.Prompt)
	if prompt == "" || len(prompt) > MaxPromptLength || strings.ContainsRune(prompt, '\x00') || !utf8.ValidString(prompt) {
		return ImageGenerateRequest{}, ImagePreset{}, fmt.Errorf("%w: prompt must be non-empty UTF-8 up to %d characters without NUL", ErrInvalidImageRequest, MaxPromptLength)
	}
	if len(req.NegativePrompt) > MaxPromptLength || strings.ContainsRune(req.NegativePrompt, '\x00') || !utf8.ValidString(req.NegativePrompt) {
		return ImageGenerateRequest{}, ImagePreset{}, fmt.Errorf("%w: negative_prompt is invalid", ErrInvalidImageRequest)
	}

	width := req.Width
	if width == 0 {
		width = preset.DefaultWidth
	}
	height := req.Height
	if height == 0 {
		height = preset.DefaultHeight
	}
	if width < MinImageDimension || width > MaxImageDimension || width%16 != 0 {
		return ImageGenerateRequest{}, ImagePreset{}, fmt.Errorf("%w: width must be between %d and %d and divisible by 16", ErrInvalidImageRequest, MinImageDimension, MaxImageDimension)
	}
	if height < MinImageDimension || height > MaxImageDimension || height%16 != 0 {
		return ImageGenerateRequest{}, ImagePreset{}, fmt.Errorf("%w: height must be between %d and %d and divisible by 16", ErrInvalidImageRequest, MinImageDimension, MaxImageDimension)
	}

	steps := req.Steps
	if steps == 0 {
		steps = preset.DefaultSteps
	}
	if steps < 1 || steps > MaxInferenceSteps {
		return ImageGenerateRequest{}, ImagePreset{}, fmt.Errorf("%w: steps must be between 1 and %d", ErrInvalidImageRequest, MaxInferenceSteps)
	}
	if preset.ID == PresetIris3BID {
		// Iris-3B Turbo executes a fixed 4-step schedule in mflux; normalize
		// so forwarded arguments and recorded telemetry match runtime behavior.
		steps = preset.DefaultSteps
	}

	if req.Guidance != nil && (math.IsNaN(*req.Guidance) || math.IsInf(*req.Guidance, 0) || *req.Guidance < 0 || *req.Guidance > 30) {
		return ImageGenerateRequest{}, ImagePreset{}, fmt.Errorf("%w: guidance must be between 0 and 30", ErrInvalidImageRequest)
	}
	if req.Seed != nil && *req.Seed < 0 {
		return ImageGenerateRequest{}, ImagePreset{}, fmt.Errorf("%w: seed must be non-negative", ErrInvalidImageRequest)
	}

	var refMime string
	if len(req.ReferenceImageBytes) > 0 {
		if !preset.SupportsEdit {
			return ImageGenerateRequest{}, ImagePreset{}, fmt.Errorf("%w: model %q does not support reference image editing; use %s", ErrInvalidImageRequest, preset.ID, PresetFlux2Klein4BID)
		}
		if len(req.ReferenceImageBytes) > MaxReferenceImageBytes {
			return ImageGenerateRequest{}, ImagePreset{}, fmt.Errorf("%w: reference image exceeds %d byte limit", ErrInvalidImageRequest, MaxReferenceImageBytes)
		}
		detected, valid := detectImageMimeType(req.ReferenceImageBytes)
		if !valid {
			return ImageGenerateRequest{}, ImagePreset{}, fmt.Errorf("%w: reference image must be valid PNG, JPEG, or WebP data", ErrInvalidImageRequest)
		}
		refMime = detected
	}

	normalized := req
	normalized.Model = preset.ID
	normalized.Prompt = prompt
	normalized.NegativePrompt = strings.TrimSpace(req.NegativePrompt)
	normalized.Width = width
	normalized.Height = height
	normalized.Steps = steps
	normalized.Guidance = canonicalizeNonNegativeFloatPtr(req.Guidance)
	normalized.Quantization = quantTier
	normalized.ReferenceImageMimeType = refMime
	return normalized, preset, nil
}

var allowedSidecarEnvKeys = map[string]struct{}{
	"PATH":                      {},
	"HOME":                      {},
	"USER":                      {},
	"LOGNAME":                   {},
	"TMPDIR":                    {},
	"TEMP":                      {},
	"TMP":                       {},
	"LANG":                      {},
	"LC_ALL":                    {},
	"LC_CTYPE":                  {},
	"XDG_CACHE_HOME":            {},
	"XDG_CONFIG_HOME":           {},
	"XDG_DATA_HOME":             {},
	"HF_HOME":                   {},
	"HF_HUB_CACHE":              {},
	"HF_ENDPOINT":               {},
	"HUGGINGFACE_HUB_CACHE":     {},
	"MLX_CACHE_DIR":             {},
	"MFLUX_CACHE_DIR":           {},
	"METAL_DEVICE_WRAPPER_TYPE": {},
	"SYSTEMROOT":                {},
	"WINDIR":                    {},
	"COMSPEC":                   {},
	"USERPROFILE":               {},
	"LOCALAPPDATA":              {},
	"APPDATA":                   {},
}

var forbiddenSidecarEnvKeys = map[string]struct{}{
	"PYTHONSTARTUP":                {},
	"PYTHONINSPECT":                {},
	"PYTHONPATH":                   {},
	"PYTHONHOME":                   {},
	"LD_PRELOAD":                   {},
	"LD_AUDIT":                     {},
	"LD_LIBRARY_PATH":              {},
	"DYLD_INSERT_LIBRARIES":        {},
	"DYLD_LIBRARY_PATH":            {},
	"DYLD_FRAMEWORK_PATH":          {},
	"DYLD_FALLBACK_LIBRARY_PATH":   {},
	"DYLD_FALLBACK_FRAMEWORK_PATH": {},
	"BASH_ENV":                     {},
	"ENV":                          {},
	"NODE_OPTIONS":                 {},
	"HTTP_PROXY":                   {},
	"HTTPS_PROXY":                  {},
	"ALL_PROXY":                    {},
	"LINGERX_MANAGED":              {},
	"LINGERX_DAEMON_INSTANCE":      {},
	"LINGERX_DAEMON_PID":           {},
	"LINGERX_OP_ID":                {},
	"LINGERX_LAUNCH_ID":            {},
	"LINGERX_AGENT_ID":             {},
	"LINGERX_WORKITEM_ID":          {},
}

var blockedSidecarLongFlags = []string{
	"--host",
	"--bind",
	"--listen",
	"--port",
	"--model",
	"--base-model",
	"--model-dir",
	"--model-path",
	"--path",
	"--output",
	"--output-path",
	"--image-paths",
	"--prompt",
	"--prompt-file",
	"--negative-prompt",
	"--guidance",
	"--guide-scale",
	"--quantize",
	"--small-text-encoder",
	"--mcp-config",
	"--api-key",
	"--auth",
	"--headless",
	"--ssl-keyfile",
	"--ssl-certfile",
	"--config",
}

var blockedSidecarShortFlags = []string{"-H", "-b", "-p", "-m", "-o", "-q"}

func validateSidecarExtraArgs(extraArgs []string) error {
	for _, raw := range extraArgs {
		if !utf8.ValidString(raw) {
			return errors.New("extra arg contains invalid UTF-8")
		}
		if strings.HasPrefix(strings.TrimSpace(raw), "@") {
			return errors.New("extra arg response-file prefix '@' is forbidden")
		}
	}
	return localmodels.ValidateExtraCLIArgs(extraArgs, blockedSidecarLongFlags, blockedSidecarShortFlags)
}

func validateSidecarExtraEnv(extraEnv []string) error {
	for _, entry := range extraEnv {
		if !utf8.ValidString(entry) {
			return errors.New("env entry contains invalid UTF-8")
		}
		if strings.ContainsAny(entry, "\x00\r\n") {
			return errors.New("env entry contains forbidden control characters")
		}
		rawKey, _, ok := strings.Cut(entry, "=")
		key := strings.TrimSpace(rawKey)
		if !ok || key == "" || strings.ContainsAny(key, " \t") {
			return errors.New("env entry must be KEY=VALUE")
		}
		upper := strings.ToUpper(key)
		if _, blocked := forbiddenSidecarEnvKeys[upper]; blocked || process.IsLineageEnvKey(key) {
			return fmt.Errorf("env key %q is forbidden", key)
		}
	}
	return nil
}

func buildIsolatedSidecarEnv(hostEnv, extraEnv []string) []string {
	type envEntry struct {
		key string
		val string
	}
	merged := make(map[string]envEntry, len(allowedSidecarEnvKeys)+len(extraEnv)+2)
	for _, entry := range hostEnv {
		key, val, ok := strings.Cut(entry, "=")
		if !ok || key == "" {
			continue
		}
		upper := strings.ToUpper(key)
		if _, allowed := allowedSidecarEnvKeys[upper]; !allowed {
			continue
		}
		canonicalKey := key
		if upper == "PATH" {
			canonicalKey = "PATH"
		}
		merged[upper] = envEntry{key: canonicalKey, val: val}
	}
	merged["NO_PROXY"] = envEntry{key: "NO_PROXY", val: "127.0.0.1,localhost,::1"}
	merged["no_proxy"] = envEntry{key: "no_proxy", val: "127.0.0.1,localhost,::1"}
	for _, entry := range extraEnv {
		key, val, ok := strings.Cut(entry, "=")
		key = strings.TrimSpace(key)
		if !ok || key == "" {
			continue
		}
		upper := strings.ToUpper(key)
		if _, blocked := forbiddenSidecarEnvKeys[upper]; blocked {
			continue
		}
		mapKey := upper
		canonicalKey := key
		if upper == "NO_PROXY" {
			mapKey = key
		} else if upper == "PATH" {
			canonicalKey = "PATH"
		}
		merged[mapKey] = envEntry{key: canonicalKey, val: val}
	}
	out := make([]string, 0, len(merged))
	for _, item := range merged {
		out = append(out, item.key+"="+item.val)
	}
	slices.Sort(out)
	return out
}

func validateExecutableToken(bin string) error {
	if !utf8.ValidString(bin) {
		return errors.New("binary path contains invalid UTF-8")
	}
	for _, r := range bin {
		if unicode.IsControl(r) {
			return errors.New("binary path contains forbidden control or shell characters")
		}
	}
	if strings.ContainsAny(bin, ";|&$`<>") {
		return errors.New("binary path contains forbidden control or shell characters")
	}
	if !filepath.IsAbs(bin) && strings.HasPrefix(bin, "-") {
		return errors.New("binary name must not start with '-'")
	}
	// Reject path traversal in relative or absolute executable paths across '/' and '\' on all OSes.
	cleaned := filepath.Clean(bin)
	normalized := strings.ReplaceAll(filepath.ToSlash(bin), `\`, "/")
	for _, seg := range strings.Split(normalized, "/") {
		if seg == ".." {
			return errors.New("binary path must not contain path traversal segments")
		}
	}
	if cleaned == "." || cleaned == ".." {
		return errors.New("binary path is invalid")
	}
	return nil
}

func validatedLoopbackHTTPURL(raw string) string {
	return validateStrictLoopbackHTTPURL(raw)
}

func isLoopbackHost(host string) bool {
	return isStrictLoopbackHost(host)
}

func dialLoopbackOnly(ctx context.Context, network, address string) (net.Conn, error) {
	return wrapDialLoopbackOnly(nil)(ctx, network, address)
}

func newLoopbackHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout: timeout,
		Transport: &http.Transport{
			Proxy:                 nil,
			DialContext:           dialLoopbackOnly,
			ResponseHeaderTimeout: timeout,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func wrapLoopbackHTTPClient(base *http.Client, timeout time.Duration) *http.Client {
	if base == nil {
		return newLoopbackHTTPClient(timeout)
	}
	cloned := *base
	if tr, ok := base.Transport.(*http.Transport); ok && tr != nil {
		trClone := tr.Clone()
		trClone.Proxy = nil
		trClone.Dial = nil
		trClone.DialTLS = nil
		trClone.DialTLSContext = func(context.Context, string, string) (net.Conn, error) {
			return nil, errors.New("TLS is disabled for loopback sidecar transport")
		}
		trClone.DialContext = wrapDialLoopbackOnly(trClone.DialContext)
		if trClone.ResponseHeaderTimeout <= 0 && timeout > 0 {
			trClone.ResponseHeaderTimeout = timeout
		}
		cloned.Transport = trClone
	} else if base.Transport == nil {
		cloned.Transport = &http.Transport{
			Proxy:                 nil,
			DialContext:           dialLoopbackOnly,
			ResponseHeaderTimeout: timeout,
		}
	} else {
		cloned.Transport = loopbackOnlyRoundTripper{base: base.Transport}
	}
	cloned.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	return &cloned
}

func readBoundedImage(r io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, fmt.Errorf("%w: read image bytes: %w", ErrMFluxSidecarFailed, err)
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("%w: image exceeds %d byte limit", ErrMFluxSidecarFailed, limit)
	}
	if len(data) == 0 {
		return nil, fmt.Errorf("%w: empty image body", ErrMFluxSidecarFailed)
	}
	return data, nil
}

// DetectImageMimeType inspects container framing, dimensions, and magic bytes
// of data and returns the verified image MIME type (image/png, image/jpeg, or
// image/webp). Truncated or 0-dimension payloads return ("", false).
func DetectImageMimeType(data []byte) (string, bool) {
	return detectImageMimeType(data)
}

func detectImageMimeType(data []byte) (string, bool) {
	return verifyImagePayloadIntegrity(data)
}

func imageExtensionForMime(mime string) string {
	switch mime {
	case "image/jpeg":
		return "jpg"
	case "image/webp":
		return "webp"
	default:
		return "png"
	}
}
