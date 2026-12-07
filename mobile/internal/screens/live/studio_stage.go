package live

import (
	"fmt"
	"math"
	"sort"
	"strings"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/assets/avatars"
	"github.com/oldwinter/linger/mobile/internal/i18n"
)

const (
	maxStudioDesks    = 6
	maxStudioHandoffs = 2
	maxStudioLanes    = 8
	laneHitMinSize    = float32(44)
	doneBurstDuration = float32(1.4) // single 1.4s gravity confetti burst
)

// StudioLaneMode controls the 3-state visibility of Luminous Handoff Lanes 2.0.
type StudioLaneMode int

const (
	StudioLaneModeSmartActive StudioLaneMode = iota // Default: glowing live handoffs + subtle dashed copper protocol rails
	StudioLaneModeXRayAll                           // X-Ray: lightly dim room, illuminate all live + protocol lanes & midpoint badges
	StudioLaneModeHidden                            // Hidden: conceal all handoff lanes
)

// StudioDeskRole classifies a workstation's causal direction relative to the active Spotlight agent.
type StudioDeskRole int

const (
	StudioDeskRoleNone StudioDeskRole = iota
	StudioDeskRoleOut                 // outgoing sender badge
	StudioDeskRoleIn                  // incoming receiver badge
	StudioDeskRoleBoth                // bidirectional peer badge
)

type studioSkyMode int

const (
	skyModeDay studioSkyMode = iota
	skyModeNight
	skyModePreDawn
	skyModeDawn
	skyModeQuotaWait
)

type studioStageDesk struct {
	Agent        api.LiveStudioAgentEntry
	LampLevel    float32 // 0..1 warm lamp intensity (staggered in Act 1, dim in idle)
	Spotlight    bool
	DoneBurstAge float32 // <0 none; [0..1.4]s drives single gravity confetti burst
}

type studioStageHandoff struct {
	Key          string
	FromActorID  string
	ToActorID    string
	FromName     string
	ToName       string
	FromColor    ui.Color
	ToColor      ui.Color
	RoomID       string
	Label        string
	Kind         api.LiveStudioHandoffEdgeKind
	RelativeTime string
	Heat         float32 // [0.35..1.0] recency decay from occurred_at
	Progress     float32 // [0..1] along Bezier arc; >0.85 applies landing spring bounce + ripple
	CurveSign    float32 // 0 = single arc; +1 / -1 = bidirectional symmetric twin arch offset
	AnimatePlane bool    // strictly true for <= maxStudioHandoffs (2) live recent_handoff edges
}

type studioMorningStat struct {
	Label string
	Value string
	Tone  string // "default" | "accent" | "success"
}

type studioMorningCardData struct {
	Title         string
	Subtitle      string
	Stats         []studioMorningStat
	SlideProgress float32 // 0..1 entrance ease
	UseWarmWhite  bool
}

type studioStageScene struct {
	Desks            []studioStageDesk
	OverflowCount    int
	Handoffs         []studioStageHandoff
	LaneMode         StudioLaneMode
	SpotlightActorID string // non-empty when user taps a desk to spotlight its causal chain
	SelectedLaneKey  string // non-empty when user taps a lane midpoint (at most 1 Flight Pill)
	SkyMode          studioSkyMode
	SkyBlend         float32 // 0..1 transition inside active sky mode
	QuotaWaitDim     float32 // 0..1 cozy night-lamp dim
	DawnIntensity    float32 // 0..1 32-deg volumetric golden dawn sunbeams & dust motes
	CameraScale      float32 // 1.0 default; Act 1 subtle push-in micro-zoom
	ClockLabel       string  // wall clock e.g. "23:45" or "06:30"
	QuotaCountdown   string  // optional monospace countdown badge when waiting_quota
	CaptionText      string  // Act 2 1-line bottom story caption
	BadgeText        string  // optional top-left badge (e.g. Sample Preview)
	MorningCard      *studioMorningCardData
	AnimSec          float64
	ReduceMotion     bool
	CompactInline    bool
}

type studioHitRect struct {
	Agent  api.LiveStudioAgentEntry
	Center ui.Point // local to canvas [0..W, 0..H]
	Bounds ui.Rect  // local to canvas [0..W, 0..H]
}

type studioLaneHit struct {
	Handoff studioStageHandoff
	Mid     ui.Point // local to canvas [0..W, 0..H]
	Bounds  ui.Rect  // local to canvas [0..W, 0..H], guaranteed >= 44x44dp
}

type studioPaintResult struct {
	Desks []studioHitRect
	Lanes []studioLaneHit
}

type deskSlot struct {
	cx, cy float32 // normalized [0..1] inside canvas
	scale  float32 // depth perspective scale (back row smaller, front row larger)
}

func studioStatePriority(a api.LiveStudioAgentEntry) int {
	switch a.State {
	case api.StudioAgentStateNeedsYou:
		return 70
	case api.StudioAgentStateError:
		return 60
	case api.StudioAgentStateWorking:
		if a.Compacting {
			return 55
		}
		return 50
	case api.StudioAgentStateLookAround:
		return 40
	case api.StudioAgentStateWaitingQuota:
		return 30
	case api.StudioAgentStateDone:
		return 20
	default:
		if a.Compacting {
			return 45
		}
		return 10
	}
}

// selectStudioCrew prioritizes up to maxStudioDesks agents for the 2.5D stage
// and returns how many overflow agents should be summarized in the +N bubble.
func selectStudioCrew(agents []api.LiveStudioAgentEntry, maxSlots int) ([]api.LiveStudioAgentEntry, int) {
	if maxSlots <= 0 {
		maxSlots = maxStudioDesks
	}
	if len(agents) <= maxSlots {
		return append([]api.LiveStudioAgentEntry(nil), agents...), 0
	}
	type indexed struct {
		idx int
		ag  api.LiveStudioAgentEntry
		pri int
	}
	ranked := make([]indexed, len(agents))
	for i, a := range agents {
		ranked[i] = indexed{idx: i, ag: a, pri: studioStatePriority(a)}
	}
	sort.SliceStable(ranked, func(i, j int) bool {
		if ranked[i].pri != ranked[j].pri {
			return ranked[i].pri > ranked[j].pri
		}
		return ranked[i].idx < ranked[j].idx
	})
	picked := make([]indexed, maxSlots)
	copy(picked, ranked[:maxSlots])
	// Restore stable original slot order so desks don't jump wildly on minor state ticks.
	sort.Slice(picked, func(i, j int) bool {
		return picked[i].idx < picked[j].idx
	})
	out := make([]api.LiveStudioAgentEntry, maxSlots)
	for i := range picked {
		out[i] = picked[i].ag
	}
	return out, len(agents) - maxSlots
}

// deskSlotsForCount provides adaptive 2.5D studio composition:
// 1-3 bots -> cozy loft layout (spacious larger desks)
// 4-6 bots -> open studio layout (staggered 2-row depth perspective with zero nameplate overlap).
// When hasCaption is true, vertical composition reserves a dedicated bottom band for the story pill.
func deskSlotsForCount(n int, compact, portrait, hasCaption bool) []deskSlot {
	if portrait {
		py := float32(0)
		if hasCaption {
			py = -0.04
		}
		switch n {
		case 0:
			return nil
		case 1:
			return []deskSlot{{0.50, 0.56 + py, 1.12}}
		case 2:
			return []deskSlot{
				{0.34, 0.48 + py, 0.94},
				{0.66, 0.64 + py, 1.02},
			}
		case 3:
			return []deskSlot{
				{0.50, 0.42 + py, 0.86},
				{0.28, 0.62 + py, 0.96},
				{0.72, 0.65 + py, 0.96},
			}
		case 4:
			return []deskSlot{
				{0.30, 0.42 + py, 0.82},
				{0.70, 0.44 + py, 0.82},
				{0.28, 0.65 + py, 0.92},
				{0.72, 0.67 + py, 0.92},
			}
		case 5:
			return []deskSlot{
				{0.28, 0.40 + py, 0.78},
				{0.72, 0.41 + py, 0.78},
				{0.50, 0.54 + py, 0.84},
				{0.27, 0.68 + py, 0.90},
				{0.73, 0.69 + py, 0.90},
			}
		default:
			return []deskSlot{
				{0.28, 0.39 + py, 0.75},
				{0.72, 0.40 + py, 0.75},
				{0.26, 0.55 + py, 0.82},
				{0.74, 0.56 + py, 0.82},
				{0.30, 0.71 + py, 0.88},
				{0.70, 0.72 + py, 0.88},
			}
		}
	}

	if hasCaption {
		// Reserve a clean bottom caption corridor so front-row nameplates never collide with captions.
		switch n {
		case 0:
			return nil
		case 1:
			return []deskSlot{{0.50, 0.55, 1.08}}
		case 2:
			return []deskSlot{
				{0.33, 0.51, 0.94},
				{0.67, 0.58, 0.98},
			}
		case 3:
			return []deskSlot{
				{0.50, 0.43, 0.82},
				{0.25, 0.63, 0.92},
				{0.75, 0.63, 0.92},
			}
		case 4:
			return []deskSlot{
				{0.29, 0.40, 0.76},
				{0.71, 0.40, 0.76},
				{0.24, 0.67, 0.86},
				{0.76, 0.67, 0.86},
			}
		case 5:
			return []deskSlot{
				{0.24, 0.39, 0.75},
				{0.50, 0.38, 0.74},
				{0.76, 0.39, 0.75},
				{0.33, 0.67, 0.86},
				{0.67, 0.67, 0.86},
			}
		default:
			return []deskSlot{
				{0.21, 0.37, 0.72},
				{0.50, 0.36, 0.72},
				{0.79, 0.37, 0.72},
				{0.18, 0.635, 0.82},
				{0.50, 0.645, 0.83},
				{0.82, 0.635, 0.82},
			}
		}
	}

	row0Y := float32(0.45)
	row1Y := float32(0.78)
	if compact {
		row0Y = 0.44
		row1Y = 0.78
	}
	switch n {
	case 0:
		return nil
	case 1:
		return []deskSlot{{0.50, 0.62, 1.14}}
	case 2:
		return []deskSlot{
			{0.33, 0.58, 0.98},
			{0.67, 0.65, 1.03},
		}
	case 3:
		return []deskSlot{
			{0.50, 0.48, 0.86},
			{0.25, 0.72, 0.98},
			{0.75, 0.72, 0.98},
		}
	case 4:
		return []deskSlot{
			{0.29, row0Y, 0.79},
			{0.71, row0Y, 0.79},
			{0.24, row1Y, 0.91},
			{0.76, row1Y, 0.91},
		}
	case 5:
		return []deskSlot{
			{0.25, row0Y, 0.77},
			{0.50, row0Y - 0.01, 0.76},
			{0.75, row0Y, 0.77},
			{0.33, row1Y, 0.91},
			{0.67, row1Y, 0.91},
		}
	default:
		// 6-bot open studio: generous vertical separation between back-row nameplates and front-row standees.
		return []deskSlot{
			{0.21, row0Y, 0.76},
			{0.50, row0Y - 0.01, 0.76},
			{0.79, row0Y, 0.76},
			{0.18, row1Y, 0.89},
			{0.50, row1Y + 0.01, 0.90},
			{0.82, row1Y, 0.89},
		}
	}
}

