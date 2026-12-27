package unifiedgateway

import (
	"crypto/subtle"
	"net"
	"net/http"
	"net/netip"
	"os"
	"strconv"
	"strings"
)

// isOriginAllowed rejects browser cross-origin requests fail-closed across ALL
// Origin header values so web pages cannot probe or invoke 127.0.0.1:<port> via CSRF.
func isOriginAllowed(r *http.Request) bool {
	for _, val := range r.Header.Values("Origin") {
		if strings.TrimSpace(val) != "" {
			return false
		}
	}
	return true
}

// isHostAllowed prevents DNS rebinding attacks by allowing only loopback hosts
// (and, when LAN sharing is effectively active, ONLY this host's actually bound
// LAN/Tailscale IPs or local OS hostname).
func isHostAllowed(hostHeader string, listenPort int, lanEffective bool, boundLANIPs []string) bool {
	trimmed := strings.TrimSpace(hostHeader)
	if trimmed == "" {
		return false
	}
	host := trimmed
	port := ""
	if h, p, err := net.SplitHostPort(trimmed); err == nil {
		host = h
		port = p
	} else if strings.HasPrefix(trimmed, "[") && strings.HasSuffix(trimmed, "]") {
		host = trimmed[1 : len(trimmed)-1]
	}
	if port != "" && listenPort > 0 && port != strconv.Itoa(listenPort) {
		return false
	}
	normalized := strings.TrimRight(strings.ToLower(strings.TrimSpace(host)), ".")
	if normalized == "127.0.0.1" || normalized == "localhost" {
		return true
	}
	if !lanEffective {
		return false
	}
	if addr, err := netip.ParseAddr(normalized); err == nil {
		addr = addr.Unmap()
		if addr.IsLoopback() {
			return true
		}
		addrStr := addr.String()
		for _, ip := range boundLANIPs {
			if ip == addrStr {
				return true
			}
		}
		return false
	}
	if localHost, err := os.Hostname(); err == nil {
		lh := strings.TrimRight(strings.ToLower(strings.TrimSpace(localHost)), ".")
		if lh != "" && (normalized == lh || normalized == lh+".local") {
			return true
		}
	}
	return false
}

// classifyPeer validates the TCP peer IP against loopback vs LAN sharing policy
// and returns the networkactivity boundary ("local" or "lan") when permitted.
func classifyPeer(remoteAddr string, lanEffective bool) (boundary string, allowed bool) {
	host, _, err := net.SplitHostPort(strings.TrimSpace(remoteAddr))
	if err != nil {
		host = strings.TrimSpace(remoteAddr)
	}
	host = strings.TrimPrefix(strings.TrimSuffix(host, "]"), "[")
	if idx := strings.IndexByte(host, '%'); idx >= 0 {
		host = host[:idx]
	}
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return "blocked", false
	}
	addr = addr.Unmap()
	if addr.IsLoopback() {
		return "local", true
	}
	if !lanEffective {
		return "blocked", false
	}
	if isBenchmarkOrProxyTunIPv4(addr) || addr.IsLinkLocalUnicast() || addr.IsMulticast() || addr.IsUnspecified() {
		return "blocked", false
	}
	if addr.IsPrivate() || isTailscaleIPv4(addr) || isIPv6ULA(addr) {
		return "lan", true
	}
	return "blocked", false
}

// extractAPIKey reads Bearer token from Authorization or raw key from x-api-key.
func extractAPIKey(r *http.Request) string {
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
		if tok := strings.TrimSpace(auth[7:]); tok != "" {
			return tok
		}
	}
	if xKey := strings.TrimSpace(r.Header.Get("x-api-key")); xKey != "" {
		return xKey
	}
	return ""
}

// hasValidAPIKey verifies the request API key against expectedKey in constant time.
func hasValidAPIKey(r *http.Request, expectedKey string) bool {
	expected := strings.TrimSpace(expectedKey)
	if expected == "" {
		return false
	}
	provided := extractAPIKey(r)
	if provided == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) == 1
}

// authenticate enforces constant-time key verification and reports both whether
// the request is permitted and whether it presented a valid gateway API key.
// LAN requests and any configuration with LANEnabled==true ALWAYS require a
// valid non-empty key (fail-closed). Loopback-only unauthenticated access is
// permitted solely when LANEnabled==false AND AllowUnauthenticatedLocalhost==true.
func authenticate(r *http.Request, boundary string, cfg Config, expectedKey string) (allowed bool, authenticated bool) {
	authenticated = hasValidAPIKey(r, expectedKey)
	if authenticated {
		return true, true
	}
	if boundary == listenerBoundaryLocal && !cfg.EffectiveAuthRequired() {
		return true, false
	}
	return false, false
}
