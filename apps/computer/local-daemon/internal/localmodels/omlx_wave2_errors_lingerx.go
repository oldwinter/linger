package localmodels

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"runtime"
	"strings"
	"time"
)

// Bounds and protocol constants for oMLX Wave 2 (OM4, OM5, and v0.8.10.dev1)
// loopback endpoints and selective file-list downloads.
const (
	// MaxOMLXCacheProbePromptBytes strictly caps POST /admin/api/cache/probe
	// decoded UTF-8 prompt payloads to prevent oversized memory/CPU probes.
	MaxOMLXCacheProbePromptBytes = 65536

	// Escape-aware HTTP envelope budget: every UTF-8 byte in a JSON string can
	// expand up to 6 bytes (\u00XX), plus bounded JSON field overhead.
	maxOMLXCacheProbeHTTPBodyBytes = MaxOMLXCacheProbePromptBytes*6 + 4096
	maxOMLXDownloadHTTPBodyBytes   = 32 << 10
	maxOMLXWave2ResponseBytes      = 256 << 10
	maxOMLXMoEFitResponseBytes     = 64 << 10
	maxOMLXCacheOpResponseBytes    = 64 << 10
	maxOMLXErrorBodyCaptureBytes   = 4 << 10
	maxOMLXHFRecommendations       = 32
	maxSelectedDownloadFiles       = 64
	maxSelectedDownloadFileLen     = 256
	defaultOMLXWave2Timeout        = 3 * time.Second
	maxOMLXWave2Timeout            = 5 * time.Second

	// OM6 benchmark bounds and SSE safety caps.
	DefaultOMLXBenchPromptTokens = 512
	MinOMLXBenchPromptTokens     = 32
	MaxOMLXBenchPromptTokens     = 16384
	DefaultOMLXBenchOutputTokens = 128
	MinOMLXBenchOutputTokens     = 16
	MaxOMLXBenchOutputTokens     = 2048
	DefaultOMLXBenchRuns         = 3
	MinOMLXBenchRuns             = 1
	MaxOMLXBenchRuns             = 10
	maxOMLXBenchHTTPBodyBytes    = 8 << 10
	maxOMLXBenchSSEEventBytes    = 64 << 10
	maxOMLXBenchSSEEvents        = 4096
	defaultOMLXBenchMaxDuration  = 5 * time.Minute
	defaultOMLXBenchHeaderWait   = 10 * time.Second
	defaultOMLXBenchCancelWait   = 2 * time.Second

	// OM6 usage history bounds.
	DefaultOMLXUsageWindow    = "24h"
	DefaultOMLXUsageLimit     = 100
	MinOMLXUsageLimit         = 1
	MaxOMLXUsageLimit         = 500
	maxOMLXUsageModels        = 64
	maxOMLXUsageResponseBytes = 256 << 10

	// OM7 additional aliases bounds.
	MaxOMLXAdditionalAliases = 16
	MaxOMLXAliasLen          = 128
)

// Cache clear scopes exposed by oMLX v0.8.9+.
const (
	OMLXCacheScopeHot = "hot"
	OMLXCacheScopeSSD = "ssd"
)

// Structured local oMLX inference/decode failure codes (v0.8.10.dev1 #6937).
const (
	OMLXFailureCodeMetalOOM           = "omlx_metal_oom"
	OMLXFailureCodeServiceUnavailable = "omlx_service_unavailable"
	OMLXFailureCodeServerError        = "omlx_server_error"
	OMLXFailureCodeAuthRequired       = "omlx_auth_required"
	OMLXFailureCodeEndpointMissing    = "omlx_endpoint_unsupported"
	OMLXFailureCodeInvalidRequest     = "omlx_invalid_request"
	OMLXFailureCodeRateLimited        = "omlx_rate_limited"
	OMLXFailureCodeHTTPError          = "omlx_http_error"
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
	OMLXDegradeReasonModelNotOMLX           = "model_not_omlx"
	OMLXDegradeReasonAmbiguousModelOwner    = "ambiguous_model_owner"
	OMLXDegradeReasonBusyActiveChat         = "busy_active_chat"
	OMLXDegradeReasonBenchAlreadyRunning    = "bench_already_running"
	OMLXDegradeReasonPerRequestLoRAUnsupp   = "per_request_lora_unsupported"
)

