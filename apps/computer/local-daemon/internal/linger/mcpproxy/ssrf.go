package mcpproxy

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"syscall"
	"time"
)

// ErrSSRFBlocked reports that an external MCP upstream URL or resolved network
// address violates SSRF or transport security constraints.
var ErrSSRFBlocked = errors.New("external MCP target address is blocked by SSRF policy")

// nonPublicPrefixes lists special-use IP ranges excluded beyond netip's
// built-in global unicast and private checks.
var nonPublicPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("169.254.0.0/16"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("::/96"),
	netip.MustParsePrefix("::ffff:0:0:0/96"),
	netip.MustParsePrefix("64:ff9b::/96"),
	netip.MustParsePrefix("64:ff9b:1::/48"),
	netip.MustParsePrefix("100::/64"),
	netip.MustParsePrefix("2001::/32"),
	netip.MustParsePrefix("2001:2::/48"),
	netip.MustParsePrefix("2001:10::/28"),
	netip.MustParsePrefix("2001:20::/28"),
	netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("fec0::/10"),
}

// IsPublicIP reports whether addr is a globally routable public IP address,
// rejecting loopback, private, link-local, metadata, CGNAT, multicast, zone-ID,
// and reserved ranges.
func IsPublicIP(addr netip.Addr) bool {
	if addr.Zone() != "" {
		return false
	}
	unmapped := addr.Unmap()
	if !unmapped.IsValid() || !unmapped.IsGlobalUnicast() || unmapped.IsPrivate() ||
		unmapped.IsLoopback() || unmapped.IsLinkLocalUnicast() || unmapped.IsLinkLocalMulticast() ||
		unmapped.IsMulticast() || unmapped.IsUnspecified() {
		return false
	}
	for _, prefix := range nonPublicPrefixes {
		if prefix.Contains(unmapped) {
			return false
		}
	}
	return true
}

// ValidateExternalMCPURL checks that rawURL is a valid external MCP endpoint
// URL without embedded credentials or fragments and obeys SSRF host rules.
// Unless allowUnsafeForTest is true, plain http and non-public/local hosts are
// rejected.
func ValidateExternalMCPURL(rawURL string, allowUnsafeForTest bool) (*url.URL, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" || len(trimmed) > 2048 {
		return nil, fmt.Errorf("%w: URL is empty or too long", ErrSSRFBlocked)
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("%w: invalid URL syntax", ErrSSRFBlocked)
	}
	if parsed.User != nil || parsed.Fragment != "" {
		return nil, fmt.Errorf("%w: URL must not include userinfo or fragment", ErrSSRFBlocked)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if allowUnsafeForTest {
		if scheme != "http" && scheme != "https" {
			return nil, fmt.Errorf("%w: scheme must be http or https", ErrSSRFBlocked)
		}
	} else if scheme != "https" {
		return nil, fmt.Errorf("%w: external MCP URL must use https", ErrSSRFBlocked)
	}
	host := strings.ToLower(strings.TrimRight(parsed.Hostname(), "."))
	if host == "" {
		return nil, fmt.Errorf("%w: URL host is required", ErrSSRFBlocked)
	}
	if !allowUnsafeForTest {
		if strings.Contains(host, "%") || isBlockedHostname(host) {
			return nil, fmt.Errorf("%w: host %q is not publicly routable", ErrSSRFBlocked, host)
		}
		if addr, parseErr := netip.ParseAddr(host); parseErr == nil {
			if !IsPublicIP(addr) {
				return nil, fmt.Errorf("%w: IP address %q is not publicly routable", ErrSSRFBlocked, host)
			}
		} else if isAlternativeIPv4Host(host) {
			return nil, fmt.Errorf("%w: non-canonical numeric IP host %q is not permitted", ErrSSRFBlocked, host)
		}
	}
	parsed.Scheme = scheme
	return parsed, nil
}

func isAlternativeIPv4Host(host string) bool {
	parts := strings.Split(host, ".")
	if len(parts) == 0 || len(parts) > 4 {
		return false
	}
	for _, part := range parts {
		if part == "" {
			return false
		}
		if strings.HasPrefix(part, "0x") {
			if len(part) == 2 {
				return false
			}
			for i := 2; i < len(part); i++ {
				c := part[i]
				if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
					return false
				}
			}
			continue
		}
		for i := 0; i < len(part); i++ {
			if part[i] < '0' || part[i] > '9' {
				return false
			}
		}
	}
	return true
}

func isBlockedHostname(host string) bool {
	if host == "localhost" || strings.HasSuffix(host, ".localhost") ||
		strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") ||
		strings.HasSuffix(host, ".home.arpa") || host == "metadata.google.internal" {
		return true
	}
	return false
}

// NewSSRFGuardedTransport returns an HTTP transport whose dialer enforces
// public-IP checks at socket connection time so DNS rebinding cannot reach
// loopback, link-local, or private network services.
func NewSSRFGuardedTransport(allowUnsafeForTest bool) *http.Transport {
	dialer := &net.Dialer{
		Timeout:   15 * time.Second,
		KeepAlive: 30 * time.Second,
	}
	if !allowUnsafeForTest {
		dialer.Control = func(_, address string, _ syscall.RawConn) error {
			addrPort, err := netip.ParseAddrPort(address)
			if err != nil || !IsPublicIP(addrPort.Addr()) {
				return ErrSSRFBlocked
			}
			return nil
		}
	}
	return &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			return dialer.DialContext(ctx, network, addr)
		},
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: requestTimeout,
		IdleConnTimeout:       60 * time.Second,
		MaxIdleConnsPerHost:   4,
	}
}
