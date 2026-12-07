package settings

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

// privacyRouterState holds strictly RAM-only state for #07 Privacy Airlock
// minimal controls & local offload savings summary. Never written to SQLite;
// raw glossary terms are stripped on decode into GlossaryCount.
type privacyRouterState struct {
	lastClient       *api.Client
	gen              uint64
	overviewGen      uint64
	computerID       string
	computerName     string
	overview         *api.PrivacyRouterOverview
	loading          bool
	policyBusy       bool
	decisionBusyID   string
	errMsg           string
	detailOpen       bool
	detailSheetOpen  bool // UI-thread-only mirror for mobile.Sheet
	disableConfirm   bool
	disableSheetOpen bool // UI-thread-only mirror for ActionSheet
	abortConfirm     bool
	abortSheetOpen   bool // UI-thread-only mirror for ActionSheet
	abortDecisionID  string
	scroll           ui.ScrollState
}

func (p *privacyRouterState) resetLocked() {
	p.gen++
	p.overviewGen++
	p.computerID = ""
	p.computerName = ""
	p.overview = nil
	p.loading = false
	p.policyBusy = false
	p.decisionBusyID = ""
	p.errMsg = ""
	p.detailOpen = false
	p.disableConfirm = false
	p.abortConfirm = false
	p.abortDecisionID = ""
}

// ResetPrivacyRouterForHostChange drops host-scoped RAM-only Privacy Airlock state.
func (s *Screen) ResetPrivacyRouterForHostChange() {
	s.mu.Lock()
	s.privacyRouter.lastClient = s.clientLocked()
	s.privacyRouter.resetLocked()
	s.mu.Unlock()
	s.notify()
}

func (s *Screen) clientLocked() *api.Client {
	if s.deps.Client != nil {
		return s.deps.Client
	}
	if s.deps.Store != nil {
		return s.deps.Store.Client()
	}
	return nil
}

func (s *Screen) syncPrivacyRouterClientChanged() {
	cl := s.client()
	s.mu.Lock()
	changed := s.privacyRouter.lastClient != nil && s.privacyRouter.lastClient != cl
	s.privacyRouter.lastClient = cl
	if changed {
		s.privacyRouter.resetLocked()
	}
	s.mu.Unlock()
}

// OpenPrivacyRouter presents the full-height Privacy Airlock & Savings detail sheet.
func (s *Screen) OpenPrivacyRouter() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.privacyRouter.detailOpen = true
	s.privacyRouter.errMsg = ""
	needLoad := s.privacyRouter.overview == nil && !s.privacyRouter.loading
	s.mu.Unlock()
	s.notify()
	if needLoad {
		s.refreshPrivacyRouterAsync()
	}
}

// ClosePrivacyRouter dismisses the detail sheet.
func (s *Screen) ClosePrivacyRouter() {
	s.mu.Lock()
	s.privacyRouter.detailOpen = false
	s.privacyRouter.disableConfirm = false
	s.privacyRouter.abortConfirm = false
	s.mu.Unlock()
	s.notify()
}

// IsPrivacyRouterOpen reports whether the Privacy Airlock & Savings detail sheet is open.
func (s *Screen) IsPrivacyRouterOpen() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.privacyRouter.detailOpen
}

