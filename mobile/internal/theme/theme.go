// Package theme defines LingerX Mobile's V3 Swiss Ceramic Light ("Porcelain Mist")
// and Dark ("Swiss Matte Carbon") ui.Theme palettes, flat matte ceramic elevation,
// concentric acoustic rings, and crisp vector icons.
package theme

import (
	"hash/fnv"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/config"
)

// NaturePalette holds LingerX's calibrated jewel-tone accents used for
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
	Lichen:    ui.Hex("#2E855A"),
	Rain:      ui.Hex("#2F7F96"),
	Butter:    ui.Hex("#C27803"),
	Lake:      ui.Hex("#1E8E76"),
	Bubblegum: ui.Hex("#C45B84"),
	Grass:     ui.Hex("#15803D"),
	Lavender:  ui.Hex("#6C6982"),
	Acorn:     ui.Hex("#9E6C34"),
	Bluebell:  ui.Hex("#3F5E82"),
	Fawn:      ui.Hex("#64748B"),
}

// TouchTarget is the minimum side of an interactive control on phone and tablet.
const TouchTarget float32 = 44

// ElevationTokens holds soft diffuse shadow and top-sheen colors shared by tactile controls
// and floating ceramic surfaces.
type ElevationTokens struct {
	Raised     ui.Color
	RaisedSoft ui.Color
	Inset      ui.Color
}

// Elevation exposes subtle raised-surface shadows and whisper top-edge highlights.
var Elevation = ElevationTokens{
	Raised:     ui.RGBA(15, 23, 42, 0.14),
	RaisedSoft: ui.RGBA(15, 23, 42, 0.08),
	Inset:      ui.RGBA(255, 255, 255, 0.16),
}

// ExtraTokens holds Swiss Ceramic elevation, Architectural Cobalt brand accent,
// detached floating dock, composer, and concentric voice tokens beyond ui.Theme.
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
	DockBorder      ui.Color
	DockShadow      ui.Color
	DockActivePill  ui.Color
	DockActiveText  ui.Color
	ComposerBg      ui.Color
	ComposerBorder  ui.Color
	VoiceGlowInner  ui.Color
	VoiceGlowOuter  ui.Color
	VoiceRingOuter  ui.Color
	VoiceRingMid    ui.Color
	VoiceRingInner  ui.Color
	VoiceRingStroke ui.Color
	VoiceCore       ui.Color
	VoiceEndBg      ui.Color
	VoiceEndFg      ui.Color
	OrbCoreFrom     ui.Color
	OrbCoreTo       ui.Color
}

