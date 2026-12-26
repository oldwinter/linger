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
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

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

func (g *Gateway) checkUpstreamRedirect(req *http.Request, via []*http.Request) error {
	if len(via) >= maxUpstreamRedirects {
		return errors.New("too many redirects")
	}
	if g.IsAirGapped() {
		return airgap.ErrBlocked
	}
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

func (g *Gateway) wrapInjectedHTTPClient(client *http.Client) *http.Client {
	cloned := *client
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
	return &cloned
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
	tmpDirPath := filepath.Join(g.cacheDirectory, tempSubdirName)
	entries, err := os.ReadDir(tmpDirPath)
	if err != nil {
		return
	}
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
		fullPath := filepath.Join(tmpDirPath, name)
		if _, inUse := active[fullPath]; inUse {
			continue
		}
		rel := tempSubdirName + "/" + name
		info, statErr := root.Lstat(rel)
		if statErr != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			continue
		}
		_ = root.Remove(rel)
	}
}

func (g *Gateway) trackActiveTmpPath(tmpPath string) {
	g.mu.Lock()
	if g.activeTmpPaths == nil {
		g.activeTmpPaths = make(map[string]struct{})
	}
	g.activeTmpPaths[tmpPath] = struct{}{}
	g.mu.Unlock()
}

func (g *Gateway) untrackActiveTmpPath(tmpPath string) {
	g.mu.Lock()
	delete(g.activeTmpPaths, tmpPath)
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

func (g *Gateway) newDownloadContext() (context.Context, func()) {
	ctx, cancel := context.WithTimeout(context.Background(), g.downloadTimeout)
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

func (g *flightGroup) doContext(ctx context.Context, key string, fn func() (string, error)) (string, error) {
	g.mu.Lock()
	if g.calls == nil {
		g.calls = make(map[string]*flightCall)
	}
	if existing, ok := g.calls[key]; ok {
		g.mu.Unlock()
		select {
		case <-existing.done:
			return existing.path, existing.err
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
	call := &flightCall{done: make(chan struct{})}
	g.calls[key] = call
	g.mu.Unlock()

	go func() {
		defer func() {
			if r := recover(); r != nil {
				call.err = fmt.Errorf("singleflight panic: %v", r)
			}
			close(call.done)
			g.mu.Lock()
			delete(g.calls, key)
			g.mu.Unlock()
		}()
		call.path, call.err = fn()
	}()

	select {
	case <-call.done:
		return call.path, call.err
	case <-ctx.Done():
		return "", ctx.Err()
	}
}

type byteRangeDisposition int

const (
	rangeServeFull byteRangeDisposition = iota
	rangeServeSingle
	rangeUnsatisfiable
)

func evaluateByteRangeHeader(rawHeader string, size int64) byteRangeDisposition {
	trimmed := strings.TrimSpace(rawHeader)
	if trimmed == "" {
		return rangeServeFull
	}
	eqIdx := strings.IndexByte(trimmed, '=')
	if eqIdx <= 0 {
		return rangeUnsatisfiable
	}
	unit := strings.ToLower(strings.TrimSpace(trimmed[:eqIdx]))
	if unit != "bytes" {
		// RFC 9110 §14.1.2: unrecognized range units are ignored and full 200 OK served.
		return rangeServeFull
	}
	specList := strings.TrimSpace(trimmed[eqIdx+1:])
	if specList == "" {
		return rangeUnsatisfiable
	}
	parts := strings.Split(specList, ",")
	if len(parts) == 1 {
		if parseStrictByteRangeSpec(parts[0], size) {
			return rangeServeSingle
		}
		return rangeUnsatisfiable
	}
	// Multi-range: reject malformed specs with 416; degrade valid multi-range to
	// 200 OK (RFC 9110 §14.2) to avoid multipart/byteranges amplification.
	anySatisfiable := false
	for _, part := range parts {
		validSyntax, satisfiable := classifyByteRangeSpec(part, size)
		if !validSyntax {
			return rangeUnsatisfiable
		}
		if satisfiable {
			anySatisfiable = true
		}
	}
	if !anySatisfiable {
		return rangeUnsatisfiable
	}
	return rangeServeFull
}

func parseStrictByteRangeSpec(raw string, size int64) bool {
	validSyntax, satisfiable := classifyByteRangeSpec(raw, size)
	return validSyntax && satisfiable
}

func classifyByteRangeSpec(raw string, size int64) (validSyntax bool, satisfiable bool) {
	spec := strings.TrimSpace(raw)
	if spec == "" {
		return false, false
	}
	dash := strings.IndexByte(spec, '-')
	if dash < 0 || strings.Contains(spec[dash+1:], "-") {
		return false, false
	}
	startStr := strings.TrimSpace(spec[:dash])
	endStr := strings.TrimSpace(spec[dash+1:])
	if startStr == "" && endStr == "" {
		return false, false
	}
	if startStr == "" {
		// Suffix range: bytes=-N
		if !isASCIIDigits(endStr) {
			return false, false
		}
		suffix, err := strconv.ParseInt(endStr, 10, 64)
		if err != nil {
			return false, false
		}
		return true, suffix > 0 && size > 0
	}
	if !isASCIIDigits(startStr) {
		return false, false
	}
	start, err := strconv.ParseInt(startStr, 10, 64)
	if err != nil || start < 0 {
		return false, false
	}
	if endStr == "" {
		// Open-ended range: bytes=start-
		return true, start < size
	}
	if !isASCIIDigits(endStr) {
		return false, false
	}
	end, err := strconv.ParseInt(endStr, 10, 64)
	if err != nil || end < start {
		return false, false
	}
	return true, start < size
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
	disposition := evaluateByteRangeHeader(r.Header.Get("Range"), size)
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
