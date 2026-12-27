// Package credentialvault implements the local encrypted Fill-Not-Reveal
// credential vault, domain-binding verification, RFC 6238 TOTP generation,
// and memory-scrubbing primitives.
package credentialvault

import (
	"errors"
	"fmt"
	"net"
	"net/url"
	"path"
	"strings"

	"golang.org/x/net/idna"
	"golang.org/x/net/publicsuffix"
)

var (
	// ErrInvalidDomain indicates a malformed or overly broad domain binding pattern.
	ErrInvalidDomain = errors.New("invalid vault domain binding")
	// ErrDomainMismatch indicates the active page URL does not match the bound domain whitelist.
	ErrDomainMismatch = errors.New("active page domain does not match bound vault domains")
)

// NormalizeDomainPattern canonicalizes one user-configured domain binding
// pattern (for example "erp.acme.com" or "*.acme.com"). It rejects schemes,
// paths, ports, userinfo, control characters, wildcard IPs, and wildcard
// public suffixes such as "*.com" or "*.co.uk".
func NormalizeDomainPattern(raw string) (string, error) {
	if hasControlChars(raw) {
		return "", fmt.Errorf("%w: control characters are not allowed", ErrInvalidDomain)
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 255 {
		return "", fmt.Errorf("%w: domain cannot be empty or exceed 255 characters", ErrInvalidDomain)
	}
	if ip := net.ParseIP(trimmed); ip != nil {
		if ip.IsLoopback() {
			return ip.String(), nil
		}
		return "", fmt.Errorf("%w: raw IP addresses are restricted to loopback hosts", ErrInvalidDomain)
	}
	if strings.ContainsAny(trimmed, " \t\r\n/@:?#\\") {
		return "", fmt.Errorf("%w: domain must be a bare host or *.domain pattern without scheme, port, or path", ErrInvalidDomain)
	}

	wildcard := false
	hostPart := trimmed
	if strings.HasPrefix(hostPart, "*.") {
		wildcard = true
		hostPart = hostPart[2:]
	}
	if strings.Contains(hostPart, "*") {
		return "", fmt.Errorf("%w: wildcard is only permitted as a single leading '*.' label", ErrInvalidDomain)
	}

	hostPart = strings.TrimSuffix(hostPart, ".")
	if hostPart == "" {
		return "", fmt.Errorf("%w: empty hostname", ErrInvalidDomain)
	}

	if ip := net.ParseIP(hostPart); ip != nil {
		if wildcard {
			return "", fmt.Errorf("%w: wildcard IP addresses are not permitted", ErrInvalidDomain)
		}
		if ip.IsLoopback() {
			return ip.String(), nil
		}
		return "", fmt.Errorf("%w: raw IP addresses are restricted to loopback hosts", ErrInvalidDomain)
	}

	asciiHost, err := idna.Lookup.ToASCII(strings.ToLower(hostPart))
	if err != nil || asciiHost == "" {
		return "", fmt.Errorf("%w: invalid DNS hostname", ErrInvalidDomain)
	}
	if !isValidDNSName(asciiHost) {
		return "", fmt.Errorf("%w: malformed hostname labels", ErrInvalidDomain)
	}

	if asciiHost == "localhost" {
		if wildcard {
			return "", fmt.Errorf("%w: wildcard localhost is not permitted", ErrInvalidDomain)
		}
		return "localhost", nil
	}

	if wildcard {
		// Ensure the wildcard base is at least an eTLD+1 registrable domain so
		// patterns like "*.com" or "*.co.uk" are rejected.
		etldPlusOne, etldErr := publicsuffix.EffectiveTLDPlusOne(asciiHost)
		if etldErr != nil || etldPlusOne == "" {
			return "", fmt.Errorf("%w: wildcard domain must include a registrable domain", ErrInvalidDomain)
		}
		return "*." + asciiHost, nil
	}
	return asciiHost, nil
}

// NormalizeDomainList normalizes and deduplicates a slice of domain patterns.
func NormalizeDomainList(raw []string) ([]string, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		if strings.TrimSpace(item) == "" {
			continue
		}
		norm, err := NormalizeDomainPattern(item)
		if err != nil {
			return nil, err
		}
		if _, dup := seen[norm]; dup {
			continue
		}
		seen[norm] = struct{}{}
		out = append(out, norm)
	}
	return out, nil
}

