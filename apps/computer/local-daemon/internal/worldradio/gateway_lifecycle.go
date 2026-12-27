package worldradio

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// NewGateway constructs a World Radio loopback HTTP/SSE gateway with strict
// SSRF, CORS, constant-time Bearer token, and Air-Gap protections.
func NewGateway(opts GatewayOptions) (*Gateway, error) {
	listenAddr := strings.TrimSpace(opts.ListenAddress)
	if listenAddr == "" {
		listenAddr = defaultBindAddr
	}
	if err := validateLoopbackBindAddr(listenAddr); err != nil {
		return nil, err
	}
	token := strings.TrimSpace(opts.BearerToken)
	if token == "" {
		generated, err := randomHexToken(32)
		if err != nil {
			return nil, fmt.Errorf("generate world radio gateway token: %w", err)
		}
		token = generated
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	statsInterval := opts.StatsInterval
	if statsInterval <= 0 {
		statsInterval = defaultStreamStatsInterval
	}

	airGapCtrl := opts.AirGap
	airGapChecker := opts.AirGapChecker
	if airGapCtrl == nil && airGapChecker == nil {
		airGapCtrl = NewAirGapController(AirGapOptions{
			StateDirectory: opts.StateDirectory,
		})
	}
	if airGapChecker == nil {
		airGapChecker = airGapCtrl
	}

	guard := opts.UpstreamGuard
	if guard == nil {
		guard = NewUpstreamGuard(SSRFClientOptions{
			AirGap: airGapChecker,
		})
	} else if guard.airGap == nil {
		guard.airGap = airGapChecker
	}

	recorder := opts.Recorder
	if recorder == nil {
		recorder = &networkactivity.Device
	}

	allowed := make(map[string]struct{}, len(opts.AllowedOrigins))
	for _, rawOrigin := range opts.AllowedOrigins {
		if canonical, ok := normalizeAllowedOrigin(rawOrigin); ok {
			allowed[canonical] = struct{}{}
		}
	}

	baseCtx, baseCancel := context.WithCancel(context.Background())
	gw := &Gateway{
		stateDirectory: strings.TrimSpace(opts.StateDirectory),
		listenAddress:  listenAddr,
		bearerToken:    token,
		allowedOrigins: allowed,
		airGapCtrl:     airGapCtrl,
		airGapChecker:  airGapChecker,
		guard:          guard,
		httpClient:     guard.NewHTTPClient(),
		recorder:       recorder,
		localASR:       opts.LocalASR,
		localTTS:       opts.LocalTTS,
		localLLM:       opts.LocalLLM,
		hub:            NewSessionEventHub(nowFn),
		statsInterval:  statsInterval,
		now:            nowFn,
		baseCtx:        baseCtx,
		baseCancel:     baseCancel,
	}
	if gw.airGapCtrl != nil {
		gw.airGapCtrl.OnEnabled(gw.cutActiveSessionForAirGap)
	}
	return gw, nil
}

func (g *Gateway) runContext() context.Context {
	g.mu.Lock()
	ctx := g.baseCtx
	g.mu.Unlock()
	if ctx == nil {
		return context.Background()
	}
	return ctx
}

// Closed reports whether Close has permanently shut down this gateway.
func (g *Gateway) Closed() bool {
	if g == nil {
		return true
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.closed
}

// Start binds the loopback HTTP listener and writes gateway.json (mode 0600)
// when StateDirectory is configured. Calling Start when already started is a
// no-op. Start can be called again after Stop, but fails after permanent Close.
func (g *Gateway) Start() error {
	if g == nil {
		return nil
	}
	g.lifecycleMu.Lock()
	defer g.lifecycleMu.Unlock()

	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		return errors.New("world radio gateway is closed")
	}
	if g.listener != nil {
		g.mu.Unlock()
		return nil
	}
	g.mu.Unlock()

	ln, err := net.Listen("tcp", g.listenAddress)
	if err != nil {
		return fmt.Errorf("listen world radio gateway on %s: %w", g.listenAddress, err)
	}
	baseURL := "http://" + ln.Addr().String()
	descPath := ""
	if g.stateDirectory != "" {
		descPath, err = g.writeGatewayDescriptor(baseURL)
		if err != nil {
			_ = ln.Close()
			return fmt.Errorf("write world radio gateway descriptor: %w", err)
		}
	}

	baseCtx, baseCancel := context.WithCancel(context.Background())
	serveDone := make(chan struct{})
	srv := &http.Server{
		Handler:           g.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		BaseContext:       func(net.Listener) context.Context { return baseCtx },
	}

	g.mu.Lock()
	prevCancel := g.baseCancel
	g.baseCtx = baseCtx
	g.baseCancel = baseCancel
	g.listener = ln
	g.server = srv
	g.serveDone = serveDone
	g.baseURL = baseURL
	g.descriptorPath = descPath
	g.mu.Unlock()
	if prevCancel != nil {
		prevCancel()
	}

	go func() {
		defer close(serveDone)
		serveErr := srv.Serve(ln)
		if serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			slog.Warn("world_radio.gateway_stopped", "error", serveErr)
		}
	}()
	return nil
}

