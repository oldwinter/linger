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
	"net/url"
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
	"unicode/utf8"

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
	MFluxInstallHint = "mflux is not installed on this computer. Install it on Apple Silicon macOS with `uv tool install mflux` (or `pipx install mflux`), or set LINGER_LOCAL_MEDIA_MFLUX_BIN to an existing mflux executable, then retry `teamhub image-gen --provider local`."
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

// ImagePreset describes one vetted Apache-2.0 local MLX image generation model.
type ImagePreset struct {
	ID                 string `json:"id"`
	Name               string `json:"name"`
	UpstreamModel      string `json:"upstream_model"`
	License            string `json:"license"`
	Quantization       string `json:"quantization"`
	EstimatedDiskBytes uint64 `json:"estimated_disk_bytes"`
	EstimatedPeakBytes uint64 `json:"estimated_peak_bytes"`
	DefaultWidth       int    `json:"default_width"`
	DefaultHeight      int    `json:"default_height"`
	DefaultSteps       int    `json:"default_steps"`
	SupportsEdit       bool   `json:"supports_edit"`
	Default            bool   `json:"default"`
	Description        string `json:"description"`
}

// BuiltinImagePresets returns the curated Apache-2.0 4-bit MLX image presets
// tuned for 24 GiB Apple Silicon Macs.
func BuiltinImagePresets() []ImagePreset {
	return []ImagePreset{
		{
			ID:                 PresetFlux2Klein4BID,
			Name:               "FLUX.2 Klein 4B (4-bit MLX)",
			UpstreamModel:      "flux2-klein-4b",
			License:            "Apache-2.0",
			Quantization:       "4-bit",
			EstimatedDiskBytes: 4617089843,               // ~4.3 GiB
			EstimatedPeakBytes: (10 << 30) + (512 << 20), // 10.5 GiB peak (soft-yields 20B LLM on 24 GiB)
			DefaultWidth:       1024,
			DefaultHeight:      1024,
			DefaultSteps:       4,
			SupportsEdit:       true,
			Default:            true,
			Description:        "Fast 4-bit MLX default for 24 GB Apple Silicon (~15-16s for 1024x1024). Supports text-to-image and instruction-based image editing.",
		},
		{
			ID:                 PresetZImageTurboID,
			Name:               "Z-Image-Turbo (4-bit MLX)",
			UpstreamModel:      "z-image-turbo",
			License:            "Apache-2.0",
			Quantization:       "4-bit",
			EstimatedDiskBytes: 5905580032,              // ~5.5 GiB
			EstimatedPeakBytes: (5 << 30) + (512 << 20), // 5.5 GiB peak (coexists with 9B LLM on 24 GiB)
			DefaultWidth:       1024,
			DefaultHeight:      1024,
			DefaultSteps:       9,
			SupportsEdit:       false,
			Default:            false,
			Description:        "Low-memory 4-bit MLX preset (5.5 GiB peak, coexists with a 9B LLM on 24 GB Macs) with strong Chinese and English text rendering.",
		},
	}
}

// LookupImagePreset finds a built-in Apache-2.0 preset by ID.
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
	// local quantized weights exist there, mflux receives `--path <dir>` instead
	// of downloading from Hugging Face on demand.
	ModelBaseDir string
	// ExtraArgs appends validated non-network CLI arguments to the mflux CLI.
	ExtraArgs []string
	// Env optionally appends validated KEY=VALUE environment entries to the
	// isolated CLI environment (never inheriting ambient host secrets).
	Env []string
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
	ReferenceImageBytes    []byte
	ReferenceImageMimeType string
	DisallowSoftYield      bool
}

// ImageGenerateResult holds generated image bytes, integrity metadata, and
// MemoryArbiter decision telemetry.
type ImageGenerateResult struct {
	Model           string      `json:"model"`
	ImageBytes      []byte      `json:"-"`
	ContentType     string      `json:"content_type"`
	Width           int         `json:"width"`
	Height          int         `json:"height"`
	Steps           int         `json:"steps"`
	Seed            *int64      `json:"seed,omitempty"`
	SizeBytes       int         `json:"size_bytes"`
	SHA256          string      `json:"sha256"`
	ArbiterStrategy Strategy    `json:"arbiter_strategy,omitempty"`
	YieldedModels   []string    `json:"yielded_models,omitempty"`
	YieldReason     string      `json:"yield_reason,omitempty"`
	DurationMs      int64       `json:"duration_ms"`
	CreatedAt       time.Time   `json:"created_at"`
	Preset          ImagePreset `json:"preset"`
}

