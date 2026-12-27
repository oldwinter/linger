package atlasvideos

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

// CodeRedirectLimitExceeded is the structured error code returned when an
// upstream media host exceeds the maximum permitted same-origin redirects.
const CodeRedirectLimitExceeded = "atlas_video_redirect_limit_exceeded"

var errAtlasRedirectLimitExceeded = errors.New("atlas videos upstream exceeded redirect limit")

func validateManifestHardening(m *Manifest) error {
	if strings.TrimSpace(m.DefaultBaseURL) != "" {
		if _, _, err := parseConfiguredBaseURL(m.DefaultBaseURL); err != nil {
			return fmt.Errorf("invalid defaultBaseUrl %q: %w", m.DefaultBaseURL, err)
		}
	}
	for _, r := range m.Releases {
		if r.SizeBytes < 0 {
			return fmt.Errorf("negative sizeBytes %d for %s", r.SizeBytes, r.Version)
		}
		if r.PosterSizeBytes < 0 {
			return fmt.Errorf("negative posterSizeBytes %d for %s", r.PosterSizeBytes, r.Version)
		}
		if math.IsNaN(r.DurationSec) || math.IsInf(r.DurationSec, 0) || r.DurationSec < 0 {
			return fmt.Errorf("invalid durationSec %v for %s", r.DurationSec, r.Version)
		}
	}
	return nil
}

func cloneManifest(m *Manifest) *Manifest {
	if m == nil {
		return nil
	}
	cloned := *m
	if m.Releases != nil {
		cloned.Releases = make([]ReleaseAsset, len(m.Releases))
		copy(cloned.Releases, m.Releases)
	}
	return &cloned
}

func validateConfiguredBaseURLHardening(parsed *url.URL) error {
	if portStr := parsed.Port(); portStr != "" {
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 {
			return errors.New("base URL port out of range")
		}
	}
	for _, p := range []string{parsed.Path, parsed.RawPath} {
		if p == "" {
			continue
		}
		if strings.Contains(p, "\\") {
			return errors.New("base URL path contains backslash")
		}
		for _, seg := range strings.Split(p, "/") {
			if seg == "." || seg == ".." {
				return errors.New("base URL path contains traversal segment")
			}
		}
	}
	return nil
}