// BaseURL returns the active loopback base URL, or empty if not started.
func (g *Gateway) BaseURL() string {
	if g == nil {
		return ""
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.baseURL
}

// BearerToken returns the per-process loopback Bearer token.
func (g *Gateway) BearerToken() string {
	if g == nil {
		return ""
	}
	return g.bearerToken
}

// SetAirGapped updates the runtime air-gap toggle. Enabling it immediately
// cancels any active radio stream and zeroes its volatile RAM buffer.
func (g *Gateway) SetAirGapped(enabled bool) {
	if g == nil {
		return
	}
	if g.airGapCtrl != nil {
		g.airGapCtrl.SetAirGapped(enabled)
	} else if enabled {
		g.cutActiveSessionForAirGap()
	}
}

// IsAirGapped reports whether Air-Gapped enforcement is currently active.
func (g *Gateway) IsAirGapped() bool {
	if g == nil || g.airGapChecker == nil {
		return false
	}
	return g.airGapChecker.IsAirGapped()
}

// Stop reversibly stops the loopback HTTP server, cancels active radio streams,
// zeroes volatile RAM buffers, and removes gateway.json while leaving the
// gateway eligible for a subsequent Start call.
func (g *Gateway) Stop(ctx context.Context) error {
	return g.stopServer(ctx, false)
}

// Close cancels active radio streams, zeroes volatile RAM buffers, permanently
// shuts down the loopback HTTP server, and removes gateway.json.
func (g *Gateway) Close(ctx context.Context) error {
	return g.stopServer(ctx, true)
}

func (g *Gateway) stopServer(ctx context.Context, permanent bool) error {
	if g == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	g.lifecycleMu.Lock()
	defer g.lifecycleMu.Unlock()

	g.mu.Lock()
	if permanent {
		g.closed = true
	}
	srv := g.server
	serveDone := g.serveDone
	descPath := g.descriptorPath
	var cancel context.CancelFunc
	if srv != nil || permanent {
		cancel = g.baseCancel
	}
	g.server = nil
	g.listener = nil
	g.serveDone = nil
	g.baseURL = ""
	g.descriptorPath = ""
	g.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	g.stopActiveSession()

	var errs []error
	if srv != nil {
		if shutdownErr := srv.Shutdown(ctx); shutdownErr != nil && !errors.Is(shutdownErr, http.ErrServerClosed) {
			errs = append(errs, shutdownErr)
			_ = srv.Close()
		}
		if serveDone != nil {
			<-serveDone
		}
	}
	g.httpClient.CloseIdleConnections()
	if descPath != "" {
		_ = os.Remove(descPath)
	}
	return errors.Join(errs...)
}

func (g *Gateway) replaceActiveSession(next *activeStreamSession) {
	g.sessionMu.Lock()
	prev := g.active
	g.active = next
	g.sessionMu.Unlock()
	if prev != nil {
		prev.cancel()
		prev.ringBuf.ZeroAndReset()
		g.hub.ClearSession(prev.id)
	}
}

func (g *Gateway) clearActiveSessionIfCurrent(sess *activeStreamSession) {
	g.sessionMu.Lock()
	if g.active == sess {
		g.active = nil
	}
	g.sessionMu.Unlock()
}

func (g *Gateway) stopActiveSession() {
	g.sessionMu.Lock()
	prev := g.active
	g.active = nil
	g.sessionMu.Unlock()
	if prev != nil {
		prev.cancel()
		prev.ringBuf.ZeroAndReset()
		g.hub.ClearSession(prev.id)
	}
}

func (g *Gateway) cutActiveSessionForAirGap() {
	g.sessionMu.Lock()
	cur := g.active
	g.active = nil
	g.sessionMu.Unlock()
	if cur != nil {
		if cur.airGapCut.CompareAndSwap(false, true) {
			cur.ringBuf.ZeroAndReset()
			g.hub.PublishStreamError(cur.id, "AIR_GAPPED", "World Radio stream terminated by Air-Gapped mode.")
		}
		cur.cancel()
		g.hub.ClearSession(cur.id)
	}
}

func (g *Gateway) authorizeRequest(r *http.Request, allowQueryToken bool) bool {
	if g.bearerToken == "" {
		return false
	}
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if strings.HasPrefix(auth, "Bearer ") {
		got := strings.TrimSpace(strings.TrimPrefix(auth, "Bearer "))
		if got != "" && subtle.ConstantTimeCompare([]byte(got), []byte(g.bearerToken)) == 1 {
			return true
		}
	}
	if allowQueryToken {
		got := strings.TrimSpace(r.URL.Query().Get("token"))
		if got != "" && subtle.ConstantTimeCompare([]byte(got), []byte(g.bearerToken)) == 1 {
			return true
		}
	}
	return false
}

func (g *Gateway) isAllowedOrigin(canonicalOrigin string) bool {
	if _, ok := g.allowedOrigins[canonicalOrigin]; ok {
		return true
	}
	parsed, err := url.Parse(canonicalOrigin)
	if err != nil || parsed.Scheme != "http" {
		return false
	}
	host := strings.ToLower(parsed.Hostname())
	return host == "127.0.0.1" || host == "localhost" || host == "::1"
}

func setCORSHeaders(w http.ResponseWriter, origin string) {
	h := w.Header()
	h.Set("Access-Control-Allow-Origin", origin)
	h.Add("Vary", "Origin")
	h.Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
	h.Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
	h.Set("Access-Control-Expose-Headers", "X-World-Radio-Icy-MetaInt, X-World-Radio-Station-Id, Content-Type")
}

func normalizeAllowedOrigin(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "null" {
		return "", false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" || parsed.User != nil {
		return "", false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", false
	}
	host := strings.ToLower(parsed.Host)
	if (scheme == "http" && strings.HasSuffix(host, ":80")) || (scheme == "https" && strings.HasSuffix(host, ":443")) {
		if h, _, splitErr := net.SplitHostPort(host); splitErr == nil {
			if strings.Contains(h, ":") {
				host = "[" + h + "]"
			} else {
				host = h
			}
		}
	}
	return scheme + "://" + host, true
}

func parseCanonicalHTTPOrigin(raw string) (string, bool) {
	if raw == "" || raw == "null" {
		return "", false
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] <= 0x20 || raw[i] == 0x7f {
			return "", false
		}
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Host == "" || parsed.User != nil {
		return "", false
	}
	if parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", false
	}
	canonical := scheme + "://" + strings.ToLower(parsed.Host)
	if strings.ToLower(raw) != canonical {
		return "", false
	}
	return canonical, true
}

