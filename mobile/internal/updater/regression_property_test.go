package updater

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/config"
	"pgregory.net/rapid"
)

// Covers commits: c66a1e3d8, 1676f4588, 5179c6399
// Bug classes:
// - updater-refresh-appinfo-notify-dedup
// - updater-self-install-platform-gate
// - updater-check-platform-gate-and-error-reset
// - updater-url-validation-safety
// - updater-sha256sums-and-redirect-downgrade-guards
// - updater-symlink-apk-reuse-guard
// - updater-lifecycle-generation-and-atomic-cache

type fakeUpdaterPlatform struct {
	mu           sync.Mutex
	info         AppInfo
	canInstall   bool
	installErr   error
	installCalls int
}

func (p *fakeUpdaterPlatform) AppInfo(_ context.Context) (AppInfo, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.info, nil
}
func (p *fakeUpdaterPlatform) CanInstallPackages(_ context.Context) (bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.canInstall, nil
}
func (p *fakeUpdaterPlatform) OpenUnknownSourcesSettings(_ context.Context) (bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.canInstall, nil
}
func (p *fakeUpdaterPlatform) InstallAPK(_ context.Context, _ string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.installCalls++
	return p.installErr
}
func (p *fakeUpdaterPlatform) OpenURL(_ string) error { return nil }

func TestProperty_SnapshotSelfInstallPlatformGate_1676f4588(t *testing.T) {
	t.Parallel()
	statuses := []Status{
		StatusIdle, StatusChecking, StatusUpToDate, StatusAvailable,
		StatusDownloading, StatusVerifying, StatusPermissionNeeded,
		StatusReadyToInstall, StatusInstalling, StatusError,
	}

	rapid.Check(t, func(t *rapid.T) {
		canSelf := rapid.Bool().Draw(t, "canSelfInstall")
		hasRel := rapid.Bool().Draw(t, "hasRelease")
		bannerDismissed := rapid.Bool().Draw(t, "bannerDismissed")
		status := rapid.SampledFrom(statuses).Draw(t, "status")
		relVer := rapid.SampledFrom([]string{"0.3.0", "0.4.0", "1.0.0"}).Draw(t, "relVer")
		skipVer := rapid.SampledFrom([]string{"", "0.3.0", "v0.4.0", "2.0.0"}).Draw(t, "skipVer")

		var rel *ReleaseInfo
		if hasRel {
			rel = &ReleaseInfo{Version: relVer, TagName: "v" + relVer}
		}
		snap := Snapshot{
			Status:          status,
			CurrentVersion:  "0.2.0",
			CanSelfInstall:  canSelf,
			SkippedVersion:  skipVer,
			Release:         rel,
			BannerDismissed: bannerDismissed,
		}

		if !canSelf {
			if snap.HasPendingUpdate() || snap.HasBannerUpdate() {
				t.Fatalf("non-self-install platform surfaced update: pending=%v banner=%v snap=%+v",
					snap.HasPendingUpdate(), snap.HasBannerUpdate(), snap)
			}
		}
		if snap.HasBannerUpdate() {
			if !snap.HasPendingUpdate() || snap.BannerDismissed {
				t.Fatalf("HasBannerUpdate implies HasPendingUpdate && !BannerDismissed: %+v", snap)
			}
		}
	})
}

func TestProperty_ValidateURLSafety_5179c6399(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		allowHTTP := rapid.Bool().Draw(t, "allowHTTP")
		kind := rapid.IntRange(0, 7).Draw(t, "case")
		var raw string
		switch kind {
		case 0:
			scheme := rapid.SampledFrom([]string{"https", "HTTPS", "Https", "http", "HTTP"}).Draw(t, "scheme")
			host := rapid.StringMatching(`[a-z0-9-]{1,12}\.[a-z]{2,6}`).Draw(t, "host")
			raw = " " + scheme + "://" + host + "/releases/latest "
		case 1:
			ctrl := rapid.SampledFrom([]byte{0x00, 0x09, 0x0a, 0x0d, 0x1f, 0x20, 0x7f}).Draw(t, "ctrl")
			raw = "https://github.com/a" + string([]byte{ctrl}) + "b"
		case 2:
			raw = "https://user:pass@github.com/releases"
		case 3:
			raw = rapid.SampledFrom([]string{"https:///path", "http:///path", "https://:443/path", "https://"}).Draw(t, "hostless")
		case 4:
			scheme := rapid.SampledFrom([]string{"ftp", "file", "javascript", "data", "ws", "wss"}).Draw(t, "badScheme")
			raw = scheme + "://github.com/releases"
		case 5:
			raw = "   "
		default:
			raw = rapid.String().Draw(t, "arb")
		}

		err := ValidateURL(raw, allowHTTP)
		trimmed := strings.TrimSpace(raw)
		wantOK := trimmed != ""
		if wantOK {
			for i := 0; i < len(trimmed); i++ {
				if trimmed[i] <= 0x20 || trimmed[i] == 0x7f {
					wantOK = false
					break
				}
			}
		}
		if wantOK {
			u, parseErr := url.Parse(trimmed)
			if parseErr != nil || u.User != nil || u.Host == "" || strings.TrimSpace(u.Hostname()) == "" {
				wantOK = false
			} else {
				s := strings.ToLower(u.Scheme)
				wantOK = s == "https" || (s == "http" && allowHTTP)
			}
		}
		if wantOK && err != nil {
			t.Fatalf("ValidateURL(%q, %v) failed unexpectedly: %v", raw, allowHTTP, err)
		}
		if !wantOK && err == nil {
			t.Fatalf("ValidateURL(%q, %v) succeeded unexpectedly", raw, allowHTTP)
		}
	})
}

