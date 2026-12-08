package live

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func (ctl *Controller) viewApprovalsInbox(c *ui.Context, snap state.Snapshot) {
	ctl.mu.Lock()
	filter := ctl.inboxFilter
	ctl.mu.Unlock()

	roomNames := make(map[string]string, len(snap.Rooms))
	for _, rm := range snap.Rooms {
		roomNames[rm.ID] = rm.Name
	}
	delegatedByRoom := delegatedTasksByWorkRoom(snap.WorkItems)

	waitingItems := effectiveWaitingWorkItems(snap)
	var activeRuns []api.RoomRunStatus
	var failedRuns []api.RoomRunStatus
	for _, run := range snap.ActiveRuns {
		switch run.Status {
		case "active":
			activeRuns = append(activeRuns, run)
		case "failed", "error":
			failedRuns = append(failedRuns, run)
		}
	}

	needsYouCount := len(snap.PendingDecisions) + len(snap.BlockedTerminals) + len(failedRuns)
	waitingCount := len(waitingItems)
	runningCount := len(activeRuns) + len(snap.RunningTasks)
	snoozedCount := len(snap.SnoozedDecisions) + len(snap.SnoozedWorkItems) + len(snap.SnoozedTerminals)

	needsYouLbl := i18n.T("live.inbox.needs_you")
	if needsYouCount > 0 {
		needsYouLbl = i18n.Tf("live.inbox.needs_you_count", map[string]any{"count": needsYouCount})
	}
	waitingLbl := i18n.T("live.inbox.waiting")
	if waitingCount > 0 {
		waitingLbl = i18n.Tf("live.inbox.waiting_count", map[string]any{"count": waitingCount})
	}
	runningLbl := i18n.T("live.inbox.running")
	if runningCount > 0 {
		runningLbl = i18n.Tf("live.inbox.running_count", map[string]any{"count": runningCount})
	}
	snoozedLbl := i18n.T("live.inbox.snoozed")
	if snoozedCount > 0 {
		snoozedLbl = i18n.Tf("live.inbox.snoozed_count", map[string]any{"count": snoozedCount})
	}

	if components.CompactFilterPillBar(c, &filter, needsYouLbl, waitingLbl, runningLbl, snoozedLbl) {
		ctl.SelectInboxFilter(filter)
	}

	switch filter {
	case InboxFilterWaiting:
		ctl.viewWaitingBucket(c, snap, waitingItems)
	case InboxFilterRunning:
		ctl.viewRunningBucket(c, snap.RunningTasks, activeRuns, roomNames, delegatedByRoom)
	case InboxFilterSnoozed:
		ctl.viewSnoozedBucket(c, snap)
	default:
		ctl.viewNeedsYouBucket(c, snap, failedRuns, roomNames, delegatedByRoom)
	}
}

func effectiveWaitingWorkItems(snap state.Snapshot) []api.NeedsYouInboxWorkItemEntry {
	if snap.NeedsYouAvailable {
		return snap.WaitingWorkItems
	}
	var out []api.NeedsYouInboxWorkItemEntry
	for _, wi := range snap.WorkItems {
		if wi.ArchivedAt == nil && wi.State == "waiting" {
			out = append(out, api.NeedsYouInboxWorkItemEntry{WorkItem: wi})
		}
	}
	return out
}

