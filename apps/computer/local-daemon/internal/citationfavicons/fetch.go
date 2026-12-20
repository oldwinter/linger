package citationfavicons

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/net/html"

	ng "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/netguard"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

const (
	defaultMaxIconBytes     = int64(128 * 1024)
	defaultMaxHeadScanBytes = int64(64 * 1024)
	defaultFetchTimeout     = 4 * time.Second
	defaultDialTimeout      = 2 * time.Second
	defaultHeaderTimeout    = 3 * time.Second
	maxUpstreamRedirects    = 3
	maxHTMLIconCandidates   = 2
	maxHostLength           = 253
	maxLabelLength          = 63
	faviconUserAgent        = "LingerX-FaviconProxy/1.0"
)

var (
	// ErrInvalidHost indicates the requested host parameter is not a valid public DNS domain.
	ErrInvalidHost = errors.New("invalid public favicon host")
	// ErrSSRFBlocked indicates a target host, redirect, or resolved IP violated public-IP SSRF policy.
	ErrSSRFBlocked = errors.New("favicon upstream blocked by SSRF policy")
	// ErrTooManyRedirects indicates upstream exceeded the 3-hop redirect limit.
	ErrTooManyRedirects = errors.New("too many favicon redirects")
	// ErrNotFound indicates no valid raster favicon could be fetched for the domain.
	ErrNotFound = errors.New("no valid raster favicon found")
)

type fetchedFavicon struct {
	data          []byte
	contentType   string
	receivedBytes int64
}

// NormalizePublicHost validates raw as a strict public DNS hostname (never an
// IPv4/IPv6 literal, non-canonical numeric IPv4, localhost, .local, .internal,
// .home.arpa, single-label name, port, userinfo, path, or illegal character)
// and returns its canonical lowercase form without a trailing root dot.
func NormalizePublicHost(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > maxHostLength {
		return "", ErrInvalidHost
	}
	for i := 0; i < len(trimmed); i++ {
		c := trimmed[i]
		if c <= 0x20 || c >= 0x7f {
			return "", ErrInvalidHost
		}
		switch c {
		case '/', '\\', '?', '#', '@', ':', '[', ']', '%', ';', ',', '"', '\'', '<', '>':
			return "", ErrInvalidHost
		}
	}
	if strings.HasPrefix(trimmed, ".") || strings.Contains(trimmed, "..") {
		return "", ErrInvalidHost
	}
	host := strings.ToLower(strings.TrimSuffix(trimmed, "."))
	if host == "" || len(host) > maxHostLength || !strings.Contains(host, ".") {
		return "", ErrInvalidHost
	}
	if _, err := netip.ParseAddr(host); err == nil {
		return "", ErrInvalidHost
	}
	if ng.IsAlternativeIPv4Host(host) {
		return "", ErrInvalidHost
	}
	if host == "localhost" ||
		strings.HasSuffix(host, ".localhost") ||
		strings.HasSuffix(host, ".local") ||
		strings.HasSuffix(host, ".internal") ||
		strings.HasSuffix(host, ".home.arpa") ||
		strings.HasSuffix(host, ".localdomain") {
		return "", ErrInvalidHost
	}
	if err := netaddr.ValidatePublicHostSyntax(host); err != nil {
		return "", ErrInvalidHost
	}
	labels := strings.Split(host, ".")
	if len(labels) < 2 {
		return "", ErrInvalidHost
	}
	for _, label := range labels {
		if len(label) == 0 || len(label) > maxLabelLength {
			return "", ErrInvalidHost
		}
		if !isASCIIAlphaNum(label[0]) || !isASCIIAlphaNum(label[len(label)-1]) {
			return "", ErrInvalidHost
		}
		for i := 0; i < len(label); i++ {
			c := label[i]
			if !isASCIIAlphaNum(c) && c != '-' {
				return "", ErrInvalidHost
			}
		}
	}
	tld := labels[len(labels)-1]
	if isAllDigits(tld) {
		return "", ErrInvalidHost
	}
	return host, nil
}

