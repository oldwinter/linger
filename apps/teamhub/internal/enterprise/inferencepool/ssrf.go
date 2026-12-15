package inferencepool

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

// IPResolver resolves hostnames to IP addresses for IMDS SSRF validation.
type IPResolver interface {
	LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
}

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

// ValidateNodeURL validates that a node base URL uses http or https, carries no
// embedded credentials, and does not point to a cloud IMDS or link-local target.
// Private LAN (RFC1918, ULA) and loopback addresses are permitted because shared
// inference pool nodes operate on internal enterprise networks.
func ValidateNodeURL(rawURL string) (*url.URL, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return nil, &PoolError{
			Code:       ErrCodeInvalidNode,
			Message:    "node base_url is required",
			HTTPStatus: http.StatusBadRequest,
			Err:        ErrInvalidNode,
		}
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return nil, &PoolError{
			Code:       ErrCodeInvalidNode,
			Message:    fmt.Sprintf("invalid node base_url: %v", err),
			HTTPStatus: http.StatusBadRequest,
			Err:        ErrInvalidNode,
		}
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, &PoolError{
			Code:       ErrCodeSSRFBlocked,
			Message:    fmt.Sprintf("unsupported URL scheme %q", parsed.Scheme),
			HTTPStatus: http.StatusBadRequest,
			Err:        fmt.Errorf("%w: %w", ErrSSRFBlocked, ErrInvalidScheme),
		}
	}
	if parsed.User != nil {
		return nil, &PoolError{
			Code:       ErrCodeSSRFBlocked,
			Message:    "node URL must not contain embedded credentials",
			HTTPStatus: http.StatusBadRequest,
			Err:        ErrSSRFBlocked,
		}
	}
	host := strings.TrimSpace(parsed.Hostname())
	if host == "" {
		return nil, &PoolError{
			Code:       ErrCodeInvalidNode,
			Message:    "node base_url missing host",
			HTTPStatus: http.StatusBadRequest,
			Err:        ErrInvalidNode,
		}
	}
	if strings.Contains(host, "%") {
		errOut := fmt.Errorf("%w: zoned host %q is blocked", ErrSSRFBlocked, host)
		if addr, parseErr := netip.ParseAddr(host); parseErr == nil {
			return nil, ValidateNodeIP(addr)
		}
		return nil, &PoolError{
			Code:       ErrCodeSSRFBlocked,
			Message:    fmt.Sprintf("zoned host %q is blocked", host),
			HTTPStatus: http.StatusForbidden,
			Err:        errOut,
		}
	}
	lowerHost := strings.TrimRight(strings.ToLower(host), ".")
	if imdsHostnames[lowerHost] || netaddr.IsMetadataHostname(lowerHost) {
		return nil, &PoolError{
			Code:       ErrCodeSSRFBlocked,
			Message:    fmt.Sprintf("cloud metadata host %q is blocked", host),
			HTTPStatus: http.StatusForbidden,
			Err:        fmt.Errorf("%w: %w", ErrSSRFBlocked, ErrIMDSBlocked),
		}
	}
	if netaddr.IsNonCanonicalNumericHost(lowerHost) {
		return nil, &PoolError{
			Code:       ErrCodeSSRFBlocked,
			Message:    fmt.Sprintf("non-canonical numeric host %q is blocked", host),
			HTTPStatus: http.StatusForbidden,
			Err:        ErrSSRFBlocked,
		}
	}
	if addr, parseErr := netip.ParseAddr(lowerHost); parseErr == nil {
		if err := ValidateNodeIP(addr); err != nil {
			return nil, err
		}
	}
	return parsed, nil
}

// ValidateNodeIP checks that an IP address is safe for LAN inference pool
// outbound connections, unconditionally blocking cloud IMDS, link-local,
// unspecified, and multicast addresses (including IPv4-mapped IPv6 forms).
func ValidateNodeIP(addr netip.Addr) error {
	if !addr.IsValid() {
		return &PoolError{
			Code:       ErrCodeSSRFBlocked,
			Message:    "invalid IP address",
			HTTPStatus: http.StatusForbidden,
			Err:        ErrSSRFBlocked,
		}
	}
	if addr.Zone() != "" {
		stripped := addr.WithZone("").Unmap()
		for _, imds := range imdsExactAddrs {
			if stripped == imds {
				return &PoolError{
					Code:       ErrCodeSSRFBlocked,
					Message:    fmt.Sprintf("zoned cloud metadata address %s is blocked", addr),
					HTTPStatus: http.StatusForbidden,
					Err:        fmt.Errorf("%w: %w", ErrSSRFBlocked, ErrIMDSBlocked),
				}
			}
		}
		for _, prefix := range linkLocalPrefixes {
			if prefix.Contains(stripped) {
				return &PoolError{
					Code:       ErrCodeSSRFBlocked,
					Message:    fmt.Sprintf("zoned link-local address %s is blocked", addr),
					HTTPStatus: http.StatusForbidden,
					Err:        fmt.Errorf("%w: %w", ErrSSRFBlocked, ErrIMDSBlocked),
				}
			}
		}
		return &PoolError{
			Code:       ErrCodeSSRFBlocked,
			Message:    fmt.Sprintf("zoned IP address %s is blocked", addr),
			HTTPStatus: http.StatusForbidden,
			Err:        ErrSSRFBlocked,
		}
	}
	addr = addr.Unmap()
	for _, imds := range imdsExactAddrs {
		if addr == imds {
			return &PoolError{
				Code:       ErrCodeSSRFBlocked,
				Message:    fmt.Sprintf("cloud metadata address %s is blocked", addr),
				HTTPStatus: http.StatusForbidden,
				Err:        fmt.Errorf("%w: %w", ErrSSRFBlocked, ErrIMDSBlocked),
			}
		}
	}
	for _, prefix := range linkLocalPrefixes {
		if prefix.Contains(addr) {
			return &PoolError{
				Code:       ErrCodeSSRFBlocked,
				Message:    fmt.Sprintf("link-local address %s is blocked", addr),
				HTTPStatus: http.StatusForbidden,
				Err:        fmt.Errorf("%w: %w", ErrSSRFBlocked, ErrIMDSBlocked),
			}
		}
	}
	if netaddr.IsDisallowedMetadataOrSpecial(addr) {
		return &PoolError{
			Code:       ErrCodeSSRFBlocked,
			Message:    fmt.Sprintf("address %s is blocked", addr),
			HTTPStatus: http.StatusForbidden,
			Err:        ErrSSRFBlocked,
		}
	}
	return nil
}

