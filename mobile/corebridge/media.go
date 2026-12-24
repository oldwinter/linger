package corebridge

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/oldwinter/linger/mobile/internal/api"
)

const maxMediaFetchBytes = 16 * 1024 * 1024

// MediaFetchResult describes a downloaded authenticated asset stored in cacheDir.
type MediaFetchResult struct {
	Path   string `json:"path"`
	Mime   string `json:"mime"`
	Bytes  int64  `json:"bytes"`
	Cached bool   `json:"cached"`
}

type mediaKeyLock struct {
	mu   sync.Mutex
	refs int
}

type mediaCache struct {
	dir     string
	clearMu sync.RWMutex
	gen     uint64

	mu sync.Mutex
	// locks serializes writes per cache key and reclaims idle entries when refs reaches 0.
	locks map[string]*mediaKeyLock
}

func newMediaCache(cacheDir string) *mediaCache {
	base := strings.TrimSpace(cacheDir)
	if base == "" {
		base = filepath.Join(os.TempDir(), "lingerx-corebridge")
	}
	return &mediaCache{
		dir:   filepath.Join(base, "media"),
		locks: map[string]*mediaKeyLock{},
	}
}

func (m *mediaCache) acquireKeyLock(key string) func() {
	m.mu.Lock()
	entry, ok := m.locks[key]
	if !ok {
		entry = &mediaKeyLock{}
		m.locks[key] = entry
	}
	entry.refs++
	m.mu.Unlock()

	entry.mu.Lock()
	return func() {
		entry.mu.Unlock()
		m.mu.Lock()
		entry.refs--
		if entry.refs <= 0 && m.locks[key] == entry {
			delete(m.locks, key)
		}
		m.mu.Unlock()
	}
}

func (m *mediaCache) lockCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.locks)
}

func (m *mediaCache) clear() error {
	m.clearMu.Lock()
	defer m.clearMu.Unlock()
	m.gen++
	return os.RemoveAll(m.dir)
}

func (m *mediaCache) fetch(ctx context.Context, client *http.Client, baseEndpoint, rawURL string, forceRefresh bool) (MediaFetchResult, error) {
	resolved, baseURL, err := resolveMediaURL(baseEndpoint, rawURL)
	if err != nil {
		return MediaFetchResult{}, err
	}
	sum := sha256.Sum256([]byte(resolved))
	key := hex.EncodeToString(sum[:])

	unlock := m.acquireKeyLock(key)
	defer unlock()

	metaDir := filepath.Join(m.dir, "meta")
	metaPath := filepath.Join(metaDir, key+".meta")

	m.clearMu.RLock()
	startGen := m.gen
	var prevPath string
	if existing, ok := m.findCachedLocked(key, metaPath); ok {
		if !forceRefresh || client == nil {
			m.clearMu.RUnlock()
			return existing, nil
		}
		prevPath = existing.Path
	}
	m.clearMu.RUnlock()

	// With a trusted offline binding only local cache hits are available.
	if client == nil {
		return MediaFetchResult{}, errors.New("corebridge: media not available offline")
	}
	fetchClient := *client
	origRedirect := client.CheckRedirect
	fetchClient.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if !sameMediaOrigin(baseURL, req.URL) {
			return errors.New("corebridge: media redirect crosses active host origin")
		}
		if origRedirect != nil {
			return origRedirect(req, via)
		}
		if len(via) >= 10 {
			return errors.New("stopped after 10 redirects")
		}
		return nil
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, resolved, nil)
	if err != nil {
		return MediaFetchResult{}, err
	}
	resp, err := fetchClient.Do(req)
	if err != nil {
		return MediaFetchResult{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return MediaFetchResult{}, fmt.Errorf("corebridge: media fetch HTTP %d", resp.StatusCode)
	}

	contentType := strings.TrimSpace(resp.Header.Get("Content-Type"))
	if mediaType, _, pErr := mime.ParseMediaType(contentType); pErr == nil && mediaType != "" {
		contentType = mediaType
	}
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	ext := mediaExtension(contentType, resolved)
	dstPath := filepath.Join(m.dir, key+ext)

	m.clearMu.RLock()
	if ctx.Err() != nil || m.gen != startGen {
		m.clearMu.RUnlock()
		return MediaFetchResult{}, errors.New("corebridge: media cache cleared during fetch")
	}
	if err := os.MkdirAll(m.dir, 0o700); err != nil {
		m.clearMu.RUnlock()
		return MediaFetchResult{}, fmt.Errorf("corebridge: create media cache dir: %w", err)
	}
	tmpFile, err := os.CreateTemp(m.dir, ".tmp-"+key+"-*")
	m.clearMu.RUnlock()
	if err != nil {
		return MediaFetchResult{}, err
	}
	tmpPath := tmpFile.Name()
	_ = tmpFile.Chmod(0o600)

	written, copyErr := io.Copy(tmpFile, io.LimitReader(resp.Body, maxMediaFetchBytes+1))
	closeErr := tmpFile.Close()
	if copyErr != nil {
		_ = os.Remove(tmpPath)
		return MediaFetchResult{}, copyErr
	}
	if closeErr != nil {
		_ = os.Remove(tmpPath)
		return MediaFetchResult{}, closeErr
	}
	if written > maxMediaFetchBytes {
		_ = os.Remove(tmpPath)
		return MediaFetchResult{}, fmt.Errorf("corebridge: media asset exceeds %d bytes", maxMediaFetchBytes)
	}

	m.clearMu.RLock()
	defer m.clearMu.RUnlock()
	if ctx.Err() != nil || m.gen != startGen {
		_ = os.Remove(tmpPath)
		return MediaFetchResult{}, errors.New("corebridge: media cache cleared during fetch")
	}
	if err := os.MkdirAll(metaDir, 0o700); err != nil {
		_ = os.Remove(tmpPath)
		return MediaFetchResult{}, fmt.Errorf("corebridge: create media meta dir: %w", err)
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		_ = os.Remove(tmpPath)
		return MediaFetchResult{}, err
	}
	if prevPath != "" && prevPath != dstPath {
		_ = os.Remove(prevPath)
	}
	metaTmp := metaPath + ".tmp"
	if wErr := os.WriteFile(metaTmp, []byte(contentType+"\n"+ext), 0o600); wErr == nil {
		_ = os.Rename(metaTmp, metaPath)
	}
	return MediaFetchResult{
		Path:   dstPath,
		Mime:   contentType,
		Bytes:  written,
		Cached: false,
	}, nil
}

