package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	defaultOMLXTelemetryTimeout = 2 * time.Second
	defaultOMLXStallTimeout     = 60 * time.Second
	maxOMLXAdminResponseBytes   = 256 << 10
	maxOMLXPrefillEntries       = 64
	maxOMLXActivityTokenCount   = int64(9007199254740991)

	// UnifiedMemory24GiBSafeRedlineBytes is the 15.5 GiB unified-memory safety
	// redline on 24 GiB Apple Silicon Macs, leaving ~8.5 GiB for macOS,
	// LingerX Desktop, and PostgreSQL/pgvector without Swap thrashing.
	UnifiedMemory24GiBSafeRedlineBytes uint64 = (15 << 30) + (512 << 20)
)

// Closed reason codes emitted by OMLXHealthAssessment. Raw upstream bodies and
// credentials are never placed into reason fields or errors.
const (
	OMLXHealthReasonOK              = "ok"
	OMLXHealthReasonInvalidEndpoint = "invalid_endpoint"
	OMLXHealthReasonUnreachable     = "unreachable"
	OMLXHealthReasonHTTPError       = "http_error"
	OMLXHealthReasonActivityStalled = "activity_stalled"
	OMLXHealthReasonMicroProbeFail  = "micro_probe_failed"
)

// OMLXStatsSnapshot holds sanitized numeric metrics decoded from oMLX's
// GET /admin/api/stats and GET /api/status endpoints. Raw admin JSON is never
// preserved or forwarded.
type OMLXStatsSnapshot struct {
	CacheEfficiency        float64   `json:"cache_efficiency"`
	AvgPrefillTPS          float64   `json:"avg_prefill_tps"`
	AvgGenerationTPS       float64   `json:"avg_generation_tps"`
	PreflightRejections    uint64    `json:"preflight_rejections"`
	LoadedModelCount       int       `json:"loaded_model_count"`
	NativeKernelActive     *bool     `json:"native_kernel_active,omitempty"`
	CustomKernelsAvailable int       `json:"custom_kernels_available,omitempty"`
	CustomKernelsTotal     int       `json:"custom_kernels_total,omitempty"`
	ANEPrefillAvailable    *bool     `json:"ane_prefill_available,omitempty"`
	ANEPrefillEnabled      *bool     `json:"ane_prefill_enabled,omitempty"`
	NativeINT8NAXSupported *bool     `json:"native_int8_nax_supported,omitempty"`
	HotCacheUsedBytes      uint64    `json:"hot_cache_used_bytes,omitempty"`
	HotCacheMaxBytes       uint64    `json:"hot_cache_max_bytes,omitempty"`
	PagedSSDCacheUsedBytes uint64    `json:"paged_ssd_cache_used_bytes,omitempty"`
	PagedSSDCacheMaxBytes  uint64    `json:"paged_ssd_cache_max_bytes,omitempty"`
	MemoryGuardMode        string    `json:"memory_guard_mode,omitempty"`
	MemoryGuardGB          int       `json:"memory_guard_gb,omitempty"`
	Version                string    `json:"version,omitempty"`
	ObservedAt             time.Time `json:"observed_at"`
}

// OMLXPrefillEntry holds sanitized per-request prefill progress decoded from
// oMLX v0.8.6+ GET /admin/api/activity active_models.models[].prefilling[].
type OMLXPrefillEntry struct {
	RequestID string  `json:"request_id"`
	ModelID   string  `json:"model_id,omitempty"`
	Processed int64   `json:"processed"`
	Total     int64   `json:"total"`
	Speed     float64 `json:"speed,omitempty"`
	Phase     string  `json:"phase,omitempty"`
}

// OMLXActivitySnapshot holds sanitized active-request counters and per-request
// prefill telemetry decoded from oMLX's GET /admin/api/activity endpoint.
type OMLXActivitySnapshot struct {
	WaitingRequests      int                `json:"waiting_requests"`
	PrefillingRequests   int                `json:"prefilling_requests"`
	GeneratingRequests   int                `json:"generating_requests"`
	ActiveRequests       int                `json:"active_requests"`
	OldestActiveSeconds  float64            `json:"oldest_active_seconds"`
	CompletedRequests    uint64             `json:"completed_requests"`
	TotalGeneratedTokens uint64             `json:"total_generated_tokens"`
	ModelMemoryUsed      uint64             `json:"model_memory_used,omitempty"`
	ModelMemoryMax       uint64             `json:"model_memory_max,omitempty"`
	MemorySoftBytes      uint64             `json:"memory_soft_bytes,omitempty"`
	MemoryHardBytes      uint64             `json:"memory_hard_bytes,omitempty"`
	MemoryPressureLevel  string             `json:"memory_pressure_level,omitempty"`
	PrefillEntries       []OMLXPrefillEntry `json:"prefill_entries,omitempty"`
	ObservedAt           time.Time          `json:"observed_at"`
}

// FindPrefill returns the sanitized per-request prefill entry matching
// requestID, or (zero, false) when absent.
func (s OMLXActivitySnapshot) FindPrefill(requestID string) (OMLXPrefillEntry, bool) {
	target := strings.TrimSpace(requestID)
	if target == "" {
		return OMLXPrefillEntry{}, false
	}
	for _, entry := range s.PrefillEntries {
		if entry.RequestID == target {
			return entry, true
		}
	}
	return OMLXPrefillEntry{}, false
}

// OMLXHealthAssessment is the result of a two-level health evaluation combining
// GET /health with secondary GET /admin/api/activity stall detection.
type OMLXHealthAssessment struct {
	Healthy          bool                  `json:"healthy"`
	HealthEndpointOK bool                  `json:"health_endpoint_ok"`
	ActivityChecked  bool                  `json:"activity_checked"`
	Stalled          bool                  `json:"stalled"`
	StallDuration    time.Duration         `json:"stall_duration"`
	Reason           string                `json:"reason"`
	Activity         *OMLXActivitySnapshot `json:"activity,omitempty"`
	Stats            *OMLXStatsSnapshot    `json:"stats,omitempty"`
	ObservedAt       time.Time             `json:"observed_at"`
}

// OMLXTelemetryOptions configures an OMLXTelemetryClient.
type OMLXTelemetryOptions struct {
	BaseURL      string
	APIKey       string
	HTTPClient   *http.Client
	Timeout      time.Duration
	StallTimeout time.Duration
	Now          func() time.Time
}

// OMLXStallDetector tracks consecutive /admin/api/activity polls to detect
// wedged inference loops where /health still returns HTTP 200.
type OMLXStallDetector struct {
	mu                    sync.Mutex
	stallTimeout          time.Duration
	activeSince           time.Time
	lastCompletedRequests uint64
	lastGeneratedTokens   uint64
	hasProgressWatermark  bool
}

