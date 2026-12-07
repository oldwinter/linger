package live

import (
	"context"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/assets/avatars"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

// SetStudioFixedTime pins the Live Studio animation clock for deterministic
// Golden PNG tests and visual preview renders. Pass a zero time.Time to unpin.
func (ctl *Controller) SetStudioFixedTime(ts time.Time) {
	ctl.mu.Lock()
	ctl.studioFixedTime = ts
	ctl.mu.Unlock()
}

// SetStudioExpanded overrides the inline 2.5D Studio card expand/collapse state.
func (ctl *Controller) SetStudioExpanded(expanded bool) {
	ctl.mu.Lock()
	ctl.studioUserToggled = true
	ctl.studioExpanded = expanded
	ctl.mu.Unlock()
	ctl.store.Notify()
}

// IsStudioExpanded reports whether the inline 2.5D Studio card is currently expanded.
func (ctl *Controller) IsStudioExpanded() bool {
	snap := ctl.store.Snapshot()
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	return ctl.effectiveStudioExpandedLocked(snap)
}

func (ctl *Controller) effectiveStudioExpandedLocked(snap state.Snapshot) bool {
	if ctl.studioUserToggled {
		return ctl.studioExpanded
	}
	if snap.StudioSnapshot == nil {
		return false
	}
	return snap.StudioSnapshot.ActiveAgentCount() > 0
}

// OpenStudioFullScreen opens the full-screen 2.5D Studio Theater bottom sheet.
func (ctl *Controller) OpenStudioFullScreen() {
	ctl.mu.Lock()
	ctl.studioSheetOpenReq = true
	ctl.mu.Unlock()
	ctl.store.EnqueueUI(func() {
		ctl.studioSheetOpen = true
	})
	ctl.store.Notify()
	ctl.refreshStudioSnapshotAsync()
}

// CloseStudioFullScreen closes the full-screen 2.5D Studio Theater sheet.
func (ctl *Controller) CloseStudioFullScreen() {
	ctl.mu.Lock()
	ctl.studioSheetOpenReq = false
	ctl.mu.Unlock()
	ctl.store.EnqueueUI(func() {
		ctl.studioSheetOpen = false
	})
	ctl.store.Notify()
}

// IsStudioFullScreenOpen reports whether the full-screen Studio sheet is open.
func (ctl *Controller) IsStudioFullScreenOpen() bool {
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	return ctl.studioSheetOpenReq
}

// StudioLaneMode returns the current 3-state Luminous Handoff Lanes visibility mode.
func (ctl *Controller) StudioLaneMode() StudioLaneMode {
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	return ctl.studioLaneMode
}

// SetStudioLaneMode explicitly sets the 3-state Luminous Handoff Lanes visibility mode.
func (ctl *Controller) SetStudioLaneMode(mode StudioLaneMode) {
	ctl.mu.Lock()
	ctl.studioLaneMode = mode
	if mode == StudioLaneModeHidden {
		ctl.studioSelectedLaneKey = ""
	}
	ctl.mu.Unlock()
	ctl.store.Notify()
}

// CycleStudioLaneMode cycles Smart Active -> X-Ray All -> Hidden -> Smart Active.
func (ctl *Controller) CycleStudioLaneMode() StudioLaneMode {
	components.HapticLight()
	ctl.mu.Lock()
	ctl.studioLaneMode = (ctl.studioLaneMode + 1) % 3
	next := ctl.studioLaneMode
	if next == StudioLaneModeHidden {
		ctl.studioSelectedLaneKey = ""
	}
	ctl.mu.Unlock()
	ctl.store.Notify()
	return next
}

// SetStudioSpotlight activates or clears interactive Spotlight mode on an actor ID.
func (ctl *Controller) SetStudioSpotlight(actorID string) {
	ctl.mu.Lock()
	ctl.studioSpotlightActorID = strings.TrimSpace(actorID)
	if ctl.studioSpotlightActorID != "" {
		ctl.studioSelectedLaneKey = ""
	}
	ctl.mu.Unlock()
	ctl.store.Notify()
}

// StudioSpotlightActorID returns the currently spotlighted actor ID, or empty if none.
func (ctl *Controller) StudioSpotlightActorID() string {
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	return ctl.studioSpotlightActorID
}

// SelectStudioLane toggles or clears the single expanded Flight Pill lane key.
func (ctl *Controller) SelectStudioLane(key string) {
	key = strings.TrimSpace(key)
	ctl.mu.Lock()
	if key == "" || ctl.studioSelectedLaneKey == key {
		ctl.studioSelectedLaneKey = ""
	} else {
		ctl.studioSelectedLaneKey = key
		ctl.studioSpotlightActorID = ""
	}
	ctl.mu.Unlock()
	ctl.store.Notify()
}

// SelectedStudioLaneKey returns the currently expanded Flight Pill lane key, or empty.
func (ctl *Controller) SelectedStudioLaneKey() string {
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	return ctl.studioSelectedLaneKey
}

// StudioLaneHitBounds returns a snapshot of the most recently painted >=44x44dp
// lane midpoint hit targets (key -> bounds) for deterministic touch-target testing.
func (ctl *Controller) StudioLaneHitBounds() map[string]ui.Rect {
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	src := ctl.studioInlineLaneHits
	if ctl.studioSheetOpenReq && len(ctl.studioSheetLaneHits) > 0 {
		src = ctl.studioSheetLaneHits
	}
	out := make(map[string]ui.Rect, len(src))
	for _, h := range src {
		out[h.Handoff.Key] = h.Bounds
	}
	return out
}

// TapStudioCanvasPoint hit-tests the most recently painted inline or full-screen
// 2.5D canvas at local coordinates (x, y) applying the 3 mobile touch guardrails:
//  1. Tapping a lane midpoint (>=44x44dp) toggles its single expanded Flight Pill.
//  2. First tap on a desk spotlights its causal chain & reveals the bottom CTA bar;
//     second tap on the same spotlighted desk navigates to Approval Focus or Room.
//  3. Tapping empty studio floor clears both spotlight and Flight Pill.
func (ctl *Controller) TapStudioCanvasPoint(x, y float32) bool {
	ctl.mu.Lock()
	var deskHits []studioHitRect
	var laneHits []studioLaneHit
	if ctl.studioSheetOpenReq && (len(ctl.studioSheetHits) > 0 || len(ctl.studioSheetLaneHits) > 0) {
		deskHits = append([]studioHitRect(nil), ctl.studioSheetHits...)
		laneHits = append([]studioLaneHit(nil), ctl.studioSheetLaneHits...)
	} else {
		deskHits = append([]studioHitRect(nil), ctl.studioInlineHits...)
		laneHits = append([]studioLaneHit(nil), ctl.studioInlineLaneHits...)
	}
	laneMode := ctl.studioLaneMode
	curSpot := ctl.studioSpotlightActorID
	curLane := ctl.studioSelectedLaneKey
	ctl.mu.Unlock()

	deskHit, hasDesk := hitTestStudioDesks(deskHits, x, y)
	laneHit, hasLane := hitTestStudioLanes(laneHits, x, y)

	// Disambiguate cleanly when a 44x44dp lane midpoint slightly brushes a desk bounding edge.
	if hasLane && hasDesk {
		laneDist := float32(math.Hypot(float64(x-laneHit.Mid.X), float64(y-laneHit.Mid.Y)))
		deskDist := float32(math.Hypot(float64(x-deskHit.Center.X), float64(y-deskHit.Center.Y)))
		if laneMode == StudioLaneModeXRayAll {
			if laneDist <= deskDist+6 {
				hasDesk = false
			} else {
				hasLane = false
			}
		} else if laneDist < deskDist {
			hasDesk = false
		} else {
			hasLane = false
		}
	}

	if hasLane {
		components.HapticLight()
		ctl.SelectStudioLane(laneHit.Handoff.Key)
		return true
	}
	if hasDesk {
		if curSpot == deskHit.Agent.ActorID {
			// Second tap on the same spotlighted desk -> navigate immediately!
			ctl.onStudioAgentTap(deskHit.Agent)
		} else {
			// First tap on a desk -> enter Spotlight mode & surface >=44dp bottom CTA bar.
			components.HapticLight()
			ctl.SetStudioSpotlight(deskHit.Agent.ActorID)
		}
		return true
	}

	// Empty floor tap clears spotlight and Flight Pill.
	if curSpot != "" || curLane != "" {
		ctl.mu.Lock()
		ctl.studioSpotlightActorID = ""
		ctl.studioSelectedLaneKey = ""
		ctl.mu.Unlock()
		ctl.store.Notify()
	}
	return false
}

func hitTestStudioLanes(hits []studioLaneHit, x, y float32) (studioLaneHit, bool) {
	bestIdx := -1
	bestDist := float32(math.MaxFloat32)
	for i := range hits {
		b := hits[i].Bounds
		if x >= b.X && x <= b.X+b.W && y >= b.Y && y <= b.Y+b.H {
			d := float32(math.Hypot(float64(x-hits[i].Mid.X), float64(y-hits[i].Mid.Y)))
			if d < bestDist {
				bestDist = d
				bestIdx = i
			}
		}
	}
	if bestIdx >= 0 {
		return hits[bestIdx], true
	}
	return studioLaneHit{}, false
}

func (ctl *Controller) refreshStudioSnapshotAsync() {
	ctl.launchBg(func(parent context.Context) {
		ctx, cancel := context.WithTimeout(parent, 8*time.Second)
		defer cancel()
		_ = ctl.store.RefreshStudioSnapshot(ctx)
	})
}

func (ctl *Controller) onStudioAgentTap(ag api.LiveStudioAgentEntry) {
	components.HapticLight()
	if ag.State == api.StudioAgentStateNeedsYou && strings.TrimSpace(ag.DecisionID) != "" {
		ctl.studioSheetOpen = false
		ctl.mu.Lock()
		ctl.studioSheetOpenReq = false
		ctl.studioSpotlightActorID = ""
		ctl.studioSelectedLaneKey = ""
		ctl.mu.Unlock()
		ctl.OpenApprovalFocus(ag.DecisionID, ag.RoomID)
		return
	}
	if roomID := strings.TrimSpace(ag.RoomID); roomID != "" && ctl.nav.OnOpenRoom != nil {
		ctl.studioSheetOpen = false
		ctl.mu.Lock()
		ctl.studioSheetOpenReq = false
		ctl.studioSpotlightActorID = ""
		ctl.studioSelectedLaneKey = ""
		ctl.mu.Unlock()
		ctl.nav.OnOpenRoom(roomID)
	}
}

func (ctl *Controller) openStudioLaneRoom(roomID string) {
	roomID = strings.TrimSpace(roomID)
	if roomID == "" || ctl.nav.OnOpenRoom == nil {
		return
	}
	components.HapticLight()
	ctl.studioSheetOpen = false
	ctl.mu.Lock()
	ctl.studioSheetOpenReq = false
	ctl.studioSelectedLaneKey = ""
	ctl.studioSpotlightActorID = ""
	ctl.mu.Unlock()
	ctl.nav.OnOpenRoom(roomID)
}

func hitTestStudioDesks(hits []studioHitRect, x, y float32) (studioHitRect, bool) {
	// Reverse order so front-row desks win over back-row desks on any overlap.
	for i := len(hits) - 1; i >= 0; i-- {
		b := hits[i].Bounds
		if x >= b.X && x <= b.X+b.W && y >= b.Y && y <= b.Y+b.H {
			return hits[i], true
		}
	}
	return studioHitRect{}, false
}

func (ctl *Controller) inlineStudioAnimatingLocked(snap state.Snapshot) bool {
	return ctl.segment == SegmentRuns &&
		ctl.effectiveStudioExpandedLocked(snap) &&
		!ctl.studioSheetOpenReq &&
		!ctl.timelapseSheetOpenReq &&
		!ctl.approvalFocusOpen &&
		!ctl.stopRunConfirmOpen &&
		!ctl.stopBgTaskConfirmOpen &&
		ctl.studioFixedTime.IsZero()
}

func (ctl *Controller) sheetStudioAnimatingLocked() bool {
	return ctl.studioSheetOpenReq &&
		!ctl.timelapseSheetOpenReq &&
		!ctl.approvalFocusOpen &&
		ctl.studioFixedTime.IsZero()
}

func (ctl *Controller) buildLiveStudioScene(snap state.Snapshot, now time.Time, reduceMotion, compact bool) studioStageScene {
	ctl.mu.Lock()
	if ctl.studioAnimOrigin.IsZero() {
		ctl.studioAnimOrigin = now
	}
	animSec := now.Sub(ctl.studioAnimOrigin).Seconds()
	if animSec < 0 {
		animSec = 0
	}
	fixedMode := !ctl.studioFixedTime.IsZero()
	if fixedMode {
		now = ctl.studioFixedTime
		animSec = 3.2
	}
	if ctl.studioDoneSince == nil {
		ctl.studioDoneSince = map[string]time.Time{}
	}
	doneSince := ctl.studioDoneSince
	laneMode := ctl.studioLaneMode
	userSpotlight := ctl.studioSpotlightActorID
	selectedLaneKey := ctl.studioSelectedLaneKey
	ctl.mu.Unlock()

	scene := studioStageScene{
		LaneMode:         laneMode,
		SpotlightActorID: userSpotlight,
		SelectedLaneKey:  selectedLaneKey,
		SkyMode:          skyModeDay,
		CameraScale:      1.0,
		ClockLabel:       now.UTC().Format("15:04"),
		AnimSec:          animSec,
		ReduceMotion:     reduceMotion,
		CompactInline:    compact,
	}
	if snap.StudioSnapshot == nil {
		return scene
	}
	st := snap.StudioSnapshot
	if st.StudioLighting == api.StudioLightingNightQuotaWait {
		scene.SkyMode = skyModeQuotaWait
		scene.QuotaWaitDim = 0.78
		scene.QuotaCountdown = formatQuotaCountdown(st.QuotaResetAt, now)
	}

	crew, overflow := selectStudioCrew(st.Agents, maxStudioDesks)
	scene.OverflowCount = overflow

	// Choose at most 1 spotlight desk (highest priority active agent).
	spotlightID := ""
	bestPri := 10
	for _, a := range crew {
		if pri := studioStatePriority(a); pri > bestPri {
			bestPri = pri
			spotlightID = a.ActorID
		}
	}

	ctl.mu.Lock()
	for _, a := range crew {
		if a.State == api.StudioAgentStateDone {
			if _, ok := doneSince[a.ActorID]; !ok {
				doneSince[a.ActorID] = now
			}
		} else {
			delete(doneSince, a.ActorID)
		}
	}
	ctl.mu.Unlock()

	desks := make([]studioStageDesk, len(crew))
	for i, a := range crew {
		lamp := float32(1.0)
		if a.State == api.StudioAgentStateIdle && !a.Compacting {
			lamp = 0.28
		}
		burstAge := float32(-1)
		if a.State == api.StudioAgentStateDone {
			if fixedMode {
				burstAge = 0.42
			} else {
				ctl.mu.Lock()
				started := doneSince[a.ActorID]
				ctl.mu.Unlock()
				if !started.IsZero() {
					age := float32(now.Sub(started).Seconds())
					if age >= 0 && age <= doneBurstDuration {
						burstAge = age
					}
				}
			}
		}
		desks[i] = studioStageDesk{
			Agent:        a,
			LampLevel:    lamp,
			Spotlight:    a.ActorID == spotlightID,
			DoneBurstAge: burstAge,
		}
	}
	scene.Desks = desks

	// Build Luminous Handoff Lanes 2.0: recent_handoff first, up to maxStudioLanes total,
	// with strictly <= maxStudioHandoffs (2) concurrent animated paper airplanes.
	crewByID := make(map[string]api.LiveStudioAgentEntry, len(crew))
	for _, a := range crew {
		crewByID[a.ActorID] = a
	}
	// Clear stale spotlight if agent left the visible stage.
	if scene.SpotlightActorID != "" {
		if _, ok := crewByID[scene.SpotlightActorID]; !ok {
			scene.SpotlightActorID = ""
		}
	}

	scene.Handoffs = buildLiveStudioHandoffs(st.HandoffEdges, crewByID, now, animSec, fixedMode, reduceMotion)
	if scene.SelectedLaneKey != "" {
		found := false
		for _, h := range scene.Handoffs {
			if h.Key == scene.SelectedLaneKey {
				found = true
				break
			}
		}
		if !found {
			scene.SelectedLaneKey = ""
		}
	}
	return scene
}

func buildStudioLaneKey(e api.LiveStudioHandoffEdge) string {
	return fmt.Sprintf("%s->%s:%s:%s", e.FromActorID, e.ToActorID, e.Kind, e.RoomID)
}

// SanitizeStudioLaneLabel strips control characters and redacts secret-like token
// patterns defensively before any lane summary is painted on the Flight Pill.
func SanitizeStudioLaneLabel(raw string, kind api.LiveStudioHandoffEdgeKind) string {
	cleaned := strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(raw, "\n", " "), "\r", " "))
	if cleaned == "" {
		if kind == api.LiveStudioHandoffEdgeKindProtocol {
			return i18n.T("studio.lanes.default_protocol")
		}
		return i18n.T("studio.lanes.default_recent")
	}
	lower := strings.ToLower(cleaned)
	for _, pat := range []string{"bearer ", "sk-", "ghp_", "gho_", "xoxb-", "api_key=", "token=", "password="} {
		if strings.Contains(lower, pat) {
			return i18n.T("studio.lanes.pill_redacted")
		}
	}
	return cleaned
}

