// Package theme defines LingerX Mobile's v2 Light ("Paper Warmth") and Dark
// ("Obsidian Warmth") ui.Theme palettes, calibrated semantic accents, elevation
// tokens, atmospheric voice gradients, and crisp vector icons drawn with ui.Painter.
package theme

import (
	"hash/fnv"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/config"
)

// NaturePalette holds LingerX's calibrated organic jewel-tone accents used for
// circular avatars, tags, room markers, and live activity indicators.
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

// Nature exposes the calibrated palette for circular avatars and categorical markers.
var Nature = NaturePalette{
	Sun:       ui.Hex("#D96B4F"),
	Lichen:    ui.Hex("#5B9462"),
	Rain:      ui.Hex("#3B91A3"),
	Butter:    ui.Hex("#C7922E"),
	Lake:      ui.Hex("#2F9B7B"),
	Bubblegum: ui.Hex("#C75E8E"),
	Grass:     ui.Hex("#3EB480"),
	Lavender:  ui.Hex("#7871D8"),
	Acorn:     ui.Hex("#B37D3B"),
	Bluebell:  ui.Hex("#3E74E8"),
	Fawn:      ui.Hex("#8872A8"),
}

// TouchTarget is the minimum side of an interactive control on phone and tablet.
const TouchTarget float32 = 44

// ElevationTokens holds soft diffuse shadow and top-sheen colors shared by tactile controls
// and floating surfaces.
type ElevationTokens struct {
	Raised     ui.Color
	RaisedSoft ui.Color
	Inset      ui.Color
}

// Elevation exposes subtle raised-surface shadows and whisper top-edge highlights.
var Elevation = ElevationTokens{
	Raised:     ui.RGBA(18, 16, 12, 0.14),
	RaisedSoft: ui.RGBA(18, 16, 12, 0.08),
	Inset:      ui.RGBA(255, 255, 255, 0.14),
}

// ExtraTokens holds warm surface elevation, brand signal accent, composer, dock,
// atmospheric voice glow, and chat tokens beyond ui.Theme.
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
	DockBg          ui.Color
	DockActivePill  ui.Color
	ComposerBg      ui.Color
	ComposerBorder  ui.Color
	VoiceGlowInner  ui.Color
	VoiceGlowOuter  ui.Color
	OrbCoreFrom     ui.Color
	OrbCoreTo       ui.Color
}

