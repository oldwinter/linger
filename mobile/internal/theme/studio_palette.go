package theme

import "github.com/egoist/mygo/ui"

// StudioPalette centralizes the Day-1 Joint Visual Dictionary (Web/Mobile unified
// 2.5D cinema palette, architectural wood tones, WCAG AA overlays, 7-state comedy
// accent colors, and Luminous Handoff Lanes 2.0 tokens). Living in internal/theme
// keeps every color literal governed by TestNoMagicColorsOutsideThemePackage.
type StudioPalette struct {
	// Outer cinema frame & borders (keeps stage richly framed inside Light Porcelain & Dark Carbon)
	CinemaFrameBg          ui.Color
	CinemaFrameBorderLight ui.Color
	CinemaFrameBorderDark  ui.Color

	// Day / Night / Dawn window skies & lighting
	WindowMidnightSky     ui.Color
	WindowPreDawnSky      ui.Color
	WindowQuotaSkyHorizon ui.Color
	WindowDawnSkyTop      ui.Color
	WindowDawnSkyHorizon  ui.Color
	WindowDaySkyTop       ui.Color
	WindowDaySkyHorizon   ui.Color
	WindowFrameWood       ui.Color
	WindowMullion         ui.Color
	WindowStar            ui.Color
	WindowMoon            ui.Color
	WindowSkyline         ui.Color
	DawnSunCore           ui.Color
	DawnSunMid            ui.Color
	DawnSunbeam           ui.Color // exact locked rgba(245, 184, 76, 0.24)
	DawnDustMote          ui.Color

	// 2.5D studio interior architecture
	WallUpper           ui.Color
	WallLower           ui.Color
	WallCornerShade     ui.Color
	WallBaseboard       ui.Color
	PinboardBg          ui.Color
	WoodFloor           ui.Color // exact locked #221D1A
	WoodFloorPlankLight ui.Color
	WoodFloorGroove     ui.Color
	FloorRug            ui.Color
	FloorRugTrim        ui.Color
	DeskSurface         ui.Color // exact locked #4B3E34
	DeskEdgeHighlight   ui.Color // exact locked #6A584A
	DeskSideDark        ui.Color
	DeskLeg             ui.Color
	DeskDropShadow      ui.Color
	AvatarContactShadow ui.Color
	MonitorBezel        ui.Color
	MonitorStand        ui.Color
	MonitorScreenBase   ui.Color
	ProgressTrackSubtle ui.Color
	LampShade           ui.Color
	LampWarmPool        ui.Color
	NightQuotaScrim     ui.Color
	NightLampPool       ui.Color

	// High-contrast WCAG AA overlays
	FrostedDarkBg        ui.Color // exact locked #181B26
	FrostedDarkGlass     ui.Color
	FrostedDarkBorder    ui.Color
	FrostedDarkPrimary   ui.Color // exact locked #F8F5EE (15.8:1)
	FrostedDarkSecondary ui.Color // exact locked #C5CBD9 (10.6:1)
	FlightPillShadow     ui.Color
	MorningCardShadow    ui.Color

	DawnCardBg          ui.Color // exact locked #FFFDF8
	DawnCardBorder      ui.Color
	DawnCardPrimary     ui.Color // exact locked #1A1816 (17.4:1)
	DawnCardSecondary   ui.Color // exact locked #57524A (7.6:1)
	DawnCardAmberAccent ui.Color // exact locked #9A5800 (5.5:1; never light yellow on white)
	DawnCardSuccess     ui.Color

	// 7-state comedy accents (all WCAG AA >= 4.5:1 on FrostedDarkBg & CinemaFrameBg)
	StateIdle         ui.Color
	StateWorking      ui.Color // exact locked #5BB8FF (7.5:1)
	StateLookAround   ui.Color
	StateNeedsYou     ui.Color // exact locked #F5B84C (9.1:1)
	StateError        ui.Color // exact locked #FF7B6B (6.4:1)
	StateWaitingQuota ui.Color
	StateDone         ui.Color // exact locked #6EE08E (9.8:1)
	StateCompacting   ui.Color

	// Comedy prop paints
	SmokeDark         ui.Color
	SmokeMid          ui.Color
	PaperPlaneBody    ui.Color
	PaperPlaneFold    ui.Color
	HandoffArc        ui.Color
	VacuumBody        ui.Color
	VacuumRing        ui.Color
	MagnifierLens     ui.Color
	MagnifierRim      ui.Color
	PlantLeafDark     ui.Color
	PlantLeafLight    ui.Color
	PlantPot          ui.Color
	PlantPotRim       ui.Color
	QuotaClockSurface ui.Color

	// Luminous Handoff Lanes 2.0 tokens
	LaneFloorShadow  ui.Color // subtle flattened aerial shadow on wood floor
	LaneProtocolRail ui.Color // quiet dashed copper protocol rail
	LaneRoleOut      ui.Color // outgoing role badge (#5BB8FF, dark #1A1816 text >= 7.5:1)
	LaneRoleIn       ui.Color // incoming role badge (#6EE08E, dark #1A1816 text >= 9.8:1)
	LaneRoleBoth     ui.Color // bidirectional role badge (#F5B84C, dark #1A1816 text >= 9.1:1)
	LaneSpotlightDim ui.Color // dim veil over unrelated desks in spotlight mode
	LaneXRayBackdrop ui.Color // subtle dim veil over stage in X-Ray mode
}

