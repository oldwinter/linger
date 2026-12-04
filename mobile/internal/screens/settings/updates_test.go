package settings_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/biometrics"
	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/settings"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
	"github.com/oldwinter/linger/mobile/internal/updater"
)

type fakeUpdaterPlatform struct {
	mu                sync.Mutex
	info              updater.AppInfo
	canInstall        bool
	settingsGrantNext bool
	installErr        error
	installedPaths    []string
	openedURLs        []string
}

func (f *fakeUpdaterPlatform) AppInfo(_ context.Context) (updater.AppInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	info := f.info
	info.CanInstallPackages = f.canInstall
	return info, nil
}

func (f *fakeUpdaterPlatform) CanInstallPackages(_ context.Context) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.canInstall, nil
}

func (f *fakeUpdaterPlatform) OpenUnknownSourcesSettings(_ context.Context) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.settingsGrantNext {
		f.canInstall = true
	}
	return f.canInstall, nil
}

func (f *fakeUpdaterPlatform) InstallAPK(_ context.Context, apkPath string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.installErr != nil {
		return f.installErr
	}
	f.installedPaths = append(f.installedPaths, apkPath)
	return nil
}

func (f *fakeUpdaterPlatform) OpenURL(rawURL string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.openedURLs = append(f.openedURLs, rawURL)
	return nil
}

func TestSettingsAppUpdatesCardFullAndroidLifecycle(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	apkBytes := bytes.Repeat([]byte("APKDATA"), 512)
	sum := sha256.Sum256(apkBytes)
	apkDigest := hex.EncodeToString(sum[:])

	var serverURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/latest":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name":     "v0.3.9",
				"name":         "LingerX 0.3.9",
				"body":         "## What's New\n- Auto update on Android",
				"html_url":     "https://github.com/oldwinter/linger/releases/tag/v0.3.9",
				"published_at": "2026-12-04T02:00:00Z",
				"assets": []map[string]any{
					{
						"name":                 "LingerX-0.3.9-android-arm64.apk",
						"size":                 len(apkBytes),
						"browser_download_url": serverURL + "/apk",
					},
					{
						"name":                 "SHA256SUMS.txt",
						"size":                 100,
						"browser_download_url": serverURL + "/sums",
					},
				},
			})
		case "/sums":
			_, _ = fmt.Fprintf(w, "%s  LingerX-0.3.9-android-arm64.apk\n", apkDigest)
		case "/apk":
			w.Header().Set("Content-Length", fmt.Sprintf("%d", len(apkBytes)))
			_, _ = w.Write(apkBytes)
		}
	}))
	defer srv.Close()
	serverURL = srv.URL

	h := newSettingsHarness(t, biometrics.FaceID, nil)
	cacheDir := t.TempDir()
	plat := &fakeUpdaterPlatform{
		info: updater.AppInfo{
			VersionName:    "0.3.1",
			VersionCode:    301,
			PrimaryABI:     "arm64-v8a",
			SupportedABIs:  []string{"arm64-v8a"},
			CacheDir:       cacheDir,
			CanSelfInstall: true,
		},
		canInstall:        false,
		settingsGrantNext: true,
	}
	mgr := updater.NewManager(updater.Options{
		Platform:          plat,
		EndpointURL:       srv.URL + "/releases/latest",
		AllowInsecureHTTP: true,
		CacheDir:          cacheDir,
		LoadPrefs:         func() config.UpdatePreferences { return h.cfg.Preferences().Updates },
		SavePrefs:         func(u config.UpdatePreferences) error { return h.store.SetUpdatePreferences(u) },
		OnChange:          func(_ updater.Snapshot) { h.store.Notify() },
	})
	mgr.RefreshAppInfo(context.Background())
	h.store.SetUpdater(mgr)
	h.screen.SelectSection(settings.SectionPreferences)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		h.screen.View(c)
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// 1. Tap "Check for Updates" -> discovers v0.3.9 with pre-download SHA-256 protected badge and release notes.
	clickOrScroll(t, tt, "Check for Updates")
	waitUntil(t, 5*time.Second, func() bool {
		settle(tt)
		return tt.HasText("LingerX v0.3.9") && tt.HasText("Download & Install") && tt.HasText("SHA-256 protected") && !tt.HasText("SHA-256 verified")
	})

	// 2. Tap "Download & Install" -> downloads, verifies SHA-256, prompts for Android install permission
	// while keeping green "SHA-256 verified" strictly reserved for StatusReadyToInstall.
	clickOrScroll(t, tt, "Download & Install")
	waitUntil(t, 5*time.Second, func() bool {
		settle(tt)
		return tt.HasText("Allow in Settings") && tt.HasText("Permission needed") && !tt.HasText("SHA-256 verified")
	})

	// 3. Tap "Allow in Settings" -> grants permission and auto-launches installer, showing green "SHA-256 verified" on Ready to install.
	clickOrScroll(t, tt, "Allow in Settings")
	waitUntil(t, 5*time.Second, func() bool {
		settle(tt)
		return tt.HasText("Install v0.3.9") && tt.HasText("Ready to install") && tt.HasText("SHA-256 verified")
	})
	plat.mu.Lock()
	installedCount := len(plat.installedPaths)
	plat.mu.Unlock()
	if installedCount != 1 {
		t.Fatalf("expected 1 InstallAPK call, got %d", installedCount)
	}

	// 4. Toggle Automatic Update Checks switch OFF and verify persistence.
	clickOrScroll(t, tt, "Toggle Automatic Update Checks")
	if h.cfg.Preferences().Updates.AutoCheckEnabled() {
		t.Fatal("expected AutoCheckEnabled persisted as false")
	}

	// 5. Verify Dark mode + zh-Hans locale render cleanly with zero panics.
	i18n.SetPreference(config.LanguageZhHans)
	ttZhDark := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		h.screen.View(c)
	}, testutil.StandardMobileViewports[1])
	ttZhDark.Frame()
	clickOrScroll(t, ttZhDark, "\u5b89\u88c5 v0.3.9")
}

