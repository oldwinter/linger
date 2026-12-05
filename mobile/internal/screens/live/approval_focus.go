package live

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/biometrics"
	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

const (
	approvalFocusTriageTimeout = 450 * time.Millisecond
	approvalDockButtonMinH     = float32(48)
)

// OpenApprovalFocus switches Tab 2 to Approvals > Needs You and, when decisionID
// is non-empty, opens the deep-linked Pocket Handoff Approval Focus sheet with
// fast on-device risk triage and High-Risk anti-blind-approve protection.
func (ctl *Controller) OpenApprovalFocus(decisionID, roomID string) {
	decisionID = strings.TrimSpace(decisionID)
	roomID = strings.TrimSpace(roomID)

	ctl.mu.Lock()
	ctl.segment = SegmentApprovals
	ctl.inboxFilter = InboxFilterNeedsYou
	if decisionID == "" {
		ctl.approvalFocusOpen = false
		ctl.approvalFocusWasOpen = false
		ctl.mu.Unlock()
		ctl.store.Notify()
		return
	}
	sameTarget := ctl.approvalFocusOpen && ctl.focusDecisionID == decisionID
	ctl.approvalFocusOpen = true
	ctl.focusDecisionID = decisionID
	ctl.focusRoomID = roomID
	if !sameTarget {
		ctl.focusDetailsInspected = false
		ctl.focusAuthBusy = false
		ctl.focusBusyAction = ""
		ctl.focusErr = ""
		ctl.focusTriageKey = ""
		ctl.focusTriageEnrichKey = ""
		ctl.focusTriage = nil
		ctl.focusRefreshTried = false
	}
	ctl.mu.Unlock()

	ctl.store.EnqueueUI(func() {
		ctl.focusHighRiskConfirmOpen = false
	})

	snap := ctl.store.Snapshot()
	if _, found := findPendingDecision(snap.PendingDecisions, decisionID); !found {
		ctl.refreshFocusedApprovalAsync(decisionID)
	}
	ctl.store.Notify()
}

// CloseApprovalFocus dismisses the deep-linked Approval Focus modal sheet.
func (ctl *Controller) CloseApprovalFocus() {
	ctl.mu.Lock()
	ctl.approvalFocusOpen = false
	ctl.approvalFocusWasOpen = false
	ctl.focusAuthBusy = false
	ctl.focusBusyAction = ""
	ctl.mu.Unlock()
	ctl.store.EnqueueUI(func() {
		ctl.approvalFocusSheetOpen = false
		ctl.focusHighRiskConfirmOpen = false
	})
	ctl.store.Notify()
}

// IsApprovalFocusOpen reports whether the deep-linked Approval Focus sheet is open.
func (ctl *Controller) IsApprovalFocusOpen() bool {
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	return ctl.approvalFocusOpen
}

// FocusedApprovalDecisionID returns the currently focused deep-link decision ID.
func (ctl *Controller) FocusedApprovalDecisionID() string {
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	return ctl.focusDecisionID
}

// FocusedApprovalTriage returns the latest on-device triage result for the focused decision.
func (ctl *Controller) FocusedApprovalTriage() *edgemodel.DecisionTriageResult {
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	if ctl.focusTriage == nil {
		return nil
	}
	cp := *ctl.focusTriage
	return &cp
}

func (ctl *Controller) refreshFocusedApprovalAsync(decisionID string) {
	ctl.mu.Lock()
	if ctl.focusRefreshing {
		ctl.mu.Unlock()
		return
	}
	ctl.focusRefreshing = true
	ctl.mu.Unlock()
	ctl.store.Notify()

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
		defer cancel()
		_ = ctl.store.RefreshActiveHost(ctx)
		ctl.mu.Lock()
		if ctl.focusDecisionID == decisionID {
			ctl.focusRefreshing = false
			ctl.focusRefreshTried = true
		}
		ctl.mu.Unlock()
		ctl.store.Notify()
	}()
}

func findPendingDecision(items []state.PendingDecisionItem, decisionID string) (state.PendingDecisionItem, bool) {
	for _, it := range items {
		if it.Card.DecisionID == decisionID {
			return it, true
		}
	}
	return state.PendingDecisionItem{}, false
}

