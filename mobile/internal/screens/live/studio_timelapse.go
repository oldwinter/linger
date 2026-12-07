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

const (
	timelapseDurationSec = 10.0
	timelapseAct1End     = float32(0.20) // Act 1: 0.00 - 0.20 (0.0s - 2.0s)
	timelapseAct2End     = float32(0.72) // Act 2: 0.20 - 0.72 (2.0s - 7.2s)
	// Act 3: 0.72 - 1.00 (7.2s - 10.0s)
	timelapseReduceMotionKey = float32(0.94)
)

// OpenStudioTimelapse opens the native 30fps 10-second Overnight Timelapse
// cinema sheet and fetches redacted (default ON) overnight events.
func (ctl *Controller) OpenStudioTimelapse() {
	ctl.mu.Lock()
	ctl.timelapseSheetOpenReq = true
	ctl.timelapsePlaying = true
	ctl.timelapseProgress = 0
	ctl.timelapseLastTick = time.Time{}
	ctl.timelapseUnredacted = false // Security Red Line #2: always open redacted by default
	ctl.mu.Unlock()
	ctl.store.EnqueueUI(func() {
		ctl.timelapseSheetOpen = true
		ctl.timelapseUnredactConfirmOpen = false
	})
	ctl.store.Notify()
	ctl.refreshStudioTimelapseAsync(false)
}

// CloseStudioTimelapse closes the Overnight Timelapse cinema sheet.
func (ctl *Controller) CloseStudioTimelapse() {
	ctl.mu.Lock()
	ctl.timelapseSheetOpenReq = false
	ctl.timelapsePlaying = false
	ctl.mu.Unlock()
	ctl.store.EnqueueUI(func() {
		ctl.timelapseSheetOpen = false
		ctl.timelapseUnredactConfirmOpen = false
	})
	ctl.store.Notify()
}

// IsTimelapseOpen reports whether the Overnight Timelapse sheet is open.
func (ctl *Controller) IsTimelapseOpen() bool {
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	return ctl.timelapseSheetOpenReq
}

// IsTimelapseRedacted reports whether timelapse presentation is currently redacted (default true).
func (ctl *Controller) IsTimelapseRedacted() bool {
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	return !ctl.timelapseUnredacted
}

// SetTimelapseFixedProgress pins timelapse playback at progress in [0.0, 1.0] for
// deterministic Golden PNGs and preview renders. Pass < 0 to unpin.
func (ctl *Controller) SetTimelapseFixedProgress(progress float32) {
	ctl.mu.Lock()
	ctl.timelapseFixedSet = progress >= 0
	if progress >= 0 {
		if progress > 1 {
			progress = 1
		}
		ctl.timelapseFixedProgress = progress
		ctl.timelapseProgress = progress
	}
	ctl.mu.Unlock()
}

// SetTimelapseAspect selects the cinema frame preview aspect ratio ("16:9" or "9:16").
func (ctl *Controller) SetTimelapseAspect(aspect string) {
	norm := "16:9"
	if strings.TrimSpace(aspect) == "9:16" {
		norm = "9:16"
	}
	ctl.mu.Lock()
	ctl.timelapseAspect = norm
	ctl.mu.Unlock()
	ctl.store.Notify()
}

func (ctl *Controller) refreshStudioTimelapseAsync(unredact bool) {
	ctl.launchBg(func(parent context.Context) {
		ctx, cancel := context.WithTimeout(parent, 10*time.Second)
		defer cancel()
		_ = ctl.store.RefreshStudioTimelapse(ctx, unredact)
	})
}

