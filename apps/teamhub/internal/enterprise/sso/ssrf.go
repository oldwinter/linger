package sso

import (
	"context"
	"crypto/tls"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

// IPResolver resolves hostnames to IP addresses for SSRF validation.
type IPResolver interface {
	LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
}

// SSRFPolicy configures outbound HTTP address validation for OIDC requests.
type SSRFPolicy struct {
	// AllowPrivateLANIssuer permits RFC1918, ULA, and loopback IdP targets for
	// on-premises enterprise deployments while still blocking cloud IMDS endpoints.
	AllowPrivateLANIssuer bool
	// RequireHTTPS rejects plain http:// URLs when true.
	RequireHTTPS bool
	// MaxRedirects limits HTTP redirect hops (defaults to 3 when zero; negative disables redirects).
	MaxRedirects int
	// RequestTimeout bounds the end-to-end HTTP request duration (defaults to 15s).
	RequestTimeout time.Duration
	// DialTimeout bounds TCP connection establishment (defaults to 5s).
	DialTimeout time.Duration
	// Resolver overrides DNS resolution; defaults to net.DefaultResolver.
	Resolver IPResolver
	// TLSConfig customizes TLS verification (for example, corporate private CA roots).
	TLSConfig *tls.Config
}

const (
	defaultRequestTimeout = 15 * time.Second
	defaultDialTimeout    = 5 * time.Second
	defaultMaxRedirects   = 3
)

var (
	imdsExactAddrs = []netip.Addr{
		netip.MustParseAddr("169.254.169.254"),
		netip.MustParseAddr("169.254.170.2"),
		netip.MustParseAddr("169.254.169.253"),
		netip.MustParseAddr("100.100.100.200"),
		netip.MustParseAddr("fd00:ec2::254"),
	}
	imdsHostnames = map[string]bool{
		"metadata.google.internal":   true,
		"metadata.goog":              true,
		"metadata":                   true,
		"instance-data":              true,
		"instance-data.ec2.internal": true,
		"metadata.tencentyun.com":    true,
	}
	linkLocalPrefixes = []netip.Prefix{
		netip.MustParsePrefix("169.254.0.0/16"),
		netip.MustParsePrefix("fe80::/10"),
	}
)

// ValidateEndpointURL validates that rawURL uses an allowed HTTP(S) scheme,
// carries no embedded credentials, does not reference a cloud IMDS host, and
// complies with the private-LAN rule when the host is an IP literal.
func ValidateEndpointURL(rawURL string, policy SSRFPolicy) (*url.URL, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return nil, fmt.Errorf("%w: empty URL", ErrInvalidConfig)
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("%w: parse URL: %w", ErrInvalidConfig, err)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, fmt.Errorf("%w: %w: scheme %q", ErrSSRFBlocked, ErrInvalidScheme, parsed.Scheme)
	}
	if policy.RequireHTTPS && scheme != "https" {
		return nil, fmt.Errorf("%w: %w: https required", ErrSSRFBlocked, ErrInvalidScheme)
	}
	if parsed.User != nil {
		return nil, fmt.Errorf("%w: URL must not include credentials", ErrSSRFBlocked)
	}
	host := strings.TrimSpace(parsed.Hostname())
	if host == "" {
		return nil, fmt.Errorf("%w: URL missing host", ErrInvalidConfig)
	}
	if strings.Contains(host, "%") {
		if addr, parseErr := netip.ParseAddr(host); parseErr == nil {
			return nil, ValidateIP(addr, policy)
		}
		return nil, fmt.Errorf("%w: zoned host %q is blocked", ErrSSRFBlocked, host)
	}
	lowerHost := strings.TrimRight(strings.ToLower(host), ".")
	if imdsHostnames[lowerHost] || netaddr.IsMetadataHostname(lowerHost) {
		return nil, fmt.Errorf("%w: %w: host %q", ErrSSRFBlocked, ErrIMDSBlocked, host)
	}
	if netaddr.IsNonCanonicalNumericHost(lowerHost) {
		return nil, fmt.Errorf("%w: OIDC non-canonical numeric host %q is blocked", ErrSSRFBlocked, host)
	}
	if addr, parseErr := netip.ParseAddr(lowerHost); parseErr == nil {
		if err := ValidateIP(addr, policy); err != nil {
			return nil, err
		}
	}
	return parsed, nil
}

