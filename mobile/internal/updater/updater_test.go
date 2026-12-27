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
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/config"
)

type fakePlatform struct {
	mu                sync.Mutex
	appInfo           AppInfo
	canInstall        bool
	settingsGrantNext bool
	settingsErr       error
	installErr        error
	installedPaths    []string
	openedURLs        []string
	settingsCalls     int
}

func (f *fakePlatform) AppInfo(_ context.Context) (AppInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	info := f.appInfo
	info.CanInstallPackages = f.canInstall
	return info, nil
}

func (f *fakePlatform) CanInstallPackages(_ context.Context) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.canInstall, nil
}

func (f *fakePlatform) OpenUnknownSourcesSettings(_ context.Context) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.settingsCalls++
	if f.settingsErr != nil {
		return false, f.settingsErr
	}
	if f.settingsGrantNext {
		f.canInstall = true
	}
	return f.canInstall, nil
}

func (f *fakePlatform) InstallAPK(_ context.Context, apkPath string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.installErr != nil {
		return f.installErr
	}
	f.installedPaths = append(f.installedPaths, apkPath)
	return nil
}

func (f *fakePlatform) OpenURL(rawURL string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.openedURLs = append(f.openedURLs, rawURL)
	return nil
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func TestSemVerParseAndCompare(t *testing.T) {
	t.Parallel()
	cases := []struct {
		a, b string
		want int
	}{
		{"v0.3.1", "0.3.1", 0},
		{"0.3.1+build.42", "v0.3.1+other", 0},
		{"v0.3.2", "0.3.1", 1},
		{"0.3.1", "v0.3.2", -1},
		{"0.10.0", "0.3.9", 1},
		{"1.0.0", "1.0.0-rc.1", 1},
		{"1.0.0-rc.2", "1.0.0-rc.1", 1},
		{"1.0.0-rc.10", "1.0.0-rc.2", 1},
		{"1.0.0-alpha.1", "1.0.0-alpha.beta", -1},
		{"1.0.0-beta", "1.0.0-beta.2", -1},
	}
	for _, tc := range cases {
		va, err := ParseVersion(tc.a)
		if err != nil {
			t.Fatalf("ParseVersion(%q) unexpected error: %v", tc.a, err)
		}
		vb, err := ParseVersion(tc.b)
		if err != nil {
			t.Fatalf("ParseVersion(%q) unexpected error: %v", tc.b, err)
		}
		if got := CompareVersions(va, vb); got != tc.want {
			t.Errorf("CompareVersions(%q, %q) = %d, want %d", tc.a, tc.b, got, tc.want)
		}
		newer, err := IsNewer(tc.a, tc.b)
		if err != nil {
			t.Fatalf("IsNewer(%q, %q): %v", tc.a, tc.b, err)
		}
		if newer != (tc.want > 0) {
			t.Errorf("IsNewer(%q, %q) = %v, want %v", tc.a, tc.b, newer, tc.want > 0)
		}
	}

	invalid := []string{"", "v", "0.3", "01.2.3", "1.2.3-", "1.2.3+", "1.2.3-01", "not-a-version"}
	for _, bad := range invalid {
		if _, err := ParseVersion(bad); err == nil {
			t.Errorf("ParseVersion(%q) succeeded unexpectedly", bad)
		}
	}
}

func TestParseSHA256SumsAndMatchAPKAsset(t *testing.T) {
	t.Parallel()
	apkHash := strings.Repeat("a", 64)
	sums := fmt.Sprintf(`
# release checksums
%s  LingerX-0.3.1-android-arm64.apk
%s *./LingerX-0.3.1-android-x86_64.apk
invalidshort  LingerX-bad.apk
`, strings.ToUpper(apkHash), strings.Repeat("b", 64))

	got, ok := ParseSHA256Sums(sums, "LingerX-0.3.1-android-arm64.apk")
	if !ok || got != apkHash {
		t.Fatalf("ParseSHA256Sums arm64 = (%q, %v), want (%q, true)", got, ok, apkHash)
	}
	gotX64, ok := ParseSHA256Sums(sums, "LingerX-0.3.1-android-x86_64.apk")
	if !ok || gotX64 != strings.Repeat("b", 64) {
		t.Fatalf("ParseSHA256Sums x86_64 = (%q, %v)", gotX64, ok)
	}
	if _, ok := ParseSHA256Sums(sums, "LingerX-bad.apk"); ok {
		t.Fatal("expected invalid short checksum to be rejected")
	}

	assets := []ReleaseAsset{
		{Name: "LingerX-0.3.1-macos-arm64.dmg", DownloadURL: "https://example.com/mac.dmg"},
		{Name: "LingerX-0.3.1-android-arm64.apk", DownloadURL: "https://example.com/arm64.apk", Size: 55000000},
		{Name: "LingerX-0.3.1-android-x86_64.apk", DownloadURL: "https://example.com/x64.apk", Size: 56000000},
	}

	if m := MatchAPKAsset(assets, []string{"arm64-v8a", "armeabi-v7a"}, true); m == nil || m.Name != "LingerX-0.3.1-android-arm64.apk" {
		t.Fatalf("arm64-v8a match = %+v", m)
	}
	if m := MatchAPKAsset(assets, []string{"x86_64"}, true); m == nil || m.Name != "LingerX-0.3.1-android-x86_64.apk" {
		t.Fatalf("x86_64 match = %+v", m)
	}
	// x86 must not falsely match x86_64 under strictABI.
	if m := MatchAPKAsset(assets, []string{"x86"}, true); m != nil {
		t.Fatalf("expected nil for x86-only device against x86_64/arm64 assets, got %+v", m)
	}
	// Non-Android (strictABI=false) falls back to arm64 APK for informational size display.
	if m := MatchAPKAsset(assets, nil, false); m == nil || m.Name != "LingerX-0.3.1-android-arm64.apk" {
		t.Fatalf("non-Android informational match = %+v", m)
	}
	// Universal APK works for any ABI.
	univ := []ReleaseAsset{{Name: "LingerX-0.3.1-android-universal.apk", DownloadURL: "https://example.com/univ.apk"}}
	if m := MatchAPKAsset(univ, []string{"x86"}, true); m == nil || m.Name != "LingerX-0.3.1-android-universal.apk" {
		t.Fatalf("universal match = %+v", m)
	}
	// Companion voice-pack split APKs must never be selected as a base app update.
	withVoicePack := []ReleaseAsset{
		{Name: "lingerx-android-voice-pack-arm64-v8a-v0.5.1.apk", DownloadURL: "https://example.com/vp.apk", Size: 6700000},
		{Name: "LingerX-0.5.1-android-arm64-v8a.apk", DownloadURL: "https://example.com/base.apk", Size: 10700000},
	}
	if m := MatchAPKAsset(withVoicePack, []string{"arm64-v8a"}, true); m == nil || m.Name != "LingerX-0.5.1-android-arm64-v8a.apk" {
		t.Fatalf("match with voice-pack split present = %+v, want base APK", m)
	}
	onlyVoicePack := []ReleaseAsset{
		{Name: "lingerx-android-voice-pack-arm64-v8a-v0.5.1.apk", DownloadURL: "https://example.com/vp.apk", Size: 6700000},
	}
	if m := MatchAPKAsset(onlyVoicePack, []string{"arm64-v8a"}, true); m != nil {
		t.Fatalf("expected nil when only a voice-pack split APK exists, got %+v", m)
	}
	// Release v0.6.0 ships slim, voice-pack split, and offline-full APKs together;
	// ASCII sorting puts -offline-full before .apk, so MatchAPKAsset must prefer slim.
	v060Assets := []ReleaseAsset{
		{Name: "LingerX-0.6.0-android-arm64-offline-full.apk", DownloadURL: "https://example.com/full.apk", Size: 17500000},
		{Name: "LingerX-0.6.0-android-arm64-voice-pack.apk", DownloadURL: "https://example.com/vp.apk", Size: 6700000},
		{Name: "LingerX-0.6.0-android-arm64.apk", DownloadURL: "https://example.com/slim.apk", Size: 10800000},
	}
	if m := MatchAPKAsset(v060Assets, []string{"arm64-v8a"}, true); m == nil || m.Name != "LingerX-0.6.0-android-arm64.apk" {
		t.Fatalf("v0.6.0 strictABI match = %+v, want slim LingerX-0.6.0-android-arm64.apk", m)
	}
	if m := MatchAPKAsset(v060Assets, nil, false); m == nil || m.Name != "LingerX-0.6.0-android-arm64.apk" {
		t.Fatalf("v0.6.0 non-Android match = %+v, want slim LingerX-0.6.0-android-arm64.apk", m)
	}
	onlyOfflineFull := []ReleaseAsset{
		{Name: "LingerX-0.6.0-android-arm64-offline-full.apk", DownloadURL: "https://example.com/full.apk", Size: 17500000},
		{Name: "LingerX-0.6.0-android-arm64-voice-pack.apk", DownloadURL: "https://example.com/vp.apk", Size: 6700000},
	}
	if m := MatchAPKAsset(onlyOfflineFull, []string{"arm64-v8a"}, true); m == nil || m.Name != "LingerX-0.6.0-android-arm64-offline-full.apk" {
		t.Fatalf("offline-full fallback match = %+v, want LingerX-0.6.0-android-arm64-offline-full.apk", m)
	}
}

func TestManagerCheckETag304DownloadVerifyAndInstallFlow(t *testing.T) {
	t.Parallel()
	apkBytes := bytes.Repeat([]byte("PK\x03\x04lingerx-apk-payload-"), 2048)
	apkDigest := sha256Hex(apkBytes)

	var (
		apiCalls    atomic.Int32
		dlCalls     atomic.Int32
		lastIfNone  atomic.Value
		lastUA      atomic.Value
		lastAccept  atomic.Value
		serverURL   string
		releaseTag  = "v0.3.2"
		releaseETag = `"etag-v032"`
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/latest":
			apiCalls.Add(1)
			lastIfNone.Store(r.Header.Get("If-None-Match"))
			lastUA.Store(r.Header.Get("User-Agent"))
			lastAccept.Store(r.Header.Get("Accept"))
			if r.Header.Get("If-None-Match") == releaseETag {
				w.Header().Set("ETag", releaseETag)
				w.WriteHeader(http.StatusNotModified)
				return
			}
			w.Header().Set("ETag", releaseETag)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name":     releaseTag,
				"name":         "LingerX 0.3.2",
				"body":         "## Highlights\n- Android auto-update\n- Faster sync",
				"html_url":     "https://github.com/oldwinter/linger/releases/tag/v0.3.2",
				"published_at": "2026-12-04T02:00:00Z",
				"assets": []map[string]any{
					{
						"name":                 "LingerX-0.3.2-android-arm64.apk",
						"size":                 len(apkBytes),
						"content_type":         "application/vnd.android.package-archive",
						"browser_download_url": serverURL + "/downloads/LingerX-0.3.2-android-arm64.apk",
					},
					{
						"name":                 "SHA256SUMS.txt",
						"size":                 120,
						"browser_download_url": serverURL + "/downloads/SHA256SUMS.txt",
					},
				},
			})
		case "/downloads/SHA256SUMS.txt":
			_, _ = fmt.Fprintf(w, "%s  LingerX-0.3.2-android-arm64.apk\n", apkDigest)
		case "/downloads/LingerX-0.3.2-android-arm64.apk":
			dlCalls.Add(1)
			w.Header().Set("Content-Length", fmt.Sprintf("%d", len(apkBytes)))
			_, _ = w.Write(apkBytes)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	serverURL = srv.URL

	cacheDir := t.TempDir()
	// Plant an old APK that should be pruned once the new APK finishes.
	if err := os.MkdirAll(UpdatesDir(cacheDir), 0o700); err != nil {
		t.Fatal(err)
	}
	staleAPK := filepath.Join(UpdatesDir(cacheDir), "LingerX-0.3.0-android-arm64.apk")
	if err := os.WriteFile(staleAPK, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}

	var prefsMu sync.Mutex
	prefs := config.UpdatePreferences{}
	nowTime := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)

	plat := &fakePlatform{
		appInfo: AppInfo{
			VersionName:    "0.3.1",
			VersionCode:    301,
			PrimaryABI:     "arm64-v8a",
			SupportedABIs:  []string{"arm64-v8a", "armeabi-v7a"},
			CacheDir:       cacheDir,
			CanSelfInstall: true,
		},
		canInstall:        false, // First download triggers PermissionNeeded.
		settingsGrantNext: true,  // Returning from Settings grants permission and auto-installs.
	}

	var statuses []Status
	var statusMu sync.Mutex
	mgr := NewManager(Options{
		Platform:          plat,
		EndpointURL:       srv.URL + "/releases/latest",
		AllowInsecureHTTP: true,
		CacheDir:          cacheDir,
		Now:               func() time.Time { return nowTime },
		LoadPrefs: func() config.UpdatePreferences {
			prefsMu.Lock()
			defer prefsMu.Unlock()
			return prefs
		},
		SavePrefs: func(p config.UpdatePreferences) error {
			prefsMu.Lock()
			prefs = p
			prefsMu.Unlock()
			return nil
		},
		OnChange: func(s Snapshot) {
			statusMu.Lock()
			statuses = append(statuses, s.Status)
			statusMu.Unlock()
		},
	})

	// 1. Background check succeeds and discovers v0.3.2.
	snap := mgr.CheckBackground(context.Background())
	if snap.Status != StatusAvailable || snap.Release == nil || snap.Release.Version != "0.3.2" {
		t.Fatalf("unexpected background check snapshot: %+v", snap)
	}
	if !snap.HasBannerUpdate() || !snap.HasPendingUpdate() {
		t.Fatal("expected banner and pending update flags to be true")
	}
	if snap.Release.ExpectedSHA256 != apkDigest {
		t.Fatalf("ExpectedSHA256 = %q, want %q", snap.Release.ExpectedSHA256, apkDigest)
	}
	if got := lastAccept.Load().(string); got != "application/vnd.github+json" {
		t.Fatalf("Accept header = %q", got)
	}
	if got := lastUA.Load().(string); !strings.HasPrefix(got, "LingerX-Mobile/0.3.1 ") {
		t.Fatalf("User-Agent header = %q", got)
	}

	// 2. Background check inside 6-hour cooldown is a no-op (no HTTP request).
	nowTime = nowTime.Add(2 * time.Hour)
	mgr.CheckBackground(context.Background())
	if apiCalls.Load() != 1 {
		t.Fatalf("expected cooldown to suppress background check, apiCalls=%d", apiCalls.Load())
	}

	// 3. New Manager instance after simulated restart sends If-None-Match and reuses disk cache on 304.
	nowTime = nowTime.Add(7 * time.Hour)
	mgr2 := NewManager(Options{
		Platform:          plat,
		EndpointURL:       srv.URL + "/releases/latest",
		AllowInsecureHTTP: true,
		CacheDir:          cacheDir,
		Now:               func() time.Time { return nowTime },
		LoadPrefs: func() config.UpdatePreferences {
			prefsMu.Lock()
			defer prefsMu.Unlock()
			return prefs
		},
		SavePrefs: func(p config.UpdatePreferences) error {
			prefsMu.Lock()
			prefs = p
			prefsMu.Unlock()
			return nil
		},
	})
	snap304 := mgr2.CheckBackground(context.Background())
	if apiCalls.Load() != 2 {
		t.Fatalf("expected 2nd API call after cooldown, got %d", apiCalls.Load())
	}
	if got := lastIfNone.Load().(string); got != releaseETag {
		t.Fatalf("If-None-Match after restart = %q, want %q", got, releaseETag)
	}
	if snap304.Status != StatusAvailable || snap304.Release == nil || snap304.Release.Version != "0.3.2" {
		t.Fatalf("304 cached release restore failed: %+v", snap304)
	}

	// 4. DownloadAndInstall streams APK, verifies SHA-256, prunes stale APK, and stops at PermissionNeeded.
	snapDL := mgr2.DownloadAndInstall(context.Background())
	if snapDL.Status != StatusPermissionNeeded {
		t.Fatalf("status after download without permission = %q (err=%q), want permission_needed", snapDL.Status, snapDL.ErrorMessage)
	}
	if snapDL.VerifiedSHA256 != apkDigest || snapDL.DownloadedAPKPath == "" {
		t.Fatalf("expected verified APK path & digest, got %+v", snapDL)
	}
	if _, err := os.Stat(staleAPK); !os.IsNotExist(err) {
		t.Fatal("expected stale cached APK to be pruned")
	}

	// 5. Opening Unknown Sources Settings grants permission and auto-continues into InstallAPK!
	snapPerm := mgr2.OpenInstallPermissionSettings(context.Background())
	if snapPerm.Status != StatusReadyToInstall {
		t.Fatalf("status after granting permission = %q (err=%q), want ready_to_install", snapPerm.Status, snapPerm.ErrorMessage)
	}
	if len(plat.installedPaths) != 1 || plat.installedPaths[0] != snapDL.DownloadedAPKPath {
		t.Fatalf("expected InstallAPK called with %q, got %v", snapDL.DownloadedAPKPath, plat.installedPaths)
	}

	// 6. Calling DownloadAndInstall again reuses the verified APK on disk without re-downloading.
	snapReuse := mgr2.DownloadAndInstall(context.Background())
	if snapReuse.Status != StatusReadyToInstall {
		t.Fatalf("reuse status = %q", snapReuse.Status)
	}
	if dlCalls.Load() != 1 {
		t.Fatalf("expected cached verified APK reuse (1 download), got %d downloads", dlCalls.Load())
	}
	if len(plat.installedPaths) != 2 {
		t.Fatalf("expected 2nd InstallAPK launch, got %d", len(plat.installedPaths))
	}
}

