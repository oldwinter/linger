package config

import (
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
)

const (
	// WorldRadioMaxStreamURLLength caps persisted and playable World Radio stream URLs in bytes.
	WorldRadioMaxStreamURLLength = 2048
)

var (
	// ErrWorldRadioInvalidURL indicates a missing, oversized, or syntactically invalid stream URL.
	ErrWorldRadioInvalidURL = errors.New("config: invalid world radio stream URL")
	// ErrWorldRadioDisallowedScheme indicates a stream URL using a disallowed scheme.
	ErrWorldRadioDisallowedScheme = errors.New("config: disallowed world radio stream URL scheme")
	// ErrWorldRadioSSRFBlocked indicates a stream URL targeting a non-public, internal, metadata, or credentialed endpoint.
	ErrWorldRadioSSRFBlocked = errors.New("config: world radio stream target blocked by SSRF public-IP policy")
)

var (
	worldRadioCGNATPrefix     = netip.MustParsePrefix("100.64.0.0/10")
	worldRadioAlibabaIMDSAddr = netip.MustParseAddr("100.100.100.200")
	worldRadioAWSIPv6IMDSAddr = netip.MustParseAddr("fd00:ec2::254")
)

// worldRadioNonPublicPrefixes mirrors packages/secguard-go/netaddr's non-public
// CIDR list (CGNAT, special-use, link-local, translated/tunneled IPv6,
// benchmarking, documentation, and reserved ranges).
var worldRadioNonPublicPrefixes = []netip.Prefix{
	worldRadioCGNATPrefix,
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("169.254.0.0/16"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("::/96"),
	netip.MustParsePrefix("::ffff:0:0:0/96"),
	netip.MustParsePrefix("64:ff9b::/96"),
	netip.MustParsePrefix("64:ff9b:1::/48"),
	netip.MustParsePrefix("100::/64"),
	netip.MustParsePrefix("2001::/32"),
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("fec0::/10"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("2001:2::/48"),
	netip.MustParsePrefix("2001:10::/28"),
	netip.MustParsePrefix("2001:20::/28"),
	netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("3fff::/20"),
	netip.MustParsePrefix("5f00::/16"),
}

// ValidateWorldRadioStreamURL verifies that raw is a safe, publicly routable
// World Radio stream URL bounded to WorldRadioMaxStreamURLLength bytes, with
// no control characters, no embedded userinfo credentials, and no loopback,
// private, link-local, cloud metadata (IMDS), zoned IPv6, or non-canonical
// numeric IPv4 targets. When requireHTTPS is true, only https:// is allowed;
// otherwise https:// and http:// are allowed.
func ValidateWorldRadioStreamURL(raw string, requireHTTPS bool) (string, error) {
	trimmed := strings.Trim(raw, " ")
	if trimmed == "" {
		return "", fmt.Errorf("%w: stream URL is required", ErrWorldRadioInvalidURL)
	}
	if len(trimmed) > WorldRadioMaxStreamURLLength {
		return "", fmt.Errorf("%w: stream URL exceeds %d bytes", ErrWorldRadioInvalidURL, WorldRadioMaxStreamURLLength)
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] < 0x20 || trimmed[i] == 0x7f {
			return "", fmt.Errorf("%w: stream URL contains control characters", ErrWorldRadioInvalidURL)
		}
	}

	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" {
		if err != nil {
			return "", fmt.Errorf("%w: %w", ErrWorldRadioInvalidURL, err)
		}
		return "", fmt.Errorf("%w: stream URL must include a host", ErrWorldRadioInvalidURL)
	}

	scheme := strings.ToLower(parsed.Scheme)
	if requireHTTPS {
		if scheme != "https" {
			return "", fmt.Errorf("%w: stream URL must use https://", ErrWorldRadioDisallowedScheme)
		}
	} else if scheme != "https" && scheme != "http" {
		return "", fmt.Errorf("%w: stream URL must use https:// or http://", ErrWorldRadioDisallowedScheme)
	}

	if parsed.User != nil {
		return "", fmt.Errorf("%w: URL userinfo credentials are not allowed", ErrWorldRadioSSRFBlocked)
	}
	if strings.ContainsAny(parsed.Host, "\\@") {
		return "", fmt.Errorf("%w: malformed host authority", ErrWorldRadioInvalidURL)
	}
	if strings.Contains(parsed.Host, "%") {
		return "", fmt.Errorf("%w: zoned IP addresses are not allowed", ErrWorldRadioSSRFBlocked)
	}
	if rawPort := parsed.Port(); rawPort != "" {
		portNum, pErr := strconv.Atoi(rawPort)
		if pErr != nil || portNum < 1 || portNum > 65535 {
			return "", fmt.Errorf("%w: invalid port %q", ErrWorldRadioInvalidURL, rawPort)
		}
	}

	host := parsed.Hostname()
	if err := validateWorldRadioPublicHost(host); err != nil {
		return "", err
	}

	parsed.Scheme = scheme
	canonical := parsed.String()
	if len(canonical) > WorldRadioMaxStreamURLLength {
		return "", fmt.Errorf("%w: stream URL exceeds %d bytes", ErrWorldRadioInvalidURL, WorldRadioMaxStreamURLLength)
	}
	return canonical, nil
}