// paintStudioStage paints the full 2.5D Miniature Studio scene into r and
// returns local hit rectangles for interactive desk taps and >= 44x44dp lane midpoints.
func paintStudioStage(p *ui.Painter, r ui.Rect, scene studioStageScene) studioPaintResult {
	if r.W <= 4 || r.H <= 4 {
		return studioPaintResult{}
	}
	pal := DefaultStudioPalette
	radius := float32(16)
	var out studioPaintResult
	hasCaption := strings.TrimSpace(scene.CaptionText) != "" && scene.MorningCard == nil
	showLanes := scene.LaneMode != StudioLaneModeHidden && len(scene.Handoffs) > 0
	spotlightID := strings.TrimSpace(scene.SpotlightActorID)
	roles, related := ComputeStudioDeskRoles(spotlightID, scene.Handoffs)

	var selectedLane *studioStageHandoff
	var selectedLaneMid ui.Point

	p.Clip(r, radius, func() {
		// Deep warm cinema backdrop.
		p.Fill(r, pal.CinemaFrameBg, 0)

		camScale := scene.CameraScale
		if camScale <= 0 || scene.ReduceMotion {
			camScale = 1.0
		}
		cx, cy := r.X+r.W*0.5, r.Y+r.H*0.52

		drawRoom := func() {
			portrait := r.H > r.W*1.08
			morningLandscape := scene.MorningCard != nil && scene.MorningCard.SlideProgress > 0.01 && !portrait && r.H < 260
			wallRatio := float32(0.35)
			if portrait {
				wallRatio = 0.31
			} else if morningLandscape {
				wallRatio = 0.29
			} else if hasCaption {
				wallRatio = 0.30
			}
			wallH := r.H * wallRatio
			horizonY := r.Y + wallH

			// 1. Studio Back Wall + Subtle Architectural Depth
			p.FillGradient(
				ui.Rect{X: r.X, Y: r.Y, W: r.W, H: wallH + 2},
				ui.LinearGradient{From: pal.WallUpper, To: pal.WallLower, Angle: 180},
				0,
			)
			// Warm architectural side wall bevels (subtle isometric room corners).
			cornerW := r.W * 0.08
			var leftWall, rightWall ui.Path
			leftWall.MoveTo(r.X, r.Y).LineTo(r.X+cornerW, r.Y).LineTo(r.X+cornerW*0.55, horizonY).LineTo(r.X, horizonY).Close()
			p.FillPath(&leftWall, pal.WallCornerShade)
			rightWall.MoveTo(r.X+r.W, r.Y).LineTo(r.X+r.W-cornerW, r.Y).LineTo(r.X+r.W-cornerW*0.55, horizonY).LineTo(r.X+r.W, horizonY).Close()
			p.FillPath(&rightWall, pal.WallCornerShade)

			// Baseboard molding separating wall and wood floor.
			p.Fill(ui.Rect{X: r.X, Y: horizonY - 4, W: r.W, H: 5}, pal.WallBaseboard, 0)

			// 2. Panoramic Studio Sky Window
			winW := r.W * 0.50
			if portrait {
				winW = r.W * 0.62
			}
			winH := wallH * 0.68
			if winH < 30 {
				winH = 30
			}
			winRect := ui.Rect{
				X: r.X + (r.W-winW)*0.5,
				Y: r.Y + wallH*0.13,
				W: winW,
				H: winH,
			}
			paintPanoramicWindow(p, winRect, scene, pal)

			// 3. Cozy Loft Corner Props (potted fern on left, wall clock / shelf on right)
			paintLoftCornerProps(p, r, winRect, horizonY, scene, pal)

			// 4. Isometric Warm Wood Floor (#221D1A) + Perspective Planks + Woven Center Rug
			floorRect := ui.Rect{X: r.X, Y: horizonY, W: r.W, H: r.H - wallH + 2}
			p.Fill(floorRect, pal.WoodFloor, 0)
			paintIsometricWoodFloor(p, floorRect, pal)

			// 5. Optional Quota Wait Dimming Scrim (or subtle X-Ray room dim so lanes glow sharply)
			if scene.QuotaWaitDim > 0.01 {
				p.Fill(r, studioWithAlpha(pal.NightQuotaScrim, 0.44*scene.QuotaWaitDim), 0)
			}
			if scene.LaneMode == StudioLaneModeXRayAll && showLanes {
				p.Fill(r, pal.LaneXRayBackdrop, 0)
			}

			// 6. Compute desk positions & paint 2.5D workstations back-to-front
			slots := deskSlotsForCount(len(scene.Desks), scene.CompactInline, portrait, hasCaption)
			if morningLandscape && len(scene.Desks) > 0 {
				// Smoothly gather crew into a staggered upper Dawn Curtain Call row so all
				// animal faces stay bathed in 32-deg sunbeams above the compact 16:9 report card.
				tEase := clamp01(scene.MorningCard.SlideProgress)
				curtain := dawnCurtainCallSlots(len(scene.Desks))
				for i := range slots {
					if i >= len(curtain) {
						break
					}
					slots[i].cx += (curtain[i].cx - slots[i].cx) * tEase
					slots[i].cy += (curtain[i].cy - slots[i].cy) * tEase
					slots[i].scale += (curtain[i].scale - slots[i].scale) * tEase
				}
			}
			deskCenters := make(map[string]ui.Point, len(scene.Desks))
			deskFloorAnchors := make(map[string]ui.Point, len(scene.Desks))
			deskRoleAnchors := make(map[string]ui.Point, len(scene.Desks))

			// Base scale factor relative to reference 360x220 stage.
			refW := float32(360)
			refH := float32(220)
			if portrait {
				refW = 300
				refH = 440
			}
			stageScale := float32(math.Min(float64(r.W/refW), float64(r.H/refH)))
			if hasCaption && !portrait && len(scene.Desks) >= 4 {
				stageScale *= 0.88
			}
			if stageScale < 0.58 {
				stageScale = 0.58
			}
			if stageScale > 1.48 {
				stageScale = 1.48
			}

			// Precompute anchor maps so floor shadow arcs can paint naturally on the wood floor.
			for i, d := range scene.Desks {
				if i >= len(slots) {
					break
				}
				sl := slots[i]
				dx := r.X + sl.cx*r.W
				dy := r.Y + sl.cy*r.H
				sc := stageScale * sl.scale
				deskCenters[d.Agent.ActorID] = ui.Point{X: dx + 2*sc, Y: dy - 22*sc}
				deskFloorAnchors[d.Agent.ActorID] = ui.Point{X: dx, Y: dy + 8*sc}
			}

			// 6a. Layer A of Luminous Handoff Lanes 2.0: subtle flattened floor shadow arcs on wood floor
			if showLanes {
				for _, h := range scene.Handoffs {
					fFrom, okF := deskFloorAnchors[h.FromActorID]
					fTo, okT := deskFloorAnchors[h.ToActorID]
					if !okF || !okT {
						continue
					}
					vis := studioLaneVisibility(h, scene.LaneMode, spotlightID, scene.SelectedLaneKey)
					if vis <= 0.02 {
						continue
					}
					paintHandoffFloorShadow(p, fFrom, fTo, h, stageScale, vis, scene.ReduceMotion, pal)
				}
			}

			if len(scene.Desks) == 0 {
				paintQuietStudioTable(p, r, horizonY, stageScale, pal)
			} else {
				twoRow := len(scene.Desks) >= 4 && !portrait
				for i, d := range scene.Desks {
					if i >= len(slots) {
						break
					}
					sl := slots[i]
					dx := r.X + sl.cx*r.W
					dy := r.Y + sl.cy*r.H
					sc := stageScale * sl.scale
					dimmed := spotlightID != "" && !related[d.Agent.ActorID]
					isUserSpot := spotlightID != "" && d.Agent.ActorID == spotlightID
					hit, roleAnchor := paintWorkstationDesk(p, r, dx, dy, sc, twoRow, dimmed, isUserSpot, d, scene, pal)
					deskRoleAnchors[d.Agent.ActorID] = roleAnchor
					out.Desks = append(out.Desks, hit)
				}
			}

			// 7. Layer B of Luminous Handoff Lanes 2.0: elevated two-tone glowing aerial arches
			if showLanes {
				var placedBadges []ui.Rect
				for idx := range scene.Handoffs {
					h := scene.Handoffs[idx]
					fromPt, okF := deskCenters[h.FromActorID]
					toPt, okT := deskCenters[h.ToActorID]
					if !okF || !okT {
						continue
					}
					vis := studioLaneVisibility(h, scene.LaneMode, spotlightID, scene.SelectedLaneKey)
					if vis <= 0.02 {
						continue
					}
					isSelected := scene.SelectedLaneKey != "" && scene.SelectedLaneKey == h.Key
					elevated := scene.LaneMode == StudioLaneModeXRayAll ||
						isSelected ||
						(spotlightID != "" && (h.FromActorID == spotlightID || h.ToActorID == spotlightID))
					midPt := paintLuminousHandoffLane(p, fromPt, toPt, h, stageScale, vis, elevated, isSelected, scene.ReduceMotion, pal)

					if scene.LaneMode == StudioLaneModeXRayAll && !isSelected {
						placedBadges = paintLaneXRayMicroBadge(p, r, midPt, h, placedBadges, pal)
					}

					// Register >= 44x44dp local touch target centered on the lane midpoint.
					localMid := ui.Point{X: midPt.X - r.X, Y: midPt.Y - r.Y}
					out.Lanes = append(out.Lanes, studioLaneHit{
						Handoff: h,
						Mid:     localMid,
						Bounds: ui.Rect{
							X: localMid.X - laneHitMinSize*0.5,
							Y: localMid.Y - laneHitMinSize*0.5,
							W: laneHitMinSize,
							H: laneHitMinSize,
						},
					})
					if isSelected {
						cp := h
						selectedLane = &cp
						selectedLaneMid = midPt
					}
				}
			}

			// 7b. Color-blind friendly directional role chips during Spotlight mode (never covering eyes!)
			if spotlightID != "" {
				for _, d := range scene.Desks {
					role := roles[d.Agent.ActorID]
					if role == StudioDeskRoleNone {
						continue
					}
					anchor, ok := deskRoleAnchors[d.Agent.ActorID]
					if !ok {
						continue
					}
					paintDeskRoleChip(p, r, anchor, role, d.Agent.ActorID == spotlightID, pal)
				}
			}

			// 8. Act 3 32-Degree Golden Dawn Volumetric Sunbeams + Floating Dust Motes
			if scene.DawnIntensity > 0.01 {
				paintDawnVolumetricSunbeams(p, r, winRect, scene.DawnIntensity, scene.AnimSec, scene.ReduceMotion, pal)
			}

			// 9. Overflow +N Crew Bubble at Window Edge (when >6 agents)
			if scene.OverflowCount > 0 {
				paintOverflowCrewBubble(p, winRect, scene.OverflowCount, pal)
			}
		}

		if math.Abs(float64(camScale-1.0)) > 0.001 {
			p.Transform(ui.Scaling(camScale, camScale), cx, cy, drawRoom)
		} else {
			drawRoom()
		}

		// 10. Unscaled Cinema HUD Overlays (always crisp & legible)
		if strings.TrimSpace(scene.BadgeText) != "" {
			paintTopLeftBadge(p, r, scene.BadgeText, pal)
		}
		if strings.TrimSpace(scene.QuotaCountdown) != "" {
			paintWallQuotaBanner(p, r, scene.QuotaCountdown, pal)
		}
		if selectedLane != nil && scene.MorningCard == nil {
			paintLaneFlightPill(p, r, selectedLaneMid, *selectedLane, pal)
		}
		if strings.TrimSpace(scene.CaptionText) != "" && scene.MorningCard == nil {
			paintBottomStoryCaption(p, r, scene.CaptionText, pal)
		}
		if scene.MorningCard != nil && scene.MorningCard.SlideProgress > 0.01 {
			paintMorningReportCard(p, r, *scene.MorningCard, pal)
		}
	})

	return out
}

func paintPanoramicWindow(p *ui.Painter, win ui.Rect, scene studioStageScene, pal StudioPalette) {
	// Outer recessed wooden frame
	framePad := float32(3.5)
	outer := ui.Rect{X: win.X - framePad, Y: win.Y - framePad, W: win.W + framePad*2, H: win.H + framePad*2}
	p.Fill(outer, pal.WindowFrameWood, 6)

	var skyTop, skyBot ui.Color
	starAlpha := float32(0)
	sunGlow := float32(0)
	cloudAlpha := float32(0)

	switch scene.SkyMode {
	case skyModeNight:
		skyTop = pal.WindowMidnightSky
		skyBot = studioLerpColor(pal.WindowMidnightSky, pal.WindowPreDawnSky, 0.25+0.25*scene.SkyBlend)
		starAlpha = 0.92
	case skyModePreDawn:
		skyTop = studioLerpColor(pal.WindowMidnightSky, pal.WindowPreDawnSky, scene.SkyBlend)
		skyBot = studioLerpColor(pal.WindowPreDawnSky, pal.WindowDawnSkyTop, scene.SkyBlend*0.65)
		starAlpha = 0.72 * (1 - scene.SkyBlend*0.7)
	case skyModeDawn:
		skyTop = studioLerpColor(pal.WindowPreDawnSky, pal.WindowDawnSkyTop, scene.SkyBlend)
		skyBot = studioLerpColor(pal.WindowPreDawnSky, pal.WindowDawnSkyHorizon, 0.45+0.55*scene.SkyBlend)
		sunGlow = 0.35 + 0.65*scene.SkyBlend
		starAlpha = 0.20 * (1 - scene.SkyBlend)
	case skyModeQuotaWait:
		skyTop = pal.WindowMidnightSky
		skyBot = pal.WindowQuotaSkyHorizon
		starAlpha = 0.85
	default: // skyModeDay
		skyTop = pal.WindowDaySkyTop
		skyBot = pal.WindowDaySkyHorizon
		cloudAlpha = 0.28
	}

	p.Clip(win, 4, func() {
		p.FillGradient(win, ui.LinearGradient{From: skyTop, To: skyBot, Angle: 180}, 0)

		// Golden dawn sun glow rising near left-center window pane (drives 32 deg sunbeams!)
		if sunGlow > 0.02 {
			p.FillRadialGradient(win, ui.RadialGradient{
				Center: ui.Point{X: 0.28, Y: 0.88},
				Radius: win.W * 0.68,
				Stops: []ui.GradientStop{
					{Color: studioWithAlpha(pal.DawnSunCore, 0.62*sunGlow), At: 0},
					{Color: studioWithAlpha(pal.DawnSunMid, 0.28*sunGlow), At: 0.48},
					{Color: ui.Transparent, At: 1},
				},
			}, 0)
		}

		// Twinkling stars & quiet crescent moon during night/pre-dawn/quota wait.
		if starAlpha > 0.04 {
			stars := [][3]float32{
				{0.14, 0.24, 1.3}, {0.26, 0.42, 1.0}, {0.39, 0.19, 1.4},
				{0.55, 0.31, 1.1}, {0.68, 0.22, 1.5}, {0.82, 0.38, 1.1},
				{0.90, 0.20, 1.2}, {0.46, 0.52, 0.9}, {0.74, 0.50, 1.0},
			}
			for i, st := range stars {
				twinkle := float32(1.0)
				if !scene.ReduceMotion {
					twinkle = 0.58 + 0.42*float32(math.Sin(scene.AnimSec*2.1+float64(i)*1.37))
				}
				sz := st[2] * (0.85 + 0.3*twinkle)
				sx := win.X + st[0]*win.W
				sy := win.Y + st[1]*win.H
				p.Fill(ui.Rect{X: sx - sz/2, Y: sy - sz/2, W: sz, H: sz}, studioWithAlpha(pal.WindowStar, starAlpha*twinkle), sz/2)
			}
			// Soft crescent moon
			mx := win.X + win.W*0.79
			my := win.Y + win.H*0.26
			mr := float32(5.2)
			p.Fill(ui.Rect{X: mx - mr, Y: my - mr, W: mr * 2, H: mr * 2}, studioWithAlpha(pal.WindowMoon, 0.88*starAlpha), mr)
			p.Fill(ui.Rect{X: mx - mr + 2.4, Y: my - mr - 1.0, W: mr * 1.9, H: mr * 1.9}, skyTop, mr)
		}

		// Gentle daytime studio clouds.
		if cloudAlpha > 0.02 {
			drift := float32(0)
			if !scene.ReduceMotion {
				drift = float32(math.Mod(scene.AnimSec*4.0, float64(win.W+50))) - 25
			}
			cx1 := win.X + float32(math.Mod(float64(win.W*0.22+drift), float64(win.W+24))) - 12
			p.Fill(ui.Rect{X: cx1, Y: win.Y + win.H*0.24, W: 28, H: 7}, studioWithAlpha(pal.FrostedDarkPrimary, cloudAlpha), 3.5)
			cx2 := win.X + float32(math.Mod(float64(win.W*0.66+drift*0.6), float64(win.W+24))) - 12
			p.Fill(ui.Rect{X: cx2, Y: win.Y + win.H*0.40, W: 22, H: 6}, studioWithAlpha(pal.FrostedDarkPrimary, cloudAlpha*0.8), 3)
		}

		// Subtle city roofline silhouette along the bottom of the panoramic window.
		cityH := win.H * 0.24
		cityY := win.Y + win.H - cityH
		skylineCol := pal.WindowSkyline
		blocks := [][3]float32{
			{0.00, 0.14, 0.65}, {0.13, 0.11, 0.95}, {0.23, 0.16, 0.55},
			{0.38, 0.12, 0.85}, {0.49, 0.18, 0.60}, {0.66, 0.13, 1.00},
			{0.78, 0.12, 0.72}, {0.89, 0.12, 0.50},
		}
		for _, b := range blocks {
			bh := cityH * b[2]
			p.Fill(ui.Rect{X: win.X + b[0]*win.W, Y: cityY + (cityH - bh), W: b[1]*win.W + 1, H: bh + 1}, skylineCol, 0)
		}

		// Architectural mullions (3 vertical bays + subtle transom bar).
		mullW := float32(2.2)
		p.Fill(ui.Rect{X: win.X + win.W*0.333 - mullW/2, Y: win.Y, W: mullW, H: win.H}, pal.WindowMullion, 0)
		p.Fill(ui.Rect{X: win.X + win.W*0.666 - mullW/2, Y: win.Y, W: mullW, H: win.H}, pal.WindowMullion, 0)
		p.Fill(ui.Rect{X: win.X, Y: win.Y + win.H*0.62, W: win.W, H: 1.5}, pal.WindowMullion, 0)
	})

	// Wooden sill ledge under panoramic window.
	p.Fill(ui.Rect{X: outer.X - 3, Y: outer.Y + outer.H - 1, W: outer.W + 6, H: 4}, pal.DeskEdgeHighlight, 1.5)
}

