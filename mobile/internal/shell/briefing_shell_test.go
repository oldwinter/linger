package shell_test

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/live"
	"github.com/oldwinter/linger/mobile/internal/shell"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
	voicecore "github.com/oldwinter/linger/mobile/internal/voice"
)

func waitShellCond(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("timed out waiting for shell briefing state")
}

func TestShellBriefingOpenCrossTabMiniBarReceiptNavigationAndSuspend(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	srv.ConfigureBriefing(func(st *testutil.BriefingServerState) {
		st.AckWAV = nil // avoid opening OS speaker device in headless shell tests
	})
	sess := srv.SeedBriefingSession(api.BriefingStyleDuo, true) // script_only avoids OS audio hardware in headless CI
	sess.Manifest.Chapters[0].DurationMs = 60000
	sess.Manifest.Chapters[1].DurationMs = 60000
	sess.Manifest.TotalDurationMs = 120000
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

	sh := shell.New(store, func() bool { return false })
	defer sh.Close()

	// 1. Discoverable entry on TabLive (TopBar icon button + Live > Runs entry card).
	store.SetActiveTab(state.TabLive)
	sh.Live().SelectSegment(live.SegmentRuns)
	tt := testutil.NewPhoneTester(sh.View, testutil.StandardMobileViewports[1])
	tt.Frame()

	if _, ok := tt.AccessByRole(ui.RoleButton, i18n.T("briefing.nav_a11y")); !ok {
		t.Fatalf("expected discoverable Bot FM & Briefing TopBar button on TabLive, texts=%v", tt.Texts())
	}
	if !tt.HasText(i18n.T("briefing.title")) {
		t.Fatalf("expected Bot FM & Briefing entry card on TabLive Runs, texts=%v", tt.Texts())
	}

	// 2. OpenBriefing() opens sheet; inject long script session and start playing.
	sh.OpenBriefing()
	sh.BriefingScreen().Player().SetSession(&sess)
	if err := sh.BriefingScreen().Player().Play(context.Background()); err != nil {
		t.Fatalf("Play: %v", err)
	}
	waitShellCond(t, func() bool {
		return sh.BriefingScreen().IsPlaying()
	})
	tt.Frame()
	if !sh.BriefingScreen().IsOpen() {
		t.Fatal("expected Briefing sheet open after Shell.OpenBriefing()")
	}

	// 3. Minimize sheet -> cross-tab persistent mini playback bar renders across ALL 5 tabs without stopping audio!
	sh.BriefingScreen().Minimize()
	for _, tab := range []int{state.TabRooms, state.TabLive, state.TabWork, state.TabLibrary, state.TabMore} {
		store.SetActiveTab(tab)
		tt.Frame()
		if !sh.BriefingScreen().IsMinimizedActive() {
			t.Fatalf("tab %d: expected minimized briefing mini-bar active", tab)
		}
		if !sh.BriefingScreen().IsPlaying() {
			t.Fatalf("tab %d: switching tabs must not stop briefing playback", tab)
		}
		if !tt.HasText(sess.Manifest.Title) {
			t.Fatalf("tab %d: expected persistent mini-bar title %q, texts=%v", tab, sess.Manifest.Title, tt.Texts())
		}
	}

	// 4. Mini-bar 1-tap Pause & Resume works without reopening sheet.
	if err := tt.Click(i18n.T("briefing.btn.pause")); err != nil {
		t.Fatalf("click mini-bar Pause: %v", err)
	}
	tt.Frame()
	if sh.BriefingScreen().IsPlaying() {
		t.Fatal("expected mini-bar Pause to pause playback")
	}
	if !sh.BriefingScreen().IsMinimizedActive() {
		t.Fatal("expected mini-bar to remain visible while paused")
	}

	if err := tt.Click(i18n.T("briefing.btn.play")); err != nil {
		t.Fatalf("click mini-bar Play: %v", err)
	}
	waitShellCond(t, func() bool {
		return sh.BriefingScreen().IsPlaying()
	})
	tt.Frame()

	// 5. Reopen via mini-bar, submit Barge-In, and verify Open chat navigates straight to TabRooms room_general.
	sh.BriefingScreen().Reopen()
	if _, err := sh.BriefingScreen().Player().SubmitBargeIn(context.Background(), "Summarize release status"); err != nil {
		t.Fatalf("SubmitBargeIn: %v", err)
	}
	for range 4 {
		tt.Frame()
		tt.Advance(250 * time.Millisecond)
		tt.Frame()
	}
	if !tt.HasText(i18n.T("briefing.receipt.open_chat")) {
		t.Fatalf("expected Open chat receipt CTA, texts=%v", tt.Texts())
	}
	if err := tt.Click(i18n.T("briefing.receipt.open_chat")); err != nil {
		t.Fatalf("click Open chat receipt button: %v", err)
	}
	tt.Frame()
	if got := store.Snapshot().ActiveTab; got != state.TabRooms {
		t.Fatalf("ActiveTab after receipt Open chat = %d, want TabRooms (%d)", got, state.TabRooms)
	}
	if got := store.Routers[state.TabRooms].Path(); got != "/rooms/room_general" {
		t.Fatalf("TabRooms path = %q, want /rooms/room_general", got)
	}
	if !sh.BriefingScreen().IsMinimizedActive() {
		t.Fatal("expected persistent mini-bar active after jumping to room chat")
	}

	// 6. Resume and verify Shell.SetSuspended(true) pauses playback cleanly.
	if err := sh.BriefingScreen().Player().ResumeAfterBargeIn(context.Background()); err != nil {
		t.Fatalf("ResumeAfterBargeIn: %v", err)
	}
	waitShellCond(t, func() bool {
		return sh.BriefingScreen().Player().Snapshot().Status == voicecore.BriefingStatusPlaying
	})
	sh.SetSuspended(true)
	store.SetSuspended(true)
	tt.Frame()
	if st := sh.BriefingScreen().Player().Snapshot().Status; st != voicecore.BriefingStatusPaused {
		t.Fatalf("status after SetSuspended(true) = %q, want paused", st)
	}
	store.SetSuspended(false)
	sh.SetSuspended(false)
}