func validateWorldRadioPublicHost(rawHost string) error {
	trimmed := strings.TrimSpace(rawHost)
	if trimmed == "" {
		return fmt.Errorf("%w: stream URL must include a host", ErrWorldRadioInvalidURL)
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] <= 0x20 || trimmed[i] == 0x7f {
			return fmt.Errorf("%w: host contains whitespace or control characters", ErrWorldRadioInvalidURL)
		}
	}
	if strings.Contains(trimmed, "%") {
		return fmt.Errorf("%w: zoned IP addresses are not allowed", ErrWorldRadioSSRFBlocked)
	}

	normalized := normalizeWorldRadioHost(trimmed)
	if normalized == "" {
		return fmt.Errorf("%w: stream URL must include a host", ErrWorldRadioInvalidURL)
	}
	if isWorldRadioMetadataHostname(normalized) {
		return fmt.Errorf("%w: cloud metadata host %q is not allowed", ErrWorldRadioSSRFBlocked, normalized)
	}
	if addr, err := netip.ParseAddr(normalized); err == nil {
		if !isWorldRadioPublicIP(addr) {
			return fmt.Errorf("%w: non-public IP %s", ErrWorldRadioSSRFBlocked, addr.Unmap().String())
		}
		return nil
	}
	if strings.ContainsAny(normalized, ":[]") {
		return fmt.Errorf("%w: malformed IP literal host", ErrWorldRadioInvalidURL)
	}
	if isWorldRadioNonCanonicalNumericHost(normalized) {
		return fmt.Errorf("%w: non-canonical numeric IP host %q is not allowed", ErrWorldRadioSSRFBlocked, normalized)
	}
	if isWorldRadioLocalOrInternalHostname(normalized) {
		return fmt.Errorf("%w: local or internal host %q is not allowed", ErrWorldRadioSSRFBlocked, normalized)
	}
	if !strings.Contains(normalized, ".") {
		return fmt.Errorf("%w: single-label host %q is not publicly routable", ErrWorldRadioSSRFBlocked, normalized)
	}
	for _, label := range strings.Split(normalized, ".") {
		if label == "" {
			return fmt.Errorf("%w: malformed hostname %q", ErrWorldRadioInvalidURL, normalized)
		}
	}
	return nil
}

func normalizeWorldRadioHost(host string) string {
	trimmed := strings.TrimSpace(host)
	if len(trimmed) >= 2 && trimmed[0] == '[' && trimmed[len(trimmed)-1] == ']' {
		trimmed = trimmed[1 : len(trimmed)-1]
	}
	return strings.TrimRight(strings.ToLower(trimmed), ".")
}

func isWorldRadioPublicIP(addr netip.Addr) bool {
	if !addr.IsValid() || addr.Zone() != "" {
		return false
	}
	ip := addr.Unmap()
	if !ip.IsGlobalUnicast() ||
		ip.IsPrivate() ||
		ip.IsLoopback() ||
		ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() ||
		ip.IsInterfaceLocalMulticast() ||
		ip.IsMulticast() ||
		ip.IsUnspecified() ||
		ip == worldRadioAlibabaIMDSAddr ||
		ip == worldRadioAWSIPv6IMDSAddr {
		return false
	}
	for _, prefix := range worldRadioNonPublicPrefixes {
		if prefix.Contains(ip) {
			return false
		}
	}
	return true
}

func isWorldRadioMetadataHostname(normalized string) bool {
	switch normalized {
	case "metadata.google.internal",
		"metadata.goog",
		"instance-data.ec2.internal",
		"metadata.azure.internal",
		"metadata.aws.internal":
		return true
	default:
		return strings.HasSuffix(normalized, ".metadata.goog")
	}
}

func isWorldRadioLocalOrInternalHostname(normalized string) bool {
	if normalized == "" {
		return true
	}
	return normalized == "localhost" ||
		strings.HasSuffix(normalized, ".localhost") ||
		strings.HasSuffix(normalized, ".local") ||
		strings.HasSuffix(normalized, ".internal") ||
		strings.HasSuffix(normalized, ".home.arpa") ||
		isWorldRadioMetadataHostname(normalized)
}

func isWorldRadioNonCanonicalNumericHost(normalized string) bool {
	if normalized == "" {
		return false
	}
	if _, err := netip.ParseAddr(normalized); err == nil {
		return false
	}
	parts := strings.Split(normalized, ".")
	if len(parts) < 1 || len(parts) > 4 {
		return false
	}
	for _, part := range parts {
		if !isWorldRadioNumericIPLabel(part) {
			return false
		}
	}
	return true
}

func isWorldRadioNumericIPLabel(label string) bool {
	if label == "" {
		return false
	}
	if strings.HasPrefix(label, "0x") {
		if len(label) == 2 {
			return false
		}
		for i := 2; i < len(label); i++ {
			c := label[i]
			if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
				return false
			}
		}
		return true
	}
	for i := 0; i < len(label); i++ {
		if label[i] < '0' || label[i] > '9' {
			return false
		}
	}
	return true
}