// SniffSafeRasterImage verifies payload magic bytes and rejects remote SVG,
// HTML, XML, oversized, or unknown payloads. Only safe raster formats (ICO,
// PNG, WebP, JPEG, GIF) are accepted, returning the canonical MIME type derived
// from the actual file header rather than trusting the remote Content-Type.
func SniffSafeRasterImage(data []byte, declaredContentType string, maxBytes int64) (string, bool) {
	if maxBytes <= 0 {
		maxBytes = defaultMaxIconBytes
	}
	if len(data) == 0 || int64(len(data)) > maxBytes {
		return "", false
	}
	lowerCT := strings.ToLower(strings.TrimSpace(declaredContentType))
	if strings.Contains(lowerCT, "svg") ||
		strings.Contains(lowerCT, "html") ||
		strings.Contains(lowerCT, "javascript") ||
		strings.Contains(lowerCT, "xml") {
		return "", false
	}
	if looksLikeMarkup(data) {
		return "", false
	}

	switch {
	case len(data) >= 8 && bytes.Equal(data[:8], []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}):
		return "image/png", true
	case len(data) >= 6 && (bytes.Equal(data[:6], []byte("GIF87a")) || bytes.Equal(data[:6], []byte("GIF89a"))):
		return "image/gif", true
	case len(data) >= 3 && data[0] == 0xff && data[1] == 0xd8 && data[2] == 0xff:
		return "image/jpeg", true
	case len(data) >= 12 && bytes.Equal(data[:4], []byte("RIFF")) && bytes.Equal(data[8:12], []byte("WEBP")):
		return "image/webp", true
	case len(data) >= 22 && data[0] == 0x00 && data[1] == 0x00 && data[2] == 0x01 && data[3] == 0x00 &&
		binary.LittleEndian.Uint16(data[4:6]) >= 1:
		return "image/x-icon", true
	default:
		return "", false
	}
}

func looksLikeMarkup(data []byte) bool {
	trimmed := data
	if bytes.HasPrefix(trimmed, []byte{0xef, 0xbb, 0xbf}) {
		trimmed = trimmed[3:]
	}
	trimmed = bytes.TrimLeft(trimmed, " \t\r\n")
	if len(trimmed) == 0 {
		return true
	}
	if trimmed[0] == '<' {
		return true
	}
	return false
}

func (p *Proxy) buildUpstreamHTTPClient() *http.Client {
	baseTransport, ok := http.DefaultTransport.(*http.Transport)
	var tr *http.Transport
	if ok && baseTransport != nil {
		tr = baseTransport.Clone()
	} else {
		tr = &http.Transport{}
	}
	// Never inherit HTTP_PROXY/HTTPS_PROXY so environment proxies cannot bypass DialContext SSRF checks.
	tr.Proxy = nil
	tr.ResponseHeaderTimeout = defaultHeaderTimeout
	tr.MaxIdleConnsPerHost = 2
	tr.DialContext = p.dialContext()

	return &http.Client{
		Transport: tr,
		Timeout:   p.fetchTimeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= maxUpstreamRedirects {
				return ErrTooManyRedirects
			}
			if p.IsAirGapped() {
				return airgap.ErrBlocked
			}
			if err := p.validateUpstreamURL(req.URL); err != nil {
				return err
			}
			req.Header.Set("User-Agent", faviconUserAgent)
			return nil
		},
	}
}

func (p *Proxy) validateUpstreamURL(target *url.URL) error {
	if target == nil || target.Host == "" || target.User != nil {
		return ErrSSRFBlocked
	}
	scheme := strings.ToLower(target.Scheme)
	if p.allowTestHTTP {
		if scheme != "http" && scheme != "https" {
			return ErrSSRFBlocked
		}
	} else if scheme != "https" {
		return ErrSSRFBlocked
	}

	host := target.Hostname()
	if _, err := NormalizePublicHost(host); err != nil {
		return ErrSSRFBlocked
	}
	if !p.allowTestHTTP {
		if port := target.Port(); port != "" && port != "443" {
			return ErrSSRFBlocked
		}
	}
	return nil
}