// buildSampleOvernightTimelapse returns a localized, zero-exclamation-mark
// showcase timeline used when the host has 0 overnight events or returns HTTP 404.
func buildSampleOvernightTimelapse() api.LiveStudioTimelapseResponse {
	start := time.Date(2026, 12, 5, 23, 0, 0, 0, time.UTC)
	end := time.Date(2026, 12, 6, 6, 30, 0, 0, time.UTC)
	savings := 4.85
	return api.LiveStudioTimelapseResponse{
		WindowStart: start,
		WindowEnd:   end,
		Redacted:    true,
		Summary: api.LiveStudioTimelapseSummary{
			ActiveDurationSec:  19440,
			CompletedWorkItems: 7,
			MergedPRs:          3,
			LookAroundSweeps:   5,
			QuotaWaits:         1,
			LocalSavingsUSD:    &savings,
		},
		Events: []api.LiveStudioTimelapseEvent{
			{
				ID:            "sample_1",
				OccurredAt:    start.Add(20 * time.Minute),
				ActorID:       "sample_fox",
				DisplayName:   i18n.T("studio.sample.actor_scout"),
				AvatarKey:     "figure:fox:356B70",
				EventKind:     api.LiveStudioTimelapseEventKindWorking,
				Label:         i18n.T("studio.sample.ev_working"),
				RedactedLabel: i18n.T("studio.sample.ev_working"),
			},
			{
				ID:            "sample_2",
				OccurredAt:    start.Add(55 * time.Minute),
				ActorID:       "sample_axolotl",
				DisplayName:   i18n.T("studio.sample.actor_loom"),
				AvatarKey:     "figure:axolotl:4B6188",
				EventKind:     api.LiveStudioTimelapseEventKindLookAround,
				Label:         i18n.T("studio.sample.ev_look_around"),
				RedactedLabel: i18n.T("studio.sample.ev_look_around"),
			},
			{
				ID:            "sample_3",
				OccurredAt:    start.Add(95 * time.Minute),
				ActorID:       "sample_fox",
				DisplayName:   i18n.T("studio.sample.actor_scout"),
				AvatarKey:     "figure:fox:356B70",
				EventKind:     api.LiveStudioTimelapseEventKindHandoff,
				Label:         i18n.T("studio.sample.ev_handoff"),
				RedactedLabel: i18n.T("studio.sample.ev_handoff"),
				TargetActorID: "sample_panther",
			},
			{
				ID:            "sample_4",
				OccurredAt:    start.Add(145 * time.Minute),
				ActorID:       "sample_crab",
				DisplayName:   i18n.T("studio.sample.actor_pip"),
				AvatarKey:     "figure:hermit_crab:BA8C3E",
				EventKind:     api.LiveStudioTimelapseEventKindCompacting,
				Label:         i18n.T("studio.sample.ev_compacting"),
				RedactedLabel: i18n.T("studio.sample.ev_compacting"),
			},
			{
				ID:            "sample_5",
				OccurredAt:    start.Add(210 * time.Minute),
				ActorID:       "sample_narwhal",
				DisplayName:   i18n.T("studio.sample.actor_flint"),
				AvatarKey:     "figure:narwhal:317277",
				EventKind:     api.LiveStudioTimelapseEventKindError,
				Label:         i18n.T("studio.sample.ev_error"),
				RedactedLabel: i18n.T("studio.sample.ev_error"),
			},
			{
				ID:            "sample_6",
				OccurredAt:    start.Add(270 * time.Minute),
				ActorID:       "sample_panther",
				DisplayName:   i18n.T("studio.sample.actor_builder"),
				AvatarKey:     "figure:panther:3B6969",
				EventKind:     api.LiveStudioTimelapseEventKindNeedsYou,
				Label:         i18n.T("studio.sample.ev_needs_you"),
				RedactedLabel: i18n.T("studio.sample.ev_needs_you"),
			},
			{
				ID:            "sample_7",
				OccurredAt:    start.Add(340 * time.Minute),
				ActorID:       "sample_axolotl",
				DisplayName:   i18n.T("studio.sample.actor_loom"),
				AvatarKey:     "figure:axolotl:4B6188",
				EventKind:     api.LiveStudioTimelapseEventKindHandoff,
				Label:         i18n.T("studio.sample.ev_handoff_two"),
				RedactedLabel: i18n.T("studio.sample.ev_handoff_two"),
				TargetActorID: "sample_frog",
			},
			{
				ID:            "sample_8",
				OccurredAt:    start.Add(415 * time.Minute),
				ActorID:       "sample_frog",
				DisplayName:   i18n.T("studio.sample.actor_moss"),
				AvatarKey:     "figure:frog:4A644E",
				EventKind:     api.LiveStudioTimelapseEventKindDone,
				Label:         i18n.T("studio.sample.ev_done"),
				RedactedLabel: i18n.T("studio.sample.ev_done"),
			},
		},
	}
}

func resolveTimelapseSource(snap state.Snapshot) (api.LiveStudioTimelapseResponse, bool) {
	if snap.StudioTimelapse != nil && len(snap.StudioTimelapse.Events) > 0 && !snap.StudioTimelapseUnavailable {
		return *snap.StudioTimelapse, false
	}
	return buildSampleOvernightTimelapse(), true
}

func smoothstep01(t float32) float32 {
	if t <= 0 {
		return 0
	}
	if t >= 1 {
		return 1
	}
	return t * t * (3 - 2*t)
}

func eventKindToStudioState(k api.LiveStudioTimelapseEventKind) (api.StudioAgentState, bool) {
	switch k {
	case api.LiveStudioTimelapseEventKindWorking, api.LiveStudioTimelapseEventKindHandoff:
		return api.StudioAgentStateWorking, false
	case api.LiveStudioTimelapseEventKindLookAround:
		return api.StudioAgentStateLookAround, false
	case api.LiveStudioTimelapseEventKindNeedsYou:
		return api.StudioAgentStateNeedsYou, false
	case api.LiveStudioTimelapseEventKindError:
		return api.StudioAgentStateError, false
	case api.LiveStudioTimelapseEventKindCompacting:
		return api.StudioAgentStateWorking, true
	case api.LiveStudioTimelapseEventKindWaitingQuota:
		return api.StudioAgentStateWaitingQuota, false
	case api.LiveStudioTimelapseEventKindDone:
		return api.StudioAgentStateDone, false
	default:
		return api.StudioAgentStateWorking, false
	}
}