var (
	townLightExtra = ExtraTokens{
		SidebarBg:       ui.Hex("#EDF1F6"),
		MutedBg:         ui.Hex("#E9EEF4"),
		ElevatedBg:      ui.Hex("#FFFFFF"),
		SubtleBorder:    ui.Hex("#E5EAF1"),
		Divider:         ui.Hex("#E2E8F0"),
		CardShadow:      ui.RGBA(15, 23, 42, 0.055),
		CardHighlight:   ui.RGBA(255, 255, 255, 0.96),
		AccentHighlight: ui.RGBA(255, 255, 255, 0.22),
		TextSubtle:      ui.Hex("#8A94A6"),
		Brand:           ui.Hex("#1D4ED8"),
		BrandText:       ui.Hex("#1D4ED8"),
		BrandTint:       ui.Hex("#EBF1FD"),
		OnBrand:         ui.Hex("#FFFFFF"),
		OnDanger:        ui.Hex("#FFFFFF"),
		Info:            ui.Hex("#1D4ED8"),
		InfoTint:        ui.Hex("#EBF1FD"),
		DangerTint:      ui.Hex("#FEECEC"),
		WarnTint:        ui.Hex("#FEF3E2"),
		OKTint:          ui.Hex("#EAF7EE"),
		OwnBubbleBg:     ui.Hex("#111827"),
		OwnBubbleText:   ui.Hex("#FFFFFF"),
		PeerBubbleBg:    ui.Hex("#FFFFFF"),
		HeroGradFrom:    ui.Hex("#FFFFFF"),
		HeroGradTo:      ui.Hex("#EDF1F6"),
		OnAvatar:        ui.Hex("#FFFFFF"),
		DockBg:          ui.Hex("#FFFFFF"),
		DockBorder:      ui.Hex("#DDE3EC"),
		DockShadow:      ui.RGBA(15, 23, 42, 0.11),
		DockActivePill:  ui.Hex("#1D4ED8"),
		DockActiveText:  ui.Hex("#FFFFFF"),
		ComposerBg:      ui.Hex("#FFFFFF"),
		ComposerBorder:  ui.Hex("#DDE3EC"),
		VoiceGlowInner:  ui.RGBA(29, 78, 216, 0.12),
		VoiceGlowOuter:  ui.RGBA(29, 78, 216, 0.0),
		VoiceRingOuter:  ui.Hex("#EEF2F8"),
		VoiceRingMid:    ui.Hex("#F6F8FC"),
		VoiceRingInner:  ui.Hex("#FFFFFF"),
		VoiceRingStroke: ui.Hex("#DCE4F0"),
		VoiceCore:       ui.Hex("#1D4ED8"),
		VoiceEndBg:      ui.Hex("#FEECEC"),
		VoiceEndFg:      ui.Hex("#C81E1E"),
		OrbCoreFrom:     ui.Hex("#1D4ED8"),
		OrbCoreTo:       ui.Hex("#2563EB"),
	}
	townDarkExtra = ExtraTokens{
		SidebarBg:       ui.Hex("#101012"),
		MutedBg:         ui.Hex("#1C1C1F"),
		ElevatedBg:      ui.Hex("#242428"),
		SubtleBorder:    ui.Hex("#222225"),
		Divider:         ui.Hex("#1F1F22"),
		CardShadow:      ui.RGBA(0, 0, 0, 0.45),
		CardHighlight:   ui.RGBA(255, 255, 255, 0.05),
		AccentHighlight: ui.RGBA(255, 255, 255, 0.12),
		TextSubtle:      ui.Hex("#6E6E75"),
		Brand:           ui.Hex("#F2F2F4"),
		BrandText:       ui.Hex("#E4E4E7"),
		BrandTint:       ui.RGBA(255, 255, 255, 0.08),
		OnBrand:         ui.Hex("#0B0B0C"),
		OnDanger:        ui.Hex("#0B0B0C"),
		Info:            ui.Hex("#D4D4D8"),
		InfoTint:        ui.RGBA(255, 255, 255, 0.08),
		DangerTint:      ui.RGBA(240, 106, 99, 0.13),
		WarnTint:        ui.RGBA(229, 169, 59, 0.12),
		OKTint:          ui.RGBA(76, 195, 138, 0.12),
		OwnBubbleBg:     ui.Hex("#28282C"),
		OwnBubbleText:   ui.Hex("#F5F5F7"),
		PeerBubbleBg:    ui.Hex("#141416"),
		HeroGradFrom:    ui.Hex("#141416"),
		HeroGradTo:      ui.Hex("#141416"),
		OnAvatar:        ui.Hex("#F4F4F5"),
		DockBg:          ui.Hex("#141416"),
		DockBorder:      ui.Hex("#2C2C30"),
		DockShadow:      ui.RGBA(0, 0, 0, 0.55),
		DockActivePill:  ui.Hex("#F2F2F4"),
		DockActiveText:  ui.Hex("#0B0B0C"),
		ComposerBg:      ui.Hex("#141416"),
		ComposerBorder:  ui.Hex("#2A2A2E"),
		VoiceGlowInner:  ui.RGBA(255, 255, 255, 0.0),
		VoiceGlowOuter:  ui.RGBA(11, 11, 12, 0.0),
		VoiceRingOuter:  ui.Hex("#111113"),
		VoiceRingMid:    ui.Hex("#17171A"),
		VoiceRingInner:  ui.Hex("#1E1E22"),
		VoiceRingStroke: ui.Hex("#2C2C31"),
		VoiceCore:       ui.Hex("#F2F2F4"),
		VoiceEndBg:      ui.Hex("#2A1718"),
		VoiceEndFg:      ui.Hex("#F06A63"),
		OrbCoreFrom:     ui.Hex("#F2F2F4"),
		OrbCoreTo:       ui.Hex("#F2F2F4"),
	}
)

