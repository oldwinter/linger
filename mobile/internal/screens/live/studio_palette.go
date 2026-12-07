package live

import (
	"math"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

// StudioPalette aliases theme.StudioPalette so all locked Day-1 Joint Visual
// Dictionary color literals remain centralized inside internal/theme.
type StudioPalette = theme.StudioPalette

// DefaultStudioPalette mirrors theme.DefaultStudioPalette for live studio callers and contrast tests.
var DefaultStudioPalette = theme.DefaultStudioPalette

// StudioStateAccent returns the locked WCAG-verified accent color for a studio state.
func StudioStateAccent(state api.StudioAgentState, compacting bool) ui.Color {
	pal := DefaultStudioPalette
	if compacting && (state == api.StudioAgentStateWorking || state == api.StudioAgentStateIdle) {
		return pal.StateCompacting
	}
	switch state {
	case api.StudioAgentStateWorking:
		return pal.StateWorking
	case api.StudioAgentStateLookAround:
		return pal.StateLookAround
	case api.StudioAgentStateNeedsYou:
		return pal.StateNeedsYou
	case api.StudioAgentStateError:
		return pal.StateError
	case api.StudioAgentStateWaitingQuota:
		return pal.StateWaitingQuota
	case api.StudioAgentStateDone:
		return pal.StateDone
	default:
		return pal.StateIdle
	}
}

// studioLerpColor linearly blends two RGBA colors with t clamped to [0, 1].
func studioLerpColor(a, b ui.Color, t float32) ui.Color {
	if t <= 0 {
		return a
	}
	if t >= 1 {
		return b
	}
	mix := func(c0, c1 uint8) uint8 {
		v := float64(c0) + (float64(c1)-float64(c0))*float64(t)
		return uint8(math.Round(v))
	}
	return ui.Color{
		R: mix(a.R, b.R),
		G: mix(a.G, b.G),
		B: mix(a.B, b.B),
		A: mix(a.A, b.A),
	}
}

// studioWithAlpha returns c with its alpha channel scaled to alpha [0, 1].
func studioWithAlpha(c ui.Color, alpha float32) ui.Color {
	if alpha <= 0 {
		return ui.Color{R: c.R, G: c.G, B: c.B, A: 0}
	}
	if alpha >= 1 {
		return ui.Color{R: c.R, G: c.G, B: c.B, A: 255}
	}
	return ui.Color{R: c.R, G: c.G, B: c.B, A: uint8(math.Round(float64(alpha) * 255))}
}