func paintLoftCornerProps(p *ui.Painter, r, win ui.Rect, horizonY float32, scene studioStageScene, pal StudioPalette) {
	// Left corner: cork/slate studio pinboard + miniature potted plant.
	leftAvail := win.X - r.X
	if leftAvail >= 46 {
		boardW := float32(math.Min(float64(leftAvail*0.58), 44))
		boardH := float32(math.Min(float64(win.H*0.56), 28))
		boardRect := ui.Rect{
			X: r.X + leftAvail*0.24,
			Y: win.Y + 4,
			W: boardW,
			H: boardH,
		}
		p.Fill(boardRect, pal.PinboardBg, 3)
		p.Stroke(boardRect, pal.DeskEdgeHighlight, 3, 1)
		// Tiny colorful sticky notes on the wall board
		p.Fill(ui.Rect{X: boardRect.X + 4, Y: boardRect.Y + 4, W: 7, H: 6}, pal.StateNeedsYou.Alpha(0.85), 1)
		p.Fill(ui.Rect{X: boardRect.X + 13, Y: boardRect.Y + 5, W: 8, H: 6}, pal.StateWorking.Alpha(0.85), 1)
		p.Fill(ui.Rect{X: boardRect.X + 23, Y: boardRect.Y + 4, W: 7, H: 5}, pal.StateDone.Alpha(0.85), 1)
		p.Fill(ui.Rect{X: boardRect.X + 6, Y: boardRect.Y + 13, W: 10, H: 5}, pal.FrostedDarkPrimary.Alpha(0.55), 1)

		// Miniature terracotta pot & leafy plant resting near left baseboard.
		px := r.X + leftAvail*0.36
		py := horizonY + 3
		p.Fill(ui.Rect{X: px - 8, Y: py - 1, W: 16, H: 4}, pal.DeskDropShadow, 2)
		p.Fill(ui.Rect{X: px - 6, Y: py - 10, W: 12, H: 10}, pal.PlantPot, 2.5)
		p.Fill(ui.Rect{X: px - 7, Y: py - 11.5, W: 14, H: 3}, pal.PlantPotRim, 1.5)
		// Organic leaves
		p.Fill(ui.Rect{X: px - 10, Y: py - 21, W: 9, H: 12}, pal.PlantLeafDark, 4.5)
		p.Fill(ui.Rect{X: px + 1, Y: py - 20, W: 9, H: 11}, pal.PlantLeafDark, 4.5)
		p.Fill(ui.Rect{X: px - 5, Y: py - 25, W: 10, H: 14}, pal.PlantLeafLight, 5)
	}

	// Right corner: crisp studio wall clock & miniature shelf.
	rightStart := win.X + win.W
	rightAvail := (r.X + r.W) - rightStart
	if rightAvail >= 46 {
		clockText := strings.TrimSpace(scene.ClockLabel)
		if clockText != "" {
			plateW := float32(math.Min(float64(rightAvail*0.76), 58))
			plateH := float32(19)
			plate := ui.Rect{
				X: rightStart + (rightAvail-plateW)*0.5,
				Y: win.Y + 6,
				W: plateW,
				H: plateH,
			}
			p.Fill(plate, pal.QuotaClockSurface, 5)
			p.Stroke(plate, pal.FrostedDarkBorder, 5, 0.9)
			tw, th := p.MeasureText(0, ui.Span{Text: clockText, Size: 9.5, Weight: 600})
			tx := plate.X + (plate.W-tw)*0.5
			if tx < plate.X+3 {
				tx = plate.X + 3
			}
			txtCol := pal.FrostedDarkPrimary
			if scene.SkyMode == skyModeQuotaWait {
				txtCol = pal.StateWaitingQuota
			} else if scene.DawnIntensity > 0.3 {
				txtCol = pal.StateNeedsYou
			}
			p.Text(tx, plate.Y+(plate.H-th)*0.5, clockText, 9.5, txtCol)
		}

		// Tiny floating bookshelf beneath the wall clock.
		shelfW := float32(math.Min(float64(rightAvail*0.64), 44))
		sx := rightStart + (rightAvail-shelfW)*0.5
		sy := horizonY - 16
		p.Fill(ui.Rect{X: sx, Y: sy, W: shelfW, H: 3}, pal.DeskEdgeHighlight, 1)
		p.Fill(ui.Rect{X: sx + 4, Y: sy - 9, W: 5, H: 9}, pal.StateWorking.Alpha(0.75), 1)
		p.Fill(ui.Rect{X: sx + 10, Y: sy - 11, W: 5, H: 11}, pal.StateNeedsYou.Alpha(0.75), 1)
		p.Fill(ui.Rect{X: sx + 16, Y: sy - 8, W: 6, H: 8}, pal.StateError.Alpha(0.75), 1)
		p.Fill(ui.Rect{X: sx + 24, Y: sy - 10, W: 5, H: 10}, pal.StateDone.Alpha(0.75), 1)
	}
}

func paintIsometricWoodFloor(p *ui.Painter, floor ui.Rect, pal StudioPalette) {
	// Horizontal subtle floorboard bands with gentle depth spacing.
	rows := 6
	for i := 1; i <= rows; i++ {
		t := float32(i) / float32(rows)
		y := floor.Y + floor.H*(t*t*0.65+t*0.35)
		p.Line(floor.X, y, floor.X+floor.W, y, 0.9, pal.WoodFloorGroove)
		if i%2 == 0 {
			prevT := float32(i-1) / float32(rows)
			prevY := floor.Y + floor.H*(prevT*prevT*0.65+prevT*0.35)
			p.Fill(ui.Rect{X: floor.X, Y: prevY + 1, W: floor.W, H: y - prevY - 1}, pal.WoodFloorPlankLight.Alpha(0.32), 0)
		}
	}
	// Perspective diagonal plank joins radiating gently from top center.
	vanishX := floor.X + floor.W*0.5
	vanishY := floor.Y - floor.H*0.55
	for _, frac := range []float32{0.12, 0.28, 0.44, 0.56, 0.72, 0.88} {
		bx := floor.X + floor.W*frac
		by := floor.Y + floor.H
		// Intersect ray (vanish -> bottom) with top of floor
		u := (floor.Y - vanishY) / (by - vanishY)
		tx := vanishX + (bx-vanishX)*u
		p.Line(tx, floor.Y, bx, by, 0.75, pal.WoodFloorGroove.Alpha(0.65))
	}

	// Cozy woven studio rug trapezoid down the center aisle.
	rugTopW := floor.W * 0.42
	rugBotW := floor.W * 0.56
	rugTopY := floor.Y + floor.H*0.16
	rugBotY := floor.Y + floor.H*0.84
	cx := floor.X + floor.W*0.5
	var rug ui.Path
	rug.MoveTo(cx-rugTopW/2, rugTopY).
		LineTo(cx+rugTopW/2, rugTopY).
		LineTo(cx+rugBotW/2, rugBotY).
		LineTo(cx-rugBotW/2, rugBotY).
		Close()
	p.FillPath(&rug, pal.FloorRug.Alpha(0.72))
	p.StrokePath(&rug, 1.1, pal.FloorRugTrim)
}

func paintQuietStudioTable(p *ui.Painter, r ui.Rect, horizonY, sc float32, pal StudioPalette) {
	cx := r.X + r.W*0.5
	cy := horizonY + (r.Y+r.H-horizonY)*0.52
	w := 92 * sc
	h := 30 * sc
	p.Fill(ui.Rect{X: cx - w*0.56, Y: cy + h*0.18, W: w * 1.12, H: h * 0.62}, pal.DeskDropShadow, h*0.3)
	var top ui.Path
	top.MoveTo(cx-w*0.44, cy-h*0.45).
		LineTo(cx+w*0.44, cy-h*0.45).
		LineTo(cx+w*0.54, cy+h*0.35).
		LineTo(cx-w*0.54, cy+h*0.35).
		Close()
	p.FillPath(&top, pal.DeskSurface)
	p.StrokePath(&top, 1.2, pal.DeskEdgeHighlight)
	p.Fill(ui.Rect{X: cx - w*0.54, Y: cy + h*0.34, W: w * 1.08, H: 6 * sc}, pal.DeskSideDark, 1.5)
}

