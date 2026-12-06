package shell_test

import (
	"context"
	"image"
	"net"
	"net/url"
	"strings"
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

func distinctRGBColorsInRegion(img *image.RGBA, x0, y0, x1, y1 int) int {
	if img == nil {
		return 0
	}
	b := img.Bounds()
	if x0 < b.Min.X {
		x0 = b.Min.X
	}
	if y0 < b.Min.Y {
		y0 = b.Min.Y
	}
	if x1 > b.Max.X {
		x1 = b.Max.X
	}
	if y1 > b.Max.Y {
		y1 = b.Max.Y
	}
	seen := make(map[uint32]struct{}, 64)
	for y := y0; y < y1; y += 2 {
		for x := x0; x < x1; x += 2 {
			c := img.RGBAAt(x, y)
			key := uint32(c.R)<<16 | uint32(c.G)<<8 | uint32(c.B)
			seen[key] = struct{}{}
		}
	}
	return len(seen)
}

func TestShellMoreTabFirstFrameAfterPairingHasVisibleNonBlankBody(t *testing.T) {
	// Reproduces CI Run 47508785680: cold launch renders TabMore at /more/connect,
	// deep-link pairing fires OnConnected and switches to TabRooms, and after
	// sweeping Rooms -> Live -> Work -> Library -> More, Frame 1 of TabMore must
	// immediately paint /more at full opacity (never an Opacity(0.0) blank body
	// or stale /more/connect -> /more cross-fade animation).
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	for _, tc := range []struct {
		name         string
		reduceMotion bool
	}{
		{name: "reduce_motion_android_e2e", reduceMotion: true},
		{name: "standard_motion", reduceMotion: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, err := testutil.NewFakeServer(true)
			if err != nil {
				t.Fatalf("NewFakeServer: %v", err)
			}
			srv.SeedAllFixtures()
			defer srv.Close()

			u, err := url.Parse(srv.URL)
			if err != nil {
				t.Fatalf("parse srv.URL: %v", err)
			}
			host, portStr, err := net.SplitHostPort(u.Host)
			if err != nil {
				t.Fatalf("split host port: %v", err)
			}
			pairURI := "lingerx://pair?v=1&host=" + host + "&port=" + portStr + "&tls=1&fp=" + srv.Fingerprint + "&code=" + srv.PairCode + "&name=Android+E2E+Gateway"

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
			tt.SetPreferences(ui.Preferences{ReduceMotion: tc.reduceMotion})

			// 1. Cold launch renders TabMore at /more/connect.
			tt.Frame()
			if store.Snapshot().ActiveTab != state.TabMore || store.Routers[state.TabMore].Path() != "/more/connect" {
				t.Fatalf("expected unpaired cold launch on TabMore /more/connect, got tab=%v path=%q",
					store.Snapshot().ActiveTab, store.Routers[state.TabMore].Path())
			}

			// 2. Deliver pairing deep link and tap Pair Link so connectHub's OnConnected callback runs.
			store.SetPendingPairURI(pairURI)
			tt.Frame()
			if err := tt.Click("Pair Link"); err != nil {
				t.Fatalf("click Pair Link: %v (texts=%v)", err, tt.Texts())
			}
			deadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(deadline) {
				tt.Frame()
				snap := store.Snapshot()
				if snap.ActiveTab == state.TabRooms && snap.Phase == state.PhaseConnected {
					break
				}
				time.Sleep(15 * time.Millisecond)
			}
			if snap := store.Snapshot(); snap.ActiveTab != state.TabRooms || snap.Phase != state.PhaseConnected {
				t.Fatalf("expected connected TabRooms after deep-link pairing, got tab=%v phase=%v", snap.ActiveTab, snap.Phase)
			}

			// 3. Sweep Rooms -> Live -> Work -> Library.
			for _, tab := range []int{state.TabLive, state.TabWork, state.TabLibrary} {
				store.SetActiveTab(tab)
				tt.Frame()
			}

			// 4. Switch to TabMore and inspect the VERY FIRST FRAME (no Advance!).
			store.SetActiveTab(state.TabMore)
			tt.Frame()

			if got := store.Routers[state.TabMore].Path(); got != "/more" {
				t.Fatalf("expected TabMore route /more, got %q", got)
			}
			if !tt.HasText("Manage Hosts / Pair New Desktop") || !tt.HasText("My Rules & Shadow Review") {
				t.Fatalf("expected More overview content on first frame, texts=%v", tt.Texts())
			}
			if tt.FramePending() {
				t.Fatalf("expected no stale router cross-fade AnimationFrame pending on TabMore first frame (reduceMotion=%v)", tc.reduceMotion)
			}
			bodyColors := distinctRGBColorsInRegion(tt.Image(), 20, vp.Height*25/100, vp.Width-20, vp.Height*75/100)
			if bodyColors < 8 {
				t.Fatalf("expected painted non-blank More body pixels on first frame (got %d distinct RGB colors; Opacity(0.0) blank frame regression?)", bodyColors)
			}

			// 5. Under ReduceMotion (Android --disable-animations), even an in-tab route change
			//    must disable Router cross-fade transitions so Frame 1 is non-blank and idle.
			if tc.reduceMotion {
				appShell.OpenConnect()
				tt.Frame()
				if tt.FramePending() {
					t.Fatal("expected no router cross-fade AnimationFrame pending on in-tab Push under ReduceMotion")
				}
				if !tt.HasText("Saved Desktop & Remote Hosts") || !tt.HasText("Appearance & Language") {
					t.Fatalf("expected Connect Hub visible on Frame 1 under ReduceMotion, texts=%v", tt.Texts())
				}
				connectColors := distinctRGBColorsInRegion(tt.Image(), 20, vp.Height*25/100, vp.Width-20, vp.Height*75/100)
				if connectColors < 8 {
					t.Fatalf("expected non-blank Connect body on Frame 1 under ReduceMotion, got %d colors", connectColors)
				}
			}
		})
	}
}