func (ctl *Controller) triageFocusedCard(card api.DecisionRequestedMessageCard) edgemodel.DecisionTriageResult {
	key := fmt.Sprintf("%s:%d:%s", card.DecisionID, card.Version, card.Status)
	ctl.mu.Lock()
	if ctl.focusTriageKey == key && ctl.focusTriage != nil {
		res := *ctl.focusTriage
		ctl.mu.Unlock()
		return res
	}
	// Run millisecond-level deterministic triage synchronously on frame 1 so the UI
	// thread never stalls on local-model bridge inference while preserving the high-risk floor.
	fast := edgemodel.TriageTeamHubDecisionFast(card)
	cp := fast
	ctl.focusTriageKey = key
	ctl.focusTriage = &cp
	shouldEnrich := ctl.focusTriageEnrichKey != key
	if shouldEnrich {
		ctl.focusTriageEnrichKey = key
	}
	ctl.mu.Unlock()

	if shouldEnrich {
		if em := ctl.store.EdgeModel(); em != nil {
			go func(targetKey string, targetCard api.DecisionRequestedMessageCard, baseline edgemodel.DecisionTriageResult) {
				ctx, cancel := context.WithTimeout(context.Background(), approvalFocusTriageTimeout)
				defer cancel()
				enriched, err := em.TriageTeamHubDecision(ctx, targetCard)
				if err != nil {
					return
				}
				// Never allow async enrichment to downgrade a deterministic high-risk floor.
				if baseline.Risk == edgemodel.RiskHigh && enriched.Risk != edgemodel.RiskHigh {
					enriched.Risk = edgemodel.RiskHigh
					if enriched.Score < baseline.Score {
						enriched.Score = baseline.Score
					}
				}
				ctl.mu.Lock()
				if !ctl.approvalFocusOpen || ctl.focusTriageKey != targetKey {
					ctl.mu.Unlock()
					return
				}
				next := enriched
				ctl.focusTriage = &next
				ctl.mu.Unlock()
				ctl.store.Notify()
			}(key, card, fast)
		}
	}
	return fast
}

func (ctl *Controller) viewApprovalFocusSheet(c *ui.Context, snap state.Snapshot) {
	ctl.mu.Lock()
	open := ctl.approvalFocusOpen
	wasOpen := ctl.approvalFocusWasOpen
	ctl.mu.Unlock()

	// Cold-launch ANR guard: short-circuit immediately on idle frames without mounting any sheet tree.
	if !open && !wasOpen {
		ctl.approvalFocusSheetOpen = false
		return
	}

	ctl.approvalFocusSheetOpen = open
	mobile.Sheet(c, &ctl.approvalFocusSheetOpen, mobile.SheetOptions{
		Detents: []float32{0.88, 0.96},
		Label:   i18n.T("handoff.approval.sheet_a11y"),
	}, func() {
		ctl.viewApprovalFocusBody(c, snap)
	})
	sheetOpen := ctl.approvalFocusSheetOpen

	ctl.mu.Lock()
	programmaticallyClosed := open && !ctl.approvalFocusOpen
	switch {
	case programmaticallyClosed:
		ctl.approvalFocusSheetOpen = false
		ctl.approvalFocusWasOpen = false
		ctl.mu.Unlock()
	case wasOpen && !sheetOpen:
		ctl.approvalFocusOpen = false
		ctl.approvalFocusWasOpen = false
		ctl.mu.Unlock()
		ctl.store.Notify()
	default:
		ctl.approvalFocusOpen = sheetOpen
		ctl.approvalFocusWasOpen = sheetOpen
		ctl.mu.Unlock()
	}

	ctl.viewHighRiskFallbackConfirm(c, snap)
}