func canonicalOriginKey(u *url.URL) (string, bool) {
	if u == nil {
		return "", false
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	if scheme != "http" && scheme != "https" {
		return "", false
	}
	host := netaddr.NormalizeHost(u.Hostname())
	if host == "" {
		return "", false
	}
	port := u.Port()
	if port == "" {
		if scheme == "https" {
			port = "443"
		} else {
			port = "80"
		}
	} else {
		p, err := strconv.Atoi(port)
		if err != nil || p < 1 || p > 65535 {
			return "", false
		}
		port = strconv.Itoa(p)
	}
	return scheme + "://" + host + ":" + port, true
}

func (g *Gateway) validateUpstreamTargetURL(req *http.Request) error {
	if req == nil || req.URL == nil || g.baseURL == nil {
		return errAtlasSSRFBlocked
	}
	target := req.URL
	if target.User != nil || target.Fragment != "" {
		return errAtlasSSRFBlocked
	}
	rawTarget := target.String()
	for i := 0; i < len(rawTarget); i++ {
		if rawTarget[i] <= 0x20 || rawTarget[i] == 0x7f {
			return errAtlasSSRFBlocked
		}
	}
	expectedOrigin, okBase := canonicalOriginKey(g.baseURL)
	targetOrigin, okTarget := canonicalOriginKey(target)
	if !okBase || !okTarget || targetOrigin != expectedOrigin {
		return errAtlasSSRFBlocked
	}
	if !g.allowLoopback {
		if strings.ToLower(target.Scheme) != "https" {
			return errAtlasSSRFBlocked
		}
		if err := netaddr.ValidatePublicHostSyntax(target.Hostname()); err != nil {
			return errAtlasSSRFBlocked
		}
	} else if !isLoopbackHost(netaddr.NormalizeHost(target.Hostname())) {
		return errAtlasSSRFBlocked
	}
	return nil
}

func (g *Gateway) checkUpstreamRedirect(req *http.Request, via []*http.Request) error {
	if g.IsAirGapped() {
		return airgap.ErrBlocked
	}
	if err := g.validateUpstreamTargetURL(req); err != nil {
		return err
	}
	if len(via) >= maxUpstreamRedirects {
		return errAtlasRedirectLimitExceeded
	}
	return nil
}

type guardedRoundTripper struct {
	gw   *Gateway
	base http.RoundTripper
}

func (rt *guardedRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if rt.gw.IsAirGapped() {
		return nil, airgap.ErrBlocked
	}
	if err := rt.gw.validateUpstreamTargetURL(req); err != nil {
		return nil, err
	}
	return rt.base.RoundTrip(req)
}

func (g *Gateway) newSafeDefaultTransport() *http.Transport {
	baseTransport, ok := http.DefaultTransport.(*http.Transport)
	var tr *http.Transport
	if ok && baseTransport != nil {
		tr = baseTransport.Clone()
	} else {
		tr = &http.Transport{
			ForceAttemptHTTP2: true,
		}
	}
	tr.Proxy = nil
	tr.Dial = nil
	tr.DialTLS = nil
	tr.DialTLSContext = nil
	tr.ResponseHeaderTimeout = defaultHeaderTimeout
	tr.MaxIdleConnsPerHost = 4
	tr.DialContext = g.dialContext()
	return tr
}

func (g *Gateway) wrapTestRoundTripper(rt http.RoundTripper) *http.Client {
	return &http.Client{
		Transport: &guardedRoundTripper{
			gw:   g,
			base: rt,
		},
		Timeout:       g.downloadTimeout,
		CheckRedirect: g.checkUpstreamRedirect,
	}
}

func (g *Gateway) wrapInjectedHTTPClient(client *http.Client) (*http.Client, error) {
	cloned := *client
	var baseRT http.RoundTripper
	switch tr := cloned.Transport.(type) {
	case nil:
		baseRT = g.newSafeDefaultTransport()
	case *http.Transport:
		if tr == nil {
			return nil, errors.New("atlas videos gateway HTTPClient.Transport must be nil or a non-nil *http.Transport")
		}
		trCopy := tr.Clone()
		trCopy.Proxy = nil
		trCopy.Dial = nil
		trCopy.DialTLS = nil
		trCopy.DialTLSContext = nil
		trCopy.DialContext = g.dialContext()
		baseRT = trCopy
	default:
		return nil, fmt.Errorf("atlas videos gateway requires nil or *http.Transport HTTPClient.Transport, got %T", tr)
	}
	cloned.Transport = &guardedRoundTripper{
		gw:   g,
		base: baseRT,
	}
	origCheck := cloned.CheckRedirect
	cloned.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if err := g.checkUpstreamRedirect(req, via); err != nil {
			return err
		}
		if origCheck != nil {
			return origCheck(req, via)
		}
		return nil
	}
	return &cloned, nil
}

func (g *Gateway) loopbackOnlyDialControl() func(string, string, syscall.RawConn) error {
	return func(_, address string, _ syscall.RawConn) error {
		if g.IsAirGapped() {
			return airgap.ErrBlocked
		}
		addrPort, err := netip.ParseAddrPort(address)
		if err != nil {
			return errAtlasSSRFBlocked
		}
		if !netaddr.IsLoopbackIP(addrPort.Addr()) {
			return errAtlasSSRFBlocked
		}
		return nil
	}
}

func (g *Gateway) airGapAwarePublicDialControl(allowedFakeIPs map[netip.Addr]struct{}) func(string, string, syscall.RawConn) error {
	base := publicOnlyDialControl(allowedFakeIPs)
	return func(network, address string, c syscall.RawConn) error {
		if g.IsAirGapped() {
			return airgap.ErrBlocked
		}
		return base(network, address, c)
	}
}

func (g *Gateway) expectedAssetIntegrity(version, objectKey string) (int64, string) {
	entry, ok := g.manifest.Lookup(version)
	if !ok {
		return 0, ""
	}
	switch objectKey {
	case entry.VideoKey:
		return entry.SizeBytes, entry.SHA256
	case entry.PosterKey:
		return entry.PosterSizeBytes, entry.PosterSHA256
	default:
		return 0, ""
	}
}

