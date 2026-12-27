package voice

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strings"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/i18n"
)

func TestAPIErrorCodeClassifiesTransportFailures(t *testing.T) {
	t.Parallel()
	timeout := &net.OpError{Op: "dial", Net: "tcp", Err: context.DeadlineExceeded}
	refused := &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connection refused")}
	unknown := errors.New("voice runtime exploded")
	tlsMismatch := &url.Error{Op: "Get", URL: "https://host", Err: fmt.Errorf("%w: got pin, want pin", api.ErrTLSFingerprintMismatch)}
	plainHTTP := &url.Error{Op: "Get", URL: "http://host", Err: api.ErrPlainHTTPDisallowed}
	cases := []struct {
		name string
		err  error
		want string
	}{
		{"timeout", context.DeadlineExceeded, "TIMEOUT"},
		{"net_timeout", timeout, "TIMEOUT"},
		{"net_refused", refused, "NETWORK"},
		{"dns", &net.DNSError{Err: "no such host", Name: "host.invalid"}, "NETWORK"},
		{"unknown", unknown, "VOICE_ERROR"},
		{"api_code", &api.APIError{StatusCode: 403, Code: "FORBIDDEN"}, "FORBIDDEN"},
		{"tls_mismatch", tlsMismatch, "TLS_MISMATCH"},
		{"plain_http", plainHTTP, "PLAIN_HTTP"},
	}
	for _, tc := range cases {
		if got := apiErrorCode(tc.err); got != tc.want {
			t.Errorf("%s: apiErrorCode = %q, want %q", tc.name, got, tc.want)
		}
	}
}

func TestVoiceFailureDetailKeepsTransportTextWithoutBareCodes(t *testing.T) {
	t.Parallel()
	refused := &net.OpError{Op: "dial", Net: "tcp", Addr: &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 7880}, Err: errors.New("connection refused")}
	if got := voiceFailureDetail(refused); got == "" || got == "NETWORK" {
		t.Fatalf("transport detail = %q, want raw failure text", got)
	}
	timeout := &url.Error{Op: "Get", URL: "https://host.invalid", Err: context.DeadlineExceeded}
	if got := voiceFailureDetail(timeout); got == "" || got == "TIMEOUT" {
		t.Fatalf("timeout detail = %q, want raw failure text", got)
	}
	if got := voiceFailureDetail(&api.APIError{StatusCode: 401, Code: "SESSION_EXPIRED", Message: "expired"}); got != "" {
		t.Fatalf("session-expiry detail = %q, want empty", got)
	}
	if got := voiceFailureDetail(errors.New("unmapped")); got != "" {
		t.Fatalf("unknown detail = %q, want empty", got)
	}
}

func TestVoiceTLSAndPlainHTTPFailuresUseSecurityCopy(t *testing.T) {
	t.Parallel()
	tlsErr := &url.Error{Op: "Get", URL: "https://host", Err: fmt.Errorf("%w: got pin, want pin", api.ErrTLSFingerprintMismatch)}
	plainErr := &url.Error{Op: "Get", URL: "http://host", Err: api.ErrPlainHTTPDisallowed}
	cases := []struct {
		name string
		err  error
		key  string
	}{
		{"tls_mismatch", tlsErr, "err.tls_mismatch"},
		{"plain_http", plainErr, "err.plain_http_disallowed"},
	}
	networkCopy := i18n.Tp(i18n.LocaleEN, "err.network_unreachable", nil)
	for _, tc := range cases {
		if isTransportFailure(tc.err) {
			t.Errorf("%s: classified as transport failure", tc.name)
		}
		detail := voiceFailureDetail(tc.err)
		if detail == "" {
			t.Errorf("%s: detail is empty, want raw sentinel text", tc.name)
		}
		banner := i18n.VoiceErrorLabel(apiErrorCode(tc.err)) + i18n.DetailSuffix(detail)
		if !strings.HasPrefix(banner, i18n.Tp(i18n.LocaleEN, tc.key, nil)) {
			t.Errorf("%s: banner = %q, want %q", tc.name, banner, i18n.Tp(i18n.LocaleEN, tc.key, nil))
		}
		if strings.Contains(banner, networkCopy) {
			t.Errorf("%s: banner wrongly advises network checks: %q", tc.name, banner)
		}
		if !strings.Contains(banner, detail) {
			t.Errorf("%s: banner lost detail: %q", tc.name, banner)
		}
	}
}