func (m *mediaCache) findCachedLocked(key, metaPath string) (MediaFetchResult, bool) {
	rawMeta, err := os.ReadFile(metaPath)
	if err != nil {
		return MediaFetchResult{}, false
	}
	lines := strings.SplitN(strings.TrimSpace(string(rawMeta)), "\n", 2)
	if len(lines) != 2 {
		return MediaFetchResult{}, false
	}
	contentType := strings.TrimSpace(lines[0])
	ext := strings.TrimSpace(lines[1])
	if !isSafeMediaExt(ext) {
		return MediaFetchResult{}, false
	}
	dstPath := filepath.Join(m.dir, key+ext)
	if filepath.Dir(dstPath) != filepath.Clean(m.dir) {
		return MediaFetchResult{}, false
	}
	fi, err := os.Stat(dstPath)
	if err != nil || fi.IsDir() {
		return MediaFetchResult{}, false
	}
	return MediaFetchResult{
		Path:   dstPath,
		Mime:   contentType,
		Bytes:  fi.Size(),
		Cached: true,
	}, true
}

func resolveMediaURL(baseEndpoint, rawURL string) (string, *url.URL, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return "", nil, errors.New("corebridge: media url is required")
	}
	baseStr := strings.TrimRight(strings.TrimSpace(baseEndpoint), "/")
	if baseStr == "" {
		return "", nil, errors.New("corebridge: media fetch requires an active host endpoint")
	}
	base, bErr := url.Parse(baseStr + "/")
	if bErr != nil || !base.IsAbs() || base.Hostname() == "" {
		return "", nil, errors.New("corebridge: invalid active host endpoint")
	}
	if base.User != nil {
		return "", nil, errors.New("corebridge: active host endpoint must not contain userinfo")
	}
	baseScheme := strings.ToLower(base.Scheme)
	if baseScheme != "http" && baseScheme != "https" {
		return "", nil, fmt.Errorf("corebridge: unsupported active host scheme %q", base.Scheme)
	}

	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", nil, fmt.Errorf("corebridge: invalid media url: %w", err)
	}
	if parsed.User != nil {
		return "", nil, errors.New("corebridge: media url must not contain userinfo")
	}
	if !parsed.IsAbs() {
		parsed = base.ResolveReference(parsed)
	}
	if parsed.User != nil {
		return "", nil, errors.New("corebridge: media url must not contain userinfo")
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", nil, fmt.Errorf("corebridge: unsupported media url scheme %q", parsed.Scheme)
	}
	if !sameMediaOrigin(base, parsed) {
		return "", nil, fmt.Errorf("corebridge: media url %q does not match active host origin", parsed.Host)
	}
	return parsed.String(), base, nil
}

