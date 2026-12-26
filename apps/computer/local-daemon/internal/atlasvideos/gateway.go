package atlasvideos

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	ng "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/netguard"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	// BaseURLEnvVar overrides the public Cloudflare R2 base URL at runtime
	// (for staging, local mock-R2 E2E verification, or custom domain rollouts).
	BaseURLEnvVar = "LINGERX_ATLAS_VIDEO_BASE_URL"

	gatewayDirName         = "atlas-videos"
	gatewayFileName        = "gateway.json"
	cacheSubdirName        = "cache"
	tempSubdirName         = ".tmp"
	defaultBindAddr        = "127.0.0.1:0"
	defaultMaxVideoBytes   = int64(64 << 20)
	defaultMaxPosterBytes  = int64(4 << 20)
	defaultDownloadTimeout = 60 * time.Second
	defaultDialTimeout     = 10 * time.Second
	defaultHeaderTimeout   = 15 * time.Second
	maxUpstreamRedirects   = 3
)

// Stable structured error codes returned by the Atlas Videos gateway.
const (
	CodeAirGappedUncached = "air_gapped_uncached"
	CodeUnconfigured      = "atlas_video_unconfigured"
	CodeInvalidRequest    = "atlas_video_invalid_request"
	CodeUnavailable       = "atlas_video_unavailable"
	CodeIntegrityMismatch = "atlas_video_integrity_mismatch"
	CodeTooLarge          = "atlas_video_too_large"
	CodeUpstreamFailed    = "atlas_video_upstream_failed"
	CodeSSRFBlocked       = "atlas_video_ssrf_blocked"
)

// GatewayDescriptor records the live loopback endpoint and Bearer token written
// to <StateDirectory>/atlas-videos/gateway.json (mode 0600).
type GatewayDescriptor struct {
	BaseURL   string `json:"base_url"`
	Token     string `json:"token"`
	PID       int    `json:"pid"`
	UpdatedAt string `json:"updated_at"`
}

// NetworkRecorder receives transparent Atlas release media network events.
type NetworkRecorder interface {
	RecordAtlasVideoDownstream(host, kind string, receivedBytes int64, state string)
	RecordAtlasVideoBlocked(host, kind, reason string)
}

// AirGapChecker reports whether Air-Gapped Mode is currently active.
type AirGapChecker interface {
	IsAirGapped() bool
}

// CitationFaviconHandler serves domain-only proxied citation favicons over the
// authenticated loopback gateway.
type CitationFaviconHandler interface {
	http.Handler
	SetAirGapped(enabled bool)
	Close()
}

// GatewayOptions configures the loopback Atlas Videos caching & streaming gateway.
type GatewayOptions struct {
	StateDirectory  string
	CacheDirectory  string
	ListenAddress   string
	BearerToken     string
	AllowedOrigins  []string
	BaseURL         string
	Manifest        *Manifest
	AirGapChecker   AirGapChecker
	Recorder        NetworkRecorder
	FaviconHandler  CitationFaviconHandler
	HTTPClient      *http.Client
	MaxVideoBytes   int64
	MaxPosterBytes  int64
	DownloadTimeout time.Duration
	Now             func() time.Time
	Getenv          func(string) string
}

// VersionCacheStatus reports local cache availability for one allowlisted version.
type VersionCacheStatus struct {
	Status          string `json:"status"`
	VideoCached     bool   `json:"video_cached"`
	VideoSizeBytes  int64  `json:"video_size_bytes"`
	PosterCached    bool   `json:"poster_cached"`
	PosterSizeBytes int64  `json:"poster_size_bytes"`
}

// StatusResponse is the zero-egress payload returned by GET /v0/atlas-videos/status.
type StatusResponse struct {
	OK                bool                          `json:"ok"`
	AirGapped         bool                          `json:"air_gapped"`
	BaseURLConfigured bool                          `json:"base_url_configured"`
	BaseURLHost       string                        `json:"base_url_host"`
	CacheDirBytes     int64                         `json:"cache_dir_bytes"`
	Versions          map[string]VersionCacheStatus `json:"versions"`
}