func TestSHA256MismatchDeletesFileAndRefusesInstall(t *testing.T) {
	t.Parallel()
	apkBytes := []byte("tampered-apk-bytes")
	expectedDigest := sha256Hex([]byte("original-legitimate-apk-bytes"))

	var serverURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/latest":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name": "v0.4.0",
				"assets": []map[string]any{
					{"name": "LingerX-0.4.0-android-arm64.apk", "size": len(apkBytes), "browser_download_url": serverURL + "/apk"},
					{"name": "SHA256SUMS.txt", "size": 100, "browser_download_url": serverURL + "/sums"},
				},
			})
		case "/sums":
			_, _ = fmt.Fprintf(w, "%s  LingerX-0.4.0-android-arm64.apk\n", expectedDigest)
		case "/apk":
			_, _ = w.Write(apkBytes)
		}
	}))
	defer srv.Close()
	serverURL = srv.URL

	cacheDir := t.TempDir()
	plat := &fakePlatform{
		appInfo: AppInfo{
			VersionName:    "0.3.1",
			PrimaryABI:     "arm64-v8a",
			SupportedABIs:  []string{"arm64-v8a"},
			CacheDir:       cacheDir,
			CanSelfInstall: true,
		},
		canInstall: true,
	}

	mgr := NewManager(Options{
		Platform:          plat,
		EndpointURL:       srv.URL + "/releases/latest",
		AllowInsecureHTTP: true,
		CacheDir:          cacheDir,
	})

	snap := mgr.CheckNow(context.Background())
	if snap.Status != StatusAvailable {
		t.Fatalf("CheckNow status = %q", snap.Status)
	}
	dlSnap := mgr.DownloadAndInstall(context.Background())
	if dlSnap.Status != StatusError || dlSnap.ErrorCode != ErrCodeChecksumMismatch {
		t.Fatalf("expected checksum_mismatch error, got status=%q code=%q msg=%q", dlSnap.Status, dlSnap.ErrorCode, dlSnap.ErrorMessage)
	}
	if len(plat.installedPaths) != 0 {
		t.Fatalf("InstallAPK MUST NOT be called on SHA-256 mismatch, got %v", plat.installedPaths)
	}
	entries, _ := os.ReadDir(UpdatesDir(cacheDir))
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".apk") || strings.HasSuffix(e.Name(), ".part") {
			t.Fatalf("tampered APK file left behind in cache: %s", e.Name())
		}
	}
}

