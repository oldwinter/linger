// Package theme defines Linger's Linear-inspired Light and Dark ui.Theme palettes,
// calibrated semantic accents, elevation tokens, and crisp vector icons drawn with ui.Painter.
package theme

import (
	"hash/fnv"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/config"
)

// NaturePalette holds Linger's calibrated muted jewel-tone accents used for avatars,
// tags, room markers, and live activity indicators.
type NaturePalette struct {
	Sun       ui.Color
	Lichen    ui.Color
	Rain      ui.Color
	Butter    ui.Color
	Lake      ui.Color
	Bubblegum ui.Color
	Grass     ui.Color
	Lavender  ui.Color
	Acorn     ui.Color
	Bluebell  ui.Color
	Fawn      ui.Color
}

// Nature exposes the calibrated Linear-aligned palette for avatars and categorical markers.
var Nature = NaturePalette{
	Sun:       ui.Hex("#D96B52"),
	Lichen:    ui.Hex("#6A9955"),
	Rain:      ui.Hex("#3E9BA8"),
	Butter:    ui.Hex("#C99A32"),
	Lake:      ui.Hex("#3E9B78"),
	Bubblegum: ui.Hex("#C86292"),
	Grass:     ui.Hex("#4CB782"),
	Lavender:  ui.Hex("#7E76D8"),
	Acorn:     ui.Hex("#B88438"),
	Bluebell:  ui.Hex("#5E6AD2"),
	Fawn:      ui.Hex("#8875A8"),
}

// TouchTarget is the minimum side of an interactive control on phone and tablet.
const TouchTarget float32 = 44

// ElevationTokens holds subtle shadow and hairline-highlight colors shared by tactile controls
// and sculpted surfaces.
type ElevationTokens struct {
	Raised     ui.Color
	RaisedSoft ui.Color
	Inset      ui.Color
}

// Elevation exposes Linear-inspired subtle raised-surface shadows and top bevel highlights.
var Elevation = ElevationTokens{
	Raised:     ui.RGBA(10, 12, 18, 0.14),
	RaisedSoft: ui.RGBA(10, 12, 18, 0.09),
	Inset:      ui.RGBA(255, 255, 255, 0.18),
}

// ExtraTokens holds Linear surface, elevation, brand indigo, and chat tokens beyond ui.Theme.
type ExtraTokens struct {
	SidebarBg       ui.Color
	MutedBg         ui.Color
	ElevatedBg      ui.Color
	SubtleBorder    ui.Color
	Divider         ui.Color
	CardShadow      ui.Color
	CardHighlight   ui.Color
	AccentHighlight ui.Color
	TextSubtle      ui.Color
	Brand           ui.Color
	BrandText       ui.Color
	BrandTint       ui.Color
	OnBrand         ui.Color
	OnDanger        ui.Color
	Info            ui.Color
	InfoTint        ui.Color
	DangerTint      ui.Color
	WarnTint        ui.Color
	OKTint          ui.Color
	OwnBubbleBg     ui.Color
	OwnBubbleText   ui.Color
	PeerBubbleBg    ui.Color
	HeroGradFrom    ui.Color
	HeroGradTo      ui.Color
	OnAvatar        ui.Color
}