// NewOMLXStallDetector returns a detector that flags an inference loop as
// stalled once active requests make no progress for stallTimeout.
func NewOMLXStallDetector(stallTimeout time.Duration) *OMLXStallDetector {
	if stallTimeout <= 0 {
		stallTimeout = defaultOMLXStallTimeout
	}
	return &OMLXStallDetector{stallTimeout: stallTimeout}
}

// Observe updates stall tracking with a fresh activity sample and reports
// whether the engine appears stalled along with the observed stall duration.
func (d *OMLXStallDetector) Observe(activity OMLXActivitySnapshot, now time.Time) (stalled bool, duration time.Duration) {
	if d == nil {
		return false, 0
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	d.mu.Lock()
	defer d.mu.Unlock()

	if activity.ActiveRequests <= 0 {
		d.activeSince = time.Time{}
		d.hasProgressWatermark = false
		return false, 0
	}

	// If oMLX reports the oldest in-flight request duration directly, honor it
	// immediately when it exceeds the stall threshold and progress has not moved.
	reportedDuration := time.Duration(activity.OldestActiveSeconds * float64(time.Second))
	if !d.hasProgressWatermark {
		d.activeSince = now
		d.lastCompletedRequests = activity.CompletedRequests
		d.lastGeneratedTokens = activity.TotalGeneratedTokens
		d.hasProgressWatermark = true
		if reportedDuration >= d.stallTimeout {
			return true, reportedDuration
		}
		return false, reportedDuration
	}

	progressed := activity.CompletedRequests > d.lastCompletedRequests ||
		activity.TotalGeneratedTokens > d.lastGeneratedTokens
	if progressed {
		d.activeSince = now
		d.lastCompletedRequests = activity.CompletedRequests
		d.lastGeneratedTokens = activity.TotalGeneratedTokens
		return false, 0
	}

	elapsed := now.Sub(d.activeSince)
	if elapsed < 0 {
		elapsed = 0
	}
	if reportedDuration > elapsed {
		elapsed = reportedDuration
	}
	return elapsed >= d.stallTimeout, elapsed
}

// Reset clears accumulated stall state.
func (d *OMLXStallDetector) Reset() {
	if d == nil {
		return
	}
	d.mu.Lock()
	d.activeSince = time.Time{}
	d.hasProgressWatermark = false
	d.lastCompletedRequests = 0
	d.lastGeneratedTokens = 0
	d.mu.Unlock()
}

// OMLXTelemetryClient reads sanitized health, activity, and stats telemetry
// from a loopback oMLX instance without exposing raw admin payloads or keys.
type OMLXTelemetryClient struct {
	baseURL  string
	apiKey   string
	client   *http.Client
	timeout  time.Duration
	now      func() time.Time
	detector *OMLXStallDetector
}

var errOMLXAdminNotSupported = errors.New("omlx admin endpoint not supported")

// NewOMLXTelemetryClient constructs a loopback-only oMLX telemetry client.
func NewOMLXTelemetryClient(opts OMLXTelemetryOptions) (*OMLXTelemetryClient, error) {
	normalized := validatedLoopbackURL(opts.BaseURL)
	if normalized == "" {
		return nil, errors.New("omlx telemetry requires a loopback HTTP URL with an explicit port")
	}
	normalized = strings.TrimSuffix(normalized, "/v1")
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = defaultOMLXTelemetryTimeout
	}
	httpClient := wrapDirectLoopbackHTTPClient(opts.HTTPClient, timeout)
	nowFunc := opts.Now
	if nowFunc == nil {
		nowFunc = time.Now
	}
	return &OMLXTelemetryClient{
		baseURL:  normalized,
		apiKey:   strings.TrimSpace(opts.APIKey),
		client:   httpClient,
		timeout:  timeout,
		now:      nowFunc,
		detector: NewOMLXStallDetector(opts.StallTimeout),
	}, nil
}

// BaseURL returns the normalized loopback root URL without trailing slash or /v1.
func (c *OMLXTelemetryClient) BaseURL() string {
	if c == nil {
		return ""
	}
	return c.baseURL
}

// FetchStatus retrieves and sanitizes GET /api/status from oMLX, which carries
// custom_kernels, ane_prefill, models_loaded, and aggregate TPS/cache metrics.
// Note: when oMLX v0.8.5 is launched with --api-key, /api/status also requires
// Authorization: Bearer <key> (attached automatically by getLoopback); callers
// tolerate HTTP 401 cleanly when unauthenticated.
func (c *OMLXTelemetryClient) FetchStatus(ctx context.Context) (OMLXStatsSnapshot, error) {
	if c == nil {
		return OMLXStatsSnapshot{}, errors.New("omlx telemetry client is nil")
	}
	body, statusCode, err := c.getLoopback(ctx, c.baseURL+"/api/status")
	if err != nil {
		return OMLXStatsSnapshot{}, err
	}
	if statusCode == http.StatusNotFound || statusCode == http.StatusNotImplemented {
		return OMLXStatsSnapshot{}, errOMLXAdminNotSupported
	}
	if statusCode != http.StatusOK {
		return OMLXStatsSnapshot{}, fmt.Errorf("omlx status request returned HTTP %d", statusCode)
	}
	return decodeOMLXStats(body, c.now().UTC())
}

// FetchStats retrieves and sanitizes GET /admin/api/stats from oMLX, falling
// back to GET /api/status when admin auth is unavailable (CD-01) and enriching
// custom_kernels / ane_prefill from GET /api/status when absent in /admin/api/stats (CD-04).
func (c *OMLXTelemetryClient) FetchStats(ctx context.Context) (OMLXStatsSnapshot, error) {
	if c == nil {
		return OMLXStatsSnapshot{}, errors.New("omlx telemetry client is nil")
	}
	body, statusCode, err := c.getLoopback(ctx, c.baseURL+"/admin/api/stats")
	if err != nil {
		return OMLXStatsSnapshot{}, err
	}
	if statusCode == http.StatusUnauthorized || statusCode == http.StatusForbidden ||
		statusCode == http.StatusNotFound || statusCode == http.StatusNotImplemented {
		if statusSnap, statusErr := c.FetchStatus(ctx); statusErr == nil {
			return statusSnap, nil
		}
		if statusCode == http.StatusNotFound || statusCode == http.StatusNotImplemented {
			return OMLXStatsSnapshot{}, errOMLXAdminNotSupported
		}
		return OMLXStatsSnapshot{}, fmt.Errorf("omlx stats request returned HTTP %d", statusCode)
	}
	if statusCode != http.StatusOK {
		return OMLXStatsSnapshot{}, fmt.Errorf("omlx stats request returned HTTP %d", statusCode)
	}
	snap, err := decodeOMLXStats(body, c.now().UTC())
	if err != nil {
		return OMLXStatsSnapshot{}, err
	}
	if snap.NativeKernelActive == nil || snap.ANEPrefillAvailable == nil || snap.CustomKernelsTotal == 0 {
		if statusSnap, statusErr := c.FetchStatus(ctx); statusErr == nil {
			mergeOMLXStatusIntoStats(&snap, statusSnap)
		}
	}
	return snap, nil
}