func TestDownloadCancellationSizeLimitAndHTTPSOnly(t *testing.T) {
	t.Parallel()
	// 1. Plain HTTP rejected when AllowInsecureHTTP is false.
	if err := ValidateURL("http://example.com/app.apk", false); CodeOf(err) != ErrCodeInsecureURL {
		t.Fatalf("expected insecure_url error for http://, got %v", err)
	}

	// 2. MaxAPKBytes size limit enforced and cleaned up.
	bigPayload := bytes.Repeat([]byte("A"), 2048)
	bigSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(bigPayload)
	}))
	defer bigSrv.Close()

	cacheDir := t.TempDir()
	_, err := DownloadAndVerifyAPK(context.Background(), DownloadOptions{
		URL:       bigSrv.URL + "/big.apk",
		AssetName: "big.apk",
		Version:   "0.5.0",
		MaxBytes:  512,
		CacheDir:  cacheDir,
		AllowHTTP: true,
	})
	if CodeOf(err) != ErrCodeFileTooLarge {
		t.Fatalf("expected file_too_large, got %v", err)
	}

	// 3. Cancellation cleans up temp file and returns cleanly to StatusAvailable.
	started := make(chan struct{})
	blockCh := make(chan struct{})
	defer close(blockCh)

	var slowURL string
	slowSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/latest":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name": "v0.5.0",
				"assets": []map[string]any{
					{"name": "LingerX-0.5.0-android-arm64.apk", "size": 100000, "browser_download_url": slowURL + "/apk"},
				},
			})
		case "/apk":
			w.Header().Set("Content-Length", "100000")
			_, _ = w.Write([]byte("chunk1"))
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			select {
			case <-started:
			default:
				close(started)
			}
			select {
			case <-r.Context().Done():
			case <-blockCh:
			}
		}
	}))
	defer slowSrv.Close()
	slowURL = slowSrv.URL

	plat := &fakePlatform{
		appInfo: AppInfo{
			VersionName:    "0.3.1",
			PrimaryABI:     "arm64-v8a",
			SupportedABIs:  []string{"arm64-v8a"},
			CacheDir:       cacheDir,
			CanSelfInstall: true,
		},
		canInstall: true,
	}
	mgr := NewManager(Options{
		Platform:          plat,
		EndpointURL:       slowSrv.URL + "/releases/latest",
		AllowInsecureHTTP: true,
		CacheDir:          cacheDir,
	})
	mgr.CheckNow(context.Background())

	done := make(chan Snapshot, 1)
	go func() {
		done <- mgr.DownloadAndInstall(context.Background())
	}()
	<-started
	mgr.CancelDownload()
	cancelSnap := <-done
	if cancelSnap.Status != StatusAvailable || cancelSnap.ErrorCode != ErrCodeNone {
		t.Fatalf("expected clean StatusAvailable after cancel, got status=%q code=%q", cancelSnap.Status, cancelSnap.ErrorCode)
	}
}

func TestNoDowngradeSkipVersionAutoCheckToggleAndSignatureConflict(t *testing.T) {
	t.Parallel()
	releaseVer := "v0.3.1"
	var serverURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/latest":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name": releaseVer,
				"html_url": "https://github.com/oldwinter/linger/releases/tag/" + releaseVer,
				"assets": []map[string]any{
					{"name": "LingerX-android-arm64.apk", "size": 16, "browser_download_url": serverURL + "/apk"},
				},
			})
		case "/apk":
			_, _ = w.Write([]byte("0123456789abcdef"))
		}
	}))
	defer srv.Close()
	serverURL = srv.URL

	cacheDir := t.TempDir()
	var prefs config.UpdatePreferences
	plat := &fakePlatform{
		appInfo: AppInfo{
			VersionName:    "0.3.2", // Installed is newer than 0.3.1!
			PrimaryABI:     "arm64-v8a",
			SupportedABIs:  []string{"arm64-v8a"},
			CacheDir:       cacheDir,
			CanSelfInstall: true,
		},
		canInstall: true,
	}
	mgr := NewManager(Options{
		Platform:          plat,
		EndpointURL:       srv.URL + "/releases/latest",
		AllowInsecureHTTP: true,
		CacheDir:          cacheDir,
		LoadPrefs:         func() config.UpdatePreferences { return prefs },
		SavePrefs: func(p config.UpdatePreferences) error {
			prefs = p
			return nil
		},
	})

	// 1. Older release (0.3.1 vs installed 0.3.2) must report UpToDate (no downgrade prompt).
	if snap := mgr.CheckNow(context.Background()); snap.Status != StatusUpToDate {
		t.Fatalf("expected UpToDate when remote < current, got %+v", snap)
	}

	// 2. Equal release (0.3.2 vs 0.3.2) must also report UpToDate.
	releaseVer = "v0.3.2"
	if snap := mgr.CheckNow(context.Background()); snap.Status != StatusUpToDate {
		t.Fatalf("expected UpToDate when remote == current, got %+v", snap)
	}

	// 3. Newer release (0.3.3) -> SkipCurrentRelease hides banner & pending badge.
	releaseVer = "v0.3.3"
	snap := mgr.CheckNow(context.Background())
	if snap.Status != StatusAvailable || !snap.HasBannerUpdate() {
		t.Fatalf("expected Available + banner for 0.3.3, got %+v", snap)
	}
	if err := mgr.SkipCurrentRelease(); err != nil {
		t.Fatalf("SkipCurrentRelease: %v", err)
	}
	if prefs.SkippedVersion != "0.3.3" {
		t.Fatalf("persisted SkippedVersion = %q, want 0.3.3", prefs.SkippedVersion)
	}
	afterSkip := mgr.Snapshot()
	if !afterSkip.IsReleaseSkipped() || afterSkip.HasBannerUpdate() || afterSkip.HasPendingUpdate() {
		t.Fatalf("skipped release must suppress banner and pending badge: %+v", afterSkip)
	}

	// 4. Newer version (0.3.4) supersedes skipped 0.3.3.
	releaseVer = "v0.3.4"
	snap34 := mgr.CheckNow(context.Background())
	if snap34.IsReleaseSkipped() || !snap34.HasBannerUpdate() {
		t.Fatalf("expected 0.3.4 to supersede skipped 0.3.3: %+v", snap34)
	}

	// 5. SignatureConflict error from Android installer is cleanly surfaced.
	plat.installErr = newUpdateError(ErrCodeSignatureConflict, "signing key differs", errors.New("signature mismatch"))
	errSnap := mgr.DownloadAndInstall(context.Background())
	if errSnap.Status != StatusError || errSnap.ErrorCode != ErrCodeSignatureConflict {
		t.Fatalf("expected signature_conflict error, got status=%q code=%q", errSnap.Status, errSnap.ErrorCode)
	}

	// 6. Disabling auto-check suppresses background check while manual CheckNow still works.
	if err := mgr.SetAutoCheckEnabled(false); err != nil {
		t.Fatalf("SetAutoCheckEnabled: %v", err)
	}
	if !prefs.AutoCheckDisabled {
		t.Fatal("expected AutoCheckDisabled persisted")
	}
	if err := mgr.OpenReleasePage(); err != nil {
		t.Fatalf("OpenReleasePage: %v", err)
	}
	if len(plat.openedURLs) != 1 || !strings.Contains(plat.openedURLs[0], "v0.3.4") {
		t.Fatalf("unexpected opened URLs: %v", plat.openedURLs)
	}
}