func paintWorkstationDesk(
	p *ui.Painter,
	canvasRect ui.Rect,
	cx, cy, sc float32,
	twoRow, dimmed, isUserSpot bool,
	d studioStageDesk,
	scene studioStageScene,
	pal StudioPalette,
) (studioHitRect, ui.Point) {
	ag := d.Agent
	spec := avatars.ParseKey(ag.AvatarKey, ag.ActorID)
	accent := StudioStateAccent(ag.State, ag.Compacting)
	phase := avatars.PhaseOffset(ag.ActorID)
	tSec := scene.AnimSec
	if scene.ReduceMotion {
		tSec = 0
	}

	deskW := 86 * sc
	deskH := 28 * sc

	// 1. Floor drop shadow + warm radial desk lamp glow pool
	shadowRect := ui.Rect{
		X: cx - deskW*0.58,
		Y: cy + deskH*0.08,
		W: deskW * 1.16,
		H: deskH * 0.78,
	}
	p.Fill(shadowRect, pal.DeskDropShadow, deskH*0.36)

	if (d.Spotlight || isUserSpot) && !dimmed {
		spotR := deskW * 0.76
		spotAlpha := float32(0.24)
		if isUserSpot {
			spotR = deskW * 0.88
			spotAlpha = 0.38
		}
		p.FillRadialGradient(
			ui.Rect{X: cx - spotR, Y: cy - spotR*0.72, W: spotR * 2, H: spotR * 1.5},
			ui.RadialGradient{
				Center: ui.Point{X: 0.5, Y: 0.5},
				Radius: spotR,
				Stops: []ui.GradientStop{
					{Color: studioWithAlpha(accent, spotAlpha), At: 0},
					{Color: studioWithAlpha(accent, spotAlpha*0.34), At: 0.55},
					{Color: ui.Transparent, At: 1},
				},
			},
			spotR,
		)
	}

	// 2. 2.5D Isometric Beveled Oak Desk (#4B3E34 top, #6A584A highlight, #332922 apron)
	topY := cy - deskH*0.42
	botY := cy + deskH*0.30
	// Wooden legs
	legW := 4.2 * sc
	legH := 12 * sc
	p.Fill(ui.Rect{X: cx - deskW*0.46, Y: botY + 3*sc, W: legW, H: legH}, pal.DeskLeg, 1)
	p.Fill(ui.Rect{X: cx + deskW*0.46 - legW, Y: botY + 3*sc, W: legW, H: legH}, pal.DeskLeg, 1)

	var deskTop ui.Path
	deskTop.MoveTo(cx-deskW*0.44, topY).
		LineTo(cx+deskW*0.44, topY).
		LineTo(cx+deskW*0.54, botY).
		LineTo(cx-deskW*0.54, botY).
		Close()
	p.FillPath(&deskTop, pal.DeskSurface)
	p.StrokePath(&deskTop, 1.1*sc, pal.DeskEdgeHighlight)
	// Front desk bevel thickness
	p.Fill(ui.Rect{X: cx - deskW*0.54, Y: botY - 0.5, W: deskW * 1.08, H: 5.5 * sc}, pal.DeskSideDark, 1.5)
	// Subtle specular top lip
	p.Line(cx-deskW*0.52, botY, cx+deskW*0.52, botY, 1.0, pal.DeskEdgeHighlight.Alpha(0.85))

	// 3. Articulated Desk Lamp + Radial Warm Glow Pool
	lampX := cx - deskW*0.34
	lampY := topY + 2*sc
	p.Line(lampX, lampY+3*sc, lampX-3*sc, lampY-9*sc, 1.5*sc, pal.DeskLeg)
	p.Line(lampX-3*sc, lampY-9*sc, lampX+3*sc, lampY-13*sc, 1.4*sc, pal.DeskEdgeHighlight)
	p.Fill(ui.Rect{X: lampX + 0.5*sc, Y: lampY - 15*sc, W: 7.5 * sc, H: 4.5 * sc}, pal.LampShade, 2*sc)

	lampLevel := d.LampLevel
	if lampLevel > 0.02 {
		poolCol := pal.LampWarmPool
		if scene.QuotaWaitDim > 0.2 || ag.State == api.StudioAgentStateWaitingQuota {
			poolCol = pal.NightLampPool
		}
		poolR := deskW * 0.56
		p.FillRadialGradient(
			ui.Rect{X: cx - poolR*0.85, Y: topY - poolR*0.45, W: poolR * 1.7, H: poolR * 1.15},
			ui.RadialGradient{
				Center: ui.Point{X: 0.42, Y: 0.44},
				Radius: poolR * 0.85,
				Stops: []ui.GradientStop{
					{Color: studioWithAlpha(poolCol, 0.36*lampLevel), At: 0},
					{Color: studioWithAlpha(poolCol, 0.14*lampLevel), At: 0.55},
					{Color: ui.Transparent, At: 1},
				},
			},
			poolR*0.5,
		)
	}

	// 4. Miniature Glowing Workstation Monitor (left-offset behind desk)
	monW := 24 * sc
	monH := 16 * sc
	monX := cx + deskW*0.10
	monY := topY - monH + 4*sc
	p.Fill(ui.Rect{X: monX + monW*0.38, Y: monY + monH - 1, W: monW * 0.24, H: 4.5 * sc}, pal.MonitorStand, 1)
	p.Fill(ui.Rect{X: monX, Y: monY, W: monW, H: monH}, pal.MonitorBezel, 2.5*sc)
	scr := ui.Rect{X: monX + 1.8*sc, Y: monY + 1.8*sc, W: monW - 3.6*sc, H: monH - 3.6*sc}
	scrBase := pal.MonitorScreenBase
	if ag.State != api.StudioAgentStateIdle && lampLevel > 0.15 {
		scrBase = studioLerpColor(pal.MonitorScreenBase, accent, 0.24)
	}
	p.Fill(scr, scrBase, 1.5*sc)
	paintMonitorScreenDetails(p, scr, ag, accent, tSec, phase, sc)

	// 5. 3-Layer Real Animal Avatar Standee (NEVER single-letter square!)
	patrolDX := float32(0)
	patrolDY := float32(0)
	if ag.State == api.StudioAgentStateLookAround {
		// Look Around leaves center seat slightly to patrol the desk aisle.
		patrolDX = 9 * sc * float32(math.Sin(tSec*1.9+phase))
		patrolDY = 3.5 * sc * float32(math.Cos(tSec*1.9+phase))
		if scene.ReduceMotion {
			patrolDX = 6 * sc
			patrolDY = 2 * sc
		}
	}
	avRadius := 16.2 * sc
	if twoRow {
		avRadius = 14.5 * sc
	}
	if d.Spotlight || isUserSpot {
		avRadius += 1.4 * sc
	}
	avBaseX := cx - deskW*0.10 + patrolDX
	avBaseY := topY - avRadius*0.70 + patrolDY

	motionDX, motionDY, motionRot, motionSX, motionSY := computeAvatarMotion(spec.Motion, ag.State, tSec, phase, scene.ReduceMotion)

	// Layer 1: Soft elliptical contact shadow right beneath standee
	p.Fill(
		ui.Rect{
			X: avBaseX - avRadius*0.86,
			Y: avBaseY + avRadius*0.74,
			W: avRadius * 1.72,
			H: avRadius * 0.42,
		},
		pal.AvatarContactShadow,
		avRadius*0.21,
	)

	avCX := avBaseX + motionDX*sc
	avCY := avBaseY + motionDY*sc
	drawStandee := func() {
		// Layer 2: Character-colored soft glow circular base + active state accent rim
		glowR := avRadius + 3.2*sc
		p.FillRadialGradient(
			ui.Rect{X: avCX - glowR, Y: avCY - glowR, W: glowR * 2, H: glowR * 2},
			ui.RadialGradient{
				Center: ui.Point{X: 0.5, Y: 0.5},
				Radius: glowR,
				Stops: []ui.GradientStop{
					{Color: studioWithAlpha(spec.Color, 0.78), At: 0},
					{Color: studioWithAlpha(accent, 0.44), At: 0.72},
					{Color: ui.Transparent, At: 1},
				},
			},
			glowR,
		)
		baseRect := ui.Rect{X: avCX - avRadius, Y: avCY - avRadius, W: avRadius * 2, H: avRadius * 2}
		p.Fill(baseRect, spec.Color, avRadius)

		// Layer 3: Pre-masked circular embedded real animal .webp standee
		// (avoids nested rounded p.Clip mask passes on Android OpenGL ES / SwiftShader).
		if bmp, err := avatars.Bitmap(spec.Figure); err == nil && bmp != nil {
			innerPad := 1.2 * sc
			imgRect := ui.Rect{
				X: baseRect.X + innerPad,
				Y: baseRect.Y + innerPad,
				W: baseRect.W - innerPad*2,
				H: baseRect.H - innerPad*2,
			}
			p.Image(bmp, imgRect, ui.Cover)
		}

		// Crisp standee rim ring colored by live state accent
		ringW := float32(1.8) * sc
		if d.Spotlight {
			ringW = 2.4 * sc
		}
		p.Stroke(baseRect, accent, avRadius, ringW)
	}

	if !scene.ReduceMotion && (motionRot != 0 || motionSX != 1 || motionSY != 1) {
		tr := ui.Scaling(motionSX, motionSY).Then(ui.Rotation(motionRot))
		p.Transform(tr, avCX, avCY+avRadius*0.35, drawStandee)
	} else {
		drawStandee()
	}

	// 6. Concrete State Comedy Props (strictly at TOP or TOP-RIGHT — NEVER covering animal eyes!)
	paintDeskComedyProps(p, avCX, avCY, avRadius, monX, monY, monW, cx, botY, deskW, sc, d, accent, tSec, phase, scene.ReduceMotion, pal)

	// 7. Compact High-Contrast Nameplate neatly tucked beneath desk front bevel
	nameplateY := botY + 5.2*sc
	if twoRow {
		nameplateY = botY + 4.4*sc
	}
	paintDeskNameplate(p, canvasRect, cx, nameplateY, ag.DisplayName, accent, d.Spotlight || isUserSpot, scene.CompactInline, pal)

	// 8. Soft veil over unrelated desks (~24% prominence) when user spotlights another agent
	if dimmed {
		veil := ui.Rect{
			X: cx - deskW*0.64,
			Y: avCY - avRadius - 14*sc,
			W: deskW * 1.28,
			H: (nameplateY + 17) - (avCY - avRadius - 14*sc),
		}
		p.Fill(veil, pal.LaneSpotlightDim, 14*sc)
	} else if isUserSpot {
		// Crisp bright outer halo ring around user-spotlighted avatar standee
		ringR := avRadius + 3.6*sc
		p.Stroke(
			ui.Rect{X: avCX - ringR, Y: avCY - ringR, W: ringR * 2, H: ringR * 2},
			pal.FrostedDarkPrimary.Alpha(0.92),
			ringR,
			1.5*sc,
		)
	}

	// Top-left anchor above desk clears animal eyes completely for directional role chips.
	roleAnchor := ui.Point{X: avCX - avRadius*0.95, Y: avCY - avRadius - 3.5*sc}

	// Local hit-test rect relative to canvas top-left.
	hitW := deskW * 1.12
	hitH := (nameplateY + 18) - (avCY - avRadius - 10*sc)
	return studioHitRect{
		Agent:  ag,
		Center: ui.Point{X: cx - canvasRect.X, Y: (cy - 10*sc) - canvasRect.Y},
		Bounds: ui.Rect{
			X: (cx - hitW*0.5) - canvasRect.X,
			Y: (avCY - avRadius - 10*sc) - canvasRect.Y,
			W: hitW,
			H: hitH,
		},
	}, roleAnchor
}

func paintMonitorScreenDetails(p *ui.Painter, scr ui.Rect, ag api.LiveStudioAgentEntry, accent ui.Color, tSec, phase float64, sc float32) {
	switch {
	case ag.State == api.StudioAgentStateWorking && !ag.Compacting:
		// Flowing code lines in Screen Cyan-Blue #5BB8FF
		scroll := float32(math.Mod(tSec*14+phase*3, 8))
		for row := 0; row < 4; row++ {
			ly := scr.Y + 2*sc + float32(row)*2.6*sc
			if ly > scr.Y+scr.H-2*sc {
				break
			}
			lineFrac := float32(0.38 + 0.45*math.Abs(math.Sin(float64(row)*1.4+float64(scroll)*0.4)))
			p.Fill(ui.Rect{X: scr.X + 1.5*sc, Y: ly, W: (scr.W - 3*sc) * lineFrac, H: 1.4 * sc}, accent.Alpha(0.92), 0.7*sc)
		}
	case ag.Compacting:
		// Violet progress sweep bar
		prog := float32(0.25 + 0.65*math.Abs(math.Sin(tSec*1.6+phase)))
		barY := scr.Y + scr.H*0.44
		p.Fill(ui.Rect{X: scr.X + 2*sc, Y: barY, W: scr.W - 4*sc, H: 2.5 * sc}, DefaultStudioPalette.ProgressTrackSubtle, 1.2*sc)
		p.Fill(ui.Rect{X: scr.X + 2*sc, Y: barY, W: (scr.W - 4*sc) * prog, H: 2.5 * sc}, accent, 1.2*sc)
	case ag.State == api.StudioAgentStateNeedsYou:
		// Warm amber alert beacon
		p.Fill(ui.Rect{X: scr.X + 2*sc, Y: scr.Y + 2*sc, W: scr.W - 4*sc, H: scr.H - 4*sc}, accent.Alpha(0.42), 1.5*sc)
		p.Fill(ui.Rect{X: scr.X + scr.W*0.32, Y: scr.Y + scr.H*0.36, W: scr.W * 0.36, H: 2.2 * sc}, accent, 1)
	case ag.State == api.StudioAgentStateError:
		// Coral diagnostic error flicker
		p.Fill(ui.Rect{X: scr.X + 2*sc, Y: scr.Y + 2.2*sc, W: scr.W * 0.62, H: 2 * sc}, accent, 1)
		p.Fill(ui.Rect{X: scr.X + 2*sc, Y: scr.Y + 5.6*sc, W: scr.W * 0.42, H: 2 * sc}, accent.Alpha(0.75), 1)
	case ag.State == api.StudioAgentStateDone:
		// Crisp green check glow
		var ck ui.Path
		ck.MoveTo(scr.X+scr.W*0.28, scr.Y+scr.H*0.54).
			LineTo(scr.X+scr.W*0.46, scr.Y+scr.H*0.72).
			LineTo(scr.X+scr.W*0.74, scr.Y+scr.H*0.32)
		p.StrokePath(&ck, 1.6*sc, accent)
	default:
		// Dim idle standby bar
		p.Fill(ui.Rect{X: scr.X + scr.W*0.30, Y: scr.Y + scr.H*0.48, W: scr.W * 0.40, H: 1.5 * sc}, accent.Alpha(0.45), 0.75*sc)
	}
}

