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

func TestSettingsAndroidAutoUpdateSkipPersistenceAndSHA256Transitions(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	validAPK := bytes.Repeat([]byte("VALID-APK-042"), 512)
	validSum := sha256.Sum256(validAPK)
	validDigest := hex.EncodeToString(validSum[:])

	corruptAPK := bytes.Repeat([]byte("CORRUPT-BYTES"), 512)

	nextAPK := bytes.Repeat([]byte("VALID-APK-043"), 512)
	nextSum := sha256.Sum256(nextAPK)
	nextDigest := hex.EncodeToString(nextSum[:])

	var mu sync.Mutex
	releaseVersion := "0.4.2"
	serveCorruptAPK := false
	var serverURL string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		ver := releaseVersion
		corrupt := serveCorruptAPK
		base := serverURL
		mu.Unlock()

		apkPayload := validAPK
		digest := validDigest
		if ver == "0.4.3" {
			apkPayload = nextAPK
			digest = nextDigest
		}
		if corrupt {
			apkPayload = corruptAPK
		}
		apkName := fmt.Sprintf("LingerX-%s-android-arm64.apk", ver)

		switch r.URL.Path {
		case "/releases/latest":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name":     "v" + ver,
				"name":         "LingerX " + ver,
				"body":         "## Release " + ver + "\n- Verified APK auto-update flow",
				"html_url":     "https://github.com/oldwinter/linger/releases/tag/v" + ver,
				"published_at": "2026-12-04T04:00:00Z",
				"assets": []map[string]any{
					{
						"name":                 apkName,
						"size":                 len(apkPayload),
						"browser_download_url": base + "/apk",
					},
					{
						"name":                 "SHA256SUMS.txt",
						"size":                 128,
						"browser_download_url": base + "/sums",
					},
				},
			})
		case "/sums":
			_, _ = fmt.Fprintf(w, "%s  %s\n", digest, apkName)
		case "/apk":
			w.Header().Set("Content-Length", fmt.Sprintf("%d", len(apkPayload)))
			_, _ = w.Write(apkPayload)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	mu.Lock()
	serverURL = srv.URL
	mu.Unlock()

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
		canInstall: true,
	}

	newManager := func() *updater.Manager {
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
		return mgr
	}

	mgr := newManager()
	t.Cleanup(mgr.Close)
	h.store.SetUpdater(mgr)
	h.screen.SelectSection(settings.SectionPreferences)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		h.screen.View(c)
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// 1. Check for Updates -> surfaces pre-download SHA-256 checksum badge and Skip button.
	clickOrScroll(t, tt, "Check for Updates")
	waitUntil(t, 5*time.Second, func() bool {
		settle(tt)
		return tt.HasText("LingerX v0.4.2") &&
			tt.HasText("SHA-256 checksum") &&
			!tt.HasText("SHA-256 verified") &&
			tt.HasText("Skip This Version")
	})

	// 2. Tap Skip This Version -> persists SkippedVersion="0.4.2" and transitions UI to Skipped.
	clickOrScroll(t, tt, "Skip This Version")
	waitUntil(t, 5*time.Second, func() bool {
		settle(tt)
		return tt.HasText("Skipped") && !tt.HasText("Skip This Version")
	})
	if got := h.cfg.Preferences().Updates.SkippedVersion; got != "0.4.2" {
		t.Fatalf("persisted SkippedVersion = %q, want %q", got, "0.4.2")
	}

	// 3. Simulate app restart with a fresh updater.Manager bound to the same persisted config.Store.
	restarted := newManager()
	t.Cleanup(restarted.Close)
	h.store.SetUpdater(restarted)
	settle(tt)

	clickOrScroll(t, tt, "Check for Updates")
	waitUntil(t, 5*time.Second, func() bool {
		settle(tt)
		snap := restarted.Snapshot()
		return snap.Release != nil && snap.IsReleaseSkipped() && !snap.HasPendingUpdate() && tt.HasText("Skipped")
	})
	if tt.HasText("Skip This Version") {
		t.Fatalf("expected Skip This Version to stay hidden for persisted skipped release v0.4.2, texts=%v", tt.Texts())
	}

	// 4. Explicit Download & Install against a corrupted APK -> fails closed with checksum mismatch banner
	// and never displays SHA-256 verified.
	mu.Lock()
	serveCorruptAPK = true
	mu.Unlock()

	clickOrScroll(t, tt, "Download & Install")
	waitUntil(t, 5*time.Second, func() bool {
		settle(tt)
		return tt.HasText(i18n.T("updater.err.checksum_mismatch")) && !tt.HasText("SHA-256 verified")
	})
	if got := h.cfg.Preferences().Updates.SkippedVersion; got != "" {
		t.Fatalf("expected explicit Download & Install to clear SkippedVersion, got %q", got)
	}

	// 5. Restore valid APK -> re-check and Download & Install transitions cleanly from
	// pre-download "SHA-256 checksum" to post-download "SHA-256 verified" and Ready to install.
	mu.Lock()
	serveCorruptAPK = false
	mu.Unlock()

	clickOrScroll(t, tt, "Check for Updates")
	waitUntil(t, 5*time.Second, func() bool {
		settle(tt)
		return tt.HasText("Download & Install") && tt.HasText("SHA-256 checksum") && !tt.HasText("SHA-256 verified")
	})

	clickOrScroll(t, tt, "Download & Install")
	waitUntil(t, 5*time.Second, func() bool {
		settle(tt)
		return tt.HasText("SHA-256 verified") && tt.HasText("Ready to install") && tt.HasText("Install v0.4.2")
	})
	plat.mu.Lock()
	installedCount := len(plat.installedPaths)
	plat.mu.Unlock()
	if installedCount != 1 {
		t.Fatalf("expected 1 InstallAPK invocation after SHA-256 verification, got %d", installedCount)
	}

	// 6. Skip v0.4.2, then publish newer v0.4.3 -> check clears skipped state visually and offers Skip again.
	if err := restarted.SkipCurrentRelease(); err != nil {
		t.Fatalf("SkipCurrentRelease: %v", err)
	}
	mu.Lock()
	releaseVersion = "0.4.3"
	mu.Unlock()

	clickOrScroll(t, tt, "Check for Updates")
	waitUntil(t, 5*time.Second, func() bool {
		settle(tt)
		return tt.HasText("LingerX v0.4.3") &&
			tt.HasText("SHA-256 checksum") &&
			tt.HasText("Skip This Version") &&
			!tt.HasText("Skipped")
	})
}
