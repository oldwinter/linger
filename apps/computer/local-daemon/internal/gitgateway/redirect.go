package gitgateway

import (
	"context"
	"net/http"
	"net/url"
	"strings"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

type redirectScopeKey struct{}

type redirectScope struct {
	surface        string // "api" or "git"
	authorizedRepo string // canonical "owner/repo"
	authorizedPath string // canonical path validated on the initial request
	expectedMethod string
	readOnlySweep  bool
	upstreamBase   *url.URL
	gitSubPath     string // "info/refs", "git-upload-pack", or "git-receive-pack"
	gitService     string // validated single service on "info/refs"
}

func withRedirectScope(ctx context.Context, scope redirectScope) context.Context {
	return context.WithValue(ctx, redirectScopeKey{}, scope)
}

func redirectScopeFromContext(ctx context.Context) (redirectScope, bool) {
	if ctx == nil {
		return redirectScope{}, false
	}
	scope, ok := ctx.Value(redirectScopeKey{}).(redirectScope)
	return scope, ok
}

func stripRedirectSensitiveHeaders(h http.Header) {
	if h == nil {
		return
	}
	h.Del("Authorization")
	h.Del("Cookie")
	h.Del("Proxy-Authorization")
}

func (p *Proxy) checkRedirect(req *http.Request, via []*http.Request) error {
	req.Header.Del("Cookie")
	req.Header.Del("Proxy-Authorization")

	if airgap.Enabled() {
		stripRedirectSensitiveHeaders(req.Header)
		return &PolicyError{Code: "airgap_blocked", Message: "air-gapped mode blocks git gateway redirects"}
	}
	if len(via) >= 5 {
		stripRedirectSensitiveHeaders(req.Header)
		return &PolicyError{Code: "redirect_limit_exceeded", Message: "too many upstream redirects"}
	}
	scope, ok := redirectScopeFromContext(req.Context())
	if !ok || scope.upstreamBase == nil {
		stripRedirectSensitiveHeaders(req.Header)
		return &PolicyError{Code: "redirect_denied", Message: "missing git gateway redirect policy scope"}
	}
	if req.Response != nil {
		rawLoc := req.Response.Header.Get("Location")
		if strings.ContainsAny(rawLoc, "\x00\r\n\\") {
			stripRedirectSensitiveHeaders(req.Header)
			return &PolicyError{Code: "redirect_invalid_location", Message: "malformed redirect Location header"}
		}
	}
	if req.URL == nil || req.URL.User != nil {
		stripRedirectSensitiveHeaders(req.Header)
		return &PolicyError{Code: "redirect_denied", Message: "invalid redirect target URL"}
	}
	if !p.allowHTTPTest && req.URL.Scheme != "https" {
		stripRedirectSensitiveHeaders(req.Header)
		return &PolicyError{Code: "redirect_scheme_denied", Message: "refusing non-HTTPS redirect"}
	}
	if req.URL.Scheme != "https" && req.URL.Scheme != "http" {
		stripRedirectSensitiveHeaders(req.Header)
		return &PolicyError{Code: "redirect_scheme_denied", Message: "refusing unsupported redirect scheme"}
	}
	if len(via) > 0 && strings.EqualFold(via[0].URL.Scheme, "https") && !strings.EqualFold(req.URL.Scheme, "https") {
		stripRedirectSensitiveHeaders(req.Header)
		return &PolicyError{Code: "redirect_scheme_denied", Message: "refusing HTTPS downgrade redirect"}
	}
	if _, hostAllowed := p.allowedHosts[strings.ToLower(req.URL.Host)]; !hostAllowed || !sameOrigin(req.URL, scope.upstreamBase) {
		stripRedirectSensitiveHeaders(req.Header)
		return &PolicyError{Code: "redirect_host_denied", Message: "refusing redirect to disallowed or cross-origin host"}
	}
	if req.URL.RawPath != "" && req.URL.RawPath != req.URL.EscapedPath() {
		stripRedirectSensitiveHeaders(req.Header)
		return &PolicyError{Code: "redirect_invalid_path", Message: "malformed redirect path encoding"}
	}

	relPath, ok := stripUpstreamBasePath(req.URL.EscapedPath(), scope.upstreamBase.EscapedPath())
	if !ok {
		stripRedirectSensitiveHeaders(req.Header)
		return &PolicyError{Code: "redirect_path_denied", Message: "redirect escaped upstream base path"}
	}

	livePolicy := p.PolicySnapshot()
	switch scope.surface {
	case "api":
		targetRepo, targetCleanPath, err := livePolicy.CheckAPIRoute(req.Method, relPath, scope.readOnlySweep)
		if err != nil {
			stripRedirectSensitiveHeaders(req.Header)
			return err
		}
		if !strings.EqualFold(targetRepo, scope.authorizedRepo) {
			stripRedirectSensitiveHeaders(req.Header)
			return &PolicyError{Code: "redirect_cross_repo_denied", Message: "cross-repository redirect is forbidden"}
		}
		if scope.expectedMethod != http.MethodGet && scope.expectedMethod != http.MethodHead {
			if req.Method != scope.expectedMethod || !strings.EqualFold(targetCleanPath, scope.authorizedPath) {
				stripRedirectSensitiveHeaders(req.Header)
				return &PolicyError{Code: "redirect_write_target_denied", Message: "write request redirect to a different endpoint is forbidden"}
			}
		}
		return nil

	case "git":
		targetRepo, targetSubPath, err := parseGitSmartHTTPPath(strings.TrimPrefix(relPath, "/"), livePolicy)
		if err != nil {
			stripRedirectSensitiveHeaders(req.Header)
			return err
		}
		if !strings.EqualFold(targetRepo, scope.authorizedRepo) {
			stripRedirectSensitiveHeaders(req.Header)
			return &PolicyError{Code: "redirect_cross_repo_denied", Message: "cross-repository git redirect is forbidden"}
		}
		if req.Method != scope.expectedMethod || targetSubPath != scope.gitSubPath {
			stripRedirectSensitiveHeaders(req.Header)
			return &PolicyError{Code: "redirect_git_route_denied", Message: "git redirect changed method or endpoint"}
		}
		if targetSubPath == "info/refs" {
			targetService, canonicalQuery, qErr := validateGitInfoRefsQuery(req.URL.RawQuery, scope.readOnlySweep)
			if qErr != nil {
				stripRedirectSensitiveHeaders(req.Header)
				return qErr
			}
			if targetService != scope.gitService {
				stripRedirectSensitiveHeaders(req.Header)
				return &PolicyError{Code: "redirect_git_service_denied", Message: "git redirect changed requested service"}
			}
			req.URL.RawQuery = canonicalQuery
		} else if req.URL.RawQuery != "" {
			stripRedirectSensitiveHeaders(req.Header)
			return &PolicyError{Code: "invalid_git_query", Message: "query parameters are forbidden on git pack redirect"}
		}
		return nil

	default:
		stripRedirectSensitiveHeaders(req.Header)
		return &PolicyError{Code: "redirect_denied", Message: "unsupported redirect surface"}
	}
}

func sameOrigin(a, b *url.URL) bool {
	if a == nil || b == nil {
		return false
	}
	if !strings.EqualFold(a.Scheme, b.Scheme) {
		return false
	}
	if !strings.EqualFold(a.Hostname(), b.Hostname()) {
		return false
	}
	return effectivePort(a) == effectivePort(b)
}

func effectivePort(u *url.URL) string {
	if port := u.Port(); port != "" {
		return port
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return "443"
	case "http":
		return "80"
	default:
		return ""
	}
}

func stripUpstreamBasePath(targetEscaped, baseEscaped string) (string, bool) {
	basePrefix := strings.TrimSuffix(baseEscaped, "/")
	if basePrefix == "" {
		return targetEscaped, true
	}
	if !strings.HasPrefix(targetEscaped, basePrefix+"/") {
		return "", false
	}
	return strings.TrimPrefix(targetEscaped, basePrefix), true
}

func parseGitSmartHTTPPath(restEscaped string, policy Policy) (repo, subPath string, err error) {
	if strings.ContainsAny(restEscaped, "\x00\r\n\\") || hasEncodedGitPathDelimiter(restEscaped) || hasEncodedTraversal(restEscaped) {
		return "", "", &PolicyError{Code: "invalid_path", Message: "malformed git path"}
	}
	trimmed := strings.TrimPrefix(restEscaped, "/")
	if trimmed == "" {
		return "", "", &PolicyError{Code: "invalid_git_route", Message: "invalid git smart HTTP path"}
	}
	parts := strings.Split(trimmed, "/")
	if len(parts) < 3 {
		return "", "", &PolicyError{Code: "invalid_git_route", Message: "invalid git smart HTTP path"}
	}
	for _, part := range parts {
		if part == "" || segmentDecodesToSlash(part) {
			return "", "", &PolicyError{Code: "invalid_path", Message: "malformed git path"}
		}
	}
	repo, err = policy.CheckRepo(parts[0] + "/" + parts[1])
	if err != nil {
		return "", "", err
	}
	return repo, strings.Join(parts[2:], "/"), nil
}

func hasEncodedGitPathDelimiter(raw string) bool {
	lower := strings.ToLower(raw)
	return strings.Contains(lower, "%2f") ||
		strings.Contains(lower, "%5c") ||
		strings.Contains(lower, "%00") ||
		strings.Contains(lower, "%252f") ||
		strings.Contains(lower, "%255c")
}

func validateGitInfoRefsQuery(rawQuery string, readOnlySweep bool) (service, canonicalQuery string, err error) {
	if rawQuery == "" {
		return "", "", &PolicyError{Code: "unsupported_git_service", Message: "git info/refs requires a single service query parameter"}
	}
	if strings.ContainsAny(rawQuery, "&;\x00\r\n") {
		return "", "", &PolicyError{Code: "invalid_git_query", Message: "malformed git smart HTTP query string"}
	}
	values, parseErr := url.ParseQuery(rawQuery)
	if parseErr != nil {
		return "", "", &PolicyError{Code: "invalid_git_query", Message: "malformed git smart HTTP query string"}
	}
	if len(values) != 1 {
		return "", "", &PolicyError{Code: "invalid_git_query", Message: "only a single service query parameter is allowed on info/refs"}
	}
	services, ok := values["service"]
	if !ok || len(services) != 1 {
		return "", "", &PolicyError{Code: "invalid_git_query", Message: "duplicate or missing service query parameter"}
	}
	service = services[0]
	switch service {
	case "git-upload-pack":
		// Read-only fetch/clone is allowed even in read_only_sweep.
	case "git-receive-pack":
		if readOnlySweep {
			return "", "", &PolicyError{Code: "read_only_sweep", Message: "git push discovery is forbidden in read_only_sweep mode"}
		}
	default:
		return "", "", &PolicyError{Code: "unsupported_git_service", Message: "only git-upload-pack and git-receive-pack are allowed"}
	}
	return service, "service=" + url.QueryEscape(service), nil
}