// MFluxStatus summarizes local image runtime availability and per-preset readiness.
type MFluxStatus struct {
	Installed          bool            `json:"installed"`
	InstallHint        string          `json:"install_hint,omitempty"`
	Running            bool            `json:"running"`
	Attached           bool            `json:"attached"`
	ActiveModel        string          `json:"active_model,omitempty"`
	IdleTTLSeconds     int             `json:"idle_ttl_seconds"`
	PresetAvailability map[string]bool `json:"preset_availability,omitempty"`
	Presets            []ImagePreset   `json:"presets"`
}

// MFluxAdapter runs upstream filipstrand/mflux v0.24.0 one-shot CLIs under
// 24 GiB MemoryArbiter coordination (or relays to an attached loopback HTTP
// server when BaseURL is configured).
type MFluxAdapter struct {
	cfg                 MFluxConfig
	attachedBaseURL     string
	idleTTL             time.Duration
	requestTimeout      time.Duration
	gracefulStopTimeout time.Duration
	arbiter             *MemoryArbiter
	client              *http.Client
	lookPath            func(string) (string, error)
	extraPathDirs       []string
	now                 func() time.Time

	launchMu    sync.Mutex
	mu          sync.Mutex
	closed      bool
	cmd         *exec.Cmd
	exited      chan struct{}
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
// currently running state, and all supported Apache-2.0 presets. Never crashes
// when mflux is missing.
func (a *MFluxAdapter) Status() MFluxStatus {
	presets := BuiltinImagePresets()
	if a == nil {
		avail := make(map[string]bool, len(presets)+1)
		for _, p := range presets {
			avail[p.ID] = false
			if p.SupportsEdit {
				avail[p.ID+":edit"] = false
			}
		}
		return MFluxStatus{
			Installed:          false,
			InstallHint:        MFluxInstallHint,
			IdleTTLSeconds:     int(DefaultMFluxIdleTTL.Seconds()),
			PresetAvailability: avail,
			Presets:            presets,
		}
	}

	presetAvail := make(map[string]bool, len(presets)+1)
	installed := a.attachedBaseURL != ""
	for _, p := range presets {
		if a.attachedBaseURL != "" {
			presetAvail[p.ID] = true
			if p.SupportsEdit {
				presetAvail[p.ID+":edit"] = true
			}
			continue
		}
		_, genErr := a.ResolveBinaryForPreset(p.ID, false)
		presetAvail[p.ID] = genErr == nil
		if genErr == nil {
			installed = true
		}
		if p.SupportsEdit {
			_, editErr := a.ResolveBinaryForPreset(p.ID, true)
			presetAvail[p.ID+":edit"] = editErr == nil
		}
	}

	a.mu.Lock()
	running := a.cmd != nil || a.attachedBaseURL != ""
	activeModel := a.activeModel
	a.mu.Unlock()

	hint := ""
	if !installed {
		hint = MFluxInstallHint
	}
	return MFluxStatus{
		Installed:          installed,
		InstallHint:        hint,
		Running:            running,
		Attached:           a.attachedBaseURL != "",
		ActiveModel:        activeModel,
		IdleTTLSeconds:     max(1, int(a.idleTTL.Seconds())),
		PresetAvailability: presetAvail,
		Presets:            presets,
	}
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

// Generate validates req, verifies the target preset CLI availability before
// unloading any LLM, enforces MemoryArbiter budgets (Coexist/SoftYield), and
// executes either the attached loopback HTTP server or a controlled one-shot
// upstream mflux CLI subprocess that releases 100% of Metal memory upon exit.
func (a *MFluxAdapter) Generate(ctx context.Context, req ImageGenerateRequest) (ImageGenerateResult, error) {
	if a == nil {
		return ImageGenerateResult{}, errors.New("mflux adapter is nil")
	}
	normalized, preset, err := normalizeImageRequest(req)
	if err != nil {
		return ImageGenerateResult{}, err
	}
	isEdit := len(normalized.ReferenceImageBytes) > 0

	// Verify mflux availability BEFORE asking MemoryArbiter to soft-yield any
	// resident LLM so a missing binary never evicts the user's loaded model.
	var resolvedBin string
	if a.attachedBaseURL == "" {
		resolvedBin, err = a.ResolveBinaryForPreset(preset.ID, isEdit)
		if err != nil {
			return ImageGenerateResult{}, err
		}
	}

	var lease *Lease
	if a.arbiter != nil {
		lease, err = a.arbiter.Acquire(ctx, LeaseRequest{
			Modality:           ModalityImage,
			ModelID:            preset.ID,
			EstimatedPeakBytes: preset.EstimatedPeakBytes,
			DisallowSoftYield:  normalized.DisallowSoftYield,
		})
		if err != nil {
			return ImageGenerateResult{}, err
		}
		defer lease.Release()
	}

	startedAt := a.now().UTC()
	var imgBytes []byte
	var contentType string
	if a.attachedBaseURL != "" {
		a.mu.Lock()
		if a.closed {
			a.mu.Unlock()
			return ImageGenerateResult{}, errors.New("mflux adapter is closed")
		}
		a.inFlight++
		a.activeModel = preset.ID
		a.mu.Unlock()
		defer func() {
			a.mu.Lock()
			if a.inFlight > 0 {
				a.inFlight--
			}
			if a.inFlight == 0 {
				a.activeModel = ""
			}
			a.mu.Unlock()
		}()
		imgBytes, contentType, err = a.invokeSidecar(ctx, a.attachedBaseURL, preset, normalized)
	} else {
		imgBytes, contentType, err = a.runOneShotCLI(ctx, resolvedBin, preset, normalized)
	}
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
	if lease != nil {
		res.ArbiterStrategy = lease.Strategy
		res.YieldedModels = slices.Clone(lease.YieldedModels)
		res.YieldReason = lease.YieldReason
	}
	return res, nil
}

// Close immediately terminates any active managed mflux CLI subprocess and its
// process group.
func (a *MFluxAdapter) Close(ctx context.Context) error {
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
		return "", fmt.Errorf("%w: %q (supported: %s, %s)",
			ErrUnknownImagePreset, trimmedPreset, PresetFlux2Klein4BID, PresetZImageTurboID)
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
			info, err := os.Stat(configured)
			if err != nil || info.IsDir() {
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
	case PresetFlux2Klein4BID:
		if isEdit {
			return MFluxFlux2EditCLI
		}
		return MFluxFlux2CLI
	default:
		return MFluxFlux2CLI
	}
}

func (a *MFluxAdapter) runOneShotCLI(
	ctx context.Context,
	bin string,
	preset ImagePreset,
	req ImageGenerateRequest,
) ([]byte, string, error) {
	a.launchMu.Lock()
	defer a.launchMu.Unlock()

	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return nil, "", errors.New("mflux adapter is closed")
	}
	a.mu.Unlock()

	tmpDir, err := createSecureTempDir("linger-mflux-*")
	if err != nil {
		return nil, "", fmt.Errorf("%w: create temporary working directory: %w", ErrMFluxSidecarFailed, err)
	}
	defer func() { _ = os.RemoveAll(tmpDir) }()

	refImagePath := ""
	if len(req.ReferenceImageBytes) > 0 {
		ext := imageExtensionForMime(req.ReferenceImageMimeType)
		refImagePath = filepath.Join(tmpDir, "reference."+ext)
		if err := os.WriteFile(refImagePath, req.ReferenceImageBytes, 0o600); err != nil {
			return nil, "", fmt.Errorf("%w: write reference image temp file: %w", ErrMFluxSidecarFailed, err)
		}
	}
	outputPath := filepath.Join(tmpDir, "output.png")

	localModelPath := a.resolveLocalModelPath(preset)
	if airgap.Enabled() && strings.TrimSpace(localModelPath) == "" {
		airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, networkactivity.SourceModel, "image_inference_weight_fetch", "huggingface.co")
		return nil, "", fmt.Errorf("%w: %s: local weights for %s are not installed locally", ErrMFluxSidecarFailed, airgap.ErrorCodeBlocked, preset.ID)
	}
	args := buildMFluxCLIArgsWithPath(preset, req, outputPath, refImagePath, localModelPath, a.cfg.ExtraArgs)
	outputBuf := newBoundedOutputBuffer(maxCapturedCLIOutputBytes)
	cmd := exec.Command(bin, args...)
	cmd.Env = appendOfflineInferenceEnv(buildIsolatedCLIEnv(os.Environ(), a.cfg.Env, bin, a.extraPathDirs))
	cmd.Stdout = outputBuf
	cmd.Stderr = outputBuf
	if err := process.Start(cmd); err != nil {
		return nil, "", fmt.Errorf("%w: start mflux CLI: %w", ErrMFluxSidecarFailed, err)
	}

	exited := make(chan struct{})
	waitErrCh := make(chan error, 1)

	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		go func() {
			_ = process.Wait(cmd)
			_ = process.Signal(cmd, syscall.SIGKILL)
			_ = process.WaitEmpty(cmd, 2*time.Second)
			process.Release(cmd)
			close(exited)
		}()
		stopCtx, cancel := context.WithTimeout(context.Background(), a.gracefulStopTimeout)
		_ = a.stopProcess(stopCtx, cmd, exited)
		cancel()
		return nil, "", errors.New("mflux adapter closed during startup")
	}
	a.cmd = cmd
	a.exited = exited
	a.activeModel = preset.ID
	a.mu.Unlock()

	go func() {
		waitErr := process.Wait(cmd)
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
		waitErrCh <- waitErr
		close(exited)
	}()

	reqCtx, cancel := context.WithTimeout(ctx, a.requestTimeout)
	defer cancel()

	select {
	case waitErr := <-waitErrCh:
		<-exited
		if waitErr != nil {
			return nil, "", fmt.Errorf("%w: mflux CLI failed: %s", ErrMFluxSidecarFailed, formatCLIExitError(waitErr, outputBuf.String()))
		}
	case <-reqCtx.Done():
		stopCtx, stopCancel := context.WithTimeout(context.Background(), a.gracefulStopTimeout)
		_ = a.stopProcess(stopCtx, cmd, exited)
		stopCancel()
		return nil, "", fmt.Errorf("%w: %w", ErrMFluxSidecarFailed, reqCtx.Err())
	}

	raw, err := readVerifiedOutputFile(outputPath, MaxGeneratedImageBytes, ErrMFluxSidecarFailed)
	if err != nil {
		return nil, "", err
	}
	detected, ok := detectImageMimeType(raw)
	if !ok {
		return nil, "", fmt.Errorf("%w: mflux output is not a valid PNG, JPEG, or WebP image", ErrMFluxSidecarFailed)
	}
	return raw, detected, nil
}

