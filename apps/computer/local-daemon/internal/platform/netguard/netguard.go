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

	tailscalePrefix      = netip.MustParsePrefix("100.64.0.0/10")
	ipv4CompatiblePrefix = netip.MustParsePrefix("::/96")
	limitedBroadcastAddr = netip.MustParseAddr("255.255.255.255")
	alibabaIMDSAddr      = netip.MustParseAddr("100.100.100.200")
	awsIPv6IMDSAddr      = netip.MustParseAddr("fd00:ec2::254")

	// disallowedSpecialPrefixes lists special-use, translated, tunneled,
	// benchmarking, and reserved IP ranges that must never be dialed.
	// Note: ::/96 is checked separately so ::1 loopback remains allowed.
	disallowedSpecialPrefixes = []netip.Prefix{
		netip.MustParsePrefix("0.0.0.0/8"),       // RFC 1122 "this network"
		netip.MustParsePrefix("198.18.0.0/15"),   // RFC 2544 benchmarking
		netip.MustParsePrefix("240.0.0.0/4"),     // RFC 1112 reserved / future use
		netip.MustParsePrefix("::ffff:0:0:0/96"), // RFC 2765 IPv4-translated
		netip.MustParsePrefix("64:ff9b::/96"),    // RFC 6052 NAT64 well-known prefix
		netip.MustParsePrefix("64:ff9b:1::/48"),  // RFC 8215 NAT64 local-use prefix
		netip.MustParsePrefix("100::/64"),        // RFC 6666 discard-only
		netip.MustParsePrefix("2001::/32"),       // RFC 4380 Teredo tunneling
		netip.MustParsePrefix("2002::/16"),       // RFC 3056 6to4 tunneling
		netip.MustParsePrefix("fec0::/10"),       // deprecated IPv6 site-local
	}

	// nonPublicOnlyPrefixes lists additional non-globally-routable ranges
	// (documentation, IETF protocol assignments, etc.) excluded by IsPublicIP.
	nonPublicOnlyPrefixes = []netip.Prefix{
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
)

// IsDisallowedIP reports whether addr must never be dialed by outbound Daemon
// probes or proxies (invalid, IPv6 zone-scoped, link-local, multicast,
// unspecified, 0.0.0.0/8, benchmarking, reserved/broadcast, translated/tunneled
// IPv6 such as NAT64/6to4/Teredo, Alibaba IMDS, or AWS IPv6 IMDS).
func IsDisallowedIP(addr netip.Addr) bool {
	if !addr.IsValid() || addr.Zone() != "" {
		return true
	}
	ip := addr.Unmap()
	if ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() ||
		ip.IsInterfaceLocalMulticast() ||
		ip.IsMulticast() ||
		ip.IsUnspecified() ||
		ip == limitedBroadcastAddr ||
		ip == alibabaIMDSAddr ||
		ip == awsIPv6IMDSAddr ||
		(ipv4CompatiblePrefix.Contains(ip) && !ip.IsLoopback()) {
		return true
	}
	for _, prefix := range disallowedSpecialPrefixes {
		if prefix.Contains(ip) {
			return true
		}
	}
	return false
}

// IsPrivateIP reports whether addr is an allowed loopback, RFC1918/ULA private,
// or Tailscale/CGNAT address (excluding disallowed IMDS/link-local/zoned addresses).
func IsPrivateIP(addr netip.Addr) bool {
	if IsDisallowedIP(addr) {
		return false
	}
	ip := addr.Unmap()
	return ip.IsLoopback() || ip.IsPrivate() || tailscalePrefix.Contains(ip)
}

// IsPublicIP reports whether addr is a globally routable public unicast IP
// address, rejecting zoned, private, loopback, CGNAT, link-local, multicast,
// IMDS, translated/tunneled, documentation, and reserved ranges.
func IsPublicIP(addr netip.Addr) bool {
	if IsDisallowedIP(addr) || IsPrivateIP(addr) {
		return false
	}
	ip := addr.Unmap()
	if !ip.IsGlobalUnicast() {
		return false
	}
	for _, prefix := range nonPublicOnlyPrefixes {
		if prefix.Contains(ip) {
			return false
		}
	}
	return true
}

// IsAlternativeIPv4Host reports whether host uses non-canonical numeric IPv4
// notation (dotless decimal/octal/hex integers such as 2852039166 or
// 0xa9fea9fe, or 2-4 part octal/hex dotted forms such as 0177.0.0.1).
func IsAlternativeIPv4Host(host string) bool {
	lowered := strings.TrimRight(strings.ToLower(strings.TrimSpace(host)), ".")
	if lowered == "" {
		return false
	}
	parts := strings.Split(lowered, ".")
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

func isMetadataHostname(lowered string) bool {
	switch lowered {
	case "metadata.google.internal", "metadata.goog", "instance-data.ec2.internal":
		return true
	default:
		return false
	}
}

// ClassifyHost validates hostname against metadata/disallowed-IP rules and
// reports whether the hostname targets localhost or a private network.
func ClassifyHost(hostname string) (private bool, err error) {
	lowered := strings.TrimRight(strings.ToLower(strings.TrimSpace(hostname)), ".")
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
	if isMetadataHostname(lowered) {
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

// preferIPv4 orders IPv4 addresses ahead of IPv6 addresses while preserving the
// resolver order within each family. On Windows, localhost resolves to ::1
// before 127.0.0.1, so trying IPv4 first avoids the ~2s TCP RST stall against
// IPv4-only local servers (Ollama, LM Studio, local proxies).
func preferIPv4(addrs []netip.Addr) []netip.Addr {
	ordered := make([]netip.Addr, 0, len(addrs))
	for _, addr := range addrs {
		if addr.Is4() {
			ordered = append(ordered, addr)
		}
	}
	for _, addr := range addrs {
		if !addr.Is4() {
			ordered = append(ordered, addr)
		}
	}
	return ordered
}

// DialContext returns a net.Dialer.DialContext wrapper that resolves hostnames
// and enforces ValidateDialAddr / FilterDialAddrs at connect time to prevent
// DNS rebinding and SSRF.
func DialContext(requirePrivate bool, timeout time.Duration) func(ctx context.Context, network, address string) (net.Conn, error) {
	dialer := &net.Dialer{
		Timeout:   timeout,
		KeepAlive: 30 * time.Second,
	}
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		cleanHost := strings.TrimRight(strings.ToLower(strings.TrimSpace(host)), ".")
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
		if isMetadataHostname(cleanHost) {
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
		for _, ip := range preferIPv4(allowed) {
			conn, dialErr := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
			if dialErr == nil {
				return conn, nil
			}
			lastErr = dialErr
		}
		return nil, lastErr
	}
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
	return &http.Client{
		Transport: transport,
		Timeout:   timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}