func (ctl *Controller) viewApprovalFocusBody(c *ui.Context, snap state.Snapshot) {
	t := c.Theme()
	ex := theme.Extra(t)
	m := layout.Of(c)

	ctl.mu.Lock()
	decisionID := ctl.focusDecisionID
	fallbackRoomID := ctl.focusRoomID
	refreshing := ctl.focusRefreshing
	inspected := ctl.focusDetailsInspected
	authBusy := ctl.focusAuthBusy
	busyAction := ctl.focusBusyAction
	errMsg := ctl.focusErr
	ctl.mu.Unlock()

	item, found := findPendingDecision(snap.PendingDecisions, decisionID)
	effectiveRoomID := fallbackRoomID
	if found && strings.TrimSpace(item.RoomID) != "" {
		effectiveRoomID = item.RoomID
	}

	dockBottomPad := float32(18)
	if safe := m.SafeBottom + 12; safe > dockBottomPad {
		dockBottomPad = safe
	}
	contentMaxW := m.SheetMaxWidth
	if m.Width >= 669 && contentMaxW == 0 {
		contentMaxW = m.ReadableMaxWidth
	}

	var triage *edgemodel.DecisionTriageResult
	if found {
		res := ctl.triageFocusedCard(item.Card)
		triage = &res
	}

	ui.Column(c).FillWidth().Grow(1).Basis(0).Children(func() {
		ui.Scroll(c.Key("approval_focus_scroll")).FillWidth().Grow(1).Basis(0).Children(func() {
			layout.ReadableWrap(c, contentMaxW, func() {
				ui.Column(c).FillWidth().Padding(12, 16, 18, 16).Gap(12).Children(func() {
					// Header row with title, optional Open Room button, and Close button.
					ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
						ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
							ui.Text(c, i18n.T("handoff.approval.title")).FontSize(20).FontWeight(700).
								LetterSpacing(-0.35).TextColor(t.Text).MaxLines(1)
							if found && strings.TrimSpace(item.RoomName) != "" {
								ui.Text(c, item.RoomName).FontSize(12.5).TextColor(t.TextMuted).MaxLines(1)
							}
						})
						if effectiveRoomID != "" && ctl.nav.OnOpenRoom != nil {
							rmBtn := components.CompactSecondaryButton(c, i18n.T("handoff.approval.open_room"), theme.IconRooms, false)
							if rmBtn.Clicked() {
								components.HapticLight()
								ctl.CloseApprovalFocus()
								ctl.nav.OnOpenRoom(effectiveRoomID)
							}
						}
						closeBtn := components.CompactIconButton(c, i18n.T("common.close"), theme.IconClose, false)
						if closeBtn.Clicked() {
							components.HapticLight()
							ctl.CloseApprovalFocus()
						}
					})

					if !found {
						if refreshing {
							components.StatusBanner(c, components.ToneInfo, i18n.T("handoff.approval.loading"), "", nil)
							components.LoadingSkeleton(c, 2)
						} else {
							components.EmptyState(c, theme.IconCheck,
								i18n.T("handoff.approval.not_found_title"),
								i18n.T("handoff.approval.not_found_body"),
								i18n.T("common.close"), func() {
									ctl.CloseApprovalFocus()
								})
						}
						return
					}

					// Traffic-light Edge Risk Triage banner (<500ms).
					ctl.viewApprovalRiskBanner(c, *triage)

					// Decision summary card header.
					card := item.Card
					summaryCard := ui.Column(c).FillWidth().Background(t.Surface).Radius(18).Padding(14, 16).Gap(8)
					components.ApplyCardElevation(summaryCard, t)
					summaryCard.Children(func() {
						ui.Row(c).FillWidth().Wrap().AlignItems(ui.Center).Gap(6).Children(func() {
							if card.Requester.DisplayName != "" {
								components.AvatarBadge(c, card.Requester.DisplayName, 22)
							}
							components.StatusPill(c, i18n.DecisionKindLabel(card.Kind), components.ToneNeutral)
							components.StatusDotPill(c, i18n.StatusLabel(card.Status), components.ToneBrand)
						})
						ui.Text(c, card.Title).FontSize(16).FontWeight(600).LineHeight(1.32).TextColor(t.Text)
						if card.Requester.DisplayName != "" {
							meta := i18n.Tf("decision.requested_by", map[string]any{"actor": card.Requester.DisplayName})
							if strings.TrimSpace(card.Intent) != "" && card.Intent != card.Title {
								meta += " \u00b7 " + strings.TrimSpace(card.Intent)
							}
							ui.Text(c, meta).FontSize(12.5).LineHeight(1.38).TextColor(t.TextMuted)
						}
					})

					// High-Risk anti-blind-approve inspection gate: full details stay hidden until
					// the user explicitly taps "Inspect full details" in the pinned bottom dock.
					if triage.Risk == edgemodel.RiskHigh {
						if inspected {
							ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
								components.StatusDotPill(c, i18n.T("handoff.approval.details_inspected"), components.ToneInfo)
							})
							ctl.viewDecisionFullDetails(c, card)
						}
					} else {
						// Green & Yellow decisions show structured details directly.
						ctl.viewDecisionFullDetails(c, card)
					}
				})
			})
		})

		// Pinned bottom action dock so primary Approve/Reject CTAs stay reliably visible on 390x844.
		if found && triage != nil {
			layout.ReadableWrap(c, contentMaxW, func() {
				ui.Column(c).FillWidth().Padding(10, 16, dockBottomPad, 16).Gap(8).
					Background(t.Surface).BorderWidth(0.5, 0, 0, 0).BorderColor(ex.Divider).Shrink(0).Children(func() {
					if errMsg != "" {
						components.StatusBanner(c, components.ToneDanger, errMsg, "", nil)
					}
					ctl.viewApprovalFocusDock(c, item, *triage, inspected, authBusy, busyAction)
				})
			})
		}
	})
}

