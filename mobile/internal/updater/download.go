package updater

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
)

const (
	updatesSubdir       = "updates"
	releaseCacheFile    = "release-cache.json"
	progressMinInterval = 120 * time.Millisecond
)

// DownloadOptions configures a streaming APK download and SHA-256 verification.
type DownloadOptions struct {
	Client         *http.Client
	URL            string
	AssetName      string
	Version        string
	ExpectedSize   int64
	ExpectedSHA256 string
	MaxBytes       int64
	IdleTimeout    time.Duration
	CacheDir       string
	AppVersion     string
	AllowHTTP      bool
	OnProgress     func(DownloadProgress)
	OnVerifying    func()
}

// DownloadResult describes a completed and verified APK stored in the app cache.
type DownloadResult struct {
	FilePath string
	SHA256   string
	Size     int64
	Reused   bool
}

// UpdatesDir returns the dedicated updates cache directory under cacheDir.
func UpdatesDir(cacheDir string) string {
	base := strings.TrimSpace(cacheDir)
	if base == "" {
		base = filepath.Join(os.TempDir(), "lingerx-mobile")
	}
	return filepath.Join(base, updatesSubdir)
}

// TargetAPKPath computes the sanitized cache path for a release APK.
func TargetAPKPath(cacheDir, version, assetName string) string {
	return filepath.Join(UpdatesDir(cacheDir), sanitizeAPKFileName(version, assetName))
}