func studioLaneHeat(occurredAt *time.Time, now time.Time, kind api.LiveStudioHandoffEdgeKind) float32 {
	if kind == api.LiveStudioHandoffEdgeKindProtocol {
		return 0.55
	}
	if occurredAt == nil || occurredAt.IsZero() {
		return 0.85
	}
	ageMin := now.Sub(*occurredAt).Minutes()
	if ageMin <= 0 {
		return 1.0
	}
	if ageMin >= 30 {
		return 0.40
	}
	return float32(1.0 - 0.60*(ageMin/30.0))
}

func formatStudioRelativeTime(occurredAt *time.Time, now time.Time) string {
	if occurredAt == nil || occurredAt.IsZero() {
		return ""
	}
	d := now.Sub(*occurredAt)
	if d < 10*time.Second {
		return i18n.T("studio.lanes.time_now")
	}
	if d < time.Minute {
		return i18n.Tf("studio.lanes.time_sec", map[string]any{"n": int(d.Seconds())})
	}
	if d < time.Hour {
		return i18n.Tf("studio.lanes.time_min", map[string]any{"n": int(d.Minutes())})
	}
	return i18n.Tf("studio.lanes.time_hour", map[string]any{"n": int(d.Hours())})
}

func buildLiveStudioHandoffs(
	rawEdges []api.LiveStudioHandoffEdge,
	crewByID map[string]api.LiveStudioAgentEntry,
	now time.Time,
	animSec float64,
	fixedMode, reduceMotion bool,
) []studioStageHandoff {
	var recent, proto []api.LiveStudioHandoffEdge
	for _, e := range rawEdges {
		if e.FromActorID == "" || e.ToActorID == "" || e.FromActorID == e.ToActorID {
			continue
		}
		if _, okF := crewByID[e.FromActorID]; !okF {
			continue
		}
		if _, okT := crewByID[e.ToActorID]; !okT {
			continue
		}
		if e.Kind == api.LiveStudioHandoffEdgeKindRecentHandoff {
			recent = append(recent, e)
		} else {
			proto = append(proto, e)
		}
	}
	ordered := append(recent, proto...)
	if len(ordered) > maxStudioLanes {
		ordered = ordered[:maxStudioLanes]
	}

	out := make([]studioStageHandoff, 0, len(ordered))
	seenKeys := make(map[string]int, len(ordered))
	animatedCount := 0
	for _, e := range ordered {
		fromAg := crewByID[e.FromActorID]
		toAg := crewByID[e.ToActorID]
		fromCol := studioActorLaneColor(fromAg)
		toCol := studioActorLaneColor(toAg)
		if fromCol == toCol {
			fromCol = liftStudioColor(avatars.ParseKey(fromAg.AvatarKey, fromAg.ActorID).Color)
			toCol = liftStudioColor(avatars.ParseKey(toAg.AvatarKey, toAg.ActorID).Color)
		}
		animate := false
		prog := float32(0.54)
		if e.Kind == api.LiveStudioHandoffEdgeKindRecentHandoff && animatedCount < maxStudioHandoffs {
			animate = true
			if !fixedMode && !reduceMotion {
				pVal := animSec*0.30 + float64(animatedCount)*0.47
				prog = float32(pVal - float64(int(pVal)))
			} else if animatedCount == 0 {
				prog = 0.58
			} else {
				prog = 0.34
			}
			animatedCount++
		}
		baseKey := buildStudioLaneKey(e)
		seenKeys[baseKey]++
		key := baseKey
		if seenKeys[baseKey] > 1 {
			key = fmt.Sprintf("%s#%d", baseKey, seenKeys[baseKey])
		}
		out = append(out, studioStageHandoff{
			Key:          key,
			FromActorID:  e.FromActorID,
			ToActorID:    e.ToActorID,
			FromName:     nonEmptyOr(strings.TrimSpace(fromAg.DisplayName), e.FromActorID),
			ToName:       nonEmptyOr(strings.TrimSpace(toAg.DisplayName), e.ToActorID),
			FromColor:    fromCol,
			ToColor:      toCol,
			RoomID:       strings.TrimSpace(e.RoomID),
			Label:        SanitizeStudioLaneLabel(e.Label, e.Kind),
			Kind:         e.Kind,
			RelativeTime: formatStudioRelativeTime(e.OccurredAt, now),
			Heat:         studioLaneHeat(e.OccurredAt, now, e.Kind),
			Progress:     prog,
			AnimatePlane: animate,
		})
	}
	assignBidirectionalCurveSigns(out)
	return out
}