func (ctl *Controller) viewApprovalRiskBanner(c *ui.Context, res edgemodel.DecisionTriageResult) {
	t := c.Theme()
	ex := theme.Extra(t)

	tone := components.ToneSuccess
	title := i18n.T("handoff.approval.risk_safe_title")
	bg := ex.OKTint
	borderCol := t.Success.Alpha(0.35)
	switch res.Risk {
	case edgemodel.RiskHigh:
		tone = components.ToneDanger
		title = i18n.T("handoff.approval.risk_high_title")
		bg = ex.DangerTint
		borderCol = t.Danger.Alpha(0.45)
	case edgemodel.RiskReview:
		tone = components.ToneWarning
		title = i18n.T("handoff.approval.risk_review_title")
		bg = ex.WarnTint
		borderCol = t.Warning.Alpha(0.40)
	}

	ms := res.LatencyMs
	if ms < 1 {
		ms = 1
	}

	ui.Column(c).FillWidth().Padding(12, 14).Radius(16).Background(bg).Border(1, borderCol).Gap(6).
		Role(ui.RoleStatus).Label(i18n.Tf("edge.triage.a11y", map[string]any{"risk": title})).Children(func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			components.StatusDotPill(c, title, tone)
			ui.Text(c, i18n.Tf("edge.triage.meta", map[string]any{"ms": ms})).
				FontSize(11).FontWeight(500).TextColor(ex.TextSubtle).NoWrap()
		})
		if res.Risk == edgemodel.RiskHigh {
			ui.Text(c, i18n.T("handoff.approval.risk_high_guard")).
				FontSize(12.5).FontWeight(600).LineHeight(1.38).TextColor(t.Text)
		}
		maxBullets := 3
		if res.Risk == edgemodel.RiskSafe {
			maxBullets = 1
		}
		for i, bullet := range res.Bullets {
			if i >= maxBullets {
				break
			}
			ui.Text(c, "\u2022 "+bullet).FontSize(12.5).LineHeight(1.35).TextColor(t.Text)
		}
	})
}

