package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"regexp"
	"strings"

	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

// PresentError translates transport, timeout, and structured APIError values
// into calm, localized user-facing copy. A server-authored diagnostic follows
// the localized copy behind a localized "Details" label, so troubleshooting
// text survives without being the message; an unmapped 4xx names its code in
// the localized sentence for support.
func PresentError(err error) string {
	msg := presentErrorMessage(err)
	if detail := PresentErrorDetail(err); detail != "" {
		msg += i18n.DetailSuffix(detail)
	}
	return msg
}

func presentErrorMessage(err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, ErrTLSFingerprintMismatch) {
		return i18n.T("err.tls_mismatch")
	}
	if errors.Is(err, ErrPlainHTTPDisallowed) {
		return i18n.T("err.plain_http_disallowed")
	}
	if errors.Is(err, relaytransport.ErrHandshake) {
		return i18n.T("err.relay_handshake")
	}
	if ce, ok := relaytransport.AsCloseError(err); ok {
		switch ce.Code {
		case relaytransport.CloseHostOffline:
			return i18n.T("err.relay_host_offline")
		case relaytransport.CloseRateLimited:
			return i18n.T("err.rate_limited")
		case relaytransport.CloseHostSilent:
			return i18n.T("err.timeout")
		case relaytransport.CloseRefused:
			switch strings.ToUpper(strings.TrimSpace(ce.Reason)) {
			case "PAIRING_EXPIRED", "INVITE_INVALID":
				return i18n.T("err.pairing_closed")
			default:
				return i18n.T("err.session_expired")
			}
		}
	}
	var refusedErr *relaytransport.RefusedError
	if errors.As(err, &refusedErr) {
		switch strings.ToUpper(strings.TrimSpace(refusedErr.Code)) {
		case "PHONE_REMOVED", "PHONE_UNKNOWN":
			return i18n.T("err.session_expired")
		case "INVITE_INVALID", "PAIRING_EXPIRED":
			return i18n.T("err.pairing_closed")
		case "RATE_LIMITED":
			return i18n.T("err.rate_limited")
		default:
			return i18n.T("err.service_unavailable")
		}
	}
	var resetErr *relaytransport.StreamResetError
	if errors.As(err, &resetErr) {
		switch strings.ToUpper(strings.TrimSpace(resetErr.Code)) {
		case "PAIRING_PENDING":
			return i18n.T("err.relay_pairing_pending")
		case "TOO_MANY_STREAMS":
			return i18n.T("err.rate_limited")
		}
	}

	var blockedErr *AgentPackageBlockedError
	if errors.As(err, &blockedErr) {
		return i18n.T("err.package_secret_blocked")
	}

	var apiErr *APIError
	if errors.As(err, &apiErr) {
		return presentAPIErrorMessage(apiErr)
	}

	if errors.Is(err, ErrUnauthorized) {
		return i18n.T("err.session_expired")
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return i18n.T("err.timeout")
	}
	var netErr net.Error
	if errors.As(err, &netErr) {
		if netErr.Timeout() {
			return i18n.T("err.timeout")
		}
		return i18n.T("err.network_unreachable")
	}
	var opErr *net.OpError
	if errors.As(err, &opErr) {
		return i18n.T("err.network_unreachable")
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		return i18n.T("err.network_unreachable")
	}
	return i18n.T("err.unexpected")
}