var (
	townLightExtra = ExtraTokens{
		SidebarBg:       ui.Hex("#EFEDE7"),
		MutedBg:         ui.Hex("#ECEAE3"),
		ElevatedBg:      ui.Hex("#FFFFFF"),
		SubtleBorder:    ui.RGBA(23, 23, 22, 0.055),
		Divider:         ui.RGBA(23, 23, 22, 0.065),
		CardShadow:      ui.RGBA(20, 18, 14, 0.055),
		CardHighlight:   ui.RGBA(255, 255, 255, 0.96),
		AccentHighlight: ui.RGBA(255, 255, 255, 0.18),
		TextSubtle:      ui.Hex("#827F77"),
		Brand:           ui.Hex("#2563EB"),
		BrandText:       ui.Hex("#1D4ED8"),
		BrandTint:       ui.RGBA(37, 99, 235, 0.095),
		OnBrand:         ui.Hex("#FFFFFF"),
		OnDanger:        ui.Hex("#FFFFFF"),
		Info:            ui.Hex("#1D5FD6"),
		InfoTint:        ui.RGBA(29, 95, 214, 0.09),
		DangerTint:      ui.RGBA(201, 53, 43, 0.085),
		WarnTint:        ui.RGBA(154, 91, 0, 0.095),
		OKTint:          ui.RGBA(22, 121, 75, 0.095),
		OwnBubbleBg:     ui.Hex("#1B1B19"),
		OwnBubbleText:   ui.Hex("#FFFFFF"),
		PeerBubbleBg:    ui.Hex("#FFFFFF"),
		HeroGradFrom:    ui.Hex("#FFFFFF"),
		HeroGradTo:      ui.Hex("#F3F1EB"),
		OnAvatar:        ui.Hex("#FFFFFF"),
		DockBg:          ui.Hex("#FAF9F6"),
		DockActivePill:  ui.RGBA(23, 23, 22, 0.075),
		ComposerBg:      ui.Hex("#FFFFFF"),
		ComposerBorder:  ui.RGBA(23, 23, 22, 0.09),
		VoiceGlowInner:  ui.RGBA(37, 99, 235, 0.14),
		VoiceGlowOuter:  ui.RGBA(37, 99, 235, 0.0),
		OrbCoreFrom:     ui.Hex("#2D6BF0"),
		OrbCoreTo:       ui.Hex("#1D9B84"),
	}
	townDarkExtra = ExtraTokens{
		SidebarBg:       ui.Hex("#141413"),
		MutedBg:         ui.Hex("#21201F"),
		ElevatedBg:      ui.Hex("#272624"),
		SubtleBorder:    ui.RGBA(255, 253, 248, 0.065),
		Divider:         ui.RGBA(255, 253, 248, 0.06),
		CardShadow:      ui.RGBA(0, 0, 0, 0.42),
		CardHighlight:   ui.RGBA(255, 253, 248, 0.045),
		AccentHighlight: ui.RGBA(255, 255, 255, 0.24),
		TextSubtle:      ui.Hex("#787670"),
		Brand:           ui.Hex("#336BE8"),
		BrandText:       ui.Hex("#8EB4FF"),
		BrandTint:       ui.RGBA(74, 127, 247, 0.16),
		OnBrand:         ui.Hex("#FFFFFF"),
		OnDanger:        ui.Hex("#10100F"),
		Info:            ui.Hex("#74AEFF"),
		InfoTint:        ui.RGBA(116, 174, 255, 0.14),
		DangerTint:      ui.RGBA(242, 109, 101, 0.14),
		WarnTint:        ui.RGBA(240, 180, 76, 0.14),
		OKTint:          ui.RGBA(62, 207, 142, 0.14),
		OwnBubbleBg:     ui.Hex("#272624"),
		OwnBubbleText:   ui.Hex("#F3F2EE"),
		PeerBubbleBg:    ui.Hex("#1A1918"),
		HeroGradFrom:    ui.Hex("#1F1E1C"),
		HeroGradTo:      ui.Hex("#141413"),
		OnAvatar:        ui.Hex("#F7F6F2"),
		DockBg:          ui.Hex("#141413"),
		DockActivePill:  ui.RGBA(255, 253, 248, 0.10),
		ComposerBg:      ui.Hex("#1E1D1C"),
		ComposerBorder:  ui.RGBA(255, 253, 248, 0.095),
		VoiceGlowInner:  ui.RGBA(62, 152, 245, 0.22),
		VoiceGlowOuter:  ui.RGBA(16, 16, 15, 0.0),
		OrbCoreFrom:     ui.Hex("#4B86FF"),
		OrbCoreTo:       ui.Hex("#33C48D"),
	}
)

// TownLight returns LingerX's Muse/Grok-inspired paper-warm architectural Light ui.Theme.
func TownLight() *ui.Theme {
	return &ui.Theme{
		Dark:            false,
		Background:      ui.Hex("#F5F4F0"),
		Surface:         ui.Hex("#FFFFFF"),
		SurfaceHover:    ui.Hex("#F2F0EA"),
		SurfacePressed:  ui.Hex("#E7E4DC"),
		Border:          ui.Hex("#E2DFD7"),
		Text:            ui.Hex("#171716"),
		TextMuted:       ui.Hex("#5C5A55"),
		Accent:          ui.Hex("#171716"),
		AccentHover:     ui.Hex("#2C2B29"),
		AccentPressed:   ui.Hex("#383734"),
		AccentText:      ui.Hex("#FFFFFF"),
		InactiveAccent:  ui.Hex("#827F77"),
		Danger:          ui.Hex("#C9352B"),
		Warning:         ui.Hex("#9A5B00"),
		Success:         ui.Hex("#16794B"),
		Selection:       ui.RGBA(37, 99, 235, 0.16),
		Focus:           ui.RGBA(37, 99, 235, 0.42),
		FocusRingWidth:  2,
		FocusRingOffset: 1,
		Inverse:         ui.Hex("#171716"),
		InverseText:     ui.Hex("#F5F4F0"),
		Scrollbar:       ui.RGBA(23, 23, 22, 0.18),
		Radius:          12,
		Spacing:         4,
		FontSize:        15,
	}
}

// TownDark returns LingerX's Grok/Hark-inspired warm obsidian Dark ui.Theme.
func TownDark() *ui.Theme {
	return &ui.Theme{
		Dark:            true,
		Background:      ui.Hex("#10100F"),
		Surface:         ui.Hex("#1B1A19"),
		SurfaceHover:    ui.Hex("#232220"),
		SurfacePressed:  ui.Hex("#2D2C29"),
		Border:          ui.Hex("#2F2E2B"),
		Text:            ui.Hex("#F3F2EE"),
		TextMuted:       ui.Hex("#9E9C96"),
		Accent:          ui.Hex("#F3F2EE"),
		AccentHover:     ui.Hex("#FFFFFF"),
		AccentPressed:   ui.Hex("#DCDBD5"),
		AccentText:      ui.Hex("#121211"),
		InactiveAccent:  ui.Hex("#787670"),
		Danger:          ui.Hex("#F26D65"),
		Warning:         ui.Hex("#F0B44C"),
		Success:         ui.Hex("#3ECF8E"),
		Selection:       ui.RGBA(74, 127, 247, 0.28),
		Focus:           ui.RGBA(116, 174, 255, 0.55),
		FocusRingWidth:  2,
		FocusRingOffset: 1,
		Inverse:         ui.Hex("#F3F2EE"),
		InverseText:     ui.Hex("#10100F"),
		Scrollbar:       ui.RGBA(255, 253, 248, 0.16),
		Radius:          12,
		Spacing:         4,
		FontSize:        15,
	}
}

