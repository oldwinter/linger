package i18n

import (
	"strings"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/config"
)

func TestCliActionCanonical16CatalogAndDiffFields(t *testing.T) {
	t.Cleanup(func() { SetPreference(config.LanguageEN) })

	wantCodes := []string{
		"ambient.recall.delete_recent",
		"ambient.recall.enable",
		"models.download",
		"models.kit.apply",
		"models.load.force_memory",
		"models.magpie.restore",
		"models.magpie.takeover",
		"models.remove",
		"models.source.switch",
		"prefs.security.change",
		"privacy.glossary.remove_or_clear",
		"privacy.policy.downgrade",
		"privacy.routing.downgrade",
		"privacy.vault.clear",
		"room.archive",
		"widgets.desktop_pin",
	}
	gotCodes := CanonicalCliActionCodes()
	if len(gotCodes) != len(wantCodes) {
		t.Fatalf("CanonicalCliActionCodes len=%d, want %d: %v", len(gotCodes), len(wantCodes), gotCodes)
	}
	for i := range wantCodes {
		if gotCodes[i] != wantCodes[i] {
			t.Fatalf("code[%d] = %q, want %q", i, gotCodes[i], wantCodes[i])
		}
	}

	// privacy.intercept.allow is Hard DENY and must never be registered as a canonical Tier C action.
	if pres := CliActionPresentationForCode("privacy.intercept.allow"); pres.Known {
		t.Fatal("privacy.intercept.allow must not be registered as a known Tier C action")
	}

	// Verify all 16 canonical action codes in both EN and zh-Hans.
	for _, pref := range []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans} {
		SetPreference(pref)
		if DecisionKindLabel("cli_action_confirmation") == "cli_action_confirmation" {
			t.Fatalf("locale %s missing DecisionKindLabel for cli_action_confirmation", pref)
		}
		for _, code := range wantCodes {
			pres := CliActionPresentationForCode(code)
			if !pres.Known || strings.TrimSpace(pres.Title) == "" || strings.TrimSpace(pres.ApproveLabel) == "" || strings.TrimSpace(pres.DenyLabel) == "" {
				t.Fatalf("locale %s code %s incomplete presentation: %+v", pref, code, pres)
			}
		}
	}

	// Verify Mobile zh-Hans terminology anchors (Room -> \u623f\u95f4, Agent -> \u667a\u80fd\u4f53).
	SetPreference(config.LanguageZhHans)
	if got := CliActionPresentationForCode("room.archive").Title; got != "\u5f52\u6863\u623f\u95f4" {
		t.Fatalf("zh-Hans room.archive title = %q", got)
	}
	if got := CliActionPresentationForCode("privacy.vault.clear").Title; !strings.Contains(got, "\u623f\u95f4") || strings.Contains(got, "Room") {
		t.Fatalf("zh-Hans privacy.vault.clear title violates Mobile glossary: %q", got)
	}
	if got := T("decision.cli_action.rationale_title"); !strings.Contains(got, "\u667a\u80fd\u4f53") || strings.Contains(got, "Agent") {
		t.Fatalf("zh-Hans rationale_title violates Mobile glossary: %q", got)
	}
	if got := CliActionDiffFieldLabel("room_state"); got != "\u623f\u95f4\u72b6\u6001" {
		t.Fatalf("zh-Hans room_state field label = %q", got)
	}

	// Verify all 17 canonical diff fields + 2 bonus W1-A fields + unknown fallback.
	diffFields := []string{
		"privacy_mode", "task_kind", "routing_tier", "require_airlock",
		"glossary_count", "vault_entries", "model_id", "disk_size",
		"memory_guard", "gateway_target", "gateway_port", "screen_recall",
		"time_window", "desktop_pinned", "room_state", "setting_key",
		"computer", "model_source", "kit_version",
	}
	for _, pref := range []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans} {
		SetPreference(pref)
		for _, field := range diffFields {
			lbl := CliActionDiffFieldLabel(field)
			if strings.TrimSpace(lbl) == "" || lbl == field {
				t.Fatalf("locale %s field %s not localized: %q", pref, field, lbl)
			}
		}
	}

	// Verify unknown action_code strips Bidi/control chars before fallback interpolation.
	SetPreference(config.LanguageEN)
	fb := CliActionPresentationForCode("custom.\u202eaction\x07")
	if fb.Known || strings.Contains(fb.Title, "\u202e") || !strings.Contains(fb.Title, "custom.action") {
		t.Fatalf("unexpected sanitized fallback title: %+v", fb)
	}
	if got := CliActionDiffValueLabel("routing_tier", "local_only"); got != "Local only" {
		t.Fatalf("unexpected EN routing_tier enum value: %q", got)
	}
	if got := CliActionDiffValueLabel("task_kind", "meeting_notes"); got == "" {
		t.Fatal("expected localized task_kind value")
	}
}