func TestShellVoiceBriefingMutualExclusionAndSingleMiniBar(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	sess := srv.SeedBriefingSession(api.BriefingStyleDuo, true)
	sess.Manifest.Chapters[0].DurationMs = 60000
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

	sh := shell.New(store, func() bool { return false })
	defer sh.Close()

	// 1. Start playing Briefing with its sheet open.
	sh.OpenBriefing()
	sh.BriefingScreen().Player().SetSession(&sess)
	if err := sh.BriefingScreen().Player().Play(context.Background()); err != nil {
		t.Fatalf("Play: %v", err)
	}
	waitShellCond(t, func() bool {
		return sh.BriefingScreen().IsPlaying()
	})

	// 2. OpenVoice must pause Briefing playback AND close/minimize Briefing sheet so sheets/audio never collide.
	sh.OpenVoice("room_general", "Product Launch")
	if sh.BriefingScreen().IsPlaying() {
		t.Fatal("expected Shell.OpenVoice to pause active Commute Briefing playback")
	}
	if sh.BriefingScreen().IsOpen() {
		t.Fatal("expected Shell.OpenVoice to minimize/close open Briefing sheet")
	}
	if !sh.Voice().IsOpen() {
		t.Fatal("expected Live Voice sheet open after Shell.OpenVoice")
	}

	// 3. Opening Briefing while idle Live Voice sheet is open dismisses idle Live Voice sheet (no stacked sheets).
	sh.OpenBriefing()
	if sh.Voice().IsOpen() {
		t.Fatal("expected Shell.OpenBriefing to dismiss idle Live Voice sheet")
	}
	if !sh.BriefingScreen().IsOpen() {
		t.Fatal("expected Briefing sheet open after Shell.OpenBriefing")
	}

	// 4. Minimize Briefing while a Live Voice call is checking/connecting & minimized -> NEVER stack two mini-bars!
	sh.BriefingScreen().Minimize()
	// Hold a voice session setup in flight (PhaseCheckingPolicy -> IsCallActive() == true) using a server gate.
	gate := make(chan struct{})
	srv.SetBeforeServe(func(_ http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/v0/tenants/"+srv.TenantID+"/voice-media-policy" {
			<-gate
		}
		return false
	})
	defer func() {
		close(gate)
		srv.SetBeforeServe(nil)
	}()

	go func() {
		_ = sh.Voice().Controller().Connect(context.Background(), "room_general", "Product Launch", api.VoicePurposeChatLive)
	}()
	waitShellCond(t, func() bool {
		return sh.Voice().IsCallActive()
	})
	sh.Voice().Minimize()

	if !sh.Voice().IsMinimizedActive() || !sh.BriefingScreen().IsMinimizedActive() {
		t.Fatalf("expected both voice and briefing eligible for minimized state (voice=%v briefing=%v)",
			sh.Voice().IsMinimizedActive(), sh.BriefingScreen().IsMinimizedActive())
	}

	store.SetActiveTab(state.TabRooms)
	tt := testutil.NewPhoneTester(sh.View, testutil.StandardMobileViewports[1])
	tt.Frame()

	// Voice mini-bar must take priority; Briefing mini-bar must NOT stack below it.
	voiceBanner := i18n.Tf("voice.minimized_banner", map[string]any{"room": "Product Launch"})
	if !tt.HasText(voiceBanner) {
		t.Fatalf("expected Live Voice mini-bar %q rendered, texts=%v", voiceBanner, tt.Texts())
	}
	if tt.HasText(sess.Manifest.Title) {
		t.Fatalf("Briefing mini-bar %q must NOT stack vertically alongside Live Voice mini-bar, texts=%v", sess.Manifest.Title, tt.Texts())
	}
}