// DefaultStudioPalette holds the locked Day-1 Joint Visual Dictionary tokens.
var DefaultStudioPalette = StudioPalette{
	CinemaFrameBg:          ui.Hex("#1B1E28"),
	CinemaFrameBorderLight: ui.RGBA(27, 30, 40, 0.16),
	CinemaFrameBorderDark:  ui.Hex("#2C3142"),

	WindowMidnightSky:     ui.Hex("#121726"),
	WindowPreDawnSky:      ui.Hex("#2E3554"),
	WindowQuotaSkyHorizon: ui.Hex("#1A2034"),
	WindowDawnSkyTop:      ui.Hex("#3C466B"),
	WindowDawnSkyHorizon:  ui.Hex("#E7A55B"),
	WindowDaySkyTop:       ui.Hex("#233657"),
	WindowDaySkyHorizon:   ui.Hex("#4B688E"),
	WindowFrameWood:       ui.Hex("#5B4A3E"),
	WindowMullion:         ui.Hex("#2A2F3F"),
	WindowStar:            ui.RGBA(248, 245, 238, 0.85),
	WindowMoon:            ui.Hex("#F8F0D6"),
	WindowSkyline:         ui.RGBA(14, 17, 28, 0.72),
	DawnSunCore:           ui.Hex("#FFD47E"),
	DawnSunMid:            ui.Hex("#F5B84C"),
	DawnSunbeam:           ui.RGBA(245, 184, 76, 0.24),
	DawnDustMote:          ui.RGBA(255, 224, 156, 0.78),

	WallUpper:           ui.Hex("#252938"),
	WallLower:           ui.Hex("#1D202C"),
	WallCornerShade:     ui.RGBA(12, 14, 22, 0.28),
	WallBaseboard:       ui.Hex("#352C26"),
	PinboardBg:          ui.Hex("#2F2A26"),
	WoodFloor:           ui.Hex("#221D1A"),
	WoodFloorPlankLight: ui.Hex("#2B2420"),
	WoodFloorGroove:     ui.Hex("#171310"),
	FloorRug:            ui.Hex("#2B2A35"),
	FloorRugTrim:        ui.RGBA(245, 184, 76, 0.20),
	DeskSurface:         ui.Hex("#4B3E34"),
	DeskEdgeHighlight:   ui.Hex("#6A584A"),
	DeskSideDark:        ui.Hex("#332922"),
	DeskLeg:             ui.Hex("#28201A"),
	DeskDropShadow:      ui.RGBA(6, 8, 14, 0.52),
	AvatarContactShadow: ui.RGBA(6, 8, 14, 0.46),
	MonitorBezel:        ui.Hex("#131620"),
	MonitorStand:        ui.Hex("#303648"),
	MonitorScreenBase:   ui.Hex("#1A2233"),
	ProgressTrackSubtle: ui.RGBA(255, 255, 255, 0.16),
	LampShade:           ui.Hex("#D9BA89"),
	LampWarmPool:        ui.RGBA(245, 196, 108, 0.28),
	NightQuotaScrim:     ui.RGBA(10, 12, 20, 0.42),
	NightLampPool:       ui.RGBA(245, 184, 76, 0.34),

	FrostedDarkBg:        ui.Hex("#181B26"),
	FrostedDarkGlass:     ui.RGBA(24, 27, 38, 0.91),
	FrostedDarkBorder:    ui.RGBA(248, 245, 238, 0.14),
	FrostedDarkPrimary:   ui.Hex("#F8F5EE"),
	FrostedDarkSecondary: ui.Hex("#C5CBD9"),
	FlightPillShadow:     ui.RGBA(4, 6, 12, 0.56),
	MorningCardShadow:    ui.RGBA(8, 10, 16, 0.58),

	DawnCardBg:          ui.Hex("#FFFDF8"),
	DawnCardBorder:      ui.RGBA(154, 88, 0, 0.22),
	DawnCardPrimary:     ui.Hex("#1A1816"),
	DawnCardSecondary:   ui.Hex("#57524A"),
	DawnCardAmberAccent: ui.Hex("#9A5800"),
	DawnCardSuccess:     ui.Hex("#15803D"),

	StateIdle:         ui.Hex("#A3ACBF"),
	StateWorking:      ui.Hex("#5BB8FF"),
	StateLookAround:   ui.Hex("#88C9FF"),
	StateNeedsYou:     ui.Hex("#F5B84C"),
	StateError:        ui.Hex("#FF7B6B"),
	StateWaitingQuota: ui.Hex("#E7B86B"),
	StateDone:         ui.Hex("#6EE08E"),
	StateCompacting:   ui.Hex("#BBA8FF"),

	SmokeDark:         ui.RGBA(28, 30, 38, 0.86),
	SmokeMid:          ui.RGBA(64, 68, 82, 0.72),
	PaperPlaneBody:    ui.Hex("#F8F5EE"),
	PaperPlaneFold:    ui.Hex("#C5CBD9"),
	HandoffArc:        ui.RGBA(245, 184, 76, 0.65),
	VacuumBody:        ui.Hex("#252B3B"),
	VacuumRing:        ui.Hex("#BBA8FF"),
	MagnifierLens:     ui.RGBA(136, 201, 255, 0.36),
	MagnifierRim:      ui.Hex("#E7EEF9"),
	PlantLeafDark:     ui.Hex("#2E5C45"),
	PlantLeafLight:    ui.Hex("#478766"),
	PlantPot:          ui.Hex("#8E563B"),
	PlantPotRim:       ui.Hex("#A86A4A"),
	QuotaClockSurface: ui.Hex("#121520"),

	LaneFloorShadow:  ui.RGBA(0, 0, 0, 0.34),
	LaneProtocolRail: ui.RGBA(205, 152, 102, 0.34),
	LaneRoleOut:      ui.Hex("#5BB8FF"),
	LaneRoleIn:       ui.Hex("#6EE08E"),
	LaneRoleBoth:     ui.Hex("#F5B84C"),
	LaneSpotlightDim: ui.RGBA(18, 20, 29, 0.72),
	LaneXRayBackdrop: ui.RGBA(16, 18, 26, 0.34),
}