type flightCall struct {
	done chan struct{}
	path string
	err  error
}

type flightGroup struct {
	mu    sync.Mutex
	calls map[string]*flightCall
}

func (g *flightGroup) Do(ctx context.Context, key string, fn func() (string, error)) (string, error) {
	return g.doContext(ctx, key, fn)
}

type downloadError struct {
	status  int
	code    string
	message string
}

func (e *downloadError) Error() string { return e.message }

// Gateway serves the loopback Evolution Atlas release media API.
type Gateway struct {
	stateDirectory  string
	cacheDirectory  string
	listenAddress   string
	bearerToken     string
	allowedOrigins  map[string]struct{}
	manifest        *Manifest
	baseURL         *url.URL
	baseURLHost     string
	allowLoopback   bool
	airGapChecker   AirGapChecker
	runtimeAirGap   atomic.Bool
	recorder        NetworkRecorder
	faviconHandler  CitationFaviconHandler
	httpClient      *http.Client
	ownHTTPClient   bool
	maxVideoBytes   int64
	maxPosterBytes  int64
	downloadTimeout time.Duration
	now             func() time.Time
	getenv          func(string) string

	flights flightGroup

	mu              sync.Mutex
	closed          bool
	listener        net.Listener
	server          *http.Server
	serverBaseURL   string
	descriptorPath  string
	activeDownloads map[uint64]context.CancelFunc
	nextDownloadID  uint64
	activeTmpPaths  map[string]struct{}
}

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

	if opts.HTTPClient != nil {
		gw.httpClient = gw.wrapInjectedHTTPClient(opts.HTTPClient)
	} else {
		gw.httpClient = gw.buildUpstreamHTTPClient()
		gw.ownHTTPClient = true
	}

	return gw, nil
}

// Start binds the loopback HTTP listener and writes gateway.json (mode 0600)
// when StateDirectory is configured.
func (g *Gateway) Start() error {
	if g == nil {
		return nil
	}
	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		return errors.New("atlas videos gateway is closed")
	}
	if g.listener != nil {
		g.mu.Unlock()
		return nil
	}
	ln, err := net.Listen("tcp", g.listenAddress)
	if err != nil {
		g.mu.Unlock()
		return fmt.Errorf("listen atlas videos gateway on %s: %w", g.listenAddress, err)
	}
	baseURL := "http://" + ln.Addr().String()
	srv := &http.Server{
		Handler:           g.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	g.listener = ln
	g.server = srv
	g.serverBaseURL = baseURL
	g.mu.Unlock()

	if g.stateDirectory != "" {
		if err := g.writeGatewayDescriptor(baseURL); err != nil {
			g.mu.Lock()
			g.listener = nil
			g.server = nil
			g.serverBaseURL = ""
			g.mu.Unlock()
			_ = ln.Close()
			return fmt.Errorf("write atlas videos gateway descriptor: %w", err)
		}
	}

	go func() {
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

// Close shuts down the loopback HTTP server and removes gateway.json.
func (g *Gateway) Close(ctx context.Context) error {
	if g == nil {
		return nil
	}
	g.mu.Lock()
	g.closed = true
	srv := g.server
	descPath := g.descriptorPath
	g.server = nil
	g.listener = nil
	g.serverBaseURL = ""
	g.descriptorPath = ""
	g.mu.Unlock()
	g.cancelActiveDownloads()

	var errs []error
	if srv != nil {
		if err := srv.Shutdown(ctx); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errs = append(errs, err)
		}
	}
	if g.ownHTTPClient && g.httpClient != nil {
		g.httpClient.CloseIdleConnections()
	}
	if g.faviconHandler != nil {
		g.faviconHandler.Close()
	}
	if descPath != "" {
		_ = os.Remove(descPath)
	}
	return errors.Join(errs...)
}

// Handler returns the HTTP handler enforcing loopback Host checks, allowlisted
// CORS, constant-time Bearer token auth, and the Atlas Videos endpoints.
func (g *Gateway) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != "" && !isLoopbackRequestHost(r.Host) {
			writeJSONError(w, http.StatusForbidden, "forbidden_host", "Atlas Videos gateway accepts loopback Host headers only.")
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" {
			canonicalOrigin, ok := parseCanonicalHTTPOrigin(origin)
			if !ok || !g.isAllowedOrigin(canonicalOrigin) {
				writeJSONError(w, http.StatusForbidden, "forbidden_origin", "Cross-origin request is not permitted for the Atlas Videos gateway.")
				return
			}
			setCORSHeaders(w, canonicalOrigin)
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}

		isMediaRoute := strings.HasPrefix(r.URL.Path, "/v0/atlas-videos/media/")
		allowQueryToken := isMediaRoute && (r.Method == http.MethodGet || r.Method == http.MethodHead)
		if !g.authorizeRequest(r, allowQueryToken) {
			writeJSONError(w, http.StatusUnauthorized, "unauthenticated", "Valid Atlas Videos gateway Bearer token is required.")
			return
		}

		switch {
		case r.URL.Path == "/v0/atlas-videos/status":
			g.handleStatus(w, r)
		case r.URL.Path == "/v0/atlas-videos/cache":
			g.handleCacheDelete(w, r)
		case r.URL.Path == "/v0/citation-favicons" && g.faviconHandler != nil:
			g.faviconHandler.ServeHTTP(w, r)
		case isMediaRoute:
			g.handleMedia(w, r)
		default:
			writeJSONError(w, http.StatusNotFound, "not_found", "Unknown Atlas Videos endpoint.")
		}
	})
}

