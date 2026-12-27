package atlasvideos

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"path"
	"path/filepath"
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

	// testRoundTripper is a package-internal test seam so unit tests can
	// verify guardedRoundTripper and simulate response faults without relaxing
	// public HTTPClient.Transport validation.
	testRoundTripper http.RoundTripper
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
	done    chan struct{}
	cancel  context.CancelFunc
	waiters int
	path    string
	err     error
}

type flightGroup struct {
	mu    sync.Mutex
	calls map[string]*flightCall
}

func (g *flightGroup) Do(ctx context.Context, key string, fn func(downloadCtx context.Context) (string, error)) (string, error) {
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

	lifecycleMu     sync.Mutex
	mu              sync.Mutex
	closed          bool
	baseCancel      context.CancelFunc
	listener        net.Listener
	server          *http.Server
	serveDone       chan struct{}
	serverBaseURL   string
	descriptorPath  string
	activeDownloads map[uint64]context.CancelFunc
	nextDownloadID  uint64
	activeTmpPaths  map[string]struct{}
}

// Handler returns the HTTP handler enforcing loopback Host checks, allowlisted
// CORS, constant-time Bearer token auth, and the Atlas Videos endpoints.
func (g *Gateway) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isLoopbackRequestHost(r.Host) {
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
	_, dlErr := g.flights.Do(r.Context(), flightKey, func(downloadCtx context.Context) (string, error) {
		// Re-check disk inside singleflight in case a sibling just finished.
		if _, exists := g.cachedFileSize(entry.Version, objectKey); exists {
			return cachePath, nil
		}
		return g.downloadAndCache(downloadCtx, entry, kind, objectKey, cachePath, expectedSize, expectedSHA, activityKind, maxBytes)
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
	parentCtx context.Context,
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
	ctx, releaseCtx := g.newDownloadContext(parentCtx)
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
		if errors.Is(err, errAtlasRedirectLimitExceeded) {
			g.recorder.RecordAtlasVideoBlocked(g.baseURLHost, activityKind, "redirect_limit_exceeded")
			return "", &downloadError{
				status:  http.StatusBadGateway,
				code:    CodeRedirectLimitExceeded,
				message: "Upstream media host exceeded the maximum allowed redirects.",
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

	written, writeErr := g.writeStreamToCacheRoot(
		ctx,
		entry.Version,
		objectKey,
		resp.Body,
		resp.ContentLength,
		expectedSize,
		expectedSHA,
		maxBytes,
	)
	if writeErr != nil {
		var de *downloadError
		if errors.As(writeErr, &de) && de.code == CodeAirGappedUncached {
			if written > 0 {
				g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, written, "failed")
			}
			g.recorder.RecordAtlasVideoBlocked(g.baseURLHost, activityKind, networkactivity.ReasonBlockedByAirgap)
			return "", writeErr
		}
		g.recorder.RecordAtlasVideoDownstream(g.baseURLHost, activityKind, written, "failed")
		return "", writeErr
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
	tr := g.newSafeDefaultTransport()
	return &http.Client{
		Transport: &guardedRoundTripper{
			gw:   g,
			base: tr,
		},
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