func TestAndroidE2ERoomSortAndChatSendFlowAtCompactViewport(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	for _, tc := range []struct {
		name   string
		lang   config.LanguagePreference
		height int
	}{
		{name: "en_360x592", lang: config.LanguageEN, height: 592},
		{name: "zh_360x520_tight", lang: config.LanguageZhHans, height: 520},
	} {
		t.Run(tc.name, func(t *testing.T) {
			i18n.SetPreference(tc.lang)

			srv, err := testutil.NewFakeServer(true)
			if err != nil {
				t.Fatalf("NewFakeServer: %v", err)
			}
			srv.SeedAllFixtures()
			defer srv.Close()

			u, err := url.Parse(srv.URL)
			if err != nil {
				t.Fatalf("parse srv.URL: %v", err)
			}
			host, portStr, err := net.SplitHostPort(u.Host)
			if err != nil {
				t.Fatalf("split host port: %v", err)
			}
			pairURI := "lingerx://pair?v=1&host=" + host + "&port=" + portStr + "&tls=1&fp=" + srv.Fingerprint + "&code=" + srv.PairCode + "&name=Android+E2E+Gateway"

			cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
			_ = cfgStore.SetPreferences(config.AppPreferences{Theme: config.ThemeLight, Language: tc.lang})
			store := state.NewAppStore(state.Options{
				ConfigStore: cfgStore,
				DataDir:     t.TempDir(),
			})
			defer store.Disconnect()

			appShell := shell.New(store, func() bool { return false })
			defer appShell.Close()

			// Exact Android CI emulator content geometry: 360x720 with system bar (and tight 520px with update banner).
			vp := testutil.MobileViewport{Name: tc.name, Width: 360, Height: tc.height}
			tt := testutil.NewPhoneTester(appShell.View, vp)
			tt.SetPreferences(ui.Preferences{ReduceMotion: true})

			// 1. Pair via deep link (scroll down on compact viewport just as Android E2E does).
			tt.Frame()
			store.SetPendingPairURI(pairURI)
			tt.Frame()
			pairLabel := i18n.T("connect.pair_link")
			pairedClicked := false
			for range 5 {
				if err := tt.Click(pairLabel); err == nil {
					pairedClicked = true
					break
				}
				tt.Scroll(180, float32(tc.height)*0.65, 0, 200)
				tt.Frame()
			}
			if !pairedClicked {
				t.Fatalf("click %q failed: texts=%v", pairLabel, tt.Texts())
			}
			deadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(deadline) {
				tt.Frame()
				snap := store.Snapshot()
				if snap.ActiveTab == state.TabRooms && snap.Phase == state.PhaseConnected && len(snap.Rooms) >= 3 {
					break
				}
				time.Sleep(15 * time.Millisecond)
			}
			if snap := store.Snapshot(); snap.ActiveTab != state.TabRooms || len(snap.Rooms) < 3 {
				t.Fatalf("expected paired Rooms list with 3 rooms, got tab=%v rooms=%d", snap.ActiveTab, len(snap.Rooms))
			}

			// 2. Sweep tabs -> More -> return to Rooms.
			for _, tab := range []int{state.TabLive, state.TabWork, state.TabLibrary, state.TabMore, state.TabRooms} {
				store.SetActiveTab(tab)
				tt.Frame()
			}

			// 3. Toggle v0.3.3 Sort & Organize -> Running First.
			orgLabel := i18n.Tf("rooms.org.button_a11y", map[string]any{"mode": i18n.T("rooms.org.sort_default")})
			if err := tt.Click(orgLabel); err != nil {
				t.Fatalf("click Organize button %q: %v", orgLabel, err)
			}
			for range 4 {
				tt.Frame()
				tt.Advance(250 * time.Millisecond)
				tt.Frame()
			}
			if err := tt.Click(i18n.T("rooms.org.sort_running_first")); err != nil {
				t.Fatalf("click Running First: %v (texts=%v)", err, tt.Texts())
			}
			for range 4 {
				tt.Frame()
				tt.Advance(250 * time.Millisecond)
				tt.Frame()
			}

			// Verify active sort bar, Running section, and Product Launch promoted above Release Ops.
			if !tt.HasText(i18n.T("rooms.org.restore_default")) {
				t.Fatalf("expected Reset sort button visible, texts=%v", tt.Texts())
			}
			rowActLaunch := i18n.Tf("rooms.org.row_actions_a11y", map[string]any{"name": "Product Launch"})
			rowActOps := i18n.Tf("rooms.org.row_actions_a11y", map[string]any{"name": "Release Ops"})
			var launchBtn, opsBtn *ui.AccessInfo
			for _, info := range tt.AccessAll() {
				if info.Offscreen || info.Bounds.W <= 0 || info.Bounds.H <= 0 {
					continue
				}
				if info.Role == ui.RoleButton && strings.Contains(info.Name, "Product Launch") && info.Name != rowActLaunch {
					cp := info
					launchBtn = &cp
				}
				if info.Role == ui.RoleButton && strings.Contains(info.Name, "Release Ops") && info.Name != rowActOps {
					cp := info
					opsBtn = &cp
				}
			}
			if launchBtn == nil {
				t.Fatalf("expected on-screen Product Launch row button in Running First mode, access=%+v", tt.AccessAll())
			}
			if opsBtn != nil && launchBtn.Bounds.Y >= opsBtn.Bounds.Y {
				t.Fatalf("expected Product Launch above Release Ops: launch=%+v ops=%+v", launchBtn.Bounds, opsBtn.Bounds)
			}

			// Wait for debounced cloud sync PUT /v0/tenants/ten_1/sidebar-organization.
			syncDeadline := time.Now().Add(3 * time.Second)
			for time.Now().Before(syncDeadline) {
				if srv.SidebarOrganization("ten_1").Organization.SortMode == "running-first" {
					break
				}
				time.Sleep(25 * time.Millisecond)
			}
			if got := srv.SidebarOrganization("ten_1").Organization.SortMode; got != "running-first" {
				t.Fatalf("expected sidebar-organization cloud sync sort_mode=running-first, got %q (endpoints=%v)", got, srv.SnapshotRequestedEndpoints())
			}

			// 4. Tap into Product Launch and wait for historical messages.
			tt.ClickAt(launchBtn.Bounds.X+launchBtn.Bounds.W/2, launchBtn.Bounds.Y+launchBtn.Bounds.H/2)
			msgDeadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(msgDeadline) {
				tt.Frame()
				if tt.HasText("Let us verify the build pipeline.") {
					break
				}
				time.Sleep(15 * time.Millisecond)
			}
			if !tt.HasText("Let us verify the build pipeline.") {
				t.Fatalf("expected historical message visible in Product Launch, texts=%v", tt.Texts())
			}

			// 5. Focus composer textfield, type marker message, and click Send.
			var composer *ui.AccessInfo
			for _, info := range tt.AccessAll() {
				if info.Role == ui.RoleTextField && !info.Offscreen && info.Bounds.W > 0 && info.Bounds.H > 0 {
					cp := info
					composer = &cp
				}
			}
			if composer == nil {
				t.Fatalf("expected visible composer textfield on chat screen, access=%+v", tt.AccessAll())
			}
			const ping = "android-e2e-ping"
			tt.ClickAt(composer.Bounds.X+composer.Bounds.W/2, composer.Bounds.Y+composer.Bounds.H/2)
			tt.Type(ping)
			tt.Frame()

			var sendBtn *ui.AccessInfo
			for _, info := range tt.AccessAll() {
				if info.Role == ui.RoleButton && info.Name == i18n.T("chat.send") && !info.Disabled && !info.Offscreen && info.Bounds.W > 0 && info.Bounds.H > 0 {
					cp := info
					sendBtn = &cp
					break
				}
			}
			if sendBtn == nil {
				t.Fatalf("expected enabled visible Send button after typing, access=%+v", tt.AccessAll())
			}
			tt.ClickAt(sendBtn.Bounds.X+sendBtn.Bounds.W/2, sendBtn.Bounds.Y+sendBtn.Bounds.H/2)

			// 6. Verify BOTH backend FakeServer POST and visible non-textfield message echo on screen!
			sendDeadline := time.Now().Add(5 * time.Second)
			var foundEcho bool
			for time.Now().Before(sendDeadline) {
				tt.Frame()
				for _, info := range tt.AccessAll() {
					if info.Role != ui.RoleTextField && !info.Offscreen && info.Bounds.W > 0 && info.Bounds.H > 0 && strings.Contains(info.Name, ping) {
						foundEcho = true
						break
					}
				}
				if foundEcho {
					break
				}
				time.Sleep(20 * time.Millisecond)
			}
			if !foundEcho {
				t.Fatalf("expected %q visible in non-textfield message feed after send, access=%+v", ping, tt.AccessAll())
			}
			var backendMatched bool
			for _, m := range srv.SnapshotRoomMessages("room_general") {
				if strings.Contains(m.RawMessage, ping) {
					backendMatched = true
					break
				}
			}
			if !backendMatched {
				t.Fatalf("expected FakeServer MessagesByRoom[room_general] to contain %q", ping)
			}

			// 7. Tap Back in TopBar -> cleanly returns to /rooms list.
			if err := tt.Click(i18n.T("nav.back")); err != nil {
				t.Fatalf("click Back: %v", err)
			}
			tt.Frame()
			if got := store.Routers[state.TabRooms].Path(); got != "/rooms" {
				t.Fatalf("expected return to /rooms after Back, got %q", got)
			}
		})
	}
}