func TestRateLimitAndNonAndroidGate(t *testing.T) {
	t.Parallel()
	var hits atomic.Int32
	rateSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("X-RateLimit-Remaining", "0")
		w.WriteHeader(http.StatusForbidden)
	}))
	defer rateSrv.Close()

	// 1. Non-Android / iOS (CanSelfInstall=false) must never issue update HTTP requests.
	nonAndroidPlat := &fakePlatform{
		appInfo: AppInfo{
			VersionName:    "0.3.1",
			CanSelfInstall: false,
		},
	}
	nonAndroidMgr := NewManager(Options{
		Platform:          nonAndroidPlat,
		EndpointURL:       rateSrv.URL,
		AllowInsecureHTTP: true,
		CacheDir:          t.TempDir(),
	})
	if bg := nonAndroidMgr.CheckBackground(context.Background()); bg.Status != StatusIdle || bg.HasPendingUpdate() || bg.HasBannerUpdate() {
		t.Fatalf("non-Android CheckBackground should stay idle with no update flags, got %+v", bg)
	}
	if man := nonAndroidMgr.CheckNow(context.Background()); man.Status != StatusIdle || man.HasPendingUpdate() || man.HasBannerUpdate() {
		t.Fatalf("non-Android CheckNow should stay idle with no update flags, got %+v", man)
	}
	if hits.Load() != 0 {
		t.Fatalf("expected 0 HTTP requests on non-Android/iOS platform, got %d", hits.Load())
	}

	// 2. Android (CanSelfInstall=true) rate-limit behavior: silent background, explicit manual error.
	androidPlat := &fakePlatform{
		appInfo: AppInfo{
			VersionName:    "0.3.1",
			PrimaryABI:     "arm64-v8a",
			SupportedABIs:  []string{"arm64-v8a"},
			CanSelfInstall: true,
		},
	}
	androidMgr := NewManager(Options{
		Platform:          androidPlat,
		EndpointURL:       rateSrv.URL,
		AllowInsecureHTTP: true,
		CacheDir:          t.TempDir(),
	})

	bg := androidMgr.CheckBackground(context.Background())
	if bg.Status != StatusIdle {
		t.Fatalf("expected silent StatusIdle on background rate limit, got %q", bg.Status)
	}

	man := androidMgr.CheckNow(context.Background())
	if man.Status != StatusError || man.ErrorCode != ErrCodeRateLimited {
		t.Fatalf("expected rate_limited on manual check, got status=%q code=%q", man.Status, man.ErrorCode)
	}
}

func TestOnAppResumedAutoInstallsAfterExternalPermissionGrant(t *testing.T) {
	t.Parallel()
	apkBytes := []byte("verified-apk-contents-for-resume")
	apkDigest := sha256Hex(apkBytes)
	var serverURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/latest":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name": "v0.3.5",
				"assets": []map[string]any{
					{"name": "LingerX-0.3.5-android-arm64.apk", "size": len(apkBytes), "browser_download_url": serverURL + "/apk"},
					{"name": "SHA256SUMS.txt", "size": 100, "browser_download_url": serverURL + "/sums"},
				},
			})
		case "/sums":
			_, _ = fmt.Fprintf(w, "%s  LingerX-0.3.5-android-arm64.apk\n", apkDigest)
		case "/apk":
			_, _ = w.Write(apkBytes)
		}
	}))
	defer srv.Close()
	serverURL = srv.URL

	cacheDir := t.TempDir()
	plat := &fakePlatform{
		appInfo: AppInfo{
			VersionName:    "0.3.1",
			PrimaryABI:     "arm64-v8a",
			SupportedABIs:  []string{"arm64-v8a"},
			CacheDir:       cacheDir,
			CanSelfInstall: true,
		},
		canInstall:        false,
		settingsGrantNext: false, // Simulates Settings returning before user finished granting, then toggling externally.
	}
	mgr := NewManager(Options{
		Platform:          plat,
		EndpointURL:       srv.URL + "/releases/latest",
		AllowInsecureHTTP: true,
		CacheDir:          cacheDir,
	})
	mgr.CheckNow(context.Background())
	if s := mgr.DownloadAndInstall(context.Background()); s.Status != StatusPermissionNeeded {
		t.Fatalf("want permission_needed, got %q", s.Status)
	}
	if s := mgr.OpenInstallPermissionSettings(context.Background()); s.Status != StatusPermissionNeeded {
		t.Fatalf("still want permission_needed, got %q", s.Status)
	}
	// User grants permission and switches back to LingerX.
	plat.mu.Lock()
	plat.canInstall = true
	plat.mu.Unlock()
	resumed := mgr.OnAppResumed(context.Background())
	if resumed.Status != StatusReadyToInstall {
		t.Fatalf("want ready_to_install after resume, got %q (err=%q)", resumed.Status, resumed.ErrorMessage)
	}
	if len(plat.installedPaths) != 1 {
		t.Fatalf("expected auto-install on resume, got %d installs", len(plat.installedPaths))
	}
}

func TestValidateURLAndHTTPSRedirectDowngradeRejection(t *testing.T) {
	t.Parallel()
	badURLs := []string{
		"",
		"https://",
		"https:///path/app.apk",
		"https://user:pass@github.com/oldwinter/linger/releases/download/v1.0.0/app.apk",
		"https://github.com/app.apk\r\nX-Injected: 1",
		"https://github.com/app with space.apk",
		"javascript:alert(1)",
		"file:///etc/passwd",
		"http://github.com/app.apk",
	}
	for _, raw := range badURLs {
		if err := ValidateURL(raw, false); CodeOf(err) != ErrCodeInsecureURL {
			t.Errorf("ValidateURL(%q, false) = %v (code=%q), want insecure_url", raw, err, CodeOf(err))
		}
	}
	// Even with allowHTTP=true, empty host, userinfo, and control chars must be rejected.
	for _, raw := range []string{"http://", "http://user:secret@127.0.0.1/app.apk", "http://127.0.0.1/a\nb"} {
		if err := ValidateURL(raw, true); CodeOf(err) != ErrCodeInsecureURL {
			t.Errorf("ValidateURL(%q, true) = %v, want insecure_url", raw, err)
		}
	}

	// HTTPS -> HTTP redirect downgrade must be rejected even when AllowHTTP is true.
	plainTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("downgraded-apk-bytes"))
	}))
	defer plainTarget.Close()

	tlsRedirector := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, plainTarget.URL+"/app.apk", http.StatusFound)
	}))
	defer tlsRedirector.Close()

	_, err := DownloadAndVerifyAPK(context.Background(), DownloadOptions{
		Client:    tlsRedirector.Client(),
		URL:       tlsRedirector.URL + "/app.apk",
		AssetName: "app.apk",
		Version:   "0.6.0",
		CacheDir:  t.TempDir(),
		AllowHTTP: true,
	})
	if CodeOf(err) != ErrCodeInsecureURL {
		t.Fatalf("expected ErrCodeInsecureURL on HTTPS->HTTP redirect downgrade, got %v", err)
	}

	// Malicious html_url in release JSON falls back to DefaultReleasePageURL.
	var srvURL string
	badHTMLSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"tag_name": "v0.6.0",
			"html_url": "javascript:alert(1)",
			"assets": []map[string]any{
				{"name": "LingerX-0.6.0-android-arm64.apk", "size": 10, "browser_download_url": srvURL + "/apk"},
			},
		})
	}))
	defer badHTMLSrv.Close()
	srvURL = badHTMLSrv.URL

	res, err := FetchLatestRelease(context.Background(), nil, badHTMLSrv.URL, "0.5.0", "", nil, []string{"arm64-v8a"}, true, true)
	if err != nil {
		t.Fatalf("FetchLatestRelease: %v", err)
	}
	if res.Release.HTMLURL != DefaultReleasePageURL {
		t.Fatalf("HTMLURL = %q, want %q", res.Release.HTMLURL, DefaultReleasePageURL)
	}
}

