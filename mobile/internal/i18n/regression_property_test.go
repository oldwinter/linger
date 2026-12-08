package i18n

import (
	"fmt"
	"math"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/config"
	"pgregory.net/rapid"
)

// Covers commits: 968ac40ea, 135ec3ba9
// Bug classes:
// - i18n-atomic-locale-snapshot-consistency
// - i18n-format-elapsed-duration-boundaries

func TestProperty_AtomicLocaleSnapshotConsistency_968ac40ea(t *testing.T) {
	origPref := ActivePreference()
	t.Cleanup(func() {
		SetSystemLocaleFunc(nil)
		SetPreference(origPref)
	})

	rapid.Check(t, func(t *rapid.T) {
		// 1. MyGoLocaleTarget invariant across arbitrary preference strings.
		rawPref := rapid.OneOf(
			rapid.SampledFrom([]string{"", "system", "auto", "en", "en-US", "zh", "zh-Hans", "zh-HK", "zh_TW", "fr-FR"}),
			rapid.String(),
		).Draw(t, "rawPref")
		norm := config.NormalizeLanguagePreference(rawPref)
		target := MyGoLocaleTarget(config.LanguagePreference(rawPref))
		if norm == config.LanguageSystem {
			if target != "" {
				t.Fatalf("MyGoLocaleTarget(%q) = %q, want empty for LanguageSystem", rawPref, target)
			}
		} else if target != ResolveLocale(norm, "") {
			t.Fatalf("MyGoLocaleTarget(%q) = %q, want %q", rawPref, target, ResolveLocale(norm, ""))
		}

		// 2. Explicit non-System preferences match ActiveLocale and ignore RefreshSystemLocale.
		explicit := rapid.SampledFrom([]config.LanguagePreference{config.LanguageEN, config.LanguageZhHans}).Draw(t, "explicit")
		wantLocale := LocaleEN
		if explicit == config.LanguageZhHans {
			wantLocale = LocaleZhHans
		}
		if got := SetPreference(explicit); got != wantLocale {
			t.Fatalf("SetPreference(%q) = %q, want %q", explicit, got, wantLocale)
		}
		osTag := rapid.SampledFrom([]string{"en-US", "zh-CN", "zh-HK", "ja-JP", ""}).Draw(t, "osTag")
		changed, resolved := RefreshSystemLocale(osTag)
		if changed || resolved != wantLocale || ActivePreference() != explicit || ActiveLocale() != wantLocale {
			t.Fatalf("RefreshSystemLocale(%q) mutated explicit pref %q: changed=%v resolved=%q activePref=%q activeLoc=%q",
				osTag, explicit, changed, resolved, ActivePreference(), ActiveLocale())
		}

		// 3. Concurrent writers + readers never observe torn snapshots or invalid locales under -race.
		var wg sync.WaitGroup
		wg.Add(3)
		go func() {
			defer wg.Done()
			for i := 0; i < 10; i++ {
				if i%3 == 0 {
					SetPreference(config.LanguageSystem)
				} else if i%3 == 1 {
					SetPreference(config.LanguageEN)
				} else {
					SetPreference(config.LanguageZhHans)
				}
			}
		}()
		go func() {
			defer wg.Done()
			for i := 0; i < 10; i++ {
				if i%2 == 0 {
					SetSystemLocaleFunc(func() string { return "zh-TW" })
					RefreshSystemLocale("zh-HK")
				} else {
					SetSystemLocaleFunc(func() string { return "en-GB" })
					RefreshSystemLocale("en-US")
				}
			}
		}()
		go func() {
			defer wg.Done()
			for i := 0; i < 20; i++ {
				loc := ActiveLocale()
				if loc != LocaleEN && loc != LocaleZhHans {
					t.Errorf("invalid ActiveLocale: %q", loc)
				}
				snap := currentState.Load()
				if snap != nil {
					if snap.pref == config.LanguageEN && snap.active != LocaleEN {
						t.Errorf("torn snapshot: pref=%q active=%q", snap.pref, snap.active)
					}
					if snap.pref == config.LanguageZhHans && snap.active != LocaleZhHans {
						t.Errorf("torn snapshot: pref=%q active=%q", snap.pref, snap.active)
					}
				}
			}
		}()
		wg.Wait()
	})
}

func TestProperty_FormatElapsedDurationBoundaries_135ec3ba9(t *testing.T) {
	origPref := ActivePreference()
	t.Cleanup(func() {
		SetPreference(origPref)
	})

	rapid.Check(t, func(t *rapid.T) {
		pref := rapid.SampledFrom([]config.LanguagePreference{config.LanguageEN, config.LanguageZhHans}).Draw(t, "pref")
		SetPreference(pref)

		sec := rapid.OneOf(
			rapid.SampledFrom([]int64{math.MinInt64, -3600, -1, 0, 1, 59, 60, 61, 3599, 3600, 3660, 7325, math.MaxInt64}),
			rapid.Int64Range(-100, 100000),
			rapid.Int64(),
		).Draw(t, "sec")

		out := FormatElapsed(sec)
		if strings.TrimSpace(out) == "" {
			t.Fatalf("FormatElapsed(%d) returned empty string", sec)
		}

		zeroOut := FormatElapsed(0)
		switch {
		case sec <= 0:
			if out != zeroOut {
				t.Fatalf("FormatElapsed(%d)=%q != FormatElapsed(0)=%q", sec, out, zeroOut)
			}
		case sec < 60:
			want := Tf("duration.seconds", map[string]any{"s": strconv.FormatInt(sec, 10)})
			if out != want {
				t.Fatalf("FormatElapsed(%d)=%q, want %q", sec, out, want)
			}
		case sec < 3600:
			m := sec / 60
			s := sec % 60
			if s < 0 || s > 59 {
				t.Fatalf("unexpected sec%%60=%d", s)
			}
			want := Tf("duration.minutes_seconds", map[string]any{
				"m": strconv.FormatInt(m, 10),
				"s": strconv.FormatInt(s, 10),
			})
			if out != want {
				t.Fatalf("FormatElapsed(%d)=%q, want %q", sec, out, want)
			}
		default:
			h := sec / 3600
			m := (sec % 3600) / 60
			if m < 0 || m > 59 {
				t.Fatalf("unexpected (sec%%3600)/60=%d", m)
			}
			want := Tf("duration.hours_minutes", map[string]any{
				"h": strconv.FormatInt(h, 10),
				"m": strconv.FormatInt(m, 10),
			})
			if out != want {
				t.Fatalf("FormatElapsed(%d)=%q, want %q", sec, out, want)
			}
			if !strings.Contains(out, fmt.Sprintf("%d", h)) {
				t.Fatalf("hour tier output %q missing hour count %d", out, h)
			}
		}
	})
}
