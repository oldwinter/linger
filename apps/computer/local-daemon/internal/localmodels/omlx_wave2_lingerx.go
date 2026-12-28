package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"
)

// Bounds and protocol constants for oMLX Wave 2 (OM4, OM5, and v0.8.10.dev1)
// loopback endpoints and selective file-list downloads.
const (
	// MaxOMLXCacheProbePromptBytes strictly caps POST /admin/api/cache/probe
	// prompt payloads to prevent oversized memory/CPU probes.
	MaxOMLXCacheProbePromptBytes = 65536

	maxOMLXCacheProbeHTTPBodyBytes = 80 << 10
	maxOMLXWave2ResponseBytes      = 256 << 10
	maxOMLXMoEFitResponseBytes     = 64 << 10
	maxOMLXCacheOpResponseBytes    = 64 << 10
	maxOMLXHFRecommendations       = 32
	maxSelectedDownloadFiles       = 64
	maxSelectedDownloadFileLen     = 256
	defaultOMLXWave2Timeout        = 3 * time.Second
	maxOMLXWave2Timeout            = 5 * time.Second
)

// Cache clear scopes exposed by oMLX v0.8.9+.
const (
	OMLXCacheScopeHot = "hot"
	OMLXCacheScopeSSD = "ssd"
)

// Structured local oMLX inference/decode failure codes (v0.8.10.dev1 #6937).
const (
	OMLXFailureCodeMetalOOM        = "omlx_metal_oom"
	OMLXFailureCodeServerError     = "omlx_server_error"
	OMLXFailureCodeAuthRequired    = "omlx_auth_required"
	OMLXFailureCodeEndpointMissing = "omlx_endpoint_unsupported"
	OMLXFailureCodeInvalidRequest  = "omlx_invalid_request"
	OMLXFailureCodeRateLimited     = "omlx_rate_limited"
	OMLXFailureCodeHTTPError       = "omlx_http_error"
)

// Structured machine-readable downshift actions suggested when oMLX rejects
// decode with HTTP 503 Metal memory pressure.
const (
	OMLXActionEnableKVCacheCompression = "enable_kv_cache_compression"
	OMLXActionReduceContextLength      = "reduce_context_length"
	OMLXActionUseSmallerQuantization   = "use_smaller_quantization"
)

// Structured graceful-degradation and refusal reason tokens.
const (
	OMLXDegradeReasonUnsupportedPlatform    = "unsupported_platform"
	OMLXDegradeReasonNotRunning             = "omlx_not_running"
	OMLXDegradeReasonEndpointUnsupported    = "endpoint_unsupported"
	OMLXDegradeReasonAdminAuthRequired      = "admin_auth_required"
	OMLXDegradeReasonReadOnlyExternalEngine = "readonly_external_engine"
)

var (
	// ErrReadOnlyExternalEngine indicates a controlled oMLX admin write (such
	// as hot-cache/clear or ssd-cache/clear) was refused because the target
	// oMLX instance is an external read-only attached engine.
	ErrReadOnlyExternalEngine = errors.New("external read-only oMLX engine cannot be mutated by LingerX")

	// ErrInvalidOMLXModelPathSegment indicates a model identifier failed strict
	// single-segment URL path validation (empty, traversal, slash/percent,
	// query/fragment, whitespace, or control characters).
	ErrInvalidOMLXModelPathSegment = errors.New("invalid omlx model identifier path segment")

	// ErrOMLXCacheProbePromptTooLarge indicates a cache/probe prompt exceeded
	// MaxOMLXCacheProbePromptBytes. Error prose intentionally never echoes prompt text.
	ErrOMLXCacheProbePromptTooLarge = errors.New("cache probe prompt exceeds maximum allowed byte length")

	// ErrInvalidOMLXCacheProbeRequest indicates a cache/probe request is
	// missing a non-empty prompt or carries malformed parameters.
	ErrInvalidOMLXCacheProbeRequest = errors.New("cache probe requires a non-empty prompt")

	// ErrOMLXRedirectBlocked indicates a loopback oMLX request received an HTTP
	// 3xx redirect response, which LingerX strictly refuses.
	ErrOMLXRedirectBlocked = errors.New("refusing upstream HTTP redirect from oMLX endpoint")

	// ErrInvalidSelectedDownloadFiles indicates a selective download file list
	// contained empty, duplicate-unsafe, absolute, traversal, or illegal paths.
	ErrInvalidSelectedDownloadFiles = errors.New("invalid selected_files entry")
)

// OMLXHFRecommendationItem is one sanitized hardware-matched model entry
// returned by GET /admin/api/hf/recommendations.
type OMLXHFRecommendationItem struct {
	ID                  string   `json:"id"`
	Name                string   `json:"name,omitempty"`
	Category            string   `json:"category,omitempty"`
	Quantization        string   `json:"quantization,omitempty"`
	EstimatedTokS       float64  `json:"estimated_tok_s,omitempty"`
	EstimatedMemoryGB   float64  `json:"estimated_memory_gb,omitempty"`
	EstimatedDiskGB     float64  `json:"estimated_disk_gb,omitempty"`
	FitTier             string   `json:"fit_tier,omitempty"`
	MoEOffloadSupported bool     `json:"moe_offload_supported,omitempty"`
	SelectedFiles       []string `json:"selected_files,omitempty"`
	Reason              string   `json:"reason,omitempty"`
}

// OMLXHFRecommendationsResult is the bounded, sanitized response for Apple
// Silicon smart model recommendations (GET /admin/api/hf/recommendations).
type OMLXHFRecommendationsResult struct {
	Supported           bool                       `json:"supported"`
	Reason              string                     `json:"reason,omitempty"`
	ChipGeneration      string                     `json:"chip_generation,omitempty"`
	TotalMemoryGB       float64                    `json:"total_memory_gb,omitempty"`
	MemoryBandwidthGBps float64                    `json:"memory_bandwidth_gbps,omitempty"`
	MetalBudgetGB       float64                    `json:"metal_budget_gb,omitempty"`
	HardwareTier        string                     `json:"hardware_tier,omitempty"`
	Recommendations     []OMLXHFRecommendationItem `json:"recommendations"`
	Truncated           bool                       `json:"truncated,omitempty"`
	ObservedAt          string                     `json:"observed_at,omitempty"`
}

// OMLXMoEOffloadFitResult is the bounded, sanitized response for MoE expert
// offload sizing and SSD streaming feasibility (GET /admin/api/models/{id}/moe-offload-fit).
type OMLXMoEOffloadFitResult struct {
	Supported              bool    `json:"supported"`
	Reason                 string  `json:"reason,omitempty"`
	ModelID                string  `json:"model_id,omitempty"`
	IsMoE                  bool    `json:"is_moe"`
	FitsInMemory           bool    `json:"fits_in_memory"`
	SSDOffloadFeasible     bool    `json:"ssd_offload_feasible"`
	OffloadRecommended     bool    `json:"offload_recommended"`
	ExpertResidentRatio    float64 `json:"expert_resident_ratio"`
	ActiveMemoryGB         float64 `json:"active_memory_gb,omitempty"`
	TotalModelSizeGB       float64 `json:"total_model_size_gb,omitempty"`
	ResidentMemoryGB       float64 `json:"resident_memory_gb,omitempty"`
	OffloadedMemoryGB      float64 `json:"offloaded_memory_gb,omitempty"`
	AvailableMemoryGB      float64 `json:"available_memory_gb,omitempty"`
	EstimatedDecodeTokS    float64 `json:"estimated_decode_tok_s,omitempty"`
	RecommendedCacheSizeGB float64 `json:"recommended_cache_size_gb,omitempty"`
	Summary                string  `json:"summary,omitempty"`
	ObservedAt             string  `json:"observed_at,omitempty"`
}

// OMLXCacheClearResult reports the outcome of a controlled non-disruptive
// hot-RAM or paged-SSD prefix cache clear.
type OMLXCacheClearResult struct {
	Supported      bool   `json:"supported"`
	Cleared        bool   `json:"cleared"`
	Scope          string `json:"scope"`
	Reason         string `json:"reason,omitempty"`
	FreedBytes     uint64 `json:"freed_bytes"`
	ClearedEntries int64  `json:"cleared_entries"`
	Message        string `json:"message,omitempty"`
	ObservedAt     string `json:"observed_at,omitempty"`
}

// OMLXCacheProbeRequest carries the bounded prompt payload sent to read-only
// POST /admin/api/cache/probe. Raw Prompt text must NEVER be logged or echoed.
type OMLXCacheProbeRequest struct {
	Prompt  string `json:"prompt"`
	ModelID string `json:"model_id,omitempty"`
}

