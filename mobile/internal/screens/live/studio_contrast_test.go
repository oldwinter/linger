package live_test

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/screens/live"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func studioRelativeLuminance(c ui.Color) float64 {
	lin := func(v uint8) float64 {
		s := float64(v) / 255.0
		if s <= 0.03928 {
			return s / 12.92
		}
		return math.Pow((s+0.055)/1.055, 2.4)
	}
	return 0.2126*lin(c.R) + 0.7152*lin(c.G) + 0.0722*lin(c.B)
}

func studioContrastRatio(fg, bg ui.Color) float64 {
	l1 := studioRelativeLuminance(fg)
	l2 := studioRelativeLuminance(bg)
	if l1 < l2 {
		l1, l2 = l2, l1
	}
	return (l1 + 0.05) / (l2 + 0.05)
}

func TestStudioPaletteWCAGAAAndOverlays(t *testing.T) {
	pal := live.DefaultStudioPalette

	pairs := []struct {
		name string
		fg   ui.Color
		bg   ui.Color
		min  float64
	}{
		// Frosted Dark Card (#181B26)
		{"FrostedDark Primary on Bg", pal.FrostedDarkPrimary, pal.FrostedDarkBg, 15.0},
		{"FrostedDark Secondary on Bg", pal.FrostedDarkSecondary, pal.FrostedDarkBg, 10.0},

		// Dawn Warm White Card (#FFFDF8) — never light yellow text on white!
		{"DawnCard Primary on Bg", pal.DawnCardPrimary, pal.DawnCardBg, 17.0},
		{"DawnCard Secondary on Bg", pal.DawnCardSecondary, pal.DawnCardBg, 7.0},
		{"DawnCard AmberAccent on Bg", pal.DawnCardAmberAccent, pal.DawnCardBg, 4.5},

		// 7-State comedy accents on FrostedDarkBg (#181B26)
		{"StateIdle on FrostedDark", pal.StateIdle, pal.FrostedDarkBg, 4.5},
		{"StateWorking on FrostedDark", pal.StateWorking, pal.FrostedDarkBg, 7.0},
		{"StateLookAround on FrostedDark", pal.StateLookAround, pal.FrostedDarkBg, 7.0},
		{"StateNeedsYou on FrostedDark", pal.StateNeedsYou, pal.FrostedDarkBg, 8.5},
		{"StateError on FrostedDark", pal.StateError, pal.FrostedDarkBg, 6.0},
		{"StateWaitingQuota on FrostedDark", pal.StateWaitingQuota, pal.FrostedDarkBg, 8.0},
		{"StateDone on FrostedDark", pal.StateDone, pal.FrostedDarkBg, 9.0},
		{"StateCompacting on FrostedDark", pal.StateCompacting, pal.FrostedDarkBg, 7.0},

		// 7-State comedy accents on CinemaFrameBg (#1B1E28)
		{"StateIdle on CinemaFrame", pal.StateIdle, pal.CinemaFrameBg, 4.5},
		{"StateWorking on CinemaFrame", pal.StateWorking, pal.CinemaFrameBg, 7.0},
		{"StateNeedsYou on CinemaFrame", pal.StateNeedsYou, pal.CinemaFrameBg, 8.5},
		{"StateError on CinemaFrame", pal.StateError, pal.CinemaFrameBg, 6.0},
		{"StateWaitingQuota on CinemaFrame", pal.StateWaitingQuota, pal.CinemaFrameBg, 8.0},
		{"StateDone on CinemaFrame", pal.StateDone, pal.CinemaFrameBg, 9.0},

		// Dark glyph legibility inside raised amber/coral/green comedy signboards
		{"Signboard glyph on StateNeedsYou", pal.DawnCardPrimary, pal.StateNeedsYou, 7.0},
		{"Alert glyph on StateError", pal.DawnCardPrimary, pal.StateError, 5.5},
		{"Check glyph on StateDone", pal.DawnCardPrimary, pal.StateDone, 8.0},

		// Luminous Handoff Lanes 2.0 directional role chips (Out / In / Both)
		{"RoleOut text on LaneRoleOut", pal.DawnCardPrimary, pal.LaneRoleOut, 7.0},
		{"RoleIn text on LaneRoleIn", pal.DawnCardPrimary, pal.LaneRoleIn, 8.0},
		{"RoleBoth text on LaneRoleBoth", pal.DawnCardPrimary, pal.LaneRoleBoth, 7.0},

		// Dark mode selected pill vs inactive pill distinction (V3 Swiss Matte Carbon)
		{"Dark active pill text on bg", theme.Extra(theme.TownDark()).DockActiveText, theme.Extra(theme.TownDark()).DockActivePill, 15.0},
		{"Dark active pill bg vs inactive MutedBg", theme.Extra(theme.TownDark()).DockActivePill, theme.Extra(theme.TownDark()).MutedBg, 10.0},
	}

	for _, tc := range pairs {
		got := studioContrastRatio(tc.fg, tc.bg)
		if got < tc.min {
			t.Errorf("%s contrast = %.2f:1, want >= %.1f:1 (fg=%+v bg=%+v)", tc.name, got, tc.min, tc.fg, tc.bg)
		}
	}
}

func TestStudioCopyZeroExclamationMarksInBothLocales(t *testing.T) {
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot resolve caller path")
	}
	localesDir := filepath.Clean(filepath.Join(filepath.Dir(file), "..", "..", "i18n", "locales"))
	for _, name := range []string{"en.json", "zh-Hans.json"} {
		raw, err := os.ReadFile(filepath.Join(localesDir, name))
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		var m map[string]string
		if err := json.Unmarshal(raw, &m); err != nil {
			t.Fatalf("parse %s: %v", name, err)
		}
		studioKeys := 0
		for k, v := range m {
			if !strings.HasPrefix(k, "studio.") {
				continue
			}
			studioKeys++
			if strings.ContainsAny(v, "!\uff01") {
				t.Errorf("%s key %q contains forbidden exclamation mark: %q", name, k, v)
			}
			if strings.Contains(v, "...") {
				t.Errorf("%s key %q contains ASCII ellipsis '...' (use Unicode '…'): %q", name, k, v)
			}
		}
		if studioKeys == 0 {
			t.Fatalf("expected studio.* keys in %s", name)
		}
	}
}
