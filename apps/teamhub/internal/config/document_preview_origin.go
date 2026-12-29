package config

import (
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"

	"golang.org/x/net/publicsuffix"
)

// NormalizeHostname canonicalizes hostnames across preview isolation and Host
// matching checks by lowercasing, normalizing IP literals, and stripping at
// most one trailing DNS root dot from DNS hostnames. Malformed hostnames
// (empty, multi-dot "..", leading dot, trailing dot on IP literals, bracket
// errors, or invalid characters) return "".
func NormalizeHostname(host string) string {
	normalized, ok := normalizeHostnameStrict(host)
	if !ok {
		return ""
	}
	return normalized
}

func normalizeHostnameStrict(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	if strings.HasPrefix(trimmed, "[") || strings.HasSuffix(trimmed, "]") {
		inner, ok := strings.CutPrefix(trimmed, "[")
		if !ok {
			return "", false
		}
		inner, ok = strings.CutSuffix(inner, "]")
		if !ok {
			return "", false
		}
		addr, err := netip.ParseAddr(inner)
		if err != nil || !addr.Is6() || addr.Zone() != "" {
			return "", false
		}
		return addr.String(), true
	}
	if addr, err := netip.ParseAddr(trimmed); err == nil {
		if addr.Zone() != "" {
			return "", false
		}
		return addr.String(), true
	}
	if strings.HasSuffix(trimmed, "..") {
		return "", false
	}
	candidate, hadTrailingDot := strings.CutSuffix(trimmed, ".")
	if candidate == "" || strings.HasPrefix(candidate, ".") || strings.Contains(candidate, "..") {
		return "", false
	}
	// Fold strictly within ASCII and reject any non-ASCII or non-hostname bytes.
	var normalized strings.Builder
	normalized.Grow(len(candidate))
	for i := 0; i < len(candidate); i++ {
		b := candidate[i]
		if b >= 'A' && b <= 'Z' {
			b += 'a' - 'A'
		}
		isAlpha := b >= 'a' && b <= 'z'
		isDigit := b >= '0' && b <= '9'
		if !isAlpha && !isDigit && b != '-' && b != '.' && b != '_' {
			return "", false
		}
		normalized.WriteByte(b)
	}
	lower := normalized.String()
	// Reject IP literals disguised with a trailing DNS root dot (e.g. "127.0.0.1.").
	if hadTrailingDot {
		if _, err := netip.ParseAddr(lower); err == nil {
			return "", false
		}
	}
	return lower, true
}

// OriginHostHasTrailingDot reports whether raw is an HTTP(S) origin whose raw
// hostname ends with a trailing DNS dot (such as "https://app.example.com.").
func OriginHostHasTrailingDot(raw string) bool {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Host == "" {
		return false
	}
	return strings.HasSuffix(strings.TrimSpace(parsed.Hostname()), ".")
}