// TownLight returns LingerX's V3 Swiss Ceramic Light ui.Theme (cool porcelain mist + matte ceramic + Architectural Cobalt).
func TownLight() *ui.Theme {
	return &ui.Theme{
		Dark:            false,
		Background:      ui.Hex("#F4F6F9"),
		Surface:         ui.Hex("#FFFFFF"),
		SurfaceHover:    ui.Hex("#EEF2F7"),
		SurfacePressed:  ui.Hex("#E2E8F0"),
		Border:          ui.Hex("#DDE3EC"),
		Text:            ui.Hex("#111827"),
		TextMuted:       ui.Hex("#556072"),
		Accent:          ui.Hex("#1D4ED8"),
		AccentHover:     ui.Hex("#1E40AF"),
		AccentPressed:   ui.Hex("#1E3A8A"),
		AccentText:      ui.Hex("#FFFFFF"),
		InactiveAccent:  ui.Hex("#8A94A6"),
		Danger:          ui.Hex("#C81E1E"),
		Warning:         ui.Hex("#B45309"),
		Success:         ui.Hex("#15803D"),
		Selection:       ui.RGBA(29, 78, 216, 0.15),
		Focus:           ui.RGBA(29, 78, 216, 0.42),
		FocusRingWidth:  2,
		FocusRingOffset: 1,
		Inverse:         ui.Hex("#111827"),
		InverseText:     ui.Hex("#F4F6F9"),
		Scrollbar:       ui.RGBA(17, 24, 39, 0.16),
		Radius:          14,
		Spacing:         4,
		FontSize:        15,
	}
}

// TownDark returns LingerX's V3 Dark Swiss Matte Carbon ui.Theme (achromatic matte carbon + neutral graphite + crisp chalk emphasis, zero blue-purple cast or gradients).
func TownDark() *ui.Theme {
	return &ui.Theme{
		Dark:            true,
		Background:      ui.Hex("#0B0B0C"),
		Surface:         ui.Hex("#141416"),
		SurfaceHover:    ui.Hex("#1C1C1F"),
		SurfacePressed:  ui.Hex("#242428"),
		Border:          ui.Hex("#252528"),
		Text:            ui.Hex("#F2F2F4"),
		TextMuted:       ui.Hex("#9A9AA0"),
		Accent:          ui.Hex("#F2F2F4"),
		AccentHover:     ui.Hex("#FFFFFF"),
		AccentPressed:   ui.Hex("#D8D8DC"),
		AccentText:      ui.Hex("#0B0B0C"),
		InactiveAccent:  ui.Hex("#717178"),
		Danger:          ui.Hex("#F06A63"),
		Warning:         ui.Hex("#E5A93B"),
		Success:         ui.Hex("#4CC38A"),
		Selection:       ui.RGBA(255, 255, 255, 0.16),
		Focus:           ui.RGBA(255, 255, 255, 0.44),
		FocusRingWidth:  2,
		FocusRingOffset: 1,
		Inverse:         ui.Hex("#F2F2F4"),
		InverseText:     ui.Hex("#0B0B0C"),
		Scrollbar:       ui.RGBA(242, 242, 244, 0.16),
		Radius:          14,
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

// TerminalPalette holds the monospace terminal and unified diff plate colors. The plate stays deep ink slate in both
// Light and Dark themes for crisp code legibility inside ceramic cards.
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
		Bg:         ui.Hex("#161D2B"),
		HeaderBg:   ui.Hex("#1E2738"),
		Border:     ui.RGBA(17, 24, 39, 0.12),
		Ink:        ui.Hex("#F1F5F9"),
		Muted:      ui.Hex("#94A3B8"),
		PillBg:     ui.Hex("#253047"),
		DiffHunkFg: ui.Hex("#60A5FA"),
		DiffHunkBg: ui.RGBA(96, 165, 250, 0.15),
		DiffAddFg:  ui.Hex("#34D399"),
		DiffAddBg:  ui.RGBA(52, 211, 153, 0.18),
		DiffDelFg:  ui.Hex("#F87171"),
		DiffDelBg:  ui.RGBA(248, 113, 113, 0.18),
	}
	terminalPaletteDark = TerminalPalette{
		Bg:         ui.Hex("#09090A"),
		HeaderBg:   ui.Hex("#111113"),
		Border:     ui.Hex("#242428"),
		Ink:        ui.Hex("#EDEDEF"),
		Muted:      ui.Hex("#8E8E93"),
		PillBg:     ui.Hex("#222226"),
		DiffHunkFg: ui.Hex("#D4D4D8"),
		DiffHunkBg: ui.RGBA(255, 255, 255, 0.08),
		DiffAddFg:  ui.Hex("#52C98A"),
		DiffAddBg:  ui.RGBA(82, 201, 138, 0.14),
		DiffDelFg:  ui.Hex("#F06A63"),
		DiffDelBg:  ui.RGBA(240, 106, 99, 0.15),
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
	TerminalStatusOnline  = ui.Hex("#4CC38A")
	TerminalStatusPolling = ui.Hex("#D4D4D8")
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