var (
	townLightExtra = ExtraTokens{
		SidebarBg:       ui.Hex("#F2F4F7"),
		MutedBg:         ui.Hex("#EEF0F4"),
		ElevatedBg:      ui.Hex("#FFFFFF"),
		SubtleBorder:    ui.RGBA(17, 19, 24, 0.08),
		Divider:         ui.RGBA(17, 19, 24, 0.06),
		CardShadow:      ui.RGBA(17, 19, 24, 0.04),
		CardHighlight:   ui.RGBA(255, 255, 255, 0.95),
		AccentHighlight: ui.RGBA(255, 255, 255, 0.22),
		TextSubtle:      ui.Hex("#848B98"),
		Brand:           ui.Hex("#5460C8"),
		BrandText:       ui.Hex("#434EB3"),
		BrandTint:       ui.RGBA(84, 96, 200, 0.10),
		OnBrand:         ui.Hex("#FFFFFF"),
		OnDanger:        ui.Hex("#FFFFFF"),
		Info:            ui.Hex("#2563EB"),
		InfoTint:        ui.RGBA(37, 99, 235, 0.09),
		DangerTint:      ui.RGBA(201, 55, 44, 0.08),
		WarnTint:        ui.RGBA(148, 91, 0, 0.09),
		OKTint:          ui.RGBA(29, 122, 76, 0.09),
		OwnBubbleBg:     ui.Hex("#5460C8"),
		OwnBubbleText:   ui.Hex("#FFFFFF"),
		PeerBubbleBg:    ui.Hex("#FFFFFF"),
		HeroGradFrom:    ui.Hex("#FFFFFF"),
		HeroGradTo:      ui.Hex("#F4F6FA"),
		OnAvatar:        ui.Hex("#FFFFFF"),
	}
	townDarkExtra = ExtraTokens{
		SidebarBg:       ui.Hex("#0C0D10"),
		MutedBg:         ui.Hex("#15171C"),
		ElevatedBg:      ui.Hex("#191C22"),
		SubtleBorder:    ui.RGBA(255, 255, 255, 0.075),
		Divider:         ui.RGBA(255, 255, 255, 0.055),
		CardShadow:      ui.RGBA(0, 0, 0, 0.36),
		CardHighlight:   ui.RGBA(255, 255, 255, 0.045),
		AccentHighlight: ui.RGBA(255, 255, 255, 0.18),
		TextSubtle:      ui.Hex("#646973"),
		Brand:           ui.Hex("#5E6AD2"),
		BrandText:       ui.Hex("#9FA8FF"),
		BrandTint:       ui.RGBA(94, 106, 210, 0.16),
		OnBrand:         ui.Hex("#FFFFFF"),
		OnDanger:        ui.Hex("#0B0C0E"),
		Info:            ui.Hex("#6CA4F8"),
		InfoTint:        ui.RGBA(108, 164, 248, 0.14),
		DangerTint:      ui.RGBA(241, 106, 99, 0.14),
		WarnTint:        ui.RGBA(230, 180, 80, 0.14),
		OKTint:          ui.RGBA(76, 183, 130, 0.14),
		OwnBubbleBg:     ui.Hex("#1B1F33"),
		OwnBubbleText:   ui.Hex("#F7F8F8"),
		PeerBubbleBg:    ui.Hex("#121419"),
		HeroGradFrom:    ui.Hex("#14161C"),
		HeroGradTo:      ui.Hex("#0C0D10"),
		OnAvatar:        ui.Hex("#F7F8F8"),
	}
)

// TownLight returns Linger's Linear-inspired cool architectural Light ui.Theme.
func TownLight() *ui.Theme {
	return &ui.Theme{
		Dark:            false,
		Background:      ui.Hex("#F7F8FA"),
		Surface:         ui.Hex("#FFFFFF"),
		SurfaceHover:    ui.Hex("#F3F5F8"),
		SurfacePressed:  ui.Hex("#E9ECF1"),
		Border:          ui.Hex("#E2E5EC"),
		Text:            ui.Hex("#111318"),
		TextMuted:       ui.Hex("#5A616E"),
		Accent:          ui.Hex("#5460C8"),
		AccentHover:     ui.Hex("#4752B8"),
		AccentPressed:   ui.Hex("#3C46A3"),
		AccentText:      ui.Hex("#FFFFFF"),
		InactiveAccent:  ui.Hex("#7D8492"),
		Danger:          ui.Hex("#C9372C"),
		Warning:         ui.Hex("#945B00"),
		Success:         ui.Hex("#1D7A4C"),
		Selection:       ui.RGBA(84, 96, 200, 0.18),
		Focus:           ui.RGBA(84, 96, 200, 0.42),
		FocusRingWidth:  2,
		FocusRingOffset: 1,
		Inverse:         ui.Hex("#111318"),
		InverseText:     ui.Hex("#F7F8FA"),
		Scrollbar:       ui.RGBA(17, 19, 24, 0.18),
		Radius:          8,
		Spacing:         4,
		FontSize:        14.5,
	}
}