func formatQuotaCountdown(resetAt *time.Time, now time.Time) string {
	if resetAt == nil || resetAt.IsZero() {
		return i18n.T("studio.quota_waiting_short")
	}
	rem := resetAt.Sub(now)
	if rem < 0 {
		rem = 0
	}
	mins := int(rem.Minutes())
	secs := int(rem.Seconds()) % 60
	return i18n.Tf("studio.quota_countdown", map[string]any{
		"time": fmt.Sprintf("%02d:%02d", mins, secs),
	})
}

// viewStudioInlineCard renders the collapsible 2.5D Miniature Studio Theater at
// the top of Live > Runs without adding any 5th segment tab.
func (ctl *Controller) viewStudioInlineCard(c *ui.Context, snap state.Snapshot) {
	t := c.Theme()
	ex := theme.Extra(t)
	m := layout.Of(c)

	var agents []api.LiveStudioAgentEntry
	activeCount := 0
	lighting := api.StudioLightingDay
	if snap.StudioSnapshot != nil {
		agents = snap.StudioSnapshot.Agents
		activeCount = snap.StudioSnapshot.ActiveAgentCount()
		lighting = snap.StudioSnapshot.StudioLighting
	}

	ctl.mu.Lock()
	expanded := ctl.effectiveStudioExpandedLocked(snap)
	ctl.mu.Unlock()

	if !expanded {
		ctl.viewStudioCollapsedStrip(c, activeCount, len(agents), lighting)
		return
	}

	// Expanded inline 2.5D Miniature Studio Theater card.
	card := ui.Column(c.Key("live_studio_inline_card")).FillWidth().
		Background(t.Surface).Radius(18).Padding(10, 12).Gap(8)
	components.ApplyCardElevation(card, t)
	card.Children(func() {
		// Compact header with >= 44pt controls (wraps gracefully on 320px narrow phones).
		title := i18n.T("studio.title")
		sub := i18n.Tf("studio.active_summary", map[string]any{
			"active": activeCount,
			"total":  len(agents),
		})
		if activeCount == 0 {
			sub = i18n.T("studio.collapsed_idle")
		} else if lighting == api.StudioLightingNightQuotaWait {
			sub = i18n.T("studio.lighting.night_quota_wait")
		}

		renderActions := func() {
			replayBtn := studioHeaderPillButton(c, "studio_inline_replay", i18n.T("studio.btn.replay_short"), i18n.T("studio.btn.replay_a11y"), true)
			if replayBtn.Clicked() {
				ctl.OpenStudioTimelapse()
			}
			fullBtn := studioHeaderPillButton(c, "studio_inline_expand", i18n.T("studio.btn.fullscreen_short"), i18n.T("studio.btn.fullscreen_a11y"), false)
			if fullBtn.Clicked() {
				ctl.OpenStudioFullScreen()
			}
			hideBtn := studioHeaderPillButton(c, "studio_inline_collapse", i18n.T("studio.btn.collapse_short"), i18n.T("studio.btn.collapse_a11y"), false)
			if hideBtn.Clicked() {
				ctl.SetStudioExpanded(false)
			}
		}

		if m.Width < 360 {
			ui.Column(c).FillWidth().Gap(4).Children(func() {
				ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
					ui.Box(c).Size(8, 8).Radius(4).Background(StudioStateAccent(api.StudioAgentStateWorking, false)).Shrink(0)
					ui.Text(c, title).FontSize(14).FontWeight(600).TextColor(t.Text).MaxLines(1)
					ui.Text(c, sub).FontSize(11.5).TextColor(t.TextMuted).Grow(1).Basis(0).MaxLines(1)
				})
				ui.Row(c).FillWidth().Wrap().Gap(6).Children(renderActions)
			})
		} else {
			ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
				ui.Column(c).Grow(1).Basis(0).Clip().Gap(1).Children(func() {
					ui.Row(c).AlignItems(ui.Center).Gap(6).Children(func() {
						dotCol := StudioStateAccent(api.StudioAgentStateWorking, false)
						if lighting == api.StudioLightingNightQuotaWait {
							dotCol = DefaultStudioPalette.StateWaitingQuota
						} else if activeCount == 0 {
							dotCol = ex.TextSubtle
						}
						ui.Box(c).Size(7.5, 7.5).Radius(3.75).Background(dotCol).Shrink(0)
						ui.Text(c, title).FontSize(14).FontWeight(600).TextColor(t.Text).MaxLines(1)
					})
					ui.Text(c, sub).FontSize(11.5).TextColor(t.TextMuted).MaxLines(1)
				})
				ui.Row(c).AlignItems(ui.Center).Gap(6).Shrink(0).Children(renderActions)
			})
		}

		// Deep Warm Cinema Frame (#1B1E28) wrapping the 2.5D miniature painter stage.
		stageH := float32(176)
		if m.Class == layout.ClassExpanded {
			stageH = 224
		}
		borderCol := DefaultStudioPalette.CinemaFrameBorderLight
		if t.Dark {
			borderCol = DefaultStudioPalette.CinemaFrameBorderDark
		}

		canvas := ui.Box(c.Key("studio_inline_canvas")).FillWidth().Height(stageH).
			Radius(16).Background(DefaultStudioPalette.CinemaFrameBg).
			Border(1, borderCol).
			Role(ui.RoleImage).Label(i18n.T("studio.canvas_a11y"))
		canvas.Draw(func(p *ui.Painter, r ui.Rect) {
			reduce := p.Preferences().ReduceMotion
			scene := ctl.buildLiveStudioScene(snap, p.Now(), reduce, m.Class != layout.ClassExpanded)
			res := paintStudioStage(p, r, scene)
			ctl.mu.Lock()
			ctl.studioInlineHits = res.Desks
			ctl.studioInlineLaneHits = res.Lanes
			animate := ctl.inlineStudioAnimatingLocked(snap)
			ctl.mu.Unlock()
			if !reduce && animate {
				p.AnimationFrameRate(24)
			}
		})
		if canvas.Clicked() {
			if px, py, ok := canvas.PointerPosition(); ok {
				ctl.TapStudioCanvasPoint(px, py)
			}
		}

		// Contextual >= 44dp Spotlight / Flight Pill CTA bar (per UI/UX mobile touch guardrails).
		ctl.renderStudioSelectionActionBar(c, "inline", snap)

		// Accessible >= 44pt agent pill chips + compact 3-state Lanes toggle (zero overflow).
		if len(agents) > 0 {
			crew, _ := selectStudioCrew(agents, maxStudioDesks)
			edgeCount := 0
			if snap.StudioSnapshot != nil {
				edgeCount = len(snap.StudioSnapshot.HandoffEdges)
			}
			chipLimit := 3
			if m.Width >= 560 {
				chipLimit = 6
			} else if m.Width < 430 && edgeCount > 0 {
				// Keep 2 crew chips + "+N" + compact Lanes toggle cleanly on ONE single balanced row at 390px.
				chipLimit = 2
			} else if m.Width < 350 {
				chipLimit = 2
			}
			shown := crew
			remaining := len(agents) - len(shown)
			if len(shown) > chipLimit {
				shown = shown[:chipLimit]
				remaining = len(agents) - len(shown)
			}
			ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
				for _, ag := range shown {
					ctl.renderStudioAgentChip(c, "inline_chip_"+ag.ActorID, ag)
				}
				if remaining > 0 {
					moreLbl := i18n.Tf("studio.more_crew", map[string]any{"count": remaining})
					moreBtn := studioHeaderPillButton(c, "studio_inline_more_crew", moreLbl, i18n.T("studio.btn.fullscreen_a11y"), false)
					if moreBtn.Clicked() {
						ctl.OpenStudioFullScreen()
					}
				}
				if edgeCount > 0 {
					ctl.renderStudioLaneTogglePill(c, "studio_inline_lane_toggle", edgeCount, true)
				}
			})
		}
	})
}

