package mobilegateway

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
	"golang.org/x/net/http/httpproxy"
)

const (
	defaultSystemProxyCacheTTL    = 15 * time.Second
	defaultSystemProxyTimeout     = 1500 * time.Millisecond
	defaultDualStackFallbackDelay = 300 * time.Millisecond
	maxSystemProxyOutputBytes     = 64 << 10
	maxSystemProxyExceptionsLen   = 256
)

var (
	tunFakeIPPrefix = netip.MustParsePrefix("198.18.0.0/15")

	// errRelayTUNFakeIP identifies a direct Relay dial rejected because DNS
	// returned a TUN Fake-IP address in RFC 2544 (198.18.0.0/15) with no usable
	// local proxy.
	errRelayTUNFakeIP = errors.New("detected TUN Fake-IP range (198.18.0.0/15) with no usable local proxy; check local proxy settings or add the relay domain to TUN bypass/direct rules")

	// errRelayProxyConfig reports a malformed or SSRF-disallowed explicit proxy
	// configuration without echoing proxy credentials.
	errRelayProxyConfig = errors.New("invalid or disallowed relay proxy configuration")

	// errRelayProxyTarget reports a relay URL that is not eligible for proxy
	// tunneling (non-wss, IP literal, or local/internal hostname).
	errRelayProxyTarget = errors.New("relay target is not eligible for proxy routing")

	// errSystemProxyOutputTooLarge reports an OS proxy probe output that
	// exceeded maxSystemProxyOutputBytes at the pipe level.
	errSystemProxyOutputTooLarge = errors.New("system proxy output exceeded maximum allowed size")
)

func readBoundedReader(r io.Reader, maxBytes int64) ([]byte, error) {
	if maxBytes <= 0 {
		return nil, errSystemProxyOutputTooLarge
	}
	out, err := io.ReadAll(io.LimitReader(r, maxBytes+1))
	if int64(len(out)) > maxBytes {
		return nil, errSystemProxyOutputTooLarge
	}
	if err != nil {
		return nil, err
	}
	return out, nil
}

func readBoundedCommandOutput(cmd *exec.Cmd, maxBytes int64) ([]byte, error) {
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	cmd.Stderr = io.Discard
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	out, readErr := readBoundedReader(stdout, maxBytes)
	if errors.Is(readErr, errSystemProxyOutputTooLarge) {
		_ = stdout.Close()
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		_ = cmd.Wait()
		return nil, errSystemProxyOutputTooLarge
	}
	waitErr := cmd.Wait()
	if readErr != nil {
		return nil, readErr
	}
	if waitErr != nil {
		return nil, waitErr
	}
	return out, nil
}

type systemProxyConfig struct {
	proxyURL       *url.URL
	exceptionsList []string
}

type systemProxyCall struct {
	done chan struct{}
	cfg  systemProxyConfig
}

type systemProxyResolver struct {
	mu        sync.Mutex
	ttl       time.Duration
	timeout   time.Duration
	now       func() time.Time
	probe     func(ctx context.Context) (systemProxyConfig, error)
	cached    systemProxyConfig
	cachedAt  time.Time
	hasCached bool
	inFlight  *systemProxyCall
}

func newSystemProxyResolver(
	ttl, timeout time.Duration,
	now func() time.Time,
	probe func(ctx context.Context) (systemProxyConfig, error),
) *systemProxyResolver {
	if ttl <= 0 {
		ttl = defaultSystemProxyCacheTTL
	}
	if timeout <= 0 {
		timeout = defaultSystemProxyTimeout
	}
	if now == nil {
		now = time.Now
	}
	if probe == nil {
		probe = probeOSLoopbackSystemProxy
	}
	return &systemProxyResolver{
		ttl:     ttl,
		timeout: timeout,
		now:     now,
		probe:   probe,
	}
}

var defaultSystemProxyResolver = newSystemProxyResolver(
	defaultSystemProxyCacheTTL,
	defaultSystemProxyTimeout,
	time.Now,
	probeOSLoopbackSystemProxy,
)