func (p *Proxy) dialContext() func(ctx context.Context, network, address string) (net.Conn, error) {
	lookup := p.lookupNetIP
	if lookup == nil {
		lookup = net.DefaultResolver.LookupNetIP
	}
	hasTUN := p.hasTUNFakeIP
	if hasTUN == nil {
		hasTUN = ng.HasActiveTUNFakeIPInterface
	}

	return func(ctx context.Context, network, address string) (net.Conn, error) {
		if p.IsAirGapped() {
			return nil, airgap.ErrBlocked
		}
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, ErrSSRFBlocked
		}
		if _, err := NormalizePublicHost(host); err != nil {
			return nil, ErrSSRFBlocked
		}

		ips, err := lookup(ctx, "ip", host)
		if err != nil {
			return nil, err
		}
		if len(ips) == 0 {
			return nil, ErrSSRFBlocked
		}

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
			if p.validateResolvedIP != nil {
				if err := p.validateResolvedIP(ip); err != nil {
					return nil, ErrSSRFBlocked
				}
				allowed = append(allowed, ip.Unmap())
				continue
			}
			if ng.IsPublicIP(ip) {
				allowed = append(allowed, ip.Unmap())
				continue
			}
			if !p.IsAirGapped() && ng.IsTUNFakeIP(ip) && ng.IsPublicHostname(host) && tunOK() {
				unmapped := ip.Unmap()
				if allowedFakeIPs == nil {
					allowedFakeIPs = make(map[netip.Addr]struct{}, len(ips))
				}
				allowedFakeIPs[unmapped] = struct{}{}
				allowed = append(allowed, unmapped)
				continue
			}
			return nil, ErrSSRFBlocked
		}

		dialFn := p.dialOverride
		if dialFn == nil {
			dialer := &net.Dialer{
				Timeout:   defaultDialTimeout,
				KeepAlive: 15 * time.Second,
			}
			if p.validateResolvedIP == nil {
				dialer.Control = publicOnlyDialControl(allowedFakeIPs)
			}
			dialFn = dialer.DialContext
		}

		var lastErr error
		for _, ip := range ng.PreferIPv4(allowed) {
			conn, dialErr := dialFn(ctx, network, net.JoinHostPort(ip.String(), port))
			if dialErr == nil {
				return conn, nil
			}
			lastErr = dialErr
		}
		return nil, lastErr
	}
}

func publicOnlyDialControl(allowedFakeIPs map[netip.Addr]struct{}) func(string, string, syscall.RawConn) error {
	return func(_, address string, _ syscall.RawConn) error {
		addrPort, err := netip.ParseAddrPort(address)
		if err != nil {
			return ErrSSRFBlocked
		}
		addr := addrPort.Addr()
		if ng.IsPublicIP(addr) {
			return nil
		}
		if len(allowedFakeIPs) > 0 && ng.IsTUNFakeIP(addr) {
			if _, ok := allowedFakeIPs[addr.Unmap()]; ok {
				return nil
			}
		}
		return ErrSSRFBlocked
	}
}

func (p *Proxy) originURLForHost(host, reqPath string) (*url.URL, error) {
	if p.originURLBuilder != nil {
		raw := p.originURLBuilder(host, reqPath)
		parsed, err := url.Parse(raw)
		if err != nil {
			return nil, err
		}
		if err := p.validateUpstreamURL(parsed); err != nil {
			return nil, err
		}
		return parsed, nil
	}
	parsed := &url.URL{
		Scheme: "https",
		Host:   host,
		Path:   reqPath,
	}
	if err := p.validateUpstreamURL(parsed); err != nil {
		return nil, err
	}
	return parsed, nil
}

func (p *Proxy) fetchFromOrigin(ctx context.Context, host string) (fetchedFavicon, error) {
	fetchCtx, cancel := context.WithTimeout(ctx, p.fetchTimeout)
	defer cancel()

	var totalReceived int64

	// Step 1: Direct https://<host>/favicon.ico fetch.
	directURL, err := p.originURLForHost(host, "/favicon.ico")
	if err != nil {
		return fetchedFavicon{}, err
	}
	iconBytes, iconCT, n, fetchErr := p.fetchRasterCandidate(fetchCtx, directURL)
	totalReceived += n
	if fetchErr == nil && len(iconBytes) > 0 {
		return fetchedFavicon{
			data:          iconBytes,
			contentType:   iconCT,
			receivedBytes: totalReceived,
		}, nil
	}
	if errors.Is(fetchErr, airgap.ErrBlocked) || errors.Is(fetchErr, ErrSSRFBlocked) {
		return fetchedFavicon{receivedBytes: totalReceived}, fetchErr
	}
	if fetchCtx.Err() != nil {
		return fetchedFavicon{receivedBytes: totalReceived}, fetchCtx.Err()
	}

	// Step 2: Bounded <= 64 KiB HTML <head> scan on https://<host>/ for <link rel="icon"|"shortcut icon"|"apple-touch-icon">.
	pageURL, err := p.originURLForHost(host, "/")
	if err != nil {
		return fetchedFavicon{receivedBytes: totalReceived}, err
	}
	candidates, headBytes, headErr := p.discoverHeadIconURLs(fetchCtx, pageURL)
	totalReceived += headBytes
	if errors.Is(headErr, airgap.ErrBlocked) || errors.Is(headErr, ErrSSRFBlocked) {
		return fetchedFavicon{receivedBytes: totalReceived}, headErr
	}

	tried := map[string]struct{}{
		directURL.String(): {},
	}
	attempted := 0
	for _, candidateURL := range candidates {
		if attempted >= maxHTMLIconCandidates || fetchCtx.Err() != nil {
			break
		}
		key := candidateURL.String()
		if _, dup := tried[key]; dup {
			continue
		}
		tried[key] = struct{}{}
		if err := p.validateUpstreamURL(candidateURL); err != nil {
			continue
		}
		attempted++
		data, ct, bytesRead, candErr := p.fetchRasterCandidate(fetchCtx, candidateURL)
		totalReceived += bytesRead
		if candErr == nil && len(data) > 0 {
			return fetchedFavicon{
				data:          data,
				contentType:   ct,
				receivedBytes: totalReceived,
			}, nil
		}
		if errors.Is(candErr, airgap.ErrBlocked) || errors.Is(candErr, ErrSSRFBlocked) {
			return fetchedFavicon{receivedBytes: totalReceived}, candErr
		}
	}

	return fetchedFavicon{receivedBytes: totalReceived}, ErrNotFound
}