func (s *Screen) refreshPrivacyRouterAsync() {
	cl := s.client()
	tid := s.tenantID()
	if cl == nil || tid == "" {
		return
	}
	s.mu.Lock()
	if s.closed || s.privacyRouter.loading {
		s.mu.Unlock()
		return
	}
	s.privacyRouter.overviewGen++
	ovGen := s.privacyRouter.overviewGen
	resetGen := s.privacyRouter.gen
	s.privacyRouter.loading = true
	s.privacyRouter.errMsg = ""
	existingCompID := s.privacyRouter.computerID
	existingCompName := s.privacyRouter.computerName
	s.mu.Unlock()
	s.notify()

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		compID := existingCompID
		compName := existingCompName
		if compID == "" {
			comps, err := cl.ListLocalComputers(ctx, tid)
			if err != nil {
				s.mu.Lock()
				if !s.closed && s.privacyRouter.gen == resetGen && s.privacyRouter.overviewGen == ovGen && s.clientLocked() == cl {
					s.privacyRouter.loading = false
					s.privacyRouter.errMsg = api.PresentError(err)
				}
				s.mu.Unlock()
				s.notify()
				return
			}
			compID, compName = pickPrimaryComputer(comps)
		}
		if compID == "" {
			s.mu.Lock()
			if !s.closed && s.privacyRouter.gen == resetGen && s.privacyRouter.overviewGen == ovGen && s.clientLocked() == cl {
				s.privacyRouter.loading = false
				s.privacyRouter.overview = nil
			}
			s.mu.Unlock()
			s.notify()
			return
		}
		ov, err := cl.GetPrivacyRouterOverview(ctx, tid, compID)
		s.mu.Lock()
		if s.closed || s.privacyRouter.gen != resetGen || s.privacyRouter.overviewGen != ovGen || s.clientLocked() != cl {
			s.mu.Unlock()
			return
		}
		s.privacyRouter.loading = false
		if err != nil {
			s.privacyRouter.errMsg = api.PresentError(err)
		} else {
			cp := ov
			s.privacyRouter.computerID = compID
			s.privacyRouter.computerName = compName
			s.privacyRouter.overview = &cp
			s.privacyRouter.errMsg = ""
		}
		s.mu.Unlock()
		s.notify()
	}()
}

func pickPrimaryComputer(comps []api.LocalComputer) (string, string) {
	if len(comps) == 0 {
		return "", ""
	}
	for _, c := range comps {
		if strings.EqualFold(strings.TrimSpace(c.Status), "online") && strings.TrimSpace(c.ComputerID) != "" {
			return c.ComputerID, c.DisplayName
		}
	}
	return comps[0].ComputerID, comps[0].DisplayName
}

func (s *Screen) updatePrivacyPolicyAsync(patch api.PrivacyPolicyPatch) {
	cl := s.client()
	tid := s.tenantID()
	s.mu.Lock()
	cid := s.privacyRouter.computerID
	if s.closed || cl == nil || tid == "" || cid == "" || s.privacyRouter.policyBusy {
		s.mu.Unlock()
		return
	}
	gen := s.privacyRouter.gen
	s.privacyRouter.policyBusy = true
	s.privacyRouter.errMsg = ""
	s.mu.Unlock()
	s.notify()

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		pol, err := cl.UpdatePrivacyRouterPolicy(ctx, tid, cid, patch)
		s.mu.Lock()
		if s.closed || s.privacyRouter.gen != gen || s.clientLocked() != cl {
			s.mu.Unlock()
			return
		}
		s.privacyRouter.policyBusy = false
		if err != nil {
			s.privacyRouter.errMsg = api.PresentError(err)
			s.mu.Unlock()
			s.notify()
			return
		}
		if s.privacyRouter.overview != nil {
			cp := *s.privacyRouter.overview
			cp.Policy = pol
			s.privacyRouter.overview = &cp
		}
		s.mu.Unlock()
		if s.deps.ShowToast != nil {
			s.deps.ShowToast(i18n.Tf("privacy.policy_saved_toast", map[string]any{
				"mode": privacyModeLabel(pol.Mode),
			}))
		}
		s.notify()
	}()
}

