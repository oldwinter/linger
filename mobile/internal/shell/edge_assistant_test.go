package shell_test

import (
	"context"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/settings"
	"github.com/oldwinter/linger/mobile/internal/shell"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestEdgeAIPreferencesAndScenarioEMiniAnotherMeAcrossViewportsAndLocales(t *testing.T) {
	restoreI18nState(t)

	ctx := context.Background()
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

	if err := store.SetEdgeAIEnabled(true); err != nil {
		t.Fatalf("SetEdgeAIEnabled: %v", err)
	}
	if err := store.ConfigurePreviewHost(ctx, srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	// Seed SQLite Memory + Wiki so Mini Emergency Another Me has grounded local knowledge offline.
	cs := store.Cache()
	if cs == nil {
		t.Fatal("expected SQLite cache store")
	}
	now := time.Now().UTC()
	if err := cs.UpsertMemoryEntries(ctx, "ten_1", []api.PersonalMemoryEntryC2{
		{
			ID:        "mem_standup",
			Kind:      "daily",
			Title:     "Morning Standup Decisions",
			Summary:   "Ship Edge AI offline scenarios after passing race tests.",
			UpdatedAt: now,
		},
	}); err != nil {
		t.Fatalf("UpsertMemoryEntries: %v", err)
	}
	if err := cs.UpsertWikiNodes(ctx, "ten_1", []api.WikiGraphNode{
		{
			ID:          "wiki_edge",
			Title:       "On-Device Model Policy",
			Category:    "Architecture",
			Description: "Pure-Go zero-CGO fallback with loopback local runner option.",
			Body:        "Keep battery floor at 20 percent and enforce thermal guard.",
		},
	}); err != nil {
		t.Fatalf("UpsertWikiNodes: %v", err)
	}

	sh := shell.New(store, func() bool { return false })
	defer sh.Close()

	// 1) Verify More -> Prefs with Edge AI enabled across narrow 320px, 390px, and unfolded foldable 720x840
	// in both English and Simplified Chinese (zh-Hans) with strict a11y + bounds checks.
	locales := []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans}
	viewports := []testutil.MobileViewport{
		testutil.StandardMobileViewports[0], // 320x640
		testutil.StandardMobileViewports[1], // 390x844
		{Name: "foldable_720x840", Width: 720, Height: 840, Top: 32, Bottom: 24},
	}

	store.SetActiveTab(state.TabMore)
	sh.Settings().SelectSection(settings.SectionPreferences)

	for _, lang := range locales {
		i18n.SetPreference(lang)
		for _, vp := range viewports {
			vp := vp
			t.Run("prefs_"+string(lang)+"_"+vp.Name, func(t *testing.T) {
				tt := testutil.NewPhoneTester(func(c *ui.Context) {
					c.SetTheme(theme.TownLight())
					sh.View(c)
				}, vp)
				settleFrame(tt)
				assertVisibleControlsHaveValidBounds(t, tt, "MorePrefs_EdgeAI_"+string(lang), vp)
				assertAccessibleControlLabelsAndTargets(t, tt, "MorePrefs_EdgeAI_"+string(lang), vp)
			})
		}
	}

	// 2) Scenario E: Desktop goes offline/asleep -> open Mini Emergency Another Me sheet -> ask grounded question
	// -> verify citation -> click Queue Handoff to Another Me -> reconnect -> verify handoff drains automatically.
	i18n.SetPreference(config.LanguageEN)
	store.SetOnline(false)
	sh.OpenEdgeAssistant()

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		sh.View(c)
	}, testutil.StandardMobileViewports[1])
	settleFrame(tt)

	if !tt.HasText(i18n.T("edge.assist.title")) {
		t.Fatalf("expected Mini Emergency Another Me sheet title %q", i18n.T("edge.assist.title"))
	}
	if !tt.HasText(i18n.T("edge.assist.badge_desktop_asleep")) {
		t.Fatalf("expected Desktop Asleep badge %q while offline", i18n.T("edge.assist.badge_desktop_asleep"))
	}

	sh.AskEdgeAssistant("What was decided in Morning Standup?")
	handoffBtn := i18n.T("edge.assist.queue_handoff_btn")
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if tt.HasText("Morning Standup Decisions") {
			if _, ok := tt.Find(handoffBtn); ok {
				break
			}
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !tt.HasText("Morning Standup Decisions") {
		t.Fatal("expected grounded Mini Another Me answer citing Morning Standup Decisions")
	}

	// Queue handoff while Desktop is asleep.
	if err := tt.Click(handoffBtn); err != nil {
		t.Fatalf("click %q: %v", handoffBtn, err)
	}
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if store.Snapshot().PendingHandoffs == 1 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if got := store.Snapshot().PendingHandoffs; got != 1 {
		t.Fatalf("expected PendingHandoffs=1 while offline, got %d", got)
	}

	// Desktop reconnects -> automatic outbox drain relays handoff to full Another Me!
	store.SetOnline(true)
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if store.Snapshot().PendingHandoffs == 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if got := store.Snapshot().PendingHandoffs; got != 0 {
		t.Fatalf("expected automatic handoff relay on reconnect (PendingHandoffs=0), got %d", got)
	}
}
