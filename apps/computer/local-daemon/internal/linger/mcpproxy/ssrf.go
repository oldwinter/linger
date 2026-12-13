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

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// ErrSSRFBlocked reports that an external MCP upstream URL or resolved network
// address violates SSRF or transport security constraints.
var ErrSSRFBlocked = errors.New("external MCP target address is blocked by SSRF policy")

// IsPublicIP reports whether addr is a globally routable public IP address,
// delegating to the shared secguard-go/netaddr classifier.
func IsPublicIP(addr netip.Addr) bool {
	return netaddr.IsPublicIP(addr)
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
	rawHost := parsed.Hostname()
	if netaddr.NormalizeHost(rawHost) == "" {
		return nil, fmt.Errorf("%w: URL host is required", ErrSSRFBlocked)
	}
	if !allowUnsafeForTest {
		if err := netaddr.ValidatePublicHostSyntax(rawHost); err != nil {
			return nil, fmt.Errorf("%w: %w", ErrSSRFBlocked, err)
		}
	}
	parsed.Scheme = scheme
	return parsed, nil
}

// NewSSRFGuardedTransport returns an HTTP transport whose dialer enforces
// public-IP checks at socket connection time so DNS rebinding cannot reach
// loopback, link-local, or private network services, and disables ambient
// proxy inheritance.
func NewSSRFGuardedTransport(allowUnsafeForTest bool) *http.Transport {
	dialer := &net.Dialer{
		Timeout:   15 * time.Second,
		KeepAlive: 30 * time.Second,
	}
	if !allowUnsafeForTest {
		dialer.Control = func(_, address string, _ syscall.RawConn) error {
			addrPort, err := netip.ParseAddrPort(address)
			if err != nil || !netaddr.IsPublicIP(addrPort.Addr()) {
				return ErrSSRFBlocked
			}
			return nil
		}
	}
	return airgap.GuardTransportInPlace(&http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			return dialer.DialContext(ctx, network, addr)
		},
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: requestTimeout,
		IdleConnTimeout:       60 * time.Second,
		MaxIdleConnsPerHost:   4,
	}, &networkactivity.Device, "mcp", "tool")
}