// PresentErrorDetail returns the raw diagnostic behind a presented error, or ""
// when the localized copy already explains the failure. Callers that render
// their own localized message (the voice session) use it to attach the server
// text without duplicating PresentError's copy.
func PresentErrorDetail(err error) string {
	if err == nil {
		return ""
	}
	var blockedErr *AgentPackageBlockedError
	if errors.As(err, &blockedErr) {
		return ""
	}
	var apiErr *APIError
	if errors.As(err, &apiErr) {
		code := strings.ToUpper(strings.TrimSpace(apiErr.Code))
		if apiErr.IsPairingError() || apiErr.IsUnauthenticated() || apiErr.IsConflict() ||
			code == "SENSITIVE_INPUT_BLOCKED" || code == "UNDERCURRENT_COLLECTING" ||
			code == "SENSITIVE_VERDICT_BLOCKED" || code == "JURY_BUSY" ||
			code == "MULTI_LOCAL_MODEL_BLOCKED" || code == "CLOUD_CALLER_UNAVAILABLE" {
			return ""
		}
		return redactSensitiveErrorText(strings.TrimSpace(apiErr.Message))
	}
	if isImplementationDetail(err) {
		return ""
	}
	if errors.Is(err, ErrTLSFingerprintMismatch) ||
		errors.Is(err, ErrPlainHTTPDisallowed) ||
		errors.Is(err, ErrUnauthorized) ||
		errors.Is(err, relaytransport.ErrHandshake) ||
		errors.Is(err, context.DeadlineExceeded) ||
		errors.Is(err, context.Canceled) {
		return ""
	}
	if _, ok := relaytransport.AsCloseError(err); ok {
		return ""
	}
	var refusedErr *relaytransport.RefusedError
	if errors.As(err, &refusedErr) {
		return ""
	}
	var resetErr *relaytransport.StreamResetError
	if errors.As(err, &resetErr) {
		return ""
	}
	var netErr net.Error
	if errors.As(err, &netErr) {
		return ""
	}
	var opErr *net.OpError
	if errors.As(err, &opErr) {
		return ""
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		return ""
	}
	return redactSensitiveErrorText(strings.TrimSpace(err.Error()))
}

var (
	redactBearerRe    = regexp.MustCompile(`(?i)\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}`)
	redactCookieRe    = regexp.MustCompile(`(?i)\b(teamhub_session=)[^\s;,"']+`)
	redactCompanionRe = regexp.MustCompile(`\blmc_[A-Za-z0-9_-]{8,}\b`)
	redactURLCredRe   = regexp.MustCompile(`\b(https?|wss?)://[^/\s:@]+:[^/\s@]+@`)
	redactParamCredRe = regexp.MustCompile(`(?i)([?&](?:token|access_token|api_key|apikey|password|secret|code)=)[^&\s"']+`)
	redactExpoPushRe  = regexp.MustCompile(`\bExpo(?:nent)?PushToken\[[^\]\s"']+\]`)
	redactAPNsPushRe  = regexp.MustCompile(`(?i)\b(?:apns-la|apns):[0-9a-f]{32,256}\b`)
	redactFCMPushRe   = regexp.MustCompile(`(?i)\bfcm:[A-Za-z0-9_\-:.]{8,}\b`)
)

// RedactSensitiveErrorText scrubs bearer tokens, session cookies, companion
// tokens, push device tokens, embedded URL credentials, and sensitive query
// parameters from error diagnostics before surfacing them in APIError or UI banners.
func RedactSensitiveErrorText(s string) string {
	return redactSensitiveErrorText(s)
}

// redactSensitiveErrorText scrubs bearer tokens, session cookies, companion
// tokens, push device tokens, embedded URL credentials, and sensitive query
// parameters from error diagnostics before surfacing them in APIError or UI banners.
func redactSensitiveErrorText(s string) string {
	if s == "" {
		return ""
	}
	s = redactBearerRe.ReplaceAllString(s, "${1}[REDACTED]")
	s = redactCookieRe.ReplaceAllString(s, "${1}[REDACTED]")
	s = redactCompanionRe.ReplaceAllString(s, "[REDACTED]")
	s = redactURLCredRe.ReplaceAllString(s, "${1}://[REDACTED]@")
	s = redactParamCredRe.ReplaceAllString(s, "${1}[REDACTED]")
	s = redactExpoPushRe.ReplaceAllString(s, "[REDACTED]")
	s = redactAPNsPushRe.ReplaceAllString(s, "[REDACTED]")
	s = redactFCMPushRe.ReplaceAllString(s, "[REDACTED]")
	return s
}

// isImplementationDetail reports errors whose text describes local decoding or
// filesystem plumbing rather than an actionable server response. They stay in
// logs; a toast gets only the localized generic copy.
func isImplementationDetail(err error) bool {
	var syntaxErr *json.SyntaxError
	var typeErr *json.UnmarshalTypeError
	var pathErr *os.PathError
	return errors.As(err, &syntaxErr) || errors.As(err, &typeErr) || errors.As(err, &pathErr)
}

