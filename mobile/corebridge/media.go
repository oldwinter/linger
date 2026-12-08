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
)

const maxMediaFetchBytes = 16 * 1024 * 1024

// MediaFetchResult describes a downloaded authenticated asset stored in cacheDir.
type MediaFetchResult struct {
	Path   string `json:"path"`
	Mime   string `json:"mime"`
	Bytes  int64  `json:"bytes"`
	Cached bool   `json:"cached"`
}

type mediaCache struct {
	dir string
	mu  sync.Mutex
	// inFlight serializes writes per cache key without holding the global lock on network I/O.
	locks map[string]*sync.Mutex
}

func newMediaCache(cacheDir string) *mediaCache {
	base := strings.TrimSpace(cacheDir)
	if base == "" {
		base = filepath.Join(os.TempDir(), "lingerx-corebridge")
	}
	return &mediaCache{
		dir:   filepath.Join(base, "media"),
		locks: map[string]*sync.Mutex{},
	}
}

func (m *mediaCache) keyLock(key string) *sync.Mutex {
	m.mu.Lock()
	defer m.mu.Unlock()
	lk, ok := m.locks[key]
	if !ok {
		lk = &sync.Mutex{}
		m.locks[key] = lk
	}
	return lk
}

func (m *mediaCache) fetch(ctx context.Context, client *http.Client, baseEndpoint, rawURL string, forceRefresh bool) (MediaFetchResult, error) {
	if client == nil {
		return MediaFetchResult{}, errors.New("corebridge: not connected to a host")
	}
	resolved, err := resolveMediaURL(baseEndpoint, rawURL)
	if err != nil {
		return MediaFetchResult{}, err
	}
	sum := sha256.Sum256([]byte(resolved))
	key := hex.EncodeToString(sum[:])

	lk := m.keyLock(key)
	lk.Lock()
	defer lk.Unlock()

	if err := os.MkdirAll(m.dir, 0o700); err != nil {
		return MediaFetchResult{}, fmt.Errorf("corebridge: create media cache dir: %w", err)
	}
	metaPath := filepath.Join(m.dir, key+".mime")
	if !forceRefresh {
		if existing, ok := m.findCachedLocked(key, metaPath); ok {
			return existing, nil
		}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, resolved, nil)
	if err != nil {
		return MediaFetchResult{}, err
	}
	resp, err := client.Do(req)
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
	tmpPath := dstPath + ".tmp"

	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return MediaFetchResult{}, err
	}
	written, copyErr := io.Copy(f, io.LimitReader(resp.Body, maxMediaFetchBytes+1))
	closeErr := f.Close()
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
	if err := os.Rename(tmpPath, dstPath); err != nil {
		_ = os.Remove(tmpPath)
		return MediaFetchResult{}, err
	}
	_ = os.WriteFile(metaPath, []byte(contentType+"\n"+ext), 0o600)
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
	dstPath := filepath.Join(m.dir, key+ext)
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

func resolveMediaURL(baseEndpoint, rawURL string) (string, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return "", errors.New("corebridge: media url is required")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("corebridge: invalid media url: %w", err)
	}
	if !parsed.IsAbs() {
		baseStr := strings.TrimRight(strings.TrimSpace(baseEndpoint), "/")
		if baseStr == "" {
			return "", errors.New("corebridge: relative media url requires an active host endpoint")
		}
		base, bErr := url.Parse(baseStr + "/")
		if bErr != nil {
			return "", fmt.Errorf("corebridge: invalid active endpoint: %w", bErr)
		}
		parsed = base.ResolveReference(parsed)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", fmt.Errorf("corebridge: unsupported media url scheme %q", parsed.Scheme)
	}
	return parsed.String(), nil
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
		if len(ext) > 1 && len(ext) <= 8 && !strings.ContainsAny(ext, `/\`) {
			return ext
		}
	}
	return ".bin"
}
