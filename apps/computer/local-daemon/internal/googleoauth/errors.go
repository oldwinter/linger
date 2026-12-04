package googleoauth

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
)

// Sentinel errors returned by the direct Google OAuth engine and REST adapters.
var (
	ErrNotConfigured    = errors.New("direct Google OAuth credentials are not configured")
	ErrNotConnected     = errors.New("direct Google OAuth account is not connected")
	ErrInvalidState     = errors.New("OAuth state nonce is invalid or already used")
	ErrStateExpired     = errors.New("OAuth state nonce has expired")
	ErrTokenRevoked     = errors.New("Google OAuth refresh token was revoked or expired")
	ErrResponseTooLarge = errors.New("Google API response exceeded maximum size limit")
	ErrInvalidScope     = errors.New("invalid or disallowed Google OAuth scope")
	ErrUnsafeEndpoint   = errors.New("endpoint URL violates Google origin allowlist")
	ErrInvalidInput     = errors.New("invalid Google API request input")
)

// APIError is a structured, secret-free error returned by a Google OAuth or
// REST API endpoint.
type APIError struct {
	Service    string `json:"service"`
	StatusCode int    `json:"status_code"`
	Code       string `json:"code"`
	Message    string `json:"message"`
	Retryable  bool   `json:"retryable"`
}

// Error implements the error interface.
func (e *APIError) Error() string {
	if e == nil {
		return ""
	}
	if e.Code != "" && e.Message != "" {
		return fmt.Sprintf("google %s API error (HTTP %d, %s): %s", e.Service, e.StatusCode, e.Code, e.Message)
	}
	if e.Message != "" {
		return fmt.Sprintf("google %s API error (HTTP %d): %s", e.Service, e.StatusCode, e.Message)
	}
	return fmt.Sprintf("google %s API error (HTTP %d)", e.Service, e.StatusCode)
}

// IsUnauthorized reports whether Google rejected the access token.
func (e *APIError) IsUnauthorized() bool { return e != nil && e.StatusCode == http.StatusUnauthorized }

// IsForbidden reports whether the granted scopes or Google account lacked access.
func (e *APIError) IsForbidden() bool { return e != nil && e.StatusCode == http.StatusForbidden }

// IsNotFound reports whether the requested resource does not exist.
func (e *APIError) IsNotFound() bool { return e != nil && e.StatusCode == http.StatusNotFound }

// IsRateLimited reports whether Google throttled the request.
func (e *APIError) IsRateLimited() bool {
	return e != nil && e.StatusCode == http.StatusTooManyRequests
}

// IsRetryable reports whether the failure is transient.
func (e *APIError) IsRetryable() bool { return e != nil && e.Retryable }

func parseGoogleAPIError(service string, statusCode int, body []byte) *APIError {
	apiErr := &APIError{
		Service:    service,
		StatusCode: statusCode,
		Retryable:  statusCode == http.StatusTooManyRequests || statusCode == http.StatusRequestTimeout || statusCode >= http.StatusInternalServerError,
	}
	// Standard Google REST error envelope: {"error": {"code": 403, "message": "...", "status": "PERMISSION_DENIED"}}
	var restEnvelope struct {
		Error struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
			Status  string `json:"status"`
			Errors  []struct {
				Reason  string `json:"reason"`
				Message string `json:"message"`
			} `json:"errors"`
		} `json:"error"`
	}
	if json.Unmarshal(body, &restEnvelope) == nil && (restEnvelope.Error.Message != "" || restEnvelope.Error.Status != "") {
		apiErr.Code = strings.TrimSpace(restEnvelope.Error.Status)
		if apiErr.Code == "" && len(restEnvelope.Error.Errors) > 0 {
			apiErr.Code = strings.TrimSpace(restEnvelope.Error.Errors[0].Reason)
		}
		apiErr.Message = truncateErrorText(restEnvelope.Error.Message)
		return apiErr
	}
	// Standard OAuth2 token error envelope: {"error": "invalid_grant", "error_description": "..."}
	var oauthEnvelope struct {
		Error            string `json:"error"`
		ErrorDescription string `json:"error_description"`
	}
	if json.Unmarshal(body, &oauthEnvelope) == nil && oauthEnvelope.Error != "" {
		apiErr.Code = strings.TrimSpace(oauthEnvelope.Error)
		apiErr.Message = truncateErrorText(oauthEnvelope.ErrorDescription)
		if apiErr.Message == "" {
			apiErr.Message = apiErr.Code
		}
		return apiErr
	}
	apiErr.Code = http.StatusText(statusCode)
	apiErr.Message = truncateErrorText(strings.TrimSpace(string(body)))
	if apiErr.Message == "" {
		apiErr.Message = http.StatusText(statusCode)
	}
	return apiErr
}

func truncateErrorText(text string) string {
	const maxLen = 300
	cleaned := strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(text, "\r", " "), "\n", " "))
	if len(cleaned) <= maxLen {
		return cleaned
	}
	return cleaned[:maxLen] + "..."
}
