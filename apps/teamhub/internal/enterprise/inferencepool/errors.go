package inferencepool

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strconv"
	"time"
)

// Machine-readable error codes returned by the inference pool.
const (
	ErrCodePoolBusy              = "POOL_BUSY"
	ErrCodeQuotaExceeded         = "QUOTA_EXCEEDED"
	ErrCodeQuotaStoreUnavailable = "QUOTA_STORE_UNAVAILABLE"
	ErrCodeNoAvailableNode       = "NO_AVAILABLE_NODE"
	ErrCodeInvalidRequest        = "INVALID_REQUEST"
	ErrCodeInvalidNode           = "INVALID_NODE"
	ErrCodeSSRFBlocked           = "SSRF_BLOCKED"
	ErrCodeUpstreamFailed        = "UPSTREAM_FAILED"
)

// Sentinel errors for matching pool failure categories with errors.Is.
var (
	// ErrPoolBusy indicates the priority queue timed out or reached capacity.
	ErrPoolBusy = errors.New("inferencepool: pool busy")
	// ErrQuotaExceeded indicates a daily or monthly request/token quota limit was reached.
	ErrQuotaExceeded = errors.New("inferencepool: quota exceeded")
	// ErrQuotaStoreUnavailable indicates persisted quota state could not be loaded.
	ErrQuotaStoreUnavailable = errors.New("inferencepool: quota store unavailable")
	// ErrNoAvailableNode indicates no healthy enabled node serves the requested model.
	ErrNoAvailableNode = errors.New("inferencepool: no available node for model")
	// ErrInvalidNode indicates a node registration failed validation.
	ErrInvalidNode = errors.New("inferencepool: invalid node configuration")
	// ErrInvalidRequest indicates a malformed OpenAI-compatible proxy request.
	ErrInvalidRequest = errors.New("inferencepool: invalid proxy request")
	// ErrSSRFBlocked indicates a node URL or resolved address is blocked (such as cloud IMDS).
	ErrSSRFBlocked = errors.New("inferencepool: target blocked by SSRF guard")
	// ErrIMDSBlocked indicates a target resolved to a cloud instance metadata address.
	ErrIMDSBlocked = errors.New("inferencepool: cloud metadata endpoint is forbidden")
	// ErrInvalidScheme indicates a URL scheme other than http or https was supplied.
	ErrInvalidScheme = errors.New("inferencepool: unsupported URL scheme")
	// ErrUpstreamFailed indicates all candidate inference nodes failed before first byte.
	ErrUpstreamFailed = errors.New("inferencepool: upstream inference request failed")
)

// PoolError is a structured domain error carrying a stable error code, HTTP
// status code, optional RetryAfter duration, and optional quota limit scope.
type PoolError struct {
	Code       string
	Message    string
	HTTPStatus int
	RetryAfter time.Duration
	LimitScope string
	Err        error
}

// Error implements the error interface.
func (e *PoolError) Error() string {
	if e == nil {
		return ""
	}
	if e.Message != "" {
		return fmt.Sprintf("%s: %s", e.Code, e.Message)
	}
	if e.Err != nil {
		return fmt.Sprintf("%s: %v", e.Code, e.Err)
	}
	return e.Code
}

// Unwrap returns the underlying sentinel error for errors.Is / errors.As.
func (e *PoolError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Err
}

type errorBodyPayload struct {
	Error errorBodyDetail `json:"error"`
}

type errorBodyDetail struct {
	Code              string `json:"code"`
	Message           string `json:"message"`
	Type              string `json:"type"`
	LimitScope        string `json:"limit_scope,omitempty"`
	RetryAfterSeconds int64  `json:"retry_after_seconds,omitempty"`
}

// WriteJSONError serializes err as an OpenAI-compatible structured JSON error
// response and attaches the Retry-After HTTP header when present.
func WriteJSONError(w http.ResponseWriter, err error) {
	status := http.StatusInternalServerError
	detail := errorBodyDetail{
		Code:    ErrCodeUpstreamFailed,
		Message: "internal inference pool error",
		Type:    "server_error",
	}

	var poolErr *PoolError
	if errors.As(err, &poolErr) {
		if poolErr.HTTPStatus > 0 {
			status = poolErr.HTTPStatus
		}
		detail.Code = poolErr.Code
		detail.Message = poolErr.Message
		detail.LimitScope = poolErr.LimitScope
		if status == http.StatusTooManyRequests {
			detail.Type = "rate_limit_error"
		} else if status >= 400 && status < 500 {
			detail.Type = "invalid_request_error"
		}
		if poolErr.RetryAfter > 0 {
			secs := int64(math.Ceil(poolErr.RetryAfter.Seconds()))
			if secs < 1 {
				secs = 1
			}
			detail.RetryAfterSeconds = secs
			w.Header().Set("Retry-After", strconv.FormatInt(secs, 10))
		}
	} else if err != nil {
		detail.Message = err.Error()
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(errorBodyPayload{Error: detail})
}