func (ctl *Controller) viewNeedsYouBucket(
	c *ui.Context,
	snap state.Snapshot,
	failedRuns []api.RoomRunStatus,
	roomNames map[string]string,
	delegatedByRoom map[string]api.WorkItem,
) {
	if len(snap.PendingDecisions) == 0 && len(snap.BlockedTerminals) == 0 && len(failedRuns) == 0 {
		components.EmptyState(c, theme.IconCheck, i18n.T("live.approvals_empty_title"),
			i18n.T("live.approvals_empty_body"),
			i18n.T("common.refresh"), func() {
				go func() { _ = ctl.store.RefreshActiveHost(context.Background()) }()
			})
		return
	}

	cb := components.DecisionCardCallbacks{
		ShowSourceRoomChip: true,
		ResolveURL: func(path string) string {
			if cl := ctl.store.Client(); cl != nil {
				return cl.ResolveEndpointURL(path)
			}
			return path
		},
		OnDecide: func(roomID, decisionID string, req api.DecisionRequest) {
			st := ctl.decisionStateFor(decisionID)
			ctl.store.Notify()
			ctl.launchBg(func(parent context.Context) {
				_, err := ctl.store.DecideCard(parent, roomID, decisionID, req)
				st.SetBusy("")
				if err != nil {
					st.SetError(api.PresentError(err))
				} else {
					st.SetError("")
				}
				ctl.store.Notify()
			})
		},
		OnOpenSettingsKey: ctl.nav.OnOpenSettingsKey,
		OnOpenCompute:     ctl.OpenComputeSection,
		OnZoomImage:       ctl.openZoom,
		OnJumpToRoom:      ctl.nav.OnOpenRoom,
		CurrentActorID:    currentActorIDForTenant(snap),
		Now:               ctl.nav.Now,
		OnExpireNotify:    ctl.store.Notify,
	}
	if snap.Prefs.EdgeAI.DecisionTriageEnabled() && ctl.store.EdgeModel() != nil {
		cb.TriageCard = func(card api.DecisionRequestedMessageCard) *edgemodel.DecisionTriageResult {
			res := edgemodel.TriageTeamHubDecisionFast(card)
			return &res
		}
	}

	for _, item := range snap.PendingDecisions {
		ui.Column(c.Key("dec_wrap_" + item.Card.DecisionID)).FillWidth().Gap(6).Children(func() {
			if wi, ok := delegatedByRoom[item.RoomID]; ok {
				if specialist := wi.DelegatedSpecialist(); specialist != nil {
					renderDelegatedTaskBadge(c, wi, *specialist)
				}
			}
			components.DecisionCardView(c, item.RoomID, item.RoomName, item.Card, ctl.decisionStateFor(item.Card.DecisionID), cb)
			if snap.NeedsYouAvailable && item.Card.DecisionID != "" {
				ctl.viewSnoozePresetRow(c, api.NeedsYouItemKindDecision, item.Card.DecisionID)
			}
		})
	}

	for _, term := range snap.BlockedTerminals {
		ctl.viewBlockedTerminalCard(c, snap, term)
	}

	for _, run := range failedRuns {
		ctl.renderRunCard(c, run, roomNames, delegatedByRoom)
	}
}