func (g *Gateway) writeGatewayDescriptor(baseURL string) (string, error) {
	dir := filepath.Join(g.stateDirectory, gatewayDirName)
	if info, err := os.Lstat(dir); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return "", fmt.Errorf("world radio gateway directory %q is a symlink or non-directory", dir)
		}
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	if runtime.GOOS != "windows" {
		//nolint:gosec // G302: owner-only directory requires execute bit (0o700) to traverse.
		if err := os.Chmod(dir, 0o700); err != nil {
			return "", err
		}
	}
	target := filepath.Join(dir, gatewayFileName)
	targetInfo, targetErr := os.Lstat(target)
	if targetErr == nil && targetInfo.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("world radio gateway descriptor %q is a symlink", target)
	}
	desc := GatewayDescriptor{
		BaseURL:   baseURL,
		Token:     g.bearerToken,
		PID:       os.Getpid(),
		UpdatedAt: g.now().UTC().Format(time.RFC3339),
	}
	data, err := json.MarshalIndent(desc, "", "  ")
	if err != nil {
		return "", err
	}
	data = append(data, '\n')
	tmp, err := os.CreateTemp(dir, "gateway-*.tmp")
	if err != nil {
		return "", err
	}
	tmpPath := tmp.Name()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return "", err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return "", err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return "", err
	}
	if err := os.Rename(tmpPath, target); err != nil {
		_ = os.Remove(tmpPath)
		return "", err
	}
	return target, nil
}

func isLoopbackRequestHost(requestHost string) bool {
	trimmed := strings.TrimSpace(requestHost)
	if trimmed == "" {
		return false
	}
	host, _, err := net.SplitHostPort(trimmed)
	if err != nil {
		host = trimmed
	}
	host = strings.TrimRight(strings.ToLower(strings.TrimSpace(host)), ".")
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(strings.TrimPrefix(strings.TrimSuffix(host, "]"), "["))
	return ip != nil && ip.IsLoopback()
}

func validateLoopbackBindAddr(addr string) error {
	host, portStr, err := net.SplitHostPort(strings.TrimSpace(addr))
	if err != nil {
		return fmt.Errorf("world radio gateway bind address %q must be host:port", addr)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 0 || port > 65535 {
		return fmt.Errorf("world radio gateway port %q is invalid", portStr)
	}
	if !strings.EqualFold(host, "localhost") {
		ip := net.ParseIP(strings.TrimPrefix(strings.TrimSuffix(host, "]"), "["))
		if ip == nil || !ip.IsLoopback() {
			return fmt.Errorf("world radio gateway bind host %q must be a loopback address", host)
		}
	}
	return nil
}

func randomHexToken(numBytes int) (string, error) {
	buf := make([]byte, numBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}
