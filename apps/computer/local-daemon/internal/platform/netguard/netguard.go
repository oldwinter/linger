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
	"slices"
	"strings"
	"sync"
	"syscall"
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

	tunFakeIPPrefix = netip.MustParsePrefix("198.18.0.0/15")

	tunFakeIPDetectorMu sync.RWMutex
	tunFakeIPDetector   func() bool
)

// IsTUNFakeIP reports whether addr is an unzoned IPv4 address (or IPv4-mapped
// IPv6 address) in the RFC 2544 TUN Fake-IP pool (198.18.0.0/15) used by
// Clash / FlClash / Mihomo / Surge virtual TUN adapters.
func IsTUNFakeIP(addr netip.Addr) bool {
	if !addr.IsValid() || addr.Zone() != "" {
		return false
	}
	unmapped := addr.Unmap()
	return unmapped.Is4() && tunFakeIPPrefix.Contains(unmapped)
}

// IsPublicHostname reports whether host is a validated non-IP public DNS
// hostname (never an IP literal, alternative numeric IPv4, single-label
// intranet name, localhost, .local, .internal, .home.arpa, or cloud metadata
// hostname).
func IsPublicHostname(host string) bool {
	if host == "" {
		return false
	}
	for i := 0; i < len(host); i++ {
		if host[i] <= 0x20 || host[i] == 0x7f {
			return false
		}
	}
	if err := netaddr.ValidatePublicHostSyntax(host); err != nil {
		return false
	}
	clean := netaddr.NormalizeHost(host)
	if clean == "" || !strings.Contains(clean, ".") {
		return false
	}
	if _, err := netip.ParseAddr(clean); err == nil {
		return false
	}
	return true
}

// HasActiveTUNFakeIPInterface reports whether this machine currently has an UP,
// non-loopback network interface holding an address in 198.18.0.0/15 (Clash /
// FlClash / Mihomo / Surge TUN Fake-IP pool) using Go stdlib with zero
// subprocesses.
func HasActiveTUNFakeIPInterface() bool {
	tunFakeIPDetectorMu.RLock()
	fn := tunFakeIPDetector
	tunFakeIPDetectorMu.RUnlock()
	if fn != nil {
		return fn()
	}
	return detectActiveTUNFakeIPInterface()
}

// SetTUNFakeIPDetectorForTest overrides HasActiveTUNFakeIPInterface for unit
// tests and returns a cleanup function that restores the previous detector.
func SetTUNFakeIPDetectorForTest(fn func() bool) func() {
	tunFakeIPDetectorMu.Lock()
	prev := tunFakeIPDetector
	tunFakeIPDetector = fn
	tunFakeIPDetectorMu.Unlock()
	return func() {
		tunFakeIPDetectorMu.Lock()
		tunFakeIPDetector = prev
		tunFakeIPDetectorMu.Unlock()
	}
}

func detectActiveTUNFakeIPInterface() bool {
	ifaces, err := net.Interfaces()
	if err != nil {
		return false
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, rawAddr := range addrs {
			var ip net.IP
			switch v := rawAddr.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip == nil {
				continue
			}
			if addr, ok := netip.AddrFromSlice(ip); ok && IsTUNFakeIP(addr) {
				return true
			}
		}
	}
	return false
}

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

// LookupNetIPFunc resolves a hostname to netip.Addr values.
type LookupNetIPFunc = func(ctx context.Context, network, host string) ([]netip.Addr, error)

type dialDeps struct {
	lookup        LookupNetIPFunc
	hasTUNFakeIP  func() bool
	airgapEnabled func() bool
	rawDial       func(ctx context.Context, network, address string) (net.Conn, error)
	publicOnly    bool
}

func dialControlForNetguard(
	requirePrivate bool,
	allowedFakeIPs map[netip.Addr]struct{},
	airgapEnabled func() bool,
) func(string, string, syscall.RawConn) error {
	return func(_, address string, _ syscall.RawConn) error {
		addrPort, err := netip.ParseAddrPort(address)
		if err != nil {
			return ErrDisallowedIP
		}
		addr := addrPort.Addr()
		if err := ValidateDialAddr(addr, requirePrivate); err != nil {
			if !requirePrivate && !airgapEnabled() && len(allowedFakeIPs) > 0 && IsTUNFakeIP(addr) {
				if _, ok := allowedFakeIPs[addr.Unmap()]; ok {
					return nil
				}
			}
			return err
		}
		return nil
	}
}

func dialControlWithPublicOnly(
	base func(string, string, syscall.RawConn) error,
	publicOnly bool,
) func(string, string, syscall.RawConn) error {
	if !publicOnly {
		return base
	}
	return func(network, address string, c syscall.RawConn) error {
		addrPort, err := netip.ParseAddrPort(address)
		if err != nil {
			return ErrDisallowedIP
		}
		if IsPrivateIP(addrPort.Addr()) {
			return ErrDisallowedIP
		}
		return base(network, address, c)
	}
}