// OMLXCacheProbeResult holds the privacy-safe 3-state cache diagnostic summary
// (RAM hot blocks / SSD cold blocks / cache miss counts and ratios).
type OMLXCacheProbeResult struct {
	Supported     bool    `json:"supported"`
	Reason        string  `json:"reason,omitempty"`
	ModelID       string  `json:"model_id,omitempty"`
	TotalTokens   int64   `json:"total_tokens"`
	TotalBlocks   int64   `json:"total_blocks"`
	HotRAMBlocks  int64   `json:"hot_ram_blocks"`
	HotRAMTokens  int64   `json:"hot_ram_tokens"`
	HotRAMRatio   float64 `json:"hot_ram_ratio"`
	ColdSSDBlocks int64   `json:"cold_ssd_blocks"`
	ColdSSDTokens int64   `json:"cold_ssd_tokens"`
	ColdSSDRatio  float64 `json:"cold_ssd_ratio"`
	MissBlocks    int64   `json:"miss_blocks"`
	MissTokens    int64   `json:"miss_tokens"`
	MissRatio     float64 `json:"miss_ratio"`
	CacheHitRatio float64 `json:"cache_hit_ratio"`
	ObservedAt    string  `json:"observed_at,omitempty"`
}

// OMLXInferenceErrorClassification distinguishes structured oMLX HTTP 503 Metal
// OOM / memory-pressure rejections (#6937) from HTTP 500 server crashes and
// other HTTP status classes.
type OMLXInferenceErrorClassification struct {
	Code             string   `json:"code"`
	StatusCode       int      `json:"status_code"`
	IsMetalOOM       bool     `json:"is_metal_oom"`
	IsServerCrash    bool     `json:"is_server_crash"`
	MemoryPressure   bool     `json:"memory_pressure"`
	Retryable        bool     `json:"retryable"`
	Summary          string   `json:"summary"`
	SuggestedActions []string `json:"suggested_actions,omitempty"`
}

// ClassifyOMLXHTTPStatus classifies a structured HTTP status returned by a
// local oMLX server. HTTP 503 is classified distinctly as Apple Silicon Metal
// memory pressure / OOM (omlx_metal_oom) with actionable downshift suggestions,
// whereas HTTP 500 is classified as an internal server crash (omlx_server_error).
func ClassifyOMLXHTTPStatus(statusCode int, _ []byte, op string) OMLXInferenceErrorClassification {
	opLabel := strings.TrimSpace(op)
	if opLabel == "" {
		opLabel = "inference"
	}
	switch statusCode {
	case http.StatusServiceUnavailable:
		return OMLXInferenceErrorClassification{
			Code:           OMLXFailureCodeMetalOOM,
			StatusCode:     statusCode,
			IsMetalOOM:     true,
			IsServerCrash:  false,
			MemoryPressure: true,
			Retryable:      true,
			Summary:        fmt.Sprintf("Local oMLX rejected %s due to Apple Silicon Metal memory pressure (HTTP 503).", opLabel),
			SuggestedActions: []string{
				OMLXActionEnableKVCacheCompression,
				OMLXActionReduceContextLength,
				OMLXActionUseSmallerQuantization,
			},
		}
	case http.StatusInternalServerError, http.StatusBadGateway, http.StatusGatewayTimeout:
		return OMLXInferenceErrorClassification{
			Code:          OMLXFailureCodeServerError,
			StatusCode:    statusCode,
			IsMetalOOM:    false,
			IsServerCrash: true,
			Retryable:     false,
			Summary:       fmt.Sprintf("Local oMLX encountered an internal server error during %s (HTTP %d).", opLabel, statusCode),
		}
	case http.StatusUnauthorized, http.StatusForbidden:
		return OMLXInferenceErrorClassification{
			Code:       OMLXFailureCodeAuthRequired,
			StatusCode: statusCode,
			Summary:    fmt.Sprintf("Local oMLX rejected %s due to admin or API authentication (HTTP %d).", opLabel, statusCode),
		}
	case http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusNotImplemented:
		return OMLXInferenceErrorClassification{
			Code:       OMLXFailureCodeEndpointMissing,
			StatusCode: statusCode,
			Summary:    fmt.Sprintf("Local oMLX does not support %s on this server version (HTTP %d).", opLabel, statusCode),
		}
	case http.StatusBadRequest, http.StatusUnprocessableEntity:
		return OMLXInferenceErrorClassification{
			Code:       OMLXFailureCodeInvalidRequest,
			StatusCode: statusCode,
			Summary:    fmt.Sprintf("Local oMLX rejected %s as an invalid request (HTTP %d).", opLabel, statusCode),
		}
	case http.StatusTooManyRequests:
		return OMLXInferenceErrorClassification{
			Code:       OMLXFailureCodeRateLimited,
			StatusCode: statusCode,
			Retryable:  true,
			Summary:    fmt.Sprintf("Local oMLX is temporarily busy for %s (HTTP 429).", opLabel),
		}
	default:
		return OMLXInferenceErrorClassification{
			Code:       OMLXFailureCodeHTTPError,
			StatusCode: statusCode,
			Summary:    fmt.Sprintf("Local oMLX returned HTTP %d during %s.", statusCode, opLabel),
		}
	}
}

// ClassifyOMLXError extracts structured HTTP status classification from an
// oMLX error (such as *omlxHTTPStatusError or any error implementing
// StatusCode() int).
func ClassifyOMLXError(err error) (OMLXInferenceErrorClassification, bool) {
	if err == nil {
		return OMLXInferenceErrorClassification{}, false
	}
	var statusErr *omlxHTTPStatusError
	if errors.As(err, &statusErr) && statusErr != nil && statusErr.statusCode >= 400 {
		return ClassifyOMLXHTTPStatus(statusErr.statusCode, nil, statusErr.op), true
	}
	var coded interface{ StatusCode() int }
	if errors.As(err, &coded) && coded != nil && coded.StatusCode() >= 400 {
		return ClassifyOMLXHTTPStatus(coded.StatusCode(), nil, "inference"), true
	}
	return OMLXInferenceErrorClassification{}, false
}

// ClassifyOMLXStructuredFailure classifies a structured local oMLX HTTP status
// reported by a runtime or daemon execution path. Non-oMLX engines return
// ok=false so other engines' error semantics remain untouched.
func ClassifyOMLXStructuredFailure(engine string, statusCode int, _ string, body []byte) (OMLXInferenceErrorClassification, bool) {
	norm := NormalizePresetEngine(engine)
	if norm != EngineOMLX && norm != EngineMLX && norm != "omlx_attached" {
		return OMLXInferenceErrorClassification{}, false
	}
	if statusCode < 400 || statusCode > 599 {
		return OMLXInferenceErrorClassification{}, false
	}
	return ClassifyOMLXHTTPStatus(statusCode, body, "decode"), true
}

func isAppleSiliconPlatform(platform, arch string) bool {
	p := strings.ToLower(strings.TrimSpace(platform))
	a := strings.ToLower(strings.TrimSpace(arch))
	if p == "" {
		p = runtime.GOOS
	}
	if a == "" {
		a = runtime.GOARCH
	}
	return (p == "darwin" || p == "macos") && (a == "arm64" || a == "aarch64")
}

func clampOMLXWave2Timeout(timeout time.Duration) time.Duration {
	if timeout <= 0 {
		return defaultOMLXWave2Timeout
	}
	if timeout > maxOMLXWave2Timeout {
		return maxOMLXWave2Timeout
	}
	return timeout
}

func sanitizeOMLXDisplayString(raw string, maxRunes int) string {
	cleaned := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, strings.TrimSpace(raw))
	return clip(cleaned, maxRunes)
}

func sanitizeFiniteNonNegative(val float64) float64 {
	if math.IsNaN(val) || math.IsInf(val, 0) || val < 0 {
		return 0
	}
	return val
}

func clampRatio01(val float64) float64 {
	if math.IsNaN(val) || math.IsInf(val, 0) || val <= 0 {
		return 0
	}
	if val > 1 {
		return 1
	}
	return math.Round(val*10000) / 10000
}

func round2(val float64) float64 {
	if math.IsNaN(val) || math.IsInf(val, 0) || val < 0 {
		return 0
	}
	return math.Round(val*100) / 100
}

