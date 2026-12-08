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
	if pres := CliActionPresentationForCode("privacy.intercept.allow"); pres.Known || !pres.DefaultCritical {
		t.Fatalf("privacy.intercept.allow must stay unknown and fail-closed critical: %+v", pres)
	}

	// Verify canonical aliases normalize cleanly in both EN and zh-Hans.
	aliasPairs := [][2]string{
		{"privacy.mode.downgrade", "privacy.policy.downgrade"},
		{"privacy.vault.purge", "privacy.vault.clear"},
	}
	for _, pref := range []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans} {
		SetPreference(pref)
		for _, pair := range aliasPairs {
			got := CliActionPresentationForCode(pair[0])
			want := CliActionPresentationForCode(pair[1])
			if !got.Known || got != want {
				t.Fatalf("locale %s alias %s = %+v, want %+v", pref, pair[0], got, want)
			}
		}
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

	// Verify Mobile zh-Hans terminology anchors (Room -> \u623f\u95f4, Agent -> \u667a\u80fd\u4f53),
	// Magpie routing copy, narrow-screen button copy, and fixed 2-step confirm button copy.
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
	if got := CliActionPresentationForCode("models.magpie.takeover"); got.Title != "\u542f\u7528 Magpie \u7f51\u5173\u63a5\u7ba1" || got.ApproveLabel != "\u542f\u7528\u63a5\u7ba1" {
		t.Fatalf("unexpected zh-Hans models.magpie.takeover copy: %+v", got)
	}
	if got := CliActionPresentationForCode("models.magpie.restore"); got.Title != "\u6062\u590d\u539f\u6709\u76f4\u8fde\u8def\u7531" || got.ApproveLabel != "\u6062\u590d\u76f4\u8fde" {
		t.Fatalf("unexpected zh-Hans models.magpie.restore copy: %+v", got)
	}
	if got := CliActionPresentationForCode("widgets.desktop_pin").DenyLabel; got != "\u6682\u4e0d\u7f6e\u9876" {
		t.Fatalf("unexpected zh-Hans widgets.desktop_pin deny copy: %q", got)
	}
	if got := T("decision.cli_action.arm_confirm_btn"); got != "\u786e\u8ba4\u6267\u884c" {
		t.Fatalf("unexpected zh-Hans arm_confirm_btn: %q", got)
	}
	if got := CliActionDiffValueLabel("mode", "permissive"); got != "\u5bbd\u677e" {
		t.Fatalf("unexpected zh-Hans permissive value: %q", got)
	}
	if got := CliActionDiffValueLabel("magpie_takeover", "true"); got != "\u5f00\u542f" {
		t.Fatalf("unexpected zh-Hans magpie_takeover true value: %q", got)
	}

	// Verify all canonical diff fields + W1-A emitted diff field aliases in both EN and zh-Hans.
	diffFields := []string{
		"privacy_mode", "mode", "task_kind", "routing_tier", "tier",
		"require_airlock", "require_privacy_airlock_on_cloud",
		"glossary_count", "vault_entries", "model_id", "model", "disk_size",
		"memory_guard", "memory_guard_override", "gateway_target",
		"gateway_port", "port", "magpie_takeover", "runtime",
		"screen_recall", "time_window", "desktop_pinned", "room_state",
		"setting_key", "computer", "model_source", "kit_version",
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

	// Verify EN Magpie routing copy, arm confirm copy, permissive value, and sanitized unknown fallback.
	SetPreference(config.LanguageEN)
	if got := CliActionPresentationForCode("models.magpie.takeover"); got.Title != "Enable Magpie gateway takeover" || got.ApproveLabel != "Enable takeover" {
		t.Fatalf("unexpected EN models.magpie.takeover copy: %+v", got)
	}
	if got := CliActionPresentationForCode("models.magpie.restore"); got.Title != "Restore direct routing" || got.ApproveLabel != "Restore direct" {
		t.Fatalf("unexpected EN models.magpie.restore copy: %+v", got)
	}
	if got := T("decision.cli_action.arm_confirm_btn"); got != "Confirm action" {
		t.Fatalf("unexpected EN arm_confirm_btn: %q", got)
	}
	if got := CliActionDiffValueLabel("mode", "permissive"); got != "Permissive" {
		t.Fatalf("unexpected EN permissive value: %q", got)
	}
	fb := CliActionPresentationForCode("custom.\u202eaction\x07")
	if fb.Known || !fb.DefaultCritical || strings.Contains(fb.Title, "\u202e") || !strings.Contains(fb.Title, "custom.action") {
		t.Fatalf("unexpected sanitized fallback title: %+v", fb)
	}
	if got := CliActionDiffValueLabel("routing_tier", "local_only"); got != "Local only" {
		t.Fatalf("unexpected EN routing_tier enum value: %q", got)
	}
	if got := CliActionDiffValueLabel("task_kind", "meeting_notes"); got == "" {
		t.Fatal("expected localized task_kind value")
	}
}