func mergeOMLXStatusIntoStats(dst *OMLXStatsSnapshot, statusSnap OMLXStatsSnapshot) {
	if dst == nil {
		return
	}
	if dst.NativeKernelActive == nil && statusSnap.NativeKernelActive != nil {
		v := *statusSnap.NativeKernelActive
		dst.NativeKernelActive = &v
	}
	if dst.CustomKernelsTotal == 0 && statusSnap.CustomKernelsTotal > 0 {
		dst.CustomKernelsAvailable = statusSnap.CustomKernelsAvailable
		dst.CustomKernelsTotal = statusSnap.CustomKernelsTotal
	}
	if dst.ANEPrefillAvailable == nil && statusSnap.ANEPrefillAvailable != nil {
		v := *statusSnap.ANEPrefillAvailable
		dst.ANEPrefillAvailable = &v
	}
	if dst.ANEPrefillEnabled == nil && statusSnap.ANEPrefillEnabled != nil {
		v := *statusSnap.ANEPrefillEnabled
		dst.ANEPrefillEnabled = &v
	}
	if dst.NativeINT8NAXSupported == nil && statusSnap.NativeINT8NAXSupported != nil {
		v := *statusSnap.NativeINT8NAXSupported
		dst.NativeINT8NAXSupported = &v
	}
	if dst.Version == "" && statusSnap.Version != "" {
		dst.Version = statusSnap.Version
	}
	if dst.LoadedModelCount == 0 && statusSnap.LoadedModelCount > 0 {
		dst.LoadedModelCount = statusSnap.LoadedModelCount
	}
	if dst.CacheEfficiency == 0 && statusSnap.CacheEfficiency > 0 {
		dst.CacheEfficiency = statusSnap.CacheEfficiency
	}
	if dst.AvgPrefillTPS == 0 && statusSnap.AvgPrefillTPS > 0 {
		dst.AvgPrefillTPS = statusSnap.AvgPrefillTPS
	}
	if dst.AvgGenerationTPS == 0 && statusSnap.AvgGenerationTPS > 0 {
		dst.AvgGenerationTPS = statusSnap.AvgGenerationTPS
	}
	if dst.HotCacheUsedBytes == 0 && statusSnap.HotCacheUsedBytes > 0 {
		dst.HotCacheUsedBytes = statusSnap.HotCacheUsedBytes
	}
	if dst.HotCacheMaxBytes == 0 && statusSnap.HotCacheMaxBytes > 0 {
		dst.HotCacheMaxBytes = statusSnap.HotCacheMaxBytes
	}
	if dst.PagedSSDCacheUsedBytes == 0 && statusSnap.PagedSSDCacheUsedBytes > 0 {
		dst.PagedSSDCacheUsedBytes = statusSnap.PagedSSDCacheUsedBytes
	}
	if dst.PagedSSDCacheMaxBytes == 0 && statusSnap.PagedSSDCacheMaxBytes > 0 {
		dst.PagedSSDCacheMaxBytes = statusSnap.PagedSSDCacheMaxBytes
	}
	if dst.MemoryGuardMode == "" && statusSnap.MemoryGuardMode != "" {
		dst.MemoryGuardMode = statusSnap.MemoryGuardMode
	}
	if dst.MemoryGuardGB == 0 && statusSnap.MemoryGuardGB > 0 {
		dst.MemoryGuardGB = statusSnap.MemoryGuardGB
	}
}

// FetchActivity retrieves and sanitizes GET /admin/api/activity from oMLX.
func (c *OMLXTelemetryClient) FetchActivity(ctx context.Context) (OMLXActivitySnapshot, error) {
	if c == nil {
		return OMLXActivitySnapshot{}, errors.New("omlx telemetry client is nil")
	}
	body, statusCode, err := c.getLoopback(ctx, c.baseURL+"/admin/api/activity")
	if err != nil {
		return OMLXActivitySnapshot{}, err
	}
	if statusCode == http.StatusNotFound || statusCode == http.StatusNotImplemented {
		return OMLXActivitySnapshot{}, errOMLXAdminNotSupported
	}
	if statusCode != http.StatusOK {
		return OMLXActivitySnapshot{}, &omlxHTTPStatusError{op: "activity request", statusCode: statusCode}
	}
	return decodeOMLXActivity(body, c.now().UTC())
}

// IsOMLXAdminPermanentError reports whether err indicates an unsupported or
// unauthorized oMLX admin endpoint (HTTP 401/403/404/405/501) so polling loops
// stop cleanly without log or network spam on older or external instances.
func IsOMLXAdminPermanentError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, errOMLXAdminNotSupported) {
		return true
	}
	var statusErr *omlxHTTPStatusError
	if !errors.As(err, &statusErr) {
		return false
	}
	switch statusErr.statusCode {
	case http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusNotImplemented:
		return true
	default:
		return false
	}
}

// AssessHealth runs a two-level health probe: GET /health followed by secondary
// stall detection via GET /admin/api/activity. If /admin/api/activity is absent
// (HTTP 404/501), /health 200 remains authoritative; if activity indicates a
// stalled inference loop, AssessHealth reports Healthy=false and Stalled=true.
func (c *OMLXTelemetryClient) AssessHealth(ctx context.Context) OMLXHealthAssessment {
	now := time.Now().UTC()
	if c != nil && c.now != nil {
		now = c.now().UTC()
	}
	if c == nil {
		return OMLXHealthAssessment{
			Healthy:    false,
			Reason:     OMLXHealthReasonInvalidEndpoint,
			ObservedAt: now,
		}
	}
	_, statusCode, err := c.getLoopback(ctx, c.baseURL+"/health")
	if err != nil {
		c.detector.Reset()
		return OMLXHealthAssessment{
			Healthy:    false,
			Reason:     OMLXHealthReasonUnreachable,
			ObservedAt: now,
		}
	}
	if statusCode != http.StatusOK {
		c.detector.Reset()
		return OMLXHealthAssessment{
			Healthy:    false,
			Reason:     OMLXHealthReasonHTTPError,
			ObservedAt: now,
		}
	}

	assessment := OMLXHealthAssessment{
		Healthy:          true,
		HealthEndpointOK: true,
		Reason:           OMLXHealthReasonOK,
		ObservedAt:       now,
	}

	activity, actErr := c.FetchActivity(ctx)
	if actErr == nil {
		assessment.ActivityChecked = true
		assessment.Activity = &activity
		stalled, stallDur := c.detector.Observe(activity, now)
		if stalled {
			assessment.Healthy = false
			assessment.Stalled = true
			assessment.StallDuration = stallDur
			assessment.Reason = OMLXHealthReasonActivityStalled
		}
	}
	return assessment
}