func (g *Gateway) handleStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Use GET for Atlas Videos status.")
		return
	}
	writeJSON(w, http.StatusOK, g.buildStatus())
}

func (g *Gateway) buildStatus() StatusResponse {
	versions := make(map[string]VersionCacheStatus, len(g.manifest.Releases))
	var totalBytes int64
	for _, entry := range g.manifest.Releases {
		videoSize, videoCached := g.cachedFileSize(entry.Version, entry.VideoKey)
		posterSize, posterCached := g.cachedFileSize(entry.Version, entry.PosterKey)
		if videoCached {
			totalBytes += videoSize
		}
		if posterCached {
			totalBytes += posterSize
		}
		versions[entry.Version] = VersionCacheStatus{
			Status:          entry.Status,
			VideoCached:     videoCached,
			VideoSizeBytes:  videoSize,
			PosterCached:    posterCached,
			PosterSizeBytes: posterSize,
		}
	}
	return StatusResponse{
		OK:                true,
		AirGapped:         g.IsAirGapped(),
		BaseURLConfigured: g.baseURL != nil,
		BaseURLHost:       g.baseURLHost,
		CacheDirBytes:     totalBytes,
		Versions:          versions,
	}
}

func (g *Gateway) handleCacheDelete(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodDelete {
		writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Use DELETE to clear Atlas Videos cache.")
		return
	}
	versionParam := strings.TrimSpace(r.URL.Query().Get("version"))
	var targets []ReleaseAsset
	if versionParam != "" {
		entry, ok := g.manifest.Lookup(versionParam)
		if !ok {
			writeJSONError(w, http.StatusBadRequest, CodeInvalidRequest, "Unknown release version.")
			return
		}
		targets = []ReleaseAsset{entry}
	} else {
		targets = g.manifest.Releases
	}

	var removedFiles int
	var freedBytes int64
	for _, entry := range targets {
		for _, key := range []string{entry.VideoKey, entry.PosterKey} {
			if size, removed := g.removeCachedFileSafely(entry.Version, key); removed {
				removedFiles++
				freedBytes += size
			}
		}
	}
	if versionParam == "" {
		g.sweepOrphanedTempFiles()
	}

	status := g.buildStatus()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":              true,
		"removed_files":   removedFiles,
		"freed_bytes":     freedBytes,
		"cache_dir_bytes": status.CacheDirBytes,
		"versions":        status.Versions,
	})
}

