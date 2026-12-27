// Package artifact provides the shared download and extraction policy for managed installations.
package artifact

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/net/http/httpproxy"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/netguard"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	// NPMRegistry is the global npm registry endpoint.
	NPMRegistry = "https://registry.npmjs.org"
	// NPMChinaMirror is the China-region npm mirror endpoint.
	NPMChinaMirror = "https://registry.npmmirror.com"

	// UserAgent is the constant privacy-safe User-Agent sent on every
	// outbound download request; it contains no host, user, or ID info.
	UserAgent = "linger-computer-daemon"

	maxRedirects = 5
)

var (
	internalHosts = map[string]struct{}{
		"localhost":                  {},
		"metadata.google.internal":   {},
		"metadata.goog":              {},
		"instance-data.ec2.internal": {},
	}

	internalHostSuffixes = []string{
		".localhost",
		".local",
		".lan",
		".internal",
		".intranet",
		".corp",
		".home.arpa",
		".localdomain",
		".localnet",
		".private",
	}

	tunFakeIPv4Prefix = netip.MustParsePrefix("198.18.0.0/15")

	nonPublicIPv4Prefixes = []netip.Prefix{
		netip.MustParsePrefix("0.0.0.0/8"),
		netip.MustParsePrefix("10.0.0.0/8"),
		netip.MustParsePrefix("100.64.0.0/10"),
		netip.MustParsePrefix("127.0.0.0/8"),
		netip.MustParsePrefix("169.254.0.0/16"),
		netip.MustParsePrefix("172.16.0.0/12"),
		netip.MustParsePrefix("192.0.0.0/24"),
		netip.MustParsePrefix("192.0.2.0/24"),
		netip.MustParsePrefix("192.168.0.0/16"),
		tunFakeIPv4Prefix,
		netip.MustParsePrefix("198.51.100.0/24"),
		netip.MustParsePrefix("203.0.113.0/24"),
		netip.MustParsePrefix("224.0.0.0/4"),
		netip.MustParsePrefix("240.0.0.0/4"),
	}

	nat64WellKnownPrefix = netip.MustParsePrefix("64:ff9b::/96")
	ipv6DocPrefix        = netip.MustParsePrefix("2001:db8::/32")
	ipv6GlobalUnicast    = netip.MustParsePrefix("2000::/3")
	ipv6SiteLocalPrefix  = netip.MustParsePrefix("fec0::/10")

	chinaMirrorDomains = []string{"npmmirror.com", "aliyun.com", "goproxy.cn"}
)

type (
	lookupNetIPFunc func(ctx context.Context, network, host string) ([]netip.Addr, error)
	dialContextFunc func(ctx context.Context, network, address string) (net.Conn, error)
)

type httpDialDeps struct {
	lookup        lookupNetIPFunc
	publicDial    dialContextFunc
	hasTUNFakeIP  func() bool
	airgapEnabled func() bool
}

func publicArtifactDialControl(
	allowedFakeIPs map[netip.Addr]struct{},
	airgapEnabled func() bool,
) func(string, string, syscall.RawConn) error {
	return func(_, address string, _ syscall.RawConn) error {
		if airgapEnabled() {
			return airgap.ErrBlocked
		}
		addrPort, err := netip.ParseAddrPort(address)
		if err != nil {
			return netguard.ErrDisallowedIP
		}
		addr := addrPort.Addr()
		if isPublicIP(addr) && !netguard.IsDisallowedIP(addr) {
			return nil
		}
		if len(allowedFakeIPs) > 0 && netguard.IsTUNFakeIP(addr) {
			if _, ok := allowedFakeIPs[addr.Unmap()]; ok {
				return nil
			}
		}
		return netguard.ErrDisallowedIP
	}
}

// NewHTTPClient creates a guarded download client that honors configured proxies
// and fails closed under Air-Gapped Mode.
func NewHTTPClient(environment map[string]string) *http.Client {
	return newHTTPClientWithDeps(environment, httpDialDeps{})
}

func cloneBaseTransport() *http.Transport {
	if dt, ok := http.DefaultTransport.(*http.Transport); ok && dt != nil {
		return dt.Clone()
	}
	return &http.Transport{
		MaxIdleConns:          100,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: time.Second,
	}
}

