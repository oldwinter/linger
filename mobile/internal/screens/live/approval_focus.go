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
	// Non-blocking background local-LLM enrichment timeout after Frame 1 has
	// already rendered deterministic triage (<1ms) and any RiskHigh floor.
	approvalFocusTriageTimeout = 4 * time.Second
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
		prevTriageCancel := ctl.focusTriageCancel
		ctl.focusTriageCancel = nil
		ctl.mu.Unlock()
		if prevTriageCancel != nil {
			prevTriageCancel()
		}
		ctl.store.Notify()
		return
	}
	sameTarget := ctl.approvalFocusOpen && ctl.focusDecisionID == decisionID
	ctl.approvalFocusOpen = true
	ctl.focusDecisionID = decisionID
	ctl.focusRoomID = roomID
	var prevTriageCancel context.CancelFunc
	if !sameTarget {
		ctl.focusDetailsInspected = false
		ctl.focusAuthBusy = false
		ctl.focusBusyAction = ""
		ctl.focusErr = ""
		ctl.focusTriageKey = ""
		ctl.focusTriageEnrichKey = ""
		ctl.focusTriage = nil
		prevTriageCancel = ctl.focusTriageCancel
		ctl.focusTriageCancel = nil
		ctl.focusRefreshGen++
		ctl.focusRefreshActiveGen = 0
		ctl.focusRefreshTried = false
	}
	ctl.mu.Unlock()
	if prevTriageCancel != nil {
		prevTriageCancel()
	}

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
	prevTriageCancel := ctl.focusTriageCancel
	ctl.focusTriageCancel = nil
	ctl.mu.Unlock()
	if prevTriageCancel != nil {
		prevTriageCancel()
	}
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
	if ctl.closed || ctl.isFocusRefreshingLocked() {
		ctl.mu.Unlock()
		return
	}
	ctl.focusRefreshGen++
	gen := ctl.focusRefreshGen
	ctl.focusRefreshActiveGen = gen
	ctl.mu.Unlock()
	ctl.store.Notify()

	ctl.launchBg(func(parent context.Context) {
		ctx, cancel := context.WithTimeout(parent, 6*time.Second)
		defer cancel()
		_ = ctl.store.RefreshActiveHost(ctx)
		ctl.mu.Lock()
		if ctl.focusRefreshActiveGen == gen {
			ctl.focusRefreshActiveGen = 0
		}
		if ctl.focusDecisionID == decisionID && ctl.focusRefreshGen == gen {
			ctl.focusRefreshTried = true
		}
		closed := ctl.closed
		ctl.mu.Unlock()
		if !closed && parent.Err() == nil {
			ctl.store.Notify()
		}
	})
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
	key := fmt.Sprintf("%s:%d:%s:%s", card.DecisionID, card.Version, card.Status, i18n.ActiveLocale())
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
			targetKey := key
			targetCard := card
			baseline := fast
			ctl.mu.Lock()
			if ctl.closed {
				ctl.mu.Unlock()
				return fast
			}
			parent := ctl.bgCtx
			if parent == nil {
				parent = context.Background()
			}
			enrichCtx, enrichCancel := context.WithTimeout(parent, approvalFocusTriageTimeout)
			prevCancel := ctl.focusTriageCancel
			ctl.focusTriageCancel = enrichCancel
			ctl.mu.Unlock()
			if prevCancel != nil {
				prevCancel()
			}

			ctl.launchBg(func(bgParent context.Context) {
				defer enrichCancel()
				enriched, err := em.TriageTeamHubDecision(enrichCtx, targetCard)
				if err != nil || enrichCtx.Err() != nil || bgParent.Err() != nil {
					return
				}
				// Skip redundant writes/notifies when bridge enrichment did not produce a
				// non-builtin result (frame 1 already rendered the deterministic baseline).
				if enriched.Backend == edgemodel.BackendBuiltin {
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
				if ctl.closed || !ctl.approvalFocusOpen || ctl.focusTriageKey != targetKey {
					ctl.mu.Unlock()
					return
				}
				next := enriched
				ctl.focusTriage = &next
				ctl.mu.Unlock()
				ctl.store.Notify()
			})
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
		Detents: []float32{0.92},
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
	refreshing := ctl.isFocusRefreshingLocked()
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
	narrowHeader := m.Width > 0 && m.Width < 360
	titleSize := float32(20)
	if m.Width > 0 && m.Width < 380 {
		titleSize = 18
	}
	availCardInnerW := m.Width
	if contentMaxW > 0 && (availCardInnerW <= 0 || contentMaxW < availCardInnerW) {
		availCardInnerW = contentMaxW
	}
	if availCardInnerW > 0 {
		availCardInnerW -= 60 // outer padding (32) + card horizontal padding (28)
		if availCardInnerW < 180 {
			availCardInnerW = 180
		}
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
							ui.Text(c, i18n.T("handoff.approval.title")).FontSize(titleSize).FontWeight(700).
								LetterSpacing(-0.35).TextColor(t.Text).MaxLines(1)
							if found && strings.TrimSpace(item.RoomName) != "" {
								ui.Text(c, item.RoomName).FontSize(12.5).TextColor(t.TextMuted).MaxLines(1)
							}
						})
						if effectiveRoomID != "" && ctl.nav.OnOpenRoom != nil {
							var rmBtn ui.Element
							if narrowHeader {
								rmBtn = components.CompactIconButton(c, i18n.T("handoff.approval.open_room"), theme.IconRooms, false)
							} else {
								rmBtn = components.CompactSecondaryButton(c, i18n.T("handoff.approval.open_room"), theme.IconRooms, false)
							}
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
					ctl.viewApprovalRiskBanner(c, *triage, availCardInnerW)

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
							ctl.viewDecisionFullDetails(c, card, availCardInnerW)
						}
					} else {
						// Green & Yellow decisions show structured details directly.
						ctl.viewDecisionFullDetails(c, card, availCardInnerW)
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
					ctl.viewApprovalFocusDock(c, item, *triage, inspected, authBusy, busyAction, m.Width)
				})
			})
		}
	})
}