func TestParseSHA256SumsPathTraversalDuplicatesAndLongLines(t *testing.T) {
	t.Parallel()
	hashA := strings.Repeat("a", 64)
	hashB := strings.Repeat("b", 64)

	// Path traversal and subdirectory entries must NEVER match a bare asset name.
	traversalSums := fmt.Sprintf(`
%s  ../evil/LingerX-0.4.0-android-arm64.apk
%s  nested/LingerX-0.4.0-android-arm64.apk
%s  ..\LingerX-0.4.0-android-arm64.apk
`, hashA, hashA, hashA)
	if got, ok := ParseSHA256Sums(traversalSums, "LingerX-0.4.0-android-arm64.apk"); ok {
		t.Fatalf("expected path-traversal checksum entries rejected, got %q", got)
	}
	// Asset names containing path traversal must also be rejected.
	if got, ok := ParseSHA256Sums(hashA+"  LingerX.apk\n", "../LingerX.apk"); ok {
		t.Fatalf("expected traversal assetName rejected, got %q", got)
	}

	// Conflicting duplicate entries for the same asset must fail closed.
	conflicting := fmt.Sprintf("%s  LingerX-0.4.0-android-arm64.apk\n%s  ./LingerX-0.4.0-android-arm64.apk\n", hashA, hashB)
	if got, ok := ParseSHA256Sums(conflicting, "LingerX-0.4.0-android-arm64.apk"); ok {
		t.Fatalf("expected conflicting duplicate checksums rejected, got %q", got)
	}

	// Identical duplicate entries (different hex case) succeed cleanly.
	identical := fmt.Sprintf("%s  LingerX-0.4.0-android-arm64.apk\n%s *./LingerX-0.4.0-android-arm64.apk\n", strings.ToUpper(hashA), hashA)
	if got, ok := ParseSHA256Sums(identical, "LingerX-0.4.0-android-arm64.apk"); !ok || got != hashA {
		t.Fatalf("expected identical duplicates accepted, got (%q, %v)", got, ok)
	}

	// Entries following a >64 KiB comment line must still be parsed.
	longComment := "# " + strings.Repeat("x", 80*1024) + "\n" + hashB + "  LingerX-0.4.0-android-arm64.apk\n"
	if got, ok := ParseSHA256Sums(longComment, "LingerX-0.4.0-android-arm64.apk"); !ok || got != hashB {
		t.Fatalf("expected entry after >64KiB line parsed, got (%q, %v)", got, ok)
	}
}

func TestDownloadAndVerifyAPKRejectsSymlinkReuse(t *testing.T) {
	t.Parallel()
	apkBytes := []byte("real-verified-apk-payload")
	apkDigest := sha256Hex(apkBytes)

	var dlCount atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		dlCount.Add(1)
		_, _ = w.Write(apkBytes)
	}))
	defer srv.Close()

	cacheDir := t.TempDir()
	outsideFile := filepath.Join(t.TempDir(), "outside.apk")
	if err := os.WriteFile(outsideFile, apkBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(UpdatesDir(cacheDir), 0o700); err != nil {
		t.Fatal(err)
	}
	target := TargetAPKPath(cacheDir, "0.6.1", "LingerX-0.6.1-android-arm64.apk")
	if err := os.Symlink(outsideFile, target); err != nil {
		t.Skipf("symlink unsupported: %v", err)
	}

	res, err := DownloadAndVerifyAPK(context.Background(), DownloadOptions{
		URL:            srv.URL + "/apk",
		AssetName:      "LingerX-0.6.1-android-arm64.apk",
		Version:        "0.6.1",
		ExpectedSHA256: apkDigest,
		CacheDir:       cacheDir,
		AllowHTTP:      true,
	})
	if err != nil {
		t.Fatalf("DownloadAndVerifyAPK: %v", err)
	}
	if res.Reused || dlCount.Load() != 1 {
		t.Fatalf("symlink must not be reused; reused=%v dlCount=%d", res.Reused, dlCount.Load())
	}
	info, err := os.Lstat(target)
	if err != nil || !info.Mode().IsRegular() {
		t.Fatalf("expected regular file after replacing symlink, got info=%v err=%v", info, err)
	}
}

func TestManagerConcurrentCheckDownloadSkipAndPrefsRaceSafe(t *testing.T) {
	t.Parallel()
	apkBytes := bytes.Repeat([]byte("APK-RACE-SAFE-PAYLOAD-"), 512)
	apkDigest := sha256Hex(apkBytes)

	var (
		dlCount    atomic.Int32
		checkCount atomic.Int32
		serverURL  string
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/latest":
			checkCount.Add(1)
			time.Sleep(15 * time.Millisecond)
			w.Header().Set("ETag", `"etag-race"`)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name": "v0.9.0",
				"html_url": "https://github.com/oldwinter/linger/releases/tag/v0.9.0",
				"assets": []map[string]any{
					{"name": "LingerX-0.9.0-android-arm64.apk", "size": len(apkBytes), "browser_download_url": serverURL + "/apk"},
					{"name": "SHA256SUMS.txt", "size": 100, "browser_download_url": serverURL + "/sums"},
				},
			})
		case "/sums":
			_, _ = fmt.Fprintf(w, "%s  LingerX-0.9.0-android-arm64.apk\n", apkDigest)
		case "/apk":
			dlCount.Add(1)
			time.Sleep(25 * time.Millisecond)
			_, _ = w.Write(apkBytes)
		}
	}))
	defer srv.Close()
	serverURL = srv.URL

	cacheDir := t.TempDir()
	var prefsMu sync.Mutex
	prefs := config.UpdatePreferences{}
	plat := &fakePlatform{
		appInfo: AppInfo{
			VersionName:    "0.3.1",
			PrimaryABI:     "arm64-v8a",
			SupportedABIs:  []string{"arm64-v8a"},
			CacheDir:       cacheDir,
			CanSelfInstall: true,
		},
		canInstall: true,
	}
	mgr := NewManager(Options{
		Platform:          plat,
		EndpointURL:       srv.URL + "/releases/latest",
		AllowInsecureHTTP: true,
		CacheDir:          cacheDir,
		LoadPrefs: func() config.UpdatePreferences {
			prefsMu.Lock()
			defer prefsMu.Unlock()
			return prefs
		},
		SavePrefs: func(p config.UpdatePreferences) error {
			time.Sleep(2 * time.Millisecond)
			prefsMu.Lock()
			prefs = p
			prefsMu.Unlock()
			return nil
		},
	})

	// 1. Concurrent CheckBackground + CheckNow must serialize without overlapping HTTP checks.
	var checkWG sync.WaitGroup
	for range 6 {
		checkWG.Add(1)
		go func() {
			defer checkWG.Done()
			mgr.CheckBackground(context.Background())
		}()
	}
	checkWG.Wait()
	if snap := mgr.Snapshot(); snap.Status != StatusAvailable || snap.Release == nil || snap.Release.Version != "0.9.0" {
		t.Fatalf("unexpected snapshot after concurrent checks: %+v", snap)
	}
	if got := checkCount.Load(); got != 1 {
		t.Fatalf("expected 1 serialized release check, got %d", got)
	}

	// 2. Concurrent DownloadAndInstall calls must NOT run duplicate downloads.
	var dlWG sync.WaitGroup
	for range 6 {
		dlWG.Add(1)
		go func() {
			defer dlWG.Done()
			mgr.DownloadAndInstall(context.Background())
		}()
	}
	dlWG.Wait()
	if got := dlCount.Load(); got != 1 {
		t.Fatalf("expected exactly 1 APK download across concurrent DownloadAndInstall calls, got %d", got)
	}
	if snap := mgr.Snapshot(); snap.Status != StatusReadyToInstall {
		t.Fatalf("expected StatusReadyToInstall, got %+v", snap)
	}

	// 3. Concurrent SkipCurrentRelease + SetAutoCheckEnabled must preserve both preference writes.
	var prefWG sync.WaitGroup
	prefWG.Add(2)
	go func() {
		defer prefWG.Done()
		_ = mgr.SkipCurrentRelease()
	}()
	go func() {
		defer prefWG.Done()
		_ = mgr.SetAutoCheckEnabled(false)
	}()
	prefWG.Wait()

	prefsMu.Lock()
	finalPrefs := prefs
	prefsMu.Unlock()
	if finalPrefs.SkippedVersion != "0.9.0" || !finalPrefs.AutoCheckDisabled {
		t.Fatalf("lost preference update under concurrent writes: %+v", finalPrefs)
	}
}