func TestShellBriefingColdLaunchIdleAndNarrow320TopBar(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	// 1. Cold-launch unpaired Shell renders cleanly with idle Briefing sheet short-circuited.
	unpairedCfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	unpairedStore := state.NewAppStore(state.Options{
		ConfigStore: unpairedCfg,
		DataDir:     t.TempDir(),
	})
	defer unpairedStore.Disconnect()
	unpairedShell := shell.New(unpairedStore, func() bool { return false })
	defer unpairedShell.Close()
	unpairedShell.OpenConnect()

	ttCold := testutil.NewPhoneTester(unpairedShell.View, testutil.StandardMobileViewports[0]) // 320x640
	ttCold.Frame()
	if unpairedShell.BriefingScreen().IsOpen() || unpairedShell.BriefingScreen().IsMinimizedActive() {
		t.Fatal("cold-launch Briefing screen must remain idle")
	}

	// 2. Narrow 320px TabLive TopBar keeps Briefing, Workspaces, and Terminals buttons inside bounds.
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	defer srv.Close()

	for _, loc := range []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans} {
		i18n.SetPreference(loc)
		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		_ = cfgStore.SetPreferences(config.AppPreferences{Language: loc})
		store := state.NewAppStore(state.Options{
			ConfigStore: cfgStore,
			DataDir:     t.TempDir(),
		})
		if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
			store.Disconnect()
			t.Fatalf("ConfigurePreviewHost: %v", err)
		}
		sh := shell.New(store, func() bool { return false })
		store.SetActiveTab(state.TabLive)
		tt := testutil.NewPhoneTester(sh.View, testutil.StandardMobileViewports[0]) // 320x640
		tt.Frame()
		for _, key := range []string{"briefing.nav_a11y", "ws.nav_a11y", "terminals.nav_a11y"} {
			lbl := i18n.T(key)
			info, ok := tt.AccessByRole(ui.RoleButton, lbl)
			if !ok {
				sh.Close()
				store.Disconnect()
				t.Fatalf("locale %s 320px: missing TabLive top-bar button %q", loc, lbl)
			}
			if info.Bounds.W < theme.TouchTarget || info.Bounds.H < theme.TouchTarget {
				sh.Close()
				store.Disconnect()
				t.Fatalf("locale %s 320px: button %q bounds %.1fx%.1f below %.1fpt", loc, lbl, info.Bounds.W, info.Bounds.H, theme.TouchTarget)
			}
			if info.Bounds.X < 0 || info.Bounds.X+info.Bounds.W > 320.5 {
				sh.Close()
				store.Disconnect()
				t.Fatalf("locale %s 320px: button %q clipped outside 320px: %+v", loc, lbl, info.Bounds)
			}
		}
		sh.Close()
		store.Disconnect()
	}
}

func TestShellBriefingMiniBarFoldableAndZhHansThemes(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	sess := srv.SeedBriefingSession(api.BriefingStyleDuo, true)
	sess.Manifest.Chapters[0].DurationMs = 60000
	defer srv.Close()

	for _, tc := range []struct {
		name string
		loc  config.LanguagePreference
		dark bool
		vp   testutil.MobileViewport
	}{
		{"en_light_390", config.LanguageEN, false, testutil.StandardMobileViewports[1]},
		{"zh_dark_390", config.LanguageZhHans, true, testutil.StandardMobileViewports[1]},
		{"zh_light_foldable_720", config.LanguageZhHans, false, testutil.FoldableViewports[1]},
		{"en_dark_foldable_669", config.LanguageEN, true, testutil.FoldableViewports[4]},
	} {
		t.Run(tc.name, func(t *testing.T) {
			i18n.SetPreference(tc.loc)
			cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
			themePref := config.ThemeLight
			if tc.dark {
				themePref = config.ThemeDark
			}
			_ = cfgStore.SetPreferences(config.AppPreferences{Theme: themePref, Language: tc.loc})
			store := state.NewAppStore(state.Options{
				ConfigStore: cfgStore,
				DataDir:     t.TempDir(),
			})
			defer store.Disconnect()
			if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
				t.Fatalf("ConfigurePreviewHost: %v", err)
			}

			sh := shell.New(store, func() bool { return tc.dark })
			defer sh.Close()
			sh.BriefingScreen().Player().SetSession(&sess)
			sh.BriefingScreen().Minimize()

			store.SetActiveTab(state.TabLive)
			tt := testutil.NewPhoneTester(sh.View, tc.vp)
			tt.Frame()
			if !tt.HasText(sess.Manifest.Title) {
				t.Fatalf("%s: expected minimized briefing mini-bar rendered, texts=%v", tc.name, tt.Texts())
			}
			if !tt.HasText(i18n.T("briefing.title")) {
				t.Fatalf("%s: expected localized Bot FM & Briefing entry %q, texts=%v", tc.name, i18n.T("briefing.title"), tt.Texts())
			}
		})
	}
}