func parseOriginURL(raw string) (*url.URL, string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.Contains(trimmed, ",") {
		return nil, "", false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" || parsed.User != nil ||
		(parsed.Path != "" && parsed.Path != "/") ||
		parsed.RawQuery != "" || parsed.ForceQuery || parsed.Fragment != "" ||
		strings.Contains(trimmed, "#") ||
		(parsed.Scheme != "http" && parsed.Scheme != "https") {
		return nil, "", false
	}
	canonical, ok := canonicalOrigin(parsed)
	if !ok {
		return nil, "", false
	}
	return parsed, canonical, true
}

func canonicalOrigin(parsed *url.URL) (string, bool) {
	if parsed == nil || parsed.Host == "" || parsed.User != nil ||
		parsed.RawQuery != "" || parsed.ForceQuery || parsed.Fragment != "" ||
		strings.HasSuffix(parsed.Host, ":") {
		return "", false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", false
	}
	host, ok := normalizeHostnameStrict(parsed.Hostname())
	if !ok {
		return "", false
	}
	port := parsed.Port()
	if port != "" {
		portNum, err := strconv.Atoi(port)
		if err != nil || portNum < 1 || portNum > 65535 {
			return "", false
		}
	}
	if (scheme == "http" && port == "80") || (scheme == "https" && port == "443") {
		port = ""
	}
	if port != "" {
		return scheme + "://" + net.JoinHostPort(host, port), true
	}
	if strings.Contains(host, ":") {
		return scheme + "://[" + host + "]", true
	}
	return scheme + "://" + host, true
}

// ParseOrigin parses and canonicalizes a single absolute HTTP(S) origin.
func ParseOrigin(raw string) (string, error) {
	_, canonical, ok := parseOriginURL(raw)
	if !ok {
		return "", fmt.Errorf("invalid CORS origin %q: must be an absolute http(s) origin without credentials, path, query, or fragment", strings.TrimSpace(raw))
	}
	return canonical, nil
}

// ParseCORSAllowedOrigins parses and normalizes the exact HTTP(S) origin allowlist.
// TeamHub cross-origin requests can carry credentials, so wildcards, URL credentials, paths, queries, and fragments are rejected.
func ParseCORSAllowedOrigins(value string) ([]string, error) {
	parts := strings.Split(value, ",")
	origins := make([]string, 0, len(parts))
	seen := make(map[string]struct{}, len(parts))
	for _, part := range parts {
		canonical, err := ParseOrigin(part)
		if err != nil {
			return nil, err
		}
		if _, ok := seen[canonical]; ok {
			continue
		}
		seen[canonical] = struct{}{}
		origins = append(origins, canonical)
	}
	return origins, nil
}

// HasDistinctDocumentPreviewOrigin reports whether DocumentPreviewPublicOrigin
// is a valid HTTP(S) origin distinct from PublicWebURL (and not a same-port
// loopback alias of PublicWebURL). Unlike DocumentPreviewOriginIsIsolated,
// this stays true even when the preview origin shares a cookie site or CORS
// hostname with an allowed origin so CORS middleware always excludes it and
// blocks state-changing requests from it.
func (c Config) HasDistinctDocumentPreviewOrigin() bool {
	preview, previewCanonical, ok := parseOriginURL(c.DocumentPreviewPublicOrigin)
	if !ok {
		return false
	}
	web, webCanonical, ok := parseOriginURL(c.PublicWebURL)
	if !ok {
		return false
	}
	if previewCanonical == webCanonical {
		return false
	}
	previewHost, ok := normalizeHostnameStrict(preview.Hostname())
	if !ok {
		return false
	}
	webHost, ok := normalizeHostnameStrict(web.Hostname())
	if !ok {
		return false
	}
	if isLoopbackHostname(previewHost) && isLoopbackHostname(webHost) &&
		effectiveURLPort(preview) == effectiveURLPort(web) {
		return false
	}
	return true
}

// DocumentPreviewOriginIsIsolated reports whether DocumentPreviewPublicOrigin
// is strictly cookie- and site-isolated from PublicWebURL and every origin in
// CORSAllowedOrigins so previewed documents cannot share session cookies,
// perform cookie tossing across a shared registrable site (eTLD+1), or reach
// credentialed same-site endpoints of the main Linger application.
func (c Config) DocumentPreviewOriginIsIsolated() bool {
	preview, _, ok := parseOriginURL(c.DocumentPreviewPublicOrigin)
	if !ok {
		return false
	}
	web, _, ok := parseOriginURL(c.PublicWebURL)
	if !ok {
		return false
	}
	if !originsAreIsolated(preview, web) {
		return false
	}
	for _, rawEntry := range c.CORSAllowedOrigins {
		if strings.TrimSpace(rawEntry) == "" {
			continue
		}
		for _, part := range strings.Split(rawEntry, ",") {
			trimmed := strings.TrimSpace(part)
			if trimmed == "" {
				continue
			}
			allowed, _, ok := parseOriginURL(trimmed)
			if !ok {
				return false
			}
			if !originsAreIsolated(preview, allowed) {
				return false
			}
		}
	}
	return true
}

func originsAreIsolated(preview, other *url.URL) bool {
	previewHost, ok := normalizeHostnameStrict(preview.Hostname())
	if !ok {
		return false
	}
	otherHost, ok := normalizeHostnameStrict(other.Hostname())
	if !ok {
		return false
	}

	previewAddr, previewIsIP := parseUnmappedIP(previewHost)
	otherAddr, otherIsIP := parseUnmappedIP(otherHost)

	if previewIsIP && otherIsIP {
		// HTTP cookies are scoped by host rather than port; identical IP
		// addresses (including IPv4-mapped IPv6 equivalents) share cookies.
		if previewAddr == otherAddr {
			return false
		}
		if previewAddr.IsLoopback() && otherAddr.IsLoopback() &&
			effectiveURLPort(preview) == effectiveURLPort(other) {
			return false
		}
		return true
	}

	if previewIsIP || otherIsIP {
		if isLoopbackHost(previewHost, previewAddr, previewIsIP) &&
			isLoopbackHost(otherHost, otherAddr, otherIsIP) &&
			effectiveURLPort(preview) == effectiveURLPort(other) {
			return false
		}
		return true
	}

	if previewHost == otherHost {
		return false
	}
	if isLoopbackHostname(previewHost) && isLoopbackHostname(otherHost) &&
		effectiveURLPort(preview) == effectiveURLPort(other) {
		return false
	}
	if strings.HasSuffix(previewHost, "."+otherHost) || strings.HasSuffix(otherHost, "."+previewHost) {
		return false
	}

	previewSite, previewErr := publicsuffix.EffectiveTLDPlusOne(previewHost)
	otherSite, otherErr := publicsuffix.EffectiveTLDPlusOne(otherHost)
	if previewErr != nil {
		// Reject bare multi-label public suffixes such as "co.uk" or "github.io".
		if strings.Contains(previewHost, ".") {
			return false
		}
		return true
	}
	if otherErr == nil && previewSite == otherSite {
		return false
	}
	return true
}

func parseUnmappedIP(host string) (netip.Addr, bool) {
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return netip.Addr{}, false
	}
	return addr.Unmap(), true
}

func isLoopbackHost(host string, addr netip.Addr, isIP bool) bool {
	if isIP {
		return addr.IsLoopback()
	}
	return isLoopbackDNSName(host)
}

func isLoopbackHostname(host string) bool {
	if addr, ok := parseUnmappedIP(host); ok {
		return addr.IsLoopback()
	}
	return isLoopbackDNSName(host)
}

func isLoopbackDNSName(host string) bool {
	return host == "localhost" || strings.HasSuffix(host, ".localhost")
}

func effectiveURLPort(parsed *url.URL) string {
	if port := parsed.Port(); port != "" {
		return port
	}
	if strings.EqualFold(parsed.Scheme, "https") {
		return "443"
	}
	return "80"
}