func cacheRelPath(version, objectKey string) (string, string, error) {
	if !versionPattern.MatchString(version) {
		return "", "", errors.New("invalid version")
	}
	base := path.Base(objectKey)
	if !safeKeySegment.MatchString(base) || base == "." || base == ".." {
		return "", "", errors.New("invalid object filename")
	}
	return version, version + "/" + base, nil
}

func openSafeCacheRoot(cacheDir string) (*os.Root, error) {
	if cacheDir == "" {
		return nil, errors.New("cache directory is empty")
	}
	info, err := os.Lstat(cacheDir)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return nil, errors.New("cache directory is a symlink or non-directory")
	}
	return os.OpenRoot(cacheDir)
}

func ensureRootSubdir(root *os.Root, name string) error {
	info, err := root.Lstat(name)
	if err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("cache subdirectory %q is a symlink or non-directory", name)
		}
		return nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if mkErr := root.Mkdir(name, 0o700); mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
		return mkErr
	}
	info, err = root.Lstat(name)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return fmt.Errorf("cache subdirectory %q is a symlink or non-directory", name)
	}
	return nil
}

func (g *Gateway) createTrackedRootTempFile(root *os.Root, version string) (string, *os.File, error) {
	for i := 0; i < 16; i++ {
		suffix, err := randomHexToken(12)
		if err != nil {
			return "", nil, err
		}
		relTmpPath := tempSubdirName + "/" + version + "-" + suffix + ".tmp"
		// Register before OpenFile so any concurrent orphan sweep that observes
		// this entry via ReadDir is guaranteed to see it active in a post-ReadDir
		// snapshot until after Rename or failed Remove completes.
		g.trackActiveTmpPath(relTmpPath)
		file, err := root.OpenFile(relTmpPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err == nil {
			return relTmpPath, file, nil
		}
		g.untrackActiveTmpPath(relTmpPath)
		if !errors.Is(err, os.ErrExist) {
			return "", nil, err
		}
	}
	return "", nil, errors.New("failed to allocate unique cache temp file")
}

func (g *Gateway) writeStreamToCacheRoot(
	ctx context.Context,
	version string,
	objectKey string,
	body io.Reader,
	contentLength int64,
	expectedSize int64,
	expectedSHA string,
	maxBytes int64,
) (int64, error) {
	versionDir, relFinalPath, err := cacheRelPath(version, objectKey)
	if err != nil {
		return 0, err
	}
	if err := ensureSafeDir(g.cacheDirectory); err != nil {
		return 0, err
	}
	root, err := openSafeCacheRoot(g.cacheDirectory)
	if err != nil {
		return 0, err
	}
	defer func() { _ = root.Close() }()

	if err := ensureRootSubdir(root, versionDir); err != nil {
		return 0, err
	}
	if err := ensureRootSubdir(root, tempSubdirName); err != nil {
		return 0, err
	}

	relTmpPath, tmpFile, err := g.createTrackedRootTempFile(root, version)
	if err != nil {
		return 0, err
	}
	committed := false
	defer func() {
		if tmpFile != nil {
			_ = tmpFile.Close()
			tmpFile = nil
		}
		if !committed {
			_ = root.Remove(relTmpPath)
		}
		g.untrackActiveTmpPath(relTmpPath)
	}()

	hasher := sha256.New()
	limited := io.LimitReader(body, maxBytes+1)
	written, copyErr := io.Copy(io.MultiWriter(tmpFile, hasher), limited)
	if copyErr != nil {
		if g.IsAirGapped() {
			return written, &downloadError{
				status:  http.StatusForbidden,
				code:    CodeAirGappedUncached,
				message: "Air-Gapped Mode aborted the in-flight upstream media download.",
			}
		}
		if ctx.Err() != nil {
			return written, ctx.Err()
		}
		return written, &downloadError{
			status:  http.StatusBadGateway,
			code:    CodeUpstreamFailed,
			message: "Interrupted while downloading release media.",
		}
	}
	if ctx.Err() != nil {
		if g.IsAirGapped() {
			return written, &downloadError{
				status:  http.StatusForbidden,
				code:    CodeAirGappedUncached,
				message: "Air-Gapped Mode aborted the in-flight upstream media download.",
			}
		}
		return written, ctx.Err()
	}
	if written <= 0 {
		return 0, &downloadError{
			status:  http.StatusBadGateway,
			code:    CodeUpstreamFailed,
			message: "Upstream release media body was empty.",
		}
	}
	if written > maxBytes {
		return written, &downloadError{
			status:  http.StatusBadGateway,
			code:    CodeTooLarge,
			message: "Upstream release media exceeded maximum allowed size.",
		}
	}
	if (contentLength >= 0 && written != contentLength) || (expectedSize > 0 && written != expectedSize) {
		return written, &downloadError{
			status:  http.StatusBadGateway,
			code:    CodeIntegrityMismatch,
			message: "Downloaded release media size did not match expected length.",
		}
	}

	actualSHA := hex.EncodeToString(hasher.Sum(nil))
	if expectedSHA != "" && subtle.ConstantTimeCompare([]byte(actualSHA), []byte(expectedSHA)) != 1 {
		return written, &downloadError{
			status:  http.StatusBadGateway,
			code:    CodeIntegrityMismatch,
			message: "Downloaded release media failed SHA-256 verification.",
		}
	}

	if err := tmpFile.Chmod(0o600); err != nil && runtime.GOOS != "windows" {
		return written, err
	}
	if err := tmpFile.Sync(); err != nil {
		return written, err
	}
	f := tmpFile
	tmpFile = nil
	if err := f.Close(); err != nil {
		return written, err
	}
	if dirInfo, lstatErr := root.Lstat(versionDir); lstatErr != nil || dirInfo.Mode()&os.ModeSymlink != 0 || !dirInfo.IsDir() {
		return written, errors.New("refusing to commit into symlinked cache version directory")
	}
	if info, lstatErr := root.Lstat(relFinalPath); lstatErr == nil && info.Mode()&os.ModeSymlink != 0 {
		return written, errors.New("refusing to overwrite symlinked cache target")
	}
	if err := root.Rename(relTmpPath, relFinalPath); err != nil {
		return written, err
	}
	committed = true
	return written, nil
}

func verifyOpenedFileIntegrity(file *os.File, expectedSize int64, expectedSHA string) (os.FileInfo, bool) {
	stat, err := file.Stat()
	if err != nil || !stat.Mode().IsRegular() || stat.Size() <= 0 {
		return nil, false
	}
	if expectedSize > 0 && stat.Size() != expectedSize {
		return nil, false
	}
	if expectedSHA != "" {
		if _, err := file.Seek(0, io.SeekStart); err != nil {
			return nil, false
		}
		h := sha256.New()
		if _, err := io.Copy(h, file); err != nil {
			return nil, false
		}
		actualSHA := hex.EncodeToString(h.Sum(nil))
		if subtle.ConstantTimeCompare([]byte(actualSHA), []byte(expectedSHA)) != 1 {
			return nil, false
		}
		if _, err := file.Seek(0, io.SeekStart); err != nil {
			return nil, false
		}
	}
	return stat, true
}

func (g *Gateway) validatedCachedFileSize(version, objectKey string) (int64, bool) {
	versionDir, relPath, err := cacheRelPath(version, objectKey)
	if err != nil {
		return 0, false
	}
	root, err := openSafeCacheRoot(g.cacheDirectory)
	if err != nil {
		return 0, false
	}
	defer func() { _ = root.Close() }()

	dirInfo, err := root.Lstat(versionDir)
	if err != nil || dirInfo.Mode()&os.ModeSymlink != 0 || !dirInfo.IsDir() {
		return 0, false
	}
	fileInfo, err := root.Lstat(relPath)
	if err != nil || fileInfo.Mode()&os.ModeSymlink != 0 || !fileInfo.Mode().IsRegular() || fileInfo.Size() <= 0 {
		return 0, false
	}
	expectedSize, expectedSHA := g.expectedAssetIntegrity(version, objectKey)
	if expectedSize > 0 && fileInfo.Size() != expectedSize {
		return 0, false
	}
	if expectedSHA == "" {
		return fileInfo.Size(), true
	}
	file, err := root.Open(relPath)
	if err != nil {
		return 0, false
	}
	defer func() { _ = file.Close() }()

	stat, ok := verifyOpenedFileIntegrity(file, expectedSize, expectedSHA)
	if !ok {
		return 0, false
	}
	return stat.Size(), true
}

func (g *Gateway) openValidatedCachedFile(version, objectKey string) (*os.File, os.FileInfo, bool) {
	versionDir, relPath, err := cacheRelPath(version, objectKey)
	if err != nil {
		return nil, nil, false
	}
	root, err := openSafeCacheRoot(g.cacheDirectory)
	if err != nil {
		return nil, nil, false
	}
	defer func() { _ = root.Close() }()

	dirInfo, err := root.Lstat(versionDir)
	if err != nil || dirInfo.Mode()&os.ModeSymlink != 0 || !dirInfo.IsDir() {
		return nil, nil, false
	}
	fileInfo, err := root.Lstat(relPath)
	if err != nil || fileInfo.Mode()&os.ModeSymlink != 0 || !fileInfo.Mode().IsRegular() {
		return nil, nil, false
	}
	if fileInfo.Size() <= 0 {
		_ = root.Remove(relPath)
		return nil, nil, false
	}
	expectedSize, expectedSHA := g.expectedAssetIntegrity(version, objectKey)
	file, err := root.Open(relPath)
	if err != nil {
		return nil, nil, false
	}
	stat, ok := verifyOpenedFileIntegrity(file, expectedSize, expectedSHA)
	if !ok {
		_ = file.Close()
		_ = root.Remove(relPath)
		return nil, nil, false
	}
	return file, stat, true
}

func (g *Gateway) removeCachedFileSafely(version, objectKey string) (int64, bool) {
	versionDir, relPath, err := cacheRelPath(version, objectKey)
	if err != nil {
		return 0, false
	}
	root, err := openSafeCacheRoot(g.cacheDirectory)
	if err != nil {
		return 0, false
	}
	defer func() { _ = root.Close() }()

	dirInfo, err := root.Lstat(versionDir)
	if err != nil || dirInfo.Mode()&os.ModeSymlink != 0 || !dirInfo.IsDir() {
		return 0, false
	}
	info, err := root.Lstat(relPath)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return 0, false
	}
	if err := root.Remove(relPath); err != nil {
		return 0, false
	}
	return info.Size(), true
}