func presentAPIErrorMessage(e *APIError) string {
	if e == nil {
		return ""
	}
	if e.IsPayloadTooLarge() {
		if limit, ok := e.LimitBytes(); ok {
			return i18n.Tf("err.payload_too_large_limit", map[string]any{
				"limit": formatByteLimit(limit),
			})
		}
		return i18n.T("err.payload_too_large")
	}
	code := strings.ToUpper(strings.TrimSpace(e.Code))
	switch code {
	case "INVALID_CODE", "INVALID_PIN", "INVALID_PAIRING_SECRET":
		return i18n.T("err.pairing_invalid_code")
	case "PAIRING_CLOSED", "PAIRING_EXPIRED":
		return i18n.T("err.pairing_closed")
	case "PAIRING_LOCKED":
		return i18n.T("err.pairing_locked")
	case "SESSION_UNAVAILABLE":
		return i18n.T("err.pairing_session_unavailable")
	case "PUSH_SERVICE_NOT_ALLOWED":
		return i18n.T("err.push_service_not_allowed")
	case "SENSITIVE_INPUT_BLOCKED":
		return i18n.T("err.sensitive_input_blocked")
	case "UNDERCURRENT_COLLECTING":
		return i18n.T("err.undercurrent_collecting")
	case "LIFE_ALCHEMY_NOT_FOUND":
		return i18n.T("err.not_found")
	case "PINNED_WIDGET_LIMIT_REACHED":
		return i18n.T("err.pinned_widget_limit")
	case "DESKTOP_PIN_LIMIT_REACHED":
		return i18n.T("err.desktop_pin_limit")
	case "SENSITIVE_SUMMARY_BLOCKED":
		return i18n.T("err.sensitive_summary_blocked")
	case "TRIAL_TURN_LIMIT_REACHED":
		return i18n.T("err.trial_turn_limit")
	case "PREVIEW_RATE_LIMITED":
		return i18n.T("err.preview_rate_limited")
	case "PREVIEW_BUSY":
		return i18n.T("err.preview_busy")
	case "PREVIEW_MODEL_UNAVAILABLE":
		return i18n.T("err.preview_model_unavailable")
	case "SENSITIVE_VERDICT_BLOCKED":
		return i18n.T("err.sensitive_verdict_blocked")
	case "JURY_BUSY":
		return i18n.T("err.jury_busy")
	case "MULTI_LOCAL_MODEL_BLOCKED":
		return i18n.T("err.jury_multi_local_blocked")
	case "CLOUD_CALLER_UNAVAILABLE":
		return i18n.T("err.jury_cloud_unavailable")
	}
	if isPairingInvalidCodeMessage(e) {
		return i18n.T("err.pairing_invalid_code")
	}
	if e.IsUnauthenticated() {
		return i18n.T("err.session_expired")
	}
	switch {
	case e.StatusCode == http.StatusForbidden || code == "FORBIDDEN":
		return i18n.T("err.forbidden")
	case e.StatusCode == http.StatusNotFound || code == "NOT_FOUND":
		return i18n.T("err.not_found")
	case e.IsConflict():
		return i18n.T("err.conflict")
	case e.StatusCode == http.StatusTooManyRequests || code == "RATE_LIMITED":
		return i18n.T("err.rate_limited")
	case e.StatusCode == http.StatusBadGateway || e.StatusCode == http.StatusServiceUnavailable || e.StatusCode == http.StatusGatewayTimeout:
		return i18n.T("err.service_unavailable")
	case e.StatusCode >= 500:
		return i18n.T("err.server_error")
	}
	if code == "" {
		code = fmt.Sprintf("HTTP %d", e.StatusCode)
	}
	return i18n.Tf("err.request_failed", map[string]any{"code": code})
}

func formatByteLimit(b int64) string {
	const (
		kb = int64(1024)
		mb = 1024 * kb
		gb = 1024 * mb
	)
	switch {
	case b >= gb && b%gb == 0:
		return i18n.Tf("size.gb", map[string]any{"value": fmt.Sprintf("%d", b/gb)})
	case b >= gb:
		return i18n.Tf("size.gb", map[string]any{"value": fmt.Sprintf("%.1f", float64(b)/float64(gb))})
	case b >= mb && b%mb == 0:
		return i18n.Tf("size.mb", map[string]any{"value": fmt.Sprintf("%d", b/mb)})
	case b >= mb:
		return i18n.Tf("size.mb", map[string]any{"value": fmt.Sprintf("%.1f", float64(b)/float64(mb))})
	case b >= kb:
		return i18n.Tf("size.kb", map[string]any{"value": fmt.Sprintf("%d", (b+kb-1)/kb)})
	default:
		return i18n.Tf("size.kb", map[string]any{"value": "1"})
	}
}