func (ctl *Controller) viewStudioCollapsedStrip(c *ui.Context, activeCount, totalCount int, lighting api.StudioLighting) {
	t := c.Theme()
	ex := theme.Extra(t)
	m := layout.Of(c)

	title := i18n.T("studio.title")
	statusText := i18n.T("studio.collapsed_idle")
	dotCol := ex.TextSubtle
	if activeCount > 0 {
		statusText = i18n.Tf("studio.active_summary", map[string]any{
			"active": activeCount,
			"total":  totalCount,
		})
		dotCol = StudioStateAccent(api.StudioAgentStateWorking, false)
		if lighting == api.StudioLightingNightQuotaWait {
			dotCol = DefaultStudioPalette.StateWaitingQuota
		}
	}

	strip := ui.Column(c.Key("live_studio_collapsed_strip")).FillWidth().
		Background(t.Surface).Radius(16).Padding(8, 12).Gap(6)
	components.ApplyCardElevation(strip, t)
	strip.Children(func() {
		renderControls := func() {
			replayBtn := studioHeaderPillButton(c, "studio_strip_replay", i18n.T("studio.btn.replay_short"), i18n.T("studio.btn.replay_a11y"), true)
			if replayBtn.Clicked() {
				ctl.OpenStudioTimelapse()
			}
			openBtn := studioHeaderPillButton(c, "studio_strip_expand", i18n.T("studio.btn.expand"), i18n.T("studio.btn.expand_a11y"), false)
			if openBtn.Clicked() {
				ctl.SetStudioExpanded(true)
			}
		}

		if m.Width < 360 {
			ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
				ui.Box(c).Size(8, 8).Radius(4).Background(dotCol).Shrink(0)
				ui.Text(c, title).FontSize(13.5).FontWeight(600).TextColor(t.Text).MaxLines(1)
				ui.Text(c, statusText).FontSize(12).TextColor(t.TextMuted).Grow(1).Basis(0).MaxLines(1)
			})
			ui.Row(c).FillWidth().Wrap().Gap(6).Children(renderControls)
		} else {
			ui.Row(c).FillWidth().MinHeight(theme.TouchTarget).AlignItems(ui.Center).Gap(8).Children(func() {
				ui.Box(c).Size(8, 8).Radius(4).Background(dotCol).Shrink(0)
				ui.Column(c).Grow(1).Basis(0).Clip().Gap(1).Children(func() {
					ui.Text(c, title).FontSize(13.5).FontWeight(600).TextColor(t.Text).MaxLines(1)
					ui.Text(c, statusText).FontSize(11.5).TextColor(t.TextMuted).MaxLines(1)
				})
				ui.Row(c).AlignItems(ui.Center).Gap(6).Shrink(0).Children(renderControls)
			})
		}
	})
}

