// Package netguard enforces SSRF, cloud-IMDS, and plain-HTTP network policies
// for outbound HTTP requests initiated by the Local Computer Daemon.
package netguard

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

var (
	// ErrEmptyHost indicates a URL hostname is missing.
	ErrEmptyHost = errors.New("endpoint hostname is empty")
	// ErrMetadataHost indicates a hostname matches a cloud metadata service.
	ErrMetadataHost = errors.New("metadata endpoints are not allowed")
	// ErrDisallowedIP indicates an IP is link-local, multicast, unspecified, broadcast, or cloud IMDS.
	ErrDisallowedIP = errors.New("link-local, multicast, metadata and unspecified addresses are not allowed")
	// ErrPlainHTTPPublic indicates a plain HTTP request targeted a non-private address.
	ErrPlainHTTPPublic = errors.New("plain HTTP is allowed only for localhost and private network endpoints")
)

// IsDisallowedIP reports whether addr must never be dialed by outbound Daemon
// probes or proxies (invalid, IPv6 zone-scoped, link-local, multicast,
// unspecified, 0.0.0.0/8, benchmarking, reserved/broadcast, translated/tunneled
// IPv6 such as NAT64/6to4/Teredo, Alibaba IMDS, or AWS IPv6 IMDS).
func IsDisallowedIP(addr netip.Addr) bool {
	return netaddr.IsDisallowedMetadataOrSpecial(addr)
}

// IsPrivateIP reports whether addr is an allowed loopback, RFC1918/ULA private,
// or Tailscale/CGNAT address (excluding disallowed IMDS/link-local/zoned addresses).
func IsPrivateIP(addr netip.Addr) bool {
	return netaddr.IsPrivateIP(addr)
}

// IsPublicIP reports whether addr is a globally routable public unicast IP
// address, rejecting zoned, private, loopback, CGNAT, link-local, multicast,
// IMDS, translated/tunneled, documentation, and reserved ranges.
func IsPublicIP(addr netip.Addr) bool {
	return netaddr.IsPublicIP(addr)
}

// IsAlternativeIPv4Host reports whether host uses non-canonical numeric IPv4
// notation (dotless decimal/octal/hex integers such as 2852039166 or
// 0xa9fea9fe, or 2-4 part octal/hex dotted forms such as 0177.0.0.1).
func IsAlternativeIPv4Host(host string) bool {
	return netaddr.IsNonCanonicalNumericHost(host)
}

// ClassifyHost validates hostname against metadata/disallowed-IP rules and
// reports whether the hostname targets localhost or a private network.
func ClassifyHost(hostname string) (private bool, err error) {
	lowered := netaddr.NormalizeHost(hostname)
	if lowered == "" {
		return false, ErrEmptyHost
	}
	if strings.Contains(lowered, "%") {
		return false, ErrDisallowedIP
	}
	if addr, parseErr := netip.ParseAddr(lowered); parseErr == nil {
		if IsDisallowedIP(addr) {
			return false, ErrDisallowedIP
		}
		return IsPrivateIP(addr), nil
	}
	if IsAlternativeIPv4Host(lowered) {
		return false, ErrDisallowedIP
	}
	if netaddr.IsMetadataHostname(lowered) {
		return false, ErrMetadataHost
	}
	return lowered == "localhost" || strings.HasSuffix(lowered, ".local") || !strings.Contains(lowered, "."), nil
}

// ValidateDialAddr checks whether a single resolved IP address may be dialed.
func ValidateDialAddr(addr netip.Addr, requirePrivate bool) error {
	if IsDisallowedIP(addr) {
		return ErrDisallowedIP
	}
	if requirePrivate && !IsPrivateIP(addr) {
		return ErrPlainHTTPPublic
	}
	return nil
}

// FilterDialAddrs returns the subset of ips permitted under the dial policy.
// Filtering instead of rejecting an entire lookup on a single disallowed record
// keeps dual-stack mDNS .local hosts (private IPv4 + fe80:: link-local IPv6)
// working while never dialing a disallowed address.
func FilterDialAddrs(ips []netip.Addr, requirePrivate bool) ([]netip.Addr, error) {
	allowed := make([]netip.Addr, 0, len(ips))
	var firstErr error
	for _, ip := range ips {
		if err := ValidateDialAddr(ip, requirePrivate); err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		allowed = append(allowed, ip.Unmap())
	}
	if len(allowed) == 0 {
		if firstErr != nil {
			return nil, firstErr
		}
		return nil, errors.New("no allowed IP addresses resolved")
	}
	return allowed, nil
}

// PreferIPv4 orders IPv4 addresses ahead of IPv6 addresses while preserving the
// resolver order within each family. On Windows, localhost resolves to ::1
// before 127.0.0.1, so trying IPv4 first avoids the ~2s TCP RST stall against
// IPv4-only local servers (Ollama, LM Studio, local proxies).
func PreferIPv4(addrs []netip.Addr) []netip.Addr {
	return netaddr.PreferIPv4(addrs)
}

// DialContext returns a net.Dialer.DialContext wrapper that resolves hostnames
// and enforces ValidateDialAddr / FilterDialAddrs at connect time to prevent
// DNS rebinding and SSRF.
func DialContext(requirePrivate bool, timeout time.Duration) func(ctx context.Context, network, address string) (net.Conn, error) {
	dialer := &net.Dialer{
		Timeout:   timeout,
		KeepAlive: 30 * time.Second,
	}
	baseDial := func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		cleanHost := netaddr.NormalizeHost(host)
		if cleanHost == "" {
			return nil, ErrEmptyHost
		}
		if strings.Contains(cleanHost, "%") {
			return nil, ErrDisallowedIP
		}
		if ip, parseErr := netip.ParseAddr(cleanHost); parseErr == nil {
			if err := ValidateDialAddr(ip, requirePrivate); err != nil {
				return nil, err
			}
			return dialer.DialContext(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
		}
		if IsAlternativeIPv4Host(cleanHost) {
			return nil, ErrDisallowedIP
		}
		if netaddr.IsMetadataHostname(cleanHost) {
			return nil, ErrMetadataHost
		}
		ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		if err != nil {
			return nil, err
		}
		if len(ips) == 0 {
			return nil, fmt.Errorf("no IP addresses resolved for %s", host)
		}
		allowed, err := FilterDialAddrs(ips, requirePrivate)
		if err != nil {
			return nil, err
		}
		var lastErr error
		for _, ip := range PreferIPv4(allowed) {
			conn, dialErr := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
			if dialErr == nil {
				return conn, nil
			}
			lastErr = dialErr
		}
		return nil, lastErr
	}
	return airgap.WrapDialContext(baseDial, &networkactivity.Device, "model", "probe")
}

// NewHTTPClient builds an outbound HTTP client with redirects disabled,
// implicit environment proxy disabled (preventing HTTP_PROXY/HTTPS_PROXY
// bypass of DialContext SSRF checks), and connect-time SSRF / plain-HTTP
// validation. Callers using ephemeral clients must call
// client.CloseIdleConnections().
func NewHTTPClient(_, requirePrivate bool, timeout time.Duration) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	dialTimeout := timeout
	if dialTimeout <= 0 {
		dialTimeout = 30 * time.Second
	}
	transport.DialContext = DialContext(requirePrivate, dialTimeout)
	airgap.RegisterTransport(transport)
	return &http.Client{
		Transport: transport,
		Timeout:   timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}