func (s *Screen) submitPrivacyDecisionAsync(decisionID string, choice api.PrivacyDecisionChoice) {
	cl := s.client()
	tid := s.tenantID()
	s.mu.Lock()
	cid := s.privacyRouter.computerID
	if s.closed || cl == nil || tid == "" || cid == "" || strings.TrimSpace(decisionID) == "" || s.privacyRouter.decisionBusyID != "" {
		s.mu.Unlock()
		return
	}
	gen := s.privacyRouter.gen
	s.privacyRouter.decisionBusyID = decisionID
	s.privacyRouter.errMsg = ""
	s.mu.Unlock()
	s.notify()

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		err := cl.SubmitPrivacyRouterDecision(ctx, tid, cid, decisionID, choice)
		s.mu.Lock()
		if s.closed || s.privacyRouter.gen != gen || s.clientLocked() != cl {
			s.mu.Unlock()
			return
		}
		s.privacyRouter.decisionBusyID = ""
		if err != nil {
			s.privacyRouter.errMsg = api.PresentError(err)
			s.mu.Unlock()
			s.notify()
			return
		}
		if s.privacyRouter.overview != nil {
			cp := *s.privacyRouter.overview
			rem := make([]api.PendingAirlockDecision, 0, len(cp.PendingDecisions))
			for _, d := range cp.PendingDecisions {
				if d.DecisionID != decisionID {
					rem = append(rem, d)
				}
			}
			cp.PendingDecisions = rem
			s.privacyRouter.overview = &cp
		}
		s.mu.Unlock()
		if s.deps.ShowToast != nil {
			s.deps.ShowToast(i18n.T("privacy.decision_sent_toast"))
		}
		s.notify()
	}()
}