func (p *Proxy) fetchRasterCandidate(ctx context.Context, target *url.URL) ([]byte, string, int64, error) {
	if p.IsAirGapped() {
		return nil, "", 0, airgap.ErrBlocked
	}
	if err := p.validateUpstreamURL(target); err != nil {
		return nil, "", 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
	if err != nil {
		return nil, "", 0, err
	}
	req.Header.Set("User-Agent", faviconUserAgent)
	req.Header.Set("Accept", "image/x-icon, image/vnd.microsoft.icon, image/png, image/webp, image/jpeg, image/gif;q=0.9, */*;q=0.1")

	resp, err := p.httpClient.Do(req)
	if err != nil {
		return nil, "", 0, classifyUpstreamError(err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusOK {
		return nil, "", 0, ErrNotFound
	}
	if resp.ContentLength > p.maxIconBytes {
		return nil, "", 0, ErrNotFound
	}

	data, readErr := io.ReadAll(io.LimitReader(resp.Body, p.maxIconBytes+1))
	bytesRead := int64(len(data))
	if readErr != nil {
		return nil, "", bytesRead, readErr
	}
	if bytesRead == 0 || bytesRead > p.maxIconBytes {
		return nil, "", bytesRead, ErrNotFound
	}
	sniffedCT, ok := SniffSafeRasterImage(data, resp.Header.Get("Content-Type"), p.maxIconBytes)
	if !ok {
		return nil, "", bytesRead, ErrNotFound
	}
	return data, sniffedCT, bytesRead, nil
}

func (p *Proxy) discoverHeadIconURLs(ctx context.Context, pageURL *url.URL) ([]*url.URL, int64, error) {
	if p.IsAirGapped() {
		return nil, 0, airgap.ErrBlocked
	}
	if err := p.validateUpstreamURL(pageURL); err != nil {
		return nil, 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, pageURL.String(), nil)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("User-Agent", faviconUserAgent)
	req.Header.Set("Accept", "text/html, application/xhtml+xml;q=0.9")

	resp, err := p.httpClient.Do(req)
	if err != nil {
		return nil, 0, classifyUpstreamError(err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusOK {
		return nil, 0, ErrNotFound
	}
	ct := strings.ToLower(strings.TrimSpace(resp.Header.Get("Content-Type")))
	if ct != "" && !strings.Contains(ct, "html") && !strings.Contains(ct, "xhtml") && !strings.Contains(ct, "text/plain") {
		return nil, 0, ErrNotFound
	}

	rawHead, readErr := io.ReadAll(io.LimitReader(resp.Body, p.maxHeadScanBytes))
	bytesRead := int64(len(rawHead))
	if readErr != nil && bytesRead == 0 {
		return nil, bytesRead, readErr
	}
	baseURL := pageURL
	if resp.Request != nil && resp.Request.URL != nil {
		baseURL = resp.Request.URL
	}
	return extractHeadIconURLs(rawHead, baseURL), bytesRead, nil
}

type scoredIconCandidate struct {
	target   *url.URL
	priority int
	order    int
}

func extractHeadIconURLs(headHTML []byte, baseURL *url.URL) []*url.URL {
	if len(headHTML) == 0 || baseURL == nil {
		return nil
	}
	tokenizer := html.NewTokenizer(bytes.NewReader(headHTML))
	var candidates []scoredIconCandidate
	order := 0

	for {
		tt := tokenizer.Next()
		switch tt {
		case html.ErrorToken:
			goto done
		case html.EndTagToken:
			nameBytes, _ := tokenizer.TagName()
			if strings.EqualFold(string(nameBytes), "head") {
				goto done
			}
		case html.StartTagToken, html.SelfClosingTagToken:
			nameBytes, hasAttr := tokenizer.TagName()
			tagName := strings.ToLower(string(nameBytes))
			if tagName == "body" {
				goto done
			}
			if tagName != "link" || !hasAttr {
				continue
			}

			var rel, href, linkType, sizes string
			for {
				keyBytes, valBytes, more := tokenizer.TagAttr()
				switch strings.ToLower(string(keyBytes)) {
				case "rel":
					rel = string(valBytes)
				case "href":
					href = strings.TrimSpace(string(valBytes))
				case "type":
					linkType = strings.ToLower(strings.TrimSpace(string(valBytes)))
				case "sizes":
					sizes = strings.ToLower(strings.TrimSpace(string(valBytes)))
				}
				if !more {
					break
				}
			}

			relScore := classifyIconRel(rel)
			if relScore == 0 || href == "" {
				continue
			}
			if strings.Contains(linkType, "svg") {
				continue
			}
			lowerHref := strings.ToLower(href)
			if strings.HasPrefix(lowerHref, "data:") || strings.HasPrefix(lowerHref, "javascript:") {
				continue
			}

			parsedHref, err := url.Parse(href)
			if err != nil {
				continue
			}
			resolved := baseURL.ResolveReference(parsedHref)
			if strings.HasSuffix(strings.ToLower(resolved.Path), ".svg") {
				continue
			}

			score := relScore + scoreIconHint(linkType, sizes)
			candidates = append(candidates, scoredIconCandidate{
				target:   resolved,
				priority: score,
				order:    order,
			})
			order++
		}
	}

done:
	if len(candidates) == 0 {
		return nil
	}
	sort.SliceStable(candidates, func(i, j int) bool {
		if candidates[i].priority != candidates[j].priority {
			return candidates[i].priority > candidates[j].priority
		}
		return candidates[i].order < candidates[j].order
	})
	out := make([]*url.URL, 0, len(candidates))
	for _, cand := range candidates {
		out = append(out, cand.target)
	}
	return out
}

func classifyIconRel(rel string) int {
	tokens := strings.Fields(strings.ToLower(rel))
	hasIcon := false
	hasAppleTouch := false
	for _, tok := range tokens {
		switch tok {
		case "icon":
			hasIcon = true
		case "apple-touch-icon", "apple-touch-icon-precomposed":
			hasAppleTouch = true
		}
	}
	if hasIcon {
		return 100
	}
	if hasAppleTouch {
		return 60
	}
	return 0
}

func scoreIconHint(linkType, sizes string) int {
	score := 0
	if strings.Contains(linkType, "png") || strings.Contains(linkType, "webp") || strings.Contains(linkType, "icon") {
		score += 10
	}
	if sizes != "" && sizes != "any" {
		for _, tok := range strings.Fields(sizes) {
			parts := strings.SplitN(tok, "x", 2)
			if len(parts) != 2 {
				continue
			}
			dim, err := strconv.Atoi(parts[0])
			if err != nil || dim <= 0 {
				continue
			}
			switch {
			case dim >= 24 && dim <= 64:
				score += 20
			case dim >= 16 && dim <= 128:
				score += 12
			case dim > 128 && dim <= 256:
				score += 4
			}
			break
		}
	}
	return score
}

func classifyUpstreamError(err error) error {
	if errors.Is(err, airgap.ErrBlocked) {
		return airgap.ErrBlocked
	}
	if errors.Is(err, ErrSSRFBlocked) {
		return ErrSSRFBlocked
	}
	if errors.Is(err, ErrTooManyRedirects) {
		return ErrTooManyRedirects
	}
	return err
}

func isASCIIAlphaNum(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
}

func isAllDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func formatCacheError(prefix string, err error) error {
	return fmt.Errorf("%s: %w", prefix, err)
}
