package config

import (
	"strings"
	"testing"

	"pgregory.net/rapid"
)

// Covers commit: 968ac40ea
// Bug class:
// - language-preference-parsing-normalization

func TestProperty_LanguagePreferenceParsingAndNormalization_968ac40ea(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		wsLead := strings.Repeat(" ", rapid.IntRange(0, 3).Draw(t, "wsLead"))
		wsTrail := strings.Repeat("\t", rapid.IntRange(0, 2).Draw(t, "wsTrail"))
		sep := rapid.SampledFrom([]string{"-", "_"}).Draw(t, "sep")
		region := rapid.SampledFrom([]string{"US", "GB", "AU", "CN", "HK", "TW", "SG", "Hans", "Hant", "Hans-CN", "Hant-HK"}).Draw(t, "region")

		// 1. All en / en-* / en_* variants parse to (LanguageEN, true).
		enBase := rapid.SampledFrom([]string{"en", "EN", "En", "eN"}).Draw(t, "enBase")
		enInput := wsLead + enBase
		if rapid.Bool().Draw(t, "enHasSubtag") {
			enInput += sep + region
		}
		enInput += wsTrail
		if got, ok := ParseLanguagePreference(enInput); !ok || got != LanguageEN {
			t.Fatalf("ParseLanguagePreference(%q) = (%q, %v), want (en, true)", enInput, got, ok)
		}

		// 2. All zh / zh-* / zh_* variants (including zh-HK, zh-TW, zh-Hant) parse to (LanguageZhHans, true).
		zhBase := rapid.SampledFrom([]string{"zh", "ZH", "Zh", "zH"}).Draw(t, "zhBase")
		zhInput := wsLead + zhBase
		if rapid.Bool().Draw(t, "zhHasSubtag") {
			zhInput += sep + region
		}
		zhInput += wsTrail
		if got, ok := ParseLanguagePreference(zhInput); !ok || got != LanguageZhHans {
			t.Fatalf("ParseLanguagePreference(%q) = (%q, %v), want (zh-Hans, true)", zhInput, got, ok)
		}

		// 3. System/auto/empty parse to (LanguageSystem, true).
		sysInput := wsLead + rapid.SampledFrom([]string{"", "system", "SYSTEM", "auto", "Auto"}).Draw(t, "sysInput") + wsTrail
		if got, ok := ParseLanguagePreference(sysInput); !ok || got != LanguageSystem {
			t.Fatalf("ParseLanguagePreference(%q) = (%q, %v), want (system, true)", sysInput, got, ok)
		}

		// 4. Unknown tags return (LanguageSystem, false).
		unknown := rapid.SampledFrom([]string{"fr", "ja-JP", "de_DE", "es", "ko", "english", "chinese", "zhx", "enx"}).Draw(t, "unknown")
		if got, ok := ParseLanguagePreference(wsLead + unknown + wsTrail); ok || got != LanguageSystem {
			t.Fatalf("ParseLanguagePreference(%q) = (%q, %v), want (system, false)", unknown, got, ok)
		}

		// 5. NormalizeLanguagePreference is idempotent and always returns one of the 3 canonical values.
		anyStr := rapid.String().Draw(t, "anyStr")
		n1 := NormalizeLanguagePreference(anyStr)
		if n1 != LanguageSystem && n1 != LanguageEN && n1 != LanguageZhHans {
			t.Fatalf("NormalizeLanguagePreference(%q) returned non-canonical %q", anyStr, n1)
		}
		n2 := NormalizeLanguagePreference(string(n1))
		if n2 != n1 {
			t.Fatalf("NormalizeLanguagePreference not idempotent: %q -> %q -> %q", anyStr, n1, n2)
		}
	})
}