func (g *Gateway) handleMedia(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Use GET or HEAD for Atlas Videos media.")
		return
	}
	version, kind, ok := parseMediaPath(r.URL.Path, r.URL.RawPath)
	if !ok {
		writeJSONError(w, http.StatusBadRequest, CodeInvalidRequest, "Invalid Atlas Videos media path.")
		return
	}
	entry, found := g.manifest.Lookup(version)
	if !found {
		writeJSONError(w, http.StatusNotFound, CodeUnavailable, "Release video version is not in the allowlisted catalog.")
		return
	}
	if entry.Status != StatusReady {
		writeJSONError(w, http.StatusNotFound, CodeUnavailable, "Release video for this version is not ready yet.")
		return
	}

	var objectKey, expectedSHA, contentType, activityKind string
	var expectedSize, maxBytes int64
	switch kind {
	case AssetVideo:
		objectKey = entry.VideoKey
		expectedSHA = entry.SHA256
		expectedSize = entry.SizeBytes
		contentType = "video/mp4"
		activityKind = "video"
		maxBytes = g.maxVideoBytes
	case AssetPoster:
		objectKey = entry.PosterKey
		expectedSHA = entry.PosterSHA256
		expectedSize = entry.PosterSizeBytes
		contentType = "image/webp"
		activityKind = "image"
		maxBytes = g.maxPosterBytes
	default:
		writeJSONError(w, http.StatusBadRequest, CodeInvalidRequest, "Unsupported media asset kind.")
		return
	}

	cachePath, err := g.cacheFilePath(entry.Version, objectKey)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, CodeInvalidRequest, "Invalid media cache path.")
		return
	}

	// Fast path: local disk cache hit (0 outbound bytes, works in Air-Gapped Mode).
	if g.serveCachedFile(w, r, entry.Version, objectKey, contentType, "hit") {
		return
	}

	// Cache miss: strictly enforce Air-Gapped Mode BEFORE any outbound call.
	if g.IsAirGapped() {
		host := g.baseURLHost
		if host == "" {
			host = "atlas-media"
		}
		g.recorder.RecordAtlasVideoBlocked(host, activityKind, networkactivity.ReasonBlockedByAirgap)
		writeJSONError(w, http.StatusForbidden, CodeAirGappedUncached, "Air-Gapped Mode is active and this release video is not cached locally.")
		return
	}

	if g.baseURL == nil {
		writeJSONError(w, http.StatusServiceUnavailable, CodeUnconfigured, "Release video media host is not configured yet.")
		return
	}

	flightKey := entry.Version + "/" + string(kind)
	_, dlErr := g.flights.Do(r.Context(), flightKey, func() (string, error) {
		// Re-check disk inside singleflight in case a sibling just finished.
		if _, exists := g.cachedFileSize(entry.Version, objectKey); exists {
			return cachePath, nil
		}
		return g.downloadAndCache(entry, kind, objectKey, cachePath, expectedSize, expectedSHA, activityKind, maxBytes)
	})
	if dlErr != nil {
		if r.Context().Err() != nil {
			return
		}
		var de *downloadError
		if errors.As(dlErr, &de) {
			writeJSONError(w, de.status, de.code, de.message)
			return
		}
		writeJSONError(w, http.StatusBadGateway, CodeUpstreamFailed, "Failed to fetch release media from upstream.")
		return
	}

	if !g.serveCachedFile(w, r, entry.Version, objectKey, contentType, "miss") {
		writeJSONError(w, http.StatusInternalServerError, CodeUpstreamFailed, "Cached release media could not be opened.")
	}
}

func (g *Gateway) serveCachedFile(w http.ResponseWriter, r *http.Request, version, objectKey, contentType, cacheState string) bool {
	file, stat, ok := g.openValidatedCachedFile(version, objectKey)
	if !ok {
		return false
	}
	defer func() { _ = file.Close() }()

	serveValidatedContent(w, r, path.Base(objectKey), stat.ModTime(), stat.Size(), file, contentType, cacheState)
	return true
}