func (r *systemProxyResolver) Resolve(ctx context.Context) systemProxyConfig {
	if r == nil || r.probe == nil {
		return systemProxyConfig{}
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return systemProxyConfig{}
	}

	r.mu.Lock()
	if r.hasCached && r.now().Sub(r.cachedAt) < r.ttl {
		cfg := r.cached
		r.mu.Unlock()
		return cfg
	}
	if call := r.inFlight; call != nil {
		r.mu.Unlock()
		select {
		case <-call.done:
			return call.cfg
		case <-ctx.Done():
			return systemProxyConfig{}
		}
	}
	call := &systemProxyCall{done: make(chan struct{})}
	r.inFlight = call
	timeout := r.timeout
	probe := r.probe
	r.mu.Unlock()

	go func() {
		probeCtx, cancel := context.WithTimeout(context.Background(), timeout)
		defer cancel()

		type probeResult struct {
			cfg systemProxyConfig
			err error
		}
		resCh := make(chan probeResult, 1)
		go func() {
			cfg, err := probe(probeCtx)
			resCh <- probeResult{cfg: cfg, err: err}
		}()

		var resolved systemProxyConfig
		select {
		case res := <-resCh:
			if res.err == nil {
				resolved = res.cfg
			}
		case <-probeCtx.Done():
			resolved = systemProxyConfig{}
		}

		r.mu.Lock()
		r.cached = resolved
		r.cachedAt = r.now()
		r.hasCached = true
		call.cfg = resolved
		if r.inFlight == call {
			r.inFlight = nil
		}
		close(call.done)
		r.mu.Unlock()
	}()

	select {
	case <-call.done:
		return call.cfg
	case <-ctx.Done():
		return systemProxyConfig{}
	}
}

func isTUNFakeIPAddr(addr netip.Addr) bool {
	if !addr.IsValid() || addr.Zone() != "" {
		return false
	}
	return tunFakeIPPrefix.Contains(addr.Unmap())
}