func TestRefreshAppInfoSuppressesRedundantNotifications(t *testing.T) {
	t.Parallel()
	plat := &fakePlatform{
		appInfo: AppInfo{
			VersionName:    "0.3.2",
			VersionCode:    32,
			PrimaryABI:     "arm64-v8a",
			SupportedABIs:  []string{"arm64-v8a"},
			CanSelfInstall: true,
		},
	}
	var notifyCount atomic.Int32
	mgr := NewManager(Options{
		Platform: plat,
		CacheDir: t.TempDir(),
		OnChange: func(_ Snapshot) {
			notifyCount.Add(1)
		},
	})
	defer mgr.Close()

	// First refresh changes version/ABI/CanSelfInstall from defaults -> notifies once.
	mgr.RefreshAppInfo(context.Background())
	if got := notifyCount.Load(); got != 1 {
		t.Fatalf("expected 1 notification on initial changed RefreshAppInfo, got %d", got)
	}

	// Second refresh with identical AppInfo must not trigger redundant UI repaints.
	mgr.RefreshAppInfo(context.Background())
	if got := notifyCount.Load(); got != 1 {
		t.Fatalf("expected unchanged RefreshAppInfo to suppress redundant notify, got %d", got)
	}

	// Updating install permission triggers a fresh notification.
	plat.canInstall = true
	mgr.RefreshAppInfo(context.Background())
	if got := notifyCount.Load(); got != 2 {
		t.Fatalf("expected permission state change to emit notify, got %d", got)
	}
}

func TestMatchAPKAssetForProfilePreservesOfflineFullAndFlagsFallback(t *testing.T) {
	t.Parallel()
	v061Assets := []ReleaseAsset{
		{Name: "LingerX-0.6.1-android-arm64-offline-full.apk", DownloadURL: "https://example.com/full.apk", Size: 17500000},
		{Name: "LingerX-0.6.1-android-arm64-voice-pack.apk", DownloadURL: "https://example.com/vp.apk", Size: 6700000},
		{Name: "LingerX-0.6.1-android-arm64.apk", DownloadURL: "https://example.com/slim.apk", Size: 10800000},
	}

	// Offline-full build must select offline-full APK with no downgrade warning.
	fullRes := MatchAPKAssetForProfile(v061Assets, []string{"arm64-v8a"}, true, true)
	if fullRes.Asset == nil || fullRes.Asset.Name != "LingerX-0.6.1-android-arm64-offline-full.apk" {
		t.Fatalf("offline-full match = %+v, want offline-full APK", fullRes)
	}
	if fullRes.Variant != BuildProfileOfflineFull || fullRes.FallbackToSlim {
		t.Fatalf("offline-full metadata = %+v, want variant=offline-full fallback=false", fullRes)
	}

	// Slim build continues selecting slim APK.
	slimRes := MatchAPKAssetForProfile(v061Assets, []string{"arm64-v8a"}, true, false)
	if slimRes.Asset == nil || slimRes.Asset.Name != "LingerX-0.6.1-android-arm64.apk" {
		t.Fatalf("slim match = %+v, want slim APK", slimRes)
	}
	if slimRes.Variant != BuildProfileSlim || slimRes.FallbackToSlim {
		t.Fatalf("slim metadata = %+v, want variant=slim fallback=false", slimRes)
	}

	// Offline-full build encountering a slim-only release falls back explicitly with FallbackToSlim=true.
	slimOnlyAssets := []ReleaseAsset{
		{Name: "LingerX-0.6.1-android-arm64-voice-pack.apk", DownloadURL: "https://example.com/vp.apk", Size: 6700000},
		{Name: "LingerX-0.6.1-android-arm64.apk", DownloadURL: "https://example.com/slim.apk", Size: 10800000},
	}
	fallbackRes := MatchAPKAssetForProfile(slimOnlyAssets, []string{"arm64-v8a"}, true, true)
	if fallbackRes.Asset == nil || fallbackRes.Asset.Name != "LingerX-0.6.1-android-arm64.apk" {
		t.Fatalf("slim fallback match = %+v, want slim APK", fallbackRes)
	}
	if fallbackRes.Variant != BuildProfileSlim || !fallbackRes.FallbackToSlim {
		t.Fatalf("slim fallback metadata = %+v, want variant=slim fallback=true", fallbackRes)
	}

	// Offline-full build on incompatible ABI must still reject under strictABI.
	if mismatch := MatchAPKAssetForProfile(v061Assets, []string{"x86_64"}, true, true); mismatch.Asset != nil {
		t.Fatalf("expected nil for x86_64 against arm64-only assets, got %+v", mismatch)
	}
}

