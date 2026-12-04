package settings_test

import (
	"context"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/biometrics"
	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/settings"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestWebSearchKeyDeletionRequiresActionSheetConfirmation(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	h := newSettingsHarness(t, biometrics.FaceID, nil)
	if len(h.srv.WebSearch.Backends) < 2 {
		t.Fatal("expected seeded web search backends on C2FakeServer")
	}
	// Mark Tavily (index 1, Keyless: false) as having a saved API key.
	h.srv.WebSearch.Backends[1].KeyState = "saved"
	h.srv.WebSearch.Backends[1].Status = "ready"
	h.srv.SavedSearchKeys[h.srv.WebSearch.Backends[1].ID] = "tvly-test-key"
	backendName := h.srv.WebSearch.Backends[1].Name

	h.screen.Refresh(context.Background())
	h.screen.SelectSection(settings.SectionIntegrations)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			h.screen.View(c)
		})
	}, testutil.StandardMobileViewports[1])
	settle(tt)

	// Tap Remove Key -> must open destructive ActionSheet confirmation before deleting!
	clickOrScroll(t, tt, "Remove Key")
	if !tt.HasText("Remove " + backendName + " API Key?") {
		t.Fatalf("expected destructive Remove API Key confirmation ActionSheet, texts=%v", tt.Texts())
	}

	// Tap Cancel -> key must still be saved.
	if err := tt.Click("Cancel"); err != nil {
		t.Fatalf("click Cancel: %v", err)
	}
	settle(tt)
	if h.srv.WebSearch.Backends[1].KeyState != "saved" {
		t.Fatal("Cancel must not delete saved web search API key")
	}

	// Re-open and confirm Remove Key -> deletes key cleanly.
	clickOrScroll(t, tt, "Remove Key")
	// Inside ActionSheet, "Remove Key" is the destructive action button (wait for sheet).
	settle(tt)
	if err := tt.Click("Remove Key"); err != nil {
		t.Fatalf("click Remove Key confirm: %v (texts=%v)", err, tt.Texts())
	}
	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		return h.srv.WebSearch.Backends[1].KeyState != "saved"
	})
}

func TestPersonalInsightDeleteErrorRendersInlineOnInsightsCard(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	h := newSettingsHarness(t, biometrics.FaceID, nil)
	h.srv.PersonalInsights = []api.PersonalInsight{
		{
			ID:        "ins_fail_1",
			Dimension: "preference",
			Statement: "Prefers concise deployment digests",
			CreatedAt: time.Now().UTC(),
		},
	}
	h.screen.Refresh(context.Background())
	h.screen.SelectSection(settings.SectionProfile)

	// Close the fake server BEFORE tapping Prune so DeletePersonalInsight deterministically fails!
	h.srv.Close()

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			h.screen.View(c)
		})
	}, testutil.StandardMobileViewports[1])
	settle(tt)

	// Scroll down to Personal Insights card, tap Prune, and confirm Delete Insight.
	clickOrScroll(t, tt, "Prune")
	if err := tt.Click("Delete Insight"); err != nil {
		t.Fatalf("click Delete Insight: %v (texts=%v)", err, tt.Texts())
	}

	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		return tt.HasText("Dismiss")
	})

	// Verify the Dismiss error banner is rendered inline inside the Personal Insights section
	// (below the Personal Insights heading, NOT off-screen at the top of the page).
	insRect, okIns := tt.Find("Personal Insights (1)")
	disRect, okDis := tt.Find("Dismiss")
	if !okIns || !okDis {
		t.Fatalf("expected both Personal Insights heading and inline error Dismiss button, okIns=%v okDis=%v texts=%v", okIns, okDis, tt.Texts())
	}
	if disRect.Y < insRect.Y {
		t.Fatalf("expected insight error banner below Personal Insights header (inline), got disRect.Y=%.1f < insRect.Y=%.1f", disRect.Y, insRect.Y)
	}
}
