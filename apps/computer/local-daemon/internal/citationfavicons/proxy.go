// Package citationfavicons implements a domain-only, SSRF-hardened,
// persistently cached favicon proxy for LingerX citation chips.
//
// Requests accept only a normalized public hostname (never a full URL, path,
// query, or fragment), fetch directly from the origin host with strict raster
// magic-bytes verification (rejecting remote SVG), enforce Air-Gapped Mode
// with zero outbound traffic, and report outbound fetches transparently to the
// Network Activity ledger.
package citationfavicons

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	defaultPositiveTTL   = 14 * 24 * time.Hour
	defaultNegativeTTL   = 24 * time.Hour
	defaultMaxEntries    = 512
	defaultMaxCacheBytes = int64(16 << 20)
	tempSubdirName       = ".tmp"
	metaFileSuffix       = ".meta.json"
	binFileSuffix        = ".bin"
	maxMetaFileBytes     = 4 * 1024
)

// Stable structured error codes returned on invalid client requests.
const (
	CodeInvalidHost     = "citation_favicon_invalid_host"
	CodeMethodNotAllow  = "method_not_allowed"
	HeaderFaviconCache  = "X-Citation-Favicon-Cache"
	HeaderFaviconStatus = "X-Citation-Favicon-Status"
)

// NetworkRecorder receives transparent outbound favicon proxy events.
type NetworkRecorder interface {
	RecordCitationFaviconDownstream(host string, receivedBytes int64, state string)
	RecordCitationFaviconBlocked(host, reason string)
}

// AirGapChecker reports whether Air-Gapped Mode is currently active.
type AirGapChecker interface {
	IsAirGapped() bool
}

// Options configures a Citation Favicon proxy instance.
type Options struct {
	CacheDirectory   string
	AirGapChecker    AirGapChecker
	Recorder         NetworkRecorder
	HTTPClient       *http.Client
	PositiveTTL      time.Duration
	NegativeTTL      time.Duration
	MaxEntries       int
	MaxCacheBytes    int64
	MaxIconBytes     int64
	MaxHeadScanBytes int64
	FetchTimeout     time.Duration
	Now              func() time.Time
	Getenv           func(string) string

	// Test hooks kept unexported-safe via explicit overrides; leave nil in production.
	lookupNetIP        func(ctx context.Context, network, host string) ([]netip.Addr, error)
	validateResolvedIP func(addr netip.Addr) error
	hasTUNFakeIP       func() bool
	dialOverride       func(ctx context.Context, network, address string) (net.Conn, error)
	originURLBuilder   func(host, reqPath string) string
	allowTestHTTP      bool
}

type cacheMeta struct {
	Host        string    `json:"host"`
	Positive    bool      `json:"positive"`
	ContentType string    `json:"content_type,omitempty"`
	Reason      string    `json:"reason,omitempty"`
	SizeBytes   int64     `json:"size_bytes,omitempty"`
	FetchedAt   time.Time `json:"fetched_at"`
	ExpiresAt   time.Time `json:"expires_at"`
}

type lookupResult struct {
	found       bool
	positive    bool
	data        []byte
	contentType string
	status      string
	cacheHeader string
}

type flightCall struct {
	done   chan struct{}
	result lookupResult
}

type flightGroup struct {
	mu    sync.Mutex
	calls map[string]*flightCall
}

func (g *flightGroup) Do(key string, fn func() lookupResult) lookupResult {
	g.mu.Lock()
	if g.calls == nil {
		g.calls = make(map[string]*flightCall)
	}
	if existing, ok := g.calls[key]; ok {
		g.mu.Unlock()
		<-existing.done
		return existing.result
	}
	call := &flightCall{done: make(chan struct{})}
	g.calls[key] = call
	g.mu.Unlock()

	call.result = fn()
	close(call.done)

	g.mu.Lock()
	delete(g.calls, key)
	g.mu.Unlock()
	return call.result
}

