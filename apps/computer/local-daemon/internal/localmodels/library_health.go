package localmodels

import (
	"context"
	"net"
	"net/url"
	"strconv"
	"strings"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func normalizeEndpointURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return strings.TrimRight(trimmed, "/")
	}
	parsed.Scheme = strings.ToLower(parsed.Scheme)
	parsed.Host = strings.ToLower(parsed.Host)
	parsed.Path = strings.TrimRight(parsed.Path, "/")
	parsed.RawPath = ""
	return parsed.String()
}

func sameEndpointRoot(a, b string) bool {
	ra := strings.TrimSuffix(normalizeEndpointURL(a), "/v1")
	rb := strings.TrimSuffix(normalizeEndpointURL(b), "/v1")
	return ra != "" && ra == rb
}

// parseLoopbackHTTPURL accepts only direct HTTP loopback URLs so probes never
// leave the Computer or resolve through proxies.
func parseLoopbackHTTPURL(raw string, requirePort bool) (*url.URL, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.ContainsAny(trimmed, "?#\\") {
		return nil, false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme != "http" || parsed.Host == "" || parsed.User != nil ||
		parsed.ForceQuery || parsed.RawQuery != "" || parsed.Fragment != "" {
		return nil, false
	}
	if portStr := parsed.Port(); requirePort {
		if portStr == "" {
			return nil, false
		}
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 {
			return nil, false
		}
	} else if portStr != "" {
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 {
			return nil, false
		}
	}
	host := parsed.Hostname()
	if !strings.EqualFold(host, "localhost") {
		ip := net.ParseIP(host)
		if ip == nil || !ip.IsLoopback() {
			return nil, false
		}
	}
	parsed.Path = strings.TrimRight(parsed.Path, "/")
	parsed.RawPath = ""
	return parsed, true
}

// validatedLoopbackURL validates rawURL as a direct loopback HTTP URL with an
// explicit port and returns it normalized without a trailing slash, or "" when
// empty, invalid, or not on loopback.
func validatedLoopbackURL(rawURL string) string {
	parsed, ok := parseLoopbackHTTPURL(rawURL, true)
	if !ok {
		return ""
	}
	return parsed.Scheme + "://" + parsed.Host + parsed.Path
}

// loopbackHealthURL parses rawURL as a loopback HTTP endpoint with an explicit
// port and returns its /health URL, or an empty string when rawURL is empty,
// invalid, or not on loopback. When stripV1 is true, a trailing /v1 segment is
// removed first, matching localmodels' own engine health check.
func loopbackHealthURL(rawURL string, stripV1 bool) string {
	parsed, ok := parseLoopbackHTTPURL(rawURL, true)
	if !ok {
		return ""
	}
	path := parsed.Path
	if stripV1 {
		path = strings.TrimSuffix(path, "/v1")
	}
	return parsed.Scheme + "://" + parsed.Host + path + "/health"
}

// probeHealth checks a validated loopback /health URL with a 300ms timeout and
// no proxy, respecting Library.healthCheck when injected by tests.
func (l *Library) probeHealth(ctx context.Context, healthURL string) bool {
	if healthURL == "" {
		return false
	}
	probeCtx, cancel := context.WithTimeout(ctx, fastPathHealthTimeout)
	defer cancel()
	if l != nil && l.healthCheck != nil {
		return l.healthCheck(probeCtx, healthURL)
	}
	return gatewayAnswers(probeCtx, healthURL)
}

// resolvedCachedHealthURL returns the validated loopback health probe URL for
// a cached loaded row, preferring an explicit loopback health_url recorded from
// runtime-index.json when its base URL matches row.Endpoint.BaseURL.
func (l *Library) resolvedCachedHealthURL(row wire.LocalModel) string {
	if row.Endpoint == nil || row.Endpoint.BaseURL == "" {
		return ""
	}
	fallback := loopbackHealthURL(row.Endpoint.BaseURL, true)
	if fallback == "" {
		return ""
	}
	if l != nil && row.ID != "" {
		base := normalizeEndpointURL(row.Endpoint.BaseURL)
		l.mu.Lock()
		entry, ok := l.healthURLs[row.ID]
		l.mu.Unlock()
		if ok && entry.baseURL == base && entry.healthURL != "" {
			return entry.healthURL
		}
	}
	return fallback
}

// cachedLoadedHealthy validates the bound Kit load, or the legacy loopback endpoint.
// Used only on the cached fast path to decide whether to run library status;
// for pluggable oMLX backends it runs two-level /health + /admin/api/activity
// stall detection rather than trusting /health alone.
func (l *Library) cachedLoadedHealthy(ctx context.Context, row wire.LocalModel) bool {
	if l != nil && isOMLXOrMLXEngine(row.Engine) {
		for _, backend := range l.backends {
			if unloadable, ok := backend.(IdleUnloadableBackend); ok {
				if unloadable.HandlesModel(row) {
					return backend.Healthy(ctx)
				}
				continue
			}
			if backend.Name() == row.Engine {
				return backend.Healthy(ctx)
			}
		}
	}
	if l.currentTool().ownsLifecycle() {
		l.mu.Lock()
		var bound DirectPiModelSpec
		for _, spec := range l.specs {
			if spec.libraryID == row.ID && spec.kit != nil && !spec.kitExited() {
				bound = spec
				break
			}
		}
		l.mu.Unlock()
		if bound.kit == nil {
			return false
		}
		matched, _ := bound.matchesLiveRuntime(ctx)
		return matched
	}
	healthURL := l.resolvedCachedHealthURL(row)
	if healthURL == "" {
		return false
	}
	return l.probeHealth(ctx, healthURL)
}

// needsUnloadBeforeLoadLocked reports whether modelID holds a stale failed
// record whose engine health check failed and must be reset to idle before
// reloading. The caller must hold l.mu.
func (l *Library) needsUnloadBeforeLoadLocked(modelID string) bool {
	row := l.rowLocked(func(model wire.LocalModel) bool { return model.ID == modelID })
	if row == nil {
		return false
	}
	return row.State == "failed" && row.Error != nil && row.Error.Code == "HEALTH_CHECK_FAILED"
}