func TestManagerOfflineFullSelectionAndReleaseCacheIsolation(t *testing.T) {
	t.Parallel()
	slimBytes := bytes.Repeat([]byte("SLIM-APK-"), 512)
	fullBytes := bytes.Repeat([]byte("FULL-APK-VOICE-"), 512)
	slimSHA := sha256Hex(slimBytes)
	fullSHA := sha256Hex(fullBytes)

	var (
		includeFull atomic.Bool
		apiCalls    atomic.Int32
	)
	includeFull.Store(true)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/latest":
			apiCalls.Add(1)
			etag := `"etag-v061-full"`
			if !includeFull.Load() {
				etag = `"etag-v061-slim-only"`
			}
			if r.Header.Get("If-None-Match") == etag {
				w.Header().Set("ETag", etag)
				w.WriteHeader(http.StatusNotModified)
				return
			}
			assets := []map[string]any{
				{
					"name":                 "LingerX-0.6.1-android-arm64.apk",
					"size":                 len(slimBytes),
					"browser_download_url": "http://" + r.Host + "/slim.apk",
				},
				{
					"name":                 "LingerX-0.6.1-android-arm64-voice-pack.apk",
					"size":                 1024,
					"browser_download_url": "http://" + r.Host + "/vp.apk",
				},
				{
					"name":                 "SHA256SUMS.txt",
					"size":                 256,
					"browser_download_url": "http://" + r.Host + "/SHA256SUMS.txt",
				},
			}
			if includeFull.Load() {
				assets = append([]map[string]any{{
					"name":                 "LingerX-0.6.1-android-arm64-offline-full.apk",
					"size":                 len(fullBytes),
					"browser_download_url": "http://" + r.Host + "/full.apk",
				}}, assets...)
			}
			w.Header().Set("ETag", etag)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name": "v0.6.1",
				"name":     "LingerX 0.6.1",
				"html_url": "https://github.com/oldwinter/linger/releases/tag/v0.6.1",
				"assets":   assets,
			})
		case "/SHA256SUMS.txt":
			fmt.Fprintf(w, "%s  LingerX-0.6.1-android-arm64.apk\n%s  LingerX-0.6.1-android-arm64-offline-full.apk\n", slimSHA, fullSHA)
		case "/full.apk":
			_, _ = w.Write(fullBytes)
		case "/slim.apk":
			_, _ = w.Write(slimBytes)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	sharedCache := t.TempDir()
	var savedPrefs config.UpdatePreferences

	// 1. Seed disk release cache using a slim build first.
	slimMgr := NewManager(Options{
		Platform: &fakePlatform{
			appInfo: AppInfo{
				VersionName:            "0.6.0",
				VersionCode:            1000600,
				PrimaryABI:             "arm64-v8a",
				SupportedABIs:          []string{"arm64-v8a"},
				CanSelfInstall:         true,
				VoiceNativeLibsBundled: false,
				BuildProfile:           BuildProfileSlim,
			},
			canInstall: true,
		},
		EndpointURL:       srv.URL + "/releases/latest",
		AllowInsecureHTTP: true,
		CacheDir:          sharedCache,
		LoadPrefs:         func() config.UpdatePreferences { return savedPrefs },
		SavePrefs:         func(p config.UpdatePreferences) error { savedPrefs = p; return nil },
	})
	defer slimMgr.Close()
	slimSnap := slimMgr.CheckNow(context.Background())
	if slimSnap.Release == nil || slimSnap.Release.APKAsset == nil || slimSnap.Release.APKAsset.Name != "LingerX-0.6.1-android-arm64.apk" {
		t.Fatalf("slim check selected unexpected APK: %+v", slimSnap.Release)
	}

	// 2. An offline-full manager sharing the same cache & ETag must NOT reuse the slim cache entry;
	// it must re-fetch and select the offline-full APK + SHA-256.
	fullMgr := NewManager(Options{
		Platform: &fakePlatform{
			appInfo: AppInfo{
				VersionName:            "0.6.0",
				VersionCode:            1000600,
				PrimaryABI:             "arm64-v8a",
				SupportedABIs:          []string{"arm64-v8a"},
				CanSelfInstall:         true,
				VoiceNativeLibsBundled: true,
				BuildProfile:           BuildProfileOfflineFull,
			},
			canInstall: true,
		},
		EndpointURL:       srv.URL + "/releases/latest",
		AllowInsecureHTTP: true,
		CacheDir:          sharedCache,
		LoadPrefs:         func() config.UpdatePreferences { return savedPrefs },
		SavePrefs:         func(p config.UpdatePreferences) error { savedPrefs = p; return nil },
	})
	defer fullMgr.Close()
	fullSnap := fullMgr.CheckNow(context.Background())
	if fullSnap.BuildProfile != BuildProfileOfflineFull {
		t.Fatalf("expected snapshot BuildProfile=offline-full, got %q", fullSnap.BuildProfile)
	}
	if fullSnap.Release == nil || fullSnap.Release.APKAsset == nil || fullSnap.Release.APKAsset.Name != "LingerX-0.6.1-android-arm64-offline-full.apk" {
		t.Fatalf("offline-full check selected unexpected APK: %+v", fullSnap.Release)
	}
	if fullSnap.Release.APKVariant != BuildProfileOfflineFull || fullSnap.Release.VariantFallbackToSlim {
		t.Fatalf("offline-full release metadata mismatch: %+v", fullSnap.Release)
	}
	if fullSnap.Release.ExpectedSHA256 != fullSHA {
		t.Fatalf("expected full APK sha256 %s, got %s", fullSHA, fullSnap.Release.ExpectedSHA256)
	}

	// 3. When a release publishes only slim, offline-full surfaces VariantFallbackToSlim=true.
	includeFull.Store(false)
	fallbackSnap := fullMgr.CheckNow(context.Background())
	if fallbackSnap.Release == nil || fallbackSnap.Release.APKAsset == nil || fallbackSnap.Release.APKAsset.Name != "LingerX-0.6.1-android-arm64.apk" {
		t.Fatalf("slim fallback check selected unexpected APK: %+v", fallbackSnap.Release)
	}
	if !fallbackSnap.Release.VariantFallbackToSlim || fallbackSnap.Release.APKVariant != BuildProfileSlim {
		t.Fatalf("expected VariantFallbackToSlim=true & APKVariant=slim, got %+v", fallbackSnap.Release)
	}
	if apiCalls.Load() < 3 {
		t.Fatalf("expected at least 3 release API calls (slim, offline-full cache miss, fallback), got %d", apiCalls.Load())
	}
}

func TestFetchLatestReleaseForProfileResolvesCompanionPacksOfflineFullAPK(t *testing.T) {
	t.Parallel()
	slimBytes := []byte("slim-v090-apk")
	fullBytes := []byte("offline-full-v090-apk")
	slimSHA := sha256Hex(slimBytes)
	fullSHA := sha256Hex(fullBytes)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/latest":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name":   "v0.9.0",
				"name":       "LingerX 0.9.0",
				"prerelease": false,
				"html_url":   "https://github.com/oldwinter/linger/releases/tag/v0.9.0",
				"assets": []map[string]any{
					{
						"name":                 "LingerX-0.9.0-android-arm64.apk",
						"size":                 len(slimBytes),
						"browser_download_url": "http://" + r.Host + "/main/slim.apk",
					},
					{
						"name":                 "SHA256SUMS.txt",
						"size":                 128,
						"browser_download_url": "http://" + r.Host + "/main/SHA256SUMS.txt",
					},
				},
			})
		case "/releases/tags/packs-v0.9.0":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name":   "packs-v0.9.0",
				"name":       "LingerX 0.9.0 Packs & Offline Installers",
				"prerelease": true,
				"html_url":   "https://github.com/oldwinter/linger/releases/tag/packs-v0.9.0",
				"assets": []map[string]any{
					{
						"name":                 "LingerX-0.9.0-android-arm64-offline-full.apk",
						"size":                 len(fullBytes),
						"browser_download_url": "http://" + r.Host + "/packs/full.apk",
					},
					{
						"name":                 "LingerX-0.9.0-android-arm64-voice-pack.apk",
						"size":                 1024,
						"browser_download_url": "http://" + r.Host + "/packs/vp.apk",
					},
					{
						"name":                 "SHA256SUMS.txt",
						"size":                 128,
						"browser_download_url": "http://" + r.Host + "/packs/SHA256SUMS.txt",
					},
				},
			})
		case "/main/SHA256SUMS.txt":
			fmt.Fprintf(w, "%s  LingerX-0.9.0-android-arm64.apk\n", slimSHA)
		case "/packs/SHA256SUMS.txt":
			fmt.Fprintf(w, "%s  LingerX-0.9.0-android-arm64-offline-full.apk\n", fullSHA)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	// Slim client resolves slim APK from v0.9.0 and verifies against v0.9.0 SHA256SUMS.txt.
	slimRes, err := FetchLatestReleaseForProfile(
		context.Background(),
		srv.Client(),
		srv.URL+"/releases/latest",
		"0.8.0",
		"",
		nil,
		[]string{"arm64-v8a"},
		true,
		false,
		true,
	)
	if err != nil {
		t.Fatalf("slim fetch failed: %v", err)
	}
	if slimRes.Release == nil || slimRes.Release.APKAsset == nil || slimRes.Release.APKAsset.Name != "LingerX-0.9.0-android-arm64.apk" {
		t.Fatalf("expected slim APK from main release, got %+v", slimRes.Release)
	}
	if slimRes.Release.ExpectedSHA256 != slimSHA {
		t.Fatalf("expected slim sha %s, got %s", slimSHA, slimRes.Release.ExpectedSHA256)
	}

	// Offline-full client resolves offline-full APK from companion packs-v0.9.0 without falling back to slim.
	fullRes, err := FetchLatestReleaseForProfile(
		context.Background(),
		srv.Client(),
		srv.URL+"/releases/latest",
		"0.8.0",
		"",
		nil,
		[]string{"arm64-v8a"},
		true,
		true,
		true,
	)
	if err != nil {
		t.Fatalf("offline-full fetch failed: %v", err)
	}
	if fullRes.Release == nil || fullRes.Release.APKAsset == nil || fullRes.Release.APKAsset.Name != "LingerX-0.9.0-android-arm64-offline-full.apk" {
		t.Fatalf("expected offline-full APK from companion packs release, got %+v", fullRes.Release)
	}
	if fullRes.Release.APKVariant != BuildProfileOfflineFull || fullRes.Release.VariantFallbackToSlim {
		t.Fatalf("expected offline-full variant without fallback, got %+v", fullRes.Release)
	}
	if fullRes.Release.ExpectedSHA256 != fullSHA {
		t.Fatalf("expected offline-full sha %s, got %s", fullSHA, fullRes.Release.ExpectedSHA256)
	}
	if !strings.HasSuffix(fullRes.Release.ChecksumsURL, "/packs/SHA256SUMS.txt") {
		t.Fatalf("expected companion packs SHA256SUMS.txt, got %q", fullRes.Release.ChecksumsURL)
	}
}