var (
	// ErrReadOnlyExternalEngine indicates a controlled oMLX admin write (such
	// as hot-cache/clear, ssd-cache/clear, bench/start, or alias load/unload)
	// was refused because the target oMLX instance is an external read-only
	// attached engine.
	ErrReadOnlyExternalEngine = errors.New("external read-only oMLX engine cannot be mutated by LingerX")

	// ErrOMLXBusyActiveChat indicates a local benchmark was refused before
	// starting because a foreground chat or inference request is active.
	ErrOMLXBusyActiveChat = errors.New("cannot start local benchmark while foreground chat or inference is active")

	// ErrOMLXBenchAlreadyRunning indicates a second concurrent benchmark was
	// refused because one benchmark is already executing on this oMLX engine.
	ErrOMLXBenchAlreadyRunning = errors.New("a local benchmark is already running on this oMLX instance")

	// ErrInvalidOMLXBenchParams indicates benchmark parameters failed strict
	// validation (negative values, malformed identifiers, or oversized input).
	ErrInvalidOMLXBenchParams = errors.New("invalid omlx benchmark parameters")

	// ErrOMLXBenchStreamOverflow indicates an upstream benchmark SSE stream
	// exceeded per-event byte or total event count caps.
	ErrOMLXBenchStreamOverflow = errors.New("omlx benchmark SSE stream exceeded safety limits")

	// ErrInvalidOMLXUsageQuery indicates GET /v1/local-models/omlx/usage
	// received an unsupported window, limit, or model_id query parameter.
	ErrInvalidOMLXUsageQuery = errors.New("invalid omlx usage query parameter")

	// ErrInvalidOMLXAdditionalAliases indicates additional_aliases contained
	// malformed, reserved, colliding, or disallowed alias identifiers.
	ErrInvalidOMLXAdditionalAliases = errors.New("invalid additional_aliases entry")

	// ErrDuplicateOMLXAlias indicates additional_aliases contained duplicate
	// entries (case-insensitive).
	ErrDuplicateOMLXAlias = errors.New("duplicate additional_aliases entry")

	// ErrTooManyOMLXAliases indicates additional_aliases exceeded the maximum
	// allowed count (MaxOMLXAdditionalAliases).
	ErrTooManyOMLXAliases = errors.New("additional_aliases exceeds maximum allowed count")

	// ErrInvalidOMLXLoRAAdapter indicates a per-request or preset LoRA adapter
	// identifier or path failed strict security and containment validation.
	ErrInvalidOMLXLoRAAdapter = errors.New("invalid omlx lora adapter identifier or path")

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
	// contained empty, duplicate-unsafe, absolute, traversal, symlink, or illegal paths.
	ErrInvalidSelectedDownloadFiles = errors.New("invalid selected_files entry")

	// ErrSpeculativeConflictStateUnknown indicates live oMLX model settings
	// could not be read reliably to verify speculative/LoRA/MoE mutual exclusion.
	ErrSpeculativeConflictStateUnknown = errors.New("live oMLX model settings could not be verified for speculative decoding mutual exclusion")
)

// OMLXInferenceErrorClassification distinguishes structured oMLX HTTP 503 Metal
// OOM / memory-pressure rejections (#6937) from generic HTTP 503 unavailability,
// HTTP 500 server crashes, and other HTTP status classes.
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

func isStrictOMLXEngine(engine string) bool {
	switch NormalizePresetEngine(engine) {
	case EngineOMLX, "omlx_attached":
		return true
	default:
		return false
	}
}

func isOMLXInferenceOperation(op string) bool {
	switch strings.ToLower(strings.TrimSpace(op)) {
	case "decode", "inference", "chat completion", "chat_completion", "chat/completions", "completions", "completion", "responses", "prefill", "micro-probe", "micro_probe":
		return true
	default:
		return false
	}
}

func isStructuredMetalOOMCodeToken(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case OMLXFailureCodeMetalOOM,
		"metal_oom",
		"metal_out_of_memory",
		"metal_memory_pressure",
		"metal_memory_limit",
		"out_of_memory",
		"oom",
		"memory_limit_exceeded",
		"insufficient_memory",
		"gpu_memory_exhausted",
		"kv_cache_oom",
		"memory_guard_rejected",
		"memory_pressure":
		return true
	default:
		return false
	}
}