type nodeSSRFDialer struct {
	dialer   *net.Dialer
	resolver IPResolver
}

func (d *nodeSSRFDialer) dialPoolNode(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, fmt.Errorf("%w: invalid node dial target %q: %w", ErrSSRFBlocked, addr, err)
	}
	if strings.Contains(host, "%") {
		if ip, parseErr := netip.ParseAddr(host); parseErr == nil {
			return nil, ValidateNodeIP(ip)
		}
		return nil, fmt.Errorf("%w: zoned host %q is blocked", ErrSSRFBlocked, host)
	}
	lowerHost := strings.TrimRight(strings.ToLower(strings.TrimSpace(host)), ".")
	if imdsHostnames[lowerHost] || netaddr.IsMetadataHostname(lowerHost) {
		return nil, fmt.Errorf("%w: %w: host %q", ErrSSRFBlocked, ErrIMDSBlocked, host)
	}
	if netaddr.IsNonCanonicalNumericHost(lowerHost) {
		return nil, fmt.Errorf("%w: pool node non-canonical numeric host %q is blocked", ErrSSRFBlocked, host)
	}

	var candidates []netip.Addr
	if ip, parseErr := netip.ParseAddr(lowerHost); parseErr == nil {
		if err := ValidateNodeIP(ip); err != nil {
			return nil, err
		}
		candidates = []netip.Addr{ip.Unmap()}
	} else {
		resolved, lookupErr := d.resolver.LookupNetIP(ctx, "ip", host)
		if lookupErr != nil {
			return nil, fmt.Errorf("inferencepool: resolve %q: %w", host, lookupErr)
		}
		if len(resolved) == 0 {
			return nil, fmt.Errorf("%w: pool node host %q resolved no IP addresses", ErrSSRFBlocked, host)
		}
		for _, ip := range resolved {
			if err := ValidateNodeIP(ip); err != nil {
				return nil, err
			}
			candidates = append(candidates, ip.Unmap())
		}
	}

	var lastErr error
	for _, ip := range candidates {
		targetAddr := net.JoinHostPort(ip.String(), port)
		conn, dialErr := d.dialer.DialContext(ctx, network, targetAddr)
		if dialErr == nil {
			return conn, nil
		}
		lastErr = dialErr
	}
	return nil, lastErr
}

type safeNodeRoundTripper struct {
	base http.RoundTripper
}

func (rt *safeNodeRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if req == nil || req.URL == nil {
		return nil, ErrInvalidNode
	}
	if _, err := ValidateNodeURL(req.URL.String()); err != nil {
		return nil, err
	}
	return rt.base.RoundTrip(req)
}

func newSafeNodeHTTPClient(timeout time.Duration, resolver IPResolver, tlsCfg *tls.Config) *http.Client {
	if resolver == nil {
		resolver = net.DefaultResolver
	}
	var clonedTLS *tls.Config
	if tlsCfg != nil {
		clonedTLS = tlsCfg.Clone()
		if clonedTLS.MinVersion < tls.VersionTLS12 {
			clonedTLS.MinVersion = tls.VersionTLS12
		}
	} else {
		clonedTLS = &tls.Config{
			MinVersion: tls.VersionTLS12,
		}
	}
	dialer := &net.Dialer{
		Timeout:   5 * time.Second,
		KeepAlive: 30 * time.Second,
	}
	nodeDial := &nodeSSRFDialer{
		dialer:   dialer,
		resolver: resolver,
	}
	transport := airgap.GuardTransportInPlace(&http.Transport{
		Proxy:                 nil,
		TLSClientConfig:       clonedTLS,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          64,
		MaxIdleConnsPerHost:   16,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
		DialContext:           nodeDial.dialPoolNode,
	}, nil, "model", "prompt")

	return &http.Client{
		Timeout: timeout,
		Transport: &safeNodeRoundTripper{
			base: transport,
		},
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > 2 {
				return fmt.Errorf("%w: redirect limit exceeded", ErrSSRFBlocked)
			}
			if _, err := ValidateNodeURL(req.URL.String()); err != nil {
				return err
			}
			return nil
		},
	}
}

func normalizeBaseURL(raw string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
	return strings.TrimSuffix(trimmed, "/v1")
}