func (ctl *Controller) renderStudioAgentChip(c *ui.Context, key string, ag api.LiveStudioAgentEntry) {
	t := c.Theme()
	ex := theme.Extra(t)
	accent := StudioStateAccent(ag.State, ag.Compacting)
	name := truncateStudioLabel(nonEmptyOr(strings.TrimSpace(ag.DisplayName), ag.ActorID), 10)
	stateLbl := studioStateLabel(ag.State, ag.Compacting)
	a11y := i18n.Tf("studio.agent_chip_a11y", map[string]any{
		"name":  ag.DisplayName,
		"state": stateLbl,
	})

	chipBg := ex.MutedBg
	if ag.State == api.StudioAgentStateNeedsYou {
		chipBg = ex.WarnTint
	}
	btn := ui.Row(c.Key(key)).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
		AlignItems(ui.Center).Justify(ui.Center).
		Role(ui.RoleButton).Label(a11y)
	if btn.Pressed() {
		chipBg = t.SurfacePressed
	}
	btn.Children(func() {
		pill := ui.Row(c).Height(34).Padding(0, 10).Radius(999).Background(chipBg).
			AlignItems(ui.Center).Gap(6)
		pill.Children(func() {
			ui.Box(c).Size(7.5, 7.5).Radius(3.75).Background(accent).Shrink(0)
			ui.Text(c, name).FontSize(12).FontWeight(600).TextColor(t.Text).MaxLines(1)
			if ag.State == api.StudioAgentStateNeedsYou {
				ui.Text(c, i18n.T("studio.chip.review_tag")).FontSize(11).FontWeight(600).TextColor(t.Warning).MaxLines(1)
			}
		})
	})
	if btn.Clicked() {
		ctl.onStudioAgentTap(ag)
	}
}