func (ctl *Controller) viewBlockedTerminalCard(c *ui.Context, snap state.Snapshot, term api.NeedsYouInboxHerdrTerminalItem) {
	t := c.Theme()
	ex := theme.Extra(t)
	busyKey := "term:" + term.ID
	busy := ctl.isInboxBusy(busyKey)
	draft := ctl.terminalReplyDraft(term.ID)

	title := term.Address
	if term.Title != nil && strings.TrimSpace(*term.Title) != "" {
		title = strings.TrimSpace(*term.Title)
	} else if term.Name != nil && strings.TrimSpace(*term.Name) != "" {
		title = strings.TrimSpace(*term.Name)
	}
	subtitle := term.ComputerName
	if subtitle == "" {
		subtitle = term.ComputerID
	}
	if term.RoomName != nil && strings.TrimSpace(*term.RoomName) != "" {
		subtitle += " \u00b7 " + strings.TrimSpace(*term.RoomName)
	}
	badgeLabel := i18n.StatusLabel("blocked")
	if term.BlockKind != nil && strings.TrimSpace(*term.BlockKind) != "" {
		if kindLbl := i18n.TerminalBlockKindLabel(*term.BlockKind); kindLbl != "" {
			badgeLabel = kindLbl
		}
	}

	card := ui.Column(c.Key("ny_term_"+term.ID)).FillWidth().Background(t.Surface).Radius(18).Padding(16, 16).Gap(10)
	components.ApplyCardElevation(card, t)
	card.Children(func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Row(c).Grow(1).Basis(0).AlignItems(ui.Center).Gap(8).Children(func() {
				theme.IconBox(c, 18, t.Danger, theme.IconTerminal)
				ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
					ui.Text(c, title).FontSize(14.5).FontWeight(600).TextColor(t.Text).MaxLines(1)
					ui.Text(c, subtitle).FontSize(12).TextColor(t.TextMuted).MaxLines(1)
				})
			})
			components.StatusDotPill(c, badgeLabel, components.ToneDanger)
		})

		if term.BlockReason != nil && strings.TrimSpace(*term.BlockReason) != "" {
			ui.Text(c, strings.TrimSpace(*term.BlockReason)).FontSize(13).LineHeight(1.38).TextColor(t.Text)
		}
		if term.Tail != nil && strings.TrimSpace(*term.Tail) != "" {
			ui.Box(c).FillWidth().Padding(10, 12).Radius(12).Background(ex.MutedBg).Children(func() {
				ui.Text(c, strings.TrimSpace(*term.Tail)).Font("monospace").FontSize(11.5).LineHeight(1.35).TextColor(t.TextMuted).MaxLines(3)
			})
		}

		ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
			ui.TextInput(c.Key("ny_term_in_"+term.ID), draft).Grow(1).Basis(0).MinHeight(theme.TouchTarget).
				Placeholder(i18n.T("live.inbox.terminal_reply_ph")).
				Label(i18n.T("live.inbox.terminal_reply_a11y")).
				Disabled(busy || !term.ComputerOnline)
			sendBtn := components.PrimaryTouchButton(c, i18n.T("live.inbox.terminal_reply_btn"), busy || !term.ComputerOnline || strings.TrimSpace(*draft) == "")
			if sendBtn.Clicked() {
				replyText := strings.TrimSpace(*draft)
				ctl.replyBlockedTerminalAsync(term, replyText)
			}
		})

		ui.Row(c).FillWidth().Wrap().Gap(8).Children(func() {
			if ctl.nav.OnOpenTerminals != nil {
				openBtn := components.SecondaryTouchButton(c, i18n.T("live.inbox.open_terminal_btn"), false)
				if openBtn.Clicked() {
					components.HapticLight()
					ctl.nav.OnOpenTerminals(term.ComputerID)
				}
			}
			if term.RoomID != nil && *term.RoomID != "" && ctl.nav.OnOpenRoom != nil {
				roomBtn := components.SecondaryTouchButton(c, i18n.T("live.inbox.open_room_btn"), false)
				if roomBtn.Clicked() {
					components.HapticLight()
					ctl.nav.OnOpenRoom(*term.RoomID)
				}
			}
		})

		if snap.NeedsYouAvailable && term.ID != "" {
			ctl.viewSnoozePresetRow(c, api.NeedsYouItemKindHerdrTerminal, term.ID)
		}
	})
}