// ResetStallDetector clears the internal stall watermark.
func (c *OMLXTelemetryClient) ResetStallDetector() {
	if c != nil && c.detector != nil {
		c.detector.Reset()
	}
}

func (c *OMLXTelemetryClient) getLoopback(ctx context.Context, rawURL string) ([]byte, int, error) {
	if validatedLoopbackURL(rawURL) == "" {
		return nil, 0, errors.New("refusing non-loopback omlx telemetry request")
	}
	reqCtx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, 0, errors.New("failed to construct omlx telemetry request")
	}
	if c.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.apiKey)
	}
	ApplyOMLXCacheStoreOffHeader(req.Header)
	resp, err := c.client.Do(req)
	if err != nil {
		// Never wrap raw transport error strings that might echo credentials or headers.
		return nil, 0, errors.New("omlx telemetry endpoint unreachable")
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxOMLXAdminResponseBytes+1))
	if err != nil {
		return nil, resp.StatusCode, errors.New("failed reading omlx telemetry response")
	}
	if len(body) > maxOMLXAdminResponseBytes {
		return nil, resp.StatusCode, errors.New("omlx telemetry response exceeded size cap")
	}
	return body, resp.StatusCode, nil
}

func decodeOMLXStats(body []byte, now time.Time) (OMLXStatsSnapshot, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return OMLXStatsSnapshot{}, errors.New("invalid omlx stats payload")
	}
	var raw struct {
		Version             string          `json:"version"`
		CacheEfficiency     *float64        `json:"cache_efficiency"`
		CacheHitRatio       *float64        `json:"cache_hit_ratio"`
		AvgPrefillTPS       *float64        `json:"avg_prefill_tps"`
		AvgGenerationTPS    *float64        `json:"avg_generation_tps"`
		PreflightRejections *float64        `json:"preflight_rejections"`
		LoadedModels        json.RawMessage `json:"loaded_models"`
		LoadedModelCount    *int            `json:"loaded_model_count"`
		ModelsLoaded        *int            `json:"models_loaded"`
		ActiveModels        *struct {
			Models []json.RawMessage `json:"models"`
		} `json:"active_models"`
		NativeKernelStatus *struct {
			Available *bool `json:"available"`
			Enabled   *bool `json:"enabled"`
		} `json:"native_kernel_status"`
		CustomKernels map[string]struct {
			Available *bool `json:"available"`
		} `json:"custom_kernels"`
		ANEPrefill *struct {
			PatchAvailable *bool `json:"patch_available"`
			Enabled        *bool `json:"enabled"`
		} `json:"ane_prefill"`
		Qwen35ANEPrefillEnabled *bool `json:"qwen35_ane_prefill_enabled"`
		NAXSupported            *bool `json:"nax_supported"`
		INT8NAXSupported        *bool `json:"int8_nax_supported"`
		NativeINT8Supported     *bool `json:"native_int8_supported"`
		A8PrefillSupported      *bool `json:"a8_prefill_supported"`
		INT8NAX                 *bool `json:"int8_nax"`
		Hardware                *struct {
			NAX                 *bool `json:"nax"`
			NAXSupported        *bool `json:"nax_supported"`
			INT8NAX             *bool `json:"int8_nax"`
			INT8NAXSupported    *bool `json:"int8_nax_supported"`
			NativeINT8          *bool `json:"native_int8"`
			NativeINT8Supported *bool `json:"native_int8_supported"`
			A8PrefillSupported  *bool `json:"a8_prefill_supported"`
		} `json:"hardware"`
		Capabilities *struct {
			NAX                 *bool `json:"nax"`
			NAXSupported        *bool `json:"nax_supported"`
			INT8NAX             *bool `json:"int8_nax"`
			INT8NAXSupported    *bool `json:"int8_nax_supported"`
			NativeINT8          *bool `json:"native_int8"`
			NativeINT8Supported *bool `json:"native_int8_supported"`
			A8PrefillSupported  *bool `json:"a8_prefill_supported"`
		} `json:"capabilities"`
		Metal *struct {
			NAX                 *bool `json:"nax"`
			NAXSupported        *bool `json:"nax_supported"`
			INT8NAX             *bool `json:"int8_nax"`
			INT8NAXSupported    *bool `json:"int8_nax_supported"`
			NativeINT8          *bool `json:"native_int8"`
			NativeINT8Supported *bool `json:"native_int8_supported"`
			A8PrefillSupported  *bool `json:"a8_prefill_supported"`
		} `json:"metal"`
		HotCacheUsedBytes      json.RawMessage `json:"hot_cache_used_bytes"`
		HotCacheUsed           json.RawMessage `json:"hot_cache_used"`
		HotCacheSize           json.RawMessage `json:"hot_cache_size"`
		HotCacheMaxBytes       json.RawMessage `json:"hot_cache_max_bytes"`
		HotCacheMaxSize        json.RawMessage `json:"hot_cache_max_size"`
		PagedSSDCacheUsedBytes json.RawMessage `json:"paged_ssd_cache_used_bytes"`
		PagedSSDCacheUsed      json.RawMessage `json:"paged_ssd_cache_used"`
		SSDCacheUsedBytes      json.RawMessage `json:"ssd_cache_used_bytes"`
		PagedSSDCacheMaxBytes  json.RawMessage `json:"paged_ssd_cache_max_bytes"`
		PagedSSDCacheMaxSize   json.RawMessage `json:"paged_ssd_cache_max_size"`
		SSDCacheMaxBytes       json.RawMessage `json:"ssd_cache_max_bytes"`
		MemoryGuardMode        string          `json:"memory_guard_mode"`
		MemoryGuardGB          *int            `json:"memory_guard_gb"`
		Cache                  *struct {
			HotUsedBytes      json.RawMessage `json:"hot_used_bytes"`
			HotMaxBytes       json.RawMessage `json:"hot_max_bytes"`
			HotCacheUsedBytes json.RawMessage `json:"hot_cache_used_bytes"`
			HotCacheMaxSize   json.RawMessage `json:"hot_cache_max_size"`
			SSDUsedBytes      json.RawMessage `json:"ssd_used_bytes"`
			SSDMaxBytes       json.RawMessage `json:"ssd_max_bytes"`
			PagedSSDUsedBytes json.RawMessage `json:"paged_ssd_cache_used_bytes"`
			PagedSSDMaxSize   json.RawMessage `json:"paged_ssd_cache_max_size"`
		} `json:"cache"`
	}
	if err := json.Unmarshal(trimmed, &raw); err != nil {
		return OMLXStatsSnapshot{}, errors.New("invalid omlx stats payload")
	}
	snap := OMLXStatsSnapshot{
		Version:    clip(strings.TrimSpace(raw.Version), 64),
		ObservedAt: now,
	}
	if raw.CacheEfficiency != nil {
		snap.CacheEfficiency = clampUnitFloat(*raw.CacheEfficiency)
	} else if raw.CacheHitRatio != nil {
		snap.CacheEfficiency = clampUnitFloat(*raw.CacheHitRatio)
	}
	if raw.AvgPrefillTPS != nil {
		snap.AvgPrefillTPS = sanitizeNonNegativeFloat(*raw.AvgPrefillTPS)
	}
	if raw.AvgGenerationTPS != nil {
		snap.AvgGenerationTPS = sanitizeNonNegativeFloat(*raw.AvgGenerationTPS)
	}
	if raw.PreflightRejections != nil && !math.IsNaN(*raw.PreflightRejections) && !math.IsInf(*raw.PreflightRejections, 0) && *raw.PreflightRejections > 0 {
		snap.PreflightRejections = uint64(*raw.PreflightRejections)
	}
	if raw.LoadedModelCount != nil && *raw.LoadedModelCount >= 0 {
		snap.LoadedModelCount = *raw.LoadedModelCount
	} else if raw.ModelsLoaded != nil && *raw.ModelsLoaded >= 0 {
		snap.LoadedModelCount = *raw.ModelsLoaded
	} else if len(bytes.TrimSpace(raw.LoadedModels)) > 0 {
		var loadedInt int
		if err := json.Unmarshal(raw.LoadedModels, &loadedInt); err == nil && loadedInt >= 0 {
			snap.LoadedModelCount = loadedInt
		} else {
			var loadedList []json.RawMessage
			if err := json.Unmarshal(raw.LoadedModels, &loadedList); err == nil {
				snap.LoadedModelCount = len(loadedList)
			}
		}
	}
	if snap.LoadedModelCount == 0 && raw.ActiveModels != nil && len(raw.ActiveModels.Models) > 0 {
		snap.LoadedModelCount = len(raw.ActiveModels.Models)
	}
	if raw.NativeKernelStatus != nil {
		if raw.NativeKernelStatus.Enabled != nil {
			v := *raw.NativeKernelStatus.Enabled
			snap.NativeKernelActive = &v
		} else if raw.NativeKernelStatus.Available != nil {
			v := *raw.NativeKernelStatus.Available
			snap.NativeKernelActive = &v
		}
	}
	if len(raw.CustomKernels) > 0 {
		total := len(raw.CustomKernels)
		avail := 0
		for name, k := range raw.CustomKernels {
			if k.Available != nil && *k.Available {
				avail++
			}
			if k.Available != nil && isOMLXINT8NAXKernelKey(name) {
				v := *k.Available
				if snap.NativeINT8NAXSupported == nil || v {
					snap.NativeINT8NAXSupported = &v
				}
			}
		}
		snap.CustomKernelsTotal = total
		snap.CustomKernelsAvailable = avail
		if snap.NativeKernelActive == nil {
			v := avail > 0
			snap.NativeKernelActive = &v
		}
	}
	if raw.ANEPrefill != nil {
		if raw.ANEPrefill.PatchAvailable != nil {
			v := *raw.ANEPrefill.PatchAvailable
			snap.ANEPrefillAvailable = &v
		}
		if raw.ANEPrefill.Enabled != nil {
			v := *raw.ANEPrefill.Enabled
			snap.ANEPrefillEnabled = &v
		}
	}
	if raw.Qwen35ANEPrefillEnabled != nil {
		v := *raw.Qwen35ANEPrefillEnabled
		snap.ANEPrefillEnabled = &v
	}
	for _, flag := range []*bool{
		raw.NAXSupported,
		raw.INT8NAXSupported,
		raw.NativeINT8Supported,
		raw.A8PrefillSupported,
		raw.INT8NAX,
	} {
		if flag != nil {
			v := *flag
			if snap.NativeINT8NAXSupported == nil || v {
				snap.NativeINT8NAXSupported = &v
			}
		}
	}
	for _, group := range []struct {
		nax, naxSup, int8NAX, int8NAXSup, nativeINT8, nativeINT8Sup, a8Sup *bool
	}{
		func() (out struct{ nax, naxSup, int8NAX, int8NAXSup, nativeINT8, nativeINT8Sup, a8Sup *bool }) {
			if raw.Hardware != nil {
				out.nax = raw.Hardware.NAX
				out.naxSup = raw.Hardware.NAXSupported
				out.int8NAX = raw.Hardware.INT8NAX
				out.int8NAXSup = raw.Hardware.INT8NAXSupported
				out.nativeINT8 = raw.Hardware.NativeINT8
				out.nativeINT8Sup = raw.Hardware.NativeINT8Supported
				out.a8Sup = raw.Hardware.A8PrefillSupported
			}
			return out
		}(),
		func() (out struct{ nax, naxSup, int8NAX, int8NAXSup, nativeINT8, nativeINT8Sup, a8Sup *bool }) {
			if raw.Capabilities != nil {
				out.nax = raw.Capabilities.NAX
				out.naxSup = raw.Capabilities.NAXSupported
				out.int8NAX = raw.Capabilities.INT8NAX
				out.int8NAXSup = raw.Capabilities.INT8NAXSupported
				out.nativeINT8 = raw.Capabilities.NativeINT8
				out.nativeINT8Sup = raw.Capabilities.NativeINT8Supported
				out.a8Sup = raw.Capabilities.A8PrefillSupported
			}
			return out
		}(),
		func() (out struct{ nax, naxSup, int8NAX, int8NAXSup, nativeINT8, nativeINT8Sup, a8Sup *bool }) {
			if raw.Metal != nil {
				out.nax = raw.Metal.NAX
				out.naxSup = raw.Metal.NAXSupported
				out.int8NAX = raw.Metal.INT8NAX
				out.int8NAXSup = raw.Metal.INT8NAXSupported
				out.nativeINT8 = raw.Metal.NativeINT8
				out.nativeINT8Sup = raw.Metal.NativeINT8Supported
				out.a8Sup = raw.Metal.A8PrefillSupported
			}
			return out
		}(),
	} {
		for _, flag := range []*bool{group.nax, group.naxSup, group.int8NAX, group.int8NAXSup, group.nativeINT8, group.nativeINT8Sup, group.a8Sup} {
			if flag != nil {
				v := *flag
				if snap.NativeINT8NAXSupported == nil || v {
					snap.NativeINT8NAXSupported = &v
				}
			}
		}
	}
	snap.HotCacheUsedBytes = firstOMLXByteSize(raw.HotCacheUsedBytes, raw.HotCacheUsed, raw.HotCacheSize)
	snap.HotCacheMaxBytes = firstOMLXByteSize(raw.HotCacheMaxBytes, raw.HotCacheMaxSize)
	snap.PagedSSDCacheUsedBytes = firstOMLXByteSize(raw.PagedSSDCacheUsedBytes, raw.PagedSSDCacheUsed, raw.SSDCacheUsedBytes)
	snap.PagedSSDCacheMaxBytes = firstOMLXByteSize(raw.PagedSSDCacheMaxBytes, raw.PagedSSDCacheMaxSize, raw.SSDCacheMaxBytes)
	if raw.Cache != nil {
		if snap.HotCacheUsedBytes == 0 {
			snap.HotCacheUsedBytes = firstOMLXByteSize(raw.Cache.HotCacheUsedBytes, raw.Cache.HotUsedBytes)
		}
		if snap.HotCacheMaxBytes == 0 {
			snap.HotCacheMaxBytes = firstOMLXByteSize(raw.Cache.HotMaxBytes, raw.Cache.HotCacheMaxSize)
		}
		if snap.PagedSSDCacheUsedBytes == 0 {
			snap.PagedSSDCacheUsedBytes = firstOMLXByteSize(raw.Cache.PagedSSDUsedBytes, raw.Cache.SSDUsedBytes)
		}
		if snap.PagedSSDCacheMaxBytes == 0 {
			snap.PagedSSDCacheMaxBytes = firstOMLXByteSize(raw.Cache.SSDMaxBytes, raw.Cache.PagedSSDMaxSize)
		}
	}
	if mode := strings.ToLower(strings.TrimSpace(raw.MemoryGuardMode)); mode != "" {
		snap.MemoryGuardMode = clip(mode, 32)
	}
	if raw.MemoryGuardGB != nil && *raw.MemoryGuardGB > 0 {
		snap.MemoryGuardGB = *raw.MemoryGuardGB
	}
	return snap, nil
}