func (g *Gateway) sweepOrphanedTempFiles() {
	root, err := openSafeCacheRoot(g.cacheDirectory)
	if err != nil {
		return
	}
	defer func() { _ = root.Close() }()

	tmpInfo, err := root.Lstat(tempSubdirName)
	if err != nil || tmpInfo.Mode()&os.ModeSymlink != 0 || !tmpInfo.IsDir() {
		return
	}
	tmpDirFile, err := root.Open(tempSubdirName)
	if err != nil {
		return
	}
	entries, err := tmpDirFile.ReadDir(-1)
	_ = tmpDirFile.Close()
	if err != nil {
		return
	}
	// Snapshot activeTmpPaths strictly AFTER ReadDir: createTrackedRootTempFile
	// registers random temp paths before OpenFile and only unregisters after
	// Rename/Remove, so any live temp file visible in entries is guaranteed to
	// appear in active.
	g.mu.Lock()
	active := make(map[string]struct{}, len(g.activeTmpPaths))
	for p := range g.activeTmpPaths {
		active[p] = struct{}{}
	}
	g.mu.Unlock()

	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasSuffix(name, ".tmp") {
			continue
		}
		rel := tempSubdirName + "/" + name
		if _, inUse := active[rel]; inUse {
			continue
		}
		info, statErr := root.Lstat(rel)
		if statErr != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			continue
		}
		_ = root.Remove(rel)
	}
}