func (a *MFluxAdapter) invokeSidecar(
	ctx context.Context,
	baseURL string,
	preset ImagePreset,
	req ImageGenerateRequest,
) ([]byte, string, error) {
	if validatedLoopbackHTTPURL(baseURL) == "" {
		return nil, "", fmt.Errorf("%w: refusing non-loopback sidecar target", ErrMFluxSidecarFailed)
	}

	reqCtx, cancel := context.WithTimeout(ctx, a.requestTimeout)
	defer cancel()

	var httpReq *http.Request
	var err error
	if len(req.ReferenceImageBytes) > 0 {
		httpReq, err = buildEditHTTPRequest(reqCtx, baseURL+"/v1/images/edits", preset, req)
	} else {
		httpReq, err = buildGenerateHTTPRequest(reqCtx, baseURL+"/v1/images/generations", preset, req)
	}
	if err != nil {
		return nil, "", err
	}

	client := *a.client
	client.Transport = networkactivity.DeviceTransport(client.Transport, "media", "unknown", false)
	resp, err := client.Do(httpReq)
	if err != nil {
		return nil, "", fmt.Errorf("%w: %w", ErrMFluxSidecarFailed, err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return nil, "", fmt.Errorf("%w: sidecar returned HTTP %d: %s", ErrMFluxSidecarFailed, resp.StatusCode, strings.TrimSpace(string(errBody)))
	}

	ct := strings.ToLower(strings.TrimSpace(strings.Split(resp.Header.Get("Content-Type"), ";")[0]))
	if strings.HasPrefix(ct, "image/") {
		raw, readErr := readBoundedImage(resp.Body, MaxGeneratedImageBytes)
		if readErr != nil {
			return nil, "", readErr
		}
		detected, ok := detectImageMimeType(raw)
		if !ok {
			return nil, "", fmt.Errorf("%w: sidecar returned unsupported image bytes", ErrMFluxSidecarFailed)
		}
		return raw, detected, nil
	}

	// OpenAI-compatible JSON envelope: { "data": [ { "b64_json": "..." } ] }.
	maxJSONBytes := int64(((MaxGeneratedImageBytes+2)/3)*4) + (256 << 10)
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxJSONBytes+1))
	if err != nil {
		return nil, "", fmt.Errorf("%w: read response: %w", ErrMFluxSidecarFailed, err)
	}
	if int64(len(body)) > maxJSONBytes {
		return nil, "", fmt.Errorf("%w: image response exceeds %d byte limit", ErrMFluxSidecarFailed, MaxGeneratedImageBytes)
	}

	var envelope struct {
		Data []struct {
			B64JSON string `json:"b64_json"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		return nil, "", fmt.Errorf("%w: decode JSON response: %w", ErrMFluxSidecarFailed, err)
	}
	if len(envelope.Data) == 0 || strings.TrimSpace(envelope.Data[0].B64JSON) == "" {
		return nil, "", fmt.Errorf("%w: sidecar response contained no image data", ErrMFluxSidecarFailed)
	}
	decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(envelope.Data[0].B64JSON))
	if err != nil {
		return nil, "", fmt.Errorf("%w: decode base64 image: %w", ErrMFluxSidecarFailed, err)
	}
	if len(decoded) == 0 || len(decoded) > MaxGeneratedImageBytes {
		return nil, "", fmt.Errorf("%w: decoded image size %d is out of bounds", ErrMFluxSidecarFailed, len(decoded))
	}
	detected, ok := detectImageMimeType(decoded)
	if !ok {
		return nil, "", fmt.Errorf("%w: decoded payload is not a valid PNG, JPEG, or WebP image", ErrMFluxSidecarFailed)
	}
	return decoded, detected, nil
}

func (a *MFluxAdapter) stopProcess(ctx context.Context, cmd *exec.Cmd, exited <-chan struct{}) error {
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
	if err := ensureNoSymlinkPath(baseDir, candidate); err != nil {
		return ""
	}
	info, err := os.Lstat(candidate)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return ""
	}
	if _, err := os.Stat(filepath.Join(candidate, ".complete.json")); err == nil {
		return candidate
	}
	return ""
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

// buildMFluxCLIArgsWithPath passes user prompts via `--prompt=<value>` (single
// token) so Python argparse never misinterprets leading-hyphen prompts (such as
// `-minimalist`, `--help`, `---`, or `-q`) as CLI options.
func buildMFluxCLIArgsWithPath(
	preset ImagePreset,
	req ImageGenerateRequest,
	outputPath string,
	refImagePath string,
	localModelPath string,
	extra []string,
) []string {
	args := make([]string, 0, 22+len(extra))
	hasLocalPath := strings.TrimSpace(localModelPath) != ""
	promptArg := "--prompt=" + req.Prompt
	switch preset.ID {
	case PresetFlux2Klein4BID:
		args = append(args, "--model", preset.UpstreamModel)
		if hasLocalPath {
			args = append(args, "--path", localModelPath)
		}
		if refImagePath != "" {
			args = append(args, "--image-paths", refImagePath)
		}
		args = append(args,
			promptArg,
			"--width", strconv.Itoa(req.Width),
			"--height", strconv.Itoa(req.Height),
			"--steps", strconv.Itoa(req.Steps),
		)
		if !hasLocalPath {
			args = append(args, "-q", "4")
		}
		args = append(args, "--output", outputPath)
		if req.Seed != nil {
			args = append(args, "--seed", strconv.FormatInt(*req.Seed, 10))
		}
		// Distilled FLUX.2 checkpoints reject any --guidance != 1.0.
		if req.Guidance != nil && *req.Guidance == 1.0 {
			args = append(args, "--guidance", "1.0")
		}
	case PresetZImageTurboID:
		if hasLocalPath {
			args = append(args, "--path", localModelPath)
		}
		args = append(args,
			promptArg,
			"--width", strconv.Itoa(req.Width),
			"--height", strconv.Itoa(req.Height),
			"--steps", strconv.Itoa(req.Steps),
		)
		if !hasLocalPath {
			args = append(args, "-q", "4")
		}
		args = append(args, "--output", outputPath)
		if req.Seed != nil {
			args = append(args, "--seed", strconv.FormatInt(*req.Seed, 10))
		}
	default:
		args = append(args, "--model", preset.UpstreamModel)
		if hasLocalPath {
			args = append(args, "--path", localModelPath)
		}
		args = append(args,
			promptArg,
			"--width", strconv.Itoa(req.Width),
			"--height", strconv.Itoa(req.Height),
			"--steps", strconv.Itoa(req.Steps),
		)
		if !hasLocalPath {
			args = append(args, "-q", "4")
		}
		args = append(args, "--output", outputPath)
		if req.Seed != nil {
			args = append(args, "--seed", strconv.FormatInt(*req.Seed, 10))
		}
	}
	for _, arg := range extra {
		if trimmed := strings.TrimSpace(arg); trimmed != "" {
			args = append(args, trimmed)
		}
	}
	return args
}

func buildGenerateHTTPRequest(
	ctx context.Context,
	endpoint string,
	preset ImagePreset,
	req ImageGenerateRequest,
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
		return ImageGenerateRequest{}, ImagePreset{}, fmt.Errorf("%w: %q (supported: %s, %s)",
			ErrUnknownImagePreset, modelID, PresetFlux2Klein4BID, PresetZImageTurboID)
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
	"METAL_DEVICE_WRAPPER_TYPE": {},
	"SYSTEMROOT":                {},
	"WINDIR":                    {},
	"COMSPEC":                   {},
	"USERPROFILE":               {},
	"LOCALAPPDATA":              {},
	"APPDATA":                   {},
}

var forbiddenSidecarEnvKeys = map[string]struct{}{
	"PYTHONSTARTUP":         {},
	"PYTHONINSPECT":         {},
	"PYTHONPATH":            {},
	"PYTHONHOME":            {},
	"LD_PRELOAD":            {},
	"LD_LIBRARY_PATH":       {},
	"DYLD_INSERT_LIBRARIES": {},
	"DYLD_LIBRARY_PATH":     {},
	"DYLD_FRAMEWORK_PATH":   {},
	"BASH_ENV":              {},
	"ENV":                   {},
	"NODE_OPTIONS":          {},
	"HTTP_PROXY":            {},
	"HTTPS_PROXY":           {},
	"ALL_PROXY":             {},
}

var blockedSidecarLongFlags = []string{
	"--host",
	"--bind",
	"--listen",
	"--port",
	"--model",
	"--model-dir",
	"--output",
	"--output-path",
	"--image-paths",
	"--prompt",
	"--prompt-file",
	"--negative-prompt",
	"--guidance",
	"--guide-scale",
	"--quantize",
	"--mcp-config",
	"--api-key",
	"--ssl-keyfile",
	"--ssl-certfile",
	"--config",
}

var blockedSidecarShortFlags = []string{"-H", "-b", "-p", "-m", "-o", "-q"}

func validateSidecarExtraArgs(extraArgs []string) error {
	for _, arg := range extraArgs {
		trimmed := strings.TrimSpace(arg)
		if trimmed == "" {
			continue
		}
		if strings.ContainsAny(trimmed, "\x00\r\n;|&$`<>") {
			return errors.New("extra arg contains forbidden control or shell characters")
		}
		lower := strings.ToLower(trimmed)
		for _, blocked := range blockedSidecarLongFlags {
			if lower == blocked || strings.HasPrefix(lower, blocked+"=") {
				return fmt.Errorf("extra arg %q is forbidden", blocked)
			}
		}
		for _, blocked := range blockedSidecarShortFlags {
			if trimmed == blocked || strings.HasPrefix(trimmed, blocked+"=") {
				return fmt.Errorf("extra arg %q is forbidden", blocked)
			}
		}
	}
	return nil
}