func newHTTPClientWithDeps(
	environment map[string]string,
	deps httpDialDeps,
) *http.Client {
	lookupIP := deps.lookup
	if lookupIP == nil {
		lookupIP = net.DefaultResolver.LookupNetIP
	}
	hasTUN := deps.hasTUNFakeIP
	if hasTUN == nil {
		hasTUN = netguard.HasActiveTUNFakeIPInterface
	}
	airgapActive := deps.airgapEnabled
	if airgapActive == nil {
		airgapActive = airgap.Enabled
	}
	basePublicDialer := &net.Dialer{
		Timeout:   30 * time.Second,
		KeepAlive: 30 * time.Second,
		Control:   publicArtifactDialControl(nil, airgapActive),
	}
	rawPublicDial := basePublicDialer.DialContext
	if deps.publicDial != nil {
		rawPublicDial = deps.publicDial
	}

	// Clone http.DefaultTransport directly rather than registering a throwaway
	// netguard client, and disable keep-alives so ephemeral download clients
	// never pool idle sockets or require permanent airgap transport tracking.
	transport := cloneBaseTransport()
	transport.DisableKeepAlives = true

	var proxyHostsMu sync.RWMutex
	proxyHosts := collectConfiguredProxyHosts(environment)

	rawProxyFunc := buildProxyFunc(environment)
	transport.Proxy = func(req *http.Request) (*url.URL, error) {
		if airgapActive() {
			return nil, nil
		}
		proxyURL, err := rawProxyFunc(req)
		if err != nil || proxyURL == nil {
			return proxyURL, err
		}
		if host := strings.ToLower(strings.TrimRight(strings.TrimSpace(proxyURL.Hostname()), ".")); host != "" {
			proxyHostsMu.Lock()
			proxyHosts[host] = struct{}{}
			proxyHostsMu.Unlock()
		}
		return proxyURL, nil
	}

	baseDial := netguard.DialContext(false, 30*time.Second)

	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		if airgapActive() {
			airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, "updater", "artifact_download", host)
			return nil, airgap.ErrBlocked
		}
		lowerHost := strings.ToLower(strings.TrimRight(strings.TrimSpace(host), "."))
		proxyHostsMu.RLock()
		_, isProxy := proxyHosts[lowerHost]
		proxyHostsMu.RUnlock()
		if isProxy {
			// Local/corporate proxies still pass through netguard to block IMDS.
			return baseDial(ctx, network, address)
		}
		if ip, parseErr := netip.ParseAddr(lowerHost); parseErr == nil {
			if !isPublicIP(ip) || netguard.IsDisallowedIP(ip) {
				return nil, netguard.ErrDisallowedIP
			}
			return rawPublicDial(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
		}
		if err := validatePublicHTTPSHost(lowerHost); err != nil {
			return nil, netguard.ErrDisallowedIP
		}
		ips, err := lookupIP(ctx, "ip", host)
		if err != nil {
			return nil, err
		}
		allowed, allowedFakeIPs, err := filterDialAddrsWithDeps(lowerHost, ips, hasTUN, airgapActive)
		if err != nil {
			return nil, err
		}
		dialFn := rawPublicDial
		if deps.publicDial == nil && len(allowedFakeIPs) > 0 {
			perDial := &net.Dialer{
				Timeout:   30 * time.Second,
				KeepAlive: 30 * time.Second,
				Control:   publicArtifactDialControl(allowedFakeIPs, airgapActive),
			}
			dialFn = perDial.DialContext
		}
		var lastErr error
		for _, ip := range allowed {
			conn, dialErr := dialFn(ctx, network, net.JoinHostPort(ip.String(), port))
			if dialErr == nil {
				return conn, nil
			}
			lastErr = dialErr
		}
		return nil, lastErr
	}

	return &http.Client{
		Transport: transport,
		Jar:       nil,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if airgapActive() {
				host := ""
				if req != nil && req.URL != nil {
					host = req.URL.Hostname()
				}
				airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, "updater", "artifact_download", host)
				return airgap.ErrBlocked
			}
			if len(via) >= maxRedirects {
				return errors.New("too many redirects")
			}
			if !strings.EqualFold(req.URL.Scheme, "https") || req.URL.User != nil {
				return errors.New("redirect target must be HTTPS without credentials")
			}
			if err := validatePublicHTTPSHost(req.URL.Hostname()); err != nil {
				return fmt.Errorf("redirect target rejected: %w", err)
			}
			// Keep every redirect hop strictly read-only and privacy-minimal.
			if req.Header == nil {
				req.Header = make(http.Header)
			}
			req.Header.Del("Referer")
			req.Header.Del("Cookie")
			req.Header.Del("Authorization")
			req.Header.Del("X-Forwarded-For")
			req.Header.Set("User-Agent", UserAgent)
			return nil
		},
	}
}