// ValidateIP checks whether addr is permitted by policy. Cloud IMDS endpoints,
// link-local addresses, unspecified addresses, multicast ranges, and special
// translated/tunneled IPv6 ranges (NAT64, 6to4, Teredo, site-local) are always
// blocked regardless of AllowPrivateLANIssuer.
func ValidateIP(addr netip.Addr, policy SSRFPolicy) error {
	if !addr.IsValid() {
		return fmt.Errorf("%w: invalid IP address", ErrSSRFBlocked)
	}
	if addr.Zone() != "" {
		stripped := addr.WithZone("").Unmap()
		for _, imds := range imdsExactAddrs {
			if stripped == imds {
				return fmt.Errorf("%w: %w: zoned address %s", ErrSSRFBlocked, ErrIMDSBlocked, addr)
			}
		}
		for _, prefix := range linkLocalPrefixes {
			if prefix.Contains(stripped) {
				return fmt.Errorf("%w: %w: zoned link-local address %s", ErrSSRFBlocked, ErrIMDSBlocked, addr)
			}
		}
		return fmt.Errorf("%w: zoned IP address %s is blocked", ErrSSRFBlocked, addr)
	}
	addr = addr.Unmap()
	for _, imds := range imdsExactAddrs {
		if addr == imds {
			return fmt.Errorf("%w: %w: %s", ErrSSRFBlocked, ErrIMDSBlocked, addr)
		}
	}
	for _, prefix := range linkLocalPrefixes {
		if prefix.Contains(addr) {
			return fmt.Errorf("%w: %w: link-local address %s", ErrSSRFBlocked, ErrIMDSBlocked, addr)
		}
	}
	if netaddr.IsDisallowedMetadataOrSpecial(addr) {
		return fmt.Errorf("%w: disallowed address %s", ErrSSRFBlocked, addr)
	}
	if !policy.AllowPrivateLANIssuer && !netaddr.IsPublicIP(addr) {
		return fmt.Errorf("%w: %w: %s", ErrSSRFBlocked, ErrPrivateLANBlocked, addr)
	}
	return nil
}

type ssrfDialer struct {
	dialer   *net.Dialer
	resolver IPResolver
	policy   SSRFPolicy
}

func (d *ssrfDialer) dialOIDC(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, fmt.Errorf("%w: invalid OIDC dial target %q: %w", ErrSSRFBlocked, addr, err)
	}
	if strings.Contains(host, "%") {
		if ip, parseErr := netip.ParseAddr(host); parseErr == nil {
			return nil, ValidateIP(ip, d.policy)
		}
		return nil, fmt.Errorf("%w: zoned host %q is blocked", ErrSSRFBlocked, host)
	}
	lowerHost := strings.TrimRight(strings.ToLower(strings.TrimSpace(host)), ".")
	if imdsHostnames[lowerHost] || netaddr.IsMetadataHostname(lowerHost) {
		return nil, fmt.Errorf("%w: %w: host %q", ErrSSRFBlocked, ErrIMDSBlocked, host)
	}
	if netaddr.IsNonCanonicalNumericHost(lowerHost) {
		return nil, fmt.Errorf("%w: OIDC non-canonical numeric host %q is blocked", ErrSSRFBlocked, host)
	}

	var candidates []netip.Addr
	if ip, parseErr := netip.ParseAddr(lowerHost); parseErr == nil {
		if err := ValidateIP(ip, d.policy); err != nil {
			return nil, err
		}
		candidates = []netip.Addr{ip.Unmap()}
	} else {
		resolved, lookupErr := d.resolver.LookupNetIP(ctx, "ip", host)
		if lookupErr != nil {
			return nil, fmt.Errorf("sso: resolve %q: %w", host, lookupErr)
		}
		if len(resolved) == 0 {
			return nil, fmt.Errorf("%w: OIDC host %q resolved no IP addresses", ErrSSRFBlocked, host)
		}
		for _, ip := range resolved {
			if err := ValidateIP(ip, d.policy); err != nil {
				return nil, err
			}
			candidates = append(candidates, ip.Unmap())
		}
	}

	var lastErr error
	for _, ip := range candidates {
		endpoint := net.JoinHostPort(ip.String(), port)
		conn, dialErr := d.dialer.DialContext(ctx, network, endpoint)
		if dialErr == nil {
			return conn, nil
		}
		lastErr = dialErr
	}
	return nil, lastErr
}

