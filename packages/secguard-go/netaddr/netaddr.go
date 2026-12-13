// Package netaddr is the single source of truth for IP classification, host
// syntax validation, and SSRF-hardened dialers and HTTP clients across Go
// services in Linger.
package netaddr

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

type airgapProvider struct {
	enabled func() bool
}

var registeredAirgapProvider atomic.Pointer[airgapProvider]

// SetAirgapModeProvider registers the process-wide Air-Gapped Mode state
// provider so every netaddr.DialContext enforces strict loopback-only dialing
// (failing closed before DNS resolution) while Air-Gapped Mode is active.
func SetAirgapModeProvider(fn func() bool) {
	if fn == nil {
		registeredAirgapProvider.Store(nil)
		return
	}
	registeredAirgapProvider.Store(&airgapProvider{enabled: fn})
}

func isAirgapActive() bool {
	p := registeredAirgapProvider.Load()
	return p != nil && p.enabled != nil && p.enabled()
}

var (
	// ErrEmptyHost reports an empty or dot-only hostname.
	ErrEmptyHost = errors.New("host is empty")
	// ErrInvalidHost reports a hostname containing whitespace or control characters.
	ErrInvalidHost = errors.New("host syntax is invalid")
	// ErrMetadataHost reports a cloud instance metadata service hostname.
	ErrMetadataHost = errors.New("cloud metadata host is not allowed")
	// ErrZonedIP reports an IP literal carrying an IPv6 zone identifier.
	ErrZonedIP = errors.New("zoned IP addresses are not allowed")
	// ErrNonCanonicalIP reports an integer, octal, hex, or shorthand numeric IPv4 literal.
	ErrNonCanonicalIP = errors.New("non-canonical numeric IP host is not allowed")
	// ErrDisallowedIP reports a link-local, multicast, unspecified, metadata,
	// translated, tunneled, documentation, or reserved IP address.
	ErrDisallowedIP = errors.New("address is disallowed by SSRF policy")
	// ErrNonPublicIP reports an address or hostname that is not publicly routable.
	ErrNonPublicIP = errors.New("target is not publicly routable")
	// ErrNonPrivateIP reports an address that is not a permitted loopback or private endpoint.
	ErrNonPrivateIP = errors.New("target is not a private network endpoint")
	// ErrNonLoopbackIP reports an address or host that is not a strict loopback endpoint.
	ErrNonLoopbackIP = errors.New("target is not a loopback endpoint")
)

var (
	cgnatPrefix     = netip.MustParsePrefix("100.64.0.0/10")
	alibabaIMDSAddr = netip.MustParseAddr("100.100.100.200")
	awsIPv6IMDSAddr = netip.MustParseAddr("fd00:ec2::254")
)

// disallowedSpecialPrefixes lists special-use, translated, tunneled,
// benchmarking, and reserved CIDR ranges that must never be dialed even for
// local or BYOK endpoints.
var disallowedSpecialPrefixes = []netip.Prefix{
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
}

