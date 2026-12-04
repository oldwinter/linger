package shell_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/settings"
	"github.com/oldwinter/linger/mobile/internal/shell"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/updater"
)

type shellFakeUpdaterPlatform struct {
	info updater.AppInfo
}

func (f shellFakeUpdaterPlatform) AppInfo(_ context.Context) (updater.AppInfo, error) {
	return f.info, nil
}
func (shellFakeUpdaterPlatform) CanInstallPackages(_ context.Context) (bool, error) { return true, nil }
func (shellFakeUpdaterPlatform) OpenUnknownSourcesSettings(_ context.Context) (bool, error) {
	return true, nil
}
func (shellFakeUpdaterPlatform) InstallAPK(_ context.Context, _ string) error { return nil }
func (shellFakeUpdaterPlatform) OpenURL(_ string) error                       { return nil }

func TestShellUpdateBannerNavigationAndDismiss(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"tag_name": "v0.4.2",
			"name":     "LingerX 0.4.2",
			"html_url": "https://github.com/oldwinter/linger/releases/tag/v0.4.2",
			"assets": []map[string]any{
				{"name": "LingerX-0.4.2-android-arm64.apk", "size": 52000000, "browser_download_url": "https://example.com/app.apk"},
			},
		})
	}))
	defer srv.Close()

	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	_ = cfg.UpsertHost(config.HostProfile{
		ID:         "h1",
		Name:       "Studio Mac",
		Mode:       config.HostModeCompanion,
		PrimaryURL: "https://studio.local:8443",
		TLS:        true,
	})
	_ = cfg.SetActiveHost("h1")
	store := state.NewAppStore(state.Options{
		ConfigStore: cfg,
		DataDir:     t.TempDir(),
	})
	t.Cleanup(store.Disconnect)

	mgr := updater.NewManager(updater.Options{
		Platform: shellFakeUpdaterPlatform{
			info: updater.AppInfo{
				VersionName:    "0.3.1",
				PrimaryABI:     "arm64-v8a",
				SupportedABIs:  []string{"arm64-v8a"},
				CacheDir:       t.TempDir(),
				CanSelfInstall: true,
			},
		},
		EndpointURL:       srv.URL,
		AllowInsecureHTTP: true,
		CacheDir:          t.TempDir(),
		LoadPrefs:         func() config.UpdatePreferences { return cfg.Preferences().Updates },
		SavePrefs:         func(u config.UpdatePreferences) error { return store.SetUpdatePreferences(u) },
		OnChange:          func(_ updater.Snapshot) { store.Notify() },
	})
	mgr.CheckNow(context.Background())
	store.SetUpdater(mgr)

	sh := shell.New(store, func() bool { return false })
	t.Cleanup(sh.Close)

	tt := testutil.NewPhoneTester(sh.View, testutil.StandardMobileViewports[1])
	tt.Frame()

	// Banner appears unobtrusively on Rooms tab.
	if !tt.HasText("LingerX v0.4.2 is available") {
		t.Fatalf("expected non-intrusive update banner on Rooms tab, texts=%v", tt.Texts())
	}

	// Clicking "Update" jumps directly into More -> Preferences and hides duplicate banner.
	if err := tt.Click("Update"); err != nil {
		t.Fatalf("click Update: %v", err)
	}
	tt.Frame()
	if store.Snapshot().ActiveTab != state.TabMore {
		t.Fatalf("ActiveTab = %d, want TabMore", store.Snapshot().ActiveTab)
	}
	if sh.Settings().ActiveSection() != settings.SectionPreferences {
		t.Fatalf("Settings ActiveSection = %d, want SectionPreferences", sh.Settings().ActiveSection())
	}
	if tt.HasText("LingerX v0.4.2 is available") {
		t.Fatal("banner should hide while already viewing Preferences updates section")
	}

	// Navigating back to Rooms shows banner again until "Later" dismisses it for the session.
	store.SetActiveTab(state.TabRooms)
	tt.Frame()
	if !tt.HasText("LingerX v0.4.2 is available") {
		t.Fatal("expected banner back on Rooms tab")
	}
	if err := tt.Click("Later"); err != nil {
		t.Fatalf("click Later: %v", err)
	}
	tt.Frame()
	if tt.HasText("LingerX v0.4.2 is available") {
		t.Fatal("expected banner hidden after clicking Later")
	}
}