// ParseByteSizeString parses compact human byte strings such as "1GB", "512MB",
// "32GiB", or raw decimal byte strings into unsigned byte counts.
func ParseByteSizeString(raw string) uint64 {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0
	}
	if n, err := strconv.ParseUint(s, 10, 64); err == nil {
		return n
	}
	upper := strings.ToUpper(s)
	suffixes := []struct {
		suffix string
		mult   float64
	}{
		{"TIB", float64(uint64(1) << 40)},
		{"TB", float64(uint64(1) << 40)},
		{"GIB", float64(uint64(1) << 30)},
		{"GB", float64(uint64(1) << 30)},
		{"MIB", float64(uint64(1) << 20)},
		{"MB", float64(uint64(1) << 20)},
		{"KIB", float64(uint64(1) << 10)},
		{"KB", float64(uint64(1) << 10)},
		{"B", 1},
	}
	for _, item := range suffixes {
		if strings.HasSuffix(upper, item.suffix) {
			numPart := strings.TrimSpace(upper[:len(upper)-len(item.suffix)])
			v, err := strconv.ParseFloat(numPart, 64)
			if err != nil || math.IsNaN(v) || math.IsInf(v, 0) || v <= 0 {
				return 0
			}
			scaled := v * item.mult
			if scaled >= float64(math.MaxUint64) {
				return math.MaxUint64
			}
			return uint64(math.Round(scaled))
		}
	}
	return 0
}

