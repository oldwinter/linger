// Package localmedia relays authenticated local multimodal generation requests
// from TeamHub Agent API callers to a co-located Local Computer Daemon loopback
// HTTP gateway, avoiding 4 MiB WebSocket control frame limits while enforcing
// strict tenant/agent isolation, SSRF loopback bounds, and image size caps.
package localmedia

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"mime/multipart"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

const (
	// PresetFlux2Klein4B is the fast default Apache-2.0 local MLX image preset.
	PresetFlux2Klein4B = "flux2-klein-4b"
	// PresetZImageTurbo is the low-memory Apache-2.0 local MLX image preset.
	PresetZImageTurbo = "z-image-turbo"
	// PresetWan21T2V13B is the Apache-2.0 local MLX short-clip video preset
	// executed under an ExclusiveLease on 24 GiB Apple Silicon Macs.
	PresetWan21T2V13B = "wan2.1-t2v-1.3b"

	// MaxImageBytes caps generated image binary payloads relayed by TeamHub (20 MiB).
	MaxImageBytes = 20 << 20
	// MaxVideoBytes caps generated short-clip video payloads relayed by TeamHub (64 MiB).
	MaxVideoBytes = 64 << 20
	// MaxReferenceImageBytes caps input reference image uploads for editing (16 MiB).
	MaxReferenceImageBytes = 16 << 20
	// MaxPromptLength caps image and video prompt length.
	MaxPromptLength = 100000
	// MinImageDimension is the minimum allowed pixel dimension.
	MinImageDimension = 256
	// MaxImageDimension is the maximum allowed pixel dimension.
	MaxImageDimension = 2048
	// MaxVideoWidth caps generated video width on 24 GiB unified memory hosts.
	MaxVideoWidth = 1280
	// MaxVideoHeight caps generated video height on 24 GiB unified memory hosts.
	MaxVideoHeight = 720
	// MinVideoFPS is the minimum allowed frame rate for local short clips.
	MinVideoFPS = 8
	// MaxVideoFPS is the maximum allowed frame rate for local short clips.
	MaxVideoFPS = 24
	// MinVideoDurationSeconds is the minimum allowed local short-clip duration.
	MinVideoDurationSeconds = 1
	// MaxVideoDurationSeconds caps local short-clip duration on 24 GiB hosts.
	MaxVideoDurationSeconds = 5
	// MaxInferenceSteps is the maximum allowed diffusion step count.
	MaxInferenceSteps = 50
	// DefaultRequestTimeout bounds a single local image generation relay call.
	DefaultRequestTimeout = 180 * time.Second
	// DefaultControlTimeout bounds fast metadata and status relay calls.
	DefaultControlTimeout = 10 * time.Second
	// DefaultOwnershipTTL is how long TeamHub remembers job/artifact ownership.
	DefaultOwnershipTTL = 30 * time.Minute
	// DefaultMaxConcurrentRequests caps simultaneous local media generation
	// relay calls per TeamHub service instance.
	DefaultMaxConcurrentRequests = 4
	// MaxDescriptorBytes caps the daemon gateway.json descriptor file read.
	MaxDescriptorBytes = 16 << 10
	// DefaultInstallHint guides users when mflux is not installed locally.
	DefaultInstallHint = "Install mflux on Apple Silicon macOS with `uv tool install mflux` (or `pipx install mflux`), or set LINGER_LOCAL_MEDIA_MFLUX_BIN to an existing executable, then retry."
	// DefaultVideoInstallHint guides users when no Wan2.1 MLX video worker is installed locally.
	DefaultVideoInstallHint = "Install mlx-video from GitHub with `uv tool install git+https://github.com/Blaizzy/mlx-video.git` (providing `mlx_video.wan_2.generate`) or set LINGER_LOCAL_MEDIA_WAN_BIN to an existing executable, then retry."
)

var idPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{3,127}$`)

var (
	// ErrInvalidInput reports invalid model IDs, parameters, or image payloads.
	ErrInvalidInput = errors.New("invalid local media request")
	// ErrUnavailable reports that the local media daemon gateway is unreachable
	// or not configured on this deployment.
	ErrUnavailable = errors.New("local media gateway is unavailable")
	// ErrNotInstalled reports that mflux is not installed on the target computer.
	ErrNotInstalled = errors.New("local image engine mflux is not installed")
	// ErrAirgapBlocked reports that air-gapped mode blocks missing local engine/model weights.
	ErrAirgapBlocked = errors.New("local media inference blocked by air-gapped mode")
	// ErrPayloadTooLarge reports that an uploaded media payload exceeds size bounds.
	ErrPayloadTooLarge = errors.New("local media payload exceeds size limit")
	// ErrTimeout reports that a local media inference call timed out.
	ErrTimeout = errors.New("local media request timed out")
	// ErrComputerMismatch reports that the target computer does not match the co-located daemon gateway.
	ErrComputerMismatch = errors.New("target computer does not match local media gateway")
	// ErrNotFound reports an unknown, expired, or unauthorized job/artifact ID.
	ErrNotFound = errors.New("local media resource not found")
	// ErrBudgetExceeded reports that the request exceeds the host's 24 GB safe ceiling.
	ErrBudgetExceeded = errors.New("local media memory budget exceeded")
	// ErrTooManyRequests reports that the local media relay or daemon is at
	// its concurrent generation capacity.
	ErrTooManyRequests = errors.New("too many concurrent local media requests")
	// ErrUpstreamFailed reports an unexpected daemon gateway error.
	ErrUpstreamFailed = errors.New("local media gateway request failed")
)

// UpstreamError preserves a sanitized error code and message from the daemon.
type UpstreamError struct {
	Sentinel error
	Code     string
	Message  string
}

// Error formats the sanitized upstream message.
func (e *UpstreamError) Error() string {
	if e == nil {
		return ""
	}
	return e.Message
}

// Unwrap lets errors.Is match the underlying sentinel error.
func (e *UpstreamError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Sentinel
}

// Config configures the TeamHub local media relay service.
type Config struct {
	GatewayURL            string
	GatewayToken          string
	GatewayComputerID     string
	GatewayDescriptorFile string
	RequestTimeout        time.Duration
	ControlTimeout        time.Duration
	OwnershipTTL          time.Duration
	MaxConcurrentRequests int
	HTTPClient            *http.Client
	Now                   func() time.Time
}

// OwnerScope binds every local media job and artifact to one authenticated
// Tenant, Agent, and Local Computer placement.
type OwnerScope struct {
	TenantID   string
	AgentID    string
	ComputerID string
}

// PresetInfo describes one curated zero-cost Apache-2.0 local image or video preset.
type PresetInfo struct {
	ModelID                string           `json:"model_id"`
	Name                   string           `json:"name"`
	OutputType             string           `json:"output_type"`
	License                string           `json:"license"`
	Quantization           string           `json:"quantization"`
	EstimatedDiskBytes     uint64           `json:"estimated_disk_bytes"`
	EstimatedPeakBytes     uint64           `json:"estimated_peak_bytes"`
	DefaultWidth           int              `json:"default_width"`
	DefaultHeight          int              `json:"default_height"`
	DefaultFPS             int              `json:"default_fps,omitempty"`
	DefaultDurationSeconds int              `json:"default_duration_seconds,omitempty"`
	DefaultSteps           int              `json:"default_steps"`
	SupportsEdit           bool             `json:"supports_edit"`
	RequiresExclusiveLease bool             `json:"requires_exclusive_lease,omitempty"`
	Default                bool             `json:"default"`
	Description            string           `json:"description"`
	UnitPrice              float64          `json:"unit_price"`
	Unit                   string           `json:"unit"`
	Currency               string           `json:"currency"`
	Parameters             []map[string]any `json:"parameters"`
	Inputs                 []map[string]any `json:"inputs,omitempty"`
}

// ModelsResponse summarizes zero-cost local presets and live daemon status.
type ModelsResponse struct {
	Available      bool           `json:"available"`
	Installed      bool           `json:"installed"`
	InstallHint    string         `json:"install_hint,omitempty"`
	Running        bool           `json:"running"`
	IdleTTLSeconds int            `json:"idle_ttl_seconds"`
	PricingStatus  string         `json:"pricing_status"`
	Warning        string         `json:"warning,omitempty"`
	Arbiter        map[string]any `json:"arbiter,omitempty"`
	Models         []PresetInfo   `json:"models"`
}

// GenerateImageRequest carries validated generation/edit parameters.
type GenerateImageRequest struct {
	Model               string
	Prompt              string
	NegativePrompt      string
	Width               int
	Height              int
	Steps               int
	Guidance            *float64
	Seed                *int64
	ReferenceImageBytes []byte
	DisallowSoftYield   bool
}

// GenerateVideoRequest carries validated local short-clip video parameters.
type GenerateVideoRequest struct {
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

// JobResponse describes a generated image or video job with a TeamHub-scoped artifact ID.
type JobResponse struct {
	RequestID       string   `json:"request_id"`
	Modality        string   `json:"modality,omitempty"`
	Model           string   `json:"model"`
	Status          string   `json:"status"`
	Width           int      `json:"width,omitempty"`
	Height          int      `json:"height,omitempty"`
	FPS             int      `json:"fps,omitempty"`
	DurationSeconds int      `json:"duration_seconds,omitempty"`
	NumFrames       int      `json:"num_frames,omitempty"`
	Steps           int      `json:"steps,omitempty"`
	Seed            *int64   `json:"seed,omitempty"`
	SizeBytes       int      `json:"size_bytes,omitempty"`
	SHA256          string   `json:"sha256,omitempty"`
	ContentType     string   `json:"content_type,omitempty"`
	ArtifactID      string   `json:"artifact_id,omitempty"`
	ArtifactPath    string   `json:"artifact_path,omitempty"`
	ArbiterStrategy string   `json:"arbiter_strategy,omitempty"`
	YieldedModels   []string `json:"yielded_models,omitempty"`
	YieldReason     string   `json:"yield_reason,omitempty"`
	DurationMs      int64    `json:"duration_ms,omitempty"`
	Error           string   `json:"error,omitempty"`
	CreatedAt       string   `json:"created_at,omitempty"`
}

// ArtifactPayload holds verified raw image bytes ready for HTTP streaming.
type ArtifactPayload struct {
	ContentType string
	Data        []byte
}

type ownedJobBinding struct {
	scope           OwnerScope
	daemonRequestID string
	teamhubArtifact string
	createdAt       time.Time
}

type ownedArtifactBinding struct {
	scope            OwnerScope
	daemonArtifactID string
	createdAt        time.Time
}

// Service relays authenticated Agent API local media operations to the
// co-located Local Computer Daemon loopback gateway.
type Service struct {
	cfg              Config
	requestTimeout   time.Duration
	controlTimeout   time.Duration
	ownershipTTL     time.Duration
	client           *http.Client
	inFlight         chan struct{}
	downloadInFlight chan struct{}
	now              func() time.Time

	mu            sync.Mutex
	jobs          map[string]ownedJobBinding
	jobOrder      []string
	artifacts     map[string]ownedArtifactBinding
	artifactOrder []string
}

// NewService constructs a Service from cfg.
func NewService(cfg Config) *Service {
	reqTimeout := cfg.RequestTimeout
	if reqTimeout <= 0 {
		reqTimeout = DefaultRequestTimeout
	}
	ctrlTimeout := cfg.ControlTimeout
	if ctrlTimeout <= 0 {
		ctrlTimeout = DefaultControlTimeout
	}
	ownTTL := cfg.OwnershipTTL
	if ownTTL <= 0 {
		ownTTL = DefaultOwnershipTTL
	}
	maxConcurrent := cfg.MaxConcurrentRequests
	if maxConcurrent <= 0 {
		maxConcurrent = DefaultMaxConcurrentRequests
	}
	client := wrapLoopbackHTTPClient(cfg.HTTPClient, reqTimeout)
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	maxConcurrentDownloads := maxConcurrent
	if maxConcurrentDownloads < DefaultMaxConcurrentRequests {
		maxConcurrentDownloads = DefaultMaxConcurrentRequests
	}
	return &Service{
		cfg:              cfg,
		requestTimeout:   reqTimeout,
		controlTimeout:   ctrlTimeout,
		ownershipTTL:     ownTTL,
		client:           client,
		inFlight:         make(chan struct{}, maxConcurrent),
		downloadInFlight: make(chan struct{}, maxConcurrentDownloads),
		now:              nowFn,
		jobs:             make(map[string]ownedJobBinding),
		artifacts:        make(map[string]ownedArtifactBinding),
	}
}

// CuratedPresets returns the built-in zero-cost Apache-2.0 local MLX image
// presets with parameter schemas for CLI `--price` inspection.
func CuratedPresets() []PresetInfo {
	commonParams := []map[string]any{
		{"name": "width", "type": "integer", "minimum": MinImageDimension, "maximum": MaxImageDimension, "multipleOf": 16, "default": 1024, "description": "Image width in pixels (256-2048, multiple of 16)."},
		{"name": "height", "type": "integer", "minimum": MinImageDimension, "maximum": MaxImageDimension, "multipleOf": 16, "default": 1024, "description": "Image height in pixels (256-2048, multiple of 16)."},
		{"name": "steps", "type": "integer", "minimum": 1, "maximum": MaxInferenceSteps, "description": "Number of denoising steps."},
		{"name": "guidance", "type": "number", "minimum": 0, "maximum": 30, "description": "Optional classifier-free guidance scale."},
		{"name": "seed", "type": "integer", "minimum": 0, "description": "Optional deterministic random seed."},
		{"name": "negative_prompt", "type": "string", "description": "Optional negative prompt text."},
	}
	return []PresetInfo{
		{
			ModelID:            PresetFlux2Klein4B,
			Name:               "FLUX.2 Klein 4B (4-bit MLX)",
			OutputType:         "image",
			License:            "Apache-2.0",
			Quantization:       "4-bit",
			EstimatedDiskBytes: 4617089843,
			EstimatedPeakBytes: (10 << 30) + (512 << 20),
			DefaultWidth:       1024,
			DefaultHeight:      1024,
			DefaultSteps:       4,
			SupportsEdit:       true,
			Default:            true,
			Description:        "Fast 4-bit MLX default for 24 GB Apple Silicon (~15-16s for 1024x1024). Supports text-to-image and instruction image editing via --file image=<path>.",
			UnitPrice:          0,
			Unit:               "image",
			Currency:           "USD",
			Parameters:         commonParams,
			Inputs: []map[string]any{
				{"name": "image", "type": "file", "required": false, "description": "Optional reference PNG, JPEG, or WebP image for instruction editing."},
			},
		},
		{
			ModelID:            PresetZImageTurbo,
			Name:               "Z-Image-Turbo (4-bit MLX)",
			OutputType:         "image",
			License:            "Apache-2.0",
			Quantization:       "4-bit",
			EstimatedDiskBytes: 5905580032,
			EstimatedPeakBytes: (5 << 30) + (512 << 20),
			DefaultWidth:       1024,
			DefaultHeight:      1024,
			DefaultSteps:       9,
			SupportsEdit:       false,
			Default:            false,
			Description:        "Low-memory 4-bit MLX preset (5.5 GiB peak, coexists with a 9B LLM on 24 GB Macs) with strong Chinese and English text rendering.",
			UnitPrice:          0,
			Unit:               "image",
			Currency:           "USD",
			Parameters:         commonParams,
		},
	}
}

// CuratedVideoPresets returns the built-in zero-cost Apache-2.0 local MLX
// short-clip video presets sized for 24 GiB Apple Silicon Macs under ExclusiveLease.
func CuratedVideoPresets() []PresetInfo {
	videoParams := []map[string]any{
		{"name": "width", "type": "integer", "minimum": MinImageDimension, "maximum": MaxVideoWidth, "multipleOf": 16, "default": 832, "description": "Video width in pixels (256-1280, multiple of 16)."},
		{"name": "height", "type": "integer", "minimum": MinImageDimension, "maximum": MaxVideoHeight, "multipleOf": 16, "default": 480, "description": "Video height in pixels (256-720, multiple of 16)."},
		{"name": "fps", "type": "integer", "minimum": MinVideoFPS, "maximum": MaxVideoFPS, "default": 16, "description": "Frames per second (8-24)."},
		{"name": "duration_seconds", "type": "integer", "minimum": MinVideoDurationSeconds, "maximum": MaxVideoDurationSeconds, "default": 3, "description": "Short clip duration in seconds (1-5s on 24 GB hosts)."},
		{"name": "steps", "type": "integer", "minimum": 1, "maximum": MaxInferenceSteps, "default": 30, "description": "Number of diffusion steps."},
		{"name": "guidance", "type": "number", "minimum": 0, "maximum": 30, "description": "Optional classifier-free guidance scale."},
		{"name": "seed", "type": "integer", "minimum": 0, "description": "Optional deterministic random seed."},
		{"name": "negative_prompt", "type": "string", "description": "Optional negative prompt text."},
	}
	return []PresetInfo{
		{
			ModelID:                PresetWan21T2V13B,
			Name:                   "Wan2.1-T2V-1.3B (MLX)",
			OutputType:             "video",
			License:                "Apache-2.0",
			Quantization:           "4-bit/8-bit staged",
			EstimatedDiskBytes:     5153960755,
			EstimatedPeakBytes:     (6 << 30) + (512 << 20),
			DefaultWidth:           832,
			DefaultHeight:          480,
			DefaultFPS:             16,
			DefaultDurationSeconds: 3,
			DefaultSteps:           30,
			SupportsEdit:           false,
			RequiresExclusiveLease: true,
			Default:                true,
			Description:            "Apache-2.0 MLX short-clip text-to-video (~6.5 GiB peak, 832x480). Runs asynchronously under ExclusiveLease (unloads active LLM, releases Metal immediately on worker exit, restores LLM via oMLX SSD KV).",
			UnitPrice:              0,
			Unit:                   "video",
			Currency:               "USD",
			Parameters:             videoParams,
		},
	}
}

// ListModels returns curated zero-cost local image presets (or a matching video
// preset when explicitly named in modelFilter) enriched with live daemon state.
func (s *Service) ListModels(ctx context.Context, modelFilter string) (ModelsResponse, error) {
	outputType := "image"
	if strings.TrimSpace(modelFilter) == PresetWan21T2V13B {
		outputType = "video"
	}
	return s.ListModelsByType(ctx, outputType, modelFilter)
}

// ListModelsByType returns curated zero-cost local presets for outputType
// ("image" or "video") enriched with live daemon installation and MemoryArbiter state.
func (s *Service) ListModelsByType(ctx context.Context, outputType, modelFilter string) (ModelsResponse, error) {
	normalizedType := strings.ToLower(strings.TrimSpace(outputType))
	if normalizedType == "" {
		normalizedType = "image"
	}
	if normalizedType != "image" && normalizedType != "video" {
		return ModelsResponse{}, fmt.Errorf("%w: unsupported output_type %q (expected image or video)", ErrInvalidInput, outputType)
	}

	var presets []PresetInfo
	defaultHint := DefaultInstallHint
	if normalizedType == "video" {
		presets = CuratedVideoPresets()
		defaultHint = DefaultVideoInstallHint
	} else {
		presets = CuratedPresets()
	}

	if trimmed := strings.TrimSpace(modelFilter); trimmed != "" {
		if normalizedType == "video" && isRejectedHeavyVideoModel(trimmed) {
			return ModelsResponse{}, fmt.Errorf(
				"%w: %q is a 14B-class/heavy video model that exceeds the 24 GB unified memory ceiling; use %s instead",
				ErrBudgetExceeded, trimmed, PresetWan21T2V13B,
			)
		}
		filtered := make([]PresetInfo, 0, 1)
		for _, p := range presets {
			if p.ModelID == trimmed {
				filtered = append(filtered, p)
				break
			}
		}
		if len(filtered) == 0 {
			if normalizedType == "video" {
				return ModelsResponse{}, fmt.Errorf("%w: unknown local video model %q (supported: %s)",
					ErrInvalidInput, trimmed, PresetWan21T2V13B)
			}
			return ModelsResponse{}, fmt.Errorf("%w: unknown local image model %q (supported: %s, %s)",
				ErrInvalidInput, trimmed, PresetFlux2Klein4B, PresetZImageTurbo)
		}
		presets = filtered
	}

	resp := ModelsResponse{
		Available:      false,
		Installed:      false,
		InstallHint:    defaultHint,
		IdleTTLSeconds: 60,
		PricingStatus:  "available",
		Models:         presets,
	}

	endpoint, token, err := s.resolveGateway()
	if err != nil {
		resp.Warning = "Local media gateway is not active on this server; zero-cost local presets are shown from the built-in catalog."
		return resp, nil
	}

	callCtx, cancel := context.WithTimeout(ctx, s.controlTimeout)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(callCtx, http.MethodGet, endpoint+"/v1/local-media/models", nil)
	if err != nil {
		resp.Warning = "Local media gateway could not be queried."
		return resp, nil
	}
	httpReq.Header.Set("Authorization", "Bearer "+token)

	httpResp, err := s.client.Do(httpReq)
	if err != nil {
		resp.Warning = "Local media gateway is currently unreachable; ensure the Local Computer Daemon is running."
		return resp, nil
	}
	defer func() { _ = httpResp.Body.Close() }()
	if httpResp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(httpResp.Body, 4096))
		resp.Warning = fmt.Sprintf("Local media gateway returned HTTP %d.", httpResp.StatusCode)
		return resp, nil
	}

	var statusDoc struct {
		Available      bool           `json:"available"`
		Installed      bool           `json:"installed"`
		InstallHint    string         `json:"install_hint"`
		Running        bool           `json:"running"`
		IdleTTLSeconds int            `json:"idle_ttl_seconds"`
		Arbiter        map[string]any `json:"arbiter"`
		Video          *struct {
			Installed   bool   `json:"installed"`
			InstallHint string `json:"install_hint"`
			Running     bool   `json:"running"`
		} `json:"video"`
	}
	if err := json.NewDecoder(io.LimitReader(httpResp.Body, 1<<20)).Decode(&statusDoc); err != nil {
		resp.Warning = "Local media gateway returned an unreadable status payload."
		return resp, nil
	}
	resp.Available = statusDoc.Available
	resp.Arbiter = statusDoc.Arbiter
	if statusDoc.IdleTTLSeconds > 0 {
		resp.IdleTTLSeconds = statusDoc.IdleTTLSeconds
	}
	if normalizedType == "video" {
		if statusDoc.Video != nil {
			resp.Installed = statusDoc.Video.Installed
			resp.Running = statusDoc.Video.Running
			if statusDoc.Video.InstallHint != "" {
				resp.InstallHint = statusDoc.Video.InstallHint
			} else if statusDoc.Video.Installed {
				resp.InstallHint = ""
			}
		}
		if !resp.Installed {
			resp.Warning = resp.InstallHint
		}
		return resp, nil
	}

	resp.Installed = statusDoc.Installed
	if statusDoc.InstallHint != "" {
		resp.InstallHint = statusDoc.InstallHint
	} else if statusDoc.Installed {
		resp.InstallHint = ""
	}
	resp.Running = statusDoc.Running
	if !statusDoc.Installed {
		resp.Warning = resp.InstallHint
	}
	return resp, nil
}

// GenerateImage validates req, forwards it to the loopback daemon gateway, and
// binds the resulting job and artifact IDs strictly to scope.
func (s *Service) GenerateImage(ctx context.Context, scope OwnerScope, req GenerateImageRequest) (JobResponse, error) {
	scope, err := normalizeOwnerScope(scope)
	if err != nil {
		return JobResponse{}, err
	}
	normalized, err := validateGenerateRequest(req)
	if err != nil {
		return JobResponse{}, err
	}
	releaseSlot, err := s.acquireGenerationSlot()
	if err != nil {
		return JobResponse{}, err
	}
	defer releaseSlot()
	endpoint, token, err := s.resolveGateway()
	if err != nil {
		return JobResponse{}, err
	}

	callCtx, cancel := context.WithTimeout(ctx, s.requestTimeout)
	defer cancel()

	httpReq, err := buildDaemonGenerateRequest(callCtx, endpoint+"/v1/local-media/images/generations", token, normalized)
	if err != nil {
		return JobResponse{}, err
	}
	httpResp, err := s.client.Do(httpReq)
	if err != nil {
		return JobResponse{}, &UpstreamError{
			Sentinel: ErrUnavailable,
			Code:     "LOCAL_MEDIA_UNAVAILABLE",
			Message:  "Local media gateway on this computer is unreachable.",
		}
	}
	defer func() { _ = httpResp.Body.Close() }()

	if httpResp.StatusCode < 200 || httpResp.StatusCode >= 300 {
		return JobResponse{}, parseDaemonError(httpResp)
	}

	var daemonJob JobResponse
	if err := json.NewDecoder(io.LimitReader(httpResp.Body, 1<<20)).Decode(&daemonJob); err != nil {
		return JobResponse{}, fmt.Errorf("%w: decode daemon generation response", ErrUpstreamFailed)
	}
	if !idPattern.MatchString(daemonJob.RequestID) || (daemonJob.ArtifactID != "" && !idPattern.MatchString(daemonJob.ArtifactID)) {
		return JobResponse{}, fmt.Errorf("%w: daemon returned invalid media identifiers", ErrUpstreamFailed)
	}

	teamhubArtifactID := ""
	if daemonJob.ArtifactID != "" {
		artID, err := randomID("lmart_")
		if err != nil {
			return JobResponse{}, fmt.Errorf("allocate artifact identifier: %w", err)
		}
		teamhubArtifactID = artID
	}
	teamhubJobID, err := randomID("lmjob_")
	if err != nil {
		return JobResponse{}, fmt.Errorf("allocate job identifier: %w", err)
	}

	s.recordOwnership(scope, teamhubJobID, daemonJob.RequestID, teamhubArtifactID, daemonJob.ArtifactID)

	out := daemonJob
	out.RequestID = teamhubJobID
	out.ArtifactID = teamhubArtifactID
	out.ArtifactPath = ""
	if teamhubArtifactID != "" {
		out.ArtifactPath = "/api/agent/v1/computer/local-media/artifacts/" + teamhubArtifactID
	}
	return out, nil
}

// GenerateVideo validates req, rejects 14B-class OOM models, forwards an async
// Wan2.1-T2V-1.3B job to the loopback daemon gateway, and binds the opaque
// TeamHub job ID strictly to scope.
func (s *Service) GenerateVideo(ctx context.Context, scope OwnerScope, req GenerateVideoRequest) (JobResponse, error) {
	scope, err := normalizeOwnerScope(scope)
	if err != nil {
		return JobResponse{}, err
	}
	normalized, err := validateGenerateVideoRequest(req)
	if err != nil {
		return JobResponse{}, err
	}
	releaseSlot, err := s.acquireGenerationSlot()
	if err != nil {
		return JobResponse{}, err
	}
	defer releaseSlot()
	endpoint, token, err := s.resolveGateway()
	if err != nil {
		return JobResponse{}, err
	}

	callCtx, cancel := context.WithTimeout(ctx, s.controlTimeout)
	defer cancel()

	httpReq, err := buildDaemonGenerateVideoRequest(callCtx, endpoint+"/v1/local-media/videos/generations", token, normalized)
	if err != nil {
		return JobResponse{}, err
	}
	httpResp, err := s.client.Do(httpReq)
	if err != nil {
		return JobResponse{}, &UpstreamError{
			Sentinel: ErrUnavailable,
			Code:     "LOCAL_MEDIA_UNAVAILABLE",
			Message:  "Local media gateway on this computer is unreachable.",
		}
	}
	defer func() { _ = httpResp.Body.Close() }()

	if httpResp.StatusCode < 200 || httpResp.StatusCode >= 300 {
		return JobResponse{}, parseDaemonError(httpResp)
	}

	var daemonJob JobResponse
	if err := json.NewDecoder(io.LimitReader(httpResp.Body, 1<<20)).Decode(&daemonJob); err != nil {
		return JobResponse{}, fmt.Errorf("%w: decode daemon video generation response", ErrUpstreamFailed)
	}
	if !idPattern.MatchString(daemonJob.RequestID) || (daemonJob.ArtifactID != "" && !idPattern.MatchString(daemonJob.ArtifactID)) {
		return JobResponse{}, fmt.Errorf("%w: daemon returned invalid media identifiers", ErrUpstreamFailed)
	}

	teamhubArtifactID := ""
	if daemonJob.ArtifactID != "" {
		artID, err := randomID("lmart_")
		if err != nil {
			return JobResponse{}, fmt.Errorf("allocate artifact identifier: %w", err)
		}
		teamhubArtifactID = artID
	}
	teamhubJobID, err := randomID("lmjob_")
	if err != nil {
		return JobResponse{}, fmt.Errorf("allocate job identifier: %w", err)
	}

	s.recordOwnership(scope, teamhubJobID, daemonJob.RequestID, teamhubArtifactID, daemonJob.ArtifactID)

	out := daemonJob
	out.RequestID = teamhubJobID
	out.ArtifactID = teamhubArtifactID
	out.ArtifactPath = ""
	if teamhubArtifactID != "" {
		out.ArtifactPath = "/api/agent/v1/computer/local-media/artifacts/" + teamhubArtifactID
	}
	return out, nil
}

// GetJob checks one TeamHub-scoped local media job after verifying scope ownership.
// When an asynchronous job (such as local video generation) finishes and exposes
// a daemon artifact ID for the first time, GetJob lazily binds an opaque
// TeamHub artifact ID owned by scope.
func (s *Service) GetJob(ctx context.Context, scope OwnerScope, jobID string) (JobResponse, error) {
	scope, err := normalizeOwnerScope(scope)
	if err != nil {
		return JobResponse{}, err
	}
	if !idPattern.MatchString(jobID) {
		return JobResponse{}, fmt.Errorf("%w: invalid job ID", ErrInvalidInput)
	}
	binding, ok := s.lookupJob(scope, jobID)
	if !ok {
		return JobResponse{}, ErrNotFound
	}
	endpoint, token, err := s.resolveGateway()
	if err != nil {
		return JobResponse{}, err
	}

	callCtx, cancel := context.WithTimeout(ctx, s.controlTimeout)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(callCtx, http.MethodGet, endpoint+"/v1/local-media/jobs/"+url.PathEscape(binding.daemonRequestID), nil)
	if err != nil {
		return JobResponse{}, err
	}
	httpReq.Header.Set("Authorization", "Bearer "+token)

	httpResp, err := s.client.Do(httpReq)
	if err != nil {
		return JobResponse{}, &UpstreamError{
			Sentinel: ErrUnavailable,
			Code:     "LOCAL_MEDIA_UNAVAILABLE",
			Message:  "Local media gateway on this computer is unreachable.",
		}
	}
	defer func() { _ = httpResp.Body.Close() }()
	if httpResp.StatusCode == http.StatusNotFound {
		return JobResponse{}, ErrNotFound
	}
	if httpResp.StatusCode < 200 || httpResp.StatusCode >= 300 {
		return JobResponse{}, parseDaemonError(httpResp)
	}

	var daemonJob JobResponse
	if err := json.NewDecoder(io.LimitReader(httpResp.Body, 1<<20)).Decode(&daemonJob); err != nil {
		return JobResponse{}, fmt.Errorf("%w: decode daemon job response", ErrUpstreamFailed)
	}
	teamhubArtifactID := binding.teamhubArtifact
	if daemonJob.ArtifactID != "" {
		if !idPattern.MatchString(daemonJob.ArtifactID) {
			return JobResponse{}, fmt.Errorf("%w: daemon returned invalid artifact identifier", ErrUpstreamFailed)
		}
		boundID, bindErr := s.ensureJobArtifactBinding(scope, jobID, daemonJob.ArtifactID)
		if bindErr != nil {
			return JobResponse{}, bindErr
		}
		teamhubArtifactID = boundID
	}
	out := daemonJob
	out.RequestID = jobID
	out.ArtifactID = teamhubArtifactID
	out.ArtifactPath = ""
	if teamhubArtifactID != "" {
		out.ArtifactPath = "/api/agent/v1/computer/local-media/artifacts/" + teamhubArtifactID
	}
	return out, nil
}

// DownloadArtifact fetches a verified image or video artifact bound to scope from
// the daemon loopback gateway under strict byte and MIME magic-byte bounds.
func (s *Service) DownloadArtifact(ctx context.Context, scope OwnerScope, artifactID string) (ArtifactPayload, error) {
	scope, err := normalizeOwnerScope(scope)
	if err != nil {
		return ArtifactPayload{}, err
	}
	if !idPattern.MatchString(artifactID) {
		return ArtifactPayload{}, fmt.Errorf("%w: invalid artifact ID", ErrInvalidInput)
	}
	binding, ok := s.lookupArtifact(scope, artifactID)
	if !ok {
		return ArtifactPayload{}, ErrNotFound
	}
	releaseDownload, err := s.acquireDownloadSlot()
	if err != nil {
		return ArtifactPayload{}, err
	}
	defer releaseDownload()
	endpoint, token, err := s.resolveGateway()
	if err != nil {
		return ArtifactPayload{}, err
	}

	callCtx, cancel := context.WithTimeout(ctx, s.requestTimeout)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(callCtx, http.MethodGet, endpoint+"/v1/local-media/artifacts/"+url.PathEscape(binding.daemonArtifactID), nil)
	if err != nil {
		return ArtifactPayload{}, err
	}
	httpReq.Header.Set("Authorization", "Bearer "+token)

	httpResp, err := s.client.Do(httpReq)
	if err != nil {
		return ArtifactPayload{}, &UpstreamError{
			Sentinel: ErrUnavailable,
			Code:     "LOCAL_MEDIA_UNAVAILABLE",
			Message:  "Local media gateway on this computer is unreachable.",
		}
	}
	defer func() { _ = httpResp.Body.Close() }()
	if httpResp.StatusCode == http.StatusNotFound {
		return ArtifactPayload{}, ErrNotFound
	}
	if httpResp.StatusCode < 200 || httpResp.StatusCode >= 300 {
		return ArtifactPayload{}, parseDaemonError(httpResp)
	}

	data, err := io.ReadAll(io.LimitReader(httpResp.Body, MaxVideoBytes+1))
	if err != nil {
		return ArtifactPayload{}, fmt.Errorf("%w: read artifact body", ErrUpstreamFailed)
	}
	if len(data) == 0 || len(data) > MaxVideoBytes {
		return ArtifactPayload{}, fmt.Errorf("%w: artifact exceeds %d byte transfer limit", ErrUpstreamFailed, MaxVideoBytes)
	}
	if mimeType, valid := detectImageMimeType(data); valid {
		if len(data) > MaxImageBytes {
			return ArtifactPayload{}, fmt.Errorf("%w: image artifact exceeds %d byte transfer limit", ErrUpstreamFailed, MaxImageBytes)
		}
		return ArtifactPayload{
			ContentType: mimeType,
			Data:        data,
		}, nil
	}
	if mimeType, valid := detectVideoMimeType(data); valid {
		return ArtifactPayload{
			ContentType: mimeType,
			Data:        data,
		}, nil
	}
	return ArtifactPayload{}, fmt.Errorf("%w: artifact bytes are not a valid PNG, JPEG, WebP, MP4, or WebM media payload", ErrUpstreamFailed)
}

func (s *Service) resolveGateway() (string, string, error) {
	if rawURL := strings.TrimSpace(s.cfg.GatewayURL); rawURL != "" {
		validated := validatedLoopbackURL(rawURL)
		if validated == "" {
			return "", "", &UpstreamError{
				Sentinel: ErrUnavailable,
				Code:     "LOCAL_MEDIA_GATEWAY_INVALID",
				Message:  "Configured local media gateway URL must be a direct loopback HTTP origin with an explicit port.",
			}
		}
		tok := strings.TrimSpace(s.cfg.GatewayToken)
		if !validGatewayToken(tok) {
			return "", "", &UpstreamError{
				Sentinel: ErrUnavailable,
				Code:     "LOCAL_MEDIA_UNAVAILABLE",
				Message:  "Local media gateway token is not configured.",
			}
		}
		return validated, tok, nil
	}

	descPath := strings.TrimSpace(s.cfg.GatewayDescriptorFile)
	if descPath == "" {
		return "", "", &UpstreamError{
			Sentinel: ErrUnavailable,
			Code:     "LOCAL_MEDIA_UNAVAILABLE",
			Message:  "Local media gateway is not configured on this TeamHub instance.",
		}
	}
	raw, err := readDescriptorFile(descPath, MaxDescriptorBytes)
	if err != nil {
		msg := "Local media gateway descriptor is not present; ensure the Local Computer Daemon is running."
		if errors.Is(err, errDescriptorInsecure) {
			msg = "Local media gateway descriptor has unsafe path, permissions, or size."
		}
		return "", "", &UpstreamError{
			Sentinel: ErrUnavailable,
			Code:     "LOCAL_MEDIA_UNAVAILABLE",
			Message:  msg,
		}
	}
	var desc struct {
		URL   string `json:"url"`
		Token string `json:"token"`
	}
	if err := json.Unmarshal(raw, &desc); err != nil {
		return "", "", &UpstreamError{
			Sentinel: ErrUnavailable,
			Code:     "LOCAL_MEDIA_UNAVAILABLE",
			Message:  "Local media gateway descriptor is malformed.",
		}
	}
	validated := validatedLoopbackURL(desc.URL)
	tok := strings.TrimSpace(desc.Token)
	if validated == "" || !validGatewayToken(tok) {
		return "", "", &UpstreamError{
			Sentinel: ErrUnavailable,
			Code:     "LOCAL_MEDIA_GATEWAY_INVALID",
			Message:  "Local media gateway descriptor must name a loopback HTTP origin and Bearer token.",
		}
	}
	return validated, tok, nil
}

func validGatewayToken(tok string) bool {
	if tok == "" {
		return false
	}
	for i := 0; i < len(tok); i++ {
		if tok[i] <= 0x20 || tok[i] == 0x7f {
			return false
		}
	}
	return true
}

func (s *Service) recordOwnership(scope OwnerScope, teamhubJobID, daemonJobID, teamhubArtifactID, daemonArtifactID string) {
	now := s.now().UTC()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneOwnershipLocked(now)

	s.jobs[teamhubJobID] = ownedJobBinding{
		scope:           scope,
		daemonRequestID: daemonJobID,
		teamhubArtifact: teamhubArtifactID,
		createdAt:       now,
	}
	s.jobOrder = append(s.jobOrder, teamhubJobID)
	for len(s.jobOrder) > 256 {
		oldest := s.jobOrder[0]
		s.jobOrder[0] = ""
		s.jobOrder = s.jobOrder[1:]
		delete(s.jobs, oldest)
	}

	if teamhubArtifactID != "" && daemonArtifactID != "" {
		s.artifacts[teamhubArtifactID] = ownedArtifactBinding{
			scope:            scope,
			daemonArtifactID: daemonArtifactID,
			createdAt:        now,
		}
		s.artifactOrder = append(s.artifactOrder, teamhubArtifactID)
		for len(s.artifactOrder) > 256 {
			oldest := s.artifactOrder[0]
			s.artifactOrder[0] = ""
			s.artifactOrder = s.artifactOrder[1:]
			delete(s.artifacts, oldest)
		}
	}
}

func (s *Service) ensureJobArtifactBinding(scope OwnerScope, teamhubJobID, daemonArtifactID string) (string, error) {
	now := s.now().UTC()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneOwnershipLocked(now)

	b, ok := s.jobs[teamhubJobID]
	if !ok || b.scope != scope {
		return "", ErrNotFound
	}
	if b.teamhubArtifact != "" {
		if existing, exists := s.artifacts[b.teamhubArtifact]; exists && existing.scope == scope {
			return b.teamhubArtifact, nil
		}
	}
	artID, err := randomID("lmart_")
	if err != nil {
		return "", fmt.Errorf("allocate artifact identifier: %w", err)
	}
	b.teamhubArtifact = artID
	s.jobs[teamhubJobID] = b
	s.artifacts[artID] = ownedArtifactBinding{
		scope:            scope,
		daemonArtifactID: daemonArtifactID,
		createdAt:        now,
	}
	s.artifactOrder = append(s.artifactOrder, artID)
	for len(s.artifactOrder) > 256 {
		oldest := s.artifactOrder[0]
		s.artifactOrder[0] = ""
		s.artifactOrder = s.artifactOrder[1:]
		delete(s.artifacts, oldest)
	}
	return artID, nil
}

func (s *Service) lookupJob(scope OwnerScope, jobID string) (ownedJobBinding, bool) {
	now := s.now().UTC()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneOwnershipLocked(now)
	b, ok := s.jobs[jobID]
	if !ok || b.scope != scope {
		return ownedJobBinding{}, false
	}
	return b, true
}

func (s *Service) lookupArtifact(scope OwnerScope, artifactID string) (ownedArtifactBinding, bool) {
	now := s.now().UTC()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneOwnershipLocked(now)
	b, ok := s.artifacts[artifactID]
	if !ok || b.scope != scope {
		return ownedArtifactBinding{}, false
	}
	return b, true
}

func (s *Service) pruneOwnershipLocked(now time.Time) {
	cutoff := now.Add(-s.ownershipTTL)
	keptJobs := s.jobOrder[:0]
	for _, id := range s.jobOrder {
		b, ok := s.jobs[id]
		if !ok || b.createdAt.Before(cutoff) {
			delete(s.jobs, id)
			continue
		}
		keptJobs = append(keptJobs, id)
	}
	s.jobOrder = keptJobs

	keptArts := s.artifactOrder[:0]
	for _, id := range s.artifactOrder {
		b, ok := s.artifacts[id]
		if !ok || b.createdAt.Before(cutoff) {
			delete(s.artifacts, id)
			continue
		}
		keptArts = append(keptArts, id)
	}
	s.artifactOrder = keptArts
}

func normalizeOwnerScope(scope OwnerScope) (OwnerScope, error) {
	normalized := OwnerScope{
		TenantID:   strings.TrimSpace(scope.TenantID),
		AgentID:    strings.TrimSpace(scope.AgentID),
		ComputerID: strings.TrimSpace(scope.ComputerID),
	}
	if normalized.TenantID == "" || normalized.AgentID == "" {
		return OwnerScope{}, fmt.Errorf("%w: tenant and agent identity are required", ErrInvalidInput)
	}
	return normalized, nil
}

func validateGenerateRequest(req GenerateImageRequest) (GenerateImageRequest, error) {
	model := strings.TrimSpace(req.Model)
	if model == "" {
		model = PresetFlux2Klein4B
	}
	var matched *PresetInfo
	for _, p := range CuratedPresets() {
		if p.ModelID == model {
			copyP := p
			matched = &copyP
			break
		}
	}
	if matched == nil {
		return GenerateImageRequest{}, fmt.Errorf("%w: unsupported local image model %q (supported: %s, %s)",
			ErrInvalidInput, model, PresetFlux2Klein4B, PresetZImageTurbo)
	}
	prompt := strings.TrimSpace(req.Prompt)
	if prompt == "" || len(prompt) > MaxPromptLength || strings.ContainsRune(prompt, '\x00') || !utf8.ValidString(prompt) {
		return GenerateImageRequest{}, fmt.Errorf("%w: prompt must be non-empty UTF-8 up to %d characters", ErrInvalidInput, MaxPromptLength)
	}
	if len(req.NegativePrompt) > MaxPromptLength || strings.ContainsRune(req.NegativePrompt, '\x00') || !utf8.ValidString(req.NegativePrompt) {
		return GenerateImageRequest{}, fmt.Errorf("%w: negative_prompt is invalid", ErrInvalidInput)
	}
	width := req.Width
	if width == 0 {
		width = matched.DefaultWidth
	}
	height := req.Height
	if height == 0 {
		height = matched.DefaultHeight
	}
	if width < MinImageDimension || width > MaxImageDimension || width%16 != 0 {
		return GenerateImageRequest{}, fmt.Errorf("%w: width must be between %d and %d and divisible by 16", ErrInvalidInput, MinImageDimension, MaxImageDimension)
	}
	if height < MinImageDimension || height > MaxImageDimension || height%16 != 0 {
		return GenerateImageRequest{}, fmt.Errorf("%w: height must be between %d and %d and divisible by 16", ErrInvalidInput, MinImageDimension, MaxImageDimension)
	}
	steps := req.Steps
	if steps == 0 {
		steps = matched.DefaultSteps
	}
	if steps < 1 || steps > MaxInferenceSteps {
		return GenerateImageRequest{}, fmt.Errorf("%w: steps must be between 1 and %d", ErrInvalidInput, MaxInferenceSteps)
	}
	if req.Guidance != nil && (math.IsNaN(*req.Guidance) || math.IsInf(*req.Guidance, 0) || *req.Guidance < 0 || *req.Guidance > 30) {
		return GenerateImageRequest{}, fmt.Errorf("%w: guidance must be between 0 and 30", ErrInvalidInput)
	}
	if req.Seed != nil && *req.Seed < 0 {
		return GenerateImageRequest{}, fmt.Errorf("%w: seed must be non-negative", ErrInvalidInput)
	}
	if len(req.ReferenceImageBytes) > 0 {
		if !matched.SupportsEdit {
			return GenerateImageRequest{}, fmt.Errorf("%w: model %q does not support reference image editing; use %s", ErrInvalidInput, matched.ModelID, PresetFlux2Klein4B)
		}
		if len(req.ReferenceImageBytes) > MaxReferenceImageBytes {
			return GenerateImageRequest{}, fmt.Errorf("%w: reference image exceeds %d byte limit", ErrInvalidInput, MaxReferenceImageBytes)
		}
		if _, ok := detectImageMimeType(req.ReferenceImageBytes); !ok {
			return GenerateImageRequest{}, fmt.Errorf("%w: reference image must be valid PNG, JPEG, or WebP bytes", ErrInvalidInput)
		}
	}
	out := req
	out.Model = matched.ModelID
	out.Prompt = prompt
	out.NegativePrompt = strings.TrimSpace(req.NegativePrompt)
	out.Width = width
	out.Height = height
	out.Steps = steps
	return out, nil
}

func buildDaemonGenerateRequest(ctx context.Context, endpoint, token string, req GenerateImageRequest) (*http.Request, error) {
	if len(req.ReferenceImageBytes) > 0 {
		var buf bytes.Buffer
		writer := multipart.NewWriter(&buf)
		fields := map[string]string{
			"model":  req.Model,
			"prompt": req.Prompt,
			"width":  strconv.Itoa(req.Width),
			"height": strconv.Itoa(req.Height),
			"steps":  strconv.Itoa(req.Steps),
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
		if req.DisallowSoftYield {
			fields["disallow_soft_yield"] = "true"
		}
		for k, v := range fields {
			if err := writer.WriteField(k, v); err != nil {
				return nil, err
			}
		}
		filename := "reference.png"
		if mimeType, ok := detectImageMimeType(req.ReferenceImageBytes); ok {
			switch mimeType {
			case "image/jpeg":
				filename = "reference.jpg"
			case "image/webp":
				filename = "reference.webp"
			}
		}
		part, err := writer.CreateFormFile("image", filename)
		if err != nil {
			return nil, err
		}
		if _, err := part.Write(req.ReferenceImageBytes); err != nil {
			return nil, err
		}
		if err := writer.Close(); err != nil {
			return nil, err
		}
		httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, &buf)
		if err != nil {
			return nil, err
		}
		httpReq.Header.Set("Authorization", "Bearer "+token)
		httpReq.Header.Set("Content-Type", writer.FormDataContentType())
		return httpReq, nil
	}

	payload := map[string]any{
		"model":  req.Model,
		"prompt": req.Prompt,
		"width":  req.Width,
		"height": req.Height,
		"steps":  req.Steps,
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
	if req.DisallowSoftYield {
		payload["disallow_soft_yield"] = true
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(encoded))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Authorization", "Bearer "+token)
	httpReq.Header.Set("Content-Type", "application/json")
	return httpReq, nil
}

func parseDaemonError(resp *http.Response) error {
	var envelope struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
	_ = json.Unmarshal(body, &envelope)
	code := strings.TrimSpace(envelope.Error.Code)
	msg := sanitizeUpstreamMessage(envelope.Error.Message)
	if msg == "" {
		msg = fmt.Sprintf("Local media gateway returned HTTP %d.", resp.StatusCode)
	}
	switch code {
	case "LOCAL_MEDIA_NOT_INSTALLED":
		return &UpstreamError{Sentinel: ErrNotInstalled, Code: code, Message: msg}
	case "INVALID_INPUT":
		return &UpstreamError{Sentinel: ErrInvalidInput, Code: code, Message: msg}
	case "MEMORY_BUDGET_EXCEEDED", "SOFT_YIELD_DISALLOWED":
		return &UpstreamError{Sentinel: ErrBudgetExceeded, Code: code, Message: msg}
	case "LOCAL_MEDIA_BUSY":
		return &UpstreamError{Sentinel: ErrTooManyRequests, Code: code, Message: msg}
	case "NOT_FOUND":
		return &UpstreamError{Sentinel: ErrNotFound, Code: code, Message: msg}
	default:
		if resp.StatusCode == http.StatusTooManyRequests {
			return &UpstreamError{Sentinel: ErrTooManyRequests, Code: "LOCAL_MEDIA_BUSY", Message: msg}
		}
		if resp.StatusCode == http.StatusServiceUnavailable {
			return &UpstreamError{Sentinel: ErrUnavailable, Code: "LOCAL_MEDIA_UNAVAILABLE", Message: msg}
		}
		return &UpstreamError{Sentinel: ErrUpstreamFailed, Code: "LOCAL_MEDIA_FAILED", Message: msg}
	}
}

func sanitizeUpstreamMessage(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	var b strings.Builder
	count := 0
	for _, r := range trimmed {
		if count >= 1024 {
			break
		}
		if unicode.IsControl(r) {
			b.WriteByte(' ')
		} else {
			b.WriteRune(r)
		}
		count++
	}
	return strings.TrimSpace(b.String())
}

func validatedLoopbackURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme != "http" || parsed.Opaque != "" || parsed.User != nil ||
		(parsed.Path != "" && parsed.Path != "/") || parsed.RawQuery != "" || parsed.Fragment != "" {
		return ""
	}
	host := parsed.Hostname()
	port := parsed.Port()
	if host == "" || port == "" || strings.Contains(host, "%") {
		return ""
	}
	portNum, portErr := strconv.Atoi(port)
	if portErr != nil || portNum < 1 || portNum > 65535 {
		return ""
	}
	normalizedHost := netaddr.NormalizeHost(host)
	if normalizedHost != "localhost" {
		addr, parseErr := netip.ParseAddr(normalizedHost)
		if parseErr != nil || addr.Zone() != "" || !addr.Unmap().IsLoopback() {
			return ""
		}
	}
	return parsed.Scheme + "://" + parsed.Host
}

func (s *Service) acquireGenerationSlot() (func(), error) {
	select {
	case s.inFlight <- struct{}{}:
		return func() { <-s.inFlight }, nil
	default:
		return nil, &UpstreamError{
			Sentinel: ErrTooManyRequests,
			Code:     "LOCAL_MEDIA_BUSY",
			Message:  "Too many concurrent local media generation requests are already in flight; retry once one completes.",
		}
	}
}

func (s *Service) acquireDownloadSlot() (func(), error) {
	select {
	case s.downloadInFlight <- struct{}{}:
		return func() { <-s.downloadInFlight }, nil
	default:
		return nil, &UpstreamError{
			Sentinel: ErrTooManyRequests,
			Code:     "LOCAL_MEDIA_BUSY",
			Message:  "Too many concurrent local media artifact downloads are already in flight; retry shortly.",
		}
	}
}

func dialLoopbackOnly(dialer *net.Dialer) func(ctx context.Context, network, addr string) (net.Conn, error) {
	base := &net.Dialer{Timeout: 5 * time.Second}
	if dialer != nil {
		copied := *dialer
		base = &copied
	}
	base.Control = func(_, address string, _ syscall.RawConn) error {
		addrPort, err := netip.ParseAddrPort(address)
		if err != nil || addrPort.Addr().Zone() != "" || !addrPort.Addr().Unmap().IsLoopback() {
			return fmt.Errorf("refusing non-loopback local media socket connection to %q", address)
		}
		return nil
	}
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, fmt.Errorf("invalid local media address %q: %w", addr, err)
		}
		if strings.Contains(host, "%") {
			return nil, fmt.Errorf("refusing zoned local media host %q", host)
		}
		normalized := netaddr.NormalizeHost(host)
		if ip, parseErr := netip.ParseAddr(normalized); parseErr == nil {
			if ip.Zone() != "" || !ip.Unmap().IsLoopback() {
				return nil, fmt.Errorf("refusing non-loopback local media connection to %s", ip.String())
			}
			return base.DialContext(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
		}
		ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		if err != nil || len(ips) == 0 {
			return nil, fmt.Errorf("resolve local media host %q: %w", host, err)
		}
		allowed := make([]netip.Addr, 0, len(ips))
		for _, ip := range ips {
			if ip.Zone() != "" || !ip.Unmap().IsLoopback() {
				return nil, fmt.Errorf("refusing non-loopback resolution %s for local media host %q", ip.String(), host)
			}
			allowed = append(allowed, ip.Unmap())
		}
		var lastErr error
		for _, ip := range netaddr.PreferIPv4(allowed) {
			conn, dialErr := base.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
			if dialErr == nil {
				return conn, nil
			}
			lastErr = dialErr
		}
		return nil, lastErr
	}
}

const localMediaMaxResponseHeaderBytes = 64 << 10

func wrapLoopbackHTTPClient(base *http.Client, reqTimeout time.Duration) *http.Client {
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	if base == nil {
		return &http.Client{
			Timeout: reqTimeout,
			Transport: &http.Transport{
				Proxy:                  nil,
				DialContext:            dialLoopbackOnly(dialer),
				ResponseHeaderTimeout:  reqTimeout,
				MaxResponseHeaderBytes: localMediaMaxResponseHeaderBytes,
				MaxIdleConns:           16,
			},
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
	}
	cloned := *base
	cloned.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	switch tr := base.Transport.(type) {
	case nil:
		cloned.Transport = &http.Transport{
			Proxy:                  nil,
			DialContext:            dialLoopbackOnly(dialer),
			ResponseHeaderTimeout:  reqTimeout,
			MaxResponseHeaderBytes: localMediaMaxResponseHeaderBytes,
			MaxIdleConns:           16,
		}
	case *http.Transport:
		trCopy := tr.Clone()
		trCopy.Proxy = nil
		trCopy.DialContext = dialLoopbackOnly(dialer)
		trCopy.MaxResponseHeaderBytes = localMediaMaxResponseHeaderBytes
		if trCopy.MaxIdleConns == 0 || trCopy.MaxIdleConns > 16 {
			trCopy.MaxIdleConns = 16
		}
		cloned.Transport = trCopy
	}
	return &cloned
}

var heavyVideoModelPatterns = []string{
	"14b",
	"wan2.2",
	"hunyuan",
	"skyreels",
	"mochi-1",
	"cogvideox-5b",
}

func isRejectedHeavyVideoModel(modelID string) bool {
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

func validateGenerateVideoRequest(req GenerateVideoRequest) (GenerateVideoRequest, error) {
	model := strings.TrimSpace(req.Model)
	if model == "" {
		model = PresetWan21T2V13B
	}
	if isRejectedHeavyVideoModel(model) {
		return GenerateVideoRequest{}, fmt.Errorf(
			"%w: %q is a 14B-class/heavy video model that triggers Metal OOM on 24 GB Macs; use %s instead",
			ErrBudgetExceeded, model, PresetWan21T2V13B,
		)
	}
	var matched *PresetInfo
	for _, p := range CuratedVideoPresets() {
		if p.ModelID == model {
			copyP := p
			matched = &copyP
			break
		}
	}
	if matched == nil {
		return GenerateVideoRequest{}, fmt.Errorf("%w: unsupported local video model %q (supported: %s)",
			ErrInvalidInput, model, PresetWan21T2V13B)
	}
	prompt := strings.TrimSpace(req.Prompt)
	if prompt == "" || len(prompt) > MaxPromptLength || strings.ContainsRune(prompt, '\x00') || !utf8.ValidString(prompt) {
		return GenerateVideoRequest{}, fmt.Errorf("%w: prompt must be non-empty UTF-8 up to %d characters", ErrInvalidInput, MaxPromptLength)
	}
	if len(req.NegativePrompt) > MaxPromptLength || strings.ContainsRune(req.NegativePrompt, '\x00') || !utf8.ValidString(req.NegativePrompt) {
		return GenerateVideoRequest{}, fmt.Errorf("%w: negative_prompt is invalid", ErrInvalidInput)
	}
	width := req.Width
	if width == 0 {
		width = matched.DefaultWidth
	}
	height := req.Height
	if height == 0 {
		height = matched.DefaultHeight
	}
	if width < MinImageDimension || width > MaxVideoWidth || width%16 != 0 {
		return GenerateVideoRequest{}, fmt.Errorf("%w: width must be between %d and %d and divisible by 16", ErrInvalidInput, MinImageDimension, MaxVideoWidth)
	}
	if height < MinImageDimension || height > MaxVideoHeight || height%16 != 0 {
		return GenerateVideoRequest{}, fmt.Errorf("%w: height must be between %d and %d and divisible by 16", ErrInvalidInput, MinImageDimension, MaxVideoHeight)
	}
	fps := req.FPS
	if fps == 0 {
		fps = matched.DefaultFPS
	}
	if fps < MinVideoFPS || fps > MaxVideoFPS {
		return GenerateVideoRequest{}, fmt.Errorf("%w: fps must be between %d and %d", ErrInvalidInput, MinVideoFPS, MaxVideoFPS)
	}
	duration := req.DurationSeconds
	if duration == 0 {
		duration = matched.DefaultDurationSeconds
	}
	if duration < MinVideoDurationSeconds || duration > MaxVideoDurationSeconds {
		return GenerateVideoRequest{}, fmt.Errorf("%w: duration_seconds must be between %d and %d on 24 GB hosts", ErrInvalidInput, MinVideoDurationSeconds, MaxVideoDurationSeconds)
	}
	maxFrames := MaxVideoDurationSeconds*MaxVideoFPS + 1
	if req.NumFrames < 0 || (req.NumFrames > 0 && (req.NumFrames < 5 || req.NumFrames > maxFrames)) {
		return GenerateVideoRequest{}, fmt.Errorf("%w: num_frames must be between 5 and %d", ErrInvalidInput, maxFrames)
	}
	steps := req.Steps
	if steps == 0 {
		steps = matched.DefaultSteps
	}
	if steps < 1 || steps > MaxInferenceSteps {
		return GenerateVideoRequest{}, fmt.Errorf("%w: steps must be between 1 and %d", ErrInvalidInput, MaxInferenceSteps)
	}
	if req.Guidance != nil && (math.IsNaN(*req.Guidance) || math.IsInf(*req.Guidance, 0) || *req.Guidance < 0 || *req.Guidance > 30) {
		return GenerateVideoRequest{}, fmt.Errorf("%w: guidance must be between 0 and 30", ErrInvalidInput)
	}
	if req.Seed != nil && *req.Seed < 0 {
		return GenerateVideoRequest{}, fmt.Errorf("%w: seed must be non-negative", ErrInvalidInput)
	}
	out := req
	out.Model = matched.ModelID
	out.Prompt = prompt
	out.NegativePrompt = strings.TrimSpace(req.NegativePrompt)
	out.Width = width
	out.Height = height
	out.FPS = fps
	out.DurationSeconds = duration
	out.Steps = steps
	return out, nil
}

func buildDaemonGenerateVideoRequest(ctx context.Context, endpoint, token string, req GenerateVideoRequest) (*http.Request, error) {
	payload := map[string]any{
		"model":            req.Model,
		"prompt":           req.Prompt,
		"width":            req.Width,
		"height":           req.Height,
		"fps":              req.FPS,
		"duration_seconds": req.DurationSeconds,
		"steps":            req.Steps,
	}
	if req.NumFrames > 0 {
		payload["num_frames"] = req.NumFrames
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
	if req.DisallowSoftYield {
		payload["disallow_soft_yield"] = true
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(encoded))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Authorization", "Bearer "+token)
	httpReq.Header.Set("Content-Type", "application/json")
	return httpReq, nil
}

func detectVideoMimeType(data []byte) (string, bool) {
	if len(data) >= 12 && string(data[4:8]) == "ftyp" {
		boxSize := binary.BigEndian.Uint32(data[0:4])
		if boxSize >= 12 && boxSize%4 == 0 && int(boxSize) <= len(data) && isAllowedMP4Brand(string(data[8:12])) {
			return "video/mp4", true
		}
	}
	if len(data) >= 4 &&
		data[0] == 0x1A && data[1] == 0x45 && data[2] == 0xDF && data[3] == 0xA3 {
		return "video/webm", true
	}
	return "", false
}

func isAllowedMP4Brand(brand string) bool {
	switch brand {
	case "isom", "iso2", "iso3", "iso4", "iso5", "iso6", "mp41", "mp42", "M4V ", "avc1", "qt  ", "MSNV", "dash", "f4v ":
		return true
	default:
		return false
	}
}

// DetectImageMimeType inspects magic bytes and returns image/png, image/jpeg,
// or image/webp when recognized.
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
	if len(data) >= 12 && string(data[0:4]) == "RIFF" && string(data[8:12]) == "WEBP" {
		return "image/webp", true
	}
	return "", false
}

func randomID(prefix string) (string, error) {
	buf := make([]byte, 12)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return prefix + hex.EncodeToString(buf), nil
}
