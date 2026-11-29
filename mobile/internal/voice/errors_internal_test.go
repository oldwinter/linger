package voice

import (
	"context"
	"errors"
	"net"
	"net/url"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func TestAPIErrorCodeClassifiesTransportFailures(t *testing.T) {
	timeout := &net.OpError{Op: "dial", Net: "tcp", Err: context.DeadlineExceeded}
	refused := &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connection refused")}
	unknown := errors.New("voice runtime exploded")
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
	}
	for _, tc := range cases {
		if got := apiErrorCode(tc.err); got != tc.want {
			t.Errorf("%s: apiErrorCode = %q, want %q", tc.name, got, tc.want)
		}
	}
}

func TestVoiceFailureDetailKeepsTransportTextWithoutBareCodes(t *testing.T) {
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