func (ctl *Controller) viewDecisionFullDetails(c *ui.Context, card api.DecisionRequestedMessageCard) {
	t := c.Theme()
	ex := theme.Extra(t)

	var (
		pills   []string
		blocks  []string
		codeBlk string
		diffBlk string
	)

	switch card.Kind {
	case "runtime_permission":
		var v api.RuntimePermissionDecisionView
		if len(card.RuntimePermission) > 0 && json.Unmarshal(card.RuntimePermission, &v) == nil {
			if v.Tool != "" {
				pills = append(pills, i18n.Tf("decision.tool", map[string]any{"name": v.Tool}))
			}
			if v.Rationale != "" {
				blocks = append(blocks, v.Rationale)
			}
			if v.Page != nil && v.Page.URL != "" {
				blocks = append(blocks, i18n.Tf("decision.target", map[string]any{"path": v.Page.URL}))
			}
			if v.Input != "" {
				codeBlk = v.Input
			}
			if v.Patch != nil && strings.TrimSpace(*v.Patch) != "" {
				diffBlk = *v.Patch
			}
		}
	case "connector_write":
		var v api.ConnectorWriteDecisionView
		if len(card.ConnectorWrite) > 0 && json.Unmarshal(card.ConnectorWrite, &v) == nil {
			if v.App != "" {
				pills = append(pills, v.App)
			}
			if v.Message != nil {
				if len(v.Message.To) > 0 {
					blocks = append(blocks, i18n.Tf("decision.email.to", map[string]any{"list": strings.Join(v.Message.To, ", ")}))
				}
				if v.Message.Subject != nil && *v.Message.Subject != "" {
					blocks = append(blocks, i18n.Tf("decision.email.subject", map[string]any{"subject": *v.Message.Subject}))
				}
				if v.Message.Body != "" {
					codeBlk = v.Message.Body
				}
			} else if v.Input != "" {
				codeBlk = v.Input
			}
		}
	case "computer_permission":
		var v api.ComputerPermissionDecisionView
		if len(card.ComputerPermission) > 0 && json.Unmarshal(card.ComputerPermission, &v) == nil {
			if v.Subject != "" {
				pills = append(pills, v.Subject)
			}
			pills = append(pills, v.Permissions...)
			if v.Reason != nil && *v.Reason != "" {
				blocks = append(blocks, *v.Reason)
			}
		}
	}

	if len(pills) == 0 && len(blocks) == 0 && codeBlk == "" && diffBlk == "" {
		return
	}

	box := ui.Column(c).FillWidth().Background(t.Surface).Radius(16).Padding(12, 14).Gap(8)
	components.ApplyCardElevation(box, t)
	box.Children(func() {
		if len(pills) > 0 {
			ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
				for _, p := range pills {
					components.StatusPill(c, p, components.ToneInfo)
				}
			})
		}
		for _, blk := range blocks {
			ui.Text(c, blk).FontSize(13).LineHeight(1.4).TextColor(t.Text)
		}
		if codeBlk != "" {
			ui.Column(c).FillWidth().Padding(10, 12).Radius(12).Background(ex.MutedBg).Children(func() {
				ui.Text(c, codeBlk).Font("monospace").FontSize(12).LineHeight(1.38).TextColor(t.Text)
			})
		}
		if diffBlk != "" {
			ui.Column(c).FillWidth().Padding(10, 12).Radius(12).Background(ex.MutedBg).Children(func() {
				ui.Text(c, diffBlk).Font("monospace").FontSize(11.5).LineHeight(1.35).TextColor(t.Text).MaxLines(12)
			})
		}
	})
}

func (ctl *Controller) viewApprovalFocusDock(
	c *ui.Context,
	item state.PendingDecisionItem,
	triage edgemodel.DecisionTriageResult,
	inspected, authBusy bool,
	busyAction string,
) {
	busy := authBusy || busyAction != ""

	ui.Row(c).FillWidth().Gap(8).Children(func() {
		if triage.Risk == edgemodel.RiskHigh {
			if !inspected {
				// Anti-blind-approve: primary dock CTA is directly tappable on small screens,
				// but ONLY expands full details — never submits approval or biometrics!
				inspectBtn := components.PrimaryTouchButton(c, i18n.T("handoff.approval.inspect_btn"), busy)
				inspectBtn.Grow(1).Basis(0).MinHeight(approvalDockButtonMinH)
				if inspectBtn.Clicked() && !busy {
					components.HapticLight()
					ctl.mu.Lock()
					ctl.focusDetailsInspected = true
					ctl.focusErr = ""
					ctl.mu.Unlock()
					ctl.store.Notify()
				}
			} else {
				approveLbl := i18n.T("handoff.approval.verify_approve_btn")
				if busyAction == "approve" {
					approveLbl = i18n.T("decision.approving")
				}
				verifyBtn := components.PrimaryTouchButton(c, approveLbl, busy)
				verifyBtn.Grow(1).Basis(0).MinHeight(approvalDockButtonMinH)
				if verifyBtn.Clicked() && !busy {
					components.HapticWarning()
					ctl.triggerHighRiskBiometricApprove(item)
				}
			}
		} else {
			appLbl := i18n.T("decision.approve")
			if busyAction == "approve" {
				appLbl = i18n.T("decision.approving")
			}
			appBtn := components.PrimaryTouchButton(c, appLbl, busy)
			appBtn.Grow(1).Basis(0).MinHeight(approvalDockButtonMinH)
			if appBtn.Clicked() && !busy {
				components.HapticSuccess()
				ctl.submitFocusedDecision(item, "approve")
			}
		}

		denyLbl := i18n.T("decision.deny")
		if busyAction == "deny" {
			denyLbl = i18n.T("decision.denying")
		}
		denyBtn := components.DangerTouchButton(c, denyLbl, busy)
		denyBtn.Grow(1).Basis(0).MinHeight(approvalDockButtonMinH)
		if denyBtn.Clicked() && !busy {
			components.HapticWarning()
			ctl.submitFocusedDecision(item, "deny")
		}
	})
}