func studioHeaderPillButton(c *ui.Context, key, label, a11yLabel string, primary bool) ui.Element {
	t := c.Theme()
	ex := theme.Extra(t)
	bg := ex.MutedBg
	fg := t.Text
	if primary {
		if t.Dark {
			// Match V3 Swiss Matte Carbon active pill idiom (#F2F2F4 on #0B0B0C)
			// so selected toggles (16:9 / 9:16 / Redacted / X-Ray) are unmistakable in Dark mode.
			bg = ex.DockActivePill
			fg = ex.DockActiveText
		} else {
			bg = ex.BrandTint
			fg = ex.BrandText
		}
	}
	btn := ui.Row(c.Key(key)).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
		AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
		Role(ui.RoleButton).Label(a11yLabel)
	if btn.Pressed() {
		bg = t.SurfacePressed
		if primary && t.Dark {
			fg = t.Text
		}
	}
	btn.Children(func() {
		pill := ui.Row(c).Height(34).Padding(0, 10).Radius(999).Background(bg).
			AlignItems(ui.Center).Justify(ui.Center)
		if t.Dark && !primary {
			pill.Border(1, ex.SubtleBorder)
		}
		pill.Children(func() {
			ui.Text(c, label).FontSize(12).FontWeight(600).TextColor(fg).MaxLines(1)
		})
	})
	return btn
}