type safeRoundTripper struct {
	policy SSRFPolicy
	base   http.RoundTripper
}

func (rt *safeRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if req == nil || req.URL == nil {
		return nil, fmt.Errorf("%w: missing request URL", ErrInvalidConfig)
	}
	if _, err := ValidateEndpointURL(req.URL.String(), rt.policy); err != nil {
		return nil, err
	}
	return rt.base.RoundTrip(req)
}

// NewSafeHTTPClient builds an *http.Client that enforces SSRFPolicy before
// requests, across redirects, and on every resolved IP address right before
// dialing to prevent DNS rebinding attacks. Redirects are refused for
// non-GET/HEAD or credential-bearing requests and for HTTPS-to-HTTP downgrades.
func NewSafeHTTPClient(policy SSRFPolicy) *http.Client {
	reqTimeout := policy.RequestTimeout
	if reqTimeout <= 0 {
		reqTimeout = defaultRequestTimeout
	}
	dialTimeout := policy.DialTimeout
	if dialTimeout <= 0 {
		dialTimeout = defaultDialTimeout
	}
	maxRedirects := policy.MaxRedirects
	if maxRedirects == 0 {
		maxRedirects = defaultMaxRedirects
	}
	resolver := policy.Resolver
	if resolver == nil {
		resolver = net.DefaultResolver
	}

	var tlsCfg *tls.Config
	if policy.TLSConfig != nil {
		tlsCfg = policy.TLSConfig.Clone()
		if tlsCfg.MinVersion < tls.VersionTLS12 {
			tlsCfg.MinVersion = tls.VersionTLS12
		}
	} else {
		tlsCfg = &tls.Config{
			MinVersion: tls.VersionTLS12,
		}
	}

	dialer := &net.Dialer{
		Timeout:   dialTimeout,
		KeepAlive: 30 * time.Second,
	}

	safeDial := &ssrfDialer{
		dialer:   dialer,
		resolver: resolver,
		policy:   policy,
	}

	transport := airgap.GuardTransportInPlace(&http.Transport{
		Proxy:                 nil,
		TLSClientConfig:       tlsCfg,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          16,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
		DialContext:           safeDial.dialOIDC,
	}, nil, "sync", "auth")

	return &http.Client{
		Timeout: reqTimeout,
		Transport: &safeRoundTripper{
			policy: policy,
			base:   transport,
		},
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if maxRedirects < 0 {
				return fmt.Errorf("%w: redirects are disabled", ErrSSRFBlocked)
			}
			if isRedirectForbiddenRequest(req, via) {
				return fmt.Errorf("%w: redirects are disabled for credentialed or non-GET requests", ErrSSRFBlocked)
			}
			if len(via) > maxRedirects {
				return fmt.Errorf("%w: redirect limit exceeded", ErrSSRFBlocked)
			}
			if _, err := ValidateEndpointURL(req.URL.String(), policy); err != nil {
				return err
			}
			if isTLSDowngradeRedirect(req, via) {
				return fmt.Errorf("%w: %w: redirect downgrades https to %s", ErrSSRFBlocked, ErrInvalidScheme, req.URL.Scheme)
			}
			return nil
		},
	}
}

func isRedirectForbiddenRequest(req *http.Request, via []*http.Request) bool {
	if requestForbidsRedirect(req) {
		return true
	}
	for _, prev := range via {
		if requestForbidsRedirect(prev) {
			return true
		}
	}
	return false
}

func requestForbidsRedirect(r *http.Request) bool {
	if r == nil {
		return false
	}
	if r.Method != "" && r.Method != http.MethodGet && r.Method != http.MethodHead {
		return true
	}
	if r.Header.Get("Authorization") != "" ||
		r.Header.Get("Proxy-Authorization") != "" ||
		r.Header.Get("Cookie") != "" {
		return true
	}
	return false
}

func isTLSDowngradeRedirect(req *http.Request, via []*http.Request) bool {
	if req == nil || req.URL == nil {
		return false
	}
	if strings.EqualFold(req.URL.Scheme, "https") {
		return false
	}
	for _, prev := range via {
		if prev != nil && prev.URL != nil && strings.EqualFold(prev.URL.Scheme, "https") {
			return true
		}
	}
	return false
}