// Proxy serves GET/HEAD /v0/citation-favicons?host=<normalized-host>.
type Proxy struct {
	cacheDirectory   string
	airGapChecker    AirGapChecker
	runtimeAirGap    atomic.Bool
	recorder         NetworkRecorder
	httpClient       *http.Client
	ownHTTPClient    bool
	positiveTTL      time.Duration
	negativeTTL      time.Duration
	maxEntries       int
	maxCacheBytes    int64
	maxIconBytes     int64
	maxHeadScanBytes int64
	fetchTimeout     time.Duration
	now              func() time.Time
	getenv           func(string) string

	lookupNetIP        func(ctx context.Context, network, host string) ([]netip.Addr, error)
	validateResolvedIP func(addr netip.Addr) error
	hasTUNFakeIP       func() bool
	dialOverride       func(ctx context.Context, network, address string) (net.Conn, error)
	originURLBuilder   func(host, reqPath string) string
	allowTestHTTP      bool

	flights flightGroup
	cacheMu sync.RWMutex
}

// New constructs a Citation Favicon proxy with hardened production defaults.
func New(opts Options) *Proxy {
	positiveTTL := opts.PositiveTTL
	if positiveTTL <= 0 {
		positiveTTL = defaultPositiveTTL
	}
	negativeTTL := opts.NegativeTTL
	if negativeTTL <= 0 {
		negativeTTL = defaultNegativeTTL
	}
	maxEntries := opts.MaxEntries
	if maxEntries <= 0 {
		maxEntries = defaultMaxEntries
	}
	maxCacheBytes := opts.MaxCacheBytes
	if maxCacheBytes <= 0 {
		maxCacheBytes = defaultMaxCacheBytes
	}
	maxIconBytes := opts.MaxIconBytes
	if maxIconBytes <= 0 {
		maxIconBytes = defaultMaxIconBytes
	}
	maxHeadScanBytes := opts.MaxHeadScanBytes
	if maxHeadScanBytes <= 0 {
		maxHeadScanBytes = defaultMaxHeadScanBytes
	}
	fetchTimeout := opts.FetchTimeout
	if fetchTimeout <= 0 {
		fetchTimeout = defaultFetchTimeout
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	getenv := opts.Getenv
	if getenv == nil {
		getenv = os.Getenv
	}
	recorder := opts.Recorder
	if recorder == nil {
		recorder = &networkactivity.Device
	}

	p := &Proxy{
		cacheDirectory:     strings.TrimSpace(opts.CacheDirectory),
		airGapChecker:      opts.AirGapChecker,
		recorder:           recorder,
		positiveTTL:        positiveTTL,
		negativeTTL:        negativeTTL,
		maxEntries:         maxEntries,
		maxCacheBytes:      maxCacheBytes,
		maxIconBytes:       maxIconBytes,
		maxHeadScanBytes:   maxHeadScanBytes,
		fetchTimeout:       fetchTimeout,
		now:                nowFn,
		getenv:             getenv,
		lookupNetIP:        opts.lookupNetIP,
		validateResolvedIP: opts.validateResolvedIP,
		hasTUNFakeIP:       opts.hasTUNFakeIP,
		dialOverride:       opts.dialOverride,
		originURLBuilder:   opts.originURLBuilder,
		allowTestHTTP:      opts.allowTestHTTP,
	}
	if opts.HTTPClient != nil {
		p.httpClient = opts.HTTPClient
	} else {
		p.httpClient = p.buildUpstreamHTTPClient()
		p.ownHTTPClient = true
	}
	return p
}

// Close releases idle HTTP connections owned by the proxy.
func (p *Proxy) Close() {
	if p == nil {
		return
	}
	if p.ownHTTPClient && p.httpClient != nil {
		p.httpClient.CloseIdleConnections()
	}
}

// SetAirGapped updates the runtime Air-Gapped toggle on this proxy.
func (p *Proxy) SetAirGapped(enabled bool) {
	if p == nil {
		return
	}
	p.runtimeAirGap.Store(enabled)
}

// IsAirGapped reports whether Air-Gapped zero-egress enforcement is active.
func (p *Proxy) IsAirGapped() bool {
	if p == nil {
		return false
	}
	if p.runtimeAirGap.Load() {
		return true
	}
	if p.airGapChecker != nil && p.airGapChecker.IsAirGapped() {
		return true
	}
	if airgap.Enabled() {
		return true
	}
	if p.getenv != nil {
		if isTruthy(p.getenv("LINGER_AIR_GAPPED")) ||
			isTruthy(p.getenv(airgap.EnvVar)) ||
			isTruthy(p.getenv("TEAMHUB_ENTERPRISE_STRICT_AIRGAP")) {
			return true
		}
	}
	return false
}

// ServeHTTP handles GET and HEAD requests accepting only `?host=<normalized-host>`.
func (p *Proxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeJSONError(w, http.StatusMethodNotAllowed, CodeMethodNotAllow, "Use GET or HEAD for citation favicons.")
		return
	}
	query := r.URL.Query()
	if query.Has("url") || query.Has("path") {
		writeJSONError(w, http.StatusBadRequest, CodeInvalidHost, "Citation favicon proxy accepts only a normalized host parameter.")
		return
	}
	host, err := NormalizePublicHost(query.Get("host"))
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, CodeInvalidHost, "Invalid or non-public citation favicon host.")
		return
	}

	// Fast path: persistent local disk cache hit (0 outbound traffic, works offline in Air-Gapped Mode).
	if hit, ok := p.readDiskCache(host); ok {
		p.writeLookupResponse(w, r, hit)
		return
	}

	// Cache miss: strictly enforce Air-Gapped Mode BEFORE any outbound call.
	if p.IsAirGapped() {
		p.recorder.RecordCitationFaviconBlocked(host, networkactivity.ReasonBlockedByAirgap)
		p.writeNoContent(w, "miss", "airgap_uncached")
		return
	}

	res := p.flights.Do(host, func() lookupResult {
		// Re-check disk inside singleflight in case a sibling just populated the cache.
		if hit, ok := p.readDiskCache(host); ok {
			return hit
		}
		if p.IsAirGapped() {
			p.recorder.RecordCitationFaviconBlocked(host, networkactivity.ReasonBlockedByAirgap)
			return lookupResult{
				found:       false,
				status:      "airgap_uncached",
				cacheHeader: "miss",
			}
		}

		fetched, fetchErr := p.fetchFromOrigin(context.Background(), host)
		if fetchErr == nil && len(fetched.data) > 0 {
			p.writePositiveCache(host, fetched.contentType, fetched.data)
			p.recorder.RecordCitationFaviconDownstream(host, fetched.receivedBytes, "complete")
			return lookupResult{
				found:       true,
				positive:    true,
				data:        fetched.data,
				contentType: fetched.contentType,
				status:      "fetched",
				cacheHeader: "miss",
			}
		}

		if errors.Is(fetchErr, airgap.ErrBlocked) {
			p.recorder.RecordCitationFaviconBlocked(host, networkactivity.ReasonBlockedByAirgap)
			return lookupResult{
				found:       false,
				status:      "airgap_uncached",
				cacheHeader: "miss",
			}
		}
		if errors.Is(fetchErr, ErrSSRFBlocked) {
			p.recorder.RecordCitationFaviconBlocked(host, "ssrf_blocked")
			p.writeNegativeCache(host, "ssrf_blocked")
			return lookupResult{
				found:       false,
				status:      "ssrf_blocked",
				cacheHeader: "miss",
			}
		}

		p.recorder.RecordCitationFaviconDownstream(host, fetched.receivedBytes, "failed")
		p.writeNegativeCache(host, "unavailable")
		return lookupResult{
			found:       false,
			status:      "unavailable",
			cacheHeader: "miss",
		}
	})

	p.writeLookupResponse(w, r, res)
}

