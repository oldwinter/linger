package app

import (
	"io"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"unicode"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
)

// extractSingleOrigin inspects every Origin header line on h. It distinguishes
// an absent Origin header (present=false) from a single present value (even if
// blank or whitespace) and duplicate Origin headers (multiple=true, which must
// fail closed).
func extractSingleOrigin(h http.Header) (origin string, present bool, multiple bool) {
	vals := h.Values("Origin")
	switch len(vals) {
	case 0:
		return "", false, false
	case 1:
		return vals[0], true, false
	default:
		return "", true, true
	}
}

// hasCrossSiteFetchMetadata reports whether Fetch Metadata headers indicate a
// cross-site browser request or an ambiguous/malformed Sec-Fetch-Site header
// (duplicate header lines, comma-joined lists, or non-standard tokens).
// Absent Sec-Fetch-Site headers return false so non-browser clients continue
// working.
func hasCrossSiteFetchMetadata(h http.Header) bool {
	vals := h.Values("Sec-Fetch-Site")
	if len(vals) == 0 {
		return false
	}
	if len(vals) > 1 {
		return true
	}
	v := strings.TrimSpace(vals[0])
	if strings.EqualFold(v, "same-origin") ||
		strings.EqualFold(v, "same-site") ||
		strings.EqualFold(v, "none") {
		return false
	}
	return true
}

func (a *App) allowHerdrCoreWSOrigin(r *http.Request) bool {
	if r == nil {
		return false
	}
	rawOrigin, present, multiple := extractSingleOrigin(r.Header)
	if !present {
		return !hasCrossSiteFetchMetadata(r.Header)
	}
	if multiple {
		return false
	}
	origin := strings.TrimSpace(rawOrigin)
	if origin == "" || strings.HasSuffix(origin, "/") || config.OriginHostHasTrailingDot(origin) {
		return false
	}
	canonicalOrigin, err := config.ParseOrigin(origin)
	if err != nil {
		return false
	}
	if a.cfg.HasDistinctDocumentPreviewOrigin() {
		if blockedPreview, err := config.ParseOrigin(a.cfg.DocumentPreviewPublicOrigin); err == nil && canonicalOrigin == blockedPreview {
			return false
		}
	}
	if a.originMatchesRequestAuthority(r, canonicalOrigin) {
		return true
	}
	if a.cfg.PublicWebURL != "" {
		if webOrigin, err := config.ParseOrigin(a.cfg.PublicWebURL); err == nil && canonicalOrigin == webOrigin {
			return true
		}
	}
	for _, rawAllowed := range a.cfg.CORSAllowedOrigins {
		allowedOrigins, err := config.ParseCORSAllowedOrigins(rawAllowed)
		if err != nil {
			continue
		}
		for _, allowedOrigin := range allowedOrigins {
			if canonicalOrigin == allowedOrigin {
				return true
			}
		}
	}
	return false
}

// isTrustedProxyRequest reports whether the request's direct TCP peer falls
// within one of the configured TrustedProxies CIDRs.
func isTrustedProxyRequest(r *http.Request, trustedCIDRs []string) bool {
	if r == nil || len(trustedCIDRs) == 0 {
		return false
	}
	peer, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		peer = r.RemoteAddr
	}
	peerIP, err := netip.ParseAddr(strings.Trim(strings.TrimSpace(peer), "[]"))
	if err != nil {
		return false
	}
	for _, value := range trustedCIDRs {
		prefix, err := netip.ParsePrefix(strings.TrimSpace(value))
		if err == nil && addrMatchesTrustedPrefix(peerIP, prefix) {
			return true
		}
	}
	return false
}

// forwardedProtoTrustedHop returns the rightmost non-empty comma-delimited hop
// from X-Forwarded-Proto, matching middleware.go's right-to-left trusted-proxy
// resolution so a client-supplied leading value (e.g. "https, http") cannot
// spoof HTTPS when a trusted proxy appends the observed client scheme.
func forwardedProtoTrustedHop(r *http.Request) string {
	if r == nil {
		return ""
	}
	values := r.Header.Values("X-Forwarded-Proto")
	for i := len(values) - 1; i >= 0; i-- {
		parts := strings.Split(values[i], ",")
		for j := len(parts) - 1; j >= 0; j-- {
			if hop := strings.TrimSpace(parts[j]); hop != "" {
				return hop
			}
		}
	}
	return ""
}

// canonicalOriginHost lowercases host and strips the default port for scheme
// (:80 for http, :443 for https) so explicit default ports compare equal.
// Raw HTTP Host/Origin values containing leading, trailing, or internal
// whitespace or control characters fail closed.
func canonicalOriginHost(scheme, host string) (string, bool) {
	if host == "" || strings.HasSuffix(host, ":") ||
		strings.ContainsFunc(host, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) {
		return "", false
	}
	schemeLower := strings.ToLower(scheme)
	parsed, err := url.Parse(schemeLower + "://" + host)
	if err != nil || parsed.Host == "" || parsed.User != nil ||
		parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", false
	}
	hostname := strings.ToLower(parsed.Hostname())
	if hostname == "" {
		return "", false
	}
	port := parsed.Port()
	if port != "" {
		strictPort, ok := config.ParseStrictPort(port)
		if !ok {
			return "", false
		}
		port = strictPort
	}
	if (schemeLower == "http" && port == "80") || (schemeLower == "https" && port == "443") {
		port = ""
	}
	if port != "" {
		return net.JoinHostPort(hostname, port), true
	}
	if strings.Contains(hostname, ":") {
		return "[" + hostname + "]", true
	}
	return hostname, true
}

// requireJSONContentType enforces a single application/json Content-Type header
// (with optional parameters such as charset=utf-8) so CORS-safelisted simple
// POST types (text/plain, application/x-www-form-urlencoded, multipart/form-data)
// cannot bypass preflight to reach JSON auth mutation endpoints.
func (a *App) requireJSONContentType(c *gin.Context) bool {
	if c.Request == nil {
		a.writeError(c, http.StatusUnsupportedMediaType, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json")
		return false
	}
	values := c.Request.Header.Values("Content-Type")
	if len(values) != 1 {
		a.writeError(c, http.StatusUnsupportedMediaType, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json")
		return false
	}
	mediaType, _, err := mime.ParseMediaType(strings.TrimSpace(values[0]))
	if err != nil || !strings.EqualFold(mediaType, "application/json") {
		a.writeError(c, http.StatusUnsupportedMediaType, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json")
		return false
	}
	return true
}

// requireJSONContentTypeOrEmptyBody permits either a single application/json
// Content-Type header (delegating to requireJSONContentType) or an absent
// Content-Type header when the request body is genuinely 0 bytes. Any present
// non-JSON, blank, or duplicate Content-Type header and any non-empty body
// without Content-Type (including chunked bodies or forged Content-Length: 0)
// fail closed with 415 UNSUPPORTED_MEDIA_TYPE.
func (a *App) requireJSONContentTypeOrEmptyBody(c *gin.Context) (bodyEmpty bool, ok bool) {
	if c.Request == nil {
		a.writeError(c, http.StatusUnsupportedMediaType, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json")
		return false, false
	}
	if len(c.Request.Header.Values("Content-Type")) > 0 {
		return false, a.requireJSONContentType(c)
	}
	if c.Request.Body == nil || c.Request.Body == http.NoBody {
		return true, true
	}
	buf, err := io.ReadAll(io.LimitReader(c.Request.Body, 1))
	if err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "request body could not be read")
		return false, false
	}
	if len(buf) > 0 {
		a.writeError(c, http.StatusUnsupportedMediaType, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json")
		return false, false
	}
	return true, true
}