// computeAvatarMotion implements all 9 AgentAvatarMotion families with
// deterministic phase staggering by hash(actor_id).
func computeAvatarMotion(
	family avatars.MotionFamily,
	state api.StudioAgentState,
	tSec, phase float64,
	reduceMotion bool,
) (dx, dy, rotDeg, sx, sy float32) {
	sx, sy = 1, 1
	if reduceMotion {
		return 0, 0, 0, 1, 1
	}
	amp := 1.0
	speed := 1.0
	switch state {
	case api.StudioAgentStateIdle, api.StudioAgentStateWaitingQuota:
		amp = 0.42
		speed = 0.55
	case api.StudioAgentStateWorking, api.StudioAgentStateLookAround:
		amp = 1.05
		speed = 1.25
	case api.StudioAgentStateNeedsYou:
		amp = 1.15
		speed = 1.35
	}
	w := tSec*2.6*speed + phase
	switch family {
	case avatars.MotionProwl:
		dx = float32(2.1 * amp * math.Sin(w))
		rotDeg = float32(2.8 * amp * math.Cos(w))
	case avatars.MotionBob:
		dy = float32(-2.2 * amp * math.Abs(math.Sin(w*1.1)))
	case avatars.MotionSway:
		rotDeg = float32(4.2 * amp * math.Sin(w*0.85))
	case avatars.MotionStep:
		dx = float32(1.4 * amp * math.Sin(w*1.2))
		dy = float32(-1.6 * amp * math.Abs(math.Sin(w*2.4)))
	case avatars.MotionBreathe:
		b := float32(0.036 * amp * math.Sin(w*0.8))
		sx = 1 + b
		sy = 1 - b*0.6
	case avatars.MotionGlide:
		dx = float32(2.0 * amp * math.Sin(w*0.9))
		dy = float32(1.2 * amp * math.Sin(w*1.8))
	case avatars.MotionFloat:
		dy = float32(-2.4*amp*math.Sin(w*0.9) - 0.8*amp)
	case avatars.MotionPulse:
		p := float32(0.045 * amp * math.Sin(w*1.3))
		sx = 1 + p
		sy = 1 + p
	case avatars.MotionHop:
		h := math.Max(0, math.Sin(w*1.4))
		dy = float32(-3.4 * amp * h * h)
	}
	return dx, dy, rotDeg, sx, sy
}

func paintDeskComedyProps(
	p *ui.Painter,
	avCX, avCY, avR float32,
	monX, monY, monW float32,
	deskCX, deskBotY, deskW, sc float32,
	d studioStageDesk,
	accent ui.Color,
	tSec, phase float64,
	reduceMotion bool,
	pal StudioPalette,
) {
	ag := d.Agent

	// Top-right anchor clears the animal's eyes completely!
	trX := avCX + avR*0.86
	trY := avCY - avR*0.92

	// 1. Compacting: mini robot vacuum patrolling desk floor inhaling tiny paper scraps!
	if ag.Compacting {
		patrol := float32(math.Sin(tSec*2.1 + phase))
		if reduceMotion {
			patrol = 0.25
		}
		vx := deskCX + patrol*(deskW*0.30)
		vy := deskBotY + 3.5*sc
		vr := 5.4 * sc
		// Swept trail glow
		p.Fill(ui.Rect{X: vx - vr*2.2, Y: vy - 1.4*sc, W: vr * 4.4, H: 2.8 * sc}, pal.StateCompacting.Alpha(0.20), 1.4*sc)
		// Robot vacuum body
		p.Fill(ui.Rect{X: vx - vr, Y: vy - vr*0.65, W: vr * 2, H: vr * 1.3}, pal.VacuumBody, vr*0.65)
		p.Stroke(ui.Rect{X: vx - vr, Y: vy - vr*0.65, W: vr * 2, H: vr * 1.3}, pal.VacuumRing, vr*0.65, 1.1*sc)
		p.Fill(ui.Rect{X: vx - 1.5*sc, Y: vy - 1.5*sc, W: 3 * sc, H: 3 * sc}, pal.StateWorking, 1.5*sc)
		// Tiny paper scraps being inhaled toward vacuum intake!
		dir := float32(1)
		if math.Cos(tSec*2.1+phase) < 0 {
			dir = -1
		}
		for sIdx := 0; sIdx < 3; sIdx++ {
			u := float32(math.Mod(tSec*1.9+float64(sIdx)*0.33+phase, 1.0))
			if reduceMotion {
				u = float32(sIdx+1) * 0.28
			}
			dist := (1.0 - u) * 14 * sc
			sx := vx + dir*(vr+dist)
			sy := vy + float32(sIdx-1)*2.1*sc*(1.0-u)
			p.Fill(ui.Rect{X: sx - 1.4*sc, Y: sy - 1.1*sc, W: 2.8 * sc, H: 2.2 * sc}, pal.PaperPlaneBody.Alpha(0.88*(1-u*0.35)), 0.6*sc)
		}
	}

	// 2. State-specific props at TOP or TOP-RIGHT of standee / above monitor
	switch ag.State {
	case api.StudioAgentStateWorking:
		if !ag.Compacting {
			// Crisp typing rhythm sparks floating gently above top-right of desk
			for i := 0; i < 3; i++ {
				u := float32(math.Mod(tSec*2.4+float64(i)*0.33+phase, 1.0))
				if reduceMotion {
					u = 0.25 + float32(i)*0.22
				}
				sx := trX + float32(i-1)*4.2*sc
				sy := trY - u*6.5*sc
				sz := 2.4 * sc * (1 - u*0.4)
				p.Fill(ui.Rect{X: sx - sz/2, Y: sy - sz/2, W: sz, H: sz}, accent.Alpha(0.90*(1-u*0.6)), sz/2)
			}
		}

	case api.StudioAgentStateLookAround:
		// Swaying magnifying glass lens orbiting at top-right (never covering eyes!)
		sweep := float32(math.Sin(tSec*2.3 + phase))
		if reduceMotion {
			sweep = 0.35
		}
		lx := trX + 3*sc + sweep*3.5*sc
		ly := trY - 1*sc - float32(math.Cos(tSec*2.3+phase))*2*sc
		lr := 6.0 * sc
		// Handle
		p.Line(lx+lr*0.62, ly+lr*0.62, lx+lr*1.45, ly+lr*1.45, 2.0*sc, pal.DeskEdgeHighlight)
		// Translucent lens + specular arc + metallic rim
		p.Fill(ui.Rect{X: lx - lr, Y: ly - lr, W: lr * 2, H: lr * 2}, pal.MagnifierLens, lr)
		p.Stroke(ui.Rect{X: lx - lr, Y: ly - lr, W: lr * 2, H: lr * 2}, pal.MagnifierRim, lr, 1.4*sc)
		p.Fill(ui.Rect{X: lx - lr*0.52, Y: ly - lr*0.52, W: lr * 0.45, H: lr * 0.28}, pal.FrostedDarkPrimary.Alpha(0.72), 1)

	case api.StudioAgentStateNeedsYou:
		// Floating Warm Amber Signboard (#F5B84C) raised above top-right
		bob := float32(0)
		if !reduceMotion {
			bob = -2.2 * sc * float32(math.Sin(tSec*3.2+phase))
		}
		bx := trX - 3*sc
		by := trY - 9*sc + bob
		bw := 16 * sc
		bh := 13 * sc
		// Signboard post
		p.Line(bx+bw*0.5, by+bh, bx+bw*0.5, by+bh+6*sc, 1.5*sc, pal.DeskEdgeHighlight)
		// Soft pulse halo
		halo := ui.Rect{X: bx - 3*sc, Y: by - 3*sc, W: bw + 6*sc, H: bh + 6*sc}
		p.Fill(halo, pal.StateNeedsYou.Alpha(0.24), 6*sc)
		// Amber board
		board := ui.Rect{X: bx, Y: by, W: bw, H: bh}
		p.Fill(board, pal.StateNeedsYou, 4*sc)
		// Crisp raised-hand / attention bar glyph (dark #1A1816 on #F5B84C -> >9:1 contrast)
		p.Fill(ui.Rect{X: bx + bw*0.26, Y: by + bh*0.30, W: bw * 0.48, H: 1.8 * sc}, pal.DawnCardPrimary, 0.9*sc)
		p.Fill(ui.Rect{X: bx + bw*0.26, Y: by + bh*0.56, W: bw * 0.34, H: 1.8 * sc}, pal.DawnCardPrimary, 0.9*sc)

	case api.StudioAgentStateError:
		// Coral alert medallion at top-right
		br := 5.6 * sc
		p.Fill(ui.Rect{X: trX - br, Y: trY - br, W: br * 2, H: br * 2}, pal.StateError, br)
		p.Line(trX-2.3*sc, trY-2.3*sc, trX+2.3*sc, trY+2.3*sc, 1.6*sc, pal.DawnCardPrimary)
		p.Line(trX+2.3*sc, trY-2.3*sc, trX-2.3*sc, trY+2.3*sc, 1.6*sc, pal.DawnCardPrimary)

		// error_streak >= 3: continuous rolling dark-gray/black smoke puffs above monitor!
		if ag.ErrorStreak >= 3 {
			puffCount := 4
			for i := 0; i < puffCount; i++ {
				u := float32(math.Mod(tSec*0.9+float64(i)/float64(puffCount)+phase*0.15, 1.0))
				if reduceMotion {
					u = 0.16 + float32(i)*0.22
				}
				px := monX + monW*0.5 + float32(math.Sin(float64(u)*5.0+float64(i)))*4.2*sc
				py := monY - 3*sc - u*24*sc
				pr := (3.6 + u*5.4) * sc
				col := pal.SmokeDark
				if i%2 == 1 {
					col = pal.SmokeMid
				}
				p.Fill(ui.Rect{X: px - pr, Y: py - pr, W: pr * 2, H: pr * 2}, studioWithAlpha(col, (1.0-u)*0.86), pr)
			}
		}

	case api.StudioAgentStateWaitingQuota:
		// Cozy sleepy floating dots above top-right
		for i := 0; i < 3; i++ {
			u := float32(math.Mod(tSec*0.8+float64(i)*0.33+phase, 1.0))
			if reduceMotion {
				u = 0.2 + float32(i)*0.25
			}
			zx := trX + float32(i)*3.6*sc
			zy := trY - 2*sc - u*9*sc
			r := (1.6 + float32(i)*0.55) * sc
			p.Fill(ui.Rect{X: zx - r, Y: zy - r, W: r * 2, H: r * 2}, pal.StateWaitingQuota.Alpha(0.88*(1-u*0.55)), r)
		}

	case api.StudioAgentStateDone:
		// Crisp fresh-green check medallion at top-right
		br := 5.8 * sc
		p.Fill(ui.Rect{X: trX - br, Y: trY - br, W: br * 2, H: br * 2}, pal.StateDone, br)
		var ck ui.Path
		ck.MoveTo(trX-2.7*sc, trY+0.2*sc).LineTo(trX-0.6*sc, trY+2.4*sc).LineTo(trX+3.0*sc, trY-2.2*sc)
		p.StrokePath(&ck, 1.7*sc, pal.DawnCardPrimary)

		// Single 1.4s gravity confetti burst (only active while 0 <= DoneBurstAge <= 1.4)
		burstAge := d.DoneBurstAge
		if reduceMotion && burstAge >= 0 {
			burstAge = 0.42
		}
		if burstAge >= 0 && burstAge <= doneBurstDuration {
			u := burstAge / doneBurstDuration
			confettiCols := []ui.Color{pal.StateDone, pal.StateNeedsYou, pal.StateWorking, pal.FrostedDarkPrimary, pal.StateCompacting}
			for i := 0; i < 9; i++ {
				ang := -math.Pi*0.85 + float64(i)*(math.Pi*0.70/8.0)
				spd := (18.0 + float64(i%3)*7.0) * float64(sc)
				vx := math.Cos(ang) * spd
				vy := math.Sin(ang) * spd
				grav := 42.0 * float64(sc)
				bt := float64(burstAge)
				px := avCX + float32(vx*bt)
				py := (avCY - avR*0.95) + float32(vy*bt+0.5*grav*bt*bt)
				alpha := float32(1.0)
				if u > 0.65 {
					alpha = 1.0 - (u-0.65)/0.35
				}
				cw := 3.2 * sc
				ch := 2.2 * sc
				p.Fill(ui.Rect{X: px - cw/2, Y: py - ch/2, W: cw, H: ch}, studioWithAlpha(confettiCols[i%len(confettiCols)], alpha), 0.7*sc)
			}
		}
	}
}

func paintDeskNameplate(
	p *ui.Painter,
	canvasRect ui.Rect,
	cx, y float32,
	name string,
	accent ui.Color,
	spotlight, compact bool,
	pal StudioPalette,
) {
	maxUnits := 12
	fontSize := float32(9.5)
	if compact {
		maxUnits = 10
		fontSize = 8.8
	}
	lbl := truncateStudioLabel(strings.TrimSpace(name), maxUnits)
	if lbl == "" {
		return
	}
	tw, th := p.MeasureText(0, ui.Span{Text: lbl, Size: fontSize, Weight: 600})
	dotD := float32(4.5)
	pillW := tw + dotD + 12
	pillH := th + 4
	if pillH < 14 {
		pillH = 14
	}
	px := cx - pillW*0.5
	if px < canvasRect.X+5 {
		px = canvasRect.X + 5
	}
	if px+pillW > canvasRect.X+canvasRect.W-5 {
		px = canvasRect.X + canvasRect.W - 5 - pillW
	}
	if y+pillH > canvasRect.Y+canvasRect.H-4 {
		y = canvasRect.Y + canvasRect.H - 4 - pillH
	}
	rect := ui.Rect{X: px, Y: y, W: pillW, H: pillH}
	p.Fill(rect, pal.FrostedDarkBg.Alpha(0.92), pillH*0.5)
	borderCol := pal.FrostedDarkBorder
	if spotlight {
		borderCol = accent.Alpha(0.75)
	}
	p.Stroke(rect, borderCol, pillH*0.5, 0.9)
	p.Fill(ui.Rect{X: px + 4.5, Y: y + (pillH-dotD)*0.5, W: dotD, H: dotD}, accent, dotD*0.5)
	p.Text(px+dotD+8, y+(pillH-th)*0.5, lbl, fontSize, pal.FrostedDarkPrimary)
}

