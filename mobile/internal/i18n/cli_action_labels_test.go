package i18n

import (
	"strings"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/config"
)

func TestCliActionCanonical13CatalogAndDiffFields(t *testing.T) {
	t.Cleanup(func() { SetPreference(config.LanguageEN) })

	wantCodes := []string{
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

	// Verify all 13 canonical action codes in both EN and zh-Hans.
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

	// Verify sanitized fail-closed fallback for unknown action codes.
	SetPreference(config.LanguageEN)
	fb := CliActionPresentationForCode("custom.\u202eaction\x07")
	if fb.Known || !fb.DefaultCritical || strings.Contains(fb.Title, "\u202e") || !strings.Contains(fb.Title, "custom.action") {
		t.Fatalf("unexpected sanitized fallback title: %+v", fb)
	}
	if got := CliActionDiffValueLabel("routing_tier", "local_only"); got == "" || got == "local_only" {
		t.Fatalf("expected localized routing_tier enum value, got %q", got)
	}
	if got := CliActionDiffValueLabel("task_kind", "meeting_notes"); got == "" {
		t.Fatal("expected localized task_kind value")
	}
}