func (ctl *Controller) viewWaitingBucket(c *ui.Context, snap state.Snapshot, items []api.NeedsYouInboxWorkItemEntry) {
	t := c.Theme()
	ex := theme.Extra(t)
	if len(items) == 0 {
		components.EmptyState(c, theme.IconCheck, i18n.T("live.inbox.waiting_empty_title"),
			i18n.T("live.inbox.waiting_empty_body"),
			i18n.T("common.refresh"), func() {
				go func() { _ = ctl.store.RefreshActiveHost(context.Background()) }()
			})
		return
	}

	for _, entry := range items {
		wi := entry.WorkItem
		busy := ctl.isInboxBusy("resume:" + wi.ID)

		card := ui.Column(c.Key("ny_wait_"+wi.ID)).FillWidth().Background(t.Surface).Radius(18).Padding(16, 16).Gap(10)
		components.ApplyCardElevation(card, t)
		card.Children(func() {
			ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
				ui.Row(c).Grow(1).Basis(0).Clip().AlignItems(ui.Center).Gap(6).Children(func() {
					theme.IconBox(c, 14, t.Warning, theme.IconIssueWaiting)
					ui.Text(c, fmt.Sprintf("#%d", wi.Number)).Font("monospace").FontSize(12).FontWeight(600).TextColor(ex.TextSubtle).NoWrap().Shrink(0)
					if entry.OriginRoomName != nil && strings.TrimSpace(*entry.OriginRoomName) != "" {
						ui.Text(c, "\u00b7 "+strings.TrimSpace(*entry.OriginRoomName)).FontSize(12).TextColor(t.TextMuted).Grow(1).Basis(0).MaxLines(1)
					}
				})
				ui.Row(c).Gap(6).AlignItems(ui.Center).Shrink(0).Children(func() {
					if entry.NeedsApproval {
						components.StatusPill(c, i18n.T("live.inbox.needs_approval_pill"), components.ToneDanger)
					}
					components.StatusPill(c, i18n.WorkStateLabel("waiting"), components.ToneWarning)
				})
			})

			ui.Text(c, wi.Title).FontSize(15).FontWeight(600).TextColor(t.Text).MaxLines(2)

			if wi.WaitReason != nil && strings.TrimSpace(*wi.WaitReason) != "" {
				ui.Text(c, i18n.Tf("work.issues.wait_reason_line", map[string]any{"reason": strings.TrimSpace(*wi.WaitReason)})).
					FontSize(12.5).LineHeight(1.35).TextColor(t.TextMuted)
			}
			if wi.WakeSource != nil && strings.TrimSpace(*wi.WakeSource) != "" {
				ui.Text(c, i18n.Tf("work.issues.wake_source_line", map[string]any{"source": strings.TrimSpace(*wi.WakeSource)})).
					FontSize(12).TextColor(ex.TextSubtle)
			}

			ui.Row(c).FillWidth().Wrap().Gap(8).Children(func() {
				resumeLbl := i18n.T("live.inbox.resume_btn")
				if busy {
					resumeLbl = i18n.T("live.inbox.resuming_btn")
				}
				resumeBtn := components.PrimaryTouchButton(c, resumeLbl, busy)
				resumeBtn.Grow(1).Basis(0)
				if resumeBtn.Clicked() {
					components.HapticLight()
					ctl.resumeWorkItemAsync(wi.ID, wi.Version)
				}
				roomTarget := ""
				if wi.WorkRoomID != nil && *wi.WorkRoomID != "" {
					roomTarget = *wi.WorkRoomID
				} else if wi.OriginRoomID != nil && *wi.OriginRoomID != "" {
					roomTarget = *wi.OriginRoomID
				}
				if roomTarget != "" && ctl.nav.OnOpenRoom != nil {
					rmBtn := components.SecondaryTouchButton(c, i18n.T("live.inbox.open_room_btn"), false)
					if rmBtn.Clicked() {
						components.HapticLight()
						ctl.nav.OnOpenRoom(roomTarget)
					}
				}
			})

			if snap.NeedsYouAvailable && wi.ID != "" {
				ctl.viewSnoozePresetRow(c, api.NeedsYouItemKindWorkItem, wi.ID)
			}
		})
	}
}

func (ctl *Controller) viewRunningBucket(
	c *ui.Context,
	runningTasks []api.TenantRunningTask,
	activeRuns []api.RoomRunStatus,
	roomNames map[string]string,
	delegatedByRoom map[string]api.WorkItem,
) {
	if len(runningTasks) == 0 && len(activeRuns) == 0 {
		components.EmptyState(c, theme.IconLive, i18n.T("live.runs_idle_title"),
			i18n.T("live.runs_idle_body"),
			i18n.T("common.refresh"), func() {
				go func() { _ = ctl.store.RefreshActiveHost(context.Background()) }()
			})
		return
	}
	ctl.renderRunsAndBackgroundTasks(c, runningTasks, activeRuns, roomNames, delegatedByRoom)
}