// validateProxyRelayTarget allows proxy tunneling only for absolute wss://
// URLs targeting a valid, multi-label public domain name. IP literals (public
// or private), local/internal hostnames, credentials, and non-wss schemes are
// unconditionally refused.
func validateProxyRelayTarget(endpoint string) (*url.URL, error) {
	trimmed := strings.TrimSpace(endpoint)
	if trimmed == "" {
		return nil, errRelayProxyTarget
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.User != nil || parsed.Opaque != "" || parsed.Host == "" {
		return nil, errRelayProxyTarget
	}
	if !strings.EqualFold(parsed.Scheme, "wss") {
		return nil, errRelayProxyTarget
	}
	if p := parsed.Port(); p != "" {
		portNum, convErr := strconv.Atoi(p)
		if convErr != nil || portNum < 1 || portNum > 65535 {
			return nil, errRelayProxyTarget
		}
	}
	rawHost := parsed.Hostname()
	if err := netaddr.ValidatePublicHostSyntax(rawHost); err != nil {
		return nil, errRelayProxyTarget
	}
	normalized := netaddr.NormalizeHost(rawHost)
	if _, err := netip.ParseAddr(normalized); err == nil {
		return nil, errRelayProxyTarget
	}
	if !strings.Contains(normalized, ".") || strings.HasPrefix(normalized, ".") || strings.Contains(normalized, "..") {
		return nil, errRelayProxyTarget
	}
	return parsed, nil
}

func firstNonEmptyEnv(getenv func(string) string, keys ...string) string {
	for _, k := range keys {
		if v := strings.TrimSpace(getenv(k)); v != "" {
			return v
		}
	}
	return ""
}

func isNoProxyMatch(targetURL *url.URL, noProxy string) bool {
	if strings.TrimSpace(noProxy) == "" || targetURL == nil {
		return false
	}
	probeURL := *targetURL
	probeURL.Scheme = "https"
	cfg := httpproxy.Config{
		HTTPSProxy: "http://127.0.0.1:1",
		NoProxy:    noProxy,
	}
	u, err := cfg.ProxyFunc()(&probeURL)
	return err == nil && u == nil
}

func parseExplicitProxyURL(raw string) (*url.URL, error) {
	candidate := strings.TrimSpace(raw)
	if candidate == "" {
		return nil, errRelayProxyConfig
	}
	if !strings.Contains(candidate, "://") {
		candidate = "http://" + candidate
	}
	parsed, err := url.Parse(candidate)
	if err != nil || parsed.Opaque != "" || parsed.Host == "" {
		return nil, errRelayProxyConfig
	}
	scheme := strings.ToLower(strings.TrimSpace(parsed.Scheme))
	switch scheme {
	case "http", "https", "socks5":
	case "socks5h":
		// golang.org/x/net/proxy handles domain names over SOCKS5 using the
		// "socks5" scheme (remote DNS resolution).
		scheme = "socks5"
	default:
		return nil, errRelayProxyConfig
	}
	host := parsed.Hostname()
	if err := netaddr.ValidateHostSyntax(host); err != nil {
		return nil, errRelayProxyConfig
	}
	if p := parsed.Port(); p != "" {
		portNum, convErr := strconv.Atoi(p)
		if convErr != nil || portNum < 1 || portNum > 65535 {
			return nil, errRelayProxyConfig
		}
	}
	clean := &url.URL{
		Scheme: scheme,
		User:   parsed.User,
		Host:   parsed.Host,
	}
	return clean, nil
}

// resolveEnvRelayProxy resolves an explicit HTTPS_PROXY or ALL_PROXY entry for
// targetURL while honoring NO_PROXY. When bypassed is true, NO_PROXY matched
// targetURL so auto-discovered system proxies must also be bypassed.
func resolveEnvRelayProxy(targetURL *url.URL, getenv func(string) string) (proxyURL *url.URL, bypassed bool, err error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	noProxy := firstNonEmptyEnv(getenv, "NO_PROXY", "no_proxy")
	if isNoProxyMatch(targetURL, noProxy) {
		return nil, true, nil
	}
	rawProxy := firstNonEmptyEnv(getenv, "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy")
	if rawProxy == "" {
		return nil, false, nil
	}
	parsed, parseErr := parseExplicitProxyURL(rawProxy)
	if parseErr != nil {
		return nil, false, parseErr
	}
	return parsed, false, nil
}

func buildLoopbackHTTPProxyURL(host, portStr string) *url.URL {
	trimmedHost := strings.TrimSpace(host)
	trimmedPort := strings.TrimSpace(portStr)
	if trimmedHost == "" || trimmedPort == "" {
		return nil
	}
	if strings.ContainsAny(trimmedHost, "/@ \t\r\n") {
		return nil
	}
	if err := netaddr.ValidateLoopbackHostSyntax(trimmedHost); err != nil {
		return nil
	}
	portNum, err := strconv.Atoi(trimmedPort)
	if err != nil || portNum < 1 || portNum > 65535 {
		return nil
	}
	normalizedHost := netaddr.NormalizeHost(trimmedHost)
	return &url.URL{
		Scheme: "http",
		Host:   net.JoinHostPort(normalizedHost, strconv.Itoa(portNum)),
	}
}

// parseDarwinScutilProxy parses `scutil --proxy` output and returns a strict
// loopback HTTP CONNECT proxy (127.0.0.0/8, ::1, or localhost) plus macOS
// ExceptionsList entries. Non-loopback or malformed proxy settings are ignored.
func parseDarwinScutilProxy(raw string) systemProxyConfig {
	if len(raw) > maxSystemProxyOutputBytes {
		raw = raw[:maxSystemProxyOutputBytes]
	}
	var (
		httpsEnable string
		httpsProxy  string
		httpsPort   string
		httpEnable  string
		httpProxy   string
		httpPort    string
		exceptions  []string
		inExc       bool
	)
	for _, line := range strings.Split(raw, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		if inExc {
			if trimmed == "}" {
				inExc = false
				continue
			}
			if _, val, ok := strings.Cut(trimmed, ":"); ok {
				entry := strings.TrimSpace(val)
				if entry != "" && len(exceptions) < maxSystemProxyExceptionsLen {
					exceptions = append(exceptions, entry)
				}
			}
			continue
		}
		key, val, ok := strings.Cut(trimmed, ":")
		if !ok {
			continue
		}
		key = strings.TrimSpace(key)
		val = strings.TrimSpace(val)
		if key == "ExceptionsList" && strings.Contains(val, "<array>") && strings.Contains(val, "{") {
			inExc = true
			continue
		}
		switch key {
		case "HTTPSEnable":
			httpsEnable = val
		case "HTTPSProxy":
			httpsProxy = val
		case "HTTPSPort":
			httpsPort = val
		case "HTTPEnable":
			httpEnable = val
		case "HTTPProxy":
			httpProxy = val
		case "HTTPPort":
			httpPort = val
		}
	}

	var proxyURL *url.URL
	switch {
	case httpsEnable == "1" && strings.TrimSpace(httpsProxy) != "":
		// When macOS explicitly configures an HTTPS proxy, honor it only if it
		// is a strict loopback proxy; do not silently pivot to HTTPProxy if
		// HTTPSProxy points at a non-loopback host.
		proxyURL = buildLoopbackHTTPProxyURL(httpsProxy, httpsPort)
	case httpEnable == "1" && strings.TrimSpace(httpProxy) != "":
		proxyURL = buildLoopbackHTTPProxyURL(httpProxy, httpPort)
	}
	return systemProxyConfig{
		proxyURL:       proxyURL,
		exceptionsList: exceptions,
	}
}

// parseWindowsInternetSettingsProxy parses Windows WinINET registry proxy
// values (ProxyEnable, ProxyServer, ProxyOverride) and returns a strict
// loopback HTTP CONNECT proxy if enabled. Non-loopback proxies are ignored.
func parseWindowsInternetSettingsProxy(enabled bool, proxyServer, proxyOverride string) systemProxyConfig {
	if !enabled {
		return systemProxyConfig{}
	}
	server := strings.TrimSpace(proxyServer)
	if server == "" {
		return systemProxyConfig{}
	}

	var exceptions []string
	for _, entry := range strings.Split(proxyOverride, ";") {
		if trimmed := strings.TrimSpace(entry); trimmed != "" && len(exceptions) < maxSystemProxyExceptionsLen {
			exceptions = append(exceptions, trimmed)
		}
	}

	parseHostPortCandidate := func(raw string) *url.URL {
		trimmed := strings.TrimSpace(raw)
		trimmed = strings.TrimPrefix(trimmed, "http://")
		trimmed = strings.TrimPrefix(trimmed, "https://")
		host, port, err := net.SplitHostPort(trimmed)
		if err != nil {
			return nil
		}
		return buildLoopbackHTTPProxyURL(host, port)
	}

	if !strings.Contains(server, "=") {
		return systemProxyConfig{
			proxyURL:       parseHostPortCandidate(server),
			exceptionsList: exceptions,
		}
	}

	var httpsCandidate, httpCandidate string
	for _, part := range strings.Split(server, ";") {
		k, v, ok := strings.Cut(strings.TrimSpace(part), "=")
		if !ok {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(k)) {
		case "https":
			httpsCandidate = strings.TrimSpace(v)
		case "http":
			httpCandidate = strings.TrimSpace(v)
		}
	}
	var proxyURL *url.URL
	if httpsCandidate != "" {
		proxyURL = parseHostPortCandidate(httpsCandidate)
	} else if httpCandidate != "" {
		proxyURL = parseHostPortCandidate(httpCandidate)
	}
	return systemProxyConfig{
		proxyURL:       proxyURL,
		exceptionsList: exceptions,
	}
}

func matchesProxyException(host string, exceptions []string) bool {
	normalizedHost := netaddr.NormalizeHost(host)
	if normalizedHost == "" || len(exceptions) == 0 {
		return false
	}
	for _, raw := range exceptions {
		pattern := strings.ToLower(strings.TrimSpace(raw))
		if pattern == "" || pattern == "<local>" {
			continue
		}
		if pattern == "*" {
			return true
		}
		// Strip optional ":port" suffix from non-IPv6 patterns.
		if !strings.HasPrefix(pattern, "[") && strings.Count(pattern, ":") == 1 {
			pattern, _, _ = strings.Cut(pattern, ":")
		}
		pattern = strings.TrimRight(pattern, ".")
		if pattern == "" {
			continue
		}
		switch {
		case pattern == normalizedHost:
			return true
		case strings.HasPrefix(pattern, "*."):
			suffix := pattern[1:] // ".example.com"
			if normalizedHost == suffix[1:] || strings.HasSuffix(normalizedHost, suffix) {
				return true
			}
		case strings.HasPrefix(pattern, "."):
			if normalizedHost == pattern[1:] || strings.HasSuffix(normalizedHost, pattern) {
				return true
			}
		case strings.HasPrefix(pattern, "*"):
			suffix := pattern[1:]
			if suffix != "" && strings.HasSuffix(normalizedHost, suffix) {
				return true
			}
		case strings.HasSuffix(pattern, "*"):
			prefix := pattern[:len(pattern)-1]
			if prefix != "" && strings.HasPrefix(normalizedHost, prefix) {
				return true
			}
		}
	}
	return false
}

type resolvedRelayProxy struct {
	url          *url.URL
	loopbackOnly bool
}

func resolveRelayProxy(ctx context.Context, targetURL *url.URL, getenv func(string) string, sysProxy *systemProxyResolver) (*resolvedRelayProxy, error) {
	envProxy, bypassed, err := resolveEnvRelayProxy(targetURL, getenv)
	if err != nil {
		return nil, err
	}
	if envProxy != nil {
		return &resolvedRelayProxy{url: envProxy, loopbackOnly: false}, nil
	}
	if bypassed {
		return nil, nil
	}
	if sysProxy == nil {
		sysProxy = defaultSystemProxyResolver
	}
	cfg := sysProxy.Resolve(ctx)
	if cfg.proxyURL == nil {
		return nil, nil
	}
	if matchesProxyException(targetURL.Hostname(), cfg.exceptionsList) {
		return nil, nil
	}
	return &resolvedRelayProxy{url: cfg.proxyURL, loopbackOnly: true}, nil
}

type relayDialOptions struct {
	publicOnly    bool
	spkiPins      []string
	endpoint      string
	ledger        *networkactivity.Ledger
	kind          string
	isAirGapped   func() bool
	onAirGapped   func(func()) func()
	getenv        func(string) string
	sysProxy      *systemProxyResolver
	rootCAs       *x509.CertPool
	directLookup  func(ctx context.Context, network, host string) ([]netip.Addr, error)
	directDial    func(ctx context.Context, network, address string) (net.Conn, error)
	fallbackDelay time.Duration
}

type airgapGuardedConn struct {
	net.Conn
	isAirGapped func() bool
	ledger      *networkactivity.Ledger
	kind        string
	targetHost  string

	tripped      atomic.Bool
	closeOnce    sync.Once
	unsubGlobal  func()
	unsubGateway func()
}

func wrapConnWithAirgapGuard(
	conn net.Conn,
	isAirGapped func() bool,
	onAirGapped func(func()) func(),
	ledger *networkactivity.Ledger,
	kind, targetHost string,
) net.Conn {
	g := &airgapGuardedConn{
		Conn:        conn,
		isAirGapped: isAirGapped,
		ledger:      ledger,
		kind:        kind,
		targetHost:  targetHost,
	}
	g.unsubGlobal = airgap.OnChange(func(enabled bool) {
		if enabled {
			g.trip()
		}
	})
	if onAirGapped != nil {
		g.unsubGateway = onAirGapped(func() {
			g.trip()
		})
	}
	if g.isAirGapped() {
		g.trip()
	}
	return g
}

func (g *airgapGuardedConn) NetConn() net.Conn { return g.Conn }

func (g *airgapGuardedConn) trip() {
	if g.tripped.CompareAndSwap(false, true) {
		airgap.RecordBlocked(g.ledger, networkactivity.Scope{}, networkactivity.SourceRelay, g.kind, g.targetHost)
		_ = g.Conn.SetDeadline(time.Now())
		_ = g.Conn.Close()
	}
}

func (g *airgapGuardedConn) Read(p []byte) (int, error) {
	if g.tripped.Load() || g.isAirGapped() {
		g.trip()
		return 0, airgap.ErrBlocked
	}
	n, err := g.Conn.Read(p)
	if err != nil && (g.tripped.Load() || g.isAirGapped()) {
		g.trip()
		return 0, airgap.ErrBlocked
	}
	return n, err
}

func (g *airgapGuardedConn) Write(p []byte) (int, error) {
	if g.tripped.Load() || g.isAirGapped() {
		g.trip()
		return 0, airgap.ErrBlocked
	}
	n, err := g.Conn.Write(p)
	if err != nil && (g.tripped.Load() || g.isAirGapped()) {
		g.trip()
		return 0, airgap.ErrBlocked
	}
	return n, err
}

func (g *airgapGuardedConn) Close() error {
	var err error
	g.closeOnce.Do(func() {
		if g.unsubGlobal != nil {
			g.unsubGlobal()
		}
		if g.unsubGateway != nil {
			g.unsubGateway()
		}
		err = g.Conn.Close()
	})
	return err
}

// partitionAddressFamilies splits addrs into primaries (matching addrs[0]'s IP
// family) and fallbacks (the opposite family), preserving the resolver's
// address order within each family for RFC 6555 dual-stack fallback.
func partitionAddressFamilies(addrs []netip.Addr) (primaries, fallbacks []netip.Addr) {
	if len(addrs) == 0 {
		return nil, nil
	}
	primaryIs4 := addrs[0].Is4()
	for _, ip := range addrs {
		if ip.Is4() == primaryIs4 {
			primaries = append(primaries, ip)
		} else {
			fallbacks = append(fallbacks, ip)
		}
	}
	return primaries, fallbacks
}

func partialDialDeadline(now, deadline time.Time, addrsRemaining int) time.Time {
	if deadline.IsZero() || addrsRemaining <= 1 {
		return deadline
	}
	remaining := deadline.Sub(now)
	if remaining <= 0 {
		return deadline
	}
	timeout := remaining / time.Duration(addrsRemaining)
	const saneMinimum = 2 * time.Second
	if timeout < saneMinimum {
		if remaining < saneMinimum {
			timeout = remaining
		} else {
			timeout = saneMinimum
		}
	}
	return now.Add(timeout)
}

func dialSerialAddrs(
	ctx context.Context,
	network, port string,
	addrs []netip.Addr,
	dialSingle func(ctx context.Context, network, addr string) (net.Conn, error),
) (net.Conn, error) {
	var firstErr error
	deadline, hasDeadline := ctx.Deadline()
	for i, ip := range addrs {
		if ctx.Err() != nil {
			if firstErr != nil {
				return nil, firstErr
			}
			return nil, ctx.Err()
		}
		dialCtx := ctx
		var cancel context.CancelFunc
		if hasDeadline && len(addrs)-i > 1 {
			partial := partialDialDeadline(time.Now(), deadline, len(addrs)-i)
			if partial.Before(deadline) {
				dialCtx, cancel = context.WithDeadline(ctx, partial)
			}
		}
		conn, err := dialSingle(dialCtx, network, net.JoinHostPort(ip.String(), port))
		if cancel != nil {
			cancel()
		}
		if err == nil {
			return conn, nil
		}
		if firstErr == nil {
			firstErr = err
		}
	}
	if firstErr != nil {
		return nil, firstErr
	}
	return nil, errRelayAddress
}

// dialParallelHappyEyeballs implements RFC 6555 dual-stack fallback between
// primaries and fallbacks: primaries start immediately, fallbacks start after
// fallbackDelay (or immediately when primaries fail), the first healthy
// connection wins, and losing attempts are cancelled and closed before return
// so no goroutines or file descriptors leak.
func dialParallelHappyEyeballs(
	ctx context.Context,
	network, port string,
	primaries, fallbacks []netip.Addr,
	fallbackDelay time.Duration,
	dialSingle func(ctx context.Context, network, addr string) (net.Conn, error),
) (net.Conn, error) {
	if len(fallbacks) == 0 {
		return dialSerialAddrs(ctx, network, port, primaries, dialSingle)
	}
	if fallbackDelay <= 0 {
		fallbackDelay = defaultDualStackFallbackDelay
	}

	type dialResult struct {
		conn    net.Conn
		err     error
		primary bool
	}

	primaryCtx, cancelPrimary := context.WithCancel(ctx)
	fallbackCtx, cancelFallback := context.WithCancel(ctx)
	primaryFailed := make(chan struct{})
	var closePrimaryFailed sync.Once
	results := make(chan dialResult, 2)

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		conn, err := dialSerialAddrs(primaryCtx, network, port, primaries, dialSingle)
		if err != nil {
			closePrimaryFailed.Do(func() { close(primaryFailed) })
		}
		results <- dialResult{conn: conn, err: err, primary: true}
	}()
	go func() {
		defer wg.Done()
		timer := time.NewTimer(fallbackDelay)
		defer timer.Stop()
		select {
		case <-timer.C:
		case <-primaryFailed:
		case <-fallbackCtx.Done():
			results <- dialResult{err: fallbackCtx.Err(), primary: false}
			return
		}
		if fallbackCtx.Err() != nil {
			results <- dialResult{err: fallbackCtx.Err(), primary: false}
			return
		}
		conn, err := dialSerialAddrs(fallbackCtx, network, port, fallbacks, dialSingle)
		results <- dialResult{conn: conn, err: err, primary: false}
	}()

	var (
		primaryErr  error
		fallbackErr error
		winner      net.Conn
	)
	for received := 0; received < 2; received++ {
		res := <-results
		if res.err == nil && winner == nil {
			winner = res.conn
			if res.primary {
				cancelFallback()
			} else {
				cancelPrimary()
			}
			break
		}
		if res.conn != nil {
			_ = res.conn.Close()
		}
		if res.primary {
			primaryErr = res.err
		} else {
			fallbackErr = res.err
		}
	}

	cancelPrimary()
	cancelFallback()
	wg.Wait()
	close(results)
	for rem := range results {
		if rem.conn != nil {
			_ = rem.conn.Close()
		}
	}

	if winner != nil {
		return winner, nil
	}
	if primaryErr != nil {
		return nil, primaryErr
	}
	return nil, fallbackErr
}

