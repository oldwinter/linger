package urlpreview

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// Framing is what a probe learned about framing a page.
type Framing string

// Probe outcomes; they match the contract's UrlPreviewFraming values.
const (
	Allowed Framing = "allowed"
	Refused Framing = "refused"
	// Unknown means TeamHub did not read the page: it was unreachable, too
	// slow, redirected too often, busy with other probes, or on an address or
	// port TeamHub never requests.
	Unknown Framing = "unknown"
)

// ErrInvalidURL marks a URL that is not http or https, has no host, or
// carries credentials.
var ErrInvalidURL = errors.New("url is not an http or https page without credentials")

var errNotProbed = errors.New("page is not on a public address and standard port")

const (
	maxRedirects = 5
	probeTimeout = 5 * time.Second
	// Framing rules sit in a few headers; a site sending more is not read.
	maxHeaderBytes = 64 << 10
	// Bound request URL length to avoid oversized header/URL allocations.
	maxURLLength = 8192
	// Probes in flight across all callers; more answer Unknown at once, so
	// TeamHub cannot be turned into a request amplifier.
	maxConcurrentProbes = 8
	// Cap total pooled idle sockets across distinct probed hosts.
	maxIdleConns = maxConcurrentProbes * 2
	// Sites may send other headers to clients they do not recognize, so the
	// probe presents itself as a mainstream browser.
	userAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

type resolver interface {
	LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
}

type settings struct {
	proxy   func(*http.Request) (*url.URL, error)
	allowed func(netip.Addr) bool
	names   resolver
	ledger  *networkactivity.Ledger
	// anyPort lets tests reach local servers on their random ports.
	anyPort bool
}

// Prober requests pages for their framing rules. It sends HEAD, and GET
// only to a server that refuses HEAD, so following a one-time link rarely
// spends it. It requests only public addresses on the standard http and
// https ports. Without a proxy it checks the address it connects to, so a
// name that resolves elsewhere later cannot reach a private address. Through
// the environment's proxy, which resolves names itself, it checks the name's
// addresses before the request.
type Prober struct {
	settings
	slots   chan struct{}
	direct  *http.Client
	proxied *http.Client
}

// New returns a Prober that honors the environment's HTTP(S)_PROXY and
// NO_PROXY.
func New() *Prober {
	return NewWithLedger(nil)
}

// NewWithLedger returns a Prober that records Air-Gapped blocks to ledger.
func NewWithLedger(ledger *networkactivity.Ledger) *Prober {
	return newProber(settings{proxy: http.ProxyFromEnvironment, allowed: publicAddress, names: net.DefaultResolver, ledger: ledger})
}

func newProber(s settings) *Prober {
	if s.names == nil {
		s.names = net.DefaultResolver
	}
	guarded := &net.Dialer{
		Timeout: probeTimeout,
		Control: func(_, address string, _ syscall.RawConn) error {
			addrPort, err := netip.ParseAddrPort(address)
			if err != nil || addrPort.Addr().Zone() != "" || !s.allowed(addrPort.Addr().Unmap()) {
				return errNotProbed
			}
			return nil
		},
	}
	// Resolve hostnames up front and fail closed if any resolved address is
	// disallowed, then dial the verified IP literal through guarded so DNS
	// rebinding and mixed public/private records cannot bypass SSRF checks.
	directDial := func(ctx context.Context, network, address string) (net.Conn, error) {
		if airgap.Enabled() {
			return nil, airgap.ErrBlocked
		}
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, errNotProbed
		}
		if err := checkHostSyntaxWithPolicy(host, s.allowed); err != nil {
			return nil, err
		}
		normalized := netaddr.NormalizeHost(host)
		if addr, err := netip.ParseAddr(normalized); err == nil {
			if addr.Zone() != "" || !s.allowed(addr.Unmap()) {
				return nil, errNotProbed
			}
			return guarded.DialContext(ctx, network, net.JoinHostPort(addr.Unmap().String(), port))
		}
		addrs, err := s.names.LookupNetIP(ctx, "ip", host)
		if err != nil {
			return nil, err
		}
		if len(addrs) == 0 {
			return nil, errNotProbed
		}
		allowedAddrs := make([]netip.Addr, 0, len(addrs))
		for _, addr := range addrs {
			if addr.Zone() != "" || !s.allowed(addr.Unmap()) {
				return nil, errNotProbed
			}
			allowedAddrs = append(allowedAddrs, addr.Unmap())
		}
		var lastErr error
		for _, addr := range netaddr.PreferIPv4(allowedAddrs) {
			conn, dialErr := guarded.DialContext(ctx, network, net.JoinHostPort(addr.String(), port))
			if dialErr == nil {
				return conn, nil
			}
			lastErr = dialErr
		}
		if lastErr != nil {
			return nil, lastErr
		}
		return nil, errNotProbed
	}
	strictProxy := func(req *http.Request) (*url.URL, error) {
		if s.proxy == nil {
			return nil, errNotProbed
		}
		proxyURL, err := s.proxy(req)
		if err != nil || proxyURL == nil {
			return nil, errNotProbed
		}
		return proxyURL, nil
	}
	// Redirects are followed by Probe so each hop is checked.
	lastResponse := func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	transport := func(proxy func(*http.Request) (*url.URL, error), dial func(context.Context, string, string) (net.Conn, error)) *http.Transport {
		return &http.Transport{
			Proxy:                  proxy,
			DialContext:            dial,
			TLSHandshakeTimeout:    probeTimeout,
			ResponseHeaderTimeout:  probeTimeout,
			MaxResponseHeaderBytes: maxHeaderBytes,
			MaxIdleConns:           maxIdleConns,
			MaxIdleConnsPerHost:    1,
			IdleConnTimeout:        30 * time.Second,
		}
	}
	return &Prober{
		settings: s,
		slots:    make(chan struct{}, maxConcurrentProbes),
		direct:   &http.Client{Transport: transport(nil, directDial), CheckRedirect: lastResponse},
		proxied: &http.Client{
			Transport: transport(
				strictProxy,
				airgap.WrapDialContext((&net.Dialer{Timeout: probeTimeout}).DialContext, s.ledger, "preview", "url_preview"),
			),
			CheckRedirect: lastResponse,
		},
	}
}