// filterDialAddrsWithDeps selects DNS-resolved IP addresses that NewHTTPClient
// may dial for a validated public hostname. Public IPs (excluding
// netguard-disallowed ranges) are always permitted; RFC 2544 TUN FakeIP
// addresses (198.18.0.0/15) are permitted only when host is a validated non-IP
// public HTTPS hostname, Air-Gapped Mode is disabled, and an active TUN FakeIP
// interface is present.
func filterDialAddrsWithDeps(
	host string,
	ips []netip.Addr,
	hasTUN func() bool,
	airgapActive func() bool,
) ([]netip.Addr, map[netip.Addr]struct{}, error) {
	if airgapActive == nil {
		airgapActive = airgap.Enabled
	}
	if airgapActive() {
		return nil, nil, airgap.ErrBlocked
	}
	if hasTUN == nil {
		hasTUN = netguard.HasActiveTUNFakeIPInterface
	}
	lowerHost := strings.ToLower(strings.TrimRight(strings.TrimSpace(host), "."))
	if _, parseErr := netip.ParseAddr(lowerHost); parseErr == nil {
		return nil, nil, netguard.ErrDisallowedIP
	}
	if err := validatePublicHTTPSHost(lowerHost); err != nil {
		return nil, nil, netguard.ErrDisallowedIP
	}
	allowTUNFakeIP := !airgapActive() && netguard.IsPublicHostname(lowerHost)
	var checkedTUN, tunActive bool
	tunOK := func() bool {
		if !checkedTUN {
			checkedTUN = true
			tunActive = hasTUN()
		}
		return tunActive
	}
	allowed := make([]netip.Addr, 0, len(ips))
	var allowedFakeIPs map[netip.Addr]struct{}
	for _, ip := range ips {
		if !ip.IsValid() || ip.Zone() != "" {
			continue
		}
		unmapped := ip.Unmap()
		if isPublicIP(unmapped) && !netguard.IsDisallowedIP(unmapped) {
			allowed = append(allowed, unmapped)
			continue
		}
		if allowTUNFakeIP && isFakeIPProxyAddr(unmapped) && tunOK() {
			if allowedFakeIPs == nil {
				allowedFakeIPs = make(map[netip.Addr]struct{}, len(ips))
			}
			allowedFakeIPs[unmapped] = struct{}{}
			allowed = append(allowed, unmapped)
		}
	}
	if len(allowed) == 0 {
		return nil, nil, netguard.ErrDisallowedIP
	}
	return allowed, allowedFakeIPs, nil
}

func buildProxyFunc(environment map[string]string) func(*http.Request) (*url.URL, error) {
	httpProxy, okHTTP := LookupEnv(environment, "HTTP_PROXY")
	httpsProxy, okHTTPS := LookupEnv(environment, "HTTPS_PROXY")
	noProxy, okNo := LookupEnv(environment, "NO_PROXY")
	if !okHTTP && !okHTTPS && !okNo {
		return http.ProxyFromEnvironment
	}
	cfg := httpproxy.Config{
		HTTPProxy:  httpProxy,
		HTTPSProxy: httpsProxy,
		NoProxy:    noProxy,
	}
	fn := cfg.ProxyFunc()
	return func(req *http.Request) (*url.URL, error) {
		return fn(req.URL)
	}
}

func collectConfiguredProxyHosts(environment map[string]string) map[string]struct{} {
	hosts := make(map[string]struct{})
	addProxy := func(raw string) {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			return
		}
		if !strings.Contains(trimmed, "://") {
			trimmed = "http://" + trimmed
		}
		if parsed, err := url.Parse(trimmed); err == nil {
			if host := strings.ToLower(strings.TrimRight(strings.TrimSpace(parsed.Hostname()), ".")); host != "" {
				hosts[host] = struct{}{}
			}
		}
	}
	for _, key := range []string{"HTTPS_PROXY", "HTTP_PROXY"} {
		if val, ok := LookupEnv(environment, key); ok {
			addProxy(val)
		}
	}
	return hosts
}

// SourceRegion identifies the download mirror region of a URL.
func SourceRegion(rawURL string) string {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return "global"
	}
	host := strings.ToLower(strings.TrimRight(parsed.Hostname(), "."))
	for _, domain := range chinaMirrorDomains {
		if host == domain || strings.HasSuffix(host, "."+domain) {
			return "cn"
		}
	}
	return "global"
}