func validateSidecarExtraEnv(extraEnv []string) error {
	for _, entry := range extraEnv {
		if strings.ContainsAny(entry, "\x00\r\n") {
			return errors.New("env entry contains forbidden control characters")
		}
		key, _, ok := strings.Cut(entry, "=")
		key = strings.TrimSpace(key)
		if !ok || key == "" {
			return errors.New("env entry must be KEY=VALUE")
		}
		if _, blocked := forbiddenSidecarEnvKeys[strings.ToUpper(key)]; blocked {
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
	if strings.ContainsAny(bin, "\x00\r\n;|&$`<>") {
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
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme != "http" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return ""
	}
	host := parsed.Hostname()
	port := parsed.Port()
	if host == "" || port == "" {
		return ""
	}
	if !isLoopbackHost(host) {
		return ""
	}
	return strings.TrimRight(parsed.Scheme+"://"+parsed.Host+parsed.Path, "/")
}

func isLoopbackHost(host string) bool {
	trimmed := strings.TrimSpace(host)
	if strings.EqualFold(trimmed, "localhost") {
		return true
	}
	trimmed = strings.TrimPrefix(strings.TrimSuffix(trimmed, "]"), "[")
	ip := net.ParseIP(trimmed)
	return ip != nil && ip.IsLoopback()
}

func dialLoopbackOnly(ctx context.Context, network, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, fmt.Errorf("invalid loopback dial target %q: %w", address, err)
	}
	if !isLoopbackHost(host) {
		return nil, fmt.Errorf("refusing non-loopback dial target %q", host)
	}
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	if ip := net.ParseIP(strings.TrimPrefix(strings.TrimSuffix(host, "]"), "[")); ip != nil {
		return dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
	}
	ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return nil, err
	}
	for _, resolved := range ips {
		if resolved.IP != nil && resolved.IP.IsLoopback() {
			return dialer.DialContext(ctx, network, net.JoinHostPort(resolved.IP.String(), port))
		}
	}
	return nil, fmt.Errorf("loopback host %q resolved to non-loopback address", host)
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
		if trClone.DialContext == nil {
			trClone.DialContext = dialLoopbackOnly
		}
		cloned.Transport = trClone
	} else if base.Transport == nil {
		cloned.Transport = &http.Transport{
			Proxy:                 nil,
			DialContext:           dialLoopbackOnly,
			ResponseHeaderTimeout: timeout,
		}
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

// DetectImageMimeType inspects the leading magic bytes of data and returns the
// verified image MIME type (image/png, image/jpeg, or image/webp).
func DetectImageMimeType(data []byte) (string, bool) {
	return detectImageMimeType(data)
}

func detectImageMimeType(data []byte) (string, bool) {
	if len(data) >= 8 &&
		data[0] == 0x89 && data[1] == 0x50 && data[2] == 0x4E && data[3] == 0x47 &&
		data[4] == 0x0D && data[5] == 0x0A && data[6] == 0x1A && data[7] == 0x0A {
		return "image/png", true
	}
	if len(data) >= 3 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF {
		return "image/jpeg", true
	}
	if len(data) >= 12 &&
		string(data[0:4]) == "RIFF" && string(data[8:12]) == "WEBP" {
		return "image/webp", true
	}
	return "", false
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

func signalSidecarGroupStop(cmd *exec.Cmd) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	if runtime.GOOS == "windows" {
		if err := process.Signal(cmd, syscall.SIGTERM); err == nil {
			return nil
		}
		return cmd.Process.Kill()
	}
	if err := process.Signal(cmd, syscall.SIGINT); err == nil {
		return nil
	}
	return cmd.Process.Signal(os.Interrupt)
}

func killSidecarGroup(cmd *exec.Cmd) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	err := process.Signal(cmd, syscall.SIGKILL)
	if err != nil {
		return cmd.Process.Kill()
	}
	return nil
}