func (ctl *Controller) viewApprovalRiskBanner(c *ui.Context, res edgemodel.DecisionTriageResult, availW float32) {
	t := c.Theme()
	ex := theme.Extra(t)

	title := i18n.T("handoff.approval.risk_safe_title")
	bg := ex.OKTint
	fg := t.Success
	borderCol := t.Success.Alpha(0.35)
	switch res.Risk {
	case edgemodel.RiskHigh:
		title = i18n.T("handoff.approval.risk_high_title")
		bg = ex.DangerTint
		fg = t.Danger
		borderCol = t.Danger.Alpha(0.45)
	case edgemodel.RiskReview:
		title = i18n.T("handoff.approval.risk_review_title")
		bg = ex.WarnTint
		fg = t.Warning
		borderCol = t.Warning.Alpha(0.40)
	}

	ms := res.LatencyMs
	if ms < 1 {
		ms = 1
	}

	ui.Column(c).FillWidth().Padding(12, 14).Radius(16).Background(bg).Border(1, borderCol).Gap(6).Clip().
		Role(ui.RoleStatus).Label(i18n.Tf("edge.triage.a11y", map[string]any{"risk": title})).Children(func() {
		ui.Row(c).FillWidth().Wrap().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(6).Children(func() {
			// Render the risk capsule on opaque t.Surface rather than double-tinting
			// over the tinted banner so semantic risk text stays >= WCAG AA in both themes.
			pill := ui.Row(c).Padding(4, 10).Radius(12).Background(t.Surface).
				AlignItems(ui.Center).Gap(6).Clip().
				Role(ui.RoleStatus).Label(title)
			if availW > 0 {
				pill.MaxWidth(availW)
			}
			pill.Children(func() {
				ui.Box(c).Size(6, 6).Radius(3).Background(fg).Shrink(0)
				txt := ui.Text(c, title).FontSize(11.5).FontWeight(600).LineHeight(1.25).TextColor(fg)
				if availW > 40 {
					txt.MaxWidth(availW - 32)
				}
			})
			ui.Text(c, i18n.Tf("edge.triage.meta", map[string]any{"ms": ms})).
				FontSize(11).FontWeight(500).TextColor(t.TextMuted).NoWrap()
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

func runtimePermissionKindLabel(kind string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "code":
		return i18n.T("decision.runtime_kind.code")
	case "shell":
		return i18n.T("decision.runtime_kind.shell")
	case "browser":
		return i18n.T("decision.runtime_kind.browser")
	case "network":
		return i18n.T("decision.runtime_kind.network")
	case "file":
		return i18n.T("decision.runtime_kind.file")
	case "computer_use":
		return i18n.T("decision.runtime_kind.computer_use")
	default:
		return strings.TrimSpace(kind)
	}
}

func viewWrappedDetailPill(c *ui.Context, label string, maxW float32) {
	t := c.Theme()
	ex := theme.Extra(t)
	pill := ui.Row(c).Padding(4, 9).Radius(12).Background(ex.InfoTint).
		AlignItems(ui.Center).Clip().Role(ui.RoleStatus).Label(label)
	if maxW > 0 {
		pill.MaxWidth(maxW)
	}
	pill.Children(func() {
		txt := ui.Text(c, label).FontSize(11.5).FontWeight(600).LineHeight(1.28).TextColor(ex.Info)
		if maxW > 24 {
			txt.MaxWidth(maxW - 18)
		}
	})
}

func (ctl *Controller) viewDecisionFullDetails(c *ui.Context, card api.DecisionRequestedMessageCard, availW float32) {
	t := c.Theme()
	ex := theme.Extra(t)

	type codeSection struct {
		Label string
		Body  string
	}
	var (
		pills      []string
		blocks     []string
		codeBlocks []codeSection
	)
	addCode := func(label, body string) {
		trimmed := strings.TrimSpace(body)
		if trimmed == "" {
			return
		}
		codeBlocks = append(codeBlocks, codeSection{Label: strings.TrimSpace(label), Body: trimmed})
	}

	switch card.Kind {
	case "runtime_permission":
		var v api.RuntimePermissionDecisionView
		if len(card.RuntimePermission) > 0 && json.Unmarshal(card.RuntimePermission, &v) == nil {
			if v.Tool != "" {
				pills = append(pills, i18n.Tf("decision.tool", map[string]any{"name": v.Tool}))
			}
			if v.Kind != "" {
				pills = append(pills, runtimePermissionKindLabel(v.Kind))
			}
			if v.ComputerApp != nil {
				appLabel := strings.TrimSpace(v.ComputerApp.AppName)
				if appLabel == "" {
					appLabel = strings.TrimSpace(v.ComputerApp.BundleID)
				}
				if appLabel != "" {
					pills = append(pills, i18n.Tf("decision.computer_app_target", map[string]any{"name": appLabel}))
				}
			}
			if v.Rationale != "" {
				blocks = append(blocks, v.Rationale)
			}
			if v.Page != nil && v.Page.URL != "" {
				target := v.Page.URL
				if v.Page.TargetName != nil && *v.Page.TargetName != "" {
					target = *v.Page.TargetName + " (" + v.Page.URL + ")"
				}
				blocks = append(blocks, i18n.Tf("decision.target", map[string]any{"path": target}))
			}
			if v.Input != "" {
				addCode("", v.Input)
			}
			if v.Script != nil && (strings.TrimSpace(v.Script.Path) != "" || strings.TrimSpace(v.Script.Body) != "") {
				lbl := i18n.T("decision.script_label")
				if p := strings.TrimSpace(v.Script.Path); p != "" {
					lbl += ": " + p
				}
				if v.Script.SHA256 != nil && strings.TrimSpace(*v.Script.SHA256) != "" {
					lbl += " (" + strings.TrimSpace(*v.Script.SHA256) + ")"
				}
				if strings.TrimSpace(v.Script.Body) != "" {
					addCode(lbl, v.Script.Body)
				} else {
					blocks = append(blocks, lbl)
				}
			}
			if v.Patch != nil && strings.TrimSpace(*v.Patch) != "" {
				addCode("", *v.Patch)
			}
		}
	case "connector_write":
		var v api.ConnectorWriteDecisionView
		if len(card.ConnectorWrite) > 0 && json.Unmarshal(card.ConnectorWrite, &v) == nil {
			if v.App != "" {
				pills = append(pills, v.App)
			}
			if v.Account != "" {
				pills = append(pills, v.Account)
			}
			if v.Tool != "" {
				pills = append(pills, i18n.Tf("decision.tool", map[string]any{"name": v.Tool}))
			}
			msgBody := ""
			if v.Message != nil {
				if len(v.Message.To) > 0 {
					blocks = append(blocks, i18n.Tf("decision.email.to", map[string]any{"list": strings.Join(v.Message.To, ", ")}))
				}
				if len(v.Message.Cc) > 0 {
					blocks = append(blocks, i18n.Tf("decision.email.cc", map[string]any{"list": strings.Join(v.Message.Cc, ", ")}))
				}
				if len(v.Message.Bcc) > 0 {
					blocks = append(blocks, i18n.Tf("decision.email.bcc", map[string]any{"list": strings.Join(v.Message.Bcc, ", ")}))
				}
				if v.Message.Destination != nil && *v.Message.Destination != "" {
					blocks = append(blocks, i18n.Tf("decision.email.channel", map[string]any{"channel": *v.Message.Destination}))
				}
				if v.Message.Subject != nil && *v.Message.Subject != "" {
					blocks = append(blocks, i18n.Tf("decision.email.subject", map[string]any{"subject": *v.Message.Subject}))
				}
				if len(v.Message.Attachments) > 0 {
					blocks = append(blocks, strings.Join(v.Message.Attachments, ", "))
				}
				if strings.TrimSpace(v.Message.Body) != "" {
					msgBody = strings.TrimSpace(v.Message.Body)
					addCode("", msgBody)
				}
			}
			for _, f := range v.Fields {
				lbl := strings.TrimSpace(f.Label)
				val := strings.TrimSpace(f.Value)
				if lbl != "" && val != "" {
					blocks = append(blocks, lbl+": "+val)
				} else if val != "" {
					blocks = append(blocks, val)
				}
			}
			if inp := strings.TrimSpace(v.Input); inp != "" && inp != msgBody {
				addCode("", inp)
			}
		}
	case "computer_permission":
		var v api.ComputerPermissionDecisionView
		if len(card.ComputerPermission) > 0 && json.Unmarshal(card.ComputerPermission, &v) == nil {
			if v.Subject != "" {
				pills = append(pills, v.Subject)
			}
			if v.ComputerID != "" {
				pills = append(pills, v.ComputerID)
			}
			for _, perm := range v.Permissions {
				pills = append(pills, i18n.SystemPermissionLabel(perm))
			}
			if v.Reason != nil && *v.Reason != "" {
				blocks = append(blocks, *v.Reason)
			}
		}
	case "agent_change":
		var v api.AgentChangeDecisionView
		if len(card.AgentChange) > 0 && json.Unmarshal(card.AgentChange, &v) == nil {
			if v.AgentName != "" {
				blocks = append(blocks, i18n.Tf("decision.agent_label", map[string]any{
					"name":   v.AgentName,
					"action": i18n.AgentActionLabel(v.Action),
				}))
			}
			for _, ch := range v.Changes {
				var lines []string
				if ch.Before != nil && strings.TrimSpace(*ch.Before) != "" {
					lines = append(lines, "- "+strings.TrimSpace(*ch.Before))
				}
				if strings.TrimSpace(ch.After) != "" {
					lines = append(lines, "+ "+strings.TrimSpace(ch.After))
				}
				addCode(strings.ToUpper(strings.TrimSpace(ch.Field)), strings.Join(lines, "\n"))
			}
		}
	case "external_access_request":
		var v api.ExternalAccessRequestDecisionView
		if len(card.ExternalAccessRequest) > 0 && json.Unmarshal(card.ExternalAccessRequest, &v) == nil {
			if prov := i18n.ExternalProviderLabel(v.Provider); prov != "" {
				pills = append(pills, prov)
			}
			ws := strings.TrimSpace(v.WorkspaceName)
			if ws == "" {
				ws = strings.TrimSpace(v.WorkspaceID)
			}
			if ws != "" {
				pills = append(pills, ws)
			}
			requester := strings.TrimSpace(v.ExternalDisplayName)
			if requester == "" {
				requester = strings.TrimSpace(v.ExternalUserID)
			} else if uid := strings.TrimSpace(v.ExternalUserID); uid != "" && uid != requester {
				requester += " (" + uid + ")"
			}
			if requester != "" {
				blocks = append(blocks, i18n.Tf("decision.external_access.requester", map[string]any{"name": requester}))
			}
			if ws != "" {
				wsFull := ws
				if id := strings.TrimSpace(v.WorkspaceID); id != "" && id != ws {
					wsFull += " (" + id + ")"
				}
				blocks = append(blocks, i18n.Tf("decision.external_access.workspace", map[string]any{"workspace": wsFull}))
			}
			agent := strings.TrimSpace(v.AgentDisplayName)
			if agent == "" {
				agent = strings.TrimSpace(v.AgentActorID)
			}
			if agent != "" {
				blocks = append(blocks, i18n.Tf("decision.external_access.agent", map[string]any{"agent": agent}))
			}
			var threadParts []string
			if ch := strings.TrimSpace(v.ChannelID); ch != "" {
				threadParts = append(threadParts, ch)
			}
			if th := strings.TrimSpace(v.ThreadID); th != "" {
				threadParts = append(threadParts, th)
			}
			if len(threadParts) > 0 {
				blocks = append(blocks, i18n.Tf("decision.external_access.thread", map[string]any{"thread": strings.Join(threadParts, " \u00b7 ")}))
			}
			if u := strings.TrimSpace(v.ExternalURL); u != "" {
				blocks = append(blocks, i18n.Tf("decision.target", map[string]any{"path": u}))
			}
			prev := strings.TrimSpace(v.MessagePreview)
			if prev != "" {
				addCode(i18n.T("decision.external_access.preview_label"), prev)
			}
			if prompt := strings.TrimSpace(v.Prompt); prompt != "" && prompt != prev {
				addCode("", prompt)
			}
		}
	case "room_creation":
		var v api.RoomCreationDecisionView
		if len(card.RoomCreation) > 0 && json.Unmarshal(card.RoomCreation, &v) == nil {
			if v.Name != "" {
				blocks = append(blocks, i18n.Tf("decision.new_room", map[string]any{"name": v.Name}))
			}
			if v.Description != nil && strings.TrimSpace(*v.Description) != "" {
				blocks = append(blocks, strings.TrimSpace(*v.Description))
			}
			if len(v.MemberIDs) > 0 {
				blocks = append(blocks, i18n.Tf("decision.initial_members", map[string]any{"count": len(v.MemberIDs)}))
			}
		}
	case "connection_auth":
		var v api.ConnectionAuthDecisionView
		if len(card.ConnectionAuth) > 0 && json.Unmarshal(card.ConnectionAuth, &v) == nil {
			appDisplay := v.AppKey
			if v.Account != nil && *v.Account != "" {
				appDisplay += " (" + *v.Account + ")"
			}
			if appDisplay != "" {
				blocks = append(blocks, i18n.Tf("decision.app_line", map[string]any{"name": appDisplay}))
			}
		}
	case "provider_key":
		var v api.ProviderKeyDecisionView
		if len(card.ProviderKey) > 0 && json.Unmarshal(card.ProviderKey, &v) == nil {
			appKey := i18n.T("decision.connected_apps_default")
			if v.AppKey != nil && *v.AppKey != "" {
				appKey = *v.AppKey
			}
			blocks = append(blocks, i18n.Tf("decision.provider_key_hint", map[string]any{"app": appKey}))
		}
	case "search_key":
		var v api.SearchKeyDecisionView
		if len(card.SearchKey) > 0 && json.Unmarshal(card.SearchKey, &v) == nil {
			blocks = append(blocks, i18n.Tf("decision.search_key_hint", map[string]any{"provider": v.Backend, "kind": v.Reason}))
		}
	case "browser_connection":
		var v api.BrowserConnectionDecisionView
		if len(card.BrowserConnection) > 0 && json.Unmarshal(card.BrowserConnection, &v) == nil && v.ComputerID != "" {
			blocks = append(blocks, i18n.Tf("decision.browser_hint", map[string]any{"name": v.ComputerID}))
		}
	case "profile_setup_apps", "profile_setup_sources":
		var v api.ProfileSetupDecisionView
		if len(card.ProfileSetup) > 0 && json.Unmarshal(card.ProfileSetup, &v) == nil {
			pills = append(pills, v.Apps...)
			pills = append(pills, v.MoreApps...)
		}
	case "question":
		var v api.QuestionDecisionView
		if len(card.Question) > 0 && json.Unmarshal(card.Question, &v) == nil {
			for _, q := range v.Questions {
				if strings.TrimSpace(q.Prompt) != "" {
					blocks = append(blocks, strings.TrimSpace(q.Prompt))
				}
			}
		}
	}

	if len(pills) == 0 && len(blocks) == 0 && len(codeBlocks) == 0 {
		return
	}

	box := ui.Column(c).FillWidth().Background(t.Surface).Radius(16).Padding(12, 14).Gap(8).Clip()
	components.ApplyCardElevation(box, t)
	box.Children(func() {
		if len(pills) > 0 {
			ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
				for _, p := range pills {
					viewWrappedDetailPill(c, p, availW)
				}
			})
		}
		for _, blk := range blocks {
			ui.Text(c, blk).FontSize(13).LineHeight(1.4).TextColor(t.Text)
		}
		for i, cb := range codeBlocks {
			codeWell := ui.Column(c.Key(fmt.Sprintf("code_%d", i))).FillWidth().Padding(10, 12).Radius(12).Background(ex.MutedBg).Gap(4).Clip()
			if t.Dark {
				codeWell.Border(0.5, ex.SubtleBorder)
			}
			codeWell.Children(func() {
				if cb.Label != "" {
					ui.Text(c, cb.Label).FontSize(11).FontWeight(600).TextColor(t.TextMuted)
				}
				// Render untruncated monospace payload so security-critical lines are never hidden.
				ui.Text(c, cb.Body).Font("monospace").FontSize(12).LineHeight(1.38).TextColor(t.Text)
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
	viewportW float32,
) {
	busy := authBusy || busyAction != ""
	stackHighRisk := triage.Risk == edgemodel.RiskHigh && viewportW > 0 && viewportW < 370

	renderButtons := func() {
		if triage.Risk == edgemodel.RiskHigh {
			if !inspected {
				// Anti-blind-approve: primary dock CTA is directly tappable on small screens,
				// but ONLY expands full details — never submits approval or biometrics!
				inspectBtn := components.PrimaryTouchButton(c, i18n.T("handoff.approval.inspect_btn"), busy)
				if stackHighRisk {
					inspectBtn.FillWidth().MinHeight(approvalDockButtonMinH)
				} else {
					inspectBtn.Grow(1).Basis(0).MinHeight(approvalDockButtonMinH)
				}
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
				if stackHighRisk {
					verifyBtn.FillWidth().MinHeight(approvalDockButtonMinH)
				} else {
					verifyBtn.Grow(1).Basis(0).MinHeight(approvalDockButtonMinH)
				}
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
		if stackHighRisk {
			denyBtn.FillWidth().MinHeight(approvalDockButtonMinH)
		} else {
			denyBtn.Grow(1).Basis(0).MinHeight(approvalDockButtonMinH)
		}
		if denyBtn.Clicked() && !busy {
			components.HapticWarning()
			ctl.submitFocusedDecision(item, "deny")
		}
	}

	if stackHighRisk {
		ui.Column(c).FillWidth().Gap(8).Children(renderButtons)
		return
	}
	ui.Row(c).FillWidth().Gap(8).Children(renderButtons)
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

	ctl.launchBg(func(parent context.Context) {
		ctx, cancel := context.WithTimeout(parent, 60*time.Second)
		defer cancel()
		authFn := ctl.nav.OnAuthenticate
		if authFn == nil {
			authFn = biometrics.Authenticate
		}
		err := authFn(ctx, i18n.T("handoff.approval.biometric_prompt"))

		ctl.mu.Lock()
		ctl.focusAuthBusy = false
		if ctl.closed || parent.Err() != nil {
			ctl.mu.Unlock()
			return
		}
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
	})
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

	ctl.launchBg(func(parent context.Context) {
		ctx, cancel := context.WithTimeout(parent, 15*time.Second)
		defer cancel()
		_, err := ctl.store.DecideCard(ctx, item.RoomID, item.Card.DecisionID, api.DecisionRequest{
			Decision:        decision,
			ExpectedVersion: item.Card.Version,
		})
		ctl.mu.Lock()
		ctl.focusBusyAction = ""
		if ctl.closed || parent.Err() != nil {
			ctl.mu.Unlock()
			return
		}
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
	})
}