// TownDark returns Linger's Linear-inspired deep obsidian & indigo Dark ui.Theme.
func TownDark() *ui.Theme {
	return &ui.Theme{
		Dark:            true,
		Background:      ui.Hex("#08090A"),
		Surface:         ui.Hex("#101114"),
		SurfaceHover:    ui.Hex("#16181D"),
		SurfacePressed:  ui.Hex("#1D2026"),
		Border:          ui.Hex("#22252C"),
		Text:            ui.Hex("#F7F8F8"),
		TextMuted:       ui.Hex("#8A8F98"),
		Accent:          ui.Hex("#5E6AD2"),
		AccentHover:     ui.Hex("#6D79E3"),
		AccentPressed:   ui.Hex("#4D59BC"),
		AccentText:      ui.Hex("#FFFFFF"),
		InactiveAccent:  ui.Hex("#686D77"),
		Danger:          ui.Hex("#F16A63"),
		Warning:         ui.Hex("#E6B450"),
		Success:         ui.Hex("#4CB782"),
		Selection:       ui.RGBA(94, 106, 210, 0.28),
		Focus:           ui.RGBA(110, 123, 242, 0.55),
		FocusRingWidth:  2,
		FocusRingOffset: 1,
		Inverse:         ui.Hex("#F7F8F8"),
		InverseText:     ui.Hex("#0B0C0E"),
		Scrollbar:       ui.RGBA(255, 255, 255, 0.16),
		Radius:          8,
		Spacing:         4,
		FontSize:        14.5,
	}
}

// Extra returns supplementary Linear surface and semantic tokens matching t.Dark.
func Extra(t *ui.Theme) ExtraTokens {
	if t != nil && t.Dark {
		return townDarkExtra
	}
	return townLightExtra
}

// TerminalPalette holds the monospace terminal and unified diff plate colors. The plate stays dark in both
// Light and Dark themes, so it ships one precision slate-black palette per appearance.
type TerminalPalette struct {
	Bg         ui.Color
	HeaderBg   ui.Color
	Border     ui.Color
	Ink        ui.Color
	Muted      ui.Color
	PillBg     ui.Color
	DiffHunkFg ui.Color
	DiffHunkBg ui.Color
	DiffAddFg  ui.Color
	DiffAddBg  ui.Color
	DiffDelFg  ui.Color
	DiffDelBg  ui.Color
}

var (
	terminalPaletteLight = TerminalPalette{
		Bg:         ui.Hex("#0D0E11"),
		HeaderBg:   ui.Hex("#15171C"),
		Border:     ui.RGBA(17, 19, 24, 0.16),
		Ink:        ui.Hex("#EBEDF0"),
		Muted:      ui.Hex("#8A8F98"),
		PillBg:     ui.Hex("#20232B"),
		DiffHunkFg: ui.Hex("#79B8FF"),
		DiffHunkBg: ui.RGBA(121, 184, 255, 0.14),
		DiffAddFg:  ui.Hex("#6CE0A5"),
		DiffAddBg:  ui.RGBA(76, 183, 130, 0.18),
		DiffDelFg:  ui.Hex("#FF8F8A"),
		DiffDelBg:  ui.RGBA(241, 106, 99, 0.18),
	}
	terminalPaletteDark = TerminalPalette{
		Bg:         ui.Hex("#0A0B0D"),
		HeaderBg:   ui.Hex("#121419"),
		Border:     ui.RGBA(255, 255, 255, 0.08),
		Ink:        ui.Hex("#EBEDF0"),
		Muted:      ui.Hex("#8A8F98"),
		PillBg:     ui.Hex("#1B1E26"),
		DiffHunkFg: ui.Hex("#79B8FF"),
		DiffHunkBg: ui.RGBA(121, 184, 255, 0.14),
		DiffAddFg:  ui.Hex("#6CE0A5"),
		DiffAddBg:  ui.RGBA(76, 183, 130, 0.20),
		DiffDelFg:  ui.Hex("#FF8F8A"),
		DiffDelBg:  ui.RGBA(241, 106, 99, 0.20),
	}
)

// TerminalPlateColors returns the terminal plate palette matching t.Dark.
func TerminalPlateColors(t *ui.Theme) TerminalPalette {
	if t != nil && t.Dark {
		return terminalPaletteDark
	}
	return terminalPaletteLight
}

