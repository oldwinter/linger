package shell_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/settings"
	"github.com/oldwinter/linger/mobile/internal/screens/work"
	"github.com/oldwinter/linger/mobile/internal/shell"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/updater"
)

func TestShellNonAndroidHidesUpdateBannerAndMakesZeroCheckRequests(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	var httpCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		httpCalls.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"tag_name": "v9.9.9",
			"name":     "LingerX 9.9.9",
			"html_url": "https://github.com/oldwinter/linger/releases/tag/v9.9.9",
			"assets": []map[string]any{
				{"name": "LingerX-9.9.9-android-arm64.apk", "size": 52000000, "browser_download_url": "https://example.com/app.apk"},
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

	// Simulate iOS / non-Android platform (CanSelfInstall: false).
	mgr := updater.NewManager(updater.Options{
		Platform: shellFakeUpdaterPlatform{
			info: updater.AppInfo{
				VersionName:    "0.3.1",
				CacheDir:       t.TempDir(),
				CanSelfInstall: false,
			},
		},
		EndpointURL:       srv.URL,
		AllowInsecureHTTP: true,
		CacheDir:          t.TempDir(),
		LoadPrefs:         func() config.UpdatePreferences { return cfg.Preferences().Updates },
		SavePrefs:         func(u config.UpdatePreferences) error { return store.SetUpdatePreferences(u) },
		OnChange:          func(_ updater.Snapshot) { store.Notify() },
	})
	mgr.CheckBackground(context.Background())
	mgr.CheckNow(context.Background())
	store.SetUpdater(mgr)

	if got := httpCalls.Load(); got != 0 {
		t.Fatalf("non-Android updater made %d HTTP requests, want 0", got)
	}
	if snap := mgr.Snapshot(); snap.HasBannerUpdate() || snap.HasPendingUpdate() {
		t.Fatalf("non-Android updater must never report pending/banner updates: %+v", snap)
	}

	sh := shell.New(store, func() bool { return false })
	t.Cleanup(sh.Close)

	tt := testutil.NewPhoneTester(sh.View, testutil.StandardMobileViewports[1])
	tt.Frame()

	if tt.HasText("is available") || tt.HasText("v9.9.9") {
		t.Fatalf("non-Android shell leaked Android APK update banner, texts=%v", tt.Texts())
	}

	// Open More -> Preferences: must show clean App Version card only, zero APK update/GitHub links.
	store.SetActiveTab(state.TabMore)
	sh.Settings().SelectSection(settings.SectionPreferences)
	tt.Frame()
	for range 4 {
		tt.Scroll(200, 500, 0, 260)
		tt.Frame()
	}
	if !tt.HasText("App Version") {
		t.Fatalf("expected clean App Version card on non-Android Preferences, texts=%v", tt.Texts())
	}
	if tt.HasText("Check for Updates") || tt.HasText("Open GitHub Release") || tt.HasText("Download & Install") {
		t.Fatalf("non-Android Preferences leaked Android APK controls, texts=%v", tt.Texts())
	}
}

func TestShellUpdateBannerFocusHoistsAppUpdatesCardToTopWithoutScrolling(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"tag_name": "v0.5.0",
			"name":     "LingerX 0.5.0",
			"html_url": "https://github.com/oldwinter/linger/releases/tag/v0.5.0",
			"assets": []map[string]any{
				{"name": "LingerX-0.5.0-android-arm64.apk", "size": 48000000, "browser_download_url": "https://example.com/app.apk"},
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
				VersionName:    "0.4.0",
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

	// Tap "Update" CTA on the global banner -> App Updates card must be immediately visible
	// at the top of the viewport with ZERO scrolling required!
	if err := tt.Click("Update"); err != nil {
		t.Fatalf("click Update: %v", err)
	}
	tt.Frame()

	updRect, okUpd := tt.Find("App Updates")
	dlRect, okDL := tt.Find("Download & Install")
	if !okUpd || !okDL {
		t.Fatalf("expected App Updates and Download & Install immediately visible after tapping banner Update, okUpd=%v okDL=%v texts=%v",
			okUpd, okDL, tt.Texts())
	}
	if updRect.Y > 360 || dlRect.Y+dlRect.H > 780 {
		t.Fatalf("App Updates card was not hoisted into immediate viewport: updRect=%+v dlRect=%+v", updRect, dlRect)
	}
}

func TestShellLibraryGlobalSearchRoutesWorkItemsPocketNotesAndRoutines(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()
	srv.SeedAllFixtures()

	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfg,
		DataDir:     t.TempDir(),
	})
	t.Cleanup(store.Disconnect)
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	sh := shell.New(store, func() bool { return false })
	t.Cleanup(sh.Close)

	// Index a Work Item, Pocket Note, and Routine directly into the local SQLite FTS5 cache.
	cs := store.Cache()
	now := time.Now().UTC()
	if err := cs.UpsertWorkItems(context.Background(), []api.WorkItem{
		{
			ID:        "wi_search_hit",
			TenantID:  srv.TenantID,
			Number:    88,
			Kind:      "issue",
			Title:     "ZebraSearchWorkItem",
			State:     "open",
			Version:   1,
			CreatedAt: now,
			UpdatedAt: now,
		},
	}); err != nil {
		t.Fatalf("UpsertWorkItems: %v", err)
	}
	if err := cs.UpsertPocketNotes(context.Background(), srv.TenantID, []api.PocketNote{{
		NoteDate:  "2026-12-01",
		Body:      "ZebraSearchPocketNote body entry",
		UpdatedAt: now,
	}}); err != nil {
		t.Fatalf("UpsertPocketNotes: %v", err)
	}
	if err := cs.UpsertRoutines(context.Background(), []api.Routine{
		{
			ID:        "rt_search_hit",
			RoomID:    srv.Rooms[0].ID,
			Name:      "ZebraSearchRoutine",
			Enabled:   true,
			CreatedAt: now,
			UpdatedAt: now,
		},
	}); err != nil {
		t.Fatalf("UpsertRoutines: %v", err)
	}

	// Refresh Work screen so it holds the cached WorkItem/PocketNote/Routine.
	sh.Work().Refresh(context.Background())

	tt := testutil.NewPhoneTester(sh.View, testutil.StandardMobileViewports[1])

	runSearchAndTap := func(query, hitTitle string) {
		t.Helper()
		store.SetActiveTab(state.TabLibrary)
		tt.Frame()
		sh.Library().SetSearchQuery(query, true)
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			tt.Frame()
			if tt.HasText(hitTitle) {
				break
			}
			time.Sleep(15 * time.Millisecond)
		}
		if !tt.HasText(hitTitle) {
			t.Fatalf("search %q did not surface %q, texts=%v", query, hitTitle, tt.Texts())
		}
		if err := tt.Click(hitTitle); err != nil {
			t.Fatalf("click search hit %q: %v", hitTitle, err)
		}
		tt.Frame()
		tt.Advance(350 * time.Millisecond)
		tt.Frame()
	}

	// 1. Work Item search hit -> jumps to TabWork / SegmentIssues.
	runSearchAndTap("ZebraSearchWorkItem", "ZebraSearchWorkItem")
	if store.Snapshot().ActiveTab != state.TabWork {
		t.Fatalf("work_item hit ActiveTab = %d, want TabWork", store.Snapshot().ActiveTab)
	}
	if sh.Work().ActiveSegment() != work.SegmentIssues {
		t.Fatalf("work_item hit Work segment = %d, want SegmentIssues", sh.Work().ActiveSegment())
	}

	// 2. Pocket Note search hit (FTS5 key "<tenantID>:2026-12-01") -> jumps to TabWork / SegmentPocket.
	runSearchAndTap("ZebraSearchPocketNote", "2026-12-01")
	if store.Snapshot().ActiveTab != state.TabWork {
		t.Fatalf("pocket_note hit ActiveTab = %d, want TabWork", store.Snapshot().ActiveTab)
	}
	if sh.Work().ActiveSegment() != work.SegmentPocket {
		t.Fatalf("pocket_note hit Work segment = %d, want SegmentPocket", sh.Work().ActiveSegment())
	}

	// 3. Routine search hit -> jumps to TabWork / SegmentRoutines.
	runSearchAndTap("ZebraSearchRoutine", "ZebraSearchRoutine")
	if store.Snapshot().ActiveTab != state.TabWork {
		t.Fatalf("routine hit ActiveTab = %d, want TabWork", store.Snapshot().ActiveTab)
	}
	if sh.Work().ActiveSegment() != work.SegmentRoutines {
		t.Fatalf("routine hit Work segment = %d, want SegmentRoutines", sh.Work().ActiveSegment())
	}
}