// Extra returns supplementary surface and semantic tokens matching t.Dark.
func Extra(t *ui.Theme) ExtraTokens {
	if t != nil && t.Dark {
		return townDarkExtra
	}
	return townLightExtra
}

// TerminalPalette holds the monospace terminal and unified diff plate colors. The plate stays dark in both
// Light and Dark themes, so it ships one precision obsidian palette per appearance.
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
		Bg:         ui.Hex("#111110"),
		HeaderBg:   ui.Hex("#1A1918"),
		Border:     ui.RGBA(23, 23, 22, 0.14),
		Ink:        ui.Hex("#EFECE6"),
		Muted:      ui.Hex("#95928B"),
		PillBg:     ui.Hex("#262523"),
		DiffHunkFg: ui.Hex("#79B8FF"),
		DiffHunkBg: ui.RGBA(121, 184, 255, 0.14),
		DiffAddFg:  ui.Hex("#5CE0A4"),
		DiffAddBg:  ui.RGBA(62, 207, 142, 0.18),
		DiffDelFg:  ui.Hex("#FF8E88"),
		DiffDelBg:  ui.RGBA(242, 109, 101, 0.18),
	}
	terminalPaletteDark = TerminalPalette{
		Bg:         ui.Hex("#0B0B0A"),
		HeaderBg:   ui.Hex("#161514"),
		Border:     ui.RGBA(255, 253, 248, 0.08),
		Ink:        ui.Hex("#EFECE6"),
		Muted:      ui.Hex("#95928B"),
		PillBg:     ui.Hex("#232220"),
		DiffHunkFg: ui.Hex("#79B8FF"),
		DiffHunkBg: ui.RGBA(121, 184, 255, 0.14),
		DiffAddFg:  ui.Hex("#5CE0A4"),
		DiffAddBg:  ui.RGBA(62, 207, 142, 0.20),
		DiffDelFg:  ui.Hex("#FF8E88"),
		DiffDelBg:  ui.RGBA(242, 109, 101, 0.20),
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
	TerminalStatusOnline  = ui.Hex("#3ECF8E")
	TerminalStatusPolling = ui.Hex("#74AEFF")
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
		Backdrop:      ui.Hex("#0E0E0D"),
		MaskScrim:     ui.RGBA(0, 0, 0, 0.56),
		ModalScrim:    ui.RGBA(0, 0, 0, 0.52),
		FrameGuide:    ui.RGBA(255, 255, 255, 0.24),
		ControlBg:     ui.RGBA(20, 19, 18, 0.80),
		ControlBorder: ui.RGBA(255, 255, 255, 0.20),
		Ink:           ui.Hex("#F3F2EE"),
		MutedInk:      ui.Hex("#D4D2CC"),
		WarnBg:        ui.RGBA(58, 34, 12, 0.92),
		WarnAccent:    ui.Hex("#F0B44C"),
	}
	scannerPaletteDark = ScannerPalette{
		Backdrop:      ui.Hex("#0B0B0A"),
		MaskScrim:     ui.RGBA(0, 0, 0, 0.60),
		ModalScrim:    ui.RGBA(0, 0, 0, 0.64),
		FrameGuide:    ui.RGBA(255, 255, 255, 0.24),
		ControlBg:     ui.RGBA(20, 19, 18, 0.84),
		ControlBorder: ui.RGBA(255, 255, 255, 0.18),
		Ink:           ui.Hex("#F3F2EE"),
		MutedInk:      ui.Hex("#D4D2CC"),
		WarnBg:        ui.RGBA(58, 34, 12, 0.92),
		WarnAccent:    ui.Hex("#F0B44C"),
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

// AvatarColor deterministically maps any entity name to a calibrated organic palette swatch.
func AvatarColor(key string) ui.Color {
	h := fnv.New32a()
	_, _ = h.Write([]byte(key))
	return avatarSwatches[int(h.Sum32())%len(avatarSwatches)]
}