// viewPrivacyRouterPreferencesCard renders the compact Privacy Airlock minimal
// policy toggle, monthly local offload savings cockpit, and pending decision badge
// inside Settings -> Preferences (keeping settings_overview goldens unchanged).
func (s *Screen) viewPrivacyRouterPreferencesCard(c *ui.Context) {
	t := c.Theme()
	ex := theme.Extra(t)

	s.mu.Lock()
	ov := s.privacyRouter.overview
	compName := s.privacyRouter.computerName
	loading := s.privacyRouter.loading
	policyBusy := s.privacyRouter.policyBusy
	decisionBusyID := s.privacyRouter.decisionBusyID
	errMsg := s.privacyRouter.errMsg
	s.mu.Unlock()

	sub := i18n.T("privacy.card_subtitle")
	if compName != "" {
		sub = i18n.Tf("privacy.card_subtitle_host", map[string]any{"host": compName})
	}

	components.SectionCard(c, i18n.T("privacy.card_title"), sub, func() {
		if ov != nil {
			components.StatusDotPill(c, privacyModeLabel(ov.Policy.Mode), privacyModeTone(ov.Policy.Mode))
		} else if loading {
			components.StatusPill(c, i18n.T("common.syncing"), components.ToneNeutral)
		}
	}, func() {
		if errMsg != "" {
			components.StatusBanner(c, components.ToneDanger, errMsg, i18n.T("common.retry"), func() {
				s.refreshPrivacyRouterAsync()
			})
		}

		if ov == nil {
			ui.Text(c, i18n.T("privacy.empty_body")).FontSize(12.5).LineHeight(1.4).TextColor(t.TextMuted)
			btn := components.SecondaryTouchButton(c, i18n.T("privacy.load_btn"), loading || s.client() == nil)
			btn.FillWidth()
			if btn.Clicked() {
				s.refreshPrivacyRouterAsync()
			}
			return
		}

		// 1. Compact monthly savings summary strip.
		s.viewSavingsMetricGrid(c, ov.Savings)

		// 2. Minimal Airlock policy mode switcher (standard / strict / permissive / off).
		components.InsetDivider(c, 0)
		ui.Text(c, i18n.T("privacy.policy_mode_label")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
		ui.Row(c).FillWidth().Gap(6).Children(func() {
			for _, mode := range api.AllPrivacyPolicyModes {
				active := ov.Policy.Mode == mode
				bg := ex.MutedBg
				fg := t.Text
				bdr := ex.SubtleBorder
				if active {
					if mode == api.PrivacyPolicyModeOff {
						bg = ex.DangerTint
						fg = t.Danger
						bdr = t.Danger
					} else {
						bg = ex.DockActivePill
						fg = ex.DockActiveText
						bdr = ex.DockActivePill
					}
				}
				pill := ui.Row(c.Key("pr_mode_"+string(mode))).Grow(1).Basis(0).
					MinHeight(theme.TouchTarget).Padding(6, 4).Radius(10).
					Background(bg).Border(1, bdr).
					AlignItems(ui.Center).Justify(ui.Center).
					Role(ui.RoleButton).Label(privacyModeLabel(mode)).Disabled(policyBusy)
				pill.Children(func() {
					ui.Text(c, privacyModeLabel(mode)).FontSize(11.5).FontWeight(600).TextColor(fg).MaxLines(1)
				})
				if pill.Clicked() && !active {
					chosen := mode
					if chosen == api.PrivacyPolicyModeOff {
						s.mu.Lock()
						s.privacyRouter.disableConfirm = true
						s.mu.Unlock()
						s.notify()
					} else {
						s.updatePrivacyPolicyAsync(api.PrivacyPolicyPatch{Mode: &chosen})
					}
				}
			}
		})

		// Local classifier toggle.
		clsOn := ov.Policy.LocalClassifierEnabled
		ui.Row(c).FillWidth().MinHeight(theme.TouchTarget).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Column(c).Grow(1).Basis(0).Gap(1).Children(func() {
				ui.Text(c, i18n.T("privacy.classifier_label")).FontSize(13).FontWeight(600).TextColor(t.Text)
				ui.Text(c, i18n.T("privacy.classifier_sub")).FontSize(11.5).TextColor(t.TextMuted)
			})
			sw := mobile.Switch(c, &clsOn).Label(i18n.T("privacy.classifier_label"))
			if sw.Changed() && !policyBusy {
				next := clsOn
				s.updatePrivacyPolicyAsync(api.PrivacyPolicyPatch{LocalClassifierEnabled: &next})
			}
		})

		// Desktop-managed glossary badge (count only, zero raw terms kept on mobile).
		ui.Row(c).FillWidth().Padding(8, 10).Radius(10).Background(ex.MutedBg).
			AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Row(c).AlignItems(ui.Center).Gap(6).Grow(1).Basis(0).Children(func() {
				theme.IconBox(c, 14, t.TextMuted, theme.IconLock)
				ui.Text(c, i18n.Tf("privacy.glossary_count_note", map[string]any{
					"count": ov.GlossaryCount,
				})).FontSize(11.5).TextColor(t.TextMuted).MaxLines(2)
			})
		})

		// Pending Airlock decisions (inline if present).
		if len(ov.PendingDecisions) > 0 {
			components.InsetDivider(c, 0)
			s.viewPendingAirlockDecisionCard(c, ov.PendingDecisions[0], decisionBusyID == ov.PendingDecisions[0].DecisionID)
		}

		// Footer buttons: Open full cockpit + Refresh.
		ui.Row(c).FillWidth().Gap(8).Children(func() {
			openBtn := components.SecondaryTouchButton(c, i18n.T("privacy.open_detail_btn"), false)
			openBtn.Grow(1).Basis(0)
			if openBtn.Clicked() {
				s.OpenPrivacyRouter()
			}
			refBtn := components.CompactIconButton(c, i18n.T("common.refresh"), theme.IconRefresh, loading)
			if refBtn.Clicked() {
				s.refreshPrivacyRouterAsync()
			}
		})

		ui.Text(c, i18n.T("privacy.ram_only_footnote")).FontSize(11).LineHeight(1.35).TextColor(ex.TextSubtle)
	})
}

