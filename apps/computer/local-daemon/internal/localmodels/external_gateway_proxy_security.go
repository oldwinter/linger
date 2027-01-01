package localmodels

import (
	"context"
	"net"
	"net/http"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func withExternalGatewayRequestContext(
	ctx context.Context,
	lease *externalGatewayLeaseRecord,
	family extgwProtocolFamily,
	strippedPath string,
) context.Context {
	reqCtx := networkactivity.Device.WithScope(ctx, lease.activity, nil)
	reqCtx = context.WithValue(reqCtx, extgwCtxKeyLease, lease)
	reqCtx = context.WithValue(reqCtx, extgwCtxKeyProtocolFamily, family)
	expectedAuth := "authorization"
	if family == extgwProtoAnthropic {
		expectedAuth = "x-api-key"
	}
	reqCtx = privacy.WithExpectedProxyAuthHeader(reqCtx, expectedAuth)
	return privacy.WithAuditEndpoint(reqCtx, strippedPath)
}

// stripExternalGatewayClientHeaders strips client-controlled auth, forwarding,
// privacy, and Fetch-Metadata headers before forwarding requests upstream to
// Magpie so only server-validated identity and attribution cross the proxy.
func stripExternalGatewayClientHeaders(h http.Header) {
	for _, hdr := range []string{
		"Authorization",
		"Proxy-Authorization",
		"Cookie",
		"X-Api-Key",
		"Api-Key",
		"X-Goog-Api-Key",
		ExternalGatewayHeaderSession,
		privacy.HeaderSessionID,
		privacy.HeaderDecisionChoice,
		"X-Linger-Room-ID",
		"X-Linger-Run-ID",
		"X-Linger-Task-ID",
		"X-Linger-Privacy-Origin",
		"X-Forwarded-For",
		"X-Forwarded-Host",
		"X-Forwarded-Proto",
		"Forwarded",
		"Sec-Fetch-Mode",
		"Sec-Fetch-Site",
		"Sec-Fetch-Dest",
		"Sec-Fetch-User",
	} {
		h.Del(hdr)
	}
}

// isExternalGatewayLoopbackHost requires Host to target a loopback literal or
// pure-ASCII localhost WITH an explicit port matching boundPort. Portless Host
// values (e.g. "127.0.0.1", "localhost", "[::1]") and empty or mismatched ports
// are rejected fail-closed.
func isExternalGatewayLoopbackHost(requestHost, boundPort string) bool {
	if requestHost == "" || boundPort == "" {
		return false
	}
	host, port, err := net.SplitHostPort(requestHost)
	if err != nil || port == "" || port != boundPort {
		return false
	}
	if strings.HasPrefix(requestHost, "[") {
		return host == "::1"
	}
	return host == "127.0.0.1" || isASCIILocalhost(host)
}

func isASCIILocalhost(host string) bool {
	if len(host) == 10 && host[9] == '.' {
		host = host[:9]
	}
	if len(host) != 9 {
		return false
	}
	const target = "localhost"
	for i := 0; i < 9; i++ {
		c := host[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		if c != target[i] {
			return false
		}
	}
	return true
}

// trimHTTPOWS trims only RFC 9110 HTTP optional whitespace (ASCII SP 0x20 and
// HTAB 0x09). Non-OWS control whitespace (\v, \f, \r, \n) and Unicode whitespace
// (\u00a0, \u200b, etc.) are intentionally preserved so callers fail closed.
func trimHTTPOWS(s string) string {
	start := 0
	for start < len(s) && (s[start] == ' ' || s[start] == '\t') {
		start++
	}
	end := len(s)
	for end > start && (s[end-1] == ' ' || s[end-1] == '\t') {
		end--
	}
	return s[start:end]
}

// isExactASCIICors reports whether s, after strict RFC 9110 OWS trimming, is
// the exact 4-byte ASCII token "cors" (case-insensitive ASCII only, rejecting
// Unicode case-folds such as U+017F long-s and any non-OWS whitespace).
func isExactASCIICors(s string) bool {
	trimmed := trimHTTPOWS(s)
	if len(trimmed) != 4 {
		return false
	}
	return (trimmed[0] == 'c' || trimmed[0] == 'C') &&
		(trimmed[1] == 'o' || trimmed[1] == 'O') &&
		(trimmed[2] == 'r' || trimmed[2] == 'R') &&
		(trimmed[3] == 's' || trimmed[3] == 'S')
}

func isBrowserFetchRequest(r *http.Request) bool {
	for _, hdr := range []string{
		"Referer",
		"Sec-Fetch-Site",
		"Sec-Fetch-Dest",
		"Sec-Fetch-User",
		"Access-Control-Request-Method",
		"Access-Control-Request-Headers",
		"Access-Control-Request-Private-Network",
	} {
		if len(r.Header.Values(hdr)) > 0 {
			return true
		}
	}
	// Node.js's built-in WHATWG fetch (undici) unconditionally appends a lone
	// "Sec-Fetch-Mode: cors" header on potentially trustworthy loopback URLs
	// (http://127.0.0.1) without setting Origin, Referer, Sec-Fetch-Site,
	// Sec-Fetch-Dest, or Sec-Fetch-User. Every Fetch-Metadata-capable browser
	// always pairs Sec-Fetch-Mode with Sec-Fetch-Site (and Origin on CORS
	// requests), so a lone "Sec-Fetch-Mode: cors" cannot come from a browser,
	// while any other mode, non-ASCII/non-OWS variant, or duplicate header
	// remains rejected.
	modes := r.Header.Values("Sec-Fetch-Mode")
	if len(modes) > 0 {
		if len(modes) != 1 || !isExactASCIICors(modes[0]) {
			return true
		}
	}
	return false
}