func TestProperty_ParseSHA256SumsAndRedirectDowngradeGuards_5179c6399(t *testing.T) {
	t.Parallel()
	hexChar := rapid.SampledFrom([]rune("0123456789abcdef"))
	digestGen := rapid.Custom(func(t *rapid.T) string {
		var b strings.Builder
		for i := 0; i < 64; i++ {
			b.WriteRune(hexChar.Draw(t, fmt.Sprintf("h_%d", i)))
		}
		return b.String()
	})

	rapid.Check(t, func(t *rapid.T) {
		asset := rapid.StringMatching(`LingerX-[0-9]\.[0-9]\.[0-9]-android-arm64\.apk`).Draw(t, "asset")
		d1 := digestGen.Draw(t, "d1")
		d2 := digestGen.Filter(func(s string) bool { return s != d1 }).Draw(t, "d2")

		// Consistent duplicate entries succeed.
		consistent := fmt.Sprintf("%s  %s\n%s *./%s\n", strings.ToUpper(d1), asset, d1, asset)
		got, ok := ParseSHA256Sums(consistent, asset)
		if !ok || got != d1 {
			t.Fatalf("consistent duplicates failed: got=%q ok=%v want=%q", got, ok, d1)
		}

		// Conflicting duplicate entries MUST fail closed.
		conflicting := fmt.Sprintf("%s  %s\n%s  %s\n", d1, asset, d2, asset)
		if _, ok := ParseSHA256Sums(conflicting, asset); ok {
			t.Fatalf("conflicting duplicate SHA256SUMS entries were accepted")
		}

		// Path traversal, separators, and control chars in manifest or requested name MUST be rejected.
		badName := rapid.SampledFrom([]string{
			"../" + asset,
			"sub/" + asset,
			`sub\` + asset,
			"a..b.apk",
			"bad\x00.apk",
			"bad\x1f.apk",
			"..",
			".",
		}).Draw(t, "badName")
		if _, ok := sanitizeChecksumFilename(badName); ok {
			t.Fatalf("sanitizeChecksumFilename accepted unsafe name %q", badName)
		}
		if _, ok := ParseSHA256Sums(fmt.Sprintf("%s  %s\n", d1, badName), asset); ok {
			t.Fatalf("ParseSHA256Sums matched unsafe entry %q for %q", badName, asset)
		}

		// newSafeHTTPClient rejects any HTTPS -> HTTP redirect downgrade regardless of allowHTTP.
		allowHTTP := rapid.Bool().Draw(t, "allowHTTP")
		client := newSafeHTTPClient(nil, allowHTTP, 5*time.Second)
		prevReq, _ := http.NewRequest(http.MethodGet, "https://github.com/oldwinter/linger/releases/download/v1/app.apk", nil)
		nextReq, _ := http.NewRequest(http.MethodGet, "http://evil.example.com/app.apk", nil)
		if err := client.CheckRedirect(nextReq, []*http.Request{prevReq}); err == nil {
			t.Fatalf("newSafeHTTPClient(allowHTTP=%v) allowed HTTPS->HTTP downgrade redirect", allowHTTP)
		}
	})

	// FetchLatestRelease rejects bodies > 4 MiB with ErrCodeFileTooLarge.
	oversized := bytes.Repeat([]byte(" "), 4*1024*1024+16)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(oversized)
	}))
	defer ts.Close()
	_, err := FetchLatestRelease(context.Background(), ts.Client(), ts.URL, "0.1.0", "", nil, []string{"arm64-v8a"}, false, true)
	if err == nil || CodeOf(err) != ErrCodeFileTooLarge {
		t.Fatalf("expected ErrCodeFileTooLarge for >4MiB release payload, got %v", err)
	}
}

func TestProperty_SymlinkAPKReuseGuard_5179c6399(t *testing.T) {
	t.Parallel()
	apkBody := []byte("PK\x03\x04fake-android-apk-bytes-for-pbt")
	sumBytes := sha256.Sum256(apkBody)
	expectedSHA := hex.EncodeToString(sumBytes[:])

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(apkBody)
	}))
	defer ts.Close()

	rootTmp := t.TempDir()
	rapid.Check(t, func(t *rapid.T) {
		cacheDir, err := os.MkdirTemp(rootTmp, "apk-*")
		if err != nil {
			t.Fatalf("MkdirTemp: %v", err)
		}
		defer os.RemoveAll(cacheDir)
		updatesDir := UpdatesDir(cacheDir)
		if err := os.MkdirAll(updatesDir, 0o700); err != nil {
			t.Fatalf("MkdirAll: %v", err)
		}
		assetName := "LingerX-0.9.0-arm64-v8a.apk"
		targetPath := TargetAPKPath(cacheDir, "0.9.0", assetName)

		layoutKind := rapid.IntRange(0, 4).Draw(t, "layoutKind")
		switch layoutKind {
		case 0:
			// Valid regular file with matching SHA-256 -> may be reused.
			if err := os.WriteFile(targetPath, apkBody, 0o600); err != nil {
				t.Fatalf("write regular matching: %v", err)
			}
		case 1:
			// Symlink pointing to a regular file with matching SHA-256 -> MUST NOT be reused, must be replaced.
			realTarget := filepath.Join(cacheDir, "outside.apk")
			if err := os.WriteFile(realTarget, apkBody, 0o600); err != nil {
				t.Fatalf("write outside target: %v", err)
			}
			if err := os.Symlink(realTarget, targetPath); err != nil {
				t.Fatalf("symlink: %v", err)
			}
		case 2:
			// Regular file with mismatched content -> must NOT be reused.
			if err := os.WriteFile(targetPath, []byte("corrupted"), 0o600); err != nil {
				t.Fatalf("write corrupted: %v", err)
			}
		case 3:
			// Zero-byte regular file -> must NOT be reused.
			if err := os.WriteFile(targetPath, nil, 0o600); err != nil {
				t.Fatalf("write empty: %v", err)
			}
		case 4:
			// Oversized regular file (> MaxBytes) -> must NOT be reused.
			if err := os.WriteFile(targetPath, bytes.Repeat([]byte("A"), 256), 0o600); err != nil {
				t.Fatalf("write oversized: %v", err)
			}
		}

		res, err := DownloadAndVerifyAPK(context.Background(), DownloadOptions{
			Client:         ts.Client(),
			URL:            ts.URL + "/" + assetName,
			AssetName:      assetName,
			Version:        "0.9.0",
			ExpectedSHA256: expectedSHA,
			MaxBytes:       128,
			CacheDir:       cacheDir,
			AppVersion:     "0.1.0",
			AllowHTTP:      true,
		})
		if err != nil {
			t.Fatalf("DownloadAndVerifyAPK(layout=%d): %v", layoutKind, err)
		}
		if layoutKind == 0 {
			if !res.Reused {
				t.Fatalf("valid matching regular APK should have been reused")
			}
		} else {
			if res.Reused {
				t.Fatalf("layout=%d MUST NOT set Reused=true", layoutKind)
			}
			// Resulting file on disk must be a regular file, never a symlink.
			info, statErr := os.Lstat(targetPath)
			if statErr != nil || !info.Mode().IsRegular() {
				t.Fatalf("targetPath after layout=%d is not a regular file: info=%v err=%v", layoutKind, info, statErr)
			}
		}
	})
}

func TestProperty_RefreshAppInfoDedupPlatformGateAndErrorReset_c66a1e3d8_1676f4588(t *testing.T) {
	t.Parallel()
	rootTmp := t.TempDir()
	rapid.Check(t, func(t *rapid.T) {
		cacheDir, err := os.MkdirTemp(rootTmp, "refresh-*")
		if err != nil {
			t.Fatalf("MkdirTemp: %v", err)
		}
		defer os.RemoveAll(cacheDir)
		var httpHits atomic.Int32
		ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			httpHits.Add(1)
			w.WriteHeader(http.StatusInternalServerError)
		}))
		defer ts.Close()

		var notifyCount atomic.Int32
		plat := &fakeUpdaterPlatform{
			info: AppInfo{
				VersionName:        "0.2.0",
				VersionCode:        20,
				PrimaryABI:         "arm64-v8a",
				SupportedABIs:      []string{"arm64-v8a"},
				CanSelfInstall:     false,
				CanInstallPackages: false,
			},
		}
		mgr := NewManager(Options{
			Platform:          plat,
			HTTPClient:        ts.Client(),
			EndpointURL:       ts.URL,
			AllowInsecureHTTP: true,
			CacheDir:          cacheDir,
			OnChange:          func(Snapshot) { notifyCount.Add(1) },
		})

		// 1. RefreshAppInfo notify deduplication across sequences of AppInfo values.
		steps := rapid.IntRange(2, 10).Draw(t, "steps")
		var prevInfo AppInfo
		for i := 0; i < steps; i++ {
			nextInfo := AppInfo{
				VersionName:        rapid.SampledFrom([]string{"0.2.0", "0.3.0"}).Draw(t, fmt.Sprintf("v_%d", i)),
				VersionCode:        rapid.SampledFrom([]int64{20, 30}).Draw(t, fmt.Sprintf("vc_%d", i)),
				PrimaryABI:         rapid.SampledFrom([]string{"arm64-v8a", "x86_64"}).Draw(t, fmt.Sprintf("abi_%d", i)),
				CanSelfInstall:     rapid.Bool().Draw(t, fmt.Sprintf("self_%d", i)),
				CanInstallPackages: rapid.Bool().Draw(t, fmt.Sprintf("inst_%d", i)),
			}
			plat.mu.Lock()
			plat.info = nextInfo
			plat.mu.Unlock()

			beforeN := notifyCount.Load()
			mgr.RefreshAppInfo(context.Background())
			afterN := notifyCount.Load()
			if i > 0 {
				same := nextInfo.VersionName == prevInfo.VersionName &&
					nextInfo.VersionCode == prevInfo.VersionCode &&
					nextInfo.PrimaryABI == prevInfo.PrimaryABI &&
					nextInfo.CanSelfInstall == prevInfo.CanSelfInstall &&
					nextInfo.CanInstallPackages == prevInfo.CanInstallPackages
				if same && afterN != beforeN {
					t.Fatalf("step %d: identical AppInfo emitted %d notifications, want 0", i, afterN-beforeN)
				}
				if !same && afterN-beforeN != 1 {
					t.Fatalf("step %d: changed AppInfo emitted %d notifications, want 1", i, afterN-beforeN)
				}
			}
			prevInfo = nextInfo
		}

		// 2. When CanSelfInstall is false, CheckBackground and CheckNow make ZERO HTTP requests.
		plat.mu.Lock()
		plat.info.CanSelfInstall = false
		plat.mu.Unlock()
		mgr.RefreshAppInfo(context.Background())
		httpHits.Store(0)
		mgr.CheckBackground(context.Background())
		mgr.CheckNow(context.Background())
		if hits := httpHits.Load(); hits != 0 {
			t.Fatalf("CanSelfInstall=false still made %d HTTP requests", hits)
		}

		// 3. handleDownloadError clears verifiedSHA256 (and downloadedAPKPath on non-canceled error).
		mgr.mu.Lock()
		mgr.verifiedSHA256 = "deadbeef"
		mgr.downloadedAPKPath = "/tmp/old.apk"
		mgr.mu.Unlock()
		isCanceled := rapid.Bool().Draw(t, "isCanceled")
		if isCanceled {
			snap := mgr.handleDownloadError(context.Canceled)
			if snap.Status != StatusAvailable {
				t.Fatalf("canceled download status=%s, want available", snap.Status)
			}
		} else {
			snap := mgr.handleDownloadError(errors.New("network failure"))
			if snap.Status != StatusError || snap.VerifiedSHA256 != "" || snap.DownloadedAPKPath != "" {
				t.Fatalf("non-canceled download error left stale state: %+v", snap)
			}
		}
	})
}

func TestProperty_ManagerLifecycleConcurrencyAndAtomicReleaseCache_5179c6399(t *testing.T) {
	t.Parallel()
	apkBody := []byte("PK\x03\x04concurrent-test-apk")
	sumBytes := sha256.Sum256(apkBody)
	apkSHA := hex.EncodeToString(sumBytes[:])

	rootTmp := t.TempDir()
	rapid.Check(t, func(t *rapid.T) {
		cacheDir, err := os.MkdirTemp(rootTmp, "mgr-*")
		if err != nil {
			t.Fatalf("MkdirTemp: %v", err)
		}
		defer os.RemoveAll(cacheDir)

		// 1. Concurrent saveReleaseCache calls always leave valid parseable JSON on disk.
		writers := rapid.IntRange(2, 6).Draw(t, "writers")
		var cwg sync.WaitGroup
		for i := 0; i < writers; i++ {
			cwg.Add(1)
			go func(idx int) {
				defer cwg.Done()
				saveReleaseCache(cacheDir, persistedReleaseCache{
					EndpointURL: "https://api.github.com/repos/oldwinter/linger/releases/latest",
					ETag:        fmt.Sprintf(`"etag-%d"`, idx),
					PrimaryABI:  "arm64-v8a",
					Release:     &ReleaseInfo{Version: fmt.Sprintf("0.9.%d", idx), TagName: fmt.Sprintf("v0.9.%d", idx)},
				})
			}(i)
		}
		cwg.Wait()
		rawCache, err := os.ReadFile(filepath.Join(UpdatesDir(cacheDir), releaseCacheFile))
		if err != nil {
			t.Fatalf("read release cache: %v", err)
		}
		var parsed persistedReleaseCache
		if err := json.Unmarshal(rawCache, &parsed); err != nil || parsed.Release == nil {
			t.Fatalf("concurrent saveReleaseCache corrupted JSON: %q err=%v", string(rawCache), err)
		}

		// 2. Concurrent CheckBackground, CheckNow, DownloadAndInstall, CancelDownload, SkipCurrentRelease, SetAutoCheckEnabled under -race.
		var srvURL string
		ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, ".apk") {
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(apkBody)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("ETag", `"v090"`)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name": "v0.9.0",
				"name":     "LingerX 0.9.0",
				"assets": []map[string]any{
					{
						"name":                 "LingerX-0.9.0-android-arm64-v8a.apk",
						"size":                 len(apkBody),
						"browser_download_url": srvURL + "/LingerX-0.9.0-android-arm64-v8a.apk",
					},
				},
			})
		}))
		srvURL = ts.URL
		defer ts.Close()

		var prefsMu sync.Mutex
		storedPrefs := config.UpdatePreferences{}
		plat := &fakeUpdaterPlatform{
			info: AppInfo{
				VersionName:        "0.2.0",
				VersionCode:        20,
				PrimaryABI:         "arm64-v8a",
				SupportedABIs:      []string{"arm64-v8a"},
				CacheDir:           cacheDir,
				CanSelfInstall:     true,
				CanInstallPackages: true,
			},
			canInstall: true,
		}
		mgr := NewManager(Options{
			Platform:          plat,
			HTTPClient:        ts.Client(),
			EndpointURL:       ts.URL + "/latest",
			AllowInsecureHTTP: true,
			CacheDir:          cacheDir,
			Cooldown:          time.Millisecond,
			LoadPrefs: func() config.UpdatePreferences {
				prefsMu.Lock()
				defer prefsMu.Unlock()
				return storedPrefs
			},
			SavePrefs: func(p config.UpdatePreferences) error {
				prefsMu.Lock()
				storedPrefs = p
				prefsMu.Unlock()
				return nil
			},
		})
		mgr.RefreshAppInfo(context.Background())
		mgr.CheckNow(context.Background())
		mgr.mu.Lock()
		if mgr.release != nil {
			mgr.release.ExpectedSHA256 = apkSHA
		}
		mgr.mu.Unlock()

		nOps := rapid.IntRange(3, 6).Draw(t, "nOps")
		opChoices := make([]int, nOps)
		for i := range opChoices {
			opChoices[i] = rapid.IntRange(0, 6).Draw(t, fmt.Sprintf("op_%d", i))
		}
		var wg sync.WaitGroup
		for _, op := range opChoices {
			wg.Add(1)
			go func(choice int) {
				defer wg.Done()
				switch choice {
				case 0:
					mgr.CheckBackground(context.Background())
				case 1:
					mgr.CheckNow(context.Background())
				case 2:
					mgr.DownloadAndInstall(context.Background())
				case 3:
					mgr.CancelDownload()
				case 4:
					mgr.InstallDownloaded(context.Background())
				case 5:
					_ = mgr.SkipCurrentRelease()
				case 6:
					_ = mgr.SetAutoCheckEnabled(choice%2 == 0)
				}
			}(op)
		}
		wg.Wait()
		mgr.Close()
	})
}