func firstOMLXByteSize(candidates ...json.RawMessage) uint64 {
	for _, raw := range candidates {
		trimmed := bytes.TrimSpace(raw)
		if len(trimmed) == 0 || string(trimmed) == "null" {
			continue
		}
		var num float64
		if err := json.Unmarshal(trimmed, &num); err == nil {
			if !math.IsNaN(num) && !math.IsInf(num, 0) && num > 0 {
				if num >= float64(math.MaxUint64) {
					return math.MaxUint64
				}
				return uint64(num)
			}
			continue
		}
		var str string
		if err := json.Unmarshal(trimmed, &str); err == nil {
			if parsed := ParseByteSizeString(str); parsed > 0 {
				return parsed
			}
		}
	}
	return 0
}

type omlxActivityInFlightItem struct {
	RequestID              string   `json:"request_id"`
	ElapsedSeconds         *float64 `json:"elapsed_seconds"`
	DurationS              *float64 `json:"duration_s"`
	LastActivityAgeSeconds *float64 `json:"last_activity_age_seconds"`
	GeneratedTokens        *float64 `json:"generated_tokens"`
	Processed              *float64 `json:"processed"`
	ProcessedTokens        *float64 `json:"processed_tokens"`
	Total                  *float64 `json:"total"`
	TotalTokens            *float64 `json:"total_tokens"`
	Speed                  *float64 `json:"speed"`
	TokensPerSecond        *float64 `json:"tokens_per_second"`
	Phase                  string   `json:"phase"`
}

func isOMLXINT8NAXKernelKey(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	if lower == "" {
		return false
	}
	return lower == "nax" ||
		strings.Contains(lower, "int8_nax") ||
		strings.Contains(lower, "nax_int8") ||
		strings.Contains(lower, "a8_prefill") ||
		strings.Contains(lower, "int8_prefill") ||
		strings.Contains(lower, "native_int8")
}

func sanitizeOMLXPrefillEntry(modelID string, item omlxActivityInFlightItem) (OMLXPrefillEntry, bool) {
	reqID := strings.TrimSpace(item.RequestID)
	if !isValidOMLXRequestID(reqID) {
		return OMLXPrefillEntry{}, false
	}
	rawTotal := item.Total
	if rawTotal == nil {
		rawTotal = item.TotalTokens
	}
	rawProcessed := item.Processed
	if rawProcessed == nil {
		rawProcessed = item.ProcessedTokens
	}
	if rawTotal == nil || rawProcessed == nil {
		return OMLXPrefillEntry{}, false
	}
	totalVal := *rawTotal
	procVal := *rawProcessed
	if math.IsNaN(totalVal) || math.IsInf(totalVal, 0) || totalVal <= 0 || totalVal > float64(maxOMLXActivityTokenCount) {
		return OMLXPrefillEntry{}, false
	}
	if math.IsNaN(procVal) || math.IsInf(procVal, 0) || procVal < 0 || procVal > float64(maxOMLXActivityTokenCount) {
		return OMLXPrefillEntry{}, false
	}
	total := int64(totalVal)
	processed := int64(procVal)
	if total <= 0 {
		return OMLXPrefillEntry{}, false
	}
	if processed > total {
		processed = total
	}
	var speed float64
	if item.Speed != nil {
		speed = sanitizeNonNegativeFloat(*item.Speed)
	} else if item.TokensPerSecond != nil {
		speed = sanitizeNonNegativeFloat(*item.TokensPerSecond)
	}
	return OMLXPrefillEntry{
		RequestID: reqID,
		ModelID:   clip(strings.TrimSpace(modelID), 256),
		Processed: processed,
		Total:     total,
		Speed:     speed,
		Phase:     clip(strings.ToLower(strings.TrimSpace(item.Phase)), 32),
	}, true
}