func timelapseEventCaption(ev api.LiveStudioTimelapseEvent, redacted bool) string {
	if redacted {
		if s := strings.TrimSpace(ev.RedactedLabel); s != "" {
			return s
		}
	}
	if s := strings.TrimSpace(ev.Label); s != "" {
		return s
	}
	return strings.TrimSpace(ev.RedactedLabel)
}

// buildTimelapseMorningStats constructs the Act 3 morning report stat tiles.
// Strictly omits Local Savings whenever LocalSavingsUSD is nil or <= 0 (zero "$0.00").
func buildTimelapseMorningStats(sum api.LiveStudioTimelapseSummary) []studioMorningStat {
	stats := []studioMorningStat{
		{
			Label: i18n.T("studio.timelapse.stat_active"),
			Value: i18n.FormatElapsed(int64(sum.ActiveDurationSec)),
			Tone:  "accent",
		},
		{
			Label: i18n.T("studio.timelapse.stat_completed"),
			Value: fmt.Sprintf("%d", sum.CompletedWorkItems),
			Tone:  "success",
		},
		{
			Label: i18n.T("studio.timelapse.stat_merged"),
			Value: fmt.Sprintf("%d", sum.MergedPRs),
			Tone:  "default",
		},
		{
			Label: i18n.T("studio.timelapse.stat_sweeps"),
			Value: fmt.Sprintf("%d", sum.LookAroundSweeps),
			Tone:  "default",
		},
		{
			Label: i18n.T("studio.timelapse.stat_quota"),
			Value: fmt.Sprintf("%d", sum.QuotaWaits),
			Tone:  "default",
		},
	}
	if sum.LocalSavingsUSD != nil && *sum.LocalSavingsUSD > 0 {
		stats = append(stats, studioMorningStat{
			Label: i18n.T("studio.timelapse.stat_savings"),
			Value: fmt.Sprintf("$%.2f", *sum.LocalSavingsUSD),
			Tone:  "success",
		})
	}
	return stats
}