func (p *Proxy) writeLookupResponse(w http.ResponseWriter, r *http.Request, res lookupResult) {
	if !res.positive || len(res.data) == 0 {
		p.writeNoContent(w, res.cacheHeader, res.status)
		return
	}
	w.Header().Set("Content-Type", res.contentType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	w.Header().Set("Cache-Control", "private, max-age=86400")
	w.Header().Set(HeaderFaviconCache, res.cacheHeader)
	w.Header().Set(HeaderFaviconStatus, res.status)
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(res.data)
	}
}

func (p *Proxy) writeNoContent(w http.ResponseWriter, cacheHeader, status string) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	w.Header().Set("Cache-Control", "private, no-store")
	if cacheHeader != "" {
		w.Header().Set(HeaderFaviconCache, cacheHeader)
	}
	if status != "" {
		w.Header().Set(HeaderFaviconStatus, status)
	}
	w.WriteHeader(http.StatusNoContent)
}

func cacheKeyForHost(host string) string {
	sum := sha256.Sum256([]byte(host))
	return hex.EncodeToString(sum[:])
}

func (p *Proxy) cachePaths(host string) (metaPath, binPath string, ok bool) {
	if p.cacheDirectory == "" {
		return "", "", false
	}
	key := cacheKeyForHost(host)
	return filepath.Join(p.cacheDirectory, key+metaFileSuffix),
		filepath.Join(p.cacheDirectory, key+binFileSuffix),
		true
}

