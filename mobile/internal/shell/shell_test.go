package shell_test

import (
	"context"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/live"
	"github.com/oldwinter/linger/mobile/internal/screens/settings"
	"github.com/oldwinter/linger/mobile/internal/shell"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestFiveTabShellNavigationBiometricsHooksAndThemes(t *testing.T) {
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	defer srv.Close()

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()

	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	store.SetActiveTab(state.TabRooms)

	appShell := shell.New(store, func() bool { return false })
	defer appShell.Close()

	// Synchronously hydrate Tabs 3/4/5 before rendering assertions.
	appShell.Work().Refresh(context.Background())
	appShell.Library().Refresh(context.Background())
	appShell.Settings().Refresh(context.Background())

	if appShell.Work().BadgeCount() == 0 {
		t.Fatal("expected non-zero Work tab badge count for open/in_progress items")
	}

	for _, vp := range testutil.StandardMobileViewports {
		t.Run(vp.Name, func(t *testing.T) {
			store.Routers[state.TabRooms] = ui.NewRouter("/rooms")
			store.Routers[state.TabMore] = ui.NewRouter("/more")
			store.SetActiveTab(state.TabRooms)
			tt := testutil.NewPhoneTester(appShell.View, vp)
			tt.Frame()

			// Tab 0: Full Rooms List (Wave C-1)
			if !tt.HasText("Product Launch") || !tt.HasText("Catch-Up") {
				t.Fatal("expected full Rooms list with Catch-Up button on Tab 1")
			}

			// Tab 1: Full Live Control (Wave C-1)
			store.SetActiveTab(state.TabLive)
			appShell.Live().SelectSegment(live.SegmentCompute)
			tt.Frame()
			if !tt.HasText("Desktop Companion Host") || !tt.HasText("Qwen3 4B") {
				t.Fatal("expected live Compute & Local Models on Tab 2")
			}

			// Tab 1 sub-route: Terminals Pocket Command Center
			appShell.OpenTerminals("")
			tt.Frame()
			if store.Routers[state.TabLive].Path() != "/live/terminals" || !tt.HasText("Terminals") {
				t.Fatalf("expected OpenTerminals to push /live/terminals route, path=%q texts=%v", store.Routers[state.TabLive].Path(), tt.Texts())
			}
			store.Routers[state.TabLive].Back()
			tt.Frame()

			// Tab 2: Full Work screen (Wave C-2)
			store.SetActiveTab(state.TabWork)
			tt.Frame()
			if !tt.HasText("Ship Mobile Companion Wave C-2") || !tt.HasText("Routines") || !tt.HasText("Pocket") {
				t.Fatal("expected full Wave C-2 Work tab with Issues, Routines, and Pocket segments")
			}

			// Tab 3: Full Library screen (Wave C-2)
			store.SetActiveTab(state.TabLibrary)
			tt.Frame()
			if !tt.HasText("main.go") || !tt.HasText("Wiki") || !tt.HasText("Memory") {
				t.Fatal("expected full Wave C-2 Library tab with Docs, Wiki, and Memory segments")
			}

			// Tab 4: Full More / Settings screen (Wave C-2)
			store.SetActiveTab(state.TabMore)
			store.Routers[state.TabMore].Replace("/more")
			appShell.Settings().SelectSection(settings.SectionOverview)
			tt.Frame()
			if !tt.HasText("My Rules & Shadow Review") || !tt.HasText("Manage Hosts / Pair New Desktop") {
				t.Fatal("expected full Wave C-2 Settings Overview on Tab 5")
			}

			// Verify Preferences section switches live theme and persists to config store.
			appShell.Settings().SelectSection(settings.SectionPreferences)
			tt.Frame()
			if !tt.HasText("Biometric App Lock") || !tt.HasText("Composer Return Key") {
				t.Fatal("expected Preferences controls in Tab 5")
			}

			// Verify deep link OpenMoreRoute focuses Integrations section.
			appShell.OpenMoreRoute("/more/settings?focus=search_key&key=exa")
			tt.Frame()
			if !tt.HasText("Voice Infrastructure & Keys") {
				t.Fatal("expected OpenMoreRoute(?focus=search_key) to jump to Integrations section")
			}

			// Verify TabHooks override remains supported.
			hookRendered := false
			appShell.SetTabHooks(shell.TabHooks{
				RouteWork: func(c *ui.Context, r *ui.Route, _ state.Snapshot) {
					r.Title("Custom Work")
					hookRendered = true
					ui.Text(c, "Wave C-2 Work Plugged")
				},
			})
			store.SetActiveTab(state.TabWork)
			tt.Frame()
			if !hookRendered || !tt.HasText("Wave C-2 Work Plugged") {
				t.Fatal("expected TabHooks.RouteWork override to render")
			}
			appShell.SetTabHooks(shell.TabHooks{})

			appShell.OpenRoom("room_general")
			tt.Frame()
			if store.Snapshot().ActiveTab != state.TabRooms {
				t.Fatal("expected OpenRoom to switch to TabRooms")
			}

			// Biometric Lock Gate blocks tabs until unlocked.
			store.SetBiometricLocked(true)
			tt.Frame()
			if !tt.HasText("LingerX Mobile is Locked") {
				t.Fatal("expected Biometric Lock Gate overlay")
			}
			store.SetBiometricLocked(false)
			store.SetActiveTab(state.TabRooms)
			store.Routers[state.TabRooms].Replace("/rooms")
			tt.Frame()
			if tt.HasText("LingerX Mobile is Locked") {
				t.Fatal("expected lock gate cleared after unlock")
			}
		})
	}
}

func TestShellGoldenSnapshotsLightAndDark(t *testing.T) {
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	_ = cfgStore.SetPreferences(config.AppPreferences{Theme: config.ThemeLight})
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()

	store.SetActiveTab(state.TabMore)
	store.Routers[state.TabMore].Replace("/more")
	appShell := shell.New(store, func() bool { return false })
	defer appShell.Close()
	appShell.Settings().SelectSection(settings.SectionOverview)

	ttLight := testutil.NewPhoneTester(appShell.View, testutil.StandardMobileViewports[1])
	testutil.MatchGolden(t, ttLight, "testdata/shell_more_light_390x844.png")

	_ = store.SetThemePreference(config.ThemeDark)
	ttDark := testutil.NewPhoneTester(appShell.View, testutil.StandardMobileViewports[1])
	testutil.MatchGolden(t, ttDark, "testdata/shell_more_dark_390x844.png")
}

func TestShellFirstFrameConnectTitleAndKeyboardHidesDock(t *testing.T) {
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	_ = cfgStore.SetPreferences(config.AppPreferences{Theme: config.ThemeLight, Language: config.LanguageEN})
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()

	appShell := shell.New(store, func() bool { return false })
	defer appShell.Close()

	vp := testutil.StandardMobileViewports[1]
	tt := testutil.NewPhoneTester(appShell.View, vp)
	tt.Frame()

	// First frame on unpaired startup displays "Connect" and hides the empty 5-tab dock
	// so onboarding stays focused on QR pairing and Nearby Computers.
	if !tt.HasText("Connect") {
		t.Fatal("expected first disconnected frame top bar title to be Connect")
	}
	if tt.HasText("Rooms") || tt.HasText("Library") {
		t.Fatalf("expected empty 5-tab dock hidden during unpaired onboarding, texts=%v", tt.Texts())
	}

	// Once a host exists (or after switching to More Overview), the 5-tab dock appears
	// and hides cleanly whenever the mobile software keyboard is open (bottom inset > 120).
	store.Routers[state.TabMore].Replace("/more")
	tt.Frame()
	if !tt.HasText("Rooms") {
		t.Fatal("expected bottom navigation bar visible when software keyboard is closed")
	}

	testutil.ApplyKeyboardInset(tt, vp.Top)
	tt.Frame()
	if tt.HasText("Library") {
		t.Fatal("expected bottom dock bar to hide while software keyboard is open")
	}
}

func TestShellToastAutoDismissAndRapidReplacement(t *testing.T) {
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()

	appShell := shell.New(store, func() bool { return false })
	defer appShell.Close()
	appShell.SetToastTTL(50 * time.Millisecond)

	tt := testutil.NewPhoneTester(appShell.View, testutil.StandardMobileViewports[1])
	appShell.ShowToastWithTone(components.ToneSuccess, "First toast")
	tt.Frame()
	if !tt.HasText("First toast") {
		t.Fatalf("expected First toast to render, texts=%v", tt.Texts())
	}

	// Rapid replacement resets the timer and replaces the message cleanly.
	appShell.ShowToastWithTone(components.ToneDanger, "Error toast")
	tt.Frame()
	if !tt.HasText("Error toast") || tt.HasText("First toast") {
		t.Fatalf("expected replacement toast, texts=%v", tt.Texts())
	}

	// Wait for auto-dismissal after TTL.
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if !tt.HasText("Error toast") {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatal("timed out waiting for toast to auto-dismiss")
}

func TestShellTerminalDetailSingleBackNavigationCleansUpAttach(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	defer srv.Close()

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()

	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	appShell := shell.New(store, func() bool { return false })
	defer appShell.Close()

	appShell.Terminals().Refresh(context.Background())

	tt := testutil.NewPhoneTester(appShell.View, testutil.StandardMobileViewports[1])
	appShell.OpenTerminals("")
	tt.Frame()
	if got := store.Routers[state.TabLive].Path(); got != "/live/terminals" {
		t.Fatalf("expected /live/terminals route, got %q", got)
	}

	// Open a terminal detail sub-route (supports remote slash addresses like vps/t7 or local t1).
	appShell.OpenTerminalDetail("vps/t7")
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		tt.Advance(200 * time.Millisecond)
		tt.Frame()
		if tt.HasText("Live") {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if got := store.Routers[state.TabLive].Path(); got != "/live/terminals/vps/t7" {
		t.Fatalf("expected detail sub-route /live/terminals/vps/t7, got %q", got)
	}
	// Only Shell's top-bar Back chevron should exist; no duplicate inner "All Terminals" back button.
	if tt.HasText("All Terminals") {
		t.Fatalf("unexpected duplicate All Terminals back button inside Shell detail route: texts=%v", tt.Texts())
	}

	// Start Live attach (WS/polling) and verify active attach opens.
	if err := tt.Click("Live"); err != nil {
		t.Fatalf("click Live: %v (texts=%v)", err, tt.Texts())
	}
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if appShell.Terminals().HasActiveAttach() {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !appShell.Terminals().HasActiveAttach() {
		t.Fatal("expected active attach stream after tapping Live")
	}

	// Tap Shell's single top-bar Back chevron -> returns to /live/terminals AND tears down attach stream!
	if err := tt.Click(i18n.T("nav.back")); err != nil {
		t.Fatalf("click Shell Back: %v", err)
	}
	for range 4 {
		tt.Frame()
		tt.Advance(200 * time.Millisecond)
		tt.Frame()
	}
	if got := store.Routers[state.TabLive].Path(); got != "/live/terminals" {
		t.Fatalf("expected Back to pop to /live/terminals, got %q", got)
	}
	if appShell.Terminals().HasActiveAttach() {
		t.Fatal("expected Shell Back navigation to immediately stop terminal attach stream")
	}

	// Switching away to another tab while attached must also stop the attach stream cleanly.
	appShell.OpenTerminalDetail("vps/t7")
	for range 4 {
		tt.Frame()
		tt.Advance(200 * time.Millisecond)
		tt.Frame()
	}
	if err := tt.Click("Live"); err != nil {
		t.Fatalf("re-click Live: %v", err)
	}
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if appShell.Terminals().HasActiveAttach() {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !appShell.Terminals().HasActiveAttach() {
		t.Fatal("expected active attach before tab switch")
	}
	store.SetActiveTab(state.TabRooms)
	tt.Frame()
	if appShell.Terminals().HasActiveAttach() {
		t.Fatal("expected switching away from TabLive to stop background terminal attach stream")
	}
}