func (g *Gateway) downloadAndCache(
	entry ReleaseAsset,
	kind AssetKind,
	objectKey string,
	finalPath string,
	expectedSize int64,
	expectedSHA string,
	activityKind string,
	maxBytes int64,
) (string, error) {
	if g.IsAirGapped() {
		g.recorder.RecordAtlasVideoBlocked(g.baseURLHost, activityKind, networkactivity.ReasonBlockedByAirgap)
		return "", &downloadError{
			status:  http.StatusForbidden,
			code:    CodeAirGappedUncached,
			message: "Air-Gapped Mode is active and this release video is not cached locally.",
		}
	}
	if g.cacheDirectory == "" {
		return "", &downloadError{
			status:  http.StatusInternalServerError,
			code:    CodeUpstreamFailed,
			message: "Cache directory is not configured.",
		}
	}

	targetURL := joinBaseURL(g.baseURL, objectKey)
	ctx, releaseCtx := g.newDownloadContext()
	defer releaseCtx()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return "", &downloadError{
			status:  http.StatusBadRequest,
			code:    CodeInvalidRequest,
			message: "Failed to build upstream media request.",
		}
	}
	req.Header.Set("Accept", "*/*")

	resp, err := g.httpClient.Do(req)
	if err != nil {
		if errors.Is(err, airgap.ErrBlocked) || g.IsAirGapped() {
			g.recorder.RecordAtlasVideoBlocked(g.baseURLHost, activityKind, networkactivity.ReasonBlockedByAirgap)
			return "", &downloadError{
				status:  http.StatusForbidden,
				code:    CodeAirGappedUncached,
				message: "Air-Gapped Mode blocked the upstream media download.",
			}
		}
		if errors.Is(err, errAtlasSSRFBlocked) {
			g.recorder.RecordAtlasVideoBlocked(g.baseURLHost, activityKind, "ssrf_blocked")
			return "", &downloadError{
				status:  http.StatusForbidden,
				code:    CodeSSRFBlocked,
				message: "Upstream media host was blocked by SSRF policy.",
			}
		}
		g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, 0, "failed")
		return "", &downloadError{
			status:  http.StatusBadGateway,
			code:    CodeUpstreamFailed,
			message: "Upstream release media host could not be reached.",
		}
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusOK {
		g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, 0, "failed")
		status := http.StatusBadGateway
		code := CodeUpstreamFailed
		if resp.StatusCode == http.StatusNotFound {
			status = http.StatusNotFound
			code = CodeUnavailable
		}
		return "", &downloadError{
			status:  status,
			code:    code,
			message: fmt.Sprintf("Upstream release media returned HTTP %d.", resp.StatusCode),
		}
	}
	if resp.ContentLength > maxBytes {
		g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, 0, "failed")
		return "", &downloadError{
			status:  http.StatusBadGateway,
			code:    CodeTooLarge,
			message: "Upstream release media exceeds maximum allowed size.",
		}
	}
	if expectedSize > 0 && resp.ContentLength >= 0 && resp.ContentLength != expectedSize {
		g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, 0, "failed")
		return "", &downloadError{
			status:  http.StatusBadGateway,
			code:    CodeIntegrityMismatch,
			message: "Upstream release media size does not match manifest.",
		}
	}
	if err := validateUpstreamContentType(resp.Header.Get("Content-Type"), kind); err != nil {
		g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, 0, "failed")
		return "", &downloadError{
			status:  http.StatusBadGateway,
			code:    CodeUpstreamFailed,
			message: "Upstream release media returned an unexpected Content-Type.",
		}
	}

	if err := ensureSafeDir(g.cacheDirectory); err != nil {
		g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, 0, "failed")
		return "", err
	}
	versionDir := filepath.Dir(finalPath)
	if err := ensureSafeDir(versionDir); err != nil {
		g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, 0, "failed")
		return "", err
	}
	tmpDir := filepath.Join(g.cacheDirectory, tempSubdirName)
	if err := ensureSafeDir(tmpDir); err != nil {
		g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, 0, "failed")
		return "", err
	}

	tmpFile, err := os.CreateTemp(tmpDir, entry.Version+"-*.tmp")
	if err != nil {
		g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, 0, "failed")
		return "", err
	}
	tmpPath := tmpFile.Name()
	g.trackActiveTmpPath(tmpPath)
	defer g.untrackActiveTmpPath(tmpPath)
	cleanupTmp := func() {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
	}

	hasher := sha256.New()
	limited := io.LimitReader(resp.Body, maxBytes+1)
	written, copyErr := io.Copy(io.MultiWriter(tmpFile, hasher), limited)
	if copyErr != nil {
		cleanupTmp()
		if g.IsAirGapped() {
			if written > 0 {
				g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, written, "failed")
			}
			g.recorder.RecordAtlasVideoBlocked(g.baseURLHost, activityKind, networkactivity.ReasonBlockedByAirgap)
			return "", &downloadError{
				status:  http.StatusForbidden,
				code:    CodeAirGappedUncached,
				message: "Air-Gapped Mode aborted the in-flight upstream media download.",
			}
		}
		g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, written, "failed")
		return "", &downloadError{
			status:  http.StatusBadGateway,
			code:    CodeUpstreamFailed,
			message: "Interrupted while downloading release media.",
		}
	}
	if written <= 0 {
		cleanupTmp()
		g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, 0, "failed")
		return "", &downloadError{
			status:  http.StatusBadGateway,
			code:    CodeUpstreamFailed,
			message: "Upstream release media body was empty.",
		}
	}
	if written > maxBytes {
		cleanupTmp()
		g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, written, "failed")
		return "", &downloadError{
			status:  http.StatusBadGateway,
			code:    CodeTooLarge,
			message: "Upstream release media exceeded maximum allowed size.",
		}
	}
	if (resp.ContentLength >= 0 && written != resp.ContentLength) || (expectedSize > 0 && written != expectedSize) {
		cleanupTmp()
		g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, written, "failed")
		return "", &downloadError{
			status:  http.StatusBadGateway,
			code:    CodeIntegrityMismatch,
			message: "Downloaded release media size did not match expected length.",
		}
	}

	actualSHA := hex.EncodeToString(hasher.Sum(nil))
	if expectedSHA != "" && subtle.ConstantTimeCompare([]byte(actualSHA), []byte(expectedSHA)) != 1 {
		cleanupTmp()
		g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, written, "failed")
		return "", &downloadError{
			status:  http.StatusBadGateway,
			code:    CodeIntegrityMismatch,
			message: "Downloaded release media failed SHA-256 verification.",
		}
	}

	if err := tmpFile.Chmod(0o600); err != nil && runtime.GOOS != "windows" {
		cleanupTmp()
		g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, written, "failed")
		return "", err
	}
	if err := tmpFile.Sync(); err != nil {
		cleanupTmp()
		g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, written, "failed")
		return "", err
	}
	if err := tmpFile.Close(); err != nil {
		_ = os.Remove(tmpPath)
		g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, written, "failed")
		return "", err
	}
	if info, err := os.Lstat(finalPath); err == nil && info.Mode()&os.ModeSymlink != 0 {
		_ = os.Remove(tmpPath)
		g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, written, "failed")
		return "", errors.New("refusing to overwrite symlinked cache target")
	}
	if err := os.Rename(tmpPath, finalPath); err != nil {
		_ = os.Remove(tmpPath)
		g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, written, "failed")
		return "", err
	}

	g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, written, "complete")
	return finalPath, nil
}