// ValidateSelectedDownloadFiles strictly validates an optional list of relative
// filenames for selective model file downloads. Every entry must be a clean
// POSIX-style relative path without traversal (".."), absolute prefixes,
// backslashes, control characters, glob wildcards, or query/fragment syntax.
func ValidateSelectedDownloadFiles(files []string) ([]string, error) {
	if len(files) == 0 {
		return nil, nil
	}
	if len(files) > maxSelectedDownloadFiles {
		return nil, fmt.Errorf("%w: exceeds maximum of %d files", ErrInvalidSelectedDownloadFiles, maxSelectedDownloadFiles)
	}
	seen := make(map[string]struct{}, len(files))
	out := make([]string, 0, len(files))
	for _, raw := range files {
		if raw == "" || raw != strings.TrimSpace(raw) {
			return nil, fmt.Errorf("%w: empty or whitespace-padded filename", ErrInvalidSelectedDownloadFiles)
		}
		if len(raw) > maxSelectedDownloadFileLen {
			return nil, fmt.Errorf("%w: filename exceeds %d bytes", ErrInvalidSelectedDownloadFiles, maxSelectedDownloadFileLen)
		}
		if strings.HasPrefix(raw, "/") || strings.HasSuffix(raw, "/") || strings.HasPrefix(raw, "-") {
			return nil, fmt.Errorf("%w: absolute, trailing-slash, or flag-like filename", ErrInvalidSelectedDownloadFiles)
		}
		if strings.Contains(raw, "\\") || strings.Contains(raw, "//") || strings.Contains(raw, ":") {
			return nil, fmt.Errorf("%w: disallowed separator or drive prefix", ErrInvalidSelectedDownloadFiles)
		}
		for i := 0; i < len(raw); i++ {
			c := raw[i]
			if c < 0x20 || c >= 0x7f {
				return nil, fmt.Errorf("%w: control or non-ASCII byte", ErrInvalidSelectedDownloadFiles)
			}
			switch c {
			case '?', '#', '*', '[', ']', '~', '$', '`', '"', '\'', ';', '|', '&', '<', '>':
				return nil, fmt.Errorf("%w: disallowed shell or URL character", ErrInvalidSelectedDownloadFiles)
			}
		}
		segments := strings.Split(raw, "/")
		for _, seg := range segments {
			if seg == "" || seg == "." || seg == ".." || strings.Contains(seg, "..") {
				return nil, fmt.Errorf("%w: path traversal segment", ErrInvalidSelectedDownloadFiles)
			}
		}
		cleaned := path.Clean(raw)
		if cleaned != raw || cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
			return nil, fmt.Errorf("%w: non-canonical relative filename", ErrInvalidSelectedDownloadFiles)
		}
		if _, dup := seen[cleaned]; !dup {
			seen[cleaned] = struct{}{}
			out = append(out, cleaned)
		}
	}
	return out, nil
}

// FilterSelectedDownloadFiles filters available repository filenames against an
// optional selected allowlist while asserting that every resolved destination
// remains strictly inside the existing weightsDir (reusing the exact same
// weights store with zero duplicate directory creation).
func FilterSelectedDownloadFiles(weightsDir string, available []string, selected []string) ([]string, error) {
	cleanDir := filepath.Clean(strings.TrimSpace(weightsDir))
	if cleanDir == "" || cleanDir == "." {
		return nil, fmt.Errorf("%w: weights directory is required", ErrInvalidSelectedDownloadFiles)
	}
	validAvail, err := ValidateSelectedDownloadFiles(available)
	if err != nil {
		return nil, err
	}
	validSelected, err := ValidateSelectedDownloadFiles(selected)
	if err != nil {
		return nil, err
	}
	verifyWithin := func(rel string) error {
		joined := filepath.Join(cleanDir, filepath.FromSlash(rel))
		backRel, relErr := filepath.Rel(cleanDir, joined)
		if relErr != nil || backRel == "." || backRel == ".." || strings.HasPrefix(backRel, ".."+string(filepath.Separator)) || filepath.IsAbs(backRel) {
			return fmt.Errorf("%w: file escapes weights directory", ErrInvalidSelectedDownloadFiles)
		}
		return nil
	}
	if len(validSelected) == 0 {
		for _, rel := range validAvail {
			if err := verifyWithin(rel); err != nil {
				return nil, err
			}
		}
		return validAvail, nil
	}
	allow := make(map[string]struct{}, len(validSelected))
	for _, rel := range validSelected {
		if err := verifyWithin(rel); err != nil {
			return nil, err
		}
		allow[rel] = struct{}{}
	}
	filtered := make([]string, 0, len(validSelected))
	for _, rel := range validAvail {
		if _, ok := allow[rel]; ok {
			filtered = append(filtered, rel)
		}
	}
	return filtered, nil
}

func doOMLXWave2LoopbackRequest(
	ctx context.Context,
	method string,
	rawURL string,
	apiKey string,
	bodyBytes []byte,
	httpClient *http.Client,
	timeout time.Duration,
	maxRespBytes int64,
) ([]byte, int, error) {
	validatedURL := validatedLoopbackURL(rawURL)
	if validatedURL == "" {
		return nil, 0, errors.New("refusing non-loopback omlx request")
	}
	effectiveTimeout := clampOMLXWave2Timeout(timeout)
	client := wrapOneShotDirectLoopbackHTTPClient(httpClient, effectiveTimeout)
	defer closeOwnedHTTPTransport(client)

	parent := ctx
	if parent == nil {
		parent = context.Background()
	}
	reqCtx, cancel := context.WithTimeout(parent, effectiveTimeout)
	defer cancel()

	var bodyReader io.Reader
	if bodyBytes != nil {
		bodyReader = bytes.NewReader(bodyBytes)
	}
	req, err := http.NewRequestWithContext(reqCtx, method, validatedURL, bodyReader)
	if err != nil {
		return nil, 0, errors.New("failed to construct omlx loopback request")
	}
	if bodyBytes != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if key := strings.TrimSpace(apiKey); key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	ApplyOMLXCacheStoreOffHeader(req.Header)

	resp, err := client.Do(req)
	if err != nil {
		// Static message prevents echoing any request headers, credentials, or prompt payload.
		return nil, 0, errors.New("omlx loopback endpoint unreachable")
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return nil, resp.StatusCode, ErrOMLXRedirectBlocked
	}
	respBody, readErr := io.ReadAll(io.LimitReader(resp.Body, maxRespBytes+1))
	if readErr != nil {
		return nil, resp.StatusCode, errors.New("failed reading omlx response")
	}
	if int64(len(respBody)) > maxRespBytes {
		return nil, resp.StatusCode, errors.New("omlx response exceeded size cap")
	}
	return respBody, resp.StatusCode, nil
}

func isOMLXWave2UnsupportedStatus(statusCode int) bool {
	switch statusCode {
	case http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusUnprocessableEntity, http.StatusNotImplemented:
		return true
	default:
		return false
	}
}

// FetchOMLXHFRecommendations proxies read-only GET /admin/api/hf/recommendations
// on a validated loopback oMLX server with owned-transport cleanup, disabled
// redirects, bounded JSON decoding, and graceful unsupported degradation.
func FetchOMLXHFRecommendations(
	ctx context.Context,
	baseURL string,
	apiKey string,
	httpClient *http.Client,
	timeout time.Duration,
) (OMLXHFRecommendationsResult, error) {
	normalized := validatedLoopbackURL(baseURL)
	if normalized == "" {
		return OMLXHFRecommendationsResult{Recommendations: []OMLXHFRecommendationItem{}},
			errors.New("omlx hf/recommendations requires a loopback HTTP URL with an explicit port")
	}
	normalized = strings.TrimSuffix(normalized, "/v1")
	body, statusCode, err := doOMLXWave2LoopbackRequest(
		ctx,
		http.MethodGet,
		normalized+"/admin/api/hf/recommendations",
		apiKey,
		nil,
		httpClient,
		timeout,
		maxOMLXWave2ResponseBytes,
	)
	if err != nil {
		return OMLXHFRecommendationsResult{Recommendations: []OMLXHFRecommendationItem{}}, err
	}
	if isOMLXWave2UnsupportedStatus(statusCode) {
		return OMLXHFRecommendationsResult{
			Supported:       false,
			Reason:          OMLXDegradeReasonEndpointUnsupported,
			Recommendations: []OMLXHFRecommendationItem{},
		}, nil
	}
	if statusCode == http.StatusUnauthorized || statusCode == http.StatusForbidden {
		return OMLXHFRecommendationsResult{
			Supported:       false,
			Reason:          OMLXDegradeReasonAdminAuthRequired,
			Recommendations: []OMLXHFRecommendationItem{},
		}, nil
	}
	if statusCode != http.StatusOK {
		return OMLXHFRecommendationsResult{Recommendations: []OMLXHFRecommendationItem{}},
			&omlxHTTPStatusError{op: "hf/recommendations", statusCode: statusCode}
	}
	return ParseOMLXHFRecommendations(body, time.Now().UTC())
}