// nonPublicOnlyPrefixes lists documentation and special IETF protocol ranges
// excluded from globally routable public IP classification by IsPublicIP.
var nonPublicOnlyPrefixes = []netip.Prefix{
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

// nonPublicPrefixes is the authoritative set of CIDR ranges excluded from
// globally routable public IP classification beyond netip's built-in predicates.
var nonPublicPrefixes = append(
	append([]netip.Prefix{cgnatPrefix}, disallowedSpecialPrefixes...),
	nonPublicOnlyPrefixes...,
)

// IsDisallowedMetadataOrSpecial reports whether addr must never be dialed by
// any outbound client (invalid, zoned, link-local, multicast, unspecified,
// cloud IMDS, 0.0.0.0/8, NAT64, 6to4, Teredo, benchmarking, documentation, or
// reserved ranges).
func IsDisallowedMetadataOrSpecial(addr netip.Addr) bool {
	if !addr.IsValid() || addr.Zone() != "" {
		return true
	}
	ip := addr.Unmap()
	if ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() ||
		ip.IsInterfaceLocalMulticast() ||
		ip.IsMulticast() ||
		ip.IsUnspecified() ||
		ip == alibabaIMDSAddr ||
		ip == awsIPv6IMDSAddr {
		return true
	}
	// Loopback (127.0.0.0/8, ::1) is a permitted private address when not zoned;
	// checking before disallowedSpecialPrefixes keeps ::1 out of ::/96.
	if ip.IsLoopback() {
		return false
	}
	for _, prefix := range disallowedSpecialPrefixes {
		if prefix.Contains(ip) {
			return true
		}
	}
	return false
}

// IsPublicIP reports whether addr is a globally routable public unicast IP
// address, rejecting zoned, loopback, private, CGNAT, link-local, metadata,
// multicast, unspecified, translated, tunneled, documentation, and reserved
// addresses.
func IsPublicIP(addr netip.Addr) bool {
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
		ip.IsUnspecified() {
		return false
	}
	for _, prefix := range nonPublicPrefixes {
		if prefix.Contains(ip) {
			return false
		}
	}
	return true
}

// IsPrivateIP reports whether addr is an allowed loopback, RFC1918/ULA private,
// or CGNAT/Tailscale address, excluding zoned, cloud IMDS, link-local, and
// special-use addresses.
func IsPrivateIP(addr netip.Addr) bool {
	if IsDisallowedMetadataOrSpecial(addr) {
		return false
	}
	ip := addr.Unmap()
	return ip.IsLoopback() || ip.IsPrivate() || cgnatPrefix.Contains(ip)
}

// IsLoopbackIP reports whether addr is a strict loopback IP address (127.0.0.0/8
// or ::1, including unmapped IPv4-in-IPv6 socket addresses), excluding zoned,
// unspecified, link-local, metadata, and special-use addresses.
func IsLoopbackIP(addr netip.Addr) bool {
	if IsDisallowedMetadataOrSpecial(addr) {
		return false
	}
	return addr.Unmap().IsLoopback()
}

// NormalizeHost trims whitespace, strips surrounding IPv6 brackets when paired,
// lowercases ASCII characters, and removes trailing DNS root dots.
func NormalizeHost(host string) string {
	trimmed := strings.TrimSpace(host)
	if len(trimmed) >= 2 && trimmed[0] == '[' && trimmed[len(trimmed)-1] == ']' {
		trimmed = trimmed[1 : len(trimmed)-1]
	}
	return strings.TrimRight(strings.ToLower(trimmed), ".")
}

// IsMetadataHostname reports whether host names a well-known cloud metadata
// endpoint.
func IsMetadataHostname(host string) bool {
	switch NormalizeHost(host) {
	case "metadata.google.internal",
		"metadata.goog",
		"instance-data.ec2.internal",
		"metadata.azure.internal",
		"metadata.aws.internal":
		return true
	default:
		return false
	}
}

// IsLocalOrInternalHostname reports whether host names a loopback, mDNS,
// internal, or cloud metadata domain that is never publicly routable.
func IsLocalOrInternalHostname(host string) bool {
	h := NormalizeHost(host)
	if h == "" {
		return true
	}
	return h == "localhost" ||
		strings.HasSuffix(h, ".localhost") ||
		strings.HasSuffix(h, ".local") ||
		strings.HasSuffix(h, ".internal") ||
		strings.HasSuffix(h, ".home.arpa") ||
		IsMetadataHostname(h)
}

// IsNonCanonicalNumericHost reports whether host consists of 1 to 4
// dot-separated decimal, octal, or 0x-prefixed hex numeric tokens that are not
// a canonical IP address parsed by netip.ParseAddr (such as "2852039166",
// "0x7f000001", "0177.0.0.1", or "127.1").
func IsNonCanonicalNumericHost(host string) bool {
	h := NormalizeHost(host)
	if h == "" {
		return false
	}
	if _, err := netip.ParseAddr(h); err == nil {
		return false
	}
	parts := strings.Split(h, ".")
	if len(parts) < 1 || len(parts) > 4 {
		return false
	}
	for _, part := range parts {
		if !isNumericIPLabel(part) {
			return false
		}
	}
	return true
}

func isNumericIPLabel(label string) bool {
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

func hasControlOrSpace(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] <= 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}

// ValidateHostSyntax rejects empty hosts, control/whitespace characters, IPv6
// zone identifiers, cloud metadata hostnames, non-canonical numeric IPv4
// literals, and disallowed metadata or special IP literals.
func ValidateHostSyntax(host string) error {
	trimmed := strings.TrimSpace(host)
	if trimmed == "" {
		return ErrEmptyHost
	}
	if hasControlOrSpace(trimmed) {
		return ErrInvalidHost
	}
	if strings.Contains(trimmed, "%") {
		return ErrZonedIP
	}
	normalized := NormalizeHost(trimmed)
	if normalized == "" {
		return ErrEmptyHost
	}
	if IsMetadataHostname(normalized) {
		return ErrMetadataHost
	}
	if addr, err := netip.ParseAddr(normalized); err == nil {
		if IsDisallowedMetadataOrSpecial(addr) {
			return ErrDisallowedIP
		}
		return nil
	}
	if IsNonCanonicalNumericHost(normalized) {
		return ErrNonCanonicalIP
	}
	return nil
}

// ValidatePublicHostSyntax applies ValidateHostSyntax and additionally rejects
// local/internal hostnames and non-public IP literals.
func ValidatePublicHostSyntax(host string) error {
	if err := ValidateHostSyntax(host); err != nil {
		return err
	}
	normalized := NormalizeHost(host)
	if IsLocalOrInternalHostname(normalized) {
		return ErrNonPublicIP
	}
	if addr, err := netip.ParseAddr(normalized); err == nil && !IsPublicIP(addr) {
		return ErrNonPublicIP
	}
	return nil
}

// ValidateLoopbackHostSyntax enforces strict loopback-only host syntax for
// Air-Gapped Mode: only exact "localhost" (with at most one trailing dot),
// canonical IPv4 loopback literals (127.0.0.0/8), or canonical IPv6 "::1"
// (optionally bracketed) are permitted. Subdomains like "api.localhost" or
// "127.0.0.1.evil.com", IPv4-mapped IPv6 literals, non-canonical numeric IPs,
// zoned IPs, unspecified addresses, and all non-loopback hosts are rejected
// before any DNS query can occur.
func ValidateLoopbackHostSyntax(host string) error {
	trimmed := strings.TrimSpace(host)
	if err := ValidateHostSyntax(trimmed); err != nil {
		return err
	}
	unbracketed := trimmed
	if len(unbracketed) >= 2 && unbracketed[0] == '[' && unbracketed[len(unbracketed)-1] == ']' {
		unbracketed = unbracketed[1 : len(unbracketed)-1]
	}
	if strings.HasSuffix(unbracketed, "..") {
		return ErrNonLoopbackIP
	}
	normalized := NormalizeHost(trimmed)
	if normalized == "localhost" {
		if strings.HasPrefix(trimmed, "[") {
			return ErrNonLoopbackIP
		}
		return nil
	}
	// Reject trailing dots on IP literals (for example "127.0.0.1.").
	if strings.HasSuffix(unbracketed, ".") {
		return ErrNonLoopbackIP
	}
	addr, err := netip.ParseAddr(unbracketed)
	if err != nil {
		return ErrNonLoopbackIP
	}
	if addr.Is4In6() || !IsLoopbackIP(addr) {
		return ErrNonLoopbackIP
	}
	return nil
}

// IsStrictLoopbackHost reports whether host passes ValidateLoopbackHostSyntax.
func IsStrictLoopbackHost(host string) bool {
	return ValidateLoopbackHostSyntax(host) == nil
}

// DialPolicy selects which resolved IP classes a dialer permits.
type DialPolicy int

const (
	// PolicyPublicOnly permits only globally routable public unicast IPs.
	PolicyPublicOnly DialPolicy = iota
	// PolicyAllowPrivate permits public IPs and ordinary loopback/private/CGNAT
	// IPs while blocking metadata, link-local, zoned, and special ranges.
	PolicyAllowPrivate
	// PolicyPrivateOnly permits only ordinary loopback/private/CGNAT IPs.
	PolicyPrivateOnly
	// PolicyLoopbackOnly permits only strict loopback endpoints (127.0.0.0/8 and
	// ::1) and resolves "localhost" statically in-process with zero DNS queries.
	PolicyLoopbackOnly
)

// CheckAddr validates a single resolved IP address against policy.
func CheckAddr(addr netip.Addr, policy DialPolicy) error {
	if addr.Zone() != "" {
		return ErrZonedIP
	}
	if IsDisallowedMetadataOrSpecial(addr) {
		return ErrDisallowedIP
	}
	switch policy {
	case PolicyPublicOnly:
		if !IsPublicIP(addr) {
			return ErrNonPublicIP
		}
		return nil
	case PolicyPrivateOnly:
		if !IsPrivateIP(addr) {
			return ErrNonPrivateIP
		}
		return nil
	case PolicyLoopbackOnly:
		if !IsLoopbackIP(addr) {
			return ErrNonLoopbackIP
		}
		return nil
	case PolicyAllowPrivate:
		return nil
	default:
		return ErrDisallowedIP
	}
}

// FilterAddrs validates resolved addresses according to policy.
// Under PolicyPublicOnly, every resolved address must be public (fail-closed if
// any record is non-public). Under PolicyAllowPrivate and PolicyPrivateOnly,
// disallowed addresses (such as link-local IPv6 on dual-stack mDNS hosts) are
// filtered out and an error is returned if no permitted addresses remain.
func FilterAddrs(addrs []netip.Addr, policy DialPolicy) ([]netip.Addr, error) {
	if len(addrs) == 0 {
		return nil, errors.New("no IP addresses resolved")
	}
	if policy == PolicyPublicOnly || policy == PolicyLoopbackOnly {
		allowed := make([]netip.Addr, 0, len(addrs))
		for _, ip := range addrs {
			if err := CheckAddr(ip, policy); err != nil {
				return nil, err
			}
			allowed = append(allowed, ip.Unmap())
		}
		return allowed, nil
	}
	allowed := make([]netip.Addr, 0, len(addrs))
	var firstErr error
	for _, ip := range addrs {
		if err := CheckAddr(ip, policy); err != nil {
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

// PreferIPv4 returns addrs ordered with IPv4 addresses ahead of IPv6 addresses
// while preserving relative order within each family.
func PreferIPv4(addrs []netip.Addr) []netip.Addr {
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

// DialContext returns a connect-time SSRF-guarded dialer enforcing policy on
// hostname syntax, DNS resolution, and the underlying socket target address.
func DialContext(policy DialPolicy, timeout time.Duration) func(ctx context.Context, network, address string) (net.Conn, error) {
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	effectivePolicy := func() DialPolicy {
		if isAirgapActive() {
			return PolicyLoopbackOnly
		}
		return policy
	}
	dialer := &net.Dialer{
		Timeout:   timeout,
		KeepAlive: 30 * time.Second,
		Control: func(_, address string, _ syscall.RawConn) error {
			addrPort, err := netip.ParseAddrPort(address)
			if err != nil {
				return ErrDisallowedIP
			}
			active := effectivePolicy()
			if active == PolicyLoopbackOnly && policy == PolicyPublicOnly {
				return ErrNonLoopbackIP
			}
			return CheckAddr(addrPort.Addr(), active)
		},
	}
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		active := effectivePolicy()
		// A public-only client can never legitimately target loopback, so fail
		// closed immediately before any DNS lookup while Air-Gapped Mode is on.
		if active == PolicyLoopbackOnly && policy == PolicyPublicOnly {
			return nil, ErrNonLoopbackIP
		}
		switch active {
		case PolicyPublicOnly:
			if err := ValidatePublicHostSyntax(host); err != nil {
				return nil, err
			}
		case PolicyLoopbackOnly:
			if err := ValidateLoopbackHostSyntax(host); err != nil {
				return nil, err
			}
		default:
			if err := ValidateHostSyntax(host); err != nil {
				return nil, err
			}
		}
		if ip, parseErr := netip.ParseAddr(NormalizeHost(host)); parseErr == nil {
			if err := CheckAddr(ip, active); err != nil {
				return nil, err
			}
			return dialer.DialContext(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
		}
		// Under PolicyLoopbackOnly, resolve "localhost" statically in-process so
		// zero DNS queries ever leave the host and /etc/hosts tampering cannot
		// redirect loopback traffic off-device.
		if active == PolicyLoopbackOnly {
			var lastErr error
			for _, ip := range []netip.Addr{
				netip.MustParseAddr("127.0.0.1"),
				netip.MustParseAddr("::1"),
			} {
				conn, dialErr := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
				if dialErr == nil {
					return conn, nil
				}
				lastErr = dialErr
			}
			return nil, lastErr
		}
		ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		if err != nil {
			return nil, err
		}
		if len(ips) == 0 {
			return nil, fmt.Errorf("no IP addresses resolved for %s", host)
		}
		allowed, err := FilterAddrs(ips, active)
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
}

// ClientOptions configures NewHTTPClient. Zero values produce a fail-closed
// public-only SSRF-guarded client with redirects disabled and no implicit
// environment proxy.
type ClientOptions struct {
	Policy        DialPolicy
	Timeout       time.Duration
	Proxy         func(*http.Request) (*url.URL, error)
	CheckRedirect func(req *http.Request, via []*http.Request) error
}

// NewHTTPClient constructs an SSRF-hardened *http.Client that disables 3xx
// redirects and implicit HTTP(S)_PROXY environment inheritance by default.
func NewHTTPClient(opts ClientOptions) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	// Never inherit http.ProxyFromEnvironment implicitly: an attacker or
	// host proxy config could bypass DialContext IP validation. Under
	// Air-Gapped Mode even an explicit caller-supplied Proxy is suppressed so
	// loopback proxies cannot tunnel off-device traffic.
	if opts.Proxy != nil {
		origProxy := opts.Proxy
		transport.Proxy = func(req *http.Request) (*url.URL, error) {
			if isAirgapActive() {
				return nil, nil
			}
			return origProxy(req)
		}
	} else {
		transport.Proxy = nil
	}
	dialTimeout := opts.Timeout
	if dialTimeout <= 0 {
		dialTimeout = 30 * time.Second
	}
	transport.DialContext = DialContext(opts.Policy, dialTimeout)
	checkRedirect := opts.CheckRedirect
	if checkRedirect == nil {
		checkRedirect = func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}
	}
	return &http.Client{
		Transport:     transport,
		Timeout:       opts.Timeout,
		CheckRedirect: checkRedirect,
	}
}