func newDirectRelayDialContext(opts relayDialOptions, airgapBlocked func() bool) func(ctx context.Context, network, address string) (net.Conn, error) {
	kind := opts.kind
	if kind == "" {
		kind = "control"
	}
	lookup := opts.directLookup
	if lookup == nil {
		lookup = net.DefaultResolver.LookupNetIP
	}
	fallbackDelay := opts.fallbackDelay
	if fallbackDelay <= 0 {
		fallbackDelay = defaultDualStackFallbackDelay
	}
	baseDialer := &net.Dialer{
		Timeout:       handshakeTimeout,
		FallbackDelay: fallbackDelay,
		Control: func(_, address string, _ syscall.RawConn) error {
			if airgapBlocked() {
				return airgap.ErrBlocked
			}
			return checkRelayDialAddress(address, opts.publicOnly)
		},
	}
	rawDial := baseDialer.DialContext
	if opts.directDial != nil {
		rawDial = opts.directDial
	}
	dialSingle := func(targetHost string) func(ctx context.Context, network, addr string) (net.Conn, error) {
		return func(ctx context.Context, network, addr string) (net.Conn, error) {
			if airgapBlocked() {
				airgap.RecordBlocked(opts.ledger, networkactivity.Scope{}, networkactivity.SourceRelay, kind, targetHost)
				return nil, airgap.ErrBlocked
			}
			if checkErr := checkRelayDialAddress(addr, opts.publicOnly); checkErr != nil {
				return nil, fmt.Errorf("dial %s %s: %w", network, addr, checkErr)
			}
			conn, err := rawDial(ctx, network, addr)
			if err != nil {
				return nil, err
			}
			guarded := wrapConnWithAirgapGuard(conn, airgapBlocked, opts.onAirGapped, opts.ledger, kind, targetHost)
			if airgapBlocked() {
				_ = guarded.Close()
				return nil, airgap.ErrBlocked
			}
			return guarded, nil
		}
	}

	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		if airgapBlocked() {
			airgap.RecordBlocked(opts.ledger, networkactivity.Scope{}, networkactivity.SourceRelay, kind, host)
			return nil, airgap.ErrBlocked
		}
		if strings.Contains(host, "%") {
			return nil, errRelayAddress
		}
		normalized := netaddr.NormalizeHost(host)
		single := dialSingle(normalized)
		if ip, parseErr := netip.ParseAddr(normalized); parseErr == nil {
			targetAddr := net.JoinHostPort(ip.Unmap().String(), port)
			if checkErr := checkRelayDialAddress(targetAddr, opts.publicOnly); checkErr != nil {
				return nil, fmt.Errorf("dial %s %s: %w", network, targetAddr, checkErr)
			}
			return single(ctx, network, targetAddr)
		}
		if opts.publicOnly {
			if err := netaddr.ValidatePublicHostSyntax(host); err != nil {
				return nil, errRelayAddress
			}
		} else {
			if err := netaddr.ValidateHostSyntax(host); err != nil {
				return nil, errRelayAddress
			}
		}

		addrs, err := lookup(ctx, "ip", host)
		if err != nil {
			return nil, err
		}
		if len(addrs) == 0 {
			return nil, errRelayAddress
		}
		allowed := make([]netip.Addr, 0, len(addrs))
		var firstErr error
		for _, ip := range addrs {
			targetAddr := net.JoinHostPort(ip.Unmap().String(), port)
			if checkErr := checkRelayDialAddress(targetAddr, opts.publicOnly); checkErr != nil {
				wrapped := fmt.Errorf("dial %s %s: %w", network, targetAddr, checkErr)
				if opts.publicOnly {
					return nil, wrapped
				}
				if firstErr == nil || errors.Is(checkErr, errRelayTUNFakeIP) {
					firstErr = wrapped
				}
				continue
			}
			allowed = append(allowed, ip.Unmap())
		}
		if len(allowed) == 0 {
			if firstErr != nil {
				return nil, firstErr
			}
			return nil, errRelayAddress
		}
		primaries, fallbacks := partitionAddressFamilies(allowed)
		return dialParallelHappyEyeballs(ctx, network, port, primaries, fallbacks, fallbackDelay, single)
	}
}