// ExtractVerifiedHost parses a live browser page URL and returns its canonical
// ASCII hostname. Non-HTTP(S) schemes, plaintext http:// on non-loopback hosts,
// URLs with embedded userinfo, empty hosts, and malformed hostnames are strictly
// rejected.
func ExtractVerifiedHost(rawURL string) (string, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return "", fmt.Errorf("%w: active browser page URL is empty", ErrDomainMismatch)
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("%w: active browser page URL is malformed", ErrDomainMismatch)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "https" && scheme != "http" {
		return "", fmt.Errorf("%w: unsupported URL scheme %q", ErrDomainMismatch, scheme)
	}
	if parsed.User != nil {
		return "", fmt.Errorf("%w: URLs with embedded userinfo are rejected", ErrDomainMismatch)
	}
	if _, portErr := canonicalizeVerifiedPort(scheme, parsed.Port()); portErr != nil {
		return "", portErr
	}
	rawHost := strings.TrimSuffix(strings.TrimSpace(parsed.Hostname()), ".")
	if rawHost == "" {
		return "", fmt.Errorf("%w: active browser page has no host", ErrDomainMismatch)
	}
	if ip := net.ParseIP(rawHost); ip != nil {
		if ip.IsLoopback() {
			return ip.String(), nil
		}
		return "", fmt.Errorf("%w: non-loopback IP hosts are rejected", ErrDomainMismatch)
	}
	asciiHost, err := idna.Lookup.ToASCII(strings.ToLower(rawHost))
	if err != nil || asciiHost == "" || !isValidDNSName(asciiHost) {
		return "", fmt.Errorf("%w: active browser page host is invalid", ErrDomainMismatch)
	}
	if scheme == "http" && asciiHost != "localhost" {
		return "", fmt.Errorf("%w: plaintext http:// is rejected for non-loopback host %q; https:// is required", ErrDomainMismatch, asciiHost)
	}
	return asciiHost, nil
}

// MatchExpectedPageURL strictly verifies that liveURL matches expectedURL on
// scheme, canonical host, effective port, and (when expectedURL carries a
// non-root path) cleaned path. Both URLs must pass ExtractVerifiedHost.
func MatchExpectedPageURL(liveURL, expectedURL string) error {
	liveHost, err := ExtractVerifiedHost(liveURL)
	if err != nil {
		return err
	}
	expectedHost, err := ExtractVerifiedHost(expectedURL)
	if err != nil {
		return err
	}
	liveParsed, err := url.Parse(strings.TrimSpace(liveURL))
	if err != nil {
		return fmt.Errorf("%w: active browser page URL is malformed", ErrDomainMismatch)
	}
	expectedParsed, err := url.Parse(strings.TrimSpace(expectedURL))
	if err != nil {
		return fmt.Errorf("%w: expected page URL is malformed", ErrDomainMismatch)
	}
	liveScheme := strings.ToLower(liveParsed.Scheme)
	expectedScheme := strings.ToLower(expectedParsed.Scheme)
	if liveScheme != expectedScheme {
		return fmt.Errorf("%w: active page scheme %q does not match expected %q", ErrDomainMismatch, liveScheme, expectedScheme)
	}
	if liveHost != expectedHost {
		return fmt.Errorf("%w: active page host %q does not match expected %q", ErrDomainMismatch, liveHost, expectedHost)
	}
	if effectiveURLPort(liveScheme, liveParsed.Port()) != effectiveURLPort(expectedScheme, expectedParsed.Port()) {
		return fmt.Errorf("%w: active page port does not match expected page URL", ErrDomainMismatch)
	}
	if err := validateSafeExpectedURLPath(liveParsed); err != nil {
		return err
	}
	if err := validateSafeExpectedURLPath(expectedParsed); err != nil {
		return err
	}
	expectedPath := normalizeExpectedURLPath(expectedParsed.Path)
	if expectedPath != "" {
		livePath := normalizeExpectedURLPath(liveParsed.Path)
		if livePath != expectedPath {
			return fmt.Errorf("%w: active page path does not match expected page URL", ErrDomainMismatch)
		}
	}
	return nil
}