func TestSettingsAppUpdatesNonAndroidHidesExternalUpdaterUI(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	var httpHits int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		httpHits++
		_ = json.NewEncoder(w).Encode(map[string]any{
			"tag_name": "v0.4.0",
			"name":     "LingerX 0.4.0",
			"html_url": "https://github.com/oldwinter/linger/releases/tag/v0.4.0",
			"assets":   []map[string]any{},
		})
	}))
	defer srv.Close()

	h := newSettingsHarness(t, biometrics.FaceID, nil)
	plat := &fakeUpdaterPlatform{
		info: updater.AppInfo{
			VersionName:    "0.3.1",
			CanSelfInstall: false,
		},
	}
	mgr := updater.NewManager(updater.Options{
		Platform:          plat,
		EndpointURL:       srv.URL,
		AllowInsecureHTTP: true,
		CacheDir:          t.TempDir(),
	})
	mgr.RefreshAppInfo(context.Background())
	mgr.CheckBackground(context.Background())
	mgr.CheckNow(context.Background())
	if httpHits != 0 {
		t.Fatalf("non-Android/iOS updater must never query GitHub APK releases, got %d requests", httpHits)
	}
	h.store.SetUpdater(mgr)
	h.screen.SelectSection(settings.SectionPreferences)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		h.screen.View(c)
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// Scroll to App Version card and confirm only clean version display renders (zero APK / GitHub links).
	for range 16 {
		if tt.HasText("App Version") {
			break
		}
		tt.Scroll(200, 400, 0, 220)
		tt.Frame()
	}
	if !tt.HasText("App Version") || !tt.HasText("Current version v0.3.1") {
		t.Fatalf("expected clean App Version card on non-Android/iOS, texts=%v", tt.Texts())
	}
	for _, forbidden := range []string{"Open GitHub Release", "Check for Updates", "Download & Install", "Automatic Update Checks", "v0.4.0"} {
		if tt.HasText(forbidden) {
			t.Fatalf("non-Android/iOS Preferences must not expose %q, texts=%v", forbidden, tt.Texts())
		}
	}
}