func (s *Screen) viewSavingsMetricGrid(c *ui.Context, sav api.SavingsCockpitSnapshot) {
	t := c.Theme()
	ex := theme.Extra(t)

	ratio := sav.LocalOffloadRatioPct
	if ratio < 0 {
		ratio = 0
	}
	if ratio > 100 {
		ratio = 100
	}

	savedLabel := fmt.Sprintf("$%.2f", sav.MonthSavedUSD)
	offloadLabel := fmt.Sprintf("%.0f%%", ratio)
	tokensLabel := formatCompactTokens(sav.TotalSavedTokens)
	savedColor := t.Success
	if sav.TotalLocalCalls+sav.TotalCloudCalls == 0 {
		savedLabel = "—"
		offloadLabel = "—"
		tokensLabel = "—"
		savedColor = t.TextMuted
	}

	ui.Column(c).FillWidth().Gap(8).Children(func() {
		ui.Row(c).FillWidth().Gap(8).Children(func() {
			savingsStatTile(c, i18n.T("privacy.stat_saved_month"), savedLabel, savedColor)
			savingsStatTile(c, i18n.T("privacy.stat_offload_pct"), offloadLabel, t.Text)
			savingsStatTile(c, i18n.T("privacy.stat_tokens_saved"), tokensLabel, t.Text)
		})
		// Progress bar for local offload ratio.
		ui.Box(c).FillWidth().Height(7).Radius(4).Background(ex.MutedBg).Draw(func(p *ui.Painter, r ui.Rect) {
			p.Fill(r, ex.MutedBg, 3.5)
			fw := r.W * float32(ratio/100.0)
			if fw > 0 {
				if fw < 7 {
					fw = 7
				}
				p.Fill(ui.Rect{X: r.X, Y: r.Y, W: fw, H: r.H}, t.Success, 3.5)
			}
		})
		ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(6).Children(func() {
			ui.Text(c, i18n.Tf("privacy.calls_summary", map[string]any{
				"local": sav.TotalLocalCalls,
				"cloud": sav.TotalCloudCalls,
			})).FontSize(11).TextColor(t.TextMuted).MaxLines(1)
			if sav.TotalCloudCalls > 0 || sav.MonthCloudSpentUSD > 0 {
				ui.Text(c, i18n.Tf("privacy.cloud_spent", map[string]any{
					"usd": fmt.Sprintf("$%.2f", sav.MonthCloudSpentUSD),
				})).FontSize(11).TextColor(ex.TextSubtle).MaxLines(1)
			}
		})
	})
}

func savingsStatTile(c *ui.Context, label, value string, valColor ui.Color) {
	t := c.Theme()
	ex := theme.Extra(t)
	ui.Column(c).Grow(1).Basis(0).Padding(9, 10).Radius(12).
		Background(ex.MutedBg).Border(0.75, ex.SubtleBorder).Gap(2).Children(func() {
		ui.Text(c, value).FontSize(16).Bold().LetterSpacing(-0.2).TextColor(valColor).MaxLines(1)
		ui.Text(c, label).FontSize(10.5).TextColor(t.TextMuted).MaxLines(1)
	})
}