func filterDialAddrsWithFakeIP(
	ips []netip.Addr,
	requirePrivate bool,
	allowTUNFakeIP bool,
	hasTUN func() bool,
) ([]netip.Addr, map[netip.Addr]struct{}, error) {
	allowed := make([]netip.Addr, 0, len(ips))
	var allowedFakeIPs map[netip.Addr]struct{}
	var firstErr error
	var checkedTUN, tunActive bool
	tunOK := func() bool {
		if !checkedTUN {
			checkedTUN = true
			tunActive = hasTUN()
		}
		return tunActive
	}
	for _, ip := range ips {
		if err := ValidateDialAddr(ip, requirePrivate); err != nil {
			// Narrow TUN Fake-IP allowance: only for validated non-IP public
			// hostnames resolved via DNS when requirePrivate is false, Air-Gap
			// mode is disabled, and an UP non-loopback 198.18.0.0/15 interface
			// exists on this host.
			if allowTUNFakeIP && IsTUNFakeIP(ip) && tunOK() {
				unmapped := ip.Unmap()
				if allowedFakeIPs == nil {
					allowedFakeIPs = make(map[netip.Addr]struct{}, len(ips))
				}
				allowedFakeIPs[unmapped] = struct{}{}
				allowed = append(allowed, unmapped)
				continue
			}
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		allowed = append(allowed, ip.Unmap())
	}
	if len(allowed) == 0 {
		if firstErr != nil {
			return nil, nil, firstErr
		}
		return nil, nil, errors.New("no allowed IP addresses resolved")
	}
	return allowed, allowedFakeIPs, nil
}

// DialContext returns a net.Dialer.DialContext wrapper that resolves hostnames
// and enforces ValidateDialAddr / FilterDialAddrs at connect time to prevent
// DNS rebinding and SSRF.
func DialContext(requirePrivate bool, timeout time.Duration) func(ctx context.Context, network, address string) (net.Conn, error) {
	return dialContextWithDeps(requirePrivate, timeout, dialDeps{})
}

func dialContextWithDeps(
	requirePrivate bool,
	timeout time.Duration,
	deps dialDeps,
) func(ctx context.Context, network, address string) (net.Conn, error) {
	lookup := deps.lookup
	if lookup == nil {
		lookup = net.DefaultResolver.LookupNetIP
	}
	hasTUN := deps.hasTUNFakeIP
	if hasTUN == nil {
		hasTUN = HasActiveTUNFakeIPInterface
	}
	airgapActive := deps.airgapEnabled
	if airgapActive == nil {
		airgapActive = airgap.Enabled
	}
	baseDialer := &net.Dialer{
		Timeout:   timeout,
		KeepAlive: 30 * time.Second,
		Control:   dialControlForNetguard(requirePrivate, nil, airgapActive),
	}
	if deps.publicOnly {
		baseDialer.Control = dialControlWithPublicOnly(baseDialer.Control, true)
	}
	rawDial := baseDialer.DialContext
	if deps.rawDial != nil {
		rawDial = deps.rawDial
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
			// Literal IPs (including literal 198.18.x.x) never qualify for
			// DNS-resolved TUN Fake-IP allowance.
			if deps.publicOnly && IsPrivateIP(ip) {
				return nil, ErrDisallowedIP
			}
			if err := ValidateDialAddr(ip, requirePrivate); err != nil {
				return nil, err
			}
			return rawDial(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
		}
		if IsAlternativeIPv4Host(cleanHost) {
			return nil, ErrDisallowedIP
		}
		if netaddr.IsMetadataHostname(cleanHost) {
			return nil, ErrMetadataHost
		}
		ips, err := lookup(ctx, "ip", host)
		if err != nil {
			return nil, err
		}
		if len(ips) == 0 {
			return nil, fmt.Errorf("no IP addresses resolved for %s", host)
		}
		allowTUNFakeIP := !requirePrivate && !airgapActive() && IsPublicHostname(host)
		allowed, allowedFakeIPs, err := filterDialAddrsWithFakeIP(ips, requirePrivate, allowTUNFakeIP, hasTUN)
		if err != nil {
			return nil, err
		}
		if deps.publicOnly {
			allowed = slices.DeleteFunc(allowed, IsPrivateIP)
			if len(allowed) == 0 {
				return nil, ErrDisallowedIP
			}
		}
		dialFn := rawDial
		if deps.rawDial == nil && len(allowedFakeIPs) > 0 {
			perDial := &net.Dialer{
				Timeout:   timeout,
				KeepAlive: 30 * time.Second,
				Control:   dialControlForNetguard(requirePrivate, allowedFakeIPs, airgapActive),
			}
			if deps.publicOnly {
				perDial.Control = dialControlWithPublicOnly(perDial.Control, true)
			}
			dialFn = perDial.DialContext
		}
		var lastErr error
		for _, ip := range PreferIPv4(allowed) {
			conn, dialErr := dialFn(ctx, network, net.JoinHostPort(ip.String(), port))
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

// NewPublicHTTPClient disallows private dial targets, redirects and proxy
// resolution for endpoints selected by untrusted OAuth discovery metadata.
func NewPublicHTTPClient(timeout time.Duration) *http.Client {
	client := NewHTTPClient(true, false, timeout)
	dialTimeout := timeout
	if dialTimeout <= 0 {
		dialTimeout = 30 * time.Second
	}
	client.Transport.(*http.Transport).DialContext = dialContextWithDeps(false, dialTimeout, dialDeps{publicOnly: true})
	return client
}