func (p *Proxy) readDiskCache(host string) (lookupResult, bool) {
	metaPath, binPath, ok := p.cachePaths(host)
	if !ok {
		return lookupResult{}, false
	}
	p.cacheMu.RLock()
	defer p.cacheMu.RUnlock()

	metaBytes, err := readRegularFileBounded(metaPath, maxMetaFileBytes)
	if err != nil {
		return lookupResult{}, false
	}
	var meta cacheMeta
	if err := json.Unmarshal(metaBytes, &meta); err != nil {
		return lookupResult{}, false
	}
	if meta.Host != host || !p.now().Before(meta.ExpiresAt) {
		return lookupResult{}, false
	}
	if !meta.Positive {
		return lookupResult{
			found:       true,
			positive:    false,
			status:      "negative_cached",
			cacheHeader: "hit",
		}, true
	}
	binBytes, err := readRegularFileBounded(binPath, p.maxIconBytes)
	if err != nil || len(binBytes) == 0 {
		return lookupResult{}, false
	}
	sniffedCT, valid := SniffSafeRasterImage(binBytes, meta.ContentType, p.maxIconBytes)
	if !valid {
		return lookupResult{}, false
	}
	return lookupResult{
		found:       true,
		positive:    true,
		data:        binBytes,
		contentType: sniffedCT,
		status:      "hit",
		cacheHeader: "hit",
	}, true
}

func (p *Proxy) writePositiveCache(host, contentType string, data []byte) {
	metaPath, binPath, ok := p.cachePaths(host)
	if !ok {
		return
	}
	p.cacheMu.Lock()
	defer p.cacheMu.Unlock()

	tmpDir, err := p.ensureCacheDirsLocked()
	if err != nil {
		return
	}
	if err := atomicWriteFile(tmpDir, binPath, data); err != nil {
		return
	}
	now := p.now().UTC()
	meta := cacheMeta{
		Host:        host,
		Positive:    true,
		ContentType: contentType,
		SizeBytes:   int64(len(data)),
		FetchedAt:   now,
		ExpiresAt:   now.Add(p.positiveTTL),
	}
	rawMeta, err := json.Marshal(meta)
	if err != nil {
		_ = os.Remove(binPath)
		return
	}
	if err := atomicWriteFile(tmpDir, metaPath, rawMeta); err != nil {
		_ = os.Remove(binPath)
		return
	}
	p.pruneCacheLocked(now)
}

func (p *Proxy) writeNegativeCache(host, reason string) {
	metaPath, binPath, ok := p.cachePaths(host)
	if !ok {
		return
	}
	p.cacheMu.Lock()
	defer p.cacheMu.Unlock()

	tmpDir, err := p.ensureCacheDirsLocked()
	if err != nil {
		return
	}
	_ = os.Remove(binPath)
	now := p.now().UTC()
	meta := cacheMeta{
		Host:      host,
		Positive:  false,
		Reason:    reason,
		FetchedAt: now,
		ExpiresAt: now.Add(p.negativeTTL),
	}
	rawMeta, err := json.Marshal(meta)
	if err != nil {
		return
	}
	if err := atomicWriteFile(tmpDir, metaPath, rawMeta); err != nil {
		return
	}
	p.pruneCacheLocked(now)
}