func newProxiedRelayDialer(
	proxyChoice *resolvedRelayProxy,
	targetHost string,
	tlsCfg *tls.Config,
	opts relayDialOptions,
	airgapBlocked func() bool,
	secrets []string,
) *websocket.Dialer {
	kind := opts.kind
	if kind == "" {
		kind = "control"
	}
	policy := netaddr.PolicyAllowPrivate
	if proxyChoice.loopbackOnly {
		policy = netaddr.PolicyLoopbackOnly
	}
	innerProxyDial := netaddr.DialContext(policy, handshakeTimeout)

	proxyNetDial := func(ctx context.Context, network, address string) (net.Conn, error) {
		if airgapBlocked() {
			airgap.RecordBlocked(opts.ledger, networkactivity.Scope{}, networkactivity.SourceRelay, kind, targetHost)
			return nil, airgap.ErrBlocked
		}
		conn, err := innerProxyDial(ctx, network, address)
		if err != nil {
			return nil, redactSecretsFromError(err, secrets)
		}
		guarded := wrapConnWithAirgapGuard(conn, airgapBlocked, opts.onAirGapped, opts.ledger, kind, targetHost)
		if airgapBlocked() {
			_ = guarded.Close()
			return nil, airgap.ErrBlocked
		}
		return guarded, nil
	}

	dialer := &websocket.Dialer{
		HandshakeTimeout: handshakeTimeout,
		TLSClientConfig:  tlsCfg,
		NetDialContext:   proxyNetDial,
		Proxy: func(req *http.Request) (*url.URL, error) {
			if airgapBlocked() {
				airgap.RecordBlocked(opts.ledger, networkactivity.Scope{}, networkactivity.SourceRelay, kind, targetHost)
				return nil, airgap.ErrBlocked
			}
			if req == nil || req.URL == nil || !strings.EqualFold(req.URL.Scheme, "https") {
				return nil, errRelayProxyTarget
			}
			if netaddr.NormalizeHost(req.URL.Hostname()) != targetHost {
				return nil, errRelayProxyTarget
			}
			return proxyChoice.url, nil
		},
	}

	// Isolate the TLS handshake to an https:// proxy from the Relay's own
	// TLSClientConfig (which may carry leaf SPKI pins for the Relay, not the
	// proxy). gorilla/websocket still runs tls.Client(netConn, d.TLSClientConfig)
	// over the CONNECT tunnel for the end-to-end Relay TLS handshake.
	if strings.EqualFold(proxyChoice.url.Scheme, "https") {
		proxyServerName := netaddr.NormalizeHost(proxyChoice.url.Hostname())
		dialer.NetDialTLSContext = func(ctx context.Context, network, address string) (net.Conn, error) {
			rawConn, err := proxyNetDial(ctx, network, address)
			if err != nil {
				return nil, err
			}
			proxyTLS := &tls.Config{
				MinVersion: tls.VersionTLS12,
				ServerName: proxyServerName,
			}
			tlsConn := tls.Client(rawConn, proxyTLS)
			if err := tlsConn.HandshakeContext(ctx); err != nil {
				_ = tlsConn.Close()
				return nil, redactSecretsFromError(err, secrets)
			}
			return tlsConn, nil
		}
	}

	return dialer
}