// ParseOMLXHFRecommendations parses and bounds an upstream oMLX
// GET /admin/api/hf/recommendations JSON response.
func ParseOMLXHFRecommendations(body []byte, now time.Time) (OMLXHFRecommendationsResult, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return OMLXHFRecommendationsResult{Recommendations: []OMLXHFRecommendationItem{}},
			errors.New("invalid omlx hf/recommendations payload")
	}
	type rawRecItem struct {
		ID                  string   `json:"id"`
		ModelID             string   `json:"model_id"`
		RepoID              string   `json:"repo_id"`
		Name                string   `json:"name"`
		DisplayName         string   `json:"display_name"`
		Category            string   `json:"category"`
		UseCase             string   `json:"use_case"`
		Role                string   `json:"role"`
		Quantization        string   `json:"quantization"`
		QuantTier           string   `json:"quant_tier"`
		Quant               string   `json:"quant"`
		EstimatedTokS       float64  `json:"estimated_tok_s"`
		EstimatedTPS        float64  `json:"estimated_tps"`
		EstimatedTokensPerS float64  `json:"estimated_tokens_per_second"`
		EstimatedMemoryGB   float64  `json:"estimated_memory_gb"`
		MemoryGB            float64  `json:"memory_gb"`
		MemoryRequiredGB    float64  `json:"memory_required_gb"`
		EstimatedDiskGB     float64  `json:"estimated_disk_gb"`
		DiskGB              float64  `json:"disk_gb"`
		SizeGB              float64  `json:"size_gb"`
		FitTier             string   `json:"fit_tier"`
		Fit                 string   `json:"fit"`
		Tier                string   `json:"tier"`
		MoEOffloadSupported bool     `json:"moe_offload_supported"`
		SupportsMoEOffload  bool     `json:"supports_moe_offload"`
		SelectedFiles       []string `json:"selected_files"`
		Files               []string `json:"files"`
		Reason              string   `json:"reason"`
		Summary             string   `json:"summary"`
	}
	var doc struct {
		Chip                string  `json:"chip"`
		ChipGeneration      string  `json:"chip_generation"`
		AppleSilicon        string  `json:"apple_silicon"`
		TotalMemoryGB       float64 `json:"total_memory_gb"`
		MemoryGB            float64 `json:"memory_gb"`
		UnifiedMemoryGB     float64 `json:"unified_memory_gb"`
		MemoryBandwidthGBps float64 `json:"memory_bandwidth_gbps"`
		BandwidthGBps       float64 `json:"bandwidth_gbps"`
		MetalBudgetGB       float64 `json:"metal_budget_gb"`
		AvailableMemoryGB   float64 `json:"available_memory_gb"`
		RecommendedBudgetGB float64 `json:"recommended_budget_gb"`
		HardwareTier        string  `json:"hardware_tier"`
		MemoryTier          string  `json:"memory_tier"`
		Tier                string  `json:"tier"`
		Hardware            *struct {
			Chip                string  `json:"chip"`
			ChipGeneration      string  `json:"chip_generation"`
			TotalMemoryGB       float64 `json:"total_memory_gb"`
			MemoryGB            float64 `json:"memory_gb"`
			MemoryBandwidthGBps float64 `json:"memory_bandwidth_gbps"`
			BandwidthGBps       float64 `json:"bandwidth_gbps"`
			MetalBudgetGB       float64 `json:"metal_budget_gb"`
			Tier                string  `json:"tier"`
		} `json:"hardware"`
		Recommendations []rawRecItem `json:"recommendations"`
		Models          []rawRecItem `json:"models"`
		Items           []rawRecItem `json:"items"`
	}
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return OMLXHFRecommendationsResult{Recommendations: []OMLXHFRecommendationItem{}},
			errors.New("invalid omlx hf/recommendations payload")
	}

	firstNonEmpty := func(vals ...string) string {
		for _, v := range vals {
			if s := strings.TrimSpace(v); s != "" {
				return s
			}
		}
		return ""
	}
	firstPositive := func(vals ...float64) float64 {
		for _, v := range vals {
			if clean := sanitizeFiniteNonNegative(v); clean > 0 {
				return clean
			}
		}
		return 0
	}

	chip := firstNonEmpty(doc.ChipGeneration, doc.Chip, doc.AppleSilicon)
	totalMem := firstPositive(doc.TotalMemoryGB, doc.UnifiedMemoryGB, doc.MemoryGB)
	bw := firstPositive(doc.MemoryBandwidthGBps, doc.BandwidthGBps)
	metalBudget := firstPositive(doc.MetalBudgetGB, doc.RecommendedBudgetGB, doc.AvailableMemoryGB)
	tier := firstNonEmpty(doc.HardwareTier, doc.MemoryTier, doc.Tier)
	if doc.Hardware != nil {
		if chip == "" {
			chip = firstNonEmpty(doc.Hardware.ChipGeneration, doc.Hardware.Chip)
		}
		if totalMem == 0 {
			totalMem = firstPositive(doc.Hardware.TotalMemoryGB, doc.Hardware.MemoryGB)
		}
		if bw == 0 {
			bw = firstPositive(doc.Hardware.MemoryBandwidthGBps, doc.Hardware.BandwidthGBps)
		}
		if metalBudget == 0 {
			metalBudget = firstPositive(doc.Hardware.MetalBudgetGB)
		}
		if tier == "" {
			tier = strings.TrimSpace(doc.Hardware.Tier)
		}
	}

	rawItems := doc.Recommendations
	if len(rawItems) == 0 {
		rawItems = doc.Models
	}
	if len(rawItems) == 0 {
		rawItems = doc.Items
	}

	truncated := false
	if len(rawItems) > maxOMLXHFRecommendations {
		rawItems = rawItems[:maxOMLXHFRecommendations]
		truncated = true
	}

	items := make([]OMLXHFRecommendationItem, 0, len(rawItems))
	for _, r := range rawItems {
		id := sanitizeOMLXDisplayString(firstNonEmpty(r.ID, r.ModelID, r.RepoID), 256)
		if id == "" {
			continue
		}
		rawFiles := r.SelectedFiles
		if len(rawFiles) == 0 {
			rawFiles = r.Files
		}
		var validFiles []string
		if len(rawFiles) > 0 {
			if cleaned, fErr := ValidateSelectedDownloadFiles(rawFiles); fErr == nil {
				validFiles = cleaned
			}
		}
		items = append(items, OMLXHFRecommendationItem{
			ID:                  id,
			Name:                sanitizeOMLXDisplayString(firstNonEmpty(r.Name, r.DisplayName), 160),
			Category:            sanitizeOMLXDisplayString(firstNonEmpty(r.Category, r.UseCase, r.Role), 64),
			Quantization:        sanitizeOMLXDisplayString(firstNonEmpty(r.Quantization, r.QuantTier, r.Quant), 64),
			EstimatedTokS:       round2(firstPositive(r.EstimatedTokS, r.EstimatedTPS, r.EstimatedTokensPerS)),
			EstimatedMemoryGB:   round2(firstPositive(r.EstimatedMemoryGB, r.MemoryRequiredGB, r.MemoryGB)),
			EstimatedDiskGB:     round2(firstPositive(r.EstimatedDiskGB, r.DiskGB, r.SizeGB)),
			FitTier:             sanitizeOMLXDisplayString(firstNonEmpty(r.FitTier, r.Fit, r.Tier), 64),
			MoEOffloadSupported: r.MoEOffloadSupported || r.SupportsMoEOffload,
			SelectedFiles:       validFiles,
			Reason:              sanitizeOMLXDisplayString(firstNonEmpty(r.Reason, r.Summary), 256),
		})
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	return OMLXHFRecommendationsResult{
		Supported:           true,
		ChipGeneration:      sanitizeOMLXDisplayString(chip, 64),
		TotalMemoryGB:       round2(totalMem),
		MemoryBandwidthGBps: round2(bw),
		MetalBudgetGB:       round2(metalBudget),
		HardwareTier:        sanitizeOMLXDisplayString(tier, 64),
		Recommendations:     items,
		Truncated:           truncated,
		ObservedAt:          now.UTC().Format(time.RFC3339),
	}, nil
}