// buildTimelapseStageScene reconstructs the full concurrent multi-desk studio
// state at normalized progress u in [0, 1] following the locked 3-Act timeline:
//
//	Act 1 (0.00-0.20): staggered desk lamps + subtle camera push-in
//	Act 2 (0.20-0.72): 1 spotlight + 2-3 ambient desks + 1-line story caption
//	Act 3 (0.72-1.00): 32-deg golden dawn sunbeams + dust motes + Morning Report card.
func buildTimelapseStageScene(
	tl api.LiveStudioTimelapseResponse,
	liveSnap *api.LiveStudioSnapshotResponse,
	u float32,
	redacted, isSample, reduceMotion bool,
) studioStageScene {
	if reduceMotion {
		u = timelapseReduceMotionKey
	}
	if u < 0 {
		u = 0
	}
	if u > 1 {
		u = 1
	}

	// Collect all unique actors participating across timelapse events (+ live snapshot fallback for metadata).
	liveMeta := map[string]api.LiveStudioAgentEntry{}
	if liveSnap != nil {
		for _, a := range liveSnap.Agents {
			liveMeta[a.ActorID] = a
		}
	}

	var crewAll []api.LiveStudioAgentEntry
	seen := map[string]int{}
	addActor := func(id, name, avatarKey string) {
		id = strings.TrimSpace(id)
		if id == "" {
			return
		}
		if idx, ok := seen[id]; ok {
			if crewAll[idx].DisplayName == "" && name != "" {
				crewAll[idx].DisplayName = name
			}
			if crewAll[idx].AvatarKey == "" && avatarKey != "" {
				crewAll[idx].AvatarKey = avatarKey
			}
			return
		}
		meta := liveMeta[id]
		if name == "" {
			name = nonEmptyOr(meta.DisplayName, id)
		}
		if avatarKey == "" {
			avatarKey = meta.AvatarKey
		}
		seen[id] = len(crewAll)
		crewAll = append(crewAll, api.LiveStudioAgentEntry{
			ActorID:     id,
			DisplayName: name,
			AvatarKey:   avatarKey,
			Role:        meta.Role,
			State:       api.StudioAgentStateWorking,
		})
	}

	for _, ev := range tl.Events {
		addActor(ev.ActorID, ev.DisplayName, ev.AvatarKey)
		if ev.TargetActorID != "" {
			addActor(ev.TargetActorID, "", "")
		}
	}
	// If events had <3 actors, invite idle/live snapshot crew so the studio never looks barren.
	if liveSnap != nil {
		for _, a := range liveSnap.Agents {
			if len(crewAll) >= maxStudioDesks {
				break
			}
			addActor(a.ActorID, a.DisplayName, a.AvatarKey)
		}
	}

	pickedCrew, overflow := selectStudioCrew(crewAll, maxStudioDesks)

	// Normalize event timestamps onto Act 2 [0.22 .. 0.70] for smooth concurrent playback.
	type timedEvent struct {
		u  float32
		ev api.LiveStudioTimelapseEvent
	}
	evCount := len(tl.Events)
	timeline := make([]timedEvent, evCount)
	for i, ev := range tl.Events {
		evU := float32(0.24)
		if evCount > 1 {
			evU = 0.22 + (float32(i)/float32(evCount-1))*0.48
		}
		timeline[i] = timedEvent{u: evU, ev: ev}
	}

	// Reconstruct concurrent per-actor desk state at progress u.
	deskState := make(map[string]api.StudioAgentState, len(pickedCrew))
	deskCompact := make(map[string]bool, len(pickedCrew))
	deskErrStreak := make(map[string]int, len(pickedCrew))
	deskDoneAge := make(map[string]float32, len(pickedCrew))
	for _, a := range pickedCrew {
		deskState[a.ActorID] = api.StudioAgentStateIdle
		deskDoneAge[a.ActorID] = -1
	}

	// Pre-seed ambient desks in Act 2+ so multiple desks hustle concurrently ("1 Spotlight + 2-3 Ambient").
	if u >= timelapseAct1End {
		for i, a := range pickedCrew {
			if i%3 == 1 {
				deskState[a.ActorID] = api.StudioAgentStateLookAround
			} else {
				deskState[a.ActorID] = api.StudioAgentStateWorking
			}
		}
	}

	spotlightID := ""
	caption := ""
	quotaWaitActive := false
	var handoffs []studioStageHandoff

	actorByID := make(map[string]api.LiveStudioAgentEntry, len(pickedCrew))
	for _, a := range pickedCrew {
		actorByID[a.ActorID] = a
	}

	for _, te := range timeline {
		if te.u > u {
			break
		}
		st, comp := eventKindToStudioState(te.ev.EventKind)
		deskState[te.ev.ActorID] = st
		deskCompact[te.ev.ActorID] = comp
		if te.ev.EventKind == api.LiveStudioTimelapseEventKindError {
			// Escalate smoke puffs cleanly during overnight error beat.
			deskErrStreak[te.ev.ActorID] = 3
		} else if te.ev.EventKind != api.LiveStudioTimelapseEventKindHandoff {
			deskErrStreak[te.ev.ActorID] = 0
		}
		if te.ev.EventKind == api.LiveStudioTimelapseEventKindDone {
			deskDoneAge[te.ev.ActorID] = (u - te.u) * float32(timelapseDurationSec)
		}
		if te.ev.EventKind == api.LiveStudioTimelapseEventKindWaitingQuota && (u-te.u) < 0.08 {
			quotaWaitActive = true
		}
		if te.ev.EventKind == api.LiveStudioTimelapseEventKindHandoff && te.ev.TargetActorID != "" {
			age := u - te.u
			const handoffSpan = float32(0.22)
			if age >= 0 && age <= handoffSpan {
				fromAg := actorByID[te.ev.ActorID]
				fromAg.State = deskState[te.ev.ActorID]
				fromAg.Compacting = deskCompact[te.ev.ActorID]
				if fromAg.ActorID == "" {
					fromAg.ActorID = te.ev.ActorID
					fromAg.AvatarKey = te.ev.AvatarKey
				}
				toAg := actorByID[te.ev.TargetActorID]
				toAg.State = deskState[te.ev.TargetActorID]
				toAg.Compacting = deskCompact[te.ev.TargetActorID]
				if toAg.ActorID == "" {
					toAg.ActorID = te.ev.TargetActorID
				}
				fromCol := studioActorLaneColor(fromAg)
				toCol := studioActorLaneColor(toAg)
				if fromCol == toCol {
					fromCol = liftStudioColor(avatars.ParseKey(fromAg.AvatarKey, fromAg.ActorID).Color)
					toCol = DefaultStudioPalette.StateNeedsYou
				}
				handoffs = append(handoffs, studioStageHandoff{
					Key:          fmt.Sprintf("tl:%s:%s->%s", te.ev.ID, te.ev.ActorID, te.ev.TargetActorID),
					FromActorID:  te.ev.ActorID,
					ToActorID:    te.ev.TargetActorID,
					FromName:     nonEmptyOr(strings.TrimSpace(fromAg.DisplayName), te.ev.DisplayName),
					ToName:       nonEmptyOr(strings.TrimSpace(toAg.DisplayName), te.ev.TargetActorID),
					FromColor:    fromCol,
					ToColor:      toCol,
					Label:        timelapseEventCaption(te.ev, redacted),
					Kind:         api.LiveStudioHandoffEdgeKindRecentHandoff,
					Heat:         1.0 - 0.25*(age/handoffSpan),
					Progress:     age / handoffSpan,
					AnimatePlane: true,
				})
			}
		}
		spotlightID = te.ev.ActorID
		caption = timelapseEventCaption(te.ev, redacted)
	}
	// Strictly cap concurrent paper-airplane arcs at maxStudioHandoffs (2).
	if len(handoffs) > maxStudioHandoffs {
		handoffs = handoffs[len(handoffs)-maxStudioHandoffs:]
	}
	assignBidirectionalCurveSigns(handoffs)

	// Compute 3-Act lighting, camera push-in, wall clock (23:00 -> 06:30), dawn sunbeams, & Morning Card.
	// Hold exact 23:00 during Act 1 (lamps clicking on) and land on exact 06:30 by u = 0.90 in Act 3.
	clockU := float64(u-timelapseAct1End) / 0.70
	if clockU < 0 {
		clockU = 0
	}
	if clockU > 1.0 {
		clockU = 1.0
	}
	clockMin := int(math.Round(clockU * 450.0)) // 7h30m = 450 minutes (23:00 -> 06:30)
	hh := (23 + clockMin/60) % 24
	mm := clockMin % 60
	clockStr := fmt.Sprintf("%02d:%02d", hh, mm)

	scene := studioStageScene{
		OverflowCount: overflow,
		Handoffs:      handoffs,
		LaneMode:      StudioLaneModeSmartActive,
		ClockLabel:    clockStr,
		AnimSec:       float64(u) * timelapseDurationSec,
		ReduceMotion:  reduceMotion,
	}
	if isSample {
		scene.BadgeText = i18n.T("studio.timelapse.sample_badge")
	}

	switch {
	case u < timelapseAct1End:
		// Act 1 (0.00 - 0.20): Deep starry indigo + staggered desk lamp turn-on + subtle camera push-in
		actU := u / timelapseAct1End
		scene.SkyMode = skyModeNight
		scene.SkyBlend = actU
		scene.CameraScale = 1.0 + 0.055*smoothstep01(actU)
		scene.CaptionText = i18n.T("studio.timelapse.act1_caption")
		for i, a := range pickedCrew {
			thresh := 0.12 + float32(i)*0.13
			lamp := smoothstep01((actU - thresh) / 0.22)
			ag := a
			if lamp > 0.55 {
				ag.State = api.StudioAgentStateWorking
			} else {
				ag.State = api.StudioAgentStateIdle
			}
			scene.Desks = append(scene.Desks, studioStageDesk{
				Agent:        ag,
				LampLevel:    lamp,
				Spotlight:    i == 0 && lamp > 0.6,
				DoneBurstAge: -1,
			})
		}

	case u < timelapseAct2End:
		// Act 2 (0.20 - 0.72): Concurrent multi-desk overnight hustle + 1 spotlight + 2-3 ambient
		actU := (u - timelapseAct1End) / (timelapseAct2End - timelapseAct1End)
		scene.SkyMode = skyModePreDawn
		scene.SkyBlend = actU
		scene.CameraScale = 1.055 - 0.015*actU
		if quotaWaitActive {
			scene.SkyMode = skyModeQuotaWait
			scene.QuotaWaitDim = 0.72
			scene.QuotaCountdown = i18n.T("studio.quota_waiting_short")
		}
		scene.CaptionText = caption
		for _, a := range pickedCrew {
			ag := a
			ag.State = deskState[a.ActorID]
			ag.Compacting = deskCompact[a.ActorID]
			ag.ErrorStreak = deskErrStreak[a.ActorID]
			lamp := float32(1.0)
			if ag.State == api.StudioAgentStateIdle && !ag.Compacting {
				lamp = 0.35
			}
			scene.Desks = append(scene.Desks, studioStageDesk{
				Agent:        ag,
				LampLevel:    lamp,
				Spotlight:    a.ActorID == spotlightID,
				DoneBurstAge: deskDoneAge[a.ActorID],
			})
		}

	default:
		// Act 3 (0.72 - 1.00): 32-deg volumetric golden dawn sunbeams + dust motes + Morning Report Card
		actU := (u - timelapseAct2End) / (1.0 - timelapseAct2End)
		scene.SkyMode = skyModeDawn
		scene.SkyBlend = smoothstep01(actU)
		scene.DawnIntensity = smoothstep01(actU * 1.35)
		scene.CameraScale = 1.04 - 0.03*smoothstep01(actU)
		for i, a := range pickedCrew {
			ag := a
			ag.State = deskState[a.ActorID]
			if ag.State == api.StudioAgentStateError || ag.State == api.StudioAgentStateWaitingQuota {
				ag.State = api.StudioAgentStateDone
			}
			ag.Compacting = false
			ag.ErrorStreak = 0
			burstAge := deskDoneAge[a.ActorID]
			if burstAge < 0 && ag.State == api.StudioAgentStateDone {
				burstAge = actU * 1.6
			}
			scene.Desks = append(scene.Desks, studioStageDesk{
				Agent:        ag,
				LampLevel:    0.55 - 0.25*actU,
				Spotlight:    i == len(pickedCrew)-1,
				DoneBurstAge: burstAge,
			})
		}

		slide := (actU - 0.08) / 0.30
		if reduceMotion {
			slide = 1.0
		}
		if slide > 0 {
			if slide > 1 {
				slide = 1
			}
			subtitle := i18n.T("studio.timelapse.morning_subtitle")
			if isSample {
				subtitle = i18n.T("studio.timelapse.sample_subtitle")
			}
			scene.MorningCard = &studioMorningCardData{
				Title:         i18n.T("studio.timelapse.morning_title"),
				Subtitle:      subtitle,
				Stats:         buildTimelapseMorningStats(tl.Summary),
				SlideProgress: slide,
				UseWarmWhite:  false, // Frosted Dark Card (#181B26, 15.8:1 primary) matches dark cinema frame cleanly
			}
		}
	}

	return scene
}