// DownloadAndVerifyAPK streams an APK from opts.URL into a temporary file under
// <cacheDir>/updates/, verifies its SHA-256 checksum (mandatory when ExpectedSHA256
// is non-empty), atomically moves it into place, and prunes older cached APKs.
func DownloadAndVerifyAPK(ctx context.Context, opts DownloadOptions) (DownloadResult, error) {
	if err := ValidateURL(opts.URL, opts.AllowHTTP); err != nil {
		return DownloadResult{}, err
	}
	maxBytes := opts.MaxBytes
	if maxBytes <= 0 {
		maxBytes = DefaultMaxAPKBytes
	}
	expectedSHA := strings.ToLower(strings.TrimSpace(opts.ExpectedSHA256))
	if expectedSHA != "" && !isHexSHA256(expectedSHA) {
		return DownloadResult{}, newUpdateError(ErrCodeChecksumMismatch, "invalid expected SHA-256 format", nil)
	}

	dir := UpdatesDir(opts.CacheDir)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return DownloadResult{}, newUpdateError(ErrCodeInstallFailed, fmt.Sprintf("create updates cache dir: %v", err), err)
	}
	finalPath := TargetAPKPath(opts.CacheDir, opts.Version, opts.AssetName)

	// Reuse an already-downloaded regular APK (never following symlinks) when its
	// on-disk SHA-256 matches the expected digest.
	if expectedSHA != "" {
		if info, err := os.Lstat(finalPath); err == nil {
			if info.Mode().IsRegular() && info.Size() > 0 && info.Size() <= maxBytes && (opts.ExpectedSize <= 0 || info.Size() == opts.ExpectedSize) {
				if actual, hashErr := FileSHA256(finalPath); hashErr == nil && actual == expectedSHA {
					if opts.OnProgress != nil {
						opts.OnProgress(DownloadProgress{
							DownloadedBytes: info.Size(),
							TotalBytes:      info.Size(),
							Percent:         100,
						})
					}
					return DownloadResult{
						FilePath: finalPath,
						SHA256:   actual,
						Size:     info.Size(),
						Reused:   true,
					}, nil
				}
			}
			if !info.IsDir() {
				_ = os.Remove(finalPath)
			}
		}
	}

	// Use zero overall HTTP client timeout for large streaming APK downloads;
	// cancellation is governed by ctx.
	httpClient := newSafeHTTPClient(opts.Client, opts.AllowHTTP, 0)
	if opts.Client == nil {
		httpClient.Timeout = 0
	}

	// A stalled connection must also interrupt a blocked header or body read.
	idle := opts.IdleTimeout
	if idle <= 0 {
		idle = 30 * time.Second
	}
	transfer, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	watchdog := time.AfterFunc(idle, func() { cancel(context.DeadlineExceeded) })
	defer watchdog.Stop()
	req, err := http.NewRequestWithContext(transfer, http.MethodGet, opts.URL, nil)
	if err != nil {
		return DownloadResult{}, newUpdateError(ErrCodeNetwork, "failed to create APK download request", err)
	}
	req.Header.Set("User-Agent", userAgentString(opts.AppVersion))

	resp, err := httpClient.Do(req)
	if err != nil {
		if errors.Is(context.Cause(transfer), context.DeadlineExceeded) {
			return DownloadResult{}, newUpdateError(ErrCodeNetwork, "APK download timed out", context.DeadlineExceeded)
		}
		if errors.Is(err, context.Canceled) {
			return DownloadResult{}, newUpdateError(ErrCodeCanceled, "download canceled", err)
		}
		var ue *UpdateError
		if errors.As(err, &ue) {
			return DownloadResult{}, ue
		}
		return DownloadResult{}, newUpdateError(ErrCodeNetwork, fmt.Sprintf("APK download failed: %v", err), err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return DownloadResult{}, newUpdateError(ErrCodeNetwork, fmt.Sprintf("APK download returned HTTP %d", resp.StatusCode), nil)
	}

	totalBytes := resp.ContentLength
	if totalBytes <= 0 && opts.ExpectedSize > 0 {
		totalBytes = opts.ExpectedSize
	}
	if resp.ContentLength > maxBytes {
		return DownloadResult{}, newUpdateError(ErrCodeFileTooLarge, fmt.Sprintf("APK size (%d bytes) exceeds safety limit (%d bytes)", resp.ContentLength, maxBytes), nil)
	}

	tmpFile, err := os.CreateTemp(dir, "lingerx-update-*.apk.part")
	if err != nil {
		return DownloadResult{}, newUpdateError(ErrCodeInstallFailed, fmt.Sprintf("create temp APK file: %v", err), err)
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := func() {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
	}

	buf := make([]byte, 32*1024)
	var downloaded int64
	lastEmit := time.Time{}
	lastPct := -2
	emitProgress := func(force bool) {
		if opts.OnProgress == nil {
			return
		}
		pct := -1
		if totalBytes > 0 {
			pct = int((downloaded * 100) / totalBytes)
			if pct > 100 {
				pct = 100
			}
		}
		now := time.Now()
		if !force && pct == lastPct && now.Sub(lastEmit) < progressMinInterval {
			return
		}
		lastEmit = now
		lastPct = pct
		opts.OnProgress(DownloadProgress{
			DownloadedBytes: downloaded,
			TotalBytes:      totalBytes,
			Percent:         pct,
		})
	}
	emitProgress(true)

	limited := io.LimitReader(resp.Body, maxBytes+1)
	for {
		if err := ctx.Err(); err != nil {
			cleanupTmp()
			return DownloadResult{}, newUpdateError(ErrCodeCanceled, "download canceled", err)
		}
		n, readErr := limited.Read(buf)
		if n > 0 {
			watchdog.Reset(idle)
			downloaded += int64(n)
			if downloaded > maxBytes {
				cleanupTmp()
				return DownloadResult{}, newUpdateError(ErrCodeFileTooLarge, fmt.Sprintf("downloaded APK exceeds safety limit (%d bytes)", maxBytes), nil)
			}
			if _, wErr := tmpFile.Write(buf[:n]); wErr != nil {
				cleanupTmp()
				return DownloadResult{}, newUpdateError(ErrCodeInstallFailed, fmt.Sprintf("write APK chunk: %v", wErr), wErr)
			}
			emitProgress(false)
		}
		if errors.Is(context.Cause(transfer), context.DeadlineExceeded) {
			cleanupTmp()
			return DownloadResult{}, newUpdateError(ErrCodeNetwork, "APK download timed out", context.DeadlineExceeded)
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			cleanupTmp()
			if errors.Is(readErr, context.Canceled) || errors.Is(ctx.Err(), context.Canceled) {
				return DownloadResult{}, newUpdateError(ErrCodeCanceled, "download canceled", readErr)
			}
			return DownloadResult{}, newUpdateError(ErrCodeNetwork, fmt.Sprintf("APK download interrupted: %v", readErr), readErr)
		}
	}

	watchdog.Stop()
	if opts.ExpectedSize > 0 && downloaded != opts.ExpectedSize {
		cleanupTmp()
		return DownloadResult{}, newUpdateError(ErrCodeInvalidRelease, fmt.Sprintf("APK size mismatch (expected %d, got %d)", opts.ExpectedSize, downloaded), nil)
	}
	if downloaded == 0 {
		cleanupTmp()
		return DownloadResult{}, newUpdateError(ErrCodeInstallFailed, "downloaded APK is empty", nil)
	}
	if err := tmpFile.Sync(); err != nil {
		cleanupTmp()
		return DownloadResult{}, newUpdateError(ErrCodeInstallFailed, fmt.Sprintf("flush APK file: %v", err), err)
	}
	if err := tmpFile.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return DownloadResult{}, newUpdateError(ErrCodeInstallFailed, fmt.Sprintf("close APK file: %v", err), err)
	}
	if totalBytes < downloaded {
		totalBytes = downloaded
	}
	emitProgress(true)

	if opts.OnVerifying != nil {
		opts.OnVerifying()
	}

	actualSHA, err := FileSHA256(tmpPath)
	if err != nil {
		_ = os.Remove(tmpPath)
		return DownloadResult{}, newUpdateError(ErrCodeInstallFailed, fmt.Sprintf("compute APK SHA-256: %v", err), err)
	}
	if expectedSHA != "" && actualSHA != expectedSHA {
		_ = os.Remove(tmpPath)
		return DownloadResult{}, newUpdateError(
			ErrCodeChecksumMismatch,
			fmt.Sprintf("APK SHA-256 mismatch (expected %s, got %s)", expectedSHA[:12], actualSHA[:12]),
			nil,
		)
	}

	if err := ctx.Err(); err != nil {
		_ = os.Remove(tmpPath)
		return DownloadResult{}, newUpdateError(ErrCodeCanceled, "download canceled", err)
	}
	if err := os.Rename(tmpPath, finalPath); err != nil {
		_ = os.Remove(tmpPath)
		return DownloadResult{}, newUpdateError(ErrCodeInstallFailed, fmt.Sprintf("finalize APK file: %v", err), err)
	}

	CleanupCachedAPKs(opts.CacheDir, filepath.Base(finalPath))

	return DownloadResult{
		FilePath: finalPath,
		SHA256:   actualSHA,
		Size:     downloaded,
		Reused:   false,
	}, nil
}