// FetchOMLXMoEOffloadFit proxies read-only GET /admin/api/models/{id}/moe-offload-fit
// with strict URL path-segment validation, escaping, loopback-only enforcement,
// owned-transport cleanup, and graceful unsupported degradation.
func FetchOMLXMoEOffloadFit(
	ctx context.Context,
	baseURL string,
	apiKey string,
	modelID string,
	httpClient *http.Client,
	timeout time.Duration,
) (OMLXMoEOffloadFitResult, error) {
	if !ValidOMLXServedModelPathSegment(modelID) {
		return OMLXMoEOffloadFitResult{}, ErrInvalidOMLXModelPathSegment
	}
	normalized := validatedLoopbackURL(baseURL)
	if normalized == "" {
		return OMLXMoEOffloadFitResult{}, errors.New("omlx moe-offload-fit requires a loopback HTTP URL with an explicit port")
	}
	normalized = strings.TrimSuffix(normalized, "/v1")
	endpoint := normalized + "/admin/api/models/" + url.PathEscape(modelID) + "/moe-offload-fit"
	if validatedLoopbackURL(endpoint) == "" {
		return OMLXMoEOffloadFitResult{}, errors.New("refusing non-loopback omlx moe-offload-fit request")
	}
	body, statusCode, err := doOMLXWave2LoopbackRequest(
		ctx,
		http.MethodGet,
		endpoint,
		apiKey,
		nil,
		httpClient,
		timeout,
		maxOMLXMoEFitResponseBytes,
	)
	if err != nil {
		return OMLXMoEOffloadFitResult{}, err
	}
	if isOMLXWave2UnsupportedStatus(statusCode) {
		return OMLXMoEOffloadFitResult{
			Supported: false,
			Reason:    OMLXDegradeReasonEndpointUnsupported,
			ModelID:   modelID,
		}, nil
	}
	if statusCode == http.StatusUnauthorized || statusCode == http.StatusForbidden {
		return OMLXMoEOffloadFitResult{
			Supported: false,
			Reason:    OMLXDegradeReasonAdminAuthRequired,
			ModelID:   modelID,
		}, nil
	}
	if statusCode != http.StatusOK {
		return OMLXMoEOffloadFitResult{}, &omlxHTTPStatusError{op: "moe-offload-fit", statusCode: statusCode}
	}
	return ParseOMLXMoEOffloadFit(body, modelID, time.Now().UTC())
}

// ParseOMLXMoEOffloadFit parses and bounds an upstream oMLX
// GET /admin/api/models/{id}/moe-offload-fit response.
func ParseOMLXMoEOffloadFit(body []byte, fallbackModelID string, now time.Time) (OMLXMoEOffloadFitResult, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return OMLXMoEOffloadFitResult{}, errors.New("invalid omlx moe-offload-fit payload")
	}
	var doc struct {
		ModelID                string   `json:"model_id"`
		IsMoE                  *bool    `json:"is_moe"`
		FitsInMemory           *bool    `json:"fits_in_memory"`
		Fits                   *bool    `json:"fits"`
		SSDOffloadFeasible     *bool    `json:"ssd_offload_feasible"`
		SSDStreamingFeasible   *bool    `json:"ssd_streaming_feasible"`
		CanOffload             *bool    `json:"can_offload"`
		Feasible               *bool    `json:"feasible"`
		OffloadRecommended     *bool    `json:"offload_recommended"`
		Recommended            *bool    `json:"recommended"`
		ExpertResidentRatio    *float64 `json:"expert_resident_ratio"`
		ResidentRatio          *float64 `json:"resident_ratio"`
		ResidentExpertRatio    *float64 `json:"resident_expert_ratio"`
		ResidentPct            *float64 `json:"resident_pct"`
		ActiveMemoryGB         float64  `json:"active_memory_gb"`
		ActiveGB               float64  `json:"active_gb"`
		TotalModelSizeGB       float64  `json:"total_model_size_gb"`
		TotalSizeGB            float64  `json:"total_size_gb"`
		TotalMemoryGB          float64  `json:"total_memory_gb"`
		ResidentMemoryGB       float64  `json:"resident_memory_gb"`
		ResidentGB             float64  `json:"resident_gb"`
		OffloadedMemoryGB      float64  `json:"offloaded_memory_gb"`
		OffloadedGB            float64  `json:"offloaded_gb"`
		AvailableMemoryGB      float64  `json:"available_memory_gb"`
		MetalBudgetGB          float64  `json:"metal_budget_gb"`
		EstimatedDecodeTokS    float64  `json:"estimated_decode_tok_s"`
		EstimatedTPS           float64  `json:"estimated_tps"`
		RecommendedCacheSizeGB float64  `json:"recommended_cache_size_gb"`
		Summary                string   `json:"summary"`
		Note                   string   `json:"note"`
	}
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return OMLXMoEOffloadFitResult{}, errors.New("invalid omlx moe-offload-fit payload")
	}
	firstBool := func(vals ...*bool) bool {
		for _, v := range vals {
			if v != nil {
				return *v
			}
		}
		return false
	}
	firstPositive := func(vals ...float64) float64 {
		for _, v := range vals {
			if clean := sanitizeFiniteNonNegative(v); clean > 0 {
				return clean
			}
		}
		return 0
	}
	var ratio float64
	switch {
	case doc.ExpertResidentRatio != nil:
		ratio = clampRatio01(*doc.ExpertResidentRatio)
	case doc.ResidentRatio != nil:
		ratio = clampRatio01(*doc.ResidentRatio)
	case doc.ResidentExpertRatio != nil:
		ratio = clampRatio01(*doc.ResidentExpertRatio)
	case doc.ResidentPct != nil:
		ratio = clampRatio01(*doc.ResidentPct / 100.0)
	}
	modelID := sanitizeOMLXDisplayString(doc.ModelID, 256)
	if modelID == "" {
		modelID = sanitizeOMLXDisplayString(fallbackModelID, 256)
	}
	summary := sanitizeOMLXDisplayString(doc.Summary, 256)
	if summary == "" {
		summary = sanitizeOMLXDisplayString(doc.Note, 256)
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	return OMLXMoEOffloadFitResult{
		Supported:              true,
		ModelID:                modelID,
		IsMoE:                  firstBool(doc.IsMoE),
		FitsInMemory:           firstBool(doc.FitsInMemory, doc.Fits),
		SSDOffloadFeasible:     firstBool(doc.SSDOffloadFeasible, doc.SSDStreamingFeasible, doc.CanOffload, doc.Feasible),
		OffloadRecommended:     firstBool(doc.OffloadRecommended, doc.Recommended),
		ExpertResidentRatio:    ratio,
		ActiveMemoryGB:         round2(firstPositive(doc.ActiveMemoryGB, doc.ActiveGB)),
		TotalModelSizeGB:       round2(firstPositive(doc.TotalModelSizeGB, doc.TotalSizeGB, doc.TotalMemoryGB)),
		ResidentMemoryGB:       round2(firstPositive(doc.ResidentMemoryGB, doc.ResidentGB)),
		OffloadedMemoryGB:      round2(firstPositive(doc.OffloadedMemoryGB, doc.OffloadedGB)),
		AvailableMemoryGB:      round2(firstPositive(doc.AvailableMemoryGB, doc.MetalBudgetGB)),
		EstimatedDecodeTokS:    round2(firstPositive(doc.EstimatedDecodeTokS, doc.EstimatedTPS)),
		RecommendedCacheSizeGB: round2(firstPositive(doc.RecommendedCacheSizeGB)),
		Summary:                summary,
		ObservedAt:             now.UTC().Format(time.RFC3339),
	}, nil
}