// viewStudioTimelapseSheet renders the native 30fps 10-second Overnight Timelapse
// bottom sheet (detents 0.88, 0.96) plus the explicit Unredact confirmation sheet.
func (ctl *Controller) viewStudioTimelapseSheet(c *ui.Context, snap state.Snapshot) {
	t := c.Theme()
	ex := theme.Extra(t)
	m := layout.Of(c)

	mobile.Sheet(c, &ctl.timelapseSheetOpen, mobile.SheetOptions{
		Detents: []float32{0.88, 0.96},
		Label:   i18n.T("studio.timelapse.sheet_a11y"),
	}, func() {
		ctl.mu.Lock()
		ctl.timelapseSheetOpenReq = ctl.timelapseSheetOpen
		playing := ctl.timelapsePlaying
		progress := ctl.timelapseProgress
		fixedSet := ctl.timelapseFixedSet
		fixedProg := ctl.timelapseFixedProgress
		unredacted := ctl.timelapseUnredacted
		aspect := ctl.timelapseAspect
		if aspect == "" {
			aspect = "16:9"
		}
		ctl.mu.Unlock()

		tl, isSample := resolveTimelapseSource(snap)
		redacted := !unredacted

		ui.Column(c).Fill().Padding(8, 14, 18, 14).Gap(10).Children(func() {
			// Top header: title + 16:9 / 9:16 frame switcher + close
			ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
				ui.Column(c).Grow(1).Basis(0).Clip().Gap(1).Children(func() {
					ui.Text(c, i18n.T("studio.timelapse.title")).FontSize(17).FontWeight(700).TextColor(t.Text).MaxLines(1)
					sub := i18n.T("studio.timelapse.subtitle")
					if snap.StudioTimelapseUnavailable {
						sub = i18n.T("studio.timelapse.unavailable_sample_hint")
					} else if isSample {
						sub = i18n.T("studio.timelapse.empty_sample_hint")
					}
					ui.Text(c, sub).FontSize(12).TextColor(t.TextMuted).MaxLines(1)
				})
				if studioHeaderPillButton(c, "studio_tl_close", i18n.T("common.close"), i18n.T("common.close"), false).Clicked() {
					ctl.CloseStudioTimelapse()
				}
			})

			if snap.StudioTimelapseErr != "" {
				components.StatusBanner(c, components.ToneWarning, snap.StudioTimelapseErr, i18n.T("common.refresh"), func() {
					ctl.refreshStudioTimelapseAsync(unredacted)
				})
			}

			ui.Scroll(c.Key("studio_tl_scroll")).FillWidth().Grow(1).Basis(0).Children(func() {
				ui.Column(c).FillWidth().Gap(10).Padding(0, 0, 12, 0).Children(func() {
					// Cinema viewport container honoring 16:9 vs 9:16 preview aspect ratio
					availW := m.Width - 28
					if m.ReadableMaxWidth > 0 && availW > m.ReadableMaxWidth-28 {
						availW = m.ReadableMaxWidth - 28
					}
					if availW < 240 {
						availW = 240
					}
					var stageW, stageH float32
					if aspect == "9:16" {
						stageH = 380
						if m.Height < 720 {
							stageH = 310
						}
						stageW = stageH * 9.0 / 16.0
						if stageW > availW {
							stageW = availW
							stageH = stageW * 16.0 / 9.0
						}
					} else {
						stageW = availW
						stageH = stageW * 9.0 / 16.0
						if stageH < 200 {
							stageH = 200
						}
						if stageH > 320 {
							stageH = 320
						}
					}

					borderCol := DefaultStudioPalette.CinemaFrameBorderLight
					if t.Dark {
						borderCol = DefaultStudioPalette.CinemaFrameBorderDark
					}

					ui.Row(c).FillWidth().Justify(ui.Center).Children(func() {
						canvas := ui.Box(c.Key("studio_tl_canvas_"+aspect)).
							Width(stageW).Height(stageH).Radius(16).
							Background(DefaultStudioPalette.CinemaFrameBg).
							Border(1, borderCol).
							Role(ui.RoleImage).Label(i18n.T("studio.timelapse.canvas_a11y"))

						canvas.Draw(func(p *ui.Painter, r ui.Rect) {
							reduce := p.Preferences().ReduceMotion
							curU := progress
							if fixedSet {
								curU = fixedProg
							} else if reduce {
								curU = timelapseReduceMotionKey
							} else if playing {
								now := p.Now()
								ctl.mu.Lock()
								if ctl.timelapseLastTick.IsZero() {
									ctl.timelapseLastTick = now
								} else {
									dt := now.Sub(ctl.timelapseLastTick).Seconds()
									ctl.timelapseLastTick = now
									if dt > 0 && dt < 0.5 {
										ctl.timelapseProgress += float32(dt / timelapseDurationSec)
										if ctl.timelapseProgress >= 1.0 {
											ctl.timelapseProgress = 1.0
											ctl.timelapsePlaying = false
										}
									}
								}
								curU = ctl.timelapseProgress
								stillPlaying := ctl.timelapsePlaying && ctl.timelapseSheetOpenReq && !ctl.timelapseUnredactConfirmOpen
								ctl.mu.Unlock()
								if stillPlaying {
									p.AnimationFrameRate(30)
								}
							}
							scene := buildTimelapseStageScene(tl, snap.StudioSnapshot, curU, redacted, isSample, reduce)
							paintStudioStage(p, r, scene)
						})
					})

					// Act 1 / Act 2 / Act 3 interactive scrubber (>= 44pt touch target!)
					ctl.renderTimelapseScrubber(c, progress, t, ex)

					// Playback & Frame / Privacy controls (all >= 44pt, wrap cleanly on 320px!)
					ui.Row(c).FillWidth().Wrap().Gap(8).AlignItems(ui.Center).Children(func() {
						playLbl := i18n.T("studio.timelapse.btn_play")
						if playing {
							playLbl = i18n.T("studio.timelapse.btn_pause")
						}
						playBtn := studioHeaderPillButton(c, "studio_tl_play", playLbl, playLbl, true)
						if playBtn.Clicked() {
							components.HapticLight()
							ctl.mu.Lock()
							if ctl.timelapsePlaying {
								ctl.timelapsePlaying = false
							} else {
								if ctl.timelapseProgress >= 0.99 {
									ctl.timelapseProgress = 0
								}
								ctl.timelapsePlaying = true
								ctl.timelapseLastTick = time.Time{}
							}
							ctl.mu.Unlock()
							ctl.store.Notify()
						}

						replayBtn := studioHeaderPillButton(c, "studio_tl_replay", i18n.T("studio.timelapse.btn_replay"), i18n.T("studio.timelapse.btn_replay"), false)
						if replayBtn.Clicked() {
							components.HapticLight()
							ctl.mu.Lock()
							ctl.timelapseProgress = 0
							ctl.timelapsePlaying = true
							ctl.timelapseLastTick = time.Time{}
							ctl.mu.Unlock()
							ctl.store.Notify()
						}

						aspect16 := studioHeaderPillButton(c, "studio_tl_16_9", i18n.T("studio.timelapse.aspect_16_9"), i18n.T("studio.timelapse.aspect_16_9_a11y"), aspect == "16:9")
						if aspect16.Clicked() {
							ctl.SetTimelapseAspect("16:9")
						}
						aspect9 := studioHeaderPillButton(c, "studio_tl_9_16", i18n.T("studio.timelapse.aspect_9_16"), i18n.T("studio.timelapse.aspect_9_16_a11y"), aspect == "9:16")
						if aspect9.Clicked() {
							ctl.SetTimelapseAspect("9:16")
						}

						redactLbl := i18n.T("studio.timelapse.redacted_on")
						if unredacted {
							redactLbl = i18n.T("studio.timelapse.redacted_off")
						}
						redactBtn := studioHeaderPillButton(c, "studio_tl_redact", redactLbl, i18n.T("studio.timelapse.redact_toggle_a11y"), redacted)
						if redactBtn.Clicked() {
							if unredacted {
								// Switching back to redacted is immediate & safe.
								ctl.mu.Lock()
								ctl.timelapseUnredacted = false
								ctl.mu.Unlock()
								ctl.store.Notify()
								ctl.refreshStudioTimelapseAsync(false)
							} else {
								// Security Red Line #2: require explicit confirmation ActionSheet before redact=false!
								ctl.timelapseUnredactConfirmOpen = true
							}
						}
					})

					// Privacy status note
					privacyNote := i18n.T("studio.timelapse.privacy_redacted_note")
					if unredacted {
						privacyNote = i18n.T("studio.timelapse.privacy_unredacted_note")
					}
					ui.Text(c, privacyNote).FontSize(11.5).TextColor(t.TextMuted).MaxLines(2)
				})
			})
		})
	})

	if !ctl.timelapseSheetOpen {
		ctl.mu.Lock()
		ctl.timelapseSheetOpenReq = false
		ctl.timelapsePlaying = false
		ctl.mu.Unlock()
	}

	// Security Red Line #2: Explicit Confirmation ActionSheet before requesting redact=false!
	components.ActionSheet(c, &ctl.timelapseUnredactConfirmOpen, mobile.ActionSheetOptions{
		Title:   i18n.T("studio.timelapse.unredact_confirm_title"),
		Message: i18n.T("studio.timelapse.unredact_confirm_body"),
		Cancel:  i18n.T("studio.timelapse.unredact_keep_safe"),
	}, mobile.Action{
		Label:       i18n.T("studio.timelapse.unredact_confirm_btn"),
		Destructive: true,
		OnTap: func() {
			components.HapticWarning()
			ctl.mu.Lock()
			ctl.timelapseUnredacted = true
			ctl.mu.Unlock()
			ctl.store.Notify()
			ctl.refreshStudioTimelapseAsync(true)
		},
	})
}