func decodeOMLXActivity(body []byte, now time.Time) (OMLXActivitySnapshot, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return OMLXActivitySnapshot{}, errors.New("invalid omlx activity payload")
	}
	var raw struct {
		Waiting              int      `json:"waiting"`
		WaitingRequests      int      `json:"waiting_requests"`
		Prefilling           int      `json:"prefilling"`
		PrefillingRequests   int      `json:"prefilling_requests"`
		Generating           int      `json:"generating"`
		GeneratingRequests   int      `json:"generating_requests"`
		ActiveRequests       int      `json:"active_requests"`
		OldestActiveSeconds  *float64 `json:"oldest_active_seconds"`
		CompletedRequests    *float64 `json:"completed_requests"`
		TotalGeneratedTokens *float64 `json:"total_generated_tokens"`
		Requests             []struct {
			State                  string   `json:"state"`
			Status                 string   `json:"status"`
			ElapsedSeconds         *float64 `json:"elapsed_seconds"`
			DurationS              *float64 `json:"duration_s"`
			LastActivityAgeSeconds *float64 `json:"last_activity_age_seconds"`
			Tokens                 *float64 `json:"generated_tokens"`
		} `json:"requests"`
		ActiveModels *struct {
			Models []struct {
				ID              string                     `json:"id"`
				ActiveRequests  int                        `json:"active_requests"`
				WaitingRequests int                        `json:"waiting_requests"`
				Waiting         []omlxActivityInFlightItem `json:"waiting"`
				Prefilling      []omlxActivityInFlightItem `json:"prefilling"`
				Generating      []omlxActivityInFlightItem `json:"generating"`
			} `json:"models"`
			ModelMemoryUsed      *float64 `json:"model_memory_used"`
			ModelMemoryMax       *float64 `json:"model_memory_max"`
			TotalActiveRequests  int      `json:"total_active_requests"`
			TotalWaitingRequests int      `json:"total_waiting_requests"`
			MemoryPressure       *struct {
				CurrentBytes  *float64 `json:"current_bytes"`
				SoftBytes     *float64 `json:"soft_bytes"`
				HardBytes     *float64 `json:"hard_bytes"`
				PressureLevel string   `json:"pressure_level"`
			} `json:"memory_pressure"`
		} `json:"active_models"`
	}
	if err := json.Unmarshal(trimmed, &raw); err != nil {
		return OMLXActivitySnapshot{}, errors.New("invalid omlx activity payload")
	}

	snap := OMLXActivitySnapshot{
		WaitingRequests:    max(raw.Waiting, raw.WaitingRequests, 0),
		PrefillingRequests: max(raw.Prefilling, raw.PrefillingRequests, 0),
		GeneratingRequests: max(raw.Generating, raw.GeneratingRequests, 0),
		ObservedAt:         now,
	}
	if raw.OldestActiveSeconds != nil {
		snap.OldestActiveSeconds = sanitizeNonNegativeFloat(*raw.OldestActiveSeconds)
	}
	if raw.CompletedRequests != nil && !math.IsNaN(*raw.CompletedRequests) && !math.IsInf(*raw.CompletedRequests, 0) && *raw.CompletedRequests > 0 {
		snap.CompletedRequests = uint64(*raw.CompletedRequests)
	}
	if raw.TotalGeneratedTokens != nil && !math.IsNaN(*raw.TotalGeneratedTokens) && !math.IsInf(*raw.TotalGeneratedTokens, 0) && *raw.TotalGeneratedTokens > 0 {
		snap.TotalGeneratedTokens = uint64(*raw.TotalGeneratedTokens)
	}

	var listTokens uint64
	if len(raw.Requests) > 0 {
		listWaiting, listPrefilling, listGenerating := 0, 0, 0
		for _, item := range raw.Requests {
			state := strings.ToLower(strings.TrimSpace(item.State))
			if state == "" {
				state = strings.ToLower(strings.TrimSpace(item.Status))
			}
			switch state {
			case "waiting", "queued", "pending":
				listWaiting++
			case "prefilling", "prefill":
				listPrefilling++
			case "generating", "decoding", "running", "streaming":
				listGenerating++
			}
			if item.LastActivityAgeSeconds != nil {
				v := sanitizeNonNegativeFloat(*item.LastActivityAgeSeconds)
				if v > snap.OldestActiveSeconds {
					snap.OldestActiveSeconds = v
				}
			} else {
				if item.ElapsedSeconds != nil {
					v := sanitizeNonNegativeFloat(*item.ElapsedSeconds)
					if v > snap.OldestActiveSeconds {
						snap.OldestActiveSeconds = v
					}
				}
				if item.DurationS != nil {
					v := sanitizeNonNegativeFloat(*item.DurationS)
					if v > snap.OldestActiveSeconds {
						snap.OldestActiveSeconds = v
					}
				}
			}
			if item.Tokens != nil && !math.IsNaN(*item.Tokens) && !math.IsInf(*item.Tokens, 0) && *item.Tokens > 0 {
				listTokens += uint64(*item.Tokens)
			}
		}
		if snap.WaitingRequests == 0 {
			snap.WaitingRequests = listWaiting
		}
		if snap.PrefillingRequests == 0 {
			snap.PrefillingRequests = listPrefilling
		}
		if snap.GeneratingRequests == 0 {
			snap.GeneratingRequests = listGenerating
		}
		if snap.TotalGeneratedTokens == 0 && listTokens > 0 {
			snap.TotalGeneratedTokens = listTokens
		}
	}

	// Real oMLX v0.8.5 nested schema: {"active_models": {"models": [...], ...}} (CD-03).
	var nestedActive int
	if am := raw.ActiveModels; am != nil {
		var nestedWaiting, nestedPrefilling, nestedGenerating int
		var nestedTokens uint64
		observeAge := func(item omlxActivityInFlightItem) {
			// Prefer exact last_activity_age_seconds when present so a healthy long
			// streaming decode does not false-trigger stall detection while a truly
			// wedged request is caught immediately.
			if item.LastActivityAgeSeconds != nil {
				v := sanitizeNonNegativeFloat(*item.LastActivityAgeSeconds)
				if v > snap.OldestActiveSeconds {
					snap.OldestActiveSeconds = v
				}
			} else if item.ElapsedSeconds != nil {
				v := sanitizeNonNegativeFloat(*item.ElapsedSeconds)
				if v > snap.OldestActiveSeconds {
					snap.OldestActiveSeconds = v
				}
			} else if item.DurationS != nil {
				v := sanitizeNonNegativeFloat(*item.DurationS)
				if v > snap.OldestActiveSeconds {
					snap.OldestActiveSeconds = v
				}
			}
			if item.GeneratedTokens != nil && !math.IsNaN(*item.GeneratedTokens) && !math.IsInf(*item.GeneratedTokens, 0) && *item.GeneratedTokens > 0 {
				nestedTokens += uint64(*item.GeneratedTokens)
			}
		}
		for _, m := range am.Models {
			nestedWaiting += max(m.WaitingRequests, len(m.Waiting))
			nestedPrefilling += len(m.Prefilling)
			nestedGenerating += len(m.Generating)
			modelActive := max(m.ActiveRequests, len(m.Waiting)+len(m.Prefilling)+len(m.Generating))
			nestedActive += modelActive
			for _, item := range m.Waiting {
				observeAge(item)
			}
			for _, item := range m.Prefilling {
				observeAge(item)
				if len(snap.PrefillEntries) < maxOMLXPrefillEntries {
					if entry, ok := sanitizeOMLXPrefillEntry(m.ID, item); ok {
						snap.PrefillEntries = append(snap.PrefillEntries, entry)
					}
				}
			}
			for _, item := range m.Generating {
				observeAge(item)
			}
		}
		if am.TotalWaitingRequests > nestedWaiting {
			nestedWaiting = am.TotalWaitingRequests
		}
		if am.TotalActiveRequests > nestedActive {
			nestedActive = am.TotalActiveRequests
		}
		if snap.WaitingRequests == 0 {
			snap.WaitingRequests = nestedWaiting
		}
		if snap.PrefillingRequests == 0 {
			snap.PrefillingRequests = nestedPrefilling
		}
		if snap.GeneratingRequests == 0 {
			snap.GeneratingRequests = nestedGenerating
		}
		if snap.TotalGeneratedTokens == 0 && nestedTokens > 0 {
			snap.TotalGeneratedTokens = nestedTokens
		}
		if am.ModelMemoryUsed != nil && !math.IsNaN(*am.ModelMemoryUsed) && !math.IsInf(*am.ModelMemoryUsed, 0) && *am.ModelMemoryUsed > 0 {
			snap.ModelMemoryUsed = uint64(*am.ModelMemoryUsed)
		}
		if am.ModelMemoryMax != nil && !math.IsNaN(*am.ModelMemoryMax) && !math.IsInf(*am.ModelMemoryMax, 0) && *am.ModelMemoryMax > 0 {
			snap.ModelMemoryMax = uint64(*am.ModelMemoryMax)
		}
		if am.MemoryPressure != nil {
			if am.MemoryPressure.CurrentBytes != nil && !math.IsNaN(*am.MemoryPressure.CurrentBytes) && !math.IsInf(*am.MemoryPressure.CurrentBytes, 0) && *am.MemoryPressure.CurrentBytes > 0 {
				if uint64(*am.MemoryPressure.CurrentBytes) > snap.ModelMemoryUsed {
					snap.ModelMemoryUsed = uint64(*am.MemoryPressure.CurrentBytes)
				}
			}
			if am.MemoryPressure.SoftBytes != nil && !math.IsNaN(*am.MemoryPressure.SoftBytes) && !math.IsInf(*am.MemoryPressure.SoftBytes, 0) && *am.MemoryPressure.SoftBytes > 0 {
				snap.MemorySoftBytes = uint64(*am.MemoryPressure.SoftBytes)
			}
			if am.MemoryPressure.HardBytes != nil && !math.IsNaN(*am.MemoryPressure.HardBytes) && !math.IsInf(*am.MemoryPressure.HardBytes, 0) && *am.MemoryPressure.HardBytes > 0 {
				snap.MemoryHardBytes = uint64(*am.MemoryPressure.HardBytes)
				if snap.ModelMemoryMax == 0 {
					snap.ModelMemoryMax = snap.MemoryHardBytes
				}
			}
			if level := strings.ToLower(strings.TrimSpace(am.MemoryPressure.PressureLevel)); level != "" {
				snap.MemoryPressureLevel = clip(level, 32)
			}
		}
	}

	sumActive := snap.WaitingRequests + snap.PrefillingRequests + snap.GeneratingRequests
	snap.ActiveRequests = max(raw.ActiveRequests, nestedActive, sumActive, len(raw.Requests), 0)
	return snap, nil
}