// ClearOMLXCache invokes POST /admin/api/hot-cache/clear or
// POST /admin/api/ssd-cache/clear on a managed or explicitly write-authorized
// local loopback oMLX server without unloading models or interrupting service.
// External read-only engines (writeAuthorized == false) are strictly refused
// before any HTTP request is constructed.
func ClearOMLXCache(
	ctx context.Context,
	baseURL string,
	apiKey string,
	scope string,
	writeAuthorized bool,
	httpClient *http.Client,
	timeout time.Duration,
) (OMLXCacheClearResult, error) {
	normScope := strings.ToLower(strings.TrimSpace(scope))
	var pathSuffix string
	switch normScope {
	case OMLXCacheScopeHot:
		pathSuffix = "/admin/api/hot-cache/clear"
	case OMLXCacheScopeSSD:
		pathSuffix = "/admin/api/ssd-cache/clear"
	default:
		return OMLXCacheClearResult{}, fmt.Errorf("invalid omlx cache clear scope %q", scope)
	}
	if !writeAuthorized {
		return OMLXCacheClearResult{
			Supported: false,
			Cleared:   false,
			Scope:     normScope,
			Reason:    OMLXDegradeReasonReadOnlyExternalEngine,
		}, ErrReadOnlyExternalEngine
	}
	normalized := validatedLoopbackURL(baseURL)
	if normalized == "" {
		return OMLXCacheClearResult{Scope: normScope},
			errors.New("omlx cache clear requires a loopback HTTP URL with an explicit port")
	}
	normalized = strings.TrimSuffix(normalized, "/v1")
	body, statusCode, err := doOMLXWave2LoopbackRequest(
		ctx,
		http.MethodPost,
		normalized+pathSuffix,
		apiKey,
		[]byte("{}"),
		httpClient,
		timeout,
		maxOMLXCacheOpResponseBytes,
	)
	if err != nil {
		return OMLXCacheClearResult{Scope: normScope}, err
	}
	if statusCode == http.StatusNotFound || statusCode == http.StatusMethodNotAllowed || statusCode == http.StatusNotImplemented {
		return OMLXCacheClearResult{
			Supported: false,
			Cleared:   false,
			Scope:     normScope,
			Reason:    OMLXDegradeReasonEndpointUnsupported,
		}, nil
	}
	if statusCode < 200 || statusCode >= 300 {
		return OMLXCacheClearResult{Scope: normScope},
			&omlxHTTPStatusError{op: normScope + "-cache/clear", statusCode: statusCode}
	}
	return ParseOMLXCacheClear(body, normScope, time.Now().UTC())
}

// ClearOMLXHotCache clears the managed loopback oMLX RAM hot prefix cache.
func ClearOMLXHotCache(
	ctx context.Context,
	baseURL string,
	apiKey string,
	writeAuthorized bool,
	httpClient *http.Client,
	timeout time.Duration,
) (OMLXCacheClearResult, error) {
	return ClearOMLXCache(ctx, baseURL, apiKey, OMLXCacheScopeHot, writeAuthorized, httpClient, timeout)
}

// ClearOMLXSSDCache clears the managed loopback oMLX paged SSD prefix cache.
func ClearOMLXSSDCache(
	ctx context.Context,
	baseURL string,
	apiKey string,
	writeAuthorized bool,
	httpClient *http.Client,
	timeout time.Duration,
) (OMLXCacheClearResult, error) {
	return ClearOMLXCache(ctx, baseURL, apiKey, OMLXCacheScopeSSD, writeAuthorized, httpClient, timeout)
}

// ParseOMLXCacheClear decodes a bounded JSON response from
// POST /admin/api/hot-cache/clear or POST /admin/api/ssd-cache/clear.
func ParseOMLXCacheClear(body []byte, scope string, now time.Time) (OMLXCacheClearResult, error) {
	if now.IsZero() {
		now = time.Now().UTC()
	}
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return OMLXCacheClearResult{
			Supported:  true,
			Cleared:    true,
			Scope:      scope,
			ObservedAt: now.UTC().Format(time.RFC3339),
		}, nil
	}
	if trimmed[0] != '{' {
		return OMLXCacheClearResult{Scope: scope}, errors.New("invalid omlx cache clear payload")
	}
	var doc struct {
		Cleared        *bool   `json:"cleared"`
		Success        *bool   `json:"success"`
		OK             *bool   `json:"ok"`
		Status         string  `json:"status"`
		FreedBytes     uint64  `json:"freed_bytes"`
		FreedMB        float64 `json:"freed_mb"`
		FreedGB        float64 `json:"freed_gb"`
		ClearedEntries int64   `json:"cleared_entries"`
		EntriesCleared int64   `json:"entries_cleared"`
		ClearedBlocks  int64   `json:"cleared_blocks"`
		BlocksCleared  int64   `json:"blocks_cleared"`
		Message        string  `json:"message"`
	}
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return OMLXCacheClearResult{Scope: scope}, errors.New("invalid omlx cache clear payload")
	}
	cleared := true
	switch {
	case doc.Cleared != nil:
		cleared = *doc.Cleared
	case doc.Success != nil:
		cleared = *doc.Success
	case doc.OK != nil:
		cleared = *doc.OK
	case strings.TrimSpace(doc.Status) != "":
		st := strings.ToLower(strings.TrimSpace(doc.Status))
		cleared = st == "ok" || st == "cleared" || st == "success"
	}
	freedBytes := doc.FreedBytes
	if freedBytes == 0 && doc.FreedMB > 0 && !math.IsNaN(doc.FreedMB) && !math.IsInf(doc.FreedMB, 0) {
		freedBytes = uint64(math.Round(doc.FreedMB * float64(1<<20)))
	} else if freedBytes == 0 && doc.FreedGB > 0 && !math.IsNaN(doc.FreedGB) && !math.IsInf(doc.FreedGB, 0) {
		freedBytes = uint64(math.Round(doc.FreedGB * float64(1<<30)))
	}
	entries := doc.ClearedEntries
	if entries == 0 {
		entries = doc.EntriesCleared
	}
	if entries == 0 {
		entries = doc.ClearedBlocks
	}
	if entries == 0 {
		entries = doc.BlocksCleared
	}
	if entries < 0 {
		entries = 0
	}
	return OMLXCacheClearResult{
		Supported:      true,
		Cleared:        cleared,
		Scope:          scope,
		FreedBytes:     freedBytes,
		ClearedEntries: entries,
		Message:        sanitizeOMLXDisplayString(doc.Message, 256),
		ObservedAt:     now.UTC().Format(time.RFC3339),
	}, nil
}

// ProbeOMLXCache invokes read-only POST /admin/api/cache/probe on a validated
// loopback oMLX server and returns a privacy-safe 3-state cache diagnostic
// summary. Raw prompt text is strictly bounded (<= 65536 bytes) and is NEVER
// logged, traced, echoed in errors, or persisted.
func ProbeOMLXCache(
	ctx context.Context,
	baseURL string,
	apiKey string,
	req OMLXCacheProbeRequest,
	httpClient *http.Client,
	timeout time.Duration,
) (OMLXCacheProbeResult, error) {
	if len(req.Prompt) > MaxOMLXCacheProbePromptBytes {
		return OMLXCacheProbeResult{}, ErrOMLXCacheProbePromptTooLarge
	}
	if strings.TrimSpace(req.Prompt) == "" {
		return OMLXCacheProbeResult{}, ErrInvalidOMLXCacheProbeRequest
	}
	modelID := strings.TrimSpace(req.ModelID)
	if modelID != "" && !ValidOMLXServedModelPathSegment(modelID) {
		return OMLXCacheProbeResult{}, ErrInvalidOMLXModelPathSegment
	}
	normalized := validatedLoopbackURL(baseURL)
	if normalized == "" {
		return OMLXCacheProbeResult{}, errors.New("omlx cache/probe requires a loopback HTTP URL with an explicit port")
	}
	normalized = strings.TrimSuffix(normalized, "/v1")

	payload := map[string]any{
		"prompt": req.Prompt,
	}
	if modelID != "" {
		payload["model"] = modelID
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return OMLXCacheProbeResult{}, errors.New("failed to encode omlx cache/probe request")
	}
	body, statusCode, err := doOMLXWave2LoopbackRequest(
		ctx,
		http.MethodPost,
		normalized+"/admin/api/cache/probe",
		apiKey,
		encoded,
		httpClient,
		timeout,
		maxOMLXCacheOpResponseBytes,
	)
	if err != nil {
		return OMLXCacheProbeResult{}, err
	}
	if isOMLXWave2UnsupportedStatus(statusCode) {
		return OMLXCacheProbeResult{
			Supported: false,
			Reason:    OMLXDegradeReasonEndpointUnsupported,
			ModelID:   modelID,
		}, nil
	}
	if statusCode == http.StatusUnauthorized || statusCode == http.StatusForbidden {
		return OMLXCacheProbeResult{
			Supported: false,
			Reason:    OMLXDegradeReasonAdminAuthRequired,
			ModelID:   modelID,
		}, nil
	}
	if statusCode != http.StatusOK {
		return OMLXCacheProbeResult{}, &omlxHTTPStatusError{op: "cache/probe", statusCode: statusCode}
	}
	return ParseOMLXCacheProbe(body, modelID, time.Now().UTC())
}