func (g *Gateway) trackActiveTmpPath(relTmpPath string) {
	g.mu.Lock()
	if g.activeTmpPaths == nil {
		g.activeTmpPaths = make(map[string]struct{})
	}
	g.activeTmpPaths[relTmpPath] = struct{}{}
	g.mu.Unlock()
}

func (g *Gateway) untrackActiveTmpPath(relTmpPath string) {
	g.mu.Lock()
	delete(g.activeTmpPaths, relTmpPath)
	g.mu.Unlock()
}

func validateUpstreamContentType(rawCT string, kind AssetKind) error {
	trimmed := strings.TrimSpace(rawCT)
	if trimmed == "" {
		return nil
	}
	mediaType, _, err := mime.ParseMediaType(trimmed)
	if err != nil {
		return fmt.Errorf("invalid upstream content-type %q", rawCT)
	}
	mediaType = strings.ToLower(strings.TrimSpace(mediaType))
	switch mediaType {
	case "text/html",
		"application/xhtml+xml",
		"application/xml",
		"text/xml",
		"application/json",
		"application/problem+json",
		"text/javascript",
		"application/javascript",
		"text/css":
		return fmt.Errorf("disallowed upstream content-type %q", mediaType)
	}
	switch kind {
	case AssetVideo:
		if strings.HasPrefix(mediaType, "image/") || strings.HasPrefix(mediaType, "audio/") {
			return fmt.Errorf("unexpected content-type %q for video asset", mediaType)
		}
	case AssetPoster:
		if strings.HasPrefix(mediaType, "video/") || strings.HasPrefix(mediaType, "audio/") {
			return fmt.Errorf("unexpected content-type %q for poster asset", mediaType)
		}
	}
	return nil
}