func (p *Proxy) ensureCacheDirsLocked() (string, error) {
	if err := ensureSafeDir(p.cacheDirectory); err != nil {
		return "", err
	}
	tmpDir := filepath.Join(p.cacheDirectory, tempSubdirName)
	if err := ensureSafeDir(tmpDir); err != nil {
		return "", err
	}
	return tmpDir, nil
}

type cachedEntryRecord struct {
	key       string
	metaPath  string
	binPath   string
	fetchedAt time.Time
	totalSize int64
}

func (p *Proxy) pruneCacheLocked(now time.Time) {
	entries, err := os.ReadDir(p.cacheDirectory)
	if err != nil {
		return
	}
	active := make([]cachedEntryRecord, 0, len(entries))
	var totalBytes int64

	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, metaFileSuffix) {
			continue
		}
		key := strings.TrimSuffix(name, metaFileSuffix)
		metaPath := filepath.Join(p.cacheDirectory, name)
		binPath := filepath.Join(p.cacheDirectory, key+binFileSuffix)

		metaBytes, readErr := readRegularFileBounded(metaPath, maxMetaFileBytes)
		if readErr != nil {
			_ = os.Remove(metaPath)
			_ = os.Remove(binPath)
			continue
		}
		var meta cacheMeta
		if json.Unmarshal(metaBytes, &meta) != nil || !now.Before(meta.ExpiresAt) {
			_ = os.Remove(metaPath)
			_ = os.Remove(binPath)
			continue
		}

		entrySize := int64(len(metaBytes))
		if binInfo, statErr := os.Lstat(binPath); statErr == nil && binInfo.Mode().IsRegular() {
			entrySize += binInfo.Size()
		}
		totalBytes += entrySize
		active = append(active, cachedEntryRecord{
			key:       key,
			metaPath:  metaPath,
			binPath:   binPath,
			fetchedAt: meta.FetchedAt,
			totalSize: entrySize,
		})
	}

	if len(active) <= p.maxEntries && totalBytes <= p.maxCacheBytes {
		return
	}

	sort.Slice(active, func(i, j int) bool {
		if !active[i].fetchedAt.Equal(active[j].fetchedAt) {
			return active[i].fetchedAt.Before(active[j].fetchedAt)
		}
		return active[i].key < active[j].key
	})

	remaining := len(active)
	for _, item := range active {
		if remaining <= p.maxEntries && totalBytes <= p.maxCacheBytes {
			break
		}
		_ = os.Remove(item.metaPath)
		_ = os.Remove(item.binPath)
		remaining--
		totalBytes -= item.totalSize
	}
}

func readRegularFileBounded(filePath string, maxBytes int64) ([]byte, error) {
	info, err := os.Lstat(filePath)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxBytes {
		return nil, os.ErrInvalid
	}
	data, err := os.ReadFile(filePath)
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, os.ErrInvalid
	}
	return data, nil
}

func atomicWriteFile(tmpDir, targetPath string, content []byte) error {
	if info, err := os.Lstat(targetPath); err == nil && info.Mode()&os.ModeSymlink != 0 {
		return errors.New("refusing to overwrite symlinked favicon cache target")
	}
	tmp, err := os.CreateTemp(tmpDir, "fav-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
	}
	if err := tmp.Chmod(0o600); err != nil && runtime.GOOS != "windows" {
		cleanup()
		return err
	}
	if _, err := tmp.Write(content); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, targetPath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

func ensureSafeDir(dir string) error {
	if info, err := os.Lstat(dir); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return formatCacheError("favicon cache directory is a symlink or non-directory", fmt.Errorf("%q", dir))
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

func isTruthy(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	return trimmed == "1" || strings.EqualFold(trimmed, "true") || strings.EqualFold(trimmed, "yes") || strings.EqualFold(trimmed, "on")
}

func writeJSONError(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":         false,
		"code":       code,
		"error_code": code,
		"message":    message,
	})
}