// Probe reads the framing rules of the page at rawURL for a Linger page
// served over pageScheme ("http" or "https"; empty when unknown). It fails
// only for an invalid URL; a page it did not read is Unknown.
func (p *Prober) Probe(ctx context.Context, rawURL, pageScheme string) (Framing, error) {
	if airgap.Enabled() {
		if parsed, err := url.Parse(strings.TrimSpace(rawURL)); err == nil {
			airgap.RecordBlocked(p.ledger, networkactivity.Scope{}, "preview", "url_preview", parsed.Hostname())
		}
		return Unknown, nil
	}
	target, err := parsePage(rawURL)
	if err != nil {
		return "", err
	}
	select {
	case p.slots <- struct{}{}:
		defer func() { <-p.slots }()
	default:
		return Unknown, nil
	}
	ctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	for hop := 0; hop <= maxRedirects; hop++ {
		header, location, err := p.headers(ctx, target)
		if err != nil {
			return Unknown, nil
		}
		if location == "" {
			if refusesFraming(header, pageScheme) {
				return Refused, nil
			}
			return Allowed, nil
		}
		next, err := target.Parse(location)
		if err != nil {
			return Unknown, nil
		}
		checked, err := checkPage(next)
		if err != nil {
			return Unknown, nil
		}
		// Never downgrade an HTTPS target to plaintext HTTP across redirects.
		if target.Scheme == "https" && checked.Scheme == "http" {
			return Unknown, nil
		}
		target = checked
	}
	return Unknown, nil
}

// headers returns a page's response headers, or the redirect it answers
// with.
func (p *Prober) headers(ctx context.Context, target *url.URL) (http.Header, string, error) {
	if !p.anyPort && !standardPort(target) {
		return nil, "", errNotProbed
	}
	response, err := p.send(ctx, http.MethodHead, target)
	if err == nil && (response.StatusCode == http.StatusMethodNotAllowed || response.StatusCode == http.StatusNotImplemented) {
		_ = response.Body.Close()
		response, err = p.send(ctx, http.MethodGet, target)
	}
	if err != nil {
		if response != nil && response.Body != nil {
			_ = response.Body.Close()
		}
		return nil, "", err
	}
	// The body is never read; closing it ends the request.
	_ = response.Body.Close()
	if isRedirectStatus(response.StatusCode) {
		return response.Header, response.Header.Get("Location"), nil
	}
	return response.Header, "", nil
}

func isRedirectStatus(code int) bool {
	switch code {
	case http.StatusMovedPermanently, http.StatusFound, http.StatusSeeOther,
		http.StatusTemporaryRedirect, http.StatusPermanentRedirect:
		return true
	default:
		return false
	}
}

func (p *Prober) send(ctx context.Context, method string, target *url.URL) (*http.Response, error) {
	if err := p.checkHostSyntax(target.Hostname()); err != nil {
		return nil, err
	}
	request, err := http.NewRequestWithContext(ctx, method, target.String(), nil)
	if err != nil {
		return nil, err
	}
	request.Header.Set("User-Agent", userAgent)
	request.Header.Set("Accept", "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8")
	proxyURL, err := p.proxy(request)
	if err != nil {
		return nil, err
	}
	if proxyURL == nil {
		return p.direct.Do(request)
	}
	if err := p.checkName(ctx, target.Hostname()); err != nil {
		return nil, err
	}
	return p.proxied.Do(request)
}