func (ctl *Controller) renderTimelapseScrubber(c *ui.Context, progress float32, t *ui.Theme, ex theme.ExtraTokens) {
	if progress < 0 {
		progress = 0
	}
	if progress > 1 {
		progress = 1
	}
	curSec := progress * float32(timelapseDurationSec)
	actLbl := i18n.T("studio.timelapse.act1_label")
	if progress >= timelapseAct2End {
		actLbl = i18n.T("studio.timelapse.act3_label")
	} else if progress >= timelapseAct1End {
		actLbl = i18n.T("studio.timelapse.act2_label")
	}

	ui.Column(c).FillWidth().Gap(2).Children(func() {
		ui.Row(c).FillWidth().Justify(ui.SpaceBetween).AlignItems(ui.Center).Children(func() {
			ui.Text(c, actLbl).FontSize(11.5).FontWeight(600).TextColor(t.TextMuted).MaxLines(1)
			ui.Text(c, fmt.Sprintf("%.1fs / 10.0s", curSec)).FontSize(11.5).FontWeight(600).TextColor(ex.TextSubtle).MaxLines(1)
		})

		var trackW float32
		scrub := ui.Box(c.Key("studio_tl_scrubber")).FillWidth().Height(theme.TouchTarget).
			Role(ui.RoleSlider).Label(i18n.T("studio.timelapse.scrubber_a11y"))
		scrub.Draw(func(p *ui.Painter, r ui.Rect) {
			trackW = r.W
			pad := float32(8)
			barW := r.W - pad*2
			if barW <= 4 {
				return
			}
			barY := r.Y + r.H*0.5 - 3
			trackRect := ui.Rect{X: r.X + pad, Y: barY, W: barW, H: 6}
			p.Fill(trackRect, ex.MutedBg, 3)

			fillW := barW * progress
			if fillW > 0 {
				p.Fill(ui.Rect{X: trackRect.X, Y: trackRect.Y, W: fillW, H: 6}, ex.Brand, 3)
			}

			// Act 1/2/3 boundary ticks (0.20 and 0.72)
			for _, tick := range []float32{timelapseAct1End, timelapseAct2End} {
				tx := trackRect.X + barW*tick
				p.Fill(ui.Rect{X: tx - 1, Y: barY - 3, W: 2, H: 12}, t.TextMuted.Alpha(0.65), 1)
			}

			// Crisp scrubber thumb
			thumbX := trackRect.X + fillW
			thumbY := r.Y + r.H*0.5
			p.Fill(ui.Rect{X: thumbX - 8, Y: thumbY - 8, W: 16, H: 16}, ex.Brand, 8)
			p.Stroke(ui.Rect{X: thumbX - 8, Y: thumbY - 8, W: 16, H: 16}, t.Surface, 8, 2)
		})
		if scrub.Clicked() || scrub.Pressed() {
			if px, _, ok := scrub.PointerPosition(); ok && trackW > 16 {
				u := (px - 8) / (trackW - 16)
				if u < 0 {
					u = 0
				}
				if u > 1 {
					u = 1
				}
				ctl.mu.Lock()
				ctl.timelapseProgress = u
				ctl.timelapsePlaying = false
				ctl.timelapseLastTick = time.Time{}
				ctl.mu.Unlock()
				ctl.store.Notify()
			}
		}
	})
}