func sameMediaOrigin(a, b *url.URL) bool {
	if a == nil || b == nil || a.User != nil || b.User != nil {
		return false
	}
	sa := strings.ToLower(a.Scheme)
	sb := strings.ToLower(b.Scheme)
	if sa != sb || (sa != "http" && sa != "https") {
		return false
	}
	return strings.EqualFold(a.Hostname(), b.Hostname()) && canonicalURLPort(a) == canonicalURLPort(b)
}

func canonicalURLPort(u *url.URL) string {
	if p := u.Port(); p != "" {
		return p
	}
	if strings.EqualFold(u.Scheme, "https") {
		return "443"
	}
	return "80"
}

func isSafeMediaExt(ext string) bool {
	if len(ext) < 2 || len(ext) > 8 || ext[0] != '.' || ext == ".tmp" || ext == ".meta" {
		return false
	}
	for i := 1; i < len(ext); i++ {
		c := ext[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) {
			return false
		}
	}
	return true
}

func mediaExtension(contentType, rawURL string) string {
	switch contentType {
	case "image/webp":
		return ".webp"
	case "image/png":
		return ".png"
	case "image/jpeg":
		return ".jpg"
	case "image/gif":
		return ".gif"
	case "image/svg+xml":
		return ".svg"
	case "application/pdf":
		return ".pdf"
	}
	if u, err := url.Parse(rawURL); err == nil {
		ext := strings.ToLower(filepath.Ext(u.Path))
		if isSafeMediaExt(ext) {
			return ext
		}
	}
	return ".bin"
}

// Workspace actions keep the initiating session through all network,
// storage and response stages. Connection and lifecycle actions themselves
// necessarily change sessions.
func workspaceAction(action string) bool {
	switch action {
	case "push.configure",
		"push.syncGrant",
		"push.syncLiveActivityGrant",
		"push.clearLiveActivityGrant",
		"push.register",
		"host.rotateToken":
		return true
	}
	switch strings.SplitN(action, ".", 2)[0] {
	case "host", "lifecycle", "pair", "auth", "prefs", "discovery", "qr", "demo", "updater", "push", "diagnostics":
		return false
	}
	return true
}

func (r *Runtime) mediaFor(ctx context.Context) *mediaCache {
	if r.hasDemo() {
		return r.media
	}
	return r.scopedMedia(r.store.SessionFor(ctx).Scope)
}

func (r *Runtime) scopedMedia(scope string) *mediaCache {
	if scope == "" || r.media == nil {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.workspaceMedia == nil {
		r.workspaceMedia = make(map[string]*mediaCache)
	}
	if m := r.workspaceMedia[scope]; m != nil {
		return m
	}
	m := newMediaCache(filepath.Join(filepath.Dir(filepath.Dir(r.media.dir)), "media", "workspaces-v1", scope))
	r.workspaceMedia[scope] = m
	return m
}

type workspaceAsset struct {
	data             []byte
	contentType, ext string
}

// The directory identifies the workspace. Resource keys are independent of
// transport and can therefore be used after a trusted offline restart.
func (r *Runtime) fetchWorkspaceAsset(ctx context.Context, resource string, force bool, download func(*api.Client) (workspaceAsset, string, error)) (MediaFetchResult, string, error) {
	session := r.store.ReplaySession(ctx)
	m := r.scopedMedia(session.Scope)
	if m == nil {
		return MediaFetchResult{}, "NOT_CONNECTED", errors.New("corebridge: media requires a workspace")
	}
	sum := sha256.Sum256([]byte(resource))
	key := hex.EncodeToString(sum[:])
	unlock := m.acquireKeyLock(key)
	defer unlock()
	if session.Generation != r.store.SessionFor(ctx).Generation {
		return MediaFetchResult{}, "WORKSPACE_CHANGED", context.Canceled
	}

	metaDir := filepath.Join(m.dir, "meta")
	metaPath := filepath.Join(metaDir, key+".meta")
	m.clearMu.RLock()
	startGen := m.gen
	existing, hit := m.findCachedLocked(key, metaPath)
	m.clearMu.RUnlock()

	online := session.Online && session.Verified && session.Client != nil
	if hit && (!force || !online) {
		return existing, "", nil
	}
	if !online {
		return MediaFetchResult{}, "NOT_CONNECTED", errors.New("corebridge: asset unavailable offline")
	}
	asset, code, err := download(session.Client)
	if err != nil {
		return MediaFetchResult{}, code, err
	}
	if session.Generation != r.store.SessionFor(ctx).Generation {
		return MediaFetchResult{}, "WORKSPACE_CHANGED", context.Canceled
	}
	return writeCachedBytes(m, key, asset.ext, asset.contentType, asset.data, startGen, existing.Path, metaDir, metaPath)
}