func (g *Gateway) cachedFileSize(version, objectKey string) (int64, bool) {
	return g.validatedCachedFileSize(version, objectKey)
}

func (g *Gateway) cacheFilePath(version, objectKey string) (string, error) {
	if g.cacheDirectory == "" {
		return "", errors.New("cache directory is empty")
	}
	if !versionPattern.MatchString(version) {
		return "", errors.New("invalid version")
	}
	base := path.Base(objectKey)
	if !safeKeySegment.MatchString(base) || base == "." || base == ".." {
		return "", errors.New("invalid object filename")
	}
	joined := filepath.Join(g.cacheDirectory, version, base)
	cleanRoot := filepath.Clean(g.cacheDirectory)
	cleanTarget := filepath.Clean(joined)
	rel, err := filepath.Rel(cleanRoot, cleanTarget)
	if err != nil || rel == "." || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
		return "", errors.New("cache path escapes cache directory")
	}
	return cleanTarget, nil
}

var errAtlasSSRFBlocked = errors.New("atlas videos upstream blocked by SSRF policy")

func (g *Gateway) buildUpstreamHTTPClient() *http.Client {
	baseTransport, ok := http.DefaultTransport.(*http.Transport)
	var tr *http.Transport
	if ok && baseTransport != nil {
		tr = baseTransport.Clone()
	} else {
		tr = &http.Transport{}
	}
	tr.Proxy = nil
	tr.ResponseHeaderTimeout = defaultHeaderTimeout
	tr.MaxIdleConnsPerHost = 4
	tr.DialContext = g.dialContext()

	return &http.Client{
		Transport:     tr,
		Timeout:       g.downloadTimeout,
		CheckRedirect: g.checkUpstreamRedirect,
	}
}