// studioActorLaneColor blends the agent's vivid live state accent with its real
// animal avatar tint so every luminous handoff lane carries a crisp, distinct
// two-tone gradient over the warm dark wood floor.
func studioActorLaneColor(ag api.LiveStudioAgentEntry) ui.Color {
	accent := StudioStateAccent(ag.State, ag.Compacting)
	spec := avatars.ParseKey(ag.AvatarKey, ag.ActorID)
	lifted := liftStudioColor(spec.Color)
	return studioLerpColor(accent, lifted, 0.24)
}

func liftStudioColor(c ui.Color) ui.Color {
	return studioLerpColor(c, DefaultStudioPalette.FrostedDarkPrimary, 0.28)
}

// assignBidirectionalCurveSigns assigns deterministic opposite signs (+1 / -1)
// to reverse handoff pairs (A->B and B->A) so twin arches separate symmetrically
// with zero overlap.
func assignBidirectionalCurveSigns(handoffs []studioStageHandoff) {
	type pair struct{ a, b string }
	dirs := make(map[pair]uint8, len(handoffs))
	for _, h := range handoffs {
		if h.FromActorID == "" || h.ToActorID == "" || h.FromActorID == h.ToActorID {
			continue
		}
		if h.FromActorID < h.ToActorID {
			dirs[pair{h.FromActorID, h.ToActorID}] |= 1
		} else {
			dirs[pair{h.ToActorID, h.FromActorID}] |= 2
		}
	}
	for i := range handoffs {
		h := &handoffs[i]
		if h.FromActorID == "" || h.ToActorID == "" || h.FromActorID == h.ToActorID {
			h.CurveSign = 0
			continue
		}
		var mask uint8
		if h.FromActorID < h.ToActorID {
			mask = dirs[pair{h.FromActorID, h.ToActorID}]
			if mask == 3 {
				h.CurveSign = 1
			}
		} else {
			mask = dirs[pair{h.ToActorID, h.FromActorID}]
			if mask == 3 {
				h.CurveSign = -1
			}
		}
	}
}

// ComputeStudioEdgeRoles is a convenience wrapper over ComputeStudioDeskRoles
// accepting API edges directly for deterministic role-badge unit testing.
func ComputeStudioEdgeRoles(spotlightID string, edges []api.LiveStudioHandoffEdge) (map[string]StudioDeskRole, map[string]bool) {
	hs := make([]studioStageHandoff, len(edges))
	for i, e := range edges {
		hs[i] = studioStageHandoff{
			FromActorID: e.FromActorID,
			ToActorID:   e.ToActorID,
		}
	}
	return ComputeStudioDeskRoles(spotlightID, hs)
}

// ComputeStudioDeskRoles calculates color-blind friendly directional role chips
// (Out / In / Both) and the set of related actor IDs for Spotlight mode.
func ComputeStudioDeskRoles(spotlightID string, handoffs []studioStageHandoff) (map[string]StudioDeskRole, map[string]bool) {
	roles := make(map[string]StudioDeskRole)
	related := make(map[string]bool)
	spotlightID = strings.TrimSpace(spotlightID)
	if spotlightID == "" {
		return roles, related
	}
	related[spotlightID] = true
	var spotOut, spotIn bool
	peerOut := map[string]bool{}
	peerIn := map[string]bool{}
	for _, h := range handoffs {
		if h.FromActorID == h.ToActorID {
			continue
		}
		if h.FromActorID == spotlightID {
			spotOut = true
			related[h.ToActorID] = true
			peerIn[h.ToActorID] = true
		} else if h.ToActorID == spotlightID {
			spotIn = true
			related[h.FromActorID] = true
			peerOut[h.FromActorID] = true
		}
	}
	switch {
	case spotOut && spotIn:
		roles[spotlightID] = StudioDeskRoleBoth
	case spotOut:
		roles[spotlightID] = StudioDeskRoleOut
	case spotIn:
		roles[spotlightID] = StudioDeskRoleIn
	}
	for id := range related {
		if id == spotlightID {
			continue
		}
		o, in := peerOut[id], peerIn[id]
		switch {
		case o && in:
			roles[id] = StudioDeskRoleBoth
		case o:
			roles[id] = StudioDeskRoleOut
		case in:
			roles[id] = StudioDeskRoleIn
		}
	}
	return roles, related
}

// computeHandoffGeometry calculates anchored endpoints, quadratic Bezier control point,
// and exact midpoint (u=0.5) using canonical perpendicular offset for bidirectional twin arches.
func computeHandoffGeometry(from, to ui.Point, fromID, toID string, curveSign, sc float32) (aFrom, aTo, ctrl, mid ui.Point) {
	dx := to.X - from.X
	dy := to.Y - from.Y
	dist := float32(math.Hypot(float64(dx), float64(dy)))
	if dist < 1 {
		return from, to, from, from
	}
	// Canonical unit normal pointing generally upward/outward so +1 and -1 spread APART symmetrically.
	cdx, cdy := dx, dy
	if fromID > toID {
		cdx, cdy = -dx, -dy
	}
	nx := -cdy / dist
	ny := cdx / dist
	if ny > 0.001 || (math.Abs(float64(ny)) <= 0.001 && nx < 0) {
		nx, ny = -nx, -ny
	}

	epShift := curveSign * 4.0 * sc
	aFrom = ui.Point{X: from.X + nx*epShift, Y: from.Y + ny*epShift}
	aTo = ui.Point{X: to.X + nx*epShift, Y: to.Y + ny*epShift}

	midX := (aFrom.X + aTo.X) * 0.5
	midY := (aFrom.Y + aTo.Y) * 0.5
	var ctrlX, ctrlY float32
	if math.Abs(float64(dy)) > math.Abs(float64(dx))*1.4 {
		// Steep vertical row-to-row corridor: bow cleanly in the open floor aisle between rows
		// so lane arcs and X-Ray micro-badges never overlap back-row animal standees.
		side := float32(1)
		if fromID > toID {
			side = -1
		}
		bow := float32(math.Max(14*float64(sc), float64(dist)*0.18))
		if curveSign != 0 {
			ctrlX = midX + nx*curveSign*(bow+8*sc)
			ctrlY = midY
		} else {
			ctrlX = midX + side*bow
			ctrlY = midY
		}
	} else {
		arcLift := float32(math.Max(20*float64(sc), float64(dist)*0.24))
		ctrlX = midX
		ctrlY = float32(math.Min(float64(aFrom.Y), float64(aTo.Y))) - arcLift
		if curveSign != 0 {
			// Symmetric counter-spread perpendicular to the canonical corridor.
			spread := float32(17.0) * sc
			ctrlX += nx * curveSign * spread
			ctrlY += ny * curveSign * spread
		}
	}
	ctrl = ui.Point{X: ctrlX, Y: ctrlY}
	mid = ui.Point{
		X: 0.25*aFrom.X + 0.5*ctrl.X + 0.25*aTo.X,
		Y: 0.25*aFrom.Y + 0.5*ctrl.Y + 0.25*aTo.Y,
	}
	return aFrom, aTo, ctrl, mid
}

// ComputeBidirectionalArchMidpoints is exported for deterministic geometry tests.
func ComputeBidirectionalArchMidpoints(a, b ui.Point, sc float32) (midAB, midBA ui.Point) {
	_, _, _, midAB = computeHandoffGeometry(a, b, "a", "b", 1, sc)
	_, _, _, midBA = computeHandoffGeometry(b, a, "b", "a", -1, sc)
	return midAB, midBA
}

func studioLaneVisibility(h studioStageHandoff, mode StudioLaneMode, spotlightID, selectedKey string) float32 {
	if mode == StudioLaneModeHidden {
		return 0
	}
	if selectedKey != "" && h.Key == selectedKey {
		return 1.0
	}
	if spotlightID != "" {
		if h.FromActorID == spotlightID || h.ToActorID == spotlightID {
			return 1.0
		}
		return 0.16
	}
	if mode == StudioLaneModeXRayAll {
		return 1.0
	}
	if h.Kind == api.LiveStudioHandoffEdgeKindRecentHandoff {
		return 1.0
	}
	return 0.62
}

func paintHandoffFloorShadow(
	p *ui.Painter,
	from, to ui.Point,
	h studioStageHandoff,
	sc, vis float32,
	reduceMotion bool,
	pal StudioPalette,
) {
	dx := to.X - from.X
	dy := to.Y - from.Y
	dist := float32(math.Hypot(float64(dx), float64(dy)))
	if dist < 4 {
		return
	}
	cdx, cdy := dx, dy
	if h.FromActorID > h.ToActorID {
		cdx, cdy = -dx, -dy
	}
	nx := -cdy / dist
	ny := cdx / dist
	if ny > 0 {
		nx, ny = -nx, -ny
	}
	ctrlX := (from.X+to.X)*0.5 + nx*h.CurveSign*6.5*sc
	ctrlY := (from.Y+to.Y)*0.5 + 3.5*sc + ny*h.CurveSign*4.0*sc

	var shadowArc ui.Path
	shadowArc.MoveTo(from.X, from.Y).QuadTo(ctrlX, ctrlY, to.X, to.Y)
	alpha := float32(0.30) * vis
	if h.Kind == api.LiveStudioHandoffEdgeKindProtocol {
		alpha *= 0.45
	}
	p.StrokePath(&shadowArc, 2.8*sc, studioWithAlpha(pal.LaneFloorShadow, alpha))

	// Synced flattened airplane shadow gliding across the wood floor.
	if h.AnimatePlane && h.Kind == api.LiveStudioHandoffEdgeKindRecentHandoff && !reduceMotion {
		u := clamp01(h.Progress)
		inv := 1 - u
		sx := inv*inv*from.X + 2*inv*u*ctrlX + u*u*to.X
		sy := inv*inv*from.Y + 2*inv*u*ctrlY + u*u*to.Y
		sw := 8.5 * sc
		sh := 3.2 * sc
		p.Fill(ui.Rect{X: sx - sw*0.5, Y: sy - sh*0.5, W: sw, H: sh}, studioWithAlpha(pal.LaneFloorShadow, 0.42*vis), sh*0.5)
	}
}

