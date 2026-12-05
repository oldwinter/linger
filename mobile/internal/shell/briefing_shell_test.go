package shell_test

import (
	"context"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/live"
	"github.com/oldwinter/linger/mobile/internal/shell"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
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

	if _, ok := tt.AccessByRole(0, i18n.T("briefing.nav_a11y")); !ok {
		if !tt.HasText(i18n.T("briefing.title")) {
			t.Fatalf("expected discoverable Bot FM & Briefing entry on TabLive, texts=%v", tt.Texts())
		}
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