func (g *Gateway) dialContext() func(ctx context.Context, network, address string) (net.Conn, error) {
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		if g.IsAirGapped() {
			return nil, airgap.ErrBlocked
		}
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, errAtlasSSRFBlocked
		}
		cleanHost := netaddr.NormalizeHost(host)
		if g.allowLoopback && isLoopbackHost(cleanHost) {
			return newLoopbackDialer(g).DialContext(ctx, network, address)
		}
		if err := netaddr.ValidatePublicHostSyntax(host); err != nil {
			return nil, errAtlasSSRFBlocked
		}
		if ip, parseErr := netip.ParseAddr(cleanHost); parseErr == nil {
			if !ng.IsPublicIP(ip) {
				return nil, errAtlasSSRFBlocked
			}
			dialer := &net.Dialer{
				Timeout:   defaultDialTimeout,
				KeepAlive: 30 * time.Second,
				Control:   g.airGapAwarePublicDialControl(nil),
			}
			return dialer.DialContext(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
		}

		ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		if err != nil {
			return nil, err
		}
		if len(ips) == 0 {
			return nil, errAtlasSSRFBlocked
		}
		hasTUN := ng.HasActiveTUNFakeIPInterface()
		allowed := make([]netip.Addr, 0, len(ips))
		var allowedFakeIPs map[netip.Addr]struct{}
		for _, ip := range ips {
			if ng.IsPublicIP(ip) {
				allowed = append(allowed, ip.Unmap())
				continue
			}
			if hasTUN && ng.IsTUNFakeIP(ip) && ng.IsPublicHostname(host) {
				unmapped := ip.Unmap()
				if allowedFakeIPs == nil {
					allowedFakeIPs = make(map[netip.Addr]struct{}, len(ips))
				}
				allowedFakeIPs[unmapped] = struct{}{}
				allowed = append(allowed, unmapped)
				continue
			}
			return nil, errAtlasSSRFBlocked
		}
		dialer := &net.Dialer{
			Timeout:   defaultDialTimeout,
			KeepAlive: 30 * time.Second,
			Control:   g.airGapAwarePublicDialControl(allowedFakeIPs),
		}
		var lastErr error
		for _, ip := range ng.PreferIPv4(allowed) {
			conn, dialErr := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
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
			return errAtlasSSRFBlocked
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
		return errAtlasSSRFBlocked
	}
}