func (s *Screen) viewPendingAirlockDecisionCard(c *ui.Context, dec api.PendingAirlockDecision, busy bool) {
	t := c.Theme()
	ex := theme.Extra(t)
	ui.Column(c.Key("pad_"+dec.DecisionID)).FillWidth().Padding(10, 12).Radius(12).
		Background(ex.WarnTint).Border(1, t.Warning.Alpha(0.35)).Gap(7).Children(func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(6).Children(func() {
			components.StatusDotPill(c, i18n.T("privacy.pending_decision_badge"), components.ToneWarning)
			if dec.Endpoint != "" {
				ui.Text(c, dec.Endpoint).FontSize(10.5).TextColor(t.TextMuted).MaxLines(1)
			}
		})
		if dec.Reason != "" {
			ui.Text(c, dec.Reason).FontSize(12.5).LineHeight(1.38).TextColor(t.Text)
		}
		if len(dec.EntityCounts) > 0 {
			keys := make([]string, 0, len(dec.EntityCounts))
			for k := range dec.EntityCounts {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
				for _, k := range keys {
					components.StatusPill(c, fmt.Sprintf("%s: %d", k, dec.EntityCounts[k]), components.ToneWarning)
				}
			})
		}
		ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
			pBtn := components.CompactPrimaryButton(c, i18n.T("privacy.choice_pseudonymize"), theme.IconShield, busy)
			pBtn.MinHeight(theme.TouchTarget)
			if pBtn.Clicked() {
				s.submitPrivacyDecisionAsync(dec.DecisionID, api.PrivacyDecisionPseudonymize)
			}
			lBtn := components.CompactSecondaryButton(c, i18n.T("privacy.choice_local"), nil, busy)
			lBtn.MinHeight(theme.TouchTarget)
			if lBtn.Clicked() {
				s.submitPrivacyDecisionAsync(dec.DecisionID, api.PrivacyDecisionFallback)
			}
			aBtn := components.CompactSecondaryButton(c, i18n.T("privacy.choice_abort"), nil, busy)
			aBtn.MinHeight(theme.TouchTarget)
			if aBtn.Clicked() {
				s.mu.Lock()
				s.privacyRouter.abortDecisionID = dec.DecisionID
				s.privacyRouter.abortConfirm = true
				s.mu.Unlock()
				s.notify()
			}
		})
	})
}

func (s *Screen) viewPrivacyRouterSheets(c *ui.Context) {
	s.mu.Lock()
	wantDetail := s.privacyRouter.detailOpen
	wantDisable := s.privacyRouter.disableConfirm
	wantAbort := s.privacyRouter.abortConfirm
	abortID := s.privacyRouter.abortDecisionID
	s.mu.Unlock()

	s.privacyRouter.detailSheetOpen = wantDetail
	mobile.Sheet(c, &s.privacyRouter.detailSheetOpen, mobile.SheetOptions{
		Detents: []float32{0.88, 0.96},
		Label:   i18n.T("privacy.card_title"),
	}, func() {
		s.ViewPrivacyRouterContent(c, true)
	})
	if wantDetail && !s.privacyRouter.detailSheetOpen {
		s.ClosePrivacyRouter()
	}

	s.privacyRouter.disableSheetOpen = wantDisable
	components.ActionSheet(c, &s.privacyRouter.disableSheetOpen, mobile.ActionSheetOptions{
		Title:   i18n.T("privacy.disable_confirm_title"),
		Message: i18n.T("privacy.disable_confirm_msg"),
		Cancel:  i18n.T("common.cancel"),
	}, mobile.Action{
		Label:       i18n.T("privacy.disable_confirm_action"),
		Destructive: true,
		OnTap: func() {
			s.mu.Lock()
			s.privacyRouter.disableConfirm = false
			s.mu.Unlock()
			off := api.PrivacyPolicyModeOff
			s.updatePrivacyPolicyAsync(api.PrivacyPolicyPatch{Mode: &off})
		},
	})
	if wantDisable && !s.privacyRouter.disableSheetOpen {
		s.mu.Lock()
		s.privacyRouter.disableConfirm = false
		s.mu.Unlock()
	}

	s.privacyRouter.abortSheetOpen = wantAbort
	components.ActionSheet(c, &s.privacyRouter.abortSheetOpen, mobile.ActionSheetOptions{
		Title:   i18n.T("privacy.abort_confirm_title"),
		Message: i18n.T("privacy.abort_confirm_msg"),
		Cancel:  i18n.T("common.cancel"),
	}, mobile.Action{
		Label:       i18n.T("privacy.abort_confirm_action"),
		Destructive: true,
		OnTap: func() {
			s.mu.Lock()
			s.privacyRouter.abortConfirm = false
			s.mu.Unlock()
			s.submitPrivacyDecisionAsync(abortID, api.PrivacyDecisionAbort)
		},
	})
	if wantAbort && !s.privacyRouter.abortSheetOpen {
		s.mu.Lock()
		s.privacyRouter.abortConfirm = false
		s.mu.Unlock()
	}
}

