package worldradio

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

	ng "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/netguard"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

const (
	defaultMaxRedirects          = 5
	defaultUpstreamDialTimeout   = 8 * time.Second
	defaultResponseHeaderTimeout = 10 * time.Second
	maxStreamURLLength           = 2048
)

var (
	// ErrInvalidURL indicates a malformed or missing upstream radio URL.
	ErrInvalidURL = errors.New("invalid radio stream URL")
	// ErrDisallowedScheme indicates a scheme outside http/https.
	ErrDisallowedScheme = errors.New("only http and https radio stream schemes are allowed")
	// ErrSSRFBlocked indicates the target host or resolved IP violates public-IP SSRF policy.
	ErrSSRFBlocked = errors.New("radio stream target blocked by SSRF public-IP policy")
	// ErrTooManyRedirects indicates upstream redirects exceeded the configured hop limit.
	ErrTooManyRedirects = errors.New("too many radio stream redirects")

	tunFakeIPPrefix = netip.MustParsePrefix("198.18.0.0/15")
)

type netIPLookupFunc func(ctx context.Context, network, host string) ([]netip.Addr, error)

// SSRFClientOptions configures the SSRF-hardened upstream HTTP client.
// Leave DialContext, LookupNetIP, ValidateAddr, and HasTUNFakeIPInterface nil
// in production to enforce strict netguard.IsPublicIP checks (plus narrow
// active-TUN Fake-IP support for public domains) on every dial and redirect hop.
type SSRFClientOptions struct {
	DialTimeout           time.Duration
	ResponseHeaderTimeout time.Duration
	MaxRedirects          int
	AirGap                AirGapChecker

	// Test hooks for loopback httptest.Server coverage without weakening production defaults.
	DialContext           func(ctx context.Context, network, address string) (net.Conn, error)
	LookupNetIP           netIPLookupFunc
	ValidateAddr          func(addr netip.Addr) error
	HasTUNFakeIPInterface func() bool
}

// UpstreamGuard validates radio stream URLs and constructs SSRF-hardened HTTP
// clients that enforce public-IP checks on initial dial and every redirect hop.
type UpstreamGuard struct {
	dialTimeout           time.Duration
	responseHeaderTimeout time.Duration
	maxRedirects          int
	airGap                AirGapChecker
	dialContextOverride   func(ctx context.Context, network, address string) (net.Conn, error)
	lookupNetIP           netIPLookupFunc
	validateAddr          func(addr netip.Addr) error
	hasTUNFakeIPInterface func() bool
}

// NewUpstreamGuard constructs a fail-closed public-IP UpstreamGuard.
func NewUpstreamGuard(opts SSRFClientOptions) *UpstreamGuard {
	dialTimeout := opts.DialTimeout
	if dialTimeout <= 0 {
		dialTimeout = defaultUpstreamDialTimeout
	}
	headerTimeout := opts.ResponseHeaderTimeout
	if headerTimeout <= 0 {
		headerTimeout = defaultResponseHeaderTimeout
	}
	maxRedirects := opts.MaxRedirects
	if maxRedirects <= 0 {
		maxRedirects = defaultMaxRedirects
	}
	lookup := opts.LookupNetIP
	if lookup == nil {
		lookup = net.DefaultResolver.LookupNetIP
	}
	hasTUN := opts.HasTUNFakeIPInterface
	if hasTUN == nil {
		hasTUN = hasActiveTUNFakeIPInterface
	}
	return &UpstreamGuard{
		dialTimeout:           dialTimeout,
		responseHeaderTimeout: headerTimeout,
		maxRedirects:          maxRedirects,
		airGap:                opts.AirGap,
		dialContextOverride:   opts.DialContext,
		lookupNetIP:           lookup,
		validateAddr:          opts.ValidateAddr,
		hasTUNFakeIPInterface: hasTUN,
	}
}