// ParseOMLXCacheProbe parses a bounded POST /admin/api/cache/probe response
// into a privacy-safe 3-state (hot RAM / cold SSD / miss) diagnostic summary
// that strips any raw prompt or token text.
func ParseOMLXCacheProbe(body []byte, fallbackModelID string, now time.Time) (OMLXCacheProbeResult, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return OMLXCacheProbeResult{}, errors.New("invalid omlx cache/probe payload")
	}
	var doc struct {
		ModelID       string   `json:"model_id"`
		Model         string   `json:"model"`
		TotalTokens   int64    `json:"total_tokens"`
		PromptTokens  int64    `json:"prompt_tokens"`
		TotalBlocks   int64    `json:"total_blocks"`
		HotRAMBlocks  int64    `json:"hot_ram_blocks"`
		HotBlocks     int64    `json:"hot_blocks"`
		RAMBlocks     int64    `json:"ram_blocks"`
		HotRAMTokens  int64    `json:"hot_ram_tokens"`
		HotTokens     int64    `json:"hot_tokens"`
		RAMTokens     int64    `json:"ram_tokens"`
		HotRAMRatio   *float64 `json:"hot_ram_ratio"`
		HotRatio      *float64 `json:"hot_ratio"`
		ColdSSDBlocks int64    `json:"cold_ssd_blocks"`
		SSDBlocks     int64    `json:"ssd_blocks"`
		ColdBlocks    int64    `json:"cold_blocks"`
		ColdSSDTokens int64    `json:"cold_ssd_tokens"`
		SSDTokens     int64    `json:"ssd_tokens"`
		ColdTokens    int64    `json:"cold_tokens"`
		ColdSSDRatio  *float64 `json:"cold_ssd_ratio"`
		SSDRatio      *float64 `json:"ssd_ratio"`
		MissBlocks    int64    `json:"miss_blocks"`
		UncachedBlks  int64    `json:"uncached_blocks"`
		MissTokens    int64    `json:"miss_tokens"`
		UncachedToks  int64    `json:"uncached_tokens"`
		MissRatio     *float64 `json:"miss_ratio"`
		CacheHitRatio *float64 `json:"cache_hit_ratio"`
		HitRatio      *float64 `json:"hit_ratio"`
		Blocks        []struct {
			State  string `json:"state"`
			Tier   string `json:"tier"`
			Status string `json:"status"`
			Tokens int64  `json:"tokens"`
		} `json:"blocks"`
	}
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return OMLXCacheProbeResult{}, errors.New("invalid omlx cache/probe payload")
	}

	firstNonNeg := func(vals ...int64) int64 {
		for _, v := range vals {
			if v > 0 {
				return v
			}
		}
		return 0
	}

	hotBlocks := firstNonNeg(doc.HotRAMBlocks, doc.HotBlocks, doc.RAMBlocks)
	coldBlocks := firstNonNeg(doc.ColdSSDBlocks, doc.SSDBlocks, doc.ColdBlocks)
	missBlocks := firstNonNeg(doc.MissBlocks, doc.UncachedBlks)
	hotTokens := firstNonNeg(doc.HotRAMTokens, doc.HotTokens, doc.RAMTokens)
	coldTokens := firstNonNeg(doc.ColdSSDTokens, doc.SSDTokens, doc.ColdTokens)
	missTokens := firstNonNeg(doc.MissTokens, doc.UncachedToks)

	if len(doc.Blocks) > 0 && hotBlocks == 0 && coldBlocks == 0 && missBlocks == 0 {
		for _, blk := range doc.Blocks {
			state := strings.ToLower(strings.TrimSpace(blk.State))
			if state == "" {
				state = strings.ToLower(strings.TrimSpace(blk.Tier))
			}
			if state == "" {
				state = strings.ToLower(strings.TrimSpace(blk.Status))
			}
			toks := max(blk.Tokens, 0)
			switch state {
			case "hot", "ram", "hot_ram", "memory", "hit_ram":
				hotBlocks++
				hotTokens += toks
			case "ssd", "cold", "cold_ssd", "disk", "paged_ssd", "hit_ssd":
				coldBlocks++
				coldTokens += toks
			default:
				missBlocks++
				missTokens += toks
			}
		}
	}

	totalBlocks := doc.TotalBlocks
	if sumBlocks := hotBlocks + coldBlocks + missBlocks; totalBlocks < sumBlocks {
		totalBlocks = sumBlocks
	}
	totalTokens := firstNonNeg(doc.TotalTokens, doc.PromptTokens)
	if sumTokens := hotTokens + coldTokens + missTokens; totalTokens < sumTokens {
		totalTokens = sumTokens
	}

	computeRatio := func(explicit ...*float64) (float64, bool) {
		for _, p := range explicit {
			if p != nil {
				return clampRatio01(*p), true
			}
		}
		return 0, false
	}

	hotRatio, hasHotRatio := computeRatio(doc.HotRAMRatio, doc.HotRatio)
	coldRatio, hasColdRatio := computeRatio(doc.ColdSSDRatio, doc.SSDRatio)
	missRatio, hasMissRatio := computeRatio(doc.MissRatio)
	hitRatio, hasHitRatio := computeRatio(doc.CacheHitRatio, doc.HitRatio)

	switch {
	case totalTokens > 0 && (hotTokens > 0 || coldTokens > 0 || missTokens > 0):
		denom := float64(totalTokens)
		if !hasHotRatio {
			hotRatio = clampRatio01(float64(hotTokens) / denom)
		}
		if !hasColdRatio {
			coldRatio = clampRatio01(float64(coldTokens) / denom)
		}
		if !hasMissRatio {
			missRatio = clampRatio01(float64(missTokens) / denom)
		}
	case totalBlocks > 0:
		denom := float64(totalBlocks)
		if !hasHotRatio {
			hotRatio = clampRatio01(float64(hotBlocks) / denom)
		}
		if !hasColdRatio {
			coldRatio = clampRatio01(float64(coldBlocks) / denom)
		}
		if !hasMissRatio {
			missRatio = clampRatio01(float64(missBlocks) / denom)
		}
	}
	if !hasHitRatio {
		hitRatio = clampRatio01(hotRatio + coldRatio)
	}

	modelID := sanitizeOMLXDisplayString(doc.ModelID, 256)
	if modelID == "" {
		modelID = sanitizeOMLXDisplayString(doc.Model, 256)
	}
	if modelID == "" {
		modelID = sanitizeOMLXDisplayString(fallbackModelID, 256)
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	return OMLXCacheProbeResult{
		Supported:     true,
		ModelID:       modelID,
		TotalTokens:   totalTokens,
		TotalBlocks:   totalBlocks,
		HotRAMBlocks:  hotBlocks,
		HotRAMTokens:  hotTokens,
		HotRAMRatio:   hotRatio,
		ColdSSDBlocks: coldBlocks,
		ColdSSDTokens: coldTokens,
		ColdSSDRatio:  coldRatio,
		MissBlocks:    missBlocks,
		MissTokens:    missTokens,
		MissRatio:     missRatio,
		CacheHitRatio: hitRatio,
		ObservedAt:    now.UTC().Format(time.RFC3339),
	}, nil
}

// FetchHFRecommendations queries read-only GET /admin/api/hf/recommendations
// on the telemetry client's loopback oMLX server.
func (c *OMLXTelemetryClient) FetchHFRecommendations(ctx context.Context) (OMLXHFRecommendationsResult, error) {
	if c == nil {
		return OMLXHFRecommendationsResult{Recommendations: []OMLXHFRecommendationItem{}}, errors.New("omlx telemetry client is nil")
	}
	return FetchOMLXHFRecommendations(ctx, c.baseURL, c.apiKey, c.client, c.timeout)
}

// FetchMoEOffloadFit queries read-only GET /admin/api/models/{id}/moe-offload-fit
// on the telemetry client's loopback oMLX server.
func (c *OMLXTelemetryClient) FetchMoEOffloadFit(ctx context.Context, modelID string) (OMLXMoEOffloadFitResult, error) {
	if c == nil {
		return OMLXMoEOffloadFitResult{}, errors.New("omlx telemetry client is nil")
	}
	return FetchOMLXMoEOffloadFit(ctx, c.baseURL, c.apiKey, modelID, c.client, c.timeout)
}

// ProbeCache queries read-only POST /admin/api/cache/probe on the telemetry
// client's loopback oMLX server without logging or echoing raw prompt text.
func (c *OMLXTelemetryClient) ProbeCache(ctx context.Context, req OMLXCacheProbeRequest) (OMLXCacheProbeResult, error) {
	if c == nil {
		return OMLXCacheProbeResult{}, errors.New("omlx telemetry client is nil")
	}
	return ProbeOMLXCache(ctx, c.baseURL, c.apiKey, req, c.client, c.timeout)
}

