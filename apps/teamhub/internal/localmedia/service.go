// Package localmedia relays authenticated local multimodal generation requests
// from TeamHub Agent API callers to a co-located Local Computer Daemon loopback
// HTTP gateway, avoiding 4 MiB WebSocket control frame limits while enforcing
// strict tenant/agent/computer isolation, SSRF loopback bounds, and image size caps.
package localmedia

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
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

// ListModels returns curated zero-cost local image presets (or a matching video
// preset when explicitly named in modelFilter) enriched with live daemon state
// strictly for the computer bound in scope.
func (s *Service) ListModels(ctx context.Context, scope OwnerScope, modelFilter string) (ModelsResponse, error) {
	outputType := "image"
	if strings.TrimSpace(modelFilter) == PresetWan21T2V13B {
		outputType = "video"
	}
	return s.ListModelsByType(ctx, scope, outputType, modelFilter)
}

// ListModelsByType returns curated zero-cost local presets for outputType
// ("image" or "video") enriched with live daemon installation and MemoryArbiter
// state strictly for the computer bound in scope.
func (s *Service) ListModelsByType(ctx context.Context, scope OwnerScope, outputType, modelFilter string) (ModelsResponse, error) {
	scope, err := normalizeOwnerScope(scope)
	if err != nil {
		return ModelsResponse{}, err
	}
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

	endpoint, token, err := s.resolveGatewayForComputer(scope.ComputerID)
	if err != nil {
		if errors.Is(err, ErrComputerMismatch) {
			return ModelsResponse{}, err
		}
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
	if !resp.Installed {
		resp.Warning = resp.InstallHint
	}
	return resp, nil
}

// GenerateImage validates req, verifies the co-located daemon matches
// scope.ComputerID, forwards the request to the loopback daemon gateway, and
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
	endpoint, token, err := s.resolveGatewayForComputer(scope.ComputerID)
	if err != nil {
		return JobResponse{}, err
	}
	releaseSlot, err := s.acquireGenerationSlot()
	if err != nil {
		return JobResponse{}, err
	}
	defer releaseSlot()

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

// GenerateVideo validates req, rejects 14B-class OOM models, verifies the
// co-located daemon matches scope.ComputerID, forwards an async Wan2.1-T2V-1.3B
// job to the loopback daemon gateway, and binds the opaque TeamHub job ID
// strictly to scope.
func (s *Service) GenerateVideo(ctx context.Context, scope OwnerScope, req GenerateVideoRequest) (JobResponse, error) {
	scope, err := normalizeOwnerScope(scope)
	if err != nil {
		return JobResponse{}, err
	}
	normalized, err := validateGenerateVideoRequest(req)
	if err != nil {
		return JobResponse{}, err
	}
	endpoint, token, err := s.resolveGatewayForComputer(scope.ComputerID)
	if err != nil {
		return JobResponse{}, err
	}
	releaseSlot, err := s.acquireGenerationSlot()
	if err != nil {
		return JobResponse{}, err
	}
	defer releaseSlot()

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

// GetJob checks one TeamHub-scoped local media job after verifying both
// co-located computer binding and full OwnerScope ownership. When an
// asynchronous job finishes and exposes a daemon artifact ID for the first
// time, GetJob lazily binds an opaque TeamHub artifact ID owned by scope.
func (s *Service) GetJob(ctx context.Context, scope OwnerScope, jobID string) (JobResponse, error) {
	scope, err := normalizeOwnerScope(scope)
	if err != nil {
		return JobResponse{}, err
	}
	if !idPattern.MatchString(jobID) {
		return JobResponse{}, fmt.Errorf("%w: invalid job ID", ErrInvalidInput)
	}
	endpoint, token, err := s.resolveGatewayForComputer(scope.ComputerID)
	if err != nil {
		return JobResponse{}, err
	}
	binding, ok := s.lookupJob(scope, jobID)
	if !ok {
		return JobResponse{}, ErrNotFound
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

// DownloadArtifact fetches a verified image or video artifact bound to scope
// from the daemon loopback gateway after verifying both co-located computer
// binding and full OwnerScope ownership, under strict byte and MIME magic-byte bounds.
func (s *Service) DownloadArtifact(ctx context.Context, scope OwnerScope, artifactID string) (ArtifactPayload, error) {
	scope, err := normalizeOwnerScope(scope)
	if err != nil {
		return ArtifactPayload{}, err
	}
	if !idPattern.MatchString(artifactID) {
		return ArtifactPayload{}, fmt.Errorf("%w: invalid artifact ID", ErrInvalidInput)
	}
	endpoint, token, err := s.resolveGatewayForComputer(scope.ComputerID)
	if err != nil {
		return ArtifactPayload{}, err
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
	if scope.ComputerID == "" {
		return "", ErrNotFound
	}
	now := s.now().UTC()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneOwnershipLocked(now)

	b, ok := s.jobs[teamhubJobID]
	if !ok || b.scope.ComputerID == "" || b.scope != scope {
		return "", ErrNotFound
	}
	if b.teamhubArtifact != "" {
		if existing, exists := s.artifacts[b.teamhubArtifact]; exists && existing.scope.ComputerID != "" && existing.scope == scope {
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
	if scope.ComputerID == "" {
		return ownedJobBinding{}, false
	}
	now := s.now().UTC()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneOwnershipLocked(now)
	b, ok := s.jobs[jobID]
	if !ok || b.scope.ComputerID == "" || b.scope != scope {
		return ownedJobBinding{}, false
	}
	return b, true
}

func (s *Service) lookupArtifact(scope OwnerScope, artifactID string) (ownedArtifactBinding, bool) {
	if scope.ComputerID == "" {
		return ownedArtifactBinding{}, false
	}
	now := s.now().UTC()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneOwnershipLocked(now)
	b, ok := s.artifacts[artifactID]
	if !ok || b.scope.ComputerID == "" || b.scope != scope {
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

func randomID(prefix string) (string, error) {
	buf := make([]byte, 12)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return prefix + hex.EncodeToString(buf), nil
}