// viewStudioFullScreenSheet renders the expanded 2.5D Miniature Studio sheet
// (detents 0.85, 0.96) with larger interactive diorama and full crew roster.
func (ctl *Controller) viewStudioFullScreenSheet(c *ui.Context, snap state.Snapshot) {
	t := c.Theme()
	ex := theme.Extra(t)
	m := layout.Of(c)

	mobile.Sheet(c, &ctl.studioSheetOpen, mobile.SheetOptions{
		Detents: []float32{0.85, 0.96},
		Label:   i18n.T("studio.sheet_a11y"),
	}, func() {
		ctl.mu.Lock()
		ctl.studioSheetOpenReq = ctl.studioSheetOpen
		ctl.mu.Unlock()

		ui.Column(c).Fill().Padding(8, 14, 20, 14).Gap(10).Children(func() {
			// Sheet Header
			ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
				ui.Column(c).Grow(1).Basis(0).Clip().Gap(2).Children(func() {
					ui.Text(c, i18n.T("studio.title")).FontSize(17).FontWeight(700).TextColor(t.Text).MaxLines(1)
					lightingLbl := i18n.T("studio.lighting.day")
					if snap.StudioSnapshot != nil && snap.StudioSnapshot.StudioLighting == api.StudioLightingNightQuotaWait {
						lightingLbl = i18n.T("studio.lighting.night_quota_wait")
					}
					ui.Text(c, lightingLbl).FontSize(12).TextColor(t.TextMuted).MaxLines(1)
				})
				if studioHeaderPillButton(c, "studio_sheet_replay", i18n.T("studio.btn.replay_short"), i18n.T("studio.btn.replay_a11y"), true).Clicked() {
					ctl.studioSheetOpen = false
					ctl.mu.Lock()
					ctl.studioSheetOpenReq = false
					ctl.mu.Unlock()
					ctl.OpenStudioTimelapse()
				}
				if studioHeaderPillButton(c, "studio_sheet_close", i18n.T("common.close"), i18n.T("common.close"), false).Clicked() {
					ctl.studioSheetOpen = false
					ctl.mu.Lock()
					ctl.studioSheetOpenReq = false
					ctl.mu.Unlock()
				}
			})

			if snap.StudioErr != "" {
				components.StatusBanner(c, components.ToneDanger, snap.StudioErr, i18n.T("common.refresh"), func() {
					ctl.refreshStudioSnapshotAsync()
				})
			}

			ui.Scroll(c.Key("studio_sheet_scroll")).FillWidth().Grow(1).Basis(0).Children(func() {
				ui.Column(c).FillWidth().Gap(12).Padding(0, 0, 16, 0).Children(func() {
					stageH := float32(268)
					if m.Class == layout.ClassExpanded {
						stageH = 324
					}
					borderCol := DefaultStudioPalette.CinemaFrameBorderLight
					if t.Dark {
						borderCol = DefaultStudioPalette.CinemaFrameBorderDark
					}
					canvas := ui.Box(c.Key("studio_sheet_canvas")).FillWidth().Height(stageH).
						Radius(16).Background(DefaultStudioPalette.CinemaFrameBg).
						Border(1, borderCol).
						Role(ui.RoleImage).Label(i18n.T("studio.canvas_a11y"))
					canvas.Draw(func(p *ui.Painter, r ui.Rect) {
						reduce := p.Preferences().ReduceMotion
						scene := ctl.buildLiveStudioScene(snap, p.Now(), reduce, false)
						res := paintStudioStage(p, r, scene)
						ctl.mu.Lock()
						ctl.studioSheetHits = res.Desks
						ctl.studioSheetLaneHits = res.Lanes
						animate := ctl.sheetStudioAnimatingLocked()
						ctl.mu.Unlock()
						if !reduce && animate {
							p.AnimationFrameRate(24)
						}
					})
					if canvas.Clicked() {
						if px, py, ok := canvas.PointerPosition(); ok {
							ctl.TapStudioCanvasPoint(px, py)
						}
					}

					// 3-State Luminous Handoff Lanes toolbar (>= 44pt control)
					edgeCount := 0
					if snap.StudioSnapshot != nil {
						edgeCount = len(snap.StudioSnapshot.HandoffEdges)
					}
					ui.Row(c).FillWidth().AlignItems(ui.Center).Wrap().Gap(8).Children(func() {
						ctl.renderStudioLaneTogglePill(c, "studio_sheet_lane_toggle", edgeCount, false)
					})

					// Contextual >= 44dp Spotlight / Flight Pill CTA bar
					ctl.renderStudioSelectionActionBar(c, "sheet", snap)

					// Full Crew Roster (shows every agent, including overflow > 6)
					var agents []api.LiveStudioAgentEntry
					if snap.StudioSnapshot != nil {
						agents = snap.StudioSnapshot.Agents
					}
					components.SectionEyebrow(c, i18n.Tf("studio.crew_section", map[string]any{"count": len(agents)}), func() {
						if studioHeaderPillButton(c, "studio_sheet_refresh", i18n.T("common.refresh"), i18n.T("common.refresh"), false).Clicked() {
							ctl.refreshStudioSnapshotAsync()
						}
					})
					if len(agents) == 0 {
						components.EmptyState(c, theme.IconLive, i18n.T("studio.empty_title"), i18n.T("studio.empty_body"), i18n.T("common.refresh"), func() {
							ctl.refreshStudioSnapshotAsync()
						})
						return
					}
					for _, ag := range agents {
						ctl.renderStudioCrewRow(c, ag, t, ex)
					}
				})
			})
		})
	})
	if !ctl.studioSheetOpen {
		ctl.mu.Lock()
		ctl.studioSheetOpenReq = false
		ctl.mu.Unlock()
	}
}

func (ctl *Controller) renderStudioCrewRow(c *ui.Context, ag api.LiveStudioAgentEntry, t *ui.Theme, ex theme.ExtraTokens) {
	spec := avatars.ParseKey(ag.AvatarKey, ag.ActorID)
	accent := StudioStateAccent(ag.State, ag.Compacting)
	stateLbl := studioStateLabel(ag.State, ag.Compacting)
	a11y := i18n.Tf("studio.agent_chip_a11y", map[string]any{
		"name":  ag.DisplayName,
		"state": stateLbl,
	})

	row := ui.Row(c.Key("studio_crew_row_"+ag.ActorID)).FillWidth().MinHeight(56).
		Padding(10, 12).Gap(10).Radius(16).Background(t.Surface).AlignItems(ui.Center).
		Role(ui.RoleButton).Label(a11y)
	components.ApplyCardElevation(row, t)
	if row.Pressed() {
		row.Background(t.SurfacePressed)
	}
	row.Children(func() {
		// Real embedded animal avatar circle (zero single-letter squares)
		ui.Box(c).Size(38, 38).Radius(19).Shrink(0).Draw(func(p *ui.Painter, r ui.Rect) {
			p.Fill(r, spec.Color, 19)
			if bmp, err := avatars.Bitmap(spec.Figure); err == nil && bmp != nil {
				inner := ui.Rect{X: r.X + 1.5, Y: r.Y + 1.5, W: r.W - 3, H: r.H - 3}
				p.Clip(inner, inner.W*0.5, func() {
					p.Image(bmp, inner, ui.Cover)
				})
			}
			p.Stroke(r, accent, 19, 2)
		})

		ui.Column(c).Grow(1).Basis(0).Clip().Gap(2).Children(func() {
			ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
				ui.Text(c, nonEmptyOr(strings.TrimSpace(ag.DisplayName), ag.ActorID)).FontSize(14).FontWeight(600).TextColor(t.Text).MaxLines(1)
				if role := strings.TrimSpace(ag.Role); role != "" {
					ui.Text(c, role).FontSize(11.5).TextColor(ex.TextSubtle).Grow(1).Basis(0).MaxLines(1)
				}
			})
			sub := strings.TrimSpace(ag.ActivityLabel)
			if sub == "" {
				sub = stateLbl
			}
			ui.Text(c, sub).FontSize(12).TextColor(t.TextMuted).MaxLines(1)
		})

		tone := components.ToneInfo
		switch ag.State {
		case api.StudioAgentStateNeedsYou, api.StudioAgentStateWaitingQuota:
			tone = components.ToneWarning
		case api.StudioAgentStateError:
			tone = components.ToneDanger
		case api.StudioAgentStateDone:
			tone = components.ToneSuccess
		}
		components.StatusDotPill(c, stateLbl, tone)
	})
	if row.Clicked() {
		ctl.onStudioAgentTap(ag)
	}
}

