package daemon

import (
	"context"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

type localModelOMLXBackendsProvider interface {
	OMLXBackends() []*localmodels.OMLXBackend
}

type daemonOMLXRequestController struct {
	provider localModelOMLXBackendsProvider
}

func (d *Daemon) omlxRequestController() native.OMLXRequestController {
	if d == nil || d.localModels == nil {
		return nil
	}
	provider, ok := d.localModels.(localModelOMLXBackendsProvider)
	if !ok {
		return nil
	}
	return &daemonOMLXRequestController{provider: provider}
}

func parseCanonicalOMLXURL(raw string) (origin, path string, ok bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.ContainsAny(trimmed, "?#") {
		return "", "", false
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Opaque != "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return "", "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", "", false
	}
	if strings.HasSuffix(u.Host, ":") {
		return "", "", false
	}
	host := strings.ToLower(u.Hostname())
	if host == "" {
		return "", "", false
	}
	if addr, parseErr := netip.ParseAddr(host); parseErr == nil {
		host = addr.String()
	}

	portStr := u.Port()
	if portStr != "" {
		for i := 0; i < len(portStr); i++ {
			if portStr[i] < '0' || portStr[i] > '9' {
				return "", "", false
			}
		}
		portNum, parseErr := strconv.Atoi(portStr)
		if parseErr != nil || portNum < 1 || portNum > 65535 {
			return "", "", false
		}
		if (scheme == "http" && portNum == 80) || (scheme == "https" && portNum == 443) {
			portStr = ""
		} else {
			portStr = strconv.Itoa(portNum)
		}
	}

	var hostPort string
	switch {
	case portStr != "":
		hostPort = net.JoinHostPort(host, portStr)
	case strings.Contains(host, ":"):
		hostPort = "[" + host + "]"
	default:
		hostPort = host
	}

	return scheme + "://" + hostPort, strings.TrimRight(u.Path, "/"), true
}

func normalizeOMLXRoot(raw string) string {
	origin, path, ok := parseCanonicalOMLXURL(raw)
	if !ok {
		return ""
	}
	return origin + path
}

func normalizeOMLXOrigin(raw string) string {
	origin, path, ok := parseCanonicalOMLXURL(raw)
	if !ok {
		return ""
	}
	if len(path) >= 3 && strings.EqualFold(path[len(path)-3:], "/v1") {
		path = strings.TrimRight(path[:len(path)-3], "/")
	}
	return origin + path
}

func (c *daemonOMLXRequestController) matchBackend(baseURL string) *localmodels.OMLXBackend {
	if c == nil || c.provider == nil {
		return nil
	}
	wantPublished := normalizeOMLXOrigin(baseURL)
	wantRoot := normalizeOMLXRoot(baseURL)
	if wantPublished == "" || wantRoot == "" {
		return nil
	}
	backends := c.provider.OMLXBackends()
	// Pass 1: when baseURL carries a trailing "/v1" segment, prefer matching a
	// backend's published OpenAI URL (backend.BaseURL() + "/v1") across all
	// registered backends so sibling mounts such as "/custom" and "/custom/v1"
	// always route "/custom/v1" to "/custom" regardless of registration order.
	if wantPublished != wantRoot {
		for _, backend := range backends {
			if backend == nil {
				continue
			}
			backendBase := strings.TrimSpace(backend.BaseURL())
			if backendBase == "" {
				continue
			}
			if published := normalizeOMLXOrigin(backendBase + "/v1"); published != "" && published == wantPublished {
				return backend
			}
		}
	}
	// Pass 2: fall back to raw-root matching when baseURL is a bare root or no
	// backend's published OpenAI URL matched (for callers passing a bare
	// backend root whose own mount path ends in "/v1").
	for _, backend := range backends {
		if backend == nil {
			continue
		}
		backendBase := strings.TrimSpace(backend.BaseURL())
		if backendBase == "" {
			continue
		}
		if root := normalizeOMLXRoot(backendBase); root != "" && root == wantRoot {
			return backend
		}
	}
	return nil
}

func (c *daemonOMLXRequestController) PollPrefill(ctx context.Context, baseURL, requestID string) (native.OMLXPrefillSample, bool, error) {
	backend := c.matchBackend(baseURL)
	if backend == nil || backend.Telemetry() == nil {
		return native.OMLXPrefillSample{}, false, nil
	}
	activity, err := backend.Telemetry().FetchActivity(ctx)
	if err != nil {
		if localmodels.IsOMLXAdminPermanentError(err) {
			return native.OMLXPrefillSample{}, false, native.ErrOMLXAdminUnsupported
		}
		return native.OMLXPrefillSample{}, false, err
	}
	entry, found := activity.FindPrefill(requestID)
	if !found {
		return native.OMLXPrefillSample{}, false, nil
	}
	return native.OMLXPrefillSample{
		RequestID: entry.RequestID,
		Processed: entry.Processed,
		Total:     entry.Total,
		Speed:     entry.Speed,
		Phase:     entry.Phase,
	}, true, nil
}

func (c *daemonOMLXRequestController) AbortRequest(ctx context.Context, baseURL, servedID, requestID string) error {
	backend := c.matchBackend(baseURL)
	if backend == nil || !backend.CanAdminAbort() {
		return nil
	}
	return backend.AbortRequest(ctx, servedID, requestID)
}
