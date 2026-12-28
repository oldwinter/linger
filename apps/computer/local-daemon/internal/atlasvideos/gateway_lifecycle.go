package atlasvideos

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
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// BaseURLEnvVar overrides the public Cloudflare R2 base URL at runtime
// (for staging, local mock-R2 E2E verification, or custom domain rollouts).
const BaseURLEnvVar = "LINGERX_ATLAS_VIDEO_BASE_URL"

// NewGateway constructs an Evolution Atlas release video loopback gateway.
func NewGateway(opts GatewayOptions) (*Gateway, error) {
	listenAddr := strings.TrimSpace(opts.ListenAddress)
	if listenAddr == "" {
		listenAddr = defaultBindAddr
	}
	if err := validateLoopbackBindAddr(listenAddr); err != nil {
		return nil, err
	}

	manifest := opts.Manifest
	if manifest == nil {
		var err error
		manifest, err = DefaultManifest()
		if err != nil {
			return nil, err
		}
	} else if err := manifest.Validate(); err != nil {
		return nil, err
	}
	manifest = cloneManifest(manifest)

	token := strings.TrimSpace(opts.BearerToken)
	if token == "" {
		generated, err := randomHexToken(32)
		if err != nil {
			return nil, fmt.Errorf("generate atlas videos gateway token: %w", err)
		}
		token = generated
	}

	getenv := opts.Getenv
	if getenv == nil {
		getenv = os.Getenv
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	stateDir := strings.TrimSpace(opts.StateDirectory)
	cacheDir := strings.TrimSpace(opts.CacheDirectory)
	if cacheDir == "" && stateDir != "" {
		cacheDir = filepath.Join(stateDir, gatewayDirName, cacheSubdirName)
	}

	rawBaseURL := strings.TrimSpace(opts.BaseURL)
	if rawBaseURL == "" {
		rawBaseURL = strings.TrimSpace(getenv(BaseURLEnvVar))
	}
	if rawBaseURL == "" {
		rawBaseURL = strings.TrimSpace(manifest.DefaultBaseURL)
	}

	var parsedBase *url.URL
	var baseHost string
	var allowLoopback bool
	if rawBaseURL != "" {
		parsed, isLoopback, err := parseConfiguredBaseURL(rawBaseURL)
		if err != nil {
			slog.Warn("atlas_videos.invalid_base_url", "error", err)
		} else {
			parsedBase = parsed
			baseHost = netaddr.NormalizeHost(parsed.Hostname())
			allowLoopback = isLoopback
		}
	}

	maxVideo := opts.MaxVideoBytes
	if maxVideo <= 0 {
		maxVideo = defaultMaxVideoBytes
	}
	maxPoster := opts.MaxPosterBytes
	if maxPoster <= 0 {
		maxPoster = defaultMaxPosterBytes
	}
	downloadTimeout := opts.DownloadTimeout
	if downloadTimeout <= 0 {
		downloadTimeout = defaultDownloadTimeout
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

	gw := &Gateway{
		stateDirectory:  stateDir,
		cacheDirectory:  cacheDir,
		listenAddress:   listenAddr,
		bearerToken:     token,
		allowedOrigins:  allowed,
		manifest:        manifest,
		baseURL:         parsedBase,
		baseURLHost:     baseHost,
		allowLoopback:   allowLoopback,
		airGapChecker:   opts.AirGapChecker,
		recorder:        recorder,
		faviconHandler:  opts.FaviconHandler,
		maxVideoBytes:   maxVideo,
		maxPosterBytes:  maxPoster,
		downloadTimeout: downloadTimeout,
		now:             nowFn,
		getenv:          getenv,
	}

	if opts.testRoundTripper != nil {
		gw.httpClient = gw.wrapTestRoundTripper(opts.testRoundTripper)
	} else if opts.HTTPClient != nil {
		wrapped, err := gw.wrapInjectedHTTPClient(opts.HTTPClient)
		if err != nil {
			return nil, err
		}
		gw.httpClient = wrapped
	} else {
		gw.httpClient = gw.buildUpstreamHTTPClient()
		gw.ownHTTPClient = true
	}

	return gw, nil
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
		return errors.New("atlas videos gateway is closed")
	}
	if g.listener != nil {
		g.mu.Unlock()
		return nil
	}
	g.mu.Unlock()

	ln, err := net.Listen("tcp", g.listenAddress)
	if err != nil {
		return fmt.Errorf("listen atlas videos gateway on %s: %w", g.listenAddress, err)
	}
	baseURL := "http://" + ln.Addr().String()
	descPath := ""
	if g.stateDirectory != "" {
		descPath, err = g.writeGatewayDescriptor(baseURL)
		if err != nil {
			_ = ln.Close()
			return fmt.Errorf("write atlas videos gateway descriptor: %w", err)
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
	g.baseCancel = baseCancel
	g.listener = ln
	g.server = srv
	g.serveDone = serveDone
	g.serverBaseURL = baseURL
	g.descriptorPath = descPath
	g.mu.Unlock()
	if prevCancel != nil {
		prevCancel()
	}

	go func() {
		defer close(serveDone)
		serveErr := srv.Serve(ln)
		if serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			slog.Warn("atlas_videos.gateway_stopped", "error", serveErr)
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
	return g.serverBaseURL
}

// BearerToken returns the per-process loopback Bearer token.
func (g *Gateway) BearerToken() string {
	if g == nil {
		return ""
	}
	return g.bearerToken
}

// SetAirGapped updates the runtime air-gap toggle on this gateway.
func (g *Gateway) SetAirGapped(enabled bool) {
	if g == nil {
		return
	}
	g.runtimeAirGap.Store(enabled)
	if enabled {
		g.cancelActiveDownloads()
	}
	if g.faviconHandler != nil {
		g.faviconHandler.SetAirGapped(enabled)
	}
}

// IsAirGapped reports whether Air-Gapped zero-egress enforcement is active.
func (g *Gateway) IsAirGapped() bool {
	if g == nil {
		return false
	}
	if g.runtimeAirGap.Load() {
		return true
	}
	if g.airGapChecker != nil && g.airGapChecker.IsAirGapped() {
		return true
	}
	if airgap.Enabled() {
		return true
	}
	if g.getenv != nil {
		if isTruthy(g.getenv("LINGER_AIR_GAPPED")) ||
			isTruthy(g.getenv(airgap.EnvVar)) ||
			isTruthy(g.getenv("TEAMHUB_ENTERPRISE_STRICT_AIRGAP")) {
			return true
		}
	}
	return false
}

// Stop reversibly stops the loopback HTTP server, cancels active downloads,
// and removes gateway.json while preserving injected dependencies and allowing
// a future Start call to bind a fresh listener and resume serving.
func (g *Gateway) Stop(ctx context.Context) error {
	return g.stopServer(ctx, false)
}

// Close permanently shuts down the loopback HTTP server, cancels active
// downloads, closes owned dependencies, and removes gateway.json.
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
	alreadyClosed := g.closed
	if permanent {
		g.closed = true
	}
	srv := g.server
	serveDone := g.serveDone
	descPath := g.descriptorPath
	cancel := g.baseCancel
	g.server = nil
	g.listener = nil
	g.serveDone = nil
	g.baseCancel = nil
	g.serverBaseURL = ""
	g.descriptorPath = ""
	g.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	g.cancelActiveDownloads()

	var errs []error
	if srv != nil {
		if err := srv.Shutdown(ctx); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errs = append(errs, err)
			_ = srv.Close()
		}
		if serveDone != nil {
			<-serveDone
		}
	}
	if g.ownHTTPClient && g.httpClient != nil {
		g.httpClient.CloseIdleConnections()
	}
	if permanent && !alreadyClosed && g.faviconHandler != nil {
		g.faviconHandler.Close()
	}
	if descPath != "" {
		_ = os.Remove(descPath)
	}
	return errors.Join(errs...)
}

func ensureSafeDir(dir string) error {
	if info, err := os.Lstat(dir); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("atlas videos directory %q is a symlink or non-directory", dir)
		}
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if runtime.GOOS != "windows" {
		//nolint:gosec // G302: owner-only directory requires execute bit (0o700) to traverse.
		if err := os.Chmod(dir, 0o700); err != nil {
			return err
		}
	}
	return nil
}

func (g *Gateway) writeGatewayDescriptor(baseURL string) (string, error) {
	dir := filepath.Join(g.stateDirectory, gatewayDirName)
	if err := ensureSafeDir(dir); err != nil {
		return "", err
	}
	target := filepath.Join(dir, gatewayFileName)
	if info, err := os.Lstat(target); err == nil && info.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("atlas videos gateway descriptor %q is a symlink", target)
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
	if err := tmp.Chmod(0o600); err != nil && runtime.GOOS != "windows" {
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
	return isLoopbackHost(strings.ToLower(parsed.Hostname()))
}

func setCORSHeaders(w http.ResponseWriter, origin string) {
	h := w.Header()
	h.Set("Access-Control-Allow-Origin", origin)
	h.Add("Vary", "Origin")
	h.Set("Access-Control-Allow-Methods", "GET, HEAD, DELETE, OPTIONS")
	h.Set("Access-Control-Allow-Headers", "Authorization, Content-Type, Range")
	h.Set("Access-Control-Expose-Headers", "Accept-Ranges, Content-Length, Content-Range, Content-Type, X-Atlas-Video-Cache, X-Citation-Favicon-Cache, X-Citation-Favicon-Status")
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

func isValidRequestPort(portStr string) bool {
	if portStr == "" || portStr[0] == '0' {
		return false
	}
	for i := 0; i < len(portStr); i++ {
		if portStr[i] < '0' || portStr[i] > '9' {
			return false
		}
	}
	port, err := strconv.Atoi(portStr)
	return err == nil && port >= 1 && port <= 65535
}

func isLoopbackHost(host string) bool {
	trimmed := strings.ToLower(strings.TrimSpace(host))
	if trimmed == "" {
		return false
	}
	if trimmed == "localhost" || trimmed == "localhost." {
		return true
	}
	if strings.HasPrefix(trimmed, "[") || strings.HasSuffix(trimmed, "]") {
		if !strings.HasPrefix(trimmed, "[") || !strings.HasSuffix(trimmed, "]") {
			return false
		}
		trimmed = trimmed[1 : len(trimmed)-1]
		if !strings.Contains(trimmed, ":") {
			return false
		}
	}
	ip, err := netip.ParseAddr(trimmed)
	return err == nil && ip.Zone() == "" && ip.IsLoopback()
}

func isLoopbackRequestHost(requestHost string) bool {
	if requestHost == "" {
		return false
	}
	for i := 0; i < len(requestHost); i++ {
		if requestHost[i] <= 0x20 || requestHost[i] == 0x7f {
			return false
		}
	}
	host, portStr, err := net.SplitHostPort(requestHost)
	if err == nil {
		if !isValidRequestPort(portStr) {
			return false
		}
		if strings.HasPrefix(requestHost, "[") && !strings.Contains(host, ":") {
			return false
		}
		if !strings.HasPrefix(requestHost, "[") && strings.Contains(host, ":") {
			return false
		}
		return isLoopbackHost(host)
	}
	if strings.HasPrefix(requestHost, "[") {
		if !strings.HasSuffix(requestHost, "]") {
			return false
		}
		inner := requestHost[1 : len(requestHost)-1]
		if !strings.Contains(inner, ":") || strings.ContainsAny(inner, "[]") {
			return false
		}
		ip, parseErr := netip.ParseAddr(inner)
		return parseErr == nil && ip.Is6() && ip.Zone() == "" && ip.IsLoopback()
	}
	if strings.ContainsAny(requestHost, ":[]") {
		return false
	}
	return isLoopbackHost(requestHost)
}

func validateLoopbackBindAddr(addr string) error {
	host, portStr, err := net.SplitHostPort(strings.TrimSpace(addr))
	if err != nil {
		return fmt.Errorf("atlas videos gateway bind address %q must be host:port", addr)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 0 || port > 65535 {
		return fmt.Errorf("atlas videos gateway port %q is invalid", portStr)
	}
	if !isLoopbackHost(host) {
		return fmt.Errorf("atlas videos gateway bind host %q must be a loopback address", host)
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

func isTruthy(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	return trimmed == "1" || strings.EqualFold(trimmed, "true") || strings.EqualFold(trimmed, "yes") || strings.EqualFold(trimmed, "on")
}