func validateSafeExpectedURLPath(u *url.URL) error {
	escaped := u.EscapedPath()
	lowerEscaped := strings.ToLower(escaped)
	if strings.Contains(lowerEscaped, "%2f") || strings.Contains(lowerEscaped, "%5c") ||
		strings.ContainsRune(escaped, '\\') || strings.ContainsRune(u.Path, '\\') {
		return fmt.Errorf("%w: page URL path contains forbidden separator encoding", ErrDomainMismatch)
	}
	for _, seg := range strings.Split(escaped, "/") {
		if seg == "." || seg == ".." {
			return fmt.Errorf("%w: page URL path contains forbidden dot segment", ErrDomainMismatch)
		}
		unescaped, err := url.PathUnescape(seg)
		if err != nil || unescaped == "." || unescaped == ".." || strings.ContainsAny(unescaped, `/\`) {
			return fmt.Errorf("%w: page URL path contains forbidden encoded traversal segment", ErrDomainMismatch)
		}
	}
	for _, seg := range strings.Split(u.Path, "/") {
		if seg == "." || seg == ".." {
			return fmt.Errorf("%w: page URL path contains forbidden dot segment", ErrDomainMismatch)
		}
	}
	return nil
}

func effectiveURLPort(scheme, rawPort string) string {
	port, err := canonicalizeVerifiedPort(scheme, rawPort)
	if err != nil {
		return ""
	}
	return port
}

func normalizeExpectedURLPath(rawPath string) string {
	if rawPath == "" || rawPath == "/" {
		return ""
	}
	cleaned := path.Clean(rawPath)
	if cleaned == "/" || cleaned == "." {
		return ""
	}
	return cleaned
}

// MatchDomain reports whether a live browser page URL strictly matches one
// normalized domain pattern (exact host or single-leading wildcard subdomain).
func MatchDomain(pageURL, pattern string) bool {
	host, err := ExtractVerifiedHost(pageURL)
	if err != nil {
		return false
	}
	normPattern, err := NormalizeDomainPattern(pattern)
	if err != nil {
		return false
	}
	return hostMatchesPattern(host, normPattern)
}

// MatchAnyDomain reports whether pageURL matches at least one pattern in the
// entry's bound domain whitelist. An empty whitelist never matches.
func MatchAnyDomain(pageURL string, patterns []string) (string, bool) {
	if len(patterns) == 0 {
		return "", false
	}
	host, err := ExtractVerifiedHost(pageURL)
	if err != nil {
		return "", false
	}
	for _, pat := range patterns {
		normPat, patErr := NormalizeDomainPattern(pat)
		if patErr != nil {
			continue
		}
		if hostMatchesPattern(host, normPat) {
			return host, true
		}
	}
	return host, false
}

// HostMatchesQuery reports whether an entry's domain list matches a query host
// or URL for metadata filtering (for example vault_list(domain="erp.acme.com")).
func HostMatchesQuery(query string, patterns []string) bool {
	trimmed := strings.TrimSpace(query)
	if trimmed == "" {
		return true
	}
	if strings.Contains(trimmed, "://") {
		_, ok := MatchAnyDomain(trimmed, patterns)
		return ok
	}
	normHost, err := NormalizeDomainPattern(trimmed)
	if err != nil {
		return false
	}
	return matchDomainQuery(normHost, patterns)
}

func hostMatchesPattern(host, normPattern string) bool {
	if strings.HasPrefix(normPattern, "*.") {
		suffix := normPattern[1:] // ".acme.com"
		// Require at least one subdomain label before suffix; apex "acme.com"
		// does not match "*.acme.com" unless explicitly bound.
		return len(host) > len(suffix) && strings.HasSuffix(host, suffix)
	}
	return host == normPattern
}

func isValidDNSName(host string) bool {
	if len(host) == 0 || len(host) > 253 || isNumericOrHexFinalLabel(host) {
		return false
	}
	labels := strings.Split(host, ".")
	for _, label := range labels {
		if len(label) == 0 || len(label) > 63 {
			return false
		}
		if label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for i := 0; i < len(label); i++ {
			c := label[i]
			if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
				return false
			}
		}
	}
	return true
}