func parseMediaPath(cleanPath, rawPath string) (string, AssetKind, bool) {
	if rawPath != "" {
		lowerRaw := strings.ToLower(rawPath)
		if strings.Contains(lowerRaw, "%2f") || strings.Contains(lowerRaw, "%5c") || strings.Contains(lowerRaw, "%2e") {
			return "", "", false
		}
	}
	const prefix = "/v0/atlas-videos/media/"
	if !strings.HasPrefix(cleanPath, prefix) {
		return "", "", false
	}
	rest := strings.TrimPrefix(cleanPath, prefix)
	if rest == "" || strings.Contains(rest, "\\") || strings.Contains(rest, "..") {
		return "", "", false
	}
	parts := strings.Split(rest, "/")
	if len(parts) != 2 {
		return "", "", false
	}
	version, asset := parts[0], parts[1]
	if !versionPattern.MatchString(version) {
		return "", "", false
	}
	switch AssetKind(asset) {
	case AssetVideo, AssetPoster:
		return version, AssetKind(asset), true
	default:
		return "", "", false
	}
}

func parseConfiguredBaseURL(raw string) (*url.URL, bool, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 512 {
		return nil, false, errors.New("base URL length out of bounds")
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] <= 0x20 || trimmed[i] == 0x7f {
			return nil, false, errors.New("base URL contains whitespace or control characters")
		}
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return nil, false, errors.New("base URL must be an origin or clean path without userinfo, query, or fragment")
	}
	if err := validateConfiguredBaseURLHardening(parsed); err != nil {
		return nil, false, err
	}
	scheme := strings.ToLower(parsed.Scheme)
	host := netaddr.NormalizeHost(parsed.Hostname())
	if host == "" {
		return nil, false, errors.New("base URL host is empty")
	}
	if isLoopbackHost(host) {
		if scheme != "http" && scheme != "https" {
			return nil, false, errors.New("loopback base URL must use http or https")
		}
		parsed.Path = strings.TrimRight(parsed.Path, "/")
		return parsed, true, nil
	}
	if scheme != "https" {
		return nil, false, errors.New("public Atlas video base URL must use https")
	}
	if err := netaddr.ValidatePublicHostSyntax(parsed.Hostname()); err != nil {
		return nil, false, err
	}
	parsed.Path = strings.TrimRight(parsed.Path, "/")
	return parsed, false, nil
}

func joinBaseURL(base *url.URL, objectKey string) string {
	cloned := *base
	basePath := strings.TrimRight(cloned.Path, "/")
	cloned.Path = basePath + "/" + strings.TrimLeft(objectKey, "/")
	return cloned.String()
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

func (g *Gateway) writeGatewayDescriptor(baseURL string) error {
	dir := filepath.Join(g.stateDirectory, gatewayDirName)
	if err := ensureSafeDir(dir); err != nil {
		return err
	}
	target := filepath.Join(dir, gatewayFileName)
	if info, err := os.Lstat(target); err == nil && info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("atlas videos gateway descriptor %q is a symlink", target)
	}
	desc := GatewayDescriptor{
		BaseURL:   baseURL,
		Token:     g.bearerToken,
		PID:       os.Getpid(),
		UpdatedAt: g.now().UTC().Format(time.RFC3339),
	}
	data, err := json.MarshalIndent(desc, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp, err := os.CreateTemp(dir, "gateway-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if err := tmp.Chmod(0o600); err != nil && runtime.GOOS != "windows" {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, target); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	g.mu.Lock()
	g.descriptorPath = target
	g.mu.Unlock()
	return nil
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

func isLoopbackHost(host string) bool {
	trimmed := strings.TrimRight(strings.ToLower(strings.TrimSpace(host)), ".")
	if trimmed == "localhost" {
		return true
	}
	ip := net.ParseIP(strings.TrimPrefix(strings.TrimSuffix(trimmed, "]"), "["))
	return ip != nil && ip.IsLoopback()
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
	return isLoopbackHost(host)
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

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeJSONError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]any{
		"ok":         false,
		"code":       code,
		"error_code": code,
		"message":    message,
	})
}