func (g *Gateway) newDownloadContext(parent context.Context) (context.Context, func()) {
	if parent == nil {
		parent = context.Background()
	}
	ctx, cancel := context.WithTimeout(parent, g.downloadTimeout)
	g.mu.Lock()
	if g.closed || g.IsAirGapped() {
		g.mu.Unlock()
		cancel()
		return ctx, func() {}
	}
	if g.activeDownloads == nil {
		g.activeDownloads = make(map[uint64]context.CancelFunc)
	}
	g.nextDownloadID++
	id := g.nextDownloadID
	g.activeDownloads[id] = cancel
	g.mu.Unlock()

	release := func() {
		cancel()
		g.mu.Lock()
		delete(g.activeDownloads, id)
		g.mu.Unlock()
	}
	return ctx, release
}

func (g *Gateway) cancelActiveDownloads() {
	g.mu.Lock()
	cancels := make([]context.CancelFunc, 0, len(g.activeDownloads))
	for _, cancel := range g.activeDownloads {
		cancels = append(cancels, cancel)
	}
	g.mu.Unlock()
	for _, cancel := range cancels {
		cancel()
	}
}

func (g *flightGroup) doContext(ctx context.Context, key string, fn func(downloadCtx context.Context) (string, error)) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	g.mu.Lock()
	if g.calls == nil {
		g.calls = make(map[string]*flightCall)
	}
	call, ok := g.calls[key]
	if ok {
		call.waiters++
		g.mu.Unlock()
	} else {
		sharedCtx, cancel := context.WithCancel(context.Background())
		call = &flightCall{
			done:    make(chan struct{}),
			cancel:  cancel,
			waiters: 1,
		}
		g.calls[key] = call
		g.mu.Unlock()

		go func() {
			defer func() {
				if r := recover(); r != nil {
					call.err = fmt.Errorf("singleflight panic: %v", r)
				}
				cancel()
				g.mu.Lock()
				if g.calls[key] == call {
					delete(g.calls, key)
				}
				g.mu.Unlock()
				close(call.done)
			}()
			call.path, call.err = fn(sharedCtx)
		}()
	}

	select {
	case <-call.done:
		g.mu.Lock()
		call.waiters--
		g.mu.Unlock()
		return call.path, call.err
	case <-ctx.Done():
		g.mu.Lock()
		call.waiters--
		if call.waiters == 0 {
			if g.calls[key] == call {
				delete(g.calls, key)
			}
			call.cancel()
		}
		g.mu.Unlock()
		return "", ctx.Err()
	}
}

type byteRangeDisposition int