func paintLuminousHandoffLane(
	p *ui.Painter,
	from, to ui.Point,
	h studioStageHandoff,
	sc, vis float32,
	elevated, selected, reduceMotion bool,
	pal StudioPalette,
) ui.Point {
	aFrom, aTo, ctrl, mid := computeHandoffGeometry(from, to, h.FromActorID, h.ToActorID, h.CurveSign, sc)
	fromCol := h.FromColor
	if fromCol.A == 0 {
		fromCol = pal.StateWorking
	}
	toCol := h.ToColor
	if toCol.A == 0 {
		toCol = pal.StateNeedsYou
	}
	heat := h.Heat
	if heat <= 0.2 {
		heat = 0.72
	}
	if heat > 1 {
		heat = 1
	}

	// MyGo LinearGradient Angle: degrees clockwise from up (90 = left-to-right).
	gradAngle := float32(math.Atan2(float64(aTo.Y-aFrom.Y), float64(aTo.X-aFrom.X))*180/math.Pi + 90)

	if h.Kind == api.LiveStudioHandoffEdgeKindProtocol && !elevated {
		// Quiet dashed copper protocol rail in Smart Active default view.
		var rail ui.Path
		rail.MoveTo(aFrom.X, aFrom.Y).QuadTo(ctrl.X, ctrl.Y, aTo.X, aTo.Y).Dash(0, 4.5*sc, 3.8*sc)
		p.StrokePath(&rail, 1.15*sc, studioWithAlpha(pal.LaneProtocolRail, 0.34*vis))
		paintLaneChevron(p, aFrom, ctrl, aTo, 0.52, 3.6*sc, studioWithAlpha(pal.LaneProtocolRail, 0.56*vis))
		return mid
	}

	isProtocol := h.Kind == api.LiveStudioHandoffEdgeKindProtocol
	glowW := (4.8 + 1.8*heat) * sc
	coreW := (1.65 + 0.55*heat) * sc
	if selected {
		glowW += 2.2 * sc
		coreW += 0.65 * sc
	} else if isProtocol {
		glowW = 3.2 * sc
		coreW = 1.35 * sc
	}

	var glowPath, corePath ui.Path
	glowPath.MoveTo(aFrom.X, aFrom.Y).QuadTo(ctrl.X, ctrl.Y, aTo.X, aTo.Y)
	corePath.MoveTo(aFrom.X, aFrom.Y).QuadTo(ctrl.X, ctrl.Y, aTo.X, aTo.Y)
	if isProtocol {
		corePath.Dash(0, 5.2*sc, 3.2*sc)
	}

	glowAlpha := 0.28 * heat * vis
	coreAlpha := 0.94 * (0.45 + 0.55*heat) * vis
	if isProtocol {
		glowAlpha *= 0.85
		coreAlpha *= 0.86
	}
	if selected {
		glowAlpha = 0.44
		coreAlpha = 1.0
	}

	p.StrokePathGradient(&glowPath, glowW, ui.LinearGradient{
		From:  studioWithAlpha(fromCol, glowAlpha),
		To:    studioWithAlpha(toCol, glowAlpha),
		Angle: gradAngle,
		Oklab: true,
	})
	p.StrokePathGradient(&corePath, coreW, ui.LinearGradient{
		From:  studioWithAlpha(fromCol, coreAlpha),
		To:    studioWithAlpha(toCol, coreAlpha),
		Angle: gradAngle,
		Oklab: true,
	})

	// Subtle glowing anchor beads at origin and destination.
	dotR := 2.4 * sc
	p.Fill(ui.Rect{X: aFrom.X - dotR, Y: aFrom.Y - dotR, W: dotR * 2, H: dotR * 2}, studioWithAlpha(fromCol, coreAlpha), dotR)
	p.Fill(ui.Rect{X: aTo.X - dotR, Y: aTo.Y - dotR, W: dotR * 2, H: dotR * 2}, studioWithAlpha(toCol, coreAlpha), dotR)

	if reduceMotion || isProtocol || !h.AnimatePlane {
		// Crisp static directional arrowhead at midpoint (accessibility / ReduceMotion / protocol edge).
		arrowCol := studioLerpColor(fromCol, toCol, 0.54)
		paintLaneChevron(p, aFrom, ctrl, aTo, 0.54, 4.8*sc, studioWithAlpha(arrowCol, coreAlpha))
		return mid
	}

	// Animated live handoff: fading stardust trail + folded origami paper airplane + landing ripple!
	u := clamp01(h.Progress)
	for k := 1; k <= 5; k++ {
		tu := u - float32(k)*0.048
		if tu < 0.02 {
			break
		}
		tp := quadBezierPoint(aFrom, ctrl, aTo, tu)
		fade := (1.0 - float32(k)/6.0) * vis * heat
		sr := (2.4 - float32(k)*0.28) * sc
		scol := studioLerpColor(fromCol, toCol, tu)
		p.Fill(ui.Rect{X: tp.X - sr, Y: tp.Y - sr, W: sr * 2, H: sr * 2}, studioWithAlpha(scol, 0.85*fade), sr)
	}

	planePt := quadBezierPoint(aFrom, ctrl, aTo, u)
	// Landing spring bounce (~180ms tail) & expanding target ripple ring when u > 0.85.
	if u > 0.85 {
		lu := (u - 0.85) / 0.15
		planePt.Y -= float32(math.Sin(float64(lu)*math.Pi)) * 4.8 * sc
		ripR := (4.0 + lu*11.5) * sc
		ripAlpha := (1.0 - lu) * 0.78 * vis
		p.Stroke(
			ui.Rect{X: aTo.X - ripR, Y: aTo.Y - ripR, W: ripR * 2, H: ripR * 2},
			studioWithAlpha(toCol, ripAlpha),
			ripR,
			1.5*sc,
		)
	}

	inv := 1 - u
	tdx := 2*inv*(ctrl.X-aFrom.X) + 2*u*(aTo.X-ctrl.X)
	tdy := 2*inv*(ctrl.Y-aFrom.Y) + 2*u*(aTo.Y-ctrl.Y)
	rad := math.Atan2(float64(tdy), float64(tdx))
	cosA, sinA := float32(math.Cos(rad)), float32(math.Sin(rad))

	auraCol := studioLerpColor(fromCol, toCol, u)
	p.Fill(ui.Rect{X: planePt.X - 7.5*sc, Y: planePt.Y - 7.5*sc, W: 15 * sc, H: 15 * sc}, studioWithAlpha(auraCol, 0.30*vis), 7.5*sc)

	// Rotate origami triangle vertices directly to avoid nested p.Transform inside the outer rounded clip.
	sz := 6.8 * sc
	nose := rotateOffset(planePt, sz, 0, cosA, sinA)
	topWing := rotateOffset(planePt, -sz*0.8, -sz*0.56, cosA, sinA)
	botWing := rotateOffset(planePt, -sz*0.8, sz*0.56, cosA, sinA)
	notch := rotateOffset(planePt, -sz*0.34, 0, cosA, sinA)
	var upper, lower ui.Path
	upper.MoveTo(nose.X, nose.Y).LineTo(topWing.X, topWing.Y).LineTo(notch.X, notch.Y).Close()
	lower.MoveTo(nose.X, nose.Y).LineTo(notch.X, notch.Y).LineTo(botWing.X, botWing.Y).Close()
	p.FillPath(&upper, studioWithAlpha(pal.PaperPlaneBody, 0.96*vis))
	p.FillPath(&lower, studioWithAlpha(pal.PaperPlaneFold, 0.92*vis))
	p.Line(notch.X, notch.Y, nose.X, nose.Y, 0.9*sc, studioWithAlpha(auraCol, vis))

	return mid
}

func rotateOffset(origin ui.Point, lx, ly, cosA, sinA float32) ui.Point {
	return ui.Point{
		X: origin.X + lx*cosA - ly*sinA,
		Y: origin.Y + lx*sinA + ly*cosA,
	}
}

func quadBezierPoint(a, ctrl, b ui.Point, u float32) ui.Point {
	inv := 1 - u
	return ui.Point{
		X: inv*inv*a.X + 2*inv*u*ctrl.X + u*u*b.X,
		Y: inv*inv*a.Y + 2*inv*u*ctrl.Y + u*u*b.Y,
	}
}