// ViewPrivacyRouterContent renders the full-height Privacy Airlock & Savings
// cockpit sheet body (shared with headless visual preview tests).
func (s *Screen) ViewPrivacyRouterContent(c *ui.Context, showClose bool) {
	t := c.Theme()
	ex := theme.Extra(t)
	m := layout.Of(c)

	s.mu.Lock()
	ov := s.privacyRouter.overview
	compName := s.privacyRouter.computerName
	loading := s.privacyRouter.loading
	decisionBusyID := s.privacyRouter.decisionBusyID
	errMsg := s.privacyRouter.errMsg
	s.mu.Unlock()

	ui.Column(c).Fill().Background(t.Background).Children(func() {
		layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
			ui.Row(c).FillWidth().Padding(12, 16, 10, 16).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
				ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
					ui.Text(c, i18n.T("privacy.card_title")).FontSize(18).Bold().LetterSpacing(-0.2).TextColor(t.Text).MaxLines(1)
					sub := i18n.T("privacy.card_subtitle")
					if compName != "" && ov != nil && ov.Savings.MonthKey != "" {
						sub = fmt.Sprintf("%s · %s", compName, ov.Savings.MonthKey)
					}
					ui.Text(c, sub).FontSize(12).TextColor(t.TextMuted).MaxLines(1)
				})
				ui.Row(c).AlignItems(ui.Center).Gap(6).Shrink(0).Children(func() {
					refBtn := components.CompactIconButton(c, i18n.T("common.refresh"), theme.IconRefresh, loading)
					if refBtn.Clicked() {
						s.refreshPrivacyRouterAsync()
					}
					if showClose {
						clsBtn := components.CompactIconButton(c, i18n.T("common.close"), theme.IconClose, false)
						if clsBtn.Clicked() {
							s.privacyRouter.detailSheetOpen = false
							s.ClosePrivacyRouter()
						}
					}
				})
			})
		})
		ui.Divider(c)

		ui.Scroll(c).FillWidth().Grow(1).Basis(0).TrackScroll(&s.privacyRouter.scroll).Children(func() {
			layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
				ui.Column(c).FillWidth().Padding(14, 16, 32, 16).Gap(12).Children(func() {
					if errMsg != "" {
						components.StatusBanner(c, components.ToneDanger, errMsg, i18n.T("common.retry"), func() {
							s.refreshPrivacyRouterAsync()
						})
					}
					if ov == nil {
						components.EmptyState(c, theme.IconShield, i18n.T("privacy.card_title"),
							i18n.T("privacy.empty_body"), i18n.T("privacy.load_btn"), func() {
								s.refreshPrivacyRouterAsync()
							})
						return
					}

					// Savings cockpit card
					refModel := ov.Savings.ReferenceModelID
					if refModel == "" {
						refModel = "—"
					}
					components.SectionCard(c, i18n.T("privacy.savings_title"),
						i18n.Tf("privacy.savings_ref_model", map[string]any{"model": refModel}),
						func() {
							components.StatusDotPill(c, privacyModeLabel(ov.Policy.Mode), privacyModeTone(ov.Policy.Mode))
						}, func() {
							s.viewSavingsMetricGrid(c, ov.Savings)
							if len(ov.Savings.PerTask) > 0 {
								components.InsetDivider(c, 0)
								ui.Text(c, i18n.T("privacy.per_task_title")).FontSize(11.5).FontWeight(600).TextColor(t.TextMuted)
								for _, row := range ov.Savings.PerTask {
									ui.Row(c.Key("pt_"+row.TaskKind)).FillWidth().Padding(6, 8).Radius(8).Background(ex.MutedBg).
										AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
										ui.Column(c).Grow(1).Basis(0).Gap(1).Children(func() {
											ui.Text(c, formatTaskKindLabel(row.TaskKind)).FontSize(12.5).FontWeight(600).TextColor(t.Text).MaxLines(1)
											ui.Text(c, i18n.Tf("privacy.calls_summary", map[string]any{
												"local": row.LocalCalls,
												"cloud": row.CloudCalls,
											})).FontSize(10.5).TextColor(t.TextMuted).MaxLines(1)
										})
										rowSaved := "—"
										rowColor := t.TextMuted
										if row.SavedUSD > 0 {
											rowSaved = fmt.Sprintf("-$%.2f", row.SavedUSD)
											rowColor = t.Success
										}
										ui.Text(c, rowSaved).FontSize(13).Bold().TextColor(rowColor).Shrink(0)
									})
								}
							}
						})

					// Session audit summary
					components.SectionCard(c, i18n.T("privacy.audit_title"), i18n.T("privacy.audit_sub"), nil, func() {
						ui.Row(c).FillWidth().Gap(8).Children(func() {
							savingsStatTile(c, i18n.T("privacy.audit_masked"), fmt.Sprintf("%d", ov.SessionAudit.TotalMasked), t.Text)
							savingsStatTile(c, i18n.T("privacy.audit_rehydrated"), fmt.Sprintf("%d", ov.SessionAudit.TotalRehydrated), t.Text)
							savingsStatTile(c, i18n.T("privacy.audit_blocked"), fmt.Sprintf("%d", ov.SessionAudit.BlockedCount), t.Warning)
						})
						ui.Text(c, i18n.Tf("privacy.glossary_count_note", map[string]any{
							"count": ov.GlossaryCount,
						})).FontSize(11.5).TextColor(t.TextMuted)
					})

					// All pending Airlock decisions
					if len(ov.PendingDecisions) > 0 {
						components.SectionCard(c, i18n.T("privacy.pending_section_title"),
							i18n.Tf("privacy.pending_count_sub", map[string]any{"count": len(ov.PendingDecisions)}),
							nil, func() {
								for _, d := range ov.PendingDecisions {
									s.viewPendingAirlockDecisionCard(c, d, decisionBusyID == d.DecisionID)
								}
							})
					}

					// Desktop-only controls disclosure
					ui.Text(c, i18n.T("privacy.desktop_only_hint")).FontSize(11.5).LineHeight(1.4).TextColor(ex.TextSubtle)
					ui.Text(c, i18n.T("privacy.ram_only_footnote")).FontSize(11).LineHeight(1.38).TextColor(ex.TextSubtle)
				})
			})
		})
	})
}