// Terminal attach status dot colors read on the dark plate in both themes.
var (
	TerminalStatusOnline  = ui.Hex("#4CB782")
	TerminalStatusPolling = ui.Hex("#6CA4F8")
)

// ScannerPalette holds the full-screen camera viewfinder and modal scrim tokens.
// Camera chrome remains high-contrast dark over the live preview in both Light and Dark themes.
type ScannerPalette struct {
	Backdrop      ui.Color
	MaskScrim     ui.Color
	ModalScrim    ui.Color
	FrameGuide    ui.Color
	ControlBg     ui.Color
	ControlBorder ui.Color
	Ink           ui.Color
	MutedInk      ui.Color
	WarnBg        ui.Color
	WarnAccent    ui.Color
}

var (
	scannerPaletteLight = ScannerPalette{
		Backdrop:      ui.Hex("#0B0C0D"),
		MaskScrim:     ui.RGBA(0, 0, 0, 0.56),
		ModalScrim:    ui.RGBA(0, 0, 0, 0.52),
		FrameGuide:    ui.RGBA(255, 255, 255, 0.24),
		ControlBg:     ui.RGBA(14, 15, 18, 0.78),
		ControlBorder: ui.RGBA(255, 255, 255, 0.22),
		Ink:           ui.Hex("#F7F8F8"),
		MutedInk:      ui.Hex("#D4D6DC"),
		WarnBg:        ui.RGBA(58, 34, 12, 0.92),
		WarnAccent:    ui.Hex("#F0AA3E"),
	}
	scannerPaletteDark = ScannerPalette{
		Backdrop:      ui.Hex("#08090A"),
		MaskScrim:     ui.RGBA(0, 0, 0, 0.60),
		ModalScrim:    ui.RGBA(0, 0, 0, 0.62),
		FrameGuide:    ui.RGBA(255, 255, 255, 0.24),
		ControlBg:     ui.RGBA(14, 15, 18, 0.82),
		ControlBorder: ui.RGBA(255, 255, 255, 0.20),
		Ink:           ui.Hex("#F7F8F8"),
		MutedInk:      ui.Hex("#D4D6DC"),
		WarnBg:        ui.RGBA(58, 34, 12, 0.92),
		WarnAccent:    ui.Hex("#F0AA3E"),
	}
)

// ScannerOverlayColors returns the camera scanner overlay palette matching t.Dark.
func ScannerOverlayColors(t *ui.Theme) ScannerPalette {
	if t != nil && t.Dark {
		return scannerPaletteDark
	}
	return scannerPaletteLight
}

// Resolve picks Light or Dark according to user preference and system appearance.
func Resolve(pref config.ThemePreference, systemDark bool) *ui.Theme {
	return ResolveWithDensity(pref, systemDark, false)
}

// ResolveWithDensity picks Light or Dark and applies comfortable (Spacing=4) or compact (Spacing=2) density.
func ResolveWithDensity(pref config.ThemePreference, systemDark, compact bool) *ui.Theme {
	var t *ui.Theme
	switch pref {
	case config.ThemeLight:
		t = TownLight()
	case config.ThemeDark:
		t = TownDark()
	default:
		if systemDark {
			t = TownDark()
		} else {
			t = TownLight()
		}
	}
	if compact {
		t.Spacing = 2
	}
	return t
}

// IsCompact reports whether t is configured for compact layout density.
func IsCompact(t *ui.Theme) bool {
	return t != nil && t.Spacing > 0 && t.Spacing <= 2
}

var avatarSwatches = []ui.Color{
	Nature.Bluebell,
	Nature.Lake,
	Nature.Lavender,
	Nature.Rain,
	Nature.Sun,
	Nature.Grass,
	Nature.Acorn,
	Nature.Fawn,
	Nature.Bubblegum,
	Nature.Lichen,
}

// AvatarColor deterministically maps any entity name to a calibrated Linear palette swatch.
func AvatarColor(key string) ui.Color {
	h := fnv.New32a()
	_, _ = h.Write([]byte(key))
	return avatarSwatches[int(h.Sum32())%len(avatarSwatches)]
}