func (ctl *Controller) renderStudioLaneTogglePill(c *ui.Context, key string, edgeCount int, compact bool) {
	mode := ctl.StudioLaneMode()
	var lbl string
	primary := mode == StudioLaneModeXRayAll
	if compact {
		switch mode {
		case StudioLaneModeXRayAll:
			lbl = i18n.T("studio.lanes.short_xray")
		case StudioLaneModeHidden:
			lbl = i18n.T("studio.lanes.short_hidden")
		default:
			lbl = i18n.T("studio.lanes.short_smart")
		}
	} else {
		switch mode {
		case StudioLaneModeXRayAll:
			lbl = i18n.Tf("studio.lanes.mode_xray", map[string]any{"count": edgeCount})
		case StudioLaneModeHidden:
			lbl = i18n.T("studio.lanes.mode_hidden")
		default:
			lbl = i18n.Tf("studio.lanes.mode_smart", map[string]any{"count": edgeCount})
		}
	}
	if studioHeaderPillButton(c, key, lbl, i18n.T("studio.lanes.toggle_a11y"), primary).Clicked() {
		ctl.CycleStudioLaneMode()
	}
}

func (ctl *Controller) renderStudioSelectionActionBar(c *ui.Context, scope string, snap state.Snapshot) {
	if snap.StudioSnapshot == nil {
		return
	}
	ctl.mu.Lock()
	spotID := ctl.studioSpotlightActorID
	laneKey := ctl.studioSelectedLaneKey
	fixedNow := ctl.studioFixedTime
	ctl.mu.Unlock()
	if spotID == "" && laneKey == "" {
		return
	}
	t := c.Theme()
	ex := theme.Extra(t)
	now := time.Now().UTC()
	if !fixedNow.IsZero() {
		now = fixedNow
	}
	crew, _ := selectStudioCrew(snap.StudioSnapshot.Agents, maxStudioDesks)
	crewByID := make(map[string]api.LiveStudioAgentEntry, len(crew))
	for _, a := range crew {
		crewByID[a.ActorID] = a
	}
	handoffs := buildLiveStudioHandoffs(snap.StudioSnapshot.HandoffEdges, crewByID, now, 0, true, true)

	if spotID != "" {
		ag, ok := crewByID[spotID]
		if !ok {
			return
		}
		linkCount := 0
		for _, h := range handoffs {
			if h.FromActorID == spotID || h.ToActorID == spotID {
				linkCount++
			}
		}
		name := nonEmptyOr(strings.TrimSpace(ag.DisplayName), ag.ActorID)
		summary := i18n.Tf("studio.spotlight.no_links", map[string]any{"name": name})
		if linkCount > 0 {
			summary = i18n.Tf("studio.spotlight.links_count", map[string]any{"name": name, "count": linkCount})
		}
		ctaLabel := i18n.T("studio.spotlight.open_room")
		if ag.State == api.StudioAgentStateNeedsYou && strings.TrimSpace(ag.DecisionID) != "" {
			ctaLabel = i18n.T("studio.spotlight.review_approval")
		}
		ui.Row(c.Key("studio_spot_bar_"+scope)).FillWidth().MinHeight(theme.TouchTarget).
			Padding(4, 10).Radius(14).Background(ex.MutedBg).AlignItems(ui.Center).Gap(8).Children(func() {
			ui.Box(c).Size(8, 8).Radius(4).Background(StudioStateAccent(ag.State, ag.Compacting)).Shrink(0)
			ui.Text(c, summary).FontSize(12.5).FontWeight(600).TextColor(t.Text).Grow(1).Basis(0).MaxLines(1)
			if studioHeaderPillButton(c, "studio_spot_cta_"+scope, ctaLabel, ctaLabel, true).Clicked() {
				ctl.onStudioAgentTap(ag)
			}
			clearLbl := i18n.T("studio.spotlight.clear")
			if studioHeaderPillButton(c, "studio_spot_clear_"+scope, clearLbl, clearLbl, false).Clicked() {
				ctl.SetStudioSpotlight("")
			}
		})
		return
	}

	if laneKey != "" {
		var found *studioStageHandoff
		for i := range handoffs {
			if handoffs[i].Key == laneKey {
				found = &handoffs[i]
				break
			}
		}
		if found == nil {
			return
		}
		title := truncateStudioLabel(found.FromName, 8) + " → " + truncateStudioLabel(found.ToName, 8)
		ui.Row(c.Key("studio_lane_bar_"+scope)).FillWidth().MinHeight(theme.TouchTarget).
			Padding(4, 10).Radius(14).Background(ex.MutedBg).AlignItems(ui.Center).Gap(8).Children(func() {
			ui.Box(c).Size(7, 7).Radius(3.5).Background(found.FromColor).Shrink(0)
			ui.Box(c).Size(7, 7).Radius(3.5).Background(found.ToColor).Shrink(0)
			ui.Column(c).Grow(1).Basis(0).Clip().Gap(1).Children(func() {
				ui.Text(c, title).FontSize(12).FontWeight(600).TextColor(t.Text).MaxLines(1)
				ui.Text(c, found.Label).FontSize(11).TextColor(t.TextMuted).MaxLines(1)
			})
			if found.RoomID != "" {
				openLbl := i18n.T("studio.lanes.flight_open_room")
				if studioHeaderPillButton(c, "studio_lane_open_"+scope, openLbl, openLbl, true).Clicked() {
					ctl.openStudioLaneRoom(found.RoomID)
				}
			}
			closeLbl := i18n.T("common.close")
			if studioHeaderPillButton(c, "studio_lane_close_"+scope, closeLbl, closeLbl, false).Clicked() {
				ctl.SelectStudioLane("")
			}
		})
	}
}