func privacyModeLabel(mode api.PrivacyPolicyMode) string {
	switch mode {
	case api.PrivacyPolicyModeStrict:
		return i18n.T("privacy.mode_strict")
	case api.PrivacyPolicyModePermissive:
		return i18n.T("privacy.mode_permissive")
	case api.PrivacyPolicyModeOff:
		return i18n.T("privacy.mode_off")
	default:
		return i18n.T("privacy.mode_standard")
	}
}

func privacyModeTone(mode api.PrivacyPolicyMode) components.Tone {
	switch mode {
	case api.PrivacyPolicyModeStrict:
		return components.ToneSuccess
	case api.PrivacyPolicyModePermissive:
		return components.ToneWarning
	case api.PrivacyPolicyModeOff:
		return components.ToneDanger
	default:
		return components.ToneInfo
	}
}

func formatCompactTokens(n int64) string {
	switch {
	case n >= 1_000_000:
		return fmt.Sprintf("%.2fM", float64(n)/1_000_000.0)
	case n >= 1_000:
		return fmt.Sprintf("%.1fk", float64(n)/1_000.0)
	default:
		return fmt.Sprintf("%d", n)
	}
}

func formatTaskKindLabel(kind string) string {
	parts := strings.Split(strings.ReplaceAll(kind, "-", "_"), "_")
	for i, p := range parts {
		if len(p) > 0 {
			parts[i] = strings.ToUpper(p[:1]) + p[1:]
		}
	}
	return strings.Join(parts, " ")
}