func hasStructuredOMLXMetalOOMEvidence(errorCode string, body []byte) bool {
	if isStructuredMetalOOMCodeToken(errorCode) {
		return true
	}
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return false
	}
	var doc map[string]any
	if err := json.Unmarshal(trimmed, &doc); err != nil || len(doc) == 0 {
		return false
	}
	checkField := func(obj map[string]any, keys ...string) bool {
		for _, k := range keys {
			if raw, ok := obj[k]; ok {
				if s, ok := raw.(string); ok && isStructuredMetalOOMCodeToken(s) {
					return true
				}
			}
		}
		return false
	}
	if checkField(doc, "code", "error_code", "type", "reason", "error") {
		return true
	}
	for _, nestedKey := range []string{"error", "detail"} {
		if nested, ok := doc[nestedKey].(map[string]any); ok {
			if checkField(nested, "code", "error_code", "type", "reason") {
				return true
			}
		}
	}
	return false
}

// ClassifyOMLXHTTPStatus classifies a structured HTTP status returned by a
// verified local oMLX server. HTTP 503 is classified as Apple Silicon Metal
// memory pressure / OOM (omlx_metal_oom) ONLY when op is an inference/decode
// operation AND body carries structured Metal OOM error evidence; unrelated or
// non-OOM 503 responses classify as omlx_service_unavailable.
func ClassifyOMLXHTTPStatus(statusCode int, body []byte, op string) OMLXInferenceErrorClassification {
	return ClassifyOMLXHTTPStatusWithCode(statusCode, "", body, op)
}

// ClassifyOMLXHTTPStatusWithCode classifies a structured HTTP status returned
// by a verified local oMLX server using both an optional structured errorCode
// and optional JSON response body.
func ClassifyOMLXHTTPStatusWithCode(statusCode int, errorCode string, body []byte, op string) OMLXInferenceErrorClassification {
	opLabel := strings.TrimSpace(op)
	if opLabel == "" {
		opLabel = "request"
	}
	switch statusCode {
	case http.StatusServiceUnavailable:
		if isOMLXInferenceOperation(op) && hasStructuredOMLXMetalOOMEvidence(errorCode, body) {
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
		}
		return OMLXInferenceErrorClassification{
			Code:          OMLXFailureCodeServiceUnavailable,
			StatusCode:    statusCode,
			IsMetalOOM:    false,
			IsServerCrash: false,
			Retryable:     false,
			Summary:       fmt.Sprintf("Local oMLX returned HTTP 503 service unavailable during %s.", opLabel),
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

// ClassifyOMLXError extracts structured HTTP status classification strictly
// from a verified *omlxHTTPStatusError. Unrelated HTTP errors without verified
// oMLX provenance return ok=false.
func ClassifyOMLXError(err error) (OMLXInferenceErrorClassification, bool) {
	if err == nil {
		return OMLXInferenceErrorClassification{}, false
	}
	var statusErr *omlxHTTPStatusError
	if errors.As(err, &statusErr) && statusErr != nil && statusErr.statusCode >= 400 {
		return ClassifyOMLXHTTPStatus(statusErr.statusCode, statusErr.body, statusErr.op), true
	}
	return OMLXInferenceErrorClassification{}, false
}

// ClassifyOMLXStructuredFailure classifies a structured local oMLX HTTP status
// reported by a runtime or daemon inference execution path. Non-oMLX engines
// (including generic "mlx", "llama.cpp", or cloud engines) return ok=false.
func ClassifyOMLXStructuredFailure(engine string, statusCode int, errorCode string, body []byte) (OMLXInferenceErrorClassification, bool) {
	if !isStrictOMLXEngine(engine) {
		return OMLXInferenceErrorClassification{}, false
	}
	if statusCode < 400 || statusCode > 599 {
		return OMLXInferenceErrorClassification{}, false
	}
	return ClassifyOMLXHTTPStatusWithCode(statusCode, errorCode, body, "decode"), true
}

func isOMLXWave2UnsupportedStatus(statusCode int) bool {
	switch statusCode {
	case http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusUnprocessableEntity, http.StatusNotImplemented:
		return true
	default:
		return false
	}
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

const maxOMLXRound2Input = math.MaxFloat64 / 100

func round2(val float64) float64 {
	if math.IsNaN(val) || math.IsInf(val, 0) || val <= 0 || val >= maxOMLXRound2Input {
		return 0
	}
	scaled := val * 100
	if math.IsNaN(scaled) || math.IsInf(scaled, 0) {
		return 0
	}
	rounded := math.Round(scaled) / 100
	if math.IsNaN(rounded) || math.IsInf(rounded, 0) || rounded <= 0 {
		return 0
	}
	return rounded
}