// FileSHA256 computes the lowercase hex SHA-256 digest of filePath.
func FileSHA256(filePath string) (string, error) {
	f, err := os.Open(filePath)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// CleanupCachedAPKs removes stale .apk and .part files under <cacheDir>/updates/,
// preserving keepFileName if non-empty.
func CleanupCachedAPKs(cacheDir, keepFileName string) {
	dir := UpdatesDir(cacheDir)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if keepFileName != "" && name == keepFileName {
			continue
		}
		low := strings.ToLower(name)
		if strings.HasSuffix(low, ".apk") || strings.HasSuffix(low, ".part") {
			_ = os.Remove(filepath.Join(dir, name))
		}
	}
}

func sanitizeAPKFileName(version, assetName string) string {
	base := path.Base(strings.TrimSpace(assetName))
	if base == "" || base == "." || base == "/" {
		ver := NormalizeVersion(version)
		if ver == "" {
			ver = "latest"
		}
		base = "LingerX-" + ver + "-android.apk"
	}
	var b strings.Builder
	for i := 0; i < len(base); i++ {
		ch := base[i]
		ok := (ch >= 'a' && ch <= 'z') ||
			(ch >= 'A' && ch <= 'Z') ||
			(ch >= '0' && ch <= '9') ||
			ch == '.' || ch == '-' || ch == '_'
		if ok {
			b.WriteByte(ch)
		} else {
			b.WriteByte('_')
		}
	}
	out := strings.TrimLeft(b.String(), ".")
	if out == "" {
		out = "LingerX-update.apk"
	}
	if !strings.HasSuffix(strings.ToLower(out), ".apk") {
		out += ".apk"
	}
	return out
}