// FetchHFRecommendations queries GET /admin/api/hf/recommendations on this
// oMLX backend with graceful stopped/unsupported degradation.
func (b *OMLXBackend) FetchHFRecommendations(ctx context.Context) (OMLXHFRecommendationsResult, error) {
	if b == nil || b.IsExplicitlyStoppedOrClosed() {
		return OMLXHFRecommendationsResult{
			Supported:       false,
			Reason:          OMLXDegradeReasonNotRunning,
			Recommendations: []OMLXHFRecommendationItem{},
		}, nil
	}
	return FetchOMLXHFRecommendations(ctx, b.currentBaseURL(), b.apiKey, b.client, defaultOMLXWave2Timeout)
}

// FetchMoEOffloadFit queries GET /admin/api/models/{id}/moe-offload-fit on
// this oMLX backend after strictly validating modelID.
func (b *OMLXBackend) FetchMoEOffloadFit(ctx context.Context, modelID string) (OMLXMoEOffloadFitResult, error) {
	if !ValidOMLXServedModelPathSegment(modelID) {
		return OMLXMoEOffloadFitResult{}, ErrInvalidOMLXModelPathSegment
	}
	if b == nil || b.IsExplicitlyStoppedOrClosed() {
		return OMLXMoEOffloadFitResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			ModelID:   modelID,
		}, nil
	}
	served := b.resolveServedModelID(modelID)
	if !ValidOMLXServedModelPathSegment(served) {
		served = modelID
	}
	res, err := FetchOMLXMoEOffloadFit(ctx, b.currentBaseURL(), b.apiKey, served, b.client, defaultOMLXWave2Timeout)
	if res.ModelID == "" {
		res.ModelID = modelID
	}
	return res, err
}

// ClearHotCache clears this backend's RAM hot prefix cache when write-authorized.
func (b *OMLXBackend) ClearHotCache(ctx context.Context) (OMLXCacheClearResult, error) {
	if b == nil {
		return OMLXCacheClearResult{
			Supported: false,
			Scope:     OMLXCacheScopeHot,
			Reason:    OMLXDegradeReasonNotRunning,
		}, nil
	}
	if !b.CanAdminWrite() {
		return OMLXCacheClearResult{
			Supported: false,
			Scope:     OMLXCacheScopeHot,
			Reason:    OMLXDegradeReasonReadOnlyExternalEngine,
		}, ErrReadOnlyExternalEngine
	}
	if b.IsExplicitlyStoppedOrClosed() {
		return OMLXCacheClearResult{
			Supported: false,
			Scope:     OMLXCacheScopeHot,
			Reason:    OMLXDegradeReasonNotRunning,
		}, nil
	}
	return ClearOMLXHotCache(ctx, b.currentBaseURL(), b.apiKey, true, b.client, defaultOMLXWave2Timeout)
}

// ClearSSDCache clears this backend's paged SSD prefix cache when write-authorized.
func (b *OMLXBackend) ClearSSDCache(ctx context.Context) (OMLXCacheClearResult, error) {
	if b == nil {
		return OMLXCacheClearResult{
			Supported: false,
			Scope:     OMLXCacheScopeSSD,
			Reason:    OMLXDegradeReasonNotRunning,
		}, nil
	}
	if !b.CanAdminWrite() {
		return OMLXCacheClearResult{
			Supported: false,
			Scope:     OMLXCacheScopeSSD,
			Reason:    OMLXDegradeReasonReadOnlyExternalEngine,
		}, ErrReadOnlyExternalEngine
	}
	if b.IsExplicitlyStoppedOrClosed() {
		return OMLXCacheClearResult{
			Supported: false,
			Scope:     OMLXCacheScopeSSD,
			Reason:    OMLXDegradeReasonNotRunning,
		}, nil
	}
	return ClearOMLXSSDCache(ctx, b.currentBaseURL(), b.apiKey, true, b.client, defaultOMLXWave2Timeout)
}

// ProbeCache queries read-only POST /admin/api/cache/probe on this backend.
func (b *OMLXBackend) ProbeCache(ctx context.Context, req OMLXCacheProbeRequest) (OMLXCacheProbeResult, error) {
	if len(req.Prompt) > MaxOMLXCacheProbePromptBytes {
		return OMLXCacheProbeResult{}, ErrOMLXCacheProbePromptTooLarge
	}
	if strings.TrimSpace(req.Prompt) == "" {
		return OMLXCacheProbeResult{}, ErrInvalidOMLXCacheProbeRequest
	}
	modelID := strings.TrimSpace(req.ModelID)
	if modelID != "" && !ValidOMLXServedModelPathSegment(modelID) {
		return OMLXCacheProbeResult{}, ErrInvalidOMLXModelPathSegment
	}
	if b == nil || b.IsExplicitlyStoppedOrClosed() {
		return OMLXCacheProbeResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			ModelID:   modelID,
		}, nil
	}
	servedReq := req
	if modelID != "" {
		if resolved := b.resolveServedModelID(modelID); ValidOMLXServedModelPathSegment(resolved) {
			servedReq.ModelID = resolved
		}
	}
	res, err := ProbeOMLXCache(ctx, b.currentBaseURL(), b.apiKey, servedReq, b.client, defaultOMLXWave2Timeout)
	if res.ModelID == "" && modelID != "" {
		res.ModelID = modelID
	}
	return res, err
}

// DetectModelSpeculativeConflicts inspects live loopback
// GET /admin/api/models/{id}/settings on this oMLX backend to detect whether
// an active LoRA adapter or MoE SSD offload is configured upstream, ensuring
// server-side DFlash/MTP mutual-exclusion enforcement even when settings were
// toggled outside LingerX's preset file.
func (b *OMLXBackend) DetectModelSpeculativeConflicts(ctx context.Context, modelID string) (hasActiveLoRA bool, moeOffloadEnabled bool) {
	if b == nil || b.IsExplicitlyStoppedOrClosed() {
		return false, false
	}
	served := b.resolveServedModelID(modelID)
	if !ValidOMLXServedModelPathSegment(served) {
		return false, false
	}
	baseURL := strings.TrimSuffix(validatedLoopbackURL(b.currentBaseURL()), "/v1")
	if baseURL == "" {
		return false, false
	}
	endpoint := baseURL + "/admin/api/models/" + url.PathEscape(served) + "/settings"
	body, statusCode, err := doOMLXWave2LoopbackRequest(
		ctx,
		http.MethodGet,
		endpoint,
		b.apiKey,
		nil,
		b.client,
		defaultOMLXUpdateCheckTimeout,
		maxOMLXMoEFitResponseBytes,
	)
	if err != nil || statusCode != http.StatusOK {
		return false, false
	}
	var settings map[string]any
	if json.Unmarshal(bytes.TrimSpace(body), &settings) != nil || len(settings) == 0 {
		return false, false
	}
	return DetectOMLXSettingsSpeculativeConflicts(settings)
}

// DetectOMLXSettingsSpeculativeConflicts inspects an upstream oMLX model
// settings object for active LoRA adapters or enabled MoE SSD offload flags.
func DetectOMLXSettingsSpeculativeConflicts(settings map[string]any) (hasActiveLoRA bool, moeOffloadEnabled bool) {
	if len(settings) == 0 {
		return false, false
	}
	for _, key := range []string{"lora_adapter", "lora_path", "adapter_path", "active_lora", "lora"} {
		if raw, ok := settings[key]; ok {
			switch v := raw.(type) {
			case string:
				if strings.TrimSpace(v) != "" && !strings.EqualFold(strings.TrimSpace(v), "none") && !strings.EqualFold(strings.TrimSpace(v), "off") {
					hasActiveLoRA = true
				}
			case bool:
				if v {
					hasActiveLoRA = true
				}
			}
		}
	}
	if rawList, ok := settings["lora_adapters"]; ok {
		if list, ok := rawList.([]any); ok && len(list) > 0 {
			hasActiveLoRA = true
		}
	}
	for _, key := range []string{"moe_offload_enabled", "moe_offload", "moe_ssd_offload", "ssd_offload_enabled", "expert_offload", "expert_ssd_offload"} {
		if raw, ok := settings[key]; ok {
			switch v := raw.(type) {
			case bool:
				if v {
					moeOffloadEnabled = true
				}
			case string:
				lower := strings.ToLower(strings.TrimSpace(v))
				if lower != "" && lower != "off" && lower != "false" && lower != "none" && lower != "disabled" && lower != "0" {
					moeOffloadEnabled = true
				}
			}
		}
	}
	return hasActiveLoRA, moeOffloadEnabled
}

// NormalizeOMLXActionSelectedFiles validates and deduplicates selective
// download filenames for ActionDownload, returning nil when empty.
func NormalizeOMLXActionSelectedFiles(files []string) ([]string, error) {
	cleaned, err := ValidateSelectedDownloadFiles(files)
	if err != nil {
		return nil, err
	}
	return slices.Clone(cleaned), nil
}