func TestMatchAPKAssetExcludesInferPackSplitAPKs(t *testing.T) {
	// Release workflow publishes LingerX-<ver>-android-arm64-infer-pack-base.apk,
	// and build-android-infer-pack.sh defaults to lingerx-android-infer-pack-base-<abi>-v<ver>.apk.
	// Because '-' (45) sorts before '.' (46), infer-pack splits sort ahead of the base APK.
	releaseAssets := []ReleaseAsset{
		{Name: "LingerX-0.9.0-android-arm64-infer-pack-base.apk", DownloadURL: "https://example.com/infer-base.apk", Size: 18500000},
		{Name: "LingerX-0.9.0-android-arm64-infer-pack-hexagon.apk", DownloadURL: "https://example.com/infer-hex.apk", Size: 22000000},
		{Name: "LingerX-0.9.0-android-arm64-offline-full.apk", DownloadURL: "https://example.com/full.apk", Size: 17500000},
		{Name: "LingerX-0.9.0-android-arm64-voice-pack.apk", DownloadURL: "https://example.com/vp.apk", Size: 6700000},
		{Name: "LingerX-0.9.0-android-arm64.apk", DownloadURL: "https://example.com/slim.apk", Size: 10800000},
	}
	if m := MatchAPKAsset(releaseAssets, []string{"arm64-v8a"}, true); m == nil || m.Name != "LingerX-0.9.0-android-arm64.apk" {
		t.Fatalf("strictABI slim match with infer-pack present = %+v, want LingerX-0.9.0-android-arm64.apk", m)
	}
	if m := MatchAPKAsset(releaseAssets, nil, false); m == nil || m.Name != "LingerX-0.9.0-android-arm64.apk" {
		t.Fatalf("non-Android match with infer-pack present = %+v, want LingerX-0.9.0-android-arm64.apk", m)
	}

	// Default script filename format with infer-pack preceding base APK.
	scriptNamedAssets := []ReleaseAsset{
		{Name: "lingerx-android-infer-pack-base-arm64-v8a-v0.9.0.apk", DownloadURL: "https://example.com/infer-script.apk", Size: 18500000},
		{Name: "lingerx-android-infer_pack_base_arm64-v0.9.0.apk", DownloadURL: "https://example.com/infer-underscore.apk", Size: 18500000},
		{Name: "LingerX-0.9.0-android-arm64-v8a.apk", DownloadURL: "https://example.com/base.apk", Size: 10800000},
	}
	if m := MatchAPKAsset(scriptNamedAssets, []string{"arm64-v8a"}, true); m == nil || m.Name != "LingerX-0.9.0-android-arm64-v8a.apk" {
		t.Fatalf("script-named infer-pack match = %+v, want LingerX-0.9.0-android-arm64-v8a.apk", m)
	}

	// Offline-full fallback on a release containing infer-pack + slim must pick slim, never infer-pack.
	fallbackAssets := []ReleaseAsset{
		{Name: "LingerX-0.9.0-android-arm64-infer-pack-base.apk", DownloadURL: "https://example.com/infer-base.apk", Size: 18500000},
		{Name: "LingerX-0.9.0-android-arm64.apk", DownloadURL: "https://example.com/slim.apk", Size: 10800000},
	}
	fallbackRes := MatchAPKAssetForProfile(fallbackAssets, []string{"arm64-v8a"}, true, true)
	if fallbackRes.Asset == nil || fallbackRes.Asset.Name != "LingerX-0.9.0-android-arm64.apk" || !fallbackRes.FallbackToSlim {
		t.Fatalf("offline-full fallback with infer-pack = %+v, want slim APK with FallbackToSlim=true", fallbackRes)
	}

	// A release containing only companion split APKs (infer-pack / voice-pack) must match nil.
	onlyInferPacks := []ReleaseAsset{
		{Name: "LingerX-0.9.0-android-arm64-infer-pack-base.apk", DownloadURL: "https://example.com/infer-base.apk", Size: 18500000},
		{Name: "lingerx-android-infer-pack-base-arm64-v8a-v0.9.0.apk", DownloadURL: "https://example.com/infer-script.apk", Size: 18500000},
		{Name: "infer_pack_hexagon_arm64.apk", DownloadURL: "https://example.com/infer-hex.apk", Size: 22000000},
	}
	if m := MatchAPKAsset(onlyInferPacks, []string{"arm64-v8a"}, true); m != nil {
		t.Fatalf("expected nil when only infer-pack split APKs exist, got %+v", m)
	}
	if res := MatchAPKAssetForProfile(onlyInferPacks, []string{"arm64-v8a"}, true, true); res.Asset != nil {
		t.Fatalf("expected nil offline-full match when only infer-pack split APKs exist, got %+v", res)
	}

	// End-to-end FetchLatestReleaseForProfile with infer-pack-base present in both
	// main release and companion packs-v0.9.0 release must never pick infer-pack.
	slimBytes := []byte("slim-base-v090")
	fullBytes := []byte("offline-full-v090")
	slimSHA := sha256Hex(slimBytes)
	fullSHA := sha256Hex(fullBytes)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/latest":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name": "v0.9.0",
				"name":     "LingerX 0.9.0",
				"html_url": "https://github.com/oldwinter/linger/releases/tag/v0.9.0",
				"assets": []map[string]any{
					{
						"name":                 "LingerX-0.9.0-android-arm64-infer-pack-base.apk",
						"size":                 18500000,
						"browser_download_url": "http://" + r.Host + "/infer-base.apk",
					},
					{
						"name":                 "LingerX-0.9.0-android-arm64.apk",
						"size":                 len(slimBytes),
						"browser_download_url": "http://" + r.Host + "/slim.apk",
					},
					{
						"name":                 "SHA256SUMS.txt",
						"size":                 128,
						"browser_download_url": "http://" + r.Host + "/main/SHA256SUMS.txt",
					},
				},
			})
		case "/releases/tags/packs-v0.9.0":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name":   "packs-v0.9.0",
				"prerelease": true,
				"assets": []map[string]any{
					{
						"name":                 "LingerX-0.9.0-android-arm64-infer-pack-base.apk",
						"size":                 18500000,
						"browser_download_url": "http://" + r.Host + "/packs/infer-base.apk",
					},
					{
						"name":                 "LingerX-0.9.0-android-arm64-offline-full.apk",
						"size":                 len(fullBytes),
						"browser_download_url": "http://" + r.Host + "/packs/full.apk",
					},
					{
						"name":                 "SHA256SUMS.txt",
						"size":                 128,
						"browser_download_url": "http://" + r.Host + "/packs/SHA256SUMS.txt",
					},
				},
			})
		case "/main/SHA256SUMS.txt":
			fmt.Fprintf(w, "%s  LingerX-0.9.0-android-arm64.apk\n", slimSHA)
		case "/packs/SHA256SUMS.txt":
			fmt.Fprintf(w, "%s  LingerX-0.9.0-android-arm64-offline-full.apk\n", fullSHA)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	slimFetch, err := FetchLatestReleaseForProfile(
		context.Background(),
		srv.Client(),
		srv.URL+"/releases/latest",
		"0.8.0",
		"",
		nil,
		[]string{"arm64-v8a"},
		true,
		false,
		true,
	)
	if err != nil {
		t.Fatalf("slim fetch with infer-pack present: %v", err)
	}
	if slimFetch.Release == nil || slimFetch.Release.APKAsset == nil || slimFetch.Release.APKAsset.Name != "LingerX-0.9.0-android-arm64.apk" {
		t.Fatalf("slim fetch selected %+v, want LingerX-0.9.0-android-arm64.apk", slimFetch.Release)
	}
	if slimFetch.Release.ExpectedSHA256 != slimSHA {
		t.Fatalf("slim fetch sha = %q, want %q", slimFetch.Release.ExpectedSHA256, slimSHA)
	}

	fullFetch, err := FetchLatestReleaseForProfile(
		context.Background(),
		srv.Client(),
		srv.URL+"/releases/latest",
		"0.8.0",
		"",
		nil,
		[]string{"arm64-v8a"},
		true,
		true,
		true,
	)
	if err != nil {
		t.Fatalf("offline-full fetch with infer-pack present: %v", err)
	}
	if fullFetch.Release == nil || fullFetch.Release.APKAsset == nil || fullFetch.Release.APKAsset.Name != "LingerX-0.9.0-android-arm64-offline-full.apk" {
		t.Fatalf("offline-full fetch selected %+v, want LingerX-0.9.0-android-arm64-offline-full.apk", fullFetch.Release)
	}
	if fullFetch.Release.ExpectedSHA256 != fullSHA {
		t.Fatalf("offline-full fetch sha = %q, want %q", fullFetch.Release.ExpectedSHA256, fullSHA)
	}
}