// OrderURLsByRegion puts the preferred region first, retaining mirrors for fallback.
func OrderURLsByRegion(region string, sources []string) []string {
	preferred := make([]string, 0, len(sources))
	fallback := make([]string, 0, len(sources))
	seen := make(map[string]struct{}, len(sources))
	for _, raw := range sources {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		if SourceRegion(trimmed) == region {
			preferred = append(preferred, trimmed)
		} else {
			fallback = append(fallback, trimmed)
		}
	}
	return append(preferred, fallback...)
}

// ValidatePublicHTTPSURL checks download URLs before any request is sent.
func ValidatePublicHTTPSURL(raw string) error {
	if raw == "" || strings.TrimSpace(raw) != raw {
		return errors.New("URL must not be empty or contain surrounding whitespace")
	}
	parsed, err := url.Parse(raw)
	if err != nil {
		return errors.New("malformed URL")
	}
	if !strings.EqualFold(parsed.Scheme, "https") {
		return fmt.Errorf("scheme %q is not https", parsed.Scheme)
	}
	if parsed.User != nil {
		return errors.New("embedded credentials are forbidden")
	}
	if parsed.RawQuery != "" || parsed.Fragment != "" || strings.Contains(raw, "?") || strings.Contains(raw, "#") {
		return errors.New("query strings and fragments are forbidden")
	}
	return validatePublicHTTPSHost(parsed.Hostname())
}

func validatePublicHTTPSHost(hostname string) error {
	host := strings.TrimRight(strings.ToLower(strings.TrimSpace(hostname)), ".")
	if host == "" {
		return errors.New("missing hostname")
	}
	if addr, parseErr := netip.ParseAddr(host); parseErr == nil {
		if !isPublicIP(addr) || netguard.IsDisallowedIP(addr) {
			return fmt.Errorf("non-public IP host %q", host)
		}
		return nil
	}
	// Reject dotted non-canonical IPv4 literals (such as 127.1, 0177.0.0.1,
	// 0x7f.0.0.1, 169.254.43518): valid public DNS TLDs are never purely decimal
	// digits or 0x-prefixed hex.
	if isNumericOrHexIPv4LikeHost(host) {
		return fmt.Errorf("unsupported IP literal host %q", host)
	}
	if _, forbidden := internalHosts[host]; forbidden || !strings.Contains(host, ".") {
		return fmt.Errorf("non-public host %q", host)
	}
	for _, suffix := range internalHostSuffixes {
		if strings.HasSuffix(host, suffix) {
			return fmt.Errorf("non-public host %q", host)
		}
	}
	return nil
}

func isNumericOrHexIPv4LikeHost(host string) bool {
	idx := strings.LastIndexByte(host, '.')
	if idx < 0 || idx == len(host)-1 {
		return false
	}
	lastLabel := host[idx+1:]
	if len(lastLabel) == 0 {
		return false
	}
	if strings.HasPrefix(lastLabel, "0x") && len(lastLabel) > 2 {
		for i := 2; i < len(lastLabel); i++ {
			c := lastLabel[i]
			if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
				return false
			}
		}
		return true
	}
	for i := range len(lastLabel) {
		if lastLabel[i] < '0' || lastLabel[i] > '9' {
			return false
		}
	}
	return true
}

func isPublicIP(addr netip.Addr) bool {
	if addr.Zone() != "" {
		return false
	}
	ip := addr.Unmap()
	if ip.Is4() {
		for _, prefix := range nonPublicIPv4Prefixes {
			if prefix.Contains(ip) {
				return false
			}
		}
		return true
	}
	if ip.Is6() {
		if nat64WellKnownPrefix.Contains(ip) {
			raw := ip.As16()
			v4 := netip.AddrFrom4([4]byte{raw[12], raw[13], raw[14], raw[15]})
			return isPublicIP(v4)
		}
		if ip.IsUnspecified() || ip.IsLoopback() || ip.IsMulticast() ||
			ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
			ipv6SiteLocalPrefix.Contains(ip) || ipv6DocPrefix.Contains(ip) {
			return false
		}
		return ipv6GlobalUnicast.Contains(ip)
	}
	return false
}

// isFakeIPProxyAddr reports whether addr is an unmapped RFC 2544 IPv4 address
// in 198.18.0.0/15, used by transparent TUN proxies (Clash/Mihomo, Surge,
// Shadowrocket, sing-box) in FakeIP DNS mode. Callers must allow this range
// only for DNS-resolved validated public HTTPS hostnames, never for literal IP
// URLs, manifests, or redirects.
func isFakeIPProxyAddr(addr netip.Addr) bool {
	return netguard.IsTUNFakeIP(addr)
}