// ValidateURL parses rawURL and verifies scheme, syntax, and (in production
// mode) public host/IP syntax before any socket dial occurs.
func (g *UpstreamGuard) ValidateURL(rawURL string) (*url.URL, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" || len(trimmed) > maxStreamURLLength {
		return nil, ErrInvalidURL
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] < 0x20 || trimmed[i] == 0x7f {
			return nil, ErrInvalidURL
		}
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" {
		return nil, ErrInvalidURL
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, fmt.Errorf("%w: %s", ErrDisallowedScheme, parsed.Scheme)
	}
	if parsed.User != nil {
		return nil, fmt.Errorf("%w: URL userinfo is not allowed", ErrSSRFBlocked)
	}
	host := parsed.Hostname()
	if host == "" {
		return nil, ErrInvalidURL
	}
	if g.validateAddr == nil {
		if err := validatePublicHost(host); err != nil {
			return nil, err
		}
	} else {
		if ip, parseErr := netip.ParseAddr(netaddr.NormalizeHost(host)); parseErr == nil {
			if err := g.validateAddr(ip); err != nil {
				return nil, fmt.Errorf("%w: %w", ErrSSRFBlocked, err)
			}
		}
	}
	return parsed, nil
}

// NewHTTPClient builds an *http.Client with implicit environment proxies
// disabled, connect-time public-IP validation, and per-hop redirect checks
// (up to MaxRedirects hops). Timeout is left at 0 so long-lived audio streams
// are bounded only by request context, DialTimeout, and ResponseHeaderTimeout.
func (g *UpstreamGuard) NewHTTPClient() *http.Client {
	baseTransport, ok := http.DefaultTransport.(*http.Transport)
	var tr *http.Transport
	if ok && baseTransport != nil {
		tr = baseTransport.Clone()
	} else {
		tr = &http.Transport{}
	}
	// Never inherit HTTP_PROXY/HTTPS_PROXY so proxies cannot bypass SSRF checks.
	tr.Proxy = nil
	tr.ResponseHeaderTimeout = g.responseHeaderTimeout
	tr.DialContext = g.dialContext()
	tr.MaxIdleConnsPerHost = 4

	return &http.Client{
		Transport: tr,
		Timeout:   0,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= g.maxRedirects {
				return fmt.Errorf("%w (max %d)", ErrTooManyRedirects, g.maxRedirects)
			}
			if g.airGap != nil && g.airGap.IsAirGapped() {
				return ErrAirGapped
			}
			if _, err := g.ValidateURL(req.URL.String()); err != nil {
				return err
			}
			req.Header["Icy-MetaData"] = []string{"1"}
			return nil
		},
	}
}

func (g *UpstreamGuard) dialContext() func(ctx context.Context, network, address string) (net.Conn, error) {
	baseDialer := &net.Dialer{
		Timeout:   g.dialTimeout,
		KeepAlive: 30 * time.Second,
	}
	if g.validateAddr == nil {
		baseDialer.Control = dialControlForAllowedFakeIPs(nil)
	}

	rawDial := baseDialer.DialContext
	if g.dialContextOverride != nil {
		rawDial = g.dialContextOverride
	}

	return func(ctx context.Context, network, address string) (net.Conn, error) {
		if g.airGap != nil && g.airGap.IsAirGapped() {
			return nil, ErrAirGapped
		}
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, fmt.Errorf("%w: %w", ErrInvalidURL, err)
		}
		if g.validateAddr == nil {
			if err := validatePublicHost(host); err != nil {
				return nil, err
			}
		}

		normalized := netaddr.NormalizeHost(host)
		if ip, parseErr := netip.ParseAddr(normalized); parseErr == nil {
			if err := g.checkResolvedIP(ip); err != nil {
				return nil, err
			}
			return rawDial(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
		}

		ips, err := g.lookupNetIP(ctx, "ip", host)
		if err != nil {
			return nil, err
		}
		if len(ips) == 0 {
			return nil, fmt.Errorf("%w: no IP addresses resolved for %s", ErrSSRFBlocked, host)
		}
		var checkedTUN, tunActive bool
		hasTUN := func() bool {
			if !checkedTUN {
				checkedTUN = true
				tunActive = g.hasTUNFakeIPInterface()
			}
			return tunActive
		}

		validated := make([]netip.Addr, 0, len(ips))
		var allowedFakeIPs map[netip.Addr]struct{}
		for _, ip := range ips {
			if err := g.checkResolvedIP(ip); err != nil {
				// Narrow TUN Fake-IP allowance: only for public hostnames resolved via
				// DNS when this host has an UP non-loopback 198.18.0.0/15 interface and
				// Air-Gap mode is disabled.
				if g.validateAddr == nil && isTUNFakeIP(ip) && hasTUN() {
					unmapped := ip.Unmap()
					if allowedFakeIPs == nil {
						allowedFakeIPs = make(map[netip.Addr]struct{}, len(ips))
					}
					allowedFakeIPs[unmapped] = struct{}{}
					validated = append(validated, unmapped)
					continue
				}
				return nil, err
			}
			validated = append(validated, ip.Unmap())
		}

		dialFn := rawDial
		if g.dialContextOverride == nil && g.validateAddr == nil && len(allowedFakeIPs) > 0 {
			perDial := &net.Dialer{
				Timeout:   g.dialTimeout,
				KeepAlive: 30 * time.Second,
				Control:   dialControlForAllowedFakeIPs(allowedFakeIPs),
			}
			dialFn = perDial.DialContext
		}

		var lastErr error
		for _, ip := range netaddr.PreferIPv4(validated) {
			conn, dialErr := dialFn(ctx, network, net.JoinHostPort(ip.String(), port))
			if dialErr == nil {
				return conn, nil
			}
			lastErr = dialErr
		}
		return nil, lastErr
	}
}