var ipv4Loopback = netip.AddrFrom4([4]byte{127, 0, 0, 1})

// checkHostSyntax rejects non-canonical IPv4 shorthand literals (such as hex,
// octal, or integer addresses) that proxy resolvers may interpret differently
// from netip, zoned IPs, control/whitespace characters, cloud metadata
// hostnames, and single-label or local-only hostnames when loopback is
// disallowed.
func (p *Prober) checkHostSyntax(host string) error {
	return checkHostSyntaxWithPolicy(host, p.allowed)
}

func checkHostSyntaxWithPolicy(host string, allowed func(netip.Addr) bool) error {
	if hasASCIIControlOrSpace(host) {
		return errNotProbed
	}
	trimmed := netaddr.NormalizeHost(host)
	if trimmed == "" || strings.Contains(host, "%") {
		return errNotProbed
	}
	if addr, err := netip.ParseAddr(host); err == nil {
		if addr.Zone() != "" || !allowed(addr.Unmap()) {
			return errNotProbed
		}
		return nil
	}
	if addr, err := netip.ParseAddr(trimmed); err == nil {
		if addr.Zone() != "" || !allowed(addr.Unmap()) {
			return errNotProbed
		}
		return nil
	}
	if netaddr.IsNonCanonicalNumericHost(trimmed) || netaddr.IsMetadataHostname(trimmed) {
		return errNotProbed
	}
	if !allowed(ipv4Loopback) && (netaddr.IsLocalOrInternalHostname(trimmed) || !strings.Contains(trimmed, ".")) {
		return errNotProbed
	}
	return nil
}

func hasASCIIControlOrSpace(value string) bool {
	for i := 0; i < len(value); i++ {
		if value[i] <= 0x20 || value[i] == 0x7f {
			return true
		}
	}
	return false
}

// checkName requires every address of host to be public. The proxy resolves
// the name again, so a name that changes its answer in between can still
// reach the proxy's private network; certificates stop that for https.
func (p *Prober) checkName(ctx context.Context, host string) error {
	if err := p.checkHostSyntax(host); err != nil {
		return err
	}
	trimmed := netaddr.NormalizeHost(host)
	if addr, err := netip.ParseAddr(host); err == nil {
		if addr.Zone() != "" || !p.allowed(addr.Unmap()) {
			return errNotProbed
		}
		return nil
	}
	if addr, err := netip.ParseAddr(trimmed); err == nil {
		if addr.Zone() != "" || !p.allowed(addr.Unmap()) {
			return errNotProbed
		}
		return nil
	}
	addrs, err := p.names.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return err
	}
	if len(addrs) == 0 {
		return errNotProbed
	}
	for _, addr := range addrs {
		if addr.Zone() != "" || !p.allowed(addr.Unmap()) {
			return errNotProbed
		}
	}
	return nil
}

// standardPort keeps the probe off other services on public hosts, so it
// cannot be used to tell which of their ports are open.
func standardPort(page *url.URL) bool {
	switch page.Port() {
	case "":
		return true
	case "80":
		return page.Scheme == "http"
	case "443":
		return page.Scheme == "https"
	}
	return false
}

func parsePage(rawURL string) (*url.URL, error) {
	if len(rawURL) == 0 || len(rawURL) > maxURLLength || !utf8.ValidString(rawURL) {
		return nil, ErrInvalidURL
	}
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return nil, ErrInvalidURL
	}
	return checkPage(parsed)
}

func checkPage(page *url.URL) (*url.URL, error) {
	if (page.Scheme != "http" && page.Scheme != "https") || page.Opaque != "" || page.Hostname() == "" || page.User != nil {
		return nil, ErrInvalidURL
	}
	page.Fragment = ""
	page.RawFragment = ""
	if len(page.String()) > maxURLLength {
		return nil, ErrInvalidURL
	}
	return page, nil
}

// IsPublicAddress reports whether addr is a non-zoned public unicast address,
// unmapping IPv4-mapped IPv6 literals before checking loopback, private,
// link-local, shared, documentation, translated, or reserved ranges.
func IsPublicAddress(addr netip.Addr) bool {
	if !addr.IsValid() || addr.Zone() != "" {
		return false
	}
	return publicAddress(addr.Unmap())
}

// publicAddress reports whether addr is a public unicast address, delegating
// to the shared secguard-go/netaddr classifier.
func publicAddress(addr netip.Addr) bool {
	return netaddr.IsPublicIP(addr)
}