func (ctl *Controller) triggerHighRiskBiometricApprove(item state.PendingDecisionItem) {
	ctl.mu.Lock()
	if ctl.focusAuthBusy || ctl.focusBusyAction != "" || !ctl.focusDetailsInspected {
		ctl.mu.Unlock()
		return
	}
	ctl.focusAuthBusy = true
	ctl.focusErr = ""
	ctl.focusHighRiskTarget = item
	ctl.mu.Unlock()
	ctl.store.Notify()

	go func() {
		authFn := ctl.nav.OnAuthenticate
		if authFn == nil {
			authFn = biometrics.Authenticate
		}
		err := authFn(context.Background(), i18n.T("handoff.approval.biometric_prompt"))

		ctl.mu.Lock()
		ctl.focusAuthBusy = false
		switch {
		case err == nil:
			ctl.focusErr = ""
			ctl.mu.Unlock()
			ctl.submitFocusedDecision(item, "approve")
			return
		case errors.Is(err, errors.ErrUnsupported):
			// No device biometric hardware: never auto-approve! Require explicit 2-step confirmation modal.
			ctl.focusErr = ""
			ctl.mu.Unlock()
			ctl.store.EnqueueUI(func() {
				ctl.focusHighRiskConfirmOpen = true
			})
			ctl.store.Notify()
			return
		case errors.Is(err, biometrics.ErrCanceled):
			ctl.focusErr = i18n.T("handoff.approval.auth_canceled")
		default:
			ctl.focusErr = i18n.Tf("handoff.approval.auth_failed", map[string]any{"err": err.Error()})
		}
		ctl.mu.Unlock()
		ctl.store.Notify()
	}()
}

func (ctl *Controller) viewHighRiskFallbackConfirm(c *ui.Context, _ state.Snapshot) {
	ctl.mu.Lock()
	target := ctl.focusHighRiskTarget
	ctl.mu.Unlock()
	if strings.TrimSpace(target.Card.DecisionID) == "" {
		ctl.focusHighRiskConfirmOpen = false
		return
	}
	components.ActionSheet(c, &ctl.focusHighRiskConfirmOpen, mobile.ActionSheetOptions{
		Title:   i18n.T("handoff.approval.confirm_title"),
		Message: i18n.Tf("handoff.approval.confirm_body", map[string]any{"title": target.Card.Title}),
		Cancel:  i18n.T("common.cancel"),
	}, mobile.Action{
		Label:       i18n.T("handoff.approval.confirm_btn"),
		Destructive: true,
		OnTap: func() {
			components.HapticWarning()
			ctl.submitFocusedDecision(target, "approve")
		},
	})
}

func (ctl *Controller) submitFocusedDecision(item state.PendingDecisionItem, decision string) {
	ctl.mu.Lock()
	if ctl.focusBusyAction != "" {
		ctl.mu.Unlock()
		return
	}
	ctl.focusBusyAction = decision
	ctl.focusErr = ""
	ctl.mu.Unlock()
	ctl.store.Notify()

	go func() {
		_, err := ctl.store.DecideCard(context.Background(), item.RoomID, item.Card.DecisionID, api.DecisionRequest{
			Decision:        decision,
			ExpectedVersion: item.Card.Version,
		})
		ctl.mu.Lock()
		ctl.focusBusyAction = ""
		if err != nil {
			ctl.focusErr = api.PresentError(err)
			ctl.mu.Unlock()
			ctl.store.Notify()
			return
		}
		ctl.approvalFocusOpen = false
		ctl.approvalFocusWasOpen = false
		ctl.focusErr = ""
		ctl.mu.Unlock()

		ctl.store.EnqueueUI(func() {
			ctl.approvalFocusSheetOpen = false
			ctl.focusHighRiskConfirmOpen = false
		})
		toastMsg := i18n.T("handoff.approval.toast_approved")
		if decision == "deny" {
			toastMsg = i18n.T("handoff.approval.toast_denied")
		}
		if ctl.nav.ShowToast != nil {
			ctl.nav.ShowToast(toastMsg)
		} else {
			ctl.setNotice(toastMsg)
		}
		ctl.store.Notify()
	}()
}