func dialControlForAllowedFakeIPs(allowedFakeIPs map[netip.Addr]struct{}) func(string, string, syscall.RawConn) error {
	return func(_, address string, _ syscall.RawConn) error {
		addrPort, err := netip.ParseAddrPort(address)
		if err != nil {
			return fmt.Errorf("%w: invalid socket address", ErrSSRFBlocked)
		}
		addr := addrPort.Addr()
		if err := validatePublicIP(addr); err != nil {
			if len(allowedFakeIPs) > 0 && isTUNFakeIP(addr) {
				if _, ok := allowedFakeIPs[addr.Unmap()]; ok {
					return nil
				}
			}
			return err
		}
		return nil
	}
}

func isTUNFakeIP(addr netip.Addr) bool {
	if !addr.IsValid() || addr.Zone() != "" {
		return false
	}
	unmapped := addr.Unmap()
	return unmapped.Is4() && tunFakeIPPrefix.Contains(unmapped)
}

// hasActiveTUNFakeIPInterface reports whether this machine currently has an UP,
// non-loopback network interface holding an address in 198.18.0.0/15 (Clash /
// FlClash / Mihomo / Surge TUN Fake-IP pool) using Go stdlib with zero
// subprocesses.
func hasActiveTUNFakeIPInterface() bool {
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
			if addr, ok := netip.AddrFromSlice(ip); ok && isTUNFakeIP(addr) {
				return true
			}
		}
	}
	return false
}

func (g *UpstreamGuard) checkResolvedIP(ip netip.Addr) error {
	if g.validateAddr != nil {
		if err := g.validateAddr(ip); err != nil {
			return fmt.Errorf("%w: %w", ErrSSRFBlocked, err)
		}
		return nil
	}
	return validatePublicIP(ip)
}

func validatePublicHost(host string) error {
	if err := netaddr.ValidatePublicHostSyntax(host); err != nil {
		return fmt.Errorf("%w: %w", ErrSSRFBlocked, err)
	}
	if ip, err := netip.ParseAddr(netaddr.NormalizeHost(host)); err == nil {
		return validatePublicIP(ip)
	}
	return nil
}

func validatePublicIP(addr netip.Addr) error {
	if !addr.IsValid() || addr.Zone() != "" {
		return fmt.Errorf("%w: invalid or zoned IP", ErrSSRFBlocked)
	}
	if ng.IsDisallowedIP(addr) || !ng.IsPublicIP(addr) {
		return fmt.Errorf("%w: non-public IP %s", ErrSSRFBlocked, addr.Unmap().String())
	}
	return nil
}
