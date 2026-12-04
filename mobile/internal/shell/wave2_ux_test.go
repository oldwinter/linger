package shell_test

import (
	"context"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/settings"
	"github.com/oldwinter/linger/mobile/internal/shell"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestWave2UnpairedOnboardingHidesDockAndShowsOnPair(t *testing.T) {
	restoreI18nState(t)
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	defer srv.Close()

	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfg,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()

	sh := shell.New(store, func() bool { return false })
	defer sh.Close()

	tt := testutil.NewPhoneTester(sh.View, testutil.StandardMobileViewports[1])
	tt.Frame()

	// Unpaired first launch hides the empty 5-tab dock, empty Saved Hosts tab, and redundant No Active Host card.
	if tt.HasText("Rooms") || tt.HasText("Library") {
		t.Fatalf("expected empty 5-tab dock hidden during unpaired onboarding, texts=%v", tt.Texts())
	}
	if tt.HasText("Saved Hosts") || tt.HasText("Not Connected to a Computer") || tt.HasText("No Active Host") {
		t.Fatalf("expected empty Saved Hosts and No Active Host hidden when 0 hosts paired, texts=%v", tt.Texts())
	}
	if !tt.HasText("Scan QR Code") || !tt.HasText("Appearance & Language") {
		t.Fatalf("expected Scan QR Code and Appearance quick card above the fold, texts=%v", tt.Texts())
	}

	// Pairing a host immediately restores the 5-tab bottom dock.
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	store.SetActiveTab(state.TabRooms)
	tt.Frame()
	if !tt.HasText("Rooms") || !tt.HasText("Live") || !tt.HasText("Work") || !tt.HasText("Library") || !tt.HasText("More") {
		t.Fatalf("expected 5-tab dock immediately after pairing, texts=%v", tt.Texts())
	}
}

func TestWave2SettingsUnifiedRouterNoDoubleBackAndModelsNav(t *testing.T) {
	restoreI18nState(t)
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	defer srv.Close()

	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfg,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	sh := shell.New(store, func() bool { return false })
	defer sh.Close()
	sh.Settings().Refresh(context.Background())

	store.SetActiveTab(state.TabMore)
	store.Routers[state.TabMore].Replace("/more")

	tt := testutil.NewPhoneTester(sh.View, testutil.StandardMobileViewports[1])
	settleFrame(tt)

	// Settings Overview deduplicates Appearance & Language and exposes Models & Compute + Danger Zone.
	if tt.HasText("Appearance & Language") {
		t.Fatalf("expected duplicated Appearance & Language removed from Settings Overview, texts=%v", tt.Texts())
	}
	if !tt.HasText("Models & Compute") || !tt.HasText("Danger Zone") {
		t.Fatalf("expected Models & Compute and Danger Zone on Settings Overview, texts=%v", tt.Texts())
	}

	// Navigate to Preferences via directory row -> routed through TabMore router with single Back button.
	if err := tt.Click("Security, Theme & Offline Cache"); err != nil {
		t.Fatalf("click Preferences row: %v", err)
	}
	settleFrame(tt)

	if got := store.Routers[state.TabMore].Path(); got != "/more/settings/preferences" {
		t.Fatalf("TabMore path = %q, want /more/settings/preferences", got)
	}
	if !tt.HasText("Appearance & Language") {
		t.Fatalf("expected canonical Appearance & Language card inside Preferences, texts=%v", tt.Texts())
	}
	if tt.HasText("\u2039 More") {
		t.Fatalf("expected duplicate in-page '< More' back button removed, texts=%v", tt.Texts())
	}

	backCount := 0
	for _, a := range tt.AccessAll() {
		if a.Name == i18n.T("nav.back") && !a.Offscreen && a.Bounds.W > 0 {
			backCount++
		}
	}
	if backCount != 1 {
		t.Fatalf("expected exactly 1 top-bar Back button, got %d", backCount)
	}

	// System/Top-bar Back pops cleanly back to /more Overview.
	if err := tt.Click(i18n.T("nav.back")); err != nil {
		t.Fatalf("click Back: %v", err)
	}
	settleFrame(tt)
	if got := store.Routers[state.TabMore].Path(); got != "/more" {
		t.Fatalf("expected TabMore path /more after Back, got %q", got)
	}
	if sh.Settings().ActiveSection() != settings.SectionOverview {
		t.Fatalf("expected SectionOverview after Back, got %d", sh.Settings().ActiveSection())
	}

	// FocusUpdates routes cleanly to /more/settings/preferences.
	sh.Settings().FocusUpdates()
	settleFrame(tt)
	if got := store.Routers[state.TabMore].Path(); got != "/more/settings/preferences" {
		t.Fatalf("expected /more/settings/preferences after FocusUpdates, got %q", got)
	}
	store.Routers[state.TabMore].Back()
	settleFrame(tt)

	// Models & Compute navigates directly to Live -> Compute.
	if err := tt.Click("Models & Compute"); err != nil {
		t.Fatalf("click Models & Compute: %v", err)
	}
	settleFrame(tt)
	if store.Snapshot().ActiveTab != state.TabLive || !tt.HasText(i18n.T("live.compute.desktop_title")) {
		t.Fatalf("expected Live > Compute after tapping Models & Compute, tab=%d texts=%v",
			store.Snapshot().ActiveTab, tt.Texts())
	}
}

func TestWave2WorkspaceUnifiedRouterAndDiffWrapTouchTarget(t *testing.T) {
	restoreI18nState(t)
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	defer srv.Close()

	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfg,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	sh := shell.New(store, func() bool { return false })
	defer sh.Close()
	sh.OpenWorkspaces("")
	sh.Workspaces().Refresh(context.Background())

	tt := testutil.NewPhoneTester(sh.View, testutil.StandardMobileViewports[1])
	settleFrame(tt)

	if err := tt.Click("mobile/main.go"); err != nil {
		t.Fatalf("click modified file mobile/main.go: %v (texts=%v)", err, tt.Texts())
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		settleFrame(tt)
		if store.Routers[state.TabLive].Path() == "/live/workspaces/diff" && (tt.HasText("@@ -1,3 +1,5 @@") || tt.HasText("diff --git")) {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if got := store.Routers[state.TabLive].Path(); got != "/live/workspaces/diff" {
		t.Fatalf("TabLive path = %q, want /live/workspaces/diff", got)
	}
	// Zero duplicate in-page "< Changes" back button when hosted in Shell router.
	if tt.HasText(i18n.T("ws.back_to_changes")) {
		t.Fatalf("expected duplicate in-page back button hidden in Shell router, texts=%v", tt.Texts())
	}
	// Diff Wrap toggle button must satisfy >=44pt WCAG/HIG touch target.
	wrapRect, ok := tt.Find(i18n.T("terminals.detail.wrap_off"))
	if !ok {
		t.Fatalf("missing Wrap/Scroll button in diff viewer, texts=%v", tt.Texts())
	}
	if wrapRect.W < theme.TouchTarget || wrapRect.H < theme.TouchTarget {
		t.Fatalf("ws_diff_wrap touch target %.1fx%.1f < %.0fpt", wrapRect.W, wrapRect.H, theme.TouchTarget)
	}

	// Single Shell Back pops cleanly back to /live/workspaces.
	if err := tt.Click(i18n.T("nav.back")); err != nil {
		t.Fatalf("click Back: %v", err)
	}
	settleFrame(tt)
	if got := store.Routers[state.TabLive].Path(); got != "/live/workspaces" {
		t.Fatalf("expected /live/workspaces after Back, got %q", got)
	}
}

func TestWave2ChatTopBarRoomInfoSearchAndNoInspectorBar(t *testing.T) {
	restoreI18nState(t)
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedWaveC1Fixtures()
	defer srv.Close()

	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfg,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	if err := store.LoadRoomMessages(context.Background(), "room_general", false); err != nil {
		t.Fatalf("LoadRoomMessages: %v", err)
	}

	sh := shell.New(store, func() bool { return false })
	defer sh.Close()
	sh.OpenRoom("room_general")

	tt := testutil.NewPhoneTester(sh.View, testutil.StandardMobileViewports[1])
	settleFrame(tt)

	// Redundant secondary "Inspector" / "N messages" bar must be gone.
	if tt.HasText("Inspector") || tt.HasText("Room Inspector") {
		t.Fatalf("expected developer jargon Inspector removed from Chat, texts=%v", tt.Texts())
	}

	// Top bar Room info (i) button must exist with >=44pt touch target and open Room info sheet.
	infoRect, ok := tt.Find(i18n.T("rooms.title.inspector"))
	if !ok {
		t.Fatalf("expected top-bar Room info button, texts=%v", tt.Texts())
	}
	if infoRect.W < theme.TouchTarget || infoRect.H < theme.TouchTarget {
		t.Fatalf("Room info button %.1fx%.1f < %.0fpt", infoRect.W, infoRect.H, theme.TouchTarget)
	}

	// Top bar Search button toggles inline in-room message search bar.
	if err := tt.Click(i18n.T("chat.search_a11y")); err != nil {
		t.Fatalf("click chat search button: %v", err)
	}
	settleFrame(tt)
	if !sh.Rooms().IsChatSearchOpen("room_general") {
		t.Fatal("expected in-room message search bar open")
	}

	if err := tt.Click(i18n.T("rooms.title.inspector")); err != nil {
		t.Fatalf("click Room info button: %v", err)
	}
	settleFrame(tt)
	if !tt.HasText(i18n.T("rooms.title.inspector")) {
		t.Fatalf("expected Room info sheet opened, texts=%v", tt.Texts())
	}
}

func TestWave2OfflineBannerAskOfflineAssistantCTA(t *testing.T) {
	restoreI18nState(t)
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	defer srv.Close()

	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfg,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	sh := shell.New(store, func() bool { return false })
	defer sh.Close()

	// Transition offline -> Offline banner renders direct one-tap Ask Offline Assistant CTA.
	store.SetOnline(false)
	store.SetActiveTab(state.TabRooms)
	tt := testutil.NewPhoneTester(sh.View, testutil.StandardMobileViewports[1])
	settleFrame(tt)

	cta := i18n.T("edge.assist.offline_cta_btn")
	if !tt.HasText(cta) {
		t.Fatalf("expected offline banner CTA %q, texts=%v", cta, tt.Texts())
	}
	if err := tt.Click(cta); err != nil {
		t.Fatalf("click %q: %v", cta, err)
	}
	settleFrame(tt)
	if !tt.HasText(i18n.T("edge.assist.title")) {
		t.Fatalf("expected Edge Assistant sheet opened from offline banner CTA, texts=%v", tt.Texts())
	}
}