const (
	rangeServeFull byteRangeDisposition = iota
	rangeServeSingle
	rangeUnsatisfiable
)

func evaluateByteRangeHeader(rawHeader string, size int64) (byteRangeDisposition, string) {
	trimmed := strings.TrimSpace(rawHeader)
	if trimmed == "" {
		return rangeServeFull, ""
	}
	// RFC 9110 §14.1.2: ranges-specifier = range-unit "=" range-set with no
	// whitespace between range-unit and "=". Any header that does not begin
	// with exact "bytes=" is treated as an unsupported range unit and degrades
	// to a full 200 OK representation.
	if !strings.HasPrefix(trimmed, "bytes=") {
		return rangeServeFull, ""
	}
	specList := strings.TrimSpace(strings.TrimPrefix(trimmed, "bytes="))
	if specList == "" {
		return rangeUnsatisfiable, ""
	}
	parts := strings.Split(specList, ",")
	if len(parts) > 1 {
		// Multi-range degrades cleanly to 200 OK (RFC 9110 §14.2) to avoid
		// multipart/byteranges amplification.
		return rangeServeFull, ""
	}
	canonicalSpec, ok := parseStrictSingleByteRange(parts[0], size)
	if !ok {
		return rangeUnsatisfiable, ""
	}
	return rangeServeSingle, "bytes=" + canonicalSpec
}

func parseStrictSingleByteRange(raw string, size int64) (string, bool) {
	spec := strings.TrimSpace(raw)
	if spec == "" {
		return "", false
	}
	dash := strings.IndexByte(spec, '-')
	if dash < 0 || strings.Contains(spec[dash+1:], "-") {
		return "", false
	}
	// No whitespace allowed around '-' in RFC 9110 int-range / suffix-range.
	startStr := spec[:dash]
	endStr := spec[dash+1:]
	if startStr == "" && endStr == "" {
		return "", false
	}
	if startStr == "" {
		// Suffix range: bytes=-N
		if !isASCIIDigits(endStr) {
			return "", false
		}
		suffix, err := strconv.ParseInt(endStr, 10, 64)
		if err != nil || suffix <= 0 || size <= 0 {
			return "", false
		}
		return "-" + endStr, true
	}
	if !isASCIIDigits(startStr) {
		return "", false
	}
	start, err := strconv.ParseInt(startStr, 10, 64)
	if err != nil || start < 0 || start >= size {
		return "", false
	}
	if endStr == "" {
		// Open-ended range: bytes=start-
		return startStr + "-", true
	}
	if !isASCIIDigits(endStr) {
		return "", false
	}
	end, err := strconv.ParseInt(endStr, 10, 64)
	if err != nil || end < start {
		return "", false
	}
	return startStr + "-" + endStr, true
}

func isASCIIDigits(s string) bool {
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

func serveValidatedContent(
	w http.ResponseWriter,
	r *http.Request,
	name string,
	modTime time.Time,
	size int64,
	content io.ReadSeeker,
	contentType string,
	cacheState string,
) {
	disposition, canonicalRange := evaluateByteRangeHeader(r.Header.Get("Range"), size)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Atlas-Video-Cache", cacheState)
	w.Header().Set("Accept-Ranges", "bytes")

	if disposition == rangeUnsatisfiable {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", size))
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
		if r.Method != http.MethodHead {
			_, _ = io.WriteString(w, "invalid or unsatisfiable byte range\n")
		}
		return
	}

	reqToServe := r
	if disposition == rangeServeFull && r.Header.Get("Range") != "" {
		cloned := r.Clone(r.Context())
		cloned.Header.Del("Range")
		reqToServe = cloned
	} else if disposition == rangeServeSingle && canonicalRange != r.Header.Get("Range") {
		cloned := r.Clone(r.Context())
		cloned.Header.Set("Range", canonicalRange)
		reqToServe = cloned
	}

	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	http.ServeContent(w, reqToServe, name, modTime, content)
}

func newLoopbackDialer(g *Gateway) *net.Dialer {
	return &net.Dialer{
		Timeout: defaultDialTimeout,
		Control: g.loopbackOnlyDialControl(),
	}
}