func clamp01(v float32) float32 {
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

func paintLaneChevron(p *ui.Painter, a, ctrl, b ui.Point, u, sz float32, col ui.Color) {
	pt := quadBezierPoint(a, ctrl, b, u)
	inv := 1 - u
	dx := 2*inv*(ctrl.X-a.X) + 2*u*(b.X-ctrl.X)
	dy := 2*inv*(ctrl.Y-a.Y) + 2*u*(b.Y-ctrl.Y)
	rad := math.Atan2(float64(dy), float64(dx))
	cosA, sinA := float32(math.Cos(rad)), float32(math.Sin(rad))
	tip := rotateOffset(pt, sz*0.75, 0, cosA, sinA)
	top := rotateOffset(pt, -sz*0.55, -sz*0.58, cosA, sinA)
	mid := rotateOffset(pt, -sz*0.20, 0, cosA, sinA)
	bot := rotateOffset(pt, -sz*0.55, sz*0.58, cosA, sinA)
	var arrow ui.Path
	arrow.MoveTo(tip.X, tip.Y).
		LineTo(top.X, top.Y).
		LineTo(mid.X, mid.Y).
		LineTo(bot.X, bot.Y).
		Close()
	p.FillPath(&arrow, col)
}

func paintLaneXRayMicroBadge(p *ui.Painter, canvasRect ui.Rect, mid ui.Point, h studioStageHandoff, placed []ui.Rect, pal StudioPalette) []ui.Rect {
	fromShort := truncateStudioLabel(nonEmptyOr(h.FromName, h.FromActorID), 7)
	toShort := truncateStudioLabel(nonEmptyOr(h.ToName, h.ToActorID), 7)
	lbl := fromShort + "→" + toShort
	tw, th := p.MeasureText(0, ui.Span{Text: lbl, Size: 7.5, Weight: 600})
	pw := tw + 10
	ph := th + 3.5
	if ph < 12.5 {
		ph = 12.5
	}
	bx := mid.X - pw*0.5
	by := mid.Y - ph*0.5
	// Nudge away from previously placed badges so twin arches stay crisp and uncollided.
	for attempt := 0; attempt < 4; attempt++ {
		cand := ui.Rect{X: bx, Y: by, W: pw, H: ph}
		overlap := false
		for _, prev := range placed {
			if cand.X < prev.X+prev.W+2 && cand.X+cand.W+2 > prev.X &&
				cand.Y < prev.Y+prev.H+2 && cand.Y+cand.H+2 > prev.Y {
				overlap = true
				break
			}
		}
		if !overlap {
			break
		}
		if h.CurveSign < 0 || attempt%2 == 1 {
			by += ph + 2.5
		} else {
			by -= ph + 2.5
		}
	}
	if bx < canvasRect.X+5 {
		bx = canvasRect.X + 5
	}
	if bx+pw > canvasRect.X+canvasRect.W-5 {
		bx = canvasRect.X + canvasRect.W - 5 - pw
	}
	if by < canvasRect.Y+6 {
		by = canvasRect.Y + 6
	}
	if by+ph > canvasRect.Y+canvasRect.H-6 {
		by = canvasRect.Y + canvasRect.H - 6 - ph
	}
	rect := ui.Rect{X: bx, Y: by, W: pw, H: ph}
	p.Fill(rect, pal.FrostedDarkBg, ph*0.5)
	border := h.FromColor
	if border.A == 0 {
		border = pal.StateWorking
	}
	p.Stroke(rect, studioWithAlpha(border, 0.72), ph*0.5, 0.9)
	p.Text(rect.X+5, rect.Y+(ph-th)*0.5, lbl, 7.5, pal.FrostedDarkPrimary)
	return append(placed, rect)
}

func paintDeskRoleChip(p *ui.Painter, canvasRect ui.Rect, anchor ui.Point, role StudioDeskRole, isSpot bool, pal StudioPalette) {
	lbl := studioDeskRoleLabel(role)
	if lbl == "" {
		return
	}
	var bg ui.Color
	switch role {
	case StudioDeskRoleOut:
		bg = pal.LaneRoleOut
	case StudioDeskRoleIn:
		bg = pal.LaneRoleIn
	default:
		bg = pal.LaneRoleBoth
	}
	tw, th := p.MeasureText(0, ui.Span{Text: lbl, Size: 8.2, Weight: 700})
	pw := tw + 9
	ph := th + 3.5
	if ph < 13.5 {
		ph = 13.5
	}
	bx := anchor.X - pw*0.35
	by := anchor.Y - ph*0.85
	if bx < canvasRect.X+5 {
		bx = canvasRect.X + 5
	}
	if bx+pw > canvasRect.X+canvasRect.W-5 {
		bx = canvasRect.X + canvasRect.W - 5 - pw
	}
	if by < canvasRect.Y+5 {
		by = canvasRect.Y + 5
	}
	if by+ph > canvasRect.Y+canvasRect.H-5 {
		by = canvasRect.Y + canvasRect.H - 5 - ph
	}
	rect := ui.Rect{X: bx, Y: by, W: pw, H: ph}
	p.Fill(rect, bg, ph*0.5)
	if isSpot {
		p.Stroke(rect, pal.FrostedDarkPrimary, ph*0.5, 0.9)
	}
	p.Text(rect.X+4.5, rect.Y+(ph-th)*0.5, lbl, 8.2, pal.DawnCardPrimary)
}

// paintLaneFlightPill paints the single expanded dark frosted Flight Pill (#181B26)
// strictly clamped inside the canvas padding so zero text clips on 390px or 320px viewports.
func paintLaneFlightPill(p *ui.Painter, r ui.Rect, mid ui.Point, h studioStageHandoff, pal StudioPalette) {
	maxW := r.W - 18
	if maxW < 140 {
		return
	}
	if maxW > 268 {
		maxW = 268
	}
	kindLbl := i18n.T("studio.lanes.kind_live")
	if h.Kind == api.LiveStudioHandoffEdgeKindProtocol {
		kindLbl = i18n.T("studio.lanes.kind_protocol")
	}
	header := truncateStudioLabel(nonEmptyOr(h.FromName, h.FromActorID), 10) +
		" → " +
		truncateStudioLabel(nonEmptyOr(h.ToName, h.ToActorID), 10) +
		" · " + kindLbl
	if strings.TrimSpace(h.RelativeTime) != "" {
		header += " · " + h.RelativeTime
	}
	body := truncateStudioLabel(strings.TrimSpace(h.Label), int((maxW-22)/5.6))
	if body == "" {
		if h.Kind == api.LiveStudioHandoffEdgeKindProtocol {
			body = i18n.T("studio.lanes.default_protocol")
		} else {
			body = i18n.T("studio.lanes.default_recent")
		}
	}

	hw, hh := p.MeasureText(0, ui.Span{Text: header, Size: 9.6, Weight: 700})
	bw, bh := p.MeasureText(0, ui.Span{Text: body, Size: 9.2, Weight: 500})
	contentW := hw + 18
	if bw > contentW {
		contentW = bw
	}
	pillW := contentW + 20
	if pillW > maxW {
		pillW = maxW
	}
	pillH := hh + bh + 15
	if pillH < 38 {
		pillH = 38
	}

	px := mid.X - pillW*0.5
	py := mid.Y - pillH - 12
	if py < r.Y+8 {
		py = mid.Y + 12
	}
	if px < r.X+8 {
		px = r.X + 8
	}
	if px+pillW > r.X+r.W-8 {
		px = r.X + r.W - 8 - pillW
	}
	if py+pillH > r.Y+r.H-8 {
		py = r.Y + r.H - 8 - pillH
	}
	rect := ui.Rect{X: px, Y: py, W: pillW, H: pillH}
	p.Shadow(rect, 11, 0, 4, 14, 0, pal.FlightPillShadow)
	p.Fill(rect, pal.FrostedDarkBg, 11)
	borderCol := studioLerpColor(h.FromColor, h.ToColor, 0.5)
	if borderCol.A == 0 {
		borderCol = pal.StateNeedsYou
	}
	p.Stroke(rect, studioWithAlpha(borderCol, 0.78), 11, 1.15)
	p.Clip(rect, 11, func() {
		// Two-tone origin->target indicator beads
		dotY := rect.Y + 6.5 + (hh-5)*0.5
		p.Fill(ui.Rect{X: rect.X + 9, Y: dotY, W: 5, H: 5}, h.FromColor, 2.5)
		p.Fill(ui.Rect{X: rect.X + 16, Y: dotY, W: 5, H: 5}, h.ToColor, 2.5)
		p.Text(rect.X+25, rect.Y+6.5, header, 9.6, pal.FrostedDarkPrimary)
		p.Text(rect.X+9, rect.Y+8.5+hh, body, 9.2, pal.FrostedDarkSecondary)
	})
}

func studioDeskRoleLabel(role StudioDeskRole) string {
	switch role {
	case StudioDeskRoleOut:
		return i18n.T("studio.lanes.role_out")
	case StudioDeskRoleIn:
		return i18n.T("studio.lanes.role_in")
	case StudioDeskRoleBoth:
		return i18n.T("studio.lanes.role_both")
	default:
		return ""
	}
}

// paintDawnVolumetricSunbeams paints the exact locked 32-degree golden dawn
// volumetric sunbeams (rgba(245, 184, 76, 0.24)) and floating golden dust motes.
func paintDawnVolumetricSunbeams(
	p *ui.Painter,
	r, win ui.Rect,
	intensity float32,
	animSec float64,
	reduceMotion bool,
	pal StudioPalette,
) {
	if intensity <= 0.01 {
		return
	}
	// Exact 32-degree diagonal shaft geometry from panoramic window down to floor.
	tan32 := float32(math.Tan(32.0 * math.Pi / 180.0))
	dropH := (r.Y + r.H) - win.Y
	dx := dropH * tan32

	shafts := [][3]float32{
		{0.06, 0.26, 1.00},
		{0.34, 0.28, 0.85},
		{0.64, 0.24, 0.72},
	}
	for _, sh := range shafts {
		x0 := win.X + sh[0]*win.W
		x1 := x0 + sh[1]*win.W
		var beam ui.Path
		beam.MoveTo(x0, win.Y).
			LineTo(x1, win.Y).
			LineTo(x1+dx, r.Y+r.H).
			LineTo(x0+dx, r.Y+r.H).
			Close()
		col := studioWithAlpha(pal.DawnSunbeam, 0.24*intensity*sh[2])
		p.FillPath(&beam, col)
	}

	// Floating golden dust motes drifting lazily through the 32-degree shafts.
	for i := 0; i < 14; i++ {
		seed := float64(i)*1.73 + 0.4
		u := float32(math.Mod(seed*0.37+animSec*0.06, 1.0))
		if reduceMotion {
			u = float32(math.Mod(seed*0.37, 1.0))
		}
		my := win.Y + 6 + u*(dropH-14)
		mx := win.X + float32(math.Mod(seed*0.61, 0.82))*win.W + (my-win.Y)*tan32*0.68
		if !reduceMotion {
			mx += float32(math.Sin(animSec*1.1+seed)) * 4.0
		}
		sz := float32(1.4 + float64(i%3)*0.75)
		alpha := intensity * (0.42 + 0.46*float32(math.Sin(float64(u)*math.Pi)))
		p.Fill(ui.Rect{X: mx - sz/2, Y: my - sz/2, W: sz, H: sz}, studioWithAlpha(pal.DawnDustMote, alpha), sz/2)
	}
}

func paintOverflowCrewBubble(p *ui.Painter, win ui.Rect, overflow int, pal StudioPalette) {
	lbl := fmt.Sprintf("+%d", overflow)
	tw, th := p.MeasureText(0, ui.Span{Text: lbl, Size: 9.5, Weight: 700})
	pw := tw + 12
	ph := th + 5
	if ph < 16 {
		ph = 16
	}
	rect := ui.Rect{
		X: win.X + win.W - pw - 4,
		Y: win.Y + 4,
		W: pw,
		H: ph,
	}
	p.Fill(rect, pal.FrostedDarkBg.Alpha(0.92), ph*0.5)
	p.Stroke(rect, pal.StateWorking.Alpha(0.65), ph*0.5, 1)
	p.Text(rect.X+6, rect.Y+(ph-th)*0.5, lbl, 9.5, pal.FrostedDarkPrimary)
}

func paintTopLeftBadge(p *ui.Painter, r ui.Rect, text string, pal StudioPalette) {
	tw, th := p.MeasureText(0, ui.Span{Text: text, Size: 9.5, Weight: 600})
	pw := tw + 14
	ph := th + 6
	if ph < 18 {
		ph = 18
	}
	rect := ui.Rect{X: r.X + 8, Y: r.Y + 8, W: pw, H: ph}
	p.Fill(rect, pal.FrostedDarkBg.Alpha(0.92), ph*0.5)
	p.Stroke(rect, pal.StateNeedsYou.Alpha(0.55), ph*0.5, 0.9)
	p.Text(rect.X+7, rect.Y+(ph-th)*0.5, text, 9.5, pal.StateNeedsYou)
}

func paintWallQuotaBanner(p *ui.Painter, r ui.Rect, countdown string, pal StudioPalette) {
	tw, th := p.MeasureText(0, ui.Span{Text: countdown, Size: 10, Weight: 600})
	pw := tw + 16
	ph := th + 6
	if ph < 20 {
		ph = 20
	}
	rect := ui.Rect{X: r.X + (r.W-pw)*0.5, Y: r.Y + 8, W: pw, H: ph}
	p.Fill(rect, pal.FrostedDarkBg.Alpha(0.94), ph*0.5)
	p.Stroke(rect, pal.StateWaitingQuota.Alpha(0.75), ph*0.5, 1)
	p.Text(rect.X+8, rect.Y+(ph-th)*0.5, countdown, 10, pal.StateWaitingQuota)
}

func paintBottomStoryCaption(p *ui.Painter, r ui.Rect, caption string, pal StudioPalette) {
	maxW := r.W - 20
	if maxW < 80 {
		return
	}
	maxUnits := int(maxW / 6.2)
	if maxUnits < 18 {
		maxUnits = 18
	}
	lbl := truncateStudioLabel(caption, maxUnits)
	tw, th := p.MeasureText(0, ui.Span{Text: lbl, Size: 11, Weight: 500})
	pw := float32(math.Min(float64(tw+20), float64(maxW)))
	ph := th + 10
	if ph < 24 {
		ph = 24
	}
	rect := ui.Rect{
		X: r.X + (r.W-pw)*0.5,
		Y: r.Y + r.H - ph - 8,
		W: pw,
		H: ph,
	}
	p.Fill(rect, pal.FrostedDarkGlass, 10)
	p.Stroke(rect, pal.FrostedDarkBorder, 10, 1)
	tx := rect.X + (pw-tw)*0.5
	if tx < rect.X+10 {
		tx = rect.X + 10
	}
	p.Clip(rect, 10, func() {
		p.Text(tx, rect.Y+(ph-th)*0.5, lbl, 11, pal.FrostedDarkPrimary)
	})
}

func paintMorningReportCard(p *ui.Painter, r ui.Rect, card studioMorningCardData, pal StudioPalette) {
	// Ease-out cubic entrance slide
	u := card.SlideProgress
	if u > 1 {
		u = 1
	}
	inv := 1 - u
	ease := 1 - inv*inv*inv

	cols := 3
	if len(card.Stats) <= 2 {
		cols = len(card.Stats)
	}
	if r.W < 270 && cols > 2 {
		cols = 2
	}
	if cols < 1 {
		cols = 1
	}
	rows := (len(card.Stats) + cols - 1) / cols
	if rows < 1 {
		rows = 1
	}

	cardW := r.W - 20
	if cardW > 360 {
		cardW = 360
	}
	compactLandscape := r.H < 260 && r.W > r.H
	headerH := float32(36)
	rowH := float32(34)
	botPad := float32(14)
	marginBot := float32(10)
	if compactLandscape {
		// Compact 16:9 Dawn Report ribbon (~81dp) leaves upper panoramic stage & all animal faces visible.
		headerH = 23
		rowH = 25.5
		botPad = 7
		marginBot = 6
	}
	cardH := headerH + float32(rows)*rowH + botPad
	if cardH > r.H-16 {
		cardH = r.H - 16
	}

	targetY := r.Y + r.H - cardH - marginBot
	startY := r.Y + r.H + 12
	cy := startY + (targetY-startY)*ease
	rect := ui.Rect{
		X: r.X + (r.W-cardW)*0.5,
		Y: cy,
		W: cardW,
		H: cardH,
	}

	// Opaque locked FrostedDarkBg (#181B26, 15.8:1 primary) prevents any background desk label bleed-through.
	bg := pal.FrostedDarkBg
	border := pal.StateNeedsYou.Alpha(0.46)
	primary := pal.FrostedDarkPrimary
	secondary := pal.FrostedDarkSecondary
	accentVal := pal.StateNeedsYou
	successVal := pal.StateDone
	if card.UseWarmWhite {
		bg = pal.DawnCardBg
		border = pal.DawnCardBorder
		primary = pal.DawnCardPrimary
		secondary = pal.DawnCardSecondary
		accentVal = pal.DawnCardAmberAccent
		successVal = pal.DawnCardSuccess
	}

	p.Shadow(rect, 14, 0, 6, 18, 0, pal.MorningCardShadow)
	p.Fill(rect, bg, 14)
	p.Stroke(rect, border, 14, 1.15)

	p.Clip(rect, 14, func() {
		// Subtle warm golden dawn accent strip across top edge of the morning card
		p.Fill(ui.Rect{X: rect.X, Y: rect.Y, W: rect.W, H: 2.2}, accentVal.Alpha(0.72), 0)
		// Title & Subtitle
		if compactLandscape {
			p.Text(rect.X+11, rect.Y+6, card.Title, 11, primary)
			if card.Subtitle != "" {
				sw, _ := p.MeasureText(0, ui.Span{Text: card.Subtitle, Size: 8.4, Weight: 500})
				sx := rect.X + rect.W - 11 - sw
				tw, _ := p.MeasureText(0, ui.Span{Text: card.Title, Size: 11, Weight: 600})
				if sx > rect.X+11+tw+8 {
					p.Text(sx, rect.Y+7.5, card.Subtitle, 8.4, secondary)
				}
			}
		} else {
			p.Text(rect.X+12, rect.Y+9, card.Title, 12.5, primary)
			if card.Subtitle != "" {
				p.Text(rect.X+12, rect.Y+24, card.Subtitle, 9.5, secondary)
			}
		}
		p.Line(rect.X+11, rect.Y+headerH, rect.X+rect.W-11, rect.Y+headerH, 0.8, border)

		// Stats grid
		cellW := (rect.W - 22) / float32(cols)
		valSize := float32(13)
		lblSize := float32(9.2)
		lblOff := float32(15.5)
		topOff := float32(6)
		if compactLandscape {
			valSize = 11.5
			lblSize = 8.2
			lblOff = 12.8
			topOff = 3.5
		}
		for i, st := range card.Stats {
			col := i % cols
			row := i / cols
			sx := rect.X + 11 + float32(col)*cellW
			sy := rect.Y + headerH + topOff + float32(row)*rowH
			valCol := primary
			if st.Tone == "accent" {
				valCol = accentVal
			} else if st.Tone == "success" {
				valCol = successVal
			}
			p.Text(sx, sy, st.Value, valSize, valCol)
			p.Text(sx, sy+lblOff, truncateStudioLabel(st.Label, 14), lblSize, secondary)
		}
	})
}

func dawnCurtainCallSlots(n int) []deskSlot {
	switch n {
	case 0:
		return nil
	case 1:
		return []deskSlot{{0.50, 0.44, 0.86}}
	case 2:
		return []deskSlot{{0.35, 0.44, 0.80}, {0.65, 0.44, 0.80}}
	case 3:
		return []deskSlot{{0.24, 0.43, 0.76}, {0.50, 0.46, 0.78}, {0.76, 0.43, 0.76}}
	case 4:
		return []deskSlot{
			{0.18, 0.41, 0.70},
			{0.39, 0.46, 0.72},
			{0.61, 0.41, 0.70},
			{0.82, 0.46, 0.72},
		}
	case 5:
		return []deskSlot{
			{0.14, 0.40, 0.66},
			{0.32, 0.46, 0.68},
			{0.50, 0.40, 0.66},
			{0.68, 0.46, 0.68},
			{0.86, 0.40, 0.66},
		}
	default:
		return []deskSlot{
			{0.11, 0.365, 0.62},
			{0.27, 0.415, 0.62},
			{0.43, 0.365, 0.62},
			{0.58, 0.415, 0.62},
			{0.74, 0.365, 0.62},
			{0.89, 0.415, 0.62},
		}
	}
}

func truncateStudioLabel(s string, maxUnits int) string {
	if maxUnits <= 1 {
		return s
	}
	total := 0
	for _, r := range s {
		if r >= 0x1100 {
			total += 2
		} else {
			total++
		}
	}
	if total <= maxUnits {
		return s
	}
	var b strings.Builder
	units := 0
	limit := maxUnits - 1
	for _, r := range s {
		w := 1
		if r >= 0x1100 {
			w = 2
		}
		if units+w > limit {
			break
		}
		b.WriteRune(r)
		units += w
	}
	b.WriteRune('\u2026')
	return b.String()
}

func studioStateLabel(state api.StudioAgentState, compacting bool) string {
	if compacting && (state == api.StudioAgentStateWorking || state == api.StudioAgentStateIdle) {
		return i18n.T("studio.state.compacting")
	}
	switch state {
	case api.StudioAgentStateWorking:
		return i18n.T("studio.state.working")
	case api.StudioAgentStateLookAround:
		return i18n.T("studio.state.look_around")
	case api.StudioAgentStateNeedsYou:
		return i18n.T("studio.state.needs_you")
	case api.StudioAgentStateError:
		return i18n.T("studio.state.error")
	case api.StudioAgentStateWaitingQuota:
		return i18n.T("studio.state.waiting_quota")
	case api.StudioAgentStateDone:
		return i18n.T("studio.state.done")
	default:
		return i18n.T("studio.state.idle")
	}
}