func (ctl *Controller) viewSnoozedBucket(c *ui.Context, snap state.Snapshot) {
	total := len(snap.SnoozedDecisions) + len(snap.SnoozedWorkItems) + len(snap.SnoozedTerminals)
	if total == 0 {
		components.EmptyState(c, theme.IconCheck, i18n.T("live.inbox.snoozed_empty_title"),
			i18n.T("live.inbox.snoozed_empty_body"),
			i18n.T("common.refresh"), func() {
				go func() { _ = ctl.store.RefreshActiveHost(context.Background()) }()
			})
		return
	}

	for _, item := range snap.SnoozedDecisions {
		title := item.Card.Title
		if item.Card.Kind == "cli_action_confirmation" {
			resolved, _ := components.ParseCliActionConfirmation(item.Card)
			title = resolved.Title
		}
		if strings.TrimSpace(title) == "" {
			title = i18n.DecisionKindLabel(item.Card.Kind)
		}
		ctl.viewSnoozedCard(c,
			"dec_"+item.Card.DecisionID,
			i18n.DecisionKindLabel(item.Card.Kind),
			title,
			item.RoomName,
			item.SnoozedUntil,
			api.NeedsYouItemKindDecision,
			item.Card.DecisionID,
		)
	}
	for _, entry := range snap.SnoozedWorkItems {
		sub := fmt.Sprintf("#%d", entry.WorkItem.Number)
		if entry.OriginRoomName != nil && strings.TrimSpace(*entry.OriginRoomName) != "" {
			sub += " \u00b7 " + strings.TrimSpace(*entry.OriginRoomName)
		}
		ctl.viewSnoozedCard(c,
			"wi_"+entry.WorkItem.ID,
			i18n.WorkStateLabel("waiting"),
			entry.WorkItem.Title,
			sub,
			entry.WorkItem.SnoozedUntil,
			api.NeedsYouItemKindWorkItem,
			entry.WorkItem.ID,
		)
	}
	for _, term := range snap.SnoozedTerminals {
		title := term.Address
		if term.Title != nil && strings.TrimSpace(*term.Title) != "" {
			title = strings.TrimSpace(*term.Title)
		}
		sub := term.ComputerName
		if term.BlockReason != nil && strings.TrimSpace(*term.BlockReason) != "" {
			sub += " \u00b7 " + strings.TrimSpace(*term.BlockReason)
		}
		ctl.viewSnoozedCard(c,
			"term_"+term.ID,
			i18n.StatusLabel("blocked"),
			title,
			sub,
			term.SnoozedUntil,
			api.NeedsYouItemKindHerdrTerminal,
			term.ID,
		)
	}
}

func (ctl *Controller) viewSnoozedCard(
	c *ui.Context,
	key, kindBadge, title, subtitle string,
	snoozedUntil *time.Time,
	itemKind, itemID string,
) {
	t := c.Theme()
	busy := ctl.isInboxBusy("unsnooze:" + itemKind + ":" + itemID)

	card := ui.Column(c.Key("snoozed_"+key)).FillWidth().Background(t.Surface).Radius(18).Padding(16, 16).Gap(10)
	components.ApplyCardElevation(card, t)
	card.Children(func() {
		ui.Row(c).FillWidth().Wrap().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(6).Children(func() {
			components.StatusPill(c, kindBadge, components.ToneNeutral)
			if snoozedUntil != nil && !snoozedUntil.IsZero() {
				components.StatusPill(c, i18n.Tf("live.inbox.snoozed_until", map[string]any{
					"time": i18n.FormatDateTime(*snoozedUntil),
				}), components.ToneInfo)
			}
		})
		ui.Text(c, title).FontSize(14.5).FontWeight(600).TextColor(t.Text).MaxLines(2)
		if strings.TrimSpace(subtitle) != "" {
			ui.Text(c, subtitle).FontSize(12).TextColor(t.TextMuted).MaxLines(2)
		}
		btn := components.SecondaryTouchButton(c, i18n.T("live.inbox.unsnooze_btn"), busy)
		btn.FillWidth()
		if btn.Clicked() {
			components.HapticLight()
			ctl.unsnoozeInboxItemAsync(itemKind, itemID)
		}
	})
}

func (ctl *Controller) viewSnoozePresetRow(c *ui.Context, itemKind, itemID string) {
	t := c.Theme()
	ex := theme.Extra(t)
	busy := ctl.isInboxBusy("snooze:" + itemKind + ":" + itemID)

	presets := []struct {
		id  string
		key string
	}{
		{id: api.SnoozePreset1h, key: "live.inbox.snooze_1h"},
		{id: api.SnoozePresetLaterToday, key: "live.inbox.snooze_later"},
		{id: api.SnoozePresetTomorrow, key: "live.inbox.snooze_tomorrow"},
	}

	ui.Row(c.Key("snooze_row_" + itemKind + "_" + itemID)).FillWidth().Wrap().AlignItems(ui.Center).Gap(6).Children(func() {
		ui.Text(c, i18n.T("live.inbox.snooze_label")).FontSize(11.5).FontWeight(600).TextColor(ex.TextSubtle)
		for _, p := range presets {
			lbl := i18n.T(p.key)
			pillBtn := ui.Row(c.Key("sn_" + p.id)).MinHeight(theme.TouchTarget).AlignItems(ui.Center).Justify(ui.Center).
				Role(ui.RoleButton).Label(i18n.Tf("live.inbox.snooze_preset_a11y", map[string]any{"preset": lbl})).Disabled(busy)
			pillBtn.Children(func() {
				ui.Row(c).Height(28).Padding(0, 11).Radius(14).Background(ex.MutedBg).
					AlignItems(ui.Center).Justify(ui.Center).Children(func() {
					ui.Text(c, lbl).FontSize(11.5).FontWeight(500).TextColor(t.TextMuted).NoWrap()
				})
			})
			if pillBtn.Clicked() {
				components.HapticLight()
				ctl.snoozeInboxItemAsync(itemKind, itemID, p.id)
			}
		}
	})
}

