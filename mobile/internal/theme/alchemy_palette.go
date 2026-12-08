package theme

import (
	"strings"

	"github.com/egoist/mygo/ui"
)

// AlchemyPalette defines the warm archival rag-paper and woodcut postmark ink
// palette shared with Web's #05 Life Waste Alchemy perforated ticket stubs.
// All values maintain WCAG AA contrast in both Town Light and Town Dark themes.
type AlchemyPalette struct {
	IsDark       bool
	Backdrop     ui.Color
	Paper        ui.Color
	PaperAlt     ui.Color
	PaperEdge    ui.Color
	Ink          ui.Color
	InkMuted     ui.Color
	InkSubtle    ui.Color
	Rule         ui.Color
	PillBg       ui.Color
	PillText     ui.Color
	FlashbackBg  ui.Color
	FlashbackBdr ui.Color
	ProgressBg   ui.Color
	ProgressFill ui.Color
	StampPaper   ui.Color
	StampCompass ui.Color
	StampLantern ui.Color
	StampSprout  ui.Color
	StampArchive ui.Color
	StampSpark   ui.Color
}

var (
	alchemyLight = AlchemyPalette{
		IsDark:       false,
		Backdrop:     ui.Hex("#EDE6D8"),
		Paper:        ui.Hex("#FAF6EE"),
		PaperAlt:     ui.Hex("#F4EEE2"),
		PaperEdge:    ui.Hex("#CBBFA9"),
		Ink:          ui.Hex("#1A1816"),
		InkMuted:     ui.Hex("#5C5347"),
		InkSubtle:    ui.Hex("#786E60"),
		Rule:         ui.Hex("#C8BBA4"),
		PillBg:       ui.Hex("#EFE8DA"),
		PillText:     ui.Hex("#3E372E"),
		FlashbackBg:  ui.Hex("#F7F2E7"),
		FlashbackBdr: ui.Hex("#D4C7B0"),
		ProgressBg:   ui.Hex("#E7DEC9"),
		ProgressFill: ui.Hex("#5C5347"),
		StampPaper:   ui.Hex("#5C5347"),
		StampCompass: ui.Hex("#2B4B7C"),
		StampLantern: ui.Hex("#8A5A10"),
		StampSprout:  ui.Hex("#255B3D"),
		StampArchive: ui.Hex("#47525E"),
		StampSpark:   ui.Hex("#9A3B26"),
	}
	alchemyDark = AlchemyPalette{
		IsDark:       true,
		Backdrop:     ui.Hex("#141210"),
		Paper:        ui.Hex("#1E1C1A"),
		PaperAlt:     ui.Hex("#25221F"),
		PaperEdge:    ui.Hex("#474038"),
		Ink:          ui.Hex("#F2EFE9"),
		InkMuted:     ui.Hex("#B5ACA0"),
		InkSubtle:    ui.Hex("#8F867B"),
		Rule:         ui.Hex("#474038"),
		PillBg:       ui.Hex("#2B2723"),
		PillText:     ui.Hex("#DFD8CE"),
		FlashbackBg:  ui.Hex("#211E1B"),
		FlashbackBdr: ui.Hex("#4A4239"),
		ProgressBg:   ui.Hex("#302B26"),
		ProgressFill: ui.Hex("#C4B9AA"),
		StampPaper:   ui.Hex("#B5ACA0"),
		StampCompass: ui.Hex("#8EB4E6"),
		StampLantern: ui.Hex("#E2B565"),
		StampSprout:  ui.Hex("#7BC49A"),
		StampArchive: ui.Hex("#A9B4C0"),
		StampSpark:   ui.Hex("#E68F75"),
	}
)

// Alchemy returns the archival rag-paper ticket palette matching the active theme.
func Alchemy(t *ui.Theme) AlchemyPalette {
	if t != nil && t.Dark {
		return alchemyDark
	}
	return alchemyLight
}

// StampColor maps a LifeTicketStampKind enum string to its woodcut ink color.
func (p AlchemyPalette) StampColor(kind string) ui.Color {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "compass":
		return p.StampCompass
	case "lantern":
		return p.StampLantern
	case "sprout":
		return p.StampSprout
	case "archive":
		return p.StampArchive
	case "spark":
		return p.StampSpark
	default:
		return p.StampPaper
	}
}
