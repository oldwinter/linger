package settings

import (
	"strings"
	"testing"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestEdgeAIPreferencesHidesBridgeByDefaultAndPolishesZhHans(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	scr := New(Deps{})
	t.Cleanup(scr.Close)
	prefs := config.AppPreferences{
		EdgeAI: config.EdgeAIPreferences{
			Enabled: true,
			Backend: "auto",
		},
	}

	tt := ui.NewTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.viewEdgeAIPreferencesCard(c, prefs)
	}, 390, 2400)

	// Default Auto mode shows honest built-in hint and hides loopback URL + bridge model catalog.
	tt.Frame()
	if !tt.HasText(i18n.T("edge.prefs.status_builtin")) {
		t.Fatalf("expected built-in instant status badge %q", i18n.T("edge.prefs.status_builtin"))
	}
	if !tt.HasText(i18n.T("edge.prefs.mode_hint_builtin")) {
		t.Fatalf("expected built-in honest hint %q", i18n.T("edge.prefs.mode_hint_builtin"))
	}
	if !tt.HasText(i18n.T("edge.prefs.bridge_advanced_show")) {
		t.Fatalf("expected experimental bridge disclosure button %q", i18n.T("edge.prefs.bridge_advanced_show"))
	}
	if tt.HasText(i18n.T("edge.prefs.probe_btn")) {
		t.Fatalf("expected loopback bridge Probe button to be hidden in default Auto mode")
	}

	// Expanding experimental bridge settings reveals loopback bridge controls and profiles.
	if err := tt.Click(i18n.T("edge.prefs.bridge_advanced_show")); err != nil {
		t.Fatalf("failed to click experimental bridge disclosure button: %v", err)
	}
	tt.Frame()
	if !tt.HasText(i18n.T("edge.prefs.bridge_advanced_hide")) {
		t.Fatalf("expected disclosure label to toggle to %q", i18n.T("edge.prefs.bridge_advanced_hide"))
	}
	if !tt.HasText(i18n.T("edge.prefs.probe_btn")) {
		t.Fatalf("expected Probe button after opening experimental bridge settings")
	}

	// Built-in mode hides both the disclosure button and loopback bridge controls.
	prefs.EdgeAI.Backend = "builtin"
	tt.Frame()
	if tt.HasText(i18n.T("edge.prefs.probe_btn")) {
		t.Fatalf("expected Probe button hidden in Built-in mode")
	}
	if tt.HasText(i18n.T("edge.prefs.bridge_advanced_show")) {
		t.Fatalf("expected bridge disclosure hidden in Built-in mode")
	}

	// Bridge (Lab) mode exposes the lab hint and Probe button directly.
	prefs.EdgeAI.Backend = "llama_cpp"
	tt.Frame()
	if !tt.HasText(i18n.T("edge.prefs.mode_hint_bridge_lab")) {
		t.Fatalf("expected Bridge (Lab) honest hint %q", i18n.T("edge.prefs.mode_hint_bridge_lab"))
	}
	if !tt.HasText(i18n.T("edge.prefs.probe_btn")) {
		t.Fatalf("expected Probe button in Bridge (Lab) mode")
	}

	// Verify zh-Hans edge copy contains zero leaked engineering jargon.
	i18n.SetPreference(config.LanguageZhHans)
	for _, key := range []string{
		"edge.prefs.title",
		"edge.prefs.status_builtin",
		"edge.prefs.enable_sub",
		"edge.prefs.mode_hint_builtin",
		"edge.prefs.sc_search_label",
		"edge.prefs.sc_search_sub",
		"edge.prefs.sc_guard_sub",
		"edge.assist.subtitle",
		"edge.assist.empty_body",
	} {
		val := i18n.T(key)
		for _, forbidden := range []string{"Edge AI", "Go", "FTS5", "RRF", "SQLite", "API"} {
			if strings.Contains(val, forbidden) {
				t.Errorf("zh-Hans %q contains leaked jargon %q: %q", key, forbidden, val)
			}
		}
	}
}