func (ctl *Controller) isInboxBusy(key string) bool {
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	return ctl.inboxBusyKeys[key]
}

func (ctl *Controller) setInboxBusy(key string, busy bool) {
	ctl.mu.Lock()
	if ctl.inboxBusyKeys == nil {
		ctl.inboxBusyKeys = map[string]bool{}
	}
	if busy {
		ctl.inboxBusyKeys[key] = true
	} else {
		delete(ctl.inboxBusyKeys, key)
	}
	ctl.mu.Unlock()
}

func (ctl *Controller) terminalReplyDraft(termID string) *string {
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	if ctl.termReplyDrafts == nil {
		ctl.termReplyDrafts = map[string]*string{}
	}
	buf, ok := ctl.termReplyDrafts[termID]
	if !ok {
		v := ""
		buf = &v
		ctl.termReplyDrafts[termID] = buf
	}
	return buf
}

func (ctl *Controller) snoozeInboxItemAsync(itemKind, itemID, preset string) {
	key := "snooze:" + itemKind + ":" + itemID
	if ctl.isInboxBusy(key) {
		return
	}
	ctl.setInboxBusy(key, true)
	ctl.store.Notify()
	until := api.ComputeSnoozeUntil(preset, time.Now())
	go func() {
		err := ctl.store.SnoozeNeedsYouItem(context.Background(), itemKind, itemID, until)
		ctl.setInboxBusy(key, false)
		if err == nil {
			ctl.setNotice(i18n.T("live.inbox.toast_snoozed"))
		}
		ctl.store.Notify()
	}()
}

func (ctl *Controller) unsnoozeInboxItemAsync(itemKind, itemID string) {
	key := "unsnooze:" + itemKind + ":" + itemID
	if ctl.isInboxBusy(key) {
		return
	}
	ctl.setInboxBusy(key, true)
	ctl.store.Notify()
	go func() {
		err := ctl.store.UnsnoozeNeedsYouItem(context.Background(), itemKind, itemID)
		ctl.setInboxBusy(key, false)
		if err == nil {
			ctl.setNotice(i18n.T("live.inbox.toast_unsnoozed"))
		}
		ctl.store.Notify()
	}()
}

func (ctl *Controller) resumeWorkItemAsync(workItemID string, version int64) {
	key := "resume:" + workItemID
	if ctl.isInboxBusy(key) {
		return
	}
	ctl.setInboxBusy(key, true)
	ctl.store.Notify()
	go func() {
		_, err := ctl.store.ResumeWaitingWorkItem(context.Background(), workItemID, version)
		ctl.setInboxBusy(key, false)
		if err == nil {
			ctl.setNotice(i18n.T("live.inbox.toast_resumed"))
		}
		ctl.store.Notify()
	}()
}

func (ctl *Controller) replyBlockedTerminalAsync(term api.NeedsYouInboxHerdrTerminalItem, text string) {
	key := "term:" + term.ID
	trimmed := strings.TrimSpace(text)
	if ctl.isInboxBusy(key) || trimmed == "" {
		return
	}
	ctl.setInboxBusy(key, true)
	ctl.store.Notify()
	go func() {
		err := ctl.store.ReplyBlockedTerminal(context.Background(), term, trimmed)
		ctl.setInboxBusy(key, false)
		if err == nil {
			ctl.store.EnqueueUI(func() {
				buf := ctl.terminalReplyDraft(term.ID)
				if strings.TrimSpace(*buf) == trimmed {
					*buf = ""
				}
			})
			ctl.setNotice(i18n.T("live.inbox.toast_terminal_replied"))
		} else {
			components.HapticWarning()
		}
		ctl.store.Notify()
	}()
}
