package app

import (
	"net/http"
	"net/url"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

func (a *App) cors() gin.HandlerFunc {
	allowed := make(map[string]struct{}, len(a.cfg.CORSAllowedOrigins))
	for _, rawOrigin := range a.cfg.CORSAllowedOrigins {
		canonical, err := config.ParseCORSAllowedOrigins(rawOrigin)
		if err != nil {
			continue
		}
		for _, origin := range canonical {
			allowed[origin] = struct{}{}
		}
	}
	// Never grant credentialed CORS access to a dedicated document preview
	// origin, even if a local or custom allowlist contains it or the preview
	// origin fails full cross-site isolation. Also block state-changing
	// cross-origin, duplicate-Origin, blank-Origin, malformed-Origin, or
	// opaque-origin (`Origin: null`) requests regardless of whether a session
	// cookie is present (preventing cookie-less Login CSRF as well as
	// authenticated CSRF).
	blockedPreviewOrigin := ""
	if a.cfg.HasDistinctDocumentPreviewOrigin() {
		if previewOrigin, err := config.ParseOrigin(a.cfg.DocumentPreviewPublicOrigin); err == nil {
			blockedPreviewOrigin = previewOrigin
			delete(allowed, blockedPreviewOrigin)
		}
	}
	trustedMutationOrigins := make(map[string]struct{}, len(allowed)+1)
	for origin := range allowed {
		trustedMutationOrigins[origin] = struct{}{}
	}
	if webOrigin, err := config.ParseOrigin(a.cfg.PublicWebURL); err == nil {
		if webOrigin != blockedPreviewOrigin {
			trustedMutationOrigins[webOrigin] = struct{}{}
		}
	}
	rejectCrossOriginMutation := func(c *gin.Context) {
		if c.Request != nil && c.Request.URL != nil && isStrictAgentAPINoStorePath(c.Request.URL.Path) {
			a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeForbidden, "Cross-origin state-changing request is not allowed")
			c.Abort()
			return
		}
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Cross-origin state-changing request is not allowed")
		c.Abort()
	}
	return func(c *gin.Context) {
		isSafeMethod := c.Request.Method == http.MethodGet ||
			c.Request.Method == http.MethodHead ||
			c.Request.Method == http.MethodOptions
		rawOrigin, originPresent, multipleOrigins := extractSingleOrigin(c.Request.Header)
		if !originPresent {
			if !isSafeMethod && hasCrossSiteFetchMetadata(c.Request.Header) {
				rejectCrossOriginMutation(c)
				return
			}
			c.Next()
			return
		}
		if multipleOrigins {
			if !isSafeMethod {
				rejectCrossOriginMutation(c)
				return
			}
			c.Next()
			return
		}
		origin := strings.TrimSpace(rawOrigin)
		canonicalOrigin, err := config.ParseOrigin(origin)
		if err != nil {
			if !isSafeMethod {
				rejectCrossOriginMutation(c)
				return
			}
			c.Next()
			return
		}
		if blockedPreviewOrigin != "" && canonicalOrigin == blockedPreviewOrigin {
			if !isSafeMethod {
				rejectCrossOriginMutation(c)
				return
			}
			c.Next()
			return
		}
		hasTrailingDot := config.OriginHostHasTrailingDot(origin)
		hasTrailingSlash := strings.HasSuffix(origin, "/")
		if !isSafeMethod {
			_, trusted := trustedMutationOrigins[canonicalOrigin]
			if hasTrailingDot || hasTrailingSlash || (!trusted && !a.originMatchesRequestAuthority(c.Request, canonicalOrigin)) {
				rejectCrossOriginMutation(c)
				return
			}
		}
		if hasTrailingDot || hasTrailingSlash {
			c.Next()
			return
		}
		if _, explicitlyAllowed := allowed[canonicalOrigin]; !explicitlyAllowed {
			c.Next()
			return
		}
		// CORS with credentials cannot use a wildcard; only an explicitly configured
		// exact Origin (scheme + host + port) is reflected, and Vary stops shared
		// caches from reusing one Origin's allowed response for another Origin.
		c.Header("Access-Control-Allow-Origin", origin)
		c.Header("Access-Control-Allow-Credentials", "true")
		c.Header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
		c.Header(
			"Access-Control-Allow-Headers",
			"Content-Type, Idempotency-Key, If-Range, Range, X-Request-ID, X-Chunk-Started-At-Ms, X-Chunk-Duration-Ms, X-Chunk-SHA256, X-Chunk-Size-Bytes",
		)
		c.Header("Access-Control-Expose-Headers", "Accept-Ranges, Content-Range, ETag, X-Content-SHA256, Idempotent-Replay, Retry-After, X-Request-ID")
		c.Header("Access-Control-Max-Age", "600")
		c.Header("Vary", "Origin")
		if c.Request.Method == http.MethodOptions {
			c.Status(http.StatusNoContent)
			c.Abort()
			return
		}
		c.Next()
	}
}

func (a *App) originMatchesRequestAuthority(r *http.Request, canonicalOrigin string) bool {
	return originMatchesRequestAuthority(r, canonicalOrigin, a.cfg.TrustedProxies)
}

func originMatchesRequestAuthority(r *http.Request, canonicalOrigin string, trustedProxies []string) bool {
	if r == nil || !requestHostMatchesOrigin(r, canonicalOrigin) {
		return false
	}
	parsed, err := url.Parse(canonicalOrigin)
	if err != nil {
		return false
	}
	reqScheme := "http"
	if r.TLS != nil || (isTrustedProxyRequest(r, trustedProxies) && strings.EqualFold(forwardedProtoTrustedHop(r), "https")) {
		reqScheme = "https"
	}
	return strings.EqualFold(parsed.Scheme, reqScheme)
}