func sanitizeNonNegativeFloat(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return 0
	}
	return v
}

func clampUnitFloat(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return 0
	}
	if v > 1 && v <= 100 {
		return v / 100
	}
	if v > 1 {
		return 1
	}
	return v
}

// computeUnifiedMemorySafeRedlineBytes computes the Apple Silicon unified-memory
// safety redline in bytes: 15.5 GiB on 24 GiB Macs (capped by 90% of Metal's
// recommendedMaxWorkingSetSize when lower), matching MemoryArbiter's budget.
func computeUnifiedMemorySafeRedlineBytes(totalBytes, metalWorkingSetBytes uint64) uint64 {
	if totalBytes == 0 {
		return 0
	}
	switch {
	case totalBytes <= UnifiedMemory16GiBThresholdBytes:
		return ComputeUnifiedMemoryBudget(totalBytes, metalWorkingSetBytes).SafeCeiling
	case totalBytes <= UnifiedMemory24GiBThresholdBytes:
		safe := UnifiedMemory24GiBSafeRedlineBytes
		if metalWorkingSetBytes > 0 {
			metalBound := (metalWorkingSetBytes * 90) / 100
			if metalBound > 0 && metalBound < safe {
				safe = metalBound
			}
		}
		return safe
	default:
		return ComputeUnifiedMemoryBudget(totalBytes, metalWorkingSetBytes).SafeCeiling
	}
}

func dialDirectLoopbackWithTimeout(timeout time.Duration) func(ctx context.Context, network, address string) (net.Conn, error) {
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	dialer := &net.Dialer{Timeout: timeout}
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, fmt.Errorf("invalid loopback dial target %q: %w", address, err)
		}
		if !isLoopbackHost(host) {
			return nil, fmt.Errorf("refusing non-loopback dial target %q", host)
		}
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
}

func newDirectLoopbackHTTPClient(timeout time.Duration) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.ResponseHeaderTimeout = timeout
	transport.DialContext = dialDirectLoopbackWithTimeout(timeout)
	return &http.Client{
		Timeout:   timeout,
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func wrapDirectLoopbackHTTPClient(base *http.Client, timeout time.Duration) *http.Client {
	if base == nil {
		return newDirectLoopbackHTTPClient(timeout)
	}
	cloned := *base
	if timeout > 0 && (cloned.Timeout == 0 || cloned.Timeout > timeout) {
		cloned.Timeout = timeout
	}
	if tr, ok := base.Transport.(*http.Transport); ok && tr != nil {
		trClone := tr.Clone()
		trClone.Proxy = nil
		if timeout > 0 && (trClone.ResponseHeaderTimeout == 0 || trClone.ResponseHeaderTimeout > timeout) {
			trClone.ResponseHeaderTimeout = timeout
		}
		if trClone.DialContext == nil {
			trClone.DialContext = dialDirectLoopbackWithTimeout(timeout)
		}
		cloned.Transport = trClone
	} else if base.Transport == nil {
		transport := http.DefaultTransport.(*http.Transport).Clone()
		transport.Proxy = nil
		transport.ResponseHeaderTimeout = timeout
		transport.DialContext = dialDirectLoopbackWithTimeout(timeout)
		cloned.Transport = transport
	}
	cloned.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	return &cloned
}