type redactedRelayError struct {
	msg      string
	sentinel error
}

func (e *redactedRelayError) Error() string { return e.msg }
func (e *redactedRelayError) Unwrap() error { return e.sentinel }

func collectProxySecrets(getenv func(string) string, extraURLs ...*url.URL) []string {
	if getenv == nil {
		getenv = os.Getenv
	}
	seen := map[string]struct{}{}
	add := func(s string) {
		if s != "" {
			seen[s] = struct{}{}
		}
	}
	extractFromURL := func(raw string, parsed *url.URL) {
		if parsed == nil || parsed.User == nil {
			return
		}
		add(raw)
		add(parsed.String())
		add(parsed.User.String())
		user := parsed.User.Username()
		if user != "" {
			add(user + "@")
			add(user + ":")
		}
		if len(user) >= 3 {
			add(user)
			add(url.QueryEscape(user))
		}
		if pass, ok := parsed.User.Password(); ok {
			if len(pass) >= 3 {
				add(pass)
				add(url.QueryEscape(pass))
			}
			if user != "" || pass != "" {
				add(user + ":" + pass)
				add(base64.StdEncoding.EncodeToString([]byte(user + ":" + pass)))
			}
		}
	}
	for _, key := range []string{"HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"} {
		raw := strings.TrimSpace(getenv(key))
		if raw == "" {
			continue
		}
		candidate := raw
		if !strings.Contains(candidate, "://") {
			candidate = "http://" + candidate
		}
		if parsed, err := url.Parse(candidate); err == nil && parsed.User != nil {
			extractFromURL(raw, parsed)
		} else if strings.Contains(raw, "@") {
			// Malformed URL that still contains a userinfo segment before '@'.
			add(raw)
			if before, _, ok := strings.Cut(raw, "@"); ok {
				if _, creds, hasScheme := strings.Cut(before, "://"); hasScheme {
					before = creds
				}
				add(before)
				if u, p, hasColon := strings.Cut(before, ":"); hasColon {
					add(u)
					add(p)
				}
			}
		}
	}
	for _, u := range extraURLs {
		if u != nil && u.User != nil {
			extractFromURL(u.String(), u)
		}
	}
	secrets := make([]string, 0, len(seen))
	for s := range seen {
		secrets = append(secrets, s)
	}
	sort.Slice(secrets, func(i, j int) bool {
		return len(secrets[i]) > len(secrets[j])
	})
	return secrets
}

func matchKnownRelaySentinel(err error) error {
	for _, candidate := range []error{
		airgap.ErrBlocked,
		errRelayTUNFakeIP,
		errRelayAddress,
		errRelayProxyConfig,
		errRelayProxyTarget,
		ErrRelaySPKIPinMismatch,
		ErrRelayTLSDowngrade,
		ErrRelayPlaintextPinned,
		ErrRelayChallengeSignature,
		websocket.ErrBadHandshake,
		context.Canceled,
		context.DeadlineExceeded,
	} {
		if errors.Is(err, candidate) {
			return candidate
		}
	}
	return nil
}

func redactSecretsFromError(err error, secrets []string) error {
	if err == nil || len(secrets) == 0 {
		return err
	}
	msg := err.Error()
	replaced := false
	for _, s := range secrets {
		if s != "" && strings.Contains(msg, s) {
			msg = strings.ReplaceAll(msg, s, "[REDACTED]")
			replaced = true
		}
	}
	if !replaced {
		return err
	}
	return &redactedRelayError{
		msg:      msg,
		sentinel: matchKnownRelaySentinel(err),
	}
}
