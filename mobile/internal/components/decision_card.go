package components

import (
	"encoding/json"
	"fmt"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/editor"
	"github.com/egoist/mygo/ui/netimage"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

// DecisionCardCallbacks routes decision actions and deep-links to settings/compute/zoom.
type DecisionCardCallbacks struct {
	ResolveURL         func(path string) string
	OnDecide           func(roomID, decisionID string, req api.DecisionRequest)
	OnOpenSettingsKey  func(kind, key string)           // provider_key / search_key / connection_auth
	OnOpenCompute      func(computerID, section string) // browser_connection / computer_permission
	OnZoomImage        func(url, title string)
	OnJumpToRoom       func(roomID string)
	TriageCard         func(card api.DecisionRequestedMessageCard) *edgemodel.DecisionTriageResult
	ShowSourceRoomChip bool
	// CurrentActorID identifies the active Human actor in the current tenant;
	// required (fail-closed) to approve/deny cli_action_confirmation cards.
	CurrentActorID string
	// Now optionally overrides wall-clock time for deterministic expiration checks.
	Now func() time.Time
	// OnExpireNotify triggers a UI refresh when a pending card's expiration timer fires.
	OnExpireNotify func()
}

// DecisionCardState holds per-decision interactive form & busy state across frames.
type DecisionCardState struct {
	mu            sync.Mutex
	busyAction    string // "", "approve", "deny", "submit", "connected", "done", "skipped"
	errorMsg      string
	denyExpanded  bool
	denyReason    string
	denyReasonErr bool
	selectedConn  string
	linksInput    string
	// Question card answers keyed by question ID.
	singleChoice map[string]string
	multiChoice  map[string]map[string]bool
	textAnswer   map[string]string
	// Cached editor.DiffState per patch string so diff buffers are not rebuilt every frame.
	diffPatch string
	diffState *editor.DiffState
	// Cached Scenario C on-device commute risk triage result per card revision.
	triageKey    string
	triageResult *edgemodel.DecisionTriageResult
	// Two-step confirmation arming for High-Risk decisions inside DecisionCardView.
	highRiskArmedAction       string
	highRiskArmedReq          api.DecisionRequest
	highRiskArmedTitle        string
	highRiskArmedConfirmLabel string
	// Layer 3 untrusted agent rationale disclosure (collapsed by default).
	rationaleExpanded bool
	// Precision expiration timer for pending cards carrying expires_at.
	expireTimer       *time.Timer
	expireTarget      time.Time
	expireScheduledAt time.Time
}

// SetBusy marks a decision action in flight (or clears it when empty) to prevent duplicate taps.
func (s *DecisionCardState) SetBusy(action string) {
	s.mu.Lock()
	s.busyAction = action
	if action != "" {
		s.errorMsg = ""
		s.highRiskArmedAction = ""
		s.highRiskArmedReq = api.DecisionRequest{}
		s.highRiskArmedTitle = ""
		s.highRiskArmedConfirmLabel = ""
	}
	s.mu.Unlock()
}

// StopTimers cancels any pending expiration timer held by this card state.
func (s *DecisionCardState) StopTimers() {
	if s == nil {
		return
	}
	s.mu.Lock()
	if s.expireTimer != nil {
		s.expireTimer.Stop()
		s.expireTimer = nil
		s.expireTarget = time.Time{}
		s.expireScheduledAt = time.Time{}
	}
	s.mu.Unlock()
}

func (s *DecisionCardState) clearHighRiskArm() {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.highRiskArmedAction = ""
	s.highRiskArmedReq = api.DecisionRequest{}
	s.highRiskArmedTitle = ""
	s.highRiskArmedConfirmLabel = ""
	s.mu.Unlock()
}

func (s *DecisionCardState) armHighRisk(action string, req api.DecisionRequest, title, confirmLabel string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.highRiskArmedAction = action
	s.highRiskArmedReq = req
	s.highRiskArmedTitle = title
	s.highRiskArmedConfirmLabel = confirmLabel
	s.mu.Unlock()
}

func (s *DecisionCardState) isRationaleExpanded() bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.rationaleExpanded
}

func (s *DecisionCardState) toggleRationaleExpanded() {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.rationaleExpanded = !s.rationaleExpanded
	s.mu.Unlock()
}

func (s *DecisionCardState) syncExpirationTimer(card api.DecisionRequestedMessageCard, now time.Time, notify func()) {
	if s == nil {
		return
	}
	if notify == nil || !isPendingDecision(card.Status) || card.ExpiresAt == nil || card.ExpiresAt.IsZero() {
		s.StopTimers()
		return
	}
	delay, ok := NextExpirationTickDelay(card.ExpiresAt, now)
	if !ok {
		s.StopTimers()
		return
	}
	target := *card.ExpiresAt
	scheduledAt := now.Add(delay)

	s.mu.Lock()
	if s.expireTimer != nil && s.expireTarget.Equal(target) && now.Before(s.expireScheduledAt) {
		s.mu.Unlock()
		return
	}
	if s.expireTimer != nil {
		s.expireTimer.Stop()
		s.expireTimer = nil
	}
	s.expireTarget = target
	s.expireScheduledAt = scheduledAt
	var created *time.Timer
	created = time.AfterFunc(delay, func() {
		s.mu.Lock()
		active := s.expireTimer == created
		if active {
			s.expireTimer = nil
			s.expireScheduledAt = time.Time{}
		}
		s.mu.Unlock()
		if active {
			notify()
		}
	})
	s.expireTimer = created
	s.mu.Unlock()
}

// BusyAction returns the in-flight action label, or empty if idle.
func (s *DecisionCardState) BusyAction() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.busyAction
}

// SetError stores an inline submission error message on the card (or clears it when empty).
func (s *DecisionCardState) SetError(msg string) {
	s.mu.Lock()
	s.errorMsg = strings.TrimSpace(msg)
	s.mu.Unlock()
}

// Error returns the latest inline submission error message, or empty if none.
func (s *DecisionCardState) Error() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.errorMsg
}

func (s *DecisionCardState) ensureMaps() {
	if s.singleChoice == nil {
		s.singleChoice = map[string]string{}
	}
	if s.multiChoice == nil {
		s.multiChoice = map[string]map[string]bool{}
	}
	if s.textAnswer == nil {
		s.textAnswer = map[string]string{}
	}
}

func (s *DecisionCardState) diffForPatch(patch string) *editor.DiffState {
	if s.diffState != nil && s.diffPatch == patch {
		return s.diffState
	}
	oldText, newText := reconstructUnifiedPatchSides(patch)
	ds := &editor.DiffState{
		Old:           editor.NewBuffer(oldText),
		New:           editor.NewBuffer(newText),
		Layout:        editor.DiffUnified,
		FitContent:    true,
		Wrap:          true,
		NoLineNumbers: false,
	}
	s.diffPatch = patch
	s.diffState = ds
	return ds
}

func reconstructUnifiedPatchSides(patch string) (oldText, newText string) {
	files, err := editor.ParsePatch(patch)
	if err != nil || len(files) == 0 {
		return "", patch
	}
	var oldLines, newLines []string
	for _, f := range files {
		for _, h := range f.Hunks {
			for _, line := range h.Lines {
				if line == "" {
					continue
				}
				switch line[0] {
				case ' ':
					oldLines = append(oldLines, line[1:])
					newLines = append(newLines, line[1:])
				case '-':
					oldLines = append(oldLines, line[1:])
				case '+':
					newLines = append(newLines, line[1:])
				}
			}
		}
	}
	return strings.Join(oldLines, "\n"), strings.Join(newLines, "\n")
}

func (s *DecisionCardState) triageForCard(card api.DecisionRequestedMessageCard, fn func(api.DecisionRequestedMessageCard) *edgemodel.DecisionTriageResult) *edgemodel.DecisionTriageResult {
	if fn == nil {
		return nil
	}
	key := fmt.Sprintf("%s:%d:%s", card.DecisionID, card.Version, card.Status)
	s.mu.Lock()
	if s.triageKey == key && s.triageResult != nil {
		res := s.triageResult
		s.mu.Unlock()
		return res
	}
	s.mu.Unlock()

	computed := fn(card)
	s.mu.Lock()
	s.triageKey = key
	s.triageResult = computed
	s.mu.Unlock()
	return computed
}

func (s *DecisionCardState) isHighRiskArmed() bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.highRiskArmedAction != ""
}

func isDecisionHighRisk(card api.DecisionRequestedMessageCard, st *DecisionCardState) bool {
	if card.Kind == "cli_action_confirmation" {
		resolved, _ := ParseCliActionConfirmation(card)
		return resolved.RequiresTwoStep
	}
	if st != nil {
		key := fmt.Sprintf("%s:%d:%s", card.DecisionID, card.Version, card.Status)
		st.mu.Lock()
		cached := st.triageResult
		sameKey := st.triageKey == key
		st.mu.Unlock()
		if sameKey && cached != nil && cached.Risk == edgemodel.RiskHigh {
			return true
		}
	}
	return edgemodel.TriageTeamHubDecisionFast(card).Risk == edgemodel.RiskHigh
}

func triggerCardApprove(
	roomID string,
	card api.DecisionRequestedMessageCard,
	st *DecisionCardState,
	actionKey string,
	req api.DecisionRequest,
	cb DecisionCardCallbacks,
) {
	if cb.OnDecide == nil {
		return
	}
	nowFn := cb.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	if IsDecisionExpired(card, nowFn()) {
		st.clearHighRiskArm()
		return
	}
	if card.Kind == "cli_action_confirmation" {
		resolved, ok := ParseCliActionConfirmation(card)
		if !ok || !resolved.ParseValid || !CanDecideCliAction(card, cb.CurrentActorID) {
			st.clearHighRiskArm()
			return
		}
		req.Remember = false
		req.ApprovalScope = ""
	}
	if isDecisionHighRisk(card, st) {
		HapticWarning()
		st.armHighRisk(actionKey, req, "", "")
		return
	}
	HapticSuccess()
	st.SetBusy(actionKey)
	cb.OnDecide(roomID, card.DecisionID, req)
}

func renderHighRiskConfirmBox(
	c *ui.Context,
	roomID string,
	card api.DecisionRequestedMessageCard,
	st *DecisionCardState,
	pending, busy bool,
	nowFn func() time.Time,
	cb DecisionCardCallbacks,
) {
	if !pending || st == nil {
		return
	}
	st.mu.Lock()
	armedAction := st.highRiskArmedAction
	armedReq := st.highRiskArmedReq
	armedTitle := st.highRiskArmedTitle
	armedConfirmLabel := st.highRiskArmedConfirmLabel
	st.mu.Unlock()
	if armedAction == "" {
		return
	}
	if card.Kind == "cli_action_confirmation" {
		resolved, ok := ParseCliActionConfirmation(card)
		if !ok || !resolved.ParseValid || !CanDecideCliAction(card, cb.CurrentActorID) {
			st.clearHighRiskArm()
			return
		}
	}
	t := c.Theme()
	ex := theme.Extra(t)
	note := i18n.T("decision.high_risk_confirm_note")
	if armedTitle != "" {
		note = i18n.Tf("decision.cli_action.arm_confirm_note", map[string]any{"title": armedTitle})
	}
	confirmLabel := i18n.T("decision.high_risk_confirm_btn")
	if armedConfirmLabel != "" {
		confirmLabel = armedConfirmLabel
	}
	ui.Column(c.Key("hr_confirm_"+card.DecisionID)).FillWidth().Padding(11, 13).Radius(14).
		Background(ex.DangerTint).Border(1, t.Danger.Alpha(0.42)).Gap(8).
		Role(ui.RoleAlert).Children(func() {
		ui.Text(c, note).FontSize(12.5).FontWeight(600).LineHeight(1.38).TextColor(t.Text)
		ui.Row(c).FillWidth().Gap(8).Children(func() {
			cancelBtn := SecondaryTouchButton(c, i18n.T("common.cancel"), busy)
			if cancelBtn.Clicked() {
				HapticLight()
				st.clearHighRiskArm()
			}
			confirmBtn := DangerTouchButton(c, confirmLabel, busy)
			confirmBtn.Grow(1).Basis(0)
			if confirmBtn.Clicked() && !busy && cb.OnDecide != nil {
				if IsDecisionExpired(card, nowFn()) {
					st.clearHighRiskArm()
					return
				}
				if card.Kind == "cli_action_confirmation" {
					resolved, ok := ParseCliActionConfirmation(card)
					if !ok || !resolved.ParseValid || !CanDecideCliAction(card, cb.CurrentActorID) {
						st.clearHighRiskArm()
						return
					}
					armedReq.Remember = false
					armedReq.ApprovalScope = ""
				}
				HapticWarning()
				st.SetBusy(armedAction)
				cb.OnDecide(roomID, card.DecisionID, armedReq)
			}
		})
	})
}

// EdgeTriageStrip renders a compact, glanceable commute risk triage card
// (SAFE / REVIEW / HIGH RISK badge + 1-to-3 bullets) shared by Decision Cards
// and herdr-core blocked terminal approvals.
func EdgeTriageStrip(c *ui.Context, res edgemodel.DecisionTriageResult) {
	t := c.Theme()
	ex := theme.Extra(t)
	tone := ToneSuccess
	badgeLbl := i18n.T("edge.triage.safe")
	switch res.Risk {
	case edgemodel.RiskHigh:
		tone = ToneDanger
		badgeLbl = i18n.T("edge.triage.high")
	case edgemodel.RiskReview:
		tone = ToneWarning
		badgeLbl = i18n.T("edge.triage.review")
	}
	bg, _ := toneColors(t, tone)
	ms := res.LatencyMs
	if ms < 1 {
		ms = 1
	}
	ui.Column(c).FillWidth().Padding(10, 12).Radius(14).Background(bg).
		Gap(5).
		Role(ui.RoleStatus).Label(i18n.Tf("edge.triage.a11y", map[string]any{"risk": badgeLbl})).Children(func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(6).Children(func() {
			StatusDotPill(c, badgeLbl, tone)
			ui.Text(c, i18n.Tf("edge.triage.meta", map[string]any{"ms": ms})).
				FontSize(11).FontWeight(500).TextColor(ex.TextSubtle).NoWrap()
		})
		for i, bullet := range res.Bullets {
			if i >= 3 {
				break
			}
			ui.Text(c, "\u2022 "+bullet).FontSize(12).LineHeight(1.32).TextColor(t.Text)
		}
	})
}

// DecisionCardView renders any of Linger's 14 typed DecisionRequestedMessageCard kinds
// with an editorial left-accent rail and refined action hierarchy.
func DecisionCardView(
	c *ui.Context,
	roomID, roomName string,
	card api.DecisionRequestedMessageCard,
	st *DecisionCardState,
	cb DecisionCardCallbacks,
) ui.Element {
	if st == nil {
		st = &DecisionCardState{}
	}
	st.ensureMaps()

	nowFn := cb.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	now := nowFn()

	t := c.Theme()
	ex := theme.Extra(t)
	effectiveStatus := EffectiveDecisionStatus(card, now)
	pending := isPendingDecision(effectiveStatus)
	expiredByClock := isPendingDecision(card.Status) && !pending
	st.syncExpirationTimer(card, now, cb.OnExpireNotify)
	if !pending {
		st.clearHighRiskArm()
	}

	busyAction := st.BusyAction()
	busy := busyAction != ""

	isCliAction := card.Kind == "cli_action_confirmation"
	var cliResolved CliActionResolved
	displayTitle := card.Title
	if isCliAction {
		cliResolved, _ = ParseCliActionConfirmation(card)
		displayTitle = cliResolved.Title
	}

	statusTone := ToneNeutral
	switch strings.ToLower(effectiveStatus) {
	case "pending", "open", "waiting", "requested":
		statusTone = ToneBrand
	case "approved", "succeeded", "answered", "consumed", "connected", "configured", "granted":
		statusTone = ToneSuccess
	case "denied", "failed", "expired":
		statusTone = ToneDanger
	case "executing", "authorizing":
		statusTone = ToneInfo
	}

	showSourceRoomChip := cb.ShowSourceRoomChip && roomName != "" && cb.OnJumpToRoom != nil
	topPad := float32(16)
	if showSourceRoomChip {
		topPad = 10
	}

	outer := ui.Column(c.Key(card.DecisionID)).FillWidth().Background(t.Surface).Radius(16).Clip().
		Padding(topPad, 16, 16, 16).Gap(11).
		Role(ui.RoleGroup).Label(i18n.Tf("decision.a11y_header", map[string]any{"kind": i18n.DecisionKindLabel(card.Kind), "title": displayTitle}))
	ApplyCardElevation(outer, t)

	return outer.Children(func() {
		// Header row: requester avatar + kind eyebrow + borderless status pill + optional room jump pill
		ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Row(c).Wrap().AlignItems(ui.Center).Gap(7).Grow(1).Basis(0).Children(func() {
				if card.Requester.DisplayName != "" {
					avatarName := card.Requester.DisplayName
					if isCliAction {
						avatarName = sanitizeCliActionSingleLine(avatarName, 80)
					}
					if avatarName != "" {
						AvatarBadge(c, avatarName, 22)
					}
				}
				ui.Text(c, i18n.DecisionKindLabel(card.Kind)).FontSize(12).FontWeight(600).
					LetterSpacing(0.15).TextColor(ex.TextSubtle).NoWrap()
				StatusDotPill(c, i18n.StatusLabel(effectiveStatus), statusTone)
			})
			if showSourceRoomChip {
				jump := ui.Row(c).MinHeight(theme.TouchTarget + 0.5).MinWidth(theme.TouchTarget).
					AlignItems(ui.Center).Justify(ui.End).Shrink(0).
					Role(ui.RoleButton).Label(i18n.Tf("decision.open_room", map[string]any{"name": roomName}))
				jump.Children(func() {
					bg := ex.MutedBg
					if jump.Pressed() {
						bg = t.SurfacePressed
					}
					ui.Row(c).Height(28).MaxWidth(156).Padding(0, 10).Radius(999).Background(bg).
						AlignItems(ui.Center).Gap(3.5).Children(func() {
						ui.Text(c, roomName).FontSize(12).FontWeight(600).TextColor(t.Text).
							MaxLines(1).Shrink(1)
						theme.IconBox(c, 11, t.TextMuted, theme.IconChevronRight)
					})
				})
				if jump.Clicked() {
					cb.OnJumpToRoom(roomID)
				}
			}
		})

		// Card title & requester intent (cli_action_confirmation uses Layer 1 authoritative
		// localized title strictly from action_code and never displays untrusted intent/rationale).
		ui.Column(c).FillWidth().Gap(4).Children(func() {
			ui.Text(c, displayTitle).FontSize(16).FontWeight(600).LetterSpacing(-0.22).LineHeight(1.3).TextColor(t.Text)
			if card.Requester.DisplayName != "" {
				if isCliAction {
					actorName := sanitizeCliActionSingleLine(card.Requester.DisplayName, 80)
					reqKey := "decision.requested_by"
					if strings.EqualFold(card.Requester.Kind, "agent") {
						reqKey = "decision.cli_action.requested_by_agent"
					}
					ui.Text(c, i18n.Tf(reqKey, map[string]any{"actor": actorName})).
						FontSize(12.5).LineHeight(1.38).TextColor(t.TextMuted)
				} else {
					meta := i18n.Tf("decision.requested_by", map[string]any{"actor": card.Requester.DisplayName})
					if card.Intent != "" && card.Intent != card.Title {
						meta += " · " + card.Intent
					}
					ui.Text(c, meta).FontSize(12.5).LineHeight(1.38).TextColor(t.TextMuted)
				}
			}
		})

		// Scenario C: On-device commute risk triage badge + 1-to-3 bullet summary.
		// Tier C cli_action_confirmation cards read server-frozen risk fields directly
		// in Layer 1 instead of running client heuristics.
		if pending && !isCliAction && cb.TriageCard != nil {
			if triage := st.triageForCard(card, cb.TriageCard); triage != nil {
				EdgeTriageStrip(c, *triage)
			}
		}

		// Kind-specific rich body & actions (all 14 real TeamHub decision kinds).
		switch card.Kind {
		case "cli_action_confirmation":
			renderCliActionConfirmationCard(c, roomID, card, cliResolved, st, pending, busy, busyAction, now, nowFn, cb)
		case "runtime_permission":
			renderRuntimePermissionCard(c, roomID, card, st, pending, busy, busyAction, cb)
		case "connector_write":
			renderConnectorWriteCard(c, roomID, card, st, pending, busy, busyAction, cb)
		case "question":
			renderQuestionCard(c, roomID, card, st, pending, busy, busyAction, cb)
		case "agent_change":
			renderAgentChangeCard(c, roomID, card, st, pending, busy, busyAction, cb)
		case "room_creation":
			renderRoomCreationCard(c, roomID, card, st, pending, busy, busyAction, cb)
		case "connection_auth":
			renderConnectionAuthCard(c, roomID, card, st, pending, busy, busyAction, cb)
		case "provider_key":
			renderProviderKeyCard(c, roomID, card, st, pending, busy, busyAction, cb)
		case "search_key":
			renderSearchKeyCard(c, roomID, card, st, pending, busy, busyAction, cb)
		case "browser_connection":
			renderBrowserConnectionCard(c, roomID, card, st, pending, busy, busyAction, cb)
		case "computer_permission":
			renderComputerPermissionCard(c, roomID, card, st, pending, busy, busyAction, cb)
		case "profile_setup_apps":
			renderProfileSetupAppsCard(c, roomID, card, st, pending, busy, busyAction, cb)
		case "profile_setup_sources":
			renderProfileSetupSourcesCard(c, roomID, card, st, pending, busy, busyAction, cb)
		case "external_access_request":
			renderExternalAccessRequestCard(c, roomID, card, st, pending, busy, busyAction, cb)
		default:
			renderApproveDenyBar(c, roomID, card, st, pending, busy, busyAction, i18n.T("decision.approve"), i18n.T("decision.deny"), false, cb)
		}

		if !isCliAction && expiredByClock {
			errBg, errFg := toneColors(t, ToneDanger)
			ui.Column(c).FillWidth().Padding(10, 12).Radius(12).Background(errBg).
				Role(ui.RoleStatus).Children(func() {
				ui.Text(c, i18n.T("decision.cli_action.expired_notice")).
					FontSize(12.5).FontWeight(500).LineHeight(1.38).TextColor(errFg)
			})
		}

		// High-risk 2-step confirmation bar (armed on 1st approve tap for High-Risk decisions).
		renderHighRiskConfirmBox(c, roomID, card, st, pending, busy, nowFn, cb)

		// Inline submission error feedback (never swallows submit errors).
		if errMsg := st.Error(); errMsg != "" {
			errBg, errFg := toneColors(t, ToneDanger)
			ui.Column(c).FillWidth().Padding(10, 12).Radius(14).Background(errBg).
				Role(ui.RoleAlert).Children(func() {
				ui.Text(c, errMsg).FontSize(12.5).LineHeight(1.38).TextColor(errFg)
			})
		}

		// Outcome / resolved summary footer.
		if !pending && card.Outcome != nil && *card.Outcome != "" {
			ui.Text(c, i18n.Tf("decision.outcome", map[string]any{"value": *card.Outcome})).FontSize(12).TextColor(t.TextMuted)
		}
	})
}

func renderRuntimePermissionCard(
	c *ui.Context, roomID string, card api.DecisionRequestedMessageCard,
	st *DecisionCardState, pending, busy bool, busyAction string, cb DecisionCardCallbacks,
) {
	t := c.Theme()
	ex := theme.Extra(t)
	var v api.RuntimePermissionDecisionView
	if len(card.RuntimePermission) > 0 {
		_ = json.Unmarshal(card.RuntimePermission, &v)
	}
	if v.Tool != "" || (v.ComputerApp != nil && (v.ComputerApp.AppName != "" || v.ComputerApp.BundleID != "")) {
		ui.Row(c).Wrap().Gap(6).Children(func() {
			if v.Tool != "" {
				StatusPill(c, i18n.Tf("decision.tool", map[string]any{"name": v.Tool}), ToneNeutral)
			}
			if v.Kind != "" {
				StatusPill(c, v.Kind, ToneNeutral)
			}
			if v.ComputerApp != nil {
				appLabel := strings.TrimSpace(v.ComputerApp.AppName)
				if appLabel == "" {
					appLabel = strings.TrimSpace(v.ComputerApp.BundleID)
				}
				if appLabel != "" {
					StatusPill(c, i18n.Tf("decision.computer_app_target", map[string]any{"name": appLabel}), ToneInfo)
				}
			}
		})
	}
	if v.Rationale != "" {
		ui.Text(c, v.Rationale).FontSize(13).LineHeight(1.4).TextColor(t.Text)
	}
	if v.Page != nil && v.Page.URL != "" {
		target := v.Page.URL
		if v.Page.TargetName != nil && *v.Page.TargetName != "" {
			target = *v.Page.TargetName + " (" + v.Page.URL + ")"
		}
		ui.Text(c, i18n.Tf("decision.target", map[string]any{"path": target})).FontSize(12).TextColor(t.TextMuted)
	}
	plate := theme.TerminalPlateColors(t)
	if v.Input != "" {
		ui.Column(c).FillWidth().Padding(11, 13).Radius(12).Background(plate.Bg).Border(1, plate.Border).Children(func() {
			ui.Text(c, v.Input).Font("monospace").FontSize(12).LineHeight(1.42).TextColor(plate.Ink)
		})
	}
	if v.Script != nil && (strings.TrimSpace(v.Script.Path) != "" || strings.TrimSpace(v.Script.Body) != "") {
		ui.Column(c).FillWidth().Padding(11, 13).Radius(12).Background(plate.Bg).Border(1, plate.Border).Gap(4).Children(func() {
			header := i18n.T("decision.script_label")
			if p := strings.TrimSpace(v.Script.Path); p != "" {
				header += ": " + p
			}
			if v.Script.SHA256 != nil && strings.TrimSpace(*v.Script.SHA256) != "" {
				header += " (" + truncateEllipsis(strings.TrimSpace(*v.Script.SHA256), 16) + ")"
			}
			ui.Text(c, header).FontSize(11.5).FontWeight(600).TextColor(plate.Muted)
			if body := strings.TrimSpace(v.Script.Body); body != "" {
				ui.Text(c, body).Font("monospace").FontSize(12).LineHeight(1.42).TextColor(plate.Ink)
			}
		})
	}
	if v.Patch != nil && strings.TrimSpace(*v.Patch) != "" {
		diffTheme := *t
		diffTheme.Dark = true
		diffTheme.Background = plate.Bg
		diffTheme.Surface = plate.Bg
		diffTheme.Text = plate.Ink
		diffTheme.TextMuted = plate.Muted
		diffTheme.Border = plate.Border
		ui.Column(c).FillWidth().Radius(12).Clip().Background(plate.Bg).Border(1, plate.Border).MaxHeight(220).Children(func() {
			ui.Themed(c, &diffTheme).FillWidth().Children(func() {
				editor.DiffView(c, st.diffForPatch(*v.Patch)).FillWidth()
			})
		})
	}
	if v.Screenshot != nil && v.Screenshot.URL != "" {
		imgURL := v.Screenshot.URL
		if cb.ResolveURL != nil {
			imgURL = cb.ResolveURL(imgURL)
		}
		shot := ui.Box(c).FillWidth().Height(140).Radius(14).Clip().Border(0.5, ex.SubtleBorder).
			Role(ui.RoleButton).Label(i18n.T("decision.inspect_screenshot"))
		shot.Children(func() {
			netimage.Image(c, imgURL, netimage.Options{Fit: ui.Contain, MaxSide: 900, NoFade: true}).Fill()
		})
		if shot.Clicked() && cb.OnZoomImage != nil {
			cb.OnZoomImage(imgURL, card.Title)
		}
	}
	renderApproveDenyBar(c, roomID, card, st, pending, busy, busyAction, i18n.T("decision.approve"), i18n.T("decision.deny"), false, cb)
	if pending && !st.isHighRiskArmed() && v.ComputerApp != nil && strings.TrimSpace(v.ComputerApp.BundleID) != "" {
		ui.Row(c).FillWidth().Wrap().Gap(8).Children(func() {
			taskLbl := i18n.T("decision.scope_task")
			if busyAction == "approve_task" {
				taskLbl = i18n.T("decision.approving")
			}
			taskBtn := SecondaryTouchButton(c, taskLbl, busy)
			taskBtn.Grow(1).Basis(0)
			if taskBtn.Clicked() && cb.OnDecide != nil {
				triggerCardApprove(roomID, card, st, "approve_task", api.DecisionRequest{
					Decision:        "approve",
					ExpectedVersion: card.Version,
					ApprovalScope:   "task",
				}, cb)
			}
			if v.ComputerApp.CanRemember && strings.TrimSpace(v.ComputerApp.ComputerID) != "" {
				alwaysLbl := i18n.T("decision.scope_always")
				if busyAction == "approve_always" {
					alwaysLbl = i18n.T("decision.approving")
				}
				alwaysBtn := SecondaryTouchButton(c, alwaysLbl, busy)
				alwaysBtn.Grow(1).Basis(0)
				if alwaysBtn.Clicked() && cb.OnDecide != nil {
					triggerCardApprove(roomID, card, st, "approve_always", api.DecisionRequest{
						Decision:        "approve",
						ExpectedVersion: card.Version,
						ApprovalScope:   "always",
					}, cb)
				}
			}
		})
	}
}

func renderConnectorWriteCard(
	c *ui.Context, roomID string, card api.DecisionRequestedMessageCard,
	st *DecisionCardState, pending, busy bool, busyAction string, cb DecisionCardCallbacks,
) {
	t := c.Theme()
	ex := theme.Extra(t)
	var v api.ConnectorWriteDecisionView
	if len(card.ConnectorWrite) > 0 {
		_ = json.Unmarshal(card.ConnectorWrite, &v)
	}
	if v.App != "" || v.Account != "" {
		ui.Row(c).Wrap().Gap(6).Children(func() {
			if v.App != "" {
				StatusPill(c, v.App, ToneInfo)
			}
			if v.Account != "" {
				StatusPill(c, v.Account, ToneNeutral)
			}
		})
	}
	if v.Message != nil {
		ui.Column(c).FillWidth().Padding(12, 14).Radius(14).Background(ex.MutedBg).Gap(6).Children(func() {
			if len(v.Message.To) > 0 {
				ui.Text(c, i18n.Tf("decision.email.to", map[string]any{"list": strings.Join(v.Message.To, ", ")})).FontSize(12).TextColor(t.TextMuted)
			}
			if len(v.Message.Cc) > 0 {
				ui.Text(c, i18n.Tf("decision.email.cc", map[string]any{"list": strings.Join(v.Message.Cc, ", ")})).FontSize(12).TextColor(t.TextMuted)
			}
			if len(v.Message.Bcc) > 0 {
				ui.Text(c, i18n.Tf("decision.email.bcc", map[string]any{"list": strings.Join(v.Message.Bcc, ", ")})).FontSize(12).TextColor(t.TextMuted)
			}
			if v.Message.Destination != nil && *v.Message.Destination != "" {
				ui.Text(c, i18n.Tf("decision.email.channel", map[string]any{"channel": *v.Message.Destination})).FontSize(12).TextColor(t.TextMuted)
			}
			if v.Message.Subject != nil && *v.Message.Subject != "" {
				ui.Text(c, i18n.Tf("decision.email.subject", map[string]any{"subject": *v.Message.Subject})).FontSize(13.5).FontWeight(600).TextColor(t.Text)
			}
			if v.Message.Body != "" {
				ui.Text(c, v.Message.Body).FontSize(13).LineHeight(1.4).TextColor(t.Text)
			}
		})
	}
	for i, field := range v.Fields {
		ui.Row(c.Key(i)).FillWidth().Gap(6).Children(func() {
			ui.Text(c, field.Label+":").FontSize(12).FontWeight(600).TextColor(t.TextMuted)
			ui.Text(c, field.Value).FontSize(12).TextColor(t.Text).Grow(1).Basis(0)
		})
	}
	if v.Message == nil && len(v.Fields) == 0 && v.Input != "" {
		ui.Column(c).FillWidth().Padding(9, 11).Radius(10).Background(ex.MutedBg).Children(func() {
			ui.Text(c, v.Input).FontSize(12).TextColor(t.Text)
		})
	}
	approveLabel := i18n.T("decision.approve")
	if v.Kind == "message" {
		approveLabel = i18n.T("decision.email.send_approve")
	}
	renderApproveDenyBar(c, roomID, card, st, pending, busy, busyAction, approveLabel, i18n.T("decision.email.dont_send"), false, cb)
	if pending && !st.isHighRiskArmed() && v.CanRemember {
		remLbl := i18n.T("decision.approve_always")
		if busyAction == "approve_remember" {
			remLbl = i18n.T("decision.approving")
		}
		remBtn := SecondaryTouchButton(c, remLbl, busy)
		remBtn.FillWidth()
		if remBtn.Clicked() && cb.OnDecide != nil {
			triggerCardApprove(roomID, card, st, "approve_remember", api.DecisionRequest{
				Decision:        "approve",
				ExpectedVersion: card.Version,
				Remember:        true,
			}, cb)
		}
	}
}

func renderQuestionCard(
	c *ui.Context, roomID string, card api.DecisionRequestedMessageCard,
	st *DecisionCardState, pending, busy bool, busyAction string, cb DecisionCardCallbacks,
) {
	t := c.Theme()
	ex := theme.Extra(t)
	var v api.QuestionDecisionView
	if len(card.Question) > 0 {
		_ = json.Unmarshal(card.Question, &v)
	}
	for qi, q := range v.Questions {
		q := q
		ui.Column(c.Key(qi)).FillWidth().Gap(8).Children(func() {
			ui.Text(c, q.Prompt).FontSize(13.5).FontWeight(600).TextColor(t.Text)
			if len(q.Options) > 0 {
				isMulti := strings.Contains(strings.ToLower(q.Input), "multi") || strings.Contains(strings.ToLower(q.Input), "check")
				ui.Column(c).FillWidth().Background(ex.MutedBg).Radius(14).Padding(6, 12).Gap(2).Children(func() {
					if isMulti {
						if st.multiChoice[q.ID] == nil {
							st.multiChoice[q.ID] = map[string]bool{}
						}
						for _, opt := range q.Options {
							checked := st.multiChoice[q.ID][opt.ID]
							chk := ui.Checkbox(c.Key(opt.ID), &checked, opt.Label).MinHeight(theme.TouchTarget).Disabled(!pending || busy)
							if chk.Changed() {
								st.multiChoice[q.ID][opt.ID] = checked
							}
						}
					} else {
						cur := st.singleChoice[q.ID]
						for _, opt := range q.Options {
							rad := ui.Radio(c.Key(opt.ID), &cur, opt.ID, opt.Label).MinHeight(theme.TouchTarget).Disabled(!pending || busy)
							if rad.Changed() {
								st.singleChoice[q.ID] = cur
							}
						}
					}
				})
			}
			if pending {
				txt := st.textAnswer[q.ID]
				in := ui.TextInput(c.Key("txt_"+q.ID), &txt).FillWidth().MinHeight(theme.TouchTarget).Radius(12).
					Placeholder(i18n.T("decision.question.placeholder")).Label(i18n.Tf("decision.question.a11y", map[string]any{"title": q.Prompt})).Disabled(busy)
				if in.Changed() {
					st.textAnswer[q.ID] = txt
				}
			}
		})
	}
	if !pending {
		return
	}
	allAnswered := len(v.Questions) > 0
	for _, q := range v.Questions {
		isMulti := strings.Contains(strings.ToLower(q.Input), "multi") || strings.Contains(strings.ToLower(q.Input), "check")
		answered := strings.TrimSpace(st.textAnswer[q.ID]) != ""
		if !answered {
			if isMulti {
				for _, on := range st.multiChoice[q.ID] {
					if on {
						answered = true
						break
					}
				}
			} else if strings.TrimSpace(st.singleChoice[q.ID]) != "" {
				answered = true
			}
		}
		if !answered {
			allAnswered = false
			break
		}
	}

	label := i18n.T("decision.question.submit")
	if busyAction == "submit" {
		label = i18n.T("decision.question.submitting")
	}
	btn := PrimaryTouchButton(c, label, busy || !allAnswered)
	btn.FillWidth()
	if btn.Clicked() && cb.OnDecide != nil {
		answers := make(map[string]api.DecisionAnswerValue, len(v.Questions))
		var noteParts []string
		for _, q := range v.Questions {
			isMulti := strings.Contains(strings.ToLower(q.Input), "multi") || strings.Contains(strings.ToLower(q.Input), "check")
			val := api.DecisionAnswerValue{Multi: isMulti}
			txt := strings.TrimSpace(st.textAnswer[q.ID])
			if isMulti {
				if multi := st.multiChoice[q.ID]; len(multi) > 0 {
					for id, on := range multi {
						if on {
							val.Selected = append(val.Selected, id)
						}
					}
					sort.Strings(val.Selected)
				}
				if txt != "" {
					tCopy := txt
					val.Text = &tCopy
				}
			} else if sel := strings.TrimSpace(st.singleChoice[q.ID]); sel != "" {
				val.Selected = []string{sel}
				// Preserve the selected radio option ID in Answers[q.ID] and forward any
				// accompanying optional note in DecisionRequest.Comment.
				if txt != "" {
					if len(v.Questions) > 1 {
						noteParts = append(noteParts, q.Prompt+": "+txt)
					} else {
						noteParts = append(noteParts, txt)
					}
				}
			} else if txt != "" {
				tCopy := txt
				val.Text = &tCopy
			}
			answers[q.ID] = val
		}
		var commentPtr *string
		if len(noteParts) > 0 {
			joined := strings.Join(noteParts, "\n")
			commentPtr = &joined
		}
		HapticSuccess()
		st.SetBusy("submit")
		cb.OnDecide(roomID, card.DecisionID, api.DecisionRequest{
			Decision:        "submit",
			ExpectedVersion: card.Version,
			Comment:         commentPtr,
			Answers:         answers,
		})
	}
}

func renderAgentChangeCard(
	c *ui.Context, roomID string, card api.DecisionRequestedMessageCard,
	st *DecisionCardState, pending, busy bool, busyAction string, cb DecisionCardCallbacks,
) {
	t := c.Theme()
	ex := theme.Extra(t)
	var v api.AgentChangeDecisionView
	if len(card.AgentChange) > 0 {
		_ = json.Unmarshal(card.AgentChange, &v)
	}
	if v.AgentName != "" {
		ui.Text(c, i18n.Tf("decision.agent_label", map[string]any{"name": v.AgentName, "action": i18n.AgentActionLabel(v.Action)})).FontSize(13).FontWeight(600).TextColor(t.Text)
	}
	for i, ch := range v.Changes {
		ui.Column(c.Key(i)).FillWidth().Padding(9, 11).Radius(10).Background(ex.MutedBg).Gap(3).Children(func() {
			ui.Text(c, strings.ToUpper(ch.Field)).FontSize(10.5).FontWeight(700).LetterSpacing(0.4).TextColor(t.TextMuted)
			if ch.Before != nil && *ch.Before != "" {
				ui.Text(c, "- "+*ch.Before).FontSize(12).TextColor(t.Danger)
			}
			ui.Text(c, "+ "+ch.After).FontSize(12).TextColor(t.Success)
		})
	}
	renderApproveDenyBar(c, roomID, card, st, pending, busy, busyAction, i18n.T("decision.approve_change"), i18n.T("decision.deny"), false, cb)
}

func renderRoomCreationCard(
	c *ui.Context, roomID string, card api.DecisionRequestedMessageCard,
	st *DecisionCardState, pending, busy bool, busyAction string, cb DecisionCardCallbacks,
) {
	t := c.Theme()
	var v api.RoomCreationDecisionView
	if len(card.RoomCreation) > 0 {
		_ = json.Unmarshal(card.RoomCreation, &v)
	}
	if v.Name != "" {
		ui.Text(c, i18n.Tf("decision.new_room", map[string]any{"name": v.Name})).FontSize(13.5).FontWeight(600).TextColor(t.Text)
	}
	if v.Description != nil && *v.Description != "" {
		ui.Text(c, *v.Description).FontSize(12.5).TextColor(t.TextMuted)
	}
	if len(v.MemberIDs) > 0 {
		ui.Text(c, i18n.Tf("decision.initial_members", map[string]any{"count": len(v.MemberIDs)})).FontSize(12).TextColor(t.TextMuted)
	}
	// TeamHub requires a comment when denying room_creation.
	renderApproveDenyBar(c, roomID, card, st, pending, busy, busyAction, i18n.T("decision.create_room"), i18n.T("decision.deny"), true, cb)
}

func renderConnectionAuthCard(
	c *ui.Context, roomID string, card api.DecisionRequestedMessageCard,
	st *DecisionCardState, pending, busy bool, busyAction string, cb DecisionCardCallbacks,
) {
	t := c.Theme()
	var v api.ConnectionAuthDecisionView
	if len(card.ConnectionAuth) > 0 {
		_ = json.Unmarshal(card.ConnectionAuth, &v)
	}
	appDisplay := v.AppKey
	if v.Account != nil && *v.Account != "" {
		appDisplay += " (" + *v.Account + ")"
	}
	ui.Text(c, i18n.Tf("decision.app_line", map[string]any{"name": appDisplay})).FontSize(13).TextColor(t.Text)
	if pending && cb.OnOpenSettingsKey != nil {
		openBtn := SecondaryTouchButton(c, i18n.T("decision.manage_apps"), busy)
		openBtn.FillWidth()
		if openBtn.Clicked() {
			cb.OnOpenSettingsKey("connection_auth", v.AppKey)
		}
	}
	renderApproveDenyBar(c, roomID, card, st, pending, busy, busyAction, i18n.T("decision.approve_access"), i18n.T("decision.deny"), false, cb)
}

func renderProviderKeyCard(
	c *ui.Context, roomID string, card api.DecisionRequestedMessageCard,
	st *DecisionCardState, pending, busy bool, busyAction string, cb DecisionCardCallbacks,
) {
	t := c.Theme()
	var v api.ProviderKeyDecisionView
	if len(card.ProviderKey) > 0 {
		_ = json.Unmarshal(card.ProviderKey, &v)
	}
	appKey := i18n.T("decision.connected_apps_default")
	settingsKey := "connected apps"
	if v.AppKey != nil && *v.AppKey != "" {
		appKey = *v.AppKey
		settingsKey = *v.AppKey
	}
	ui.Text(c, i18n.Tf("decision.provider_key_hint", map[string]any{"app": appKey})).FontSize(13).TextColor(t.TextMuted)
	renderSettingsOrDeclineBar(c, roomID, card, st, pending, busy, busyAction, i18n.T("decision.configure_provider_key"), func() {
		if cb.OnOpenSettingsKey != nil {
			cb.OnOpenSettingsKey("provider_key", settingsKey)
		}
	}, cb)
}

func renderSearchKeyCard(
	c *ui.Context, roomID string, card api.DecisionRequestedMessageCard,
	st *DecisionCardState, pending, busy bool, busyAction string, cb DecisionCardCallbacks,
) {
	t := c.Theme()
	var v api.SearchKeyDecisionView
	if len(card.SearchKey) > 0 {
		_ = json.Unmarshal(card.SearchKey, &v)
	}
	ui.Text(c, i18n.Tf("decision.search_key_hint", map[string]any{"provider": v.Backend, "kind": v.Reason})).FontSize(13).TextColor(t.TextMuted)
	renderSettingsOrDeclineBar(c, roomID, card, st, pending, busy, busyAction, i18n.T("decision.configure_search_key"), func() {
		if cb.OnOpenSettingsKey != nil {
			cb.OnOpenSettingsKey("search_key", v.Backend)
		}
	}, cb)
}

func renderBrowserConnectionCard(
	c *ui.Context, roomID string, card api.DecisionRequestedMessageCard,
	st *DecisionCardState, pending, busy bool, busyAction string, cb DecisionCardCallbacks,
) {
	t := c.Theme()
	var v api.BrowserConnectionDecisionView
	if len(card.BrowserConnection) > 0 {
		_ = json.Unmarshal(card.BrowserConnection, &v)
	}
	ui.Text(c, i18n.Tf("decision.browser_hint", map[string]any{"name": v.ComputerID})).FontSize(13).TextColor(t.TextMuted)
	renderSettingsOrDeclineBar(c, roomID, card, st, pending, busy, busyAction, i18n.T("decision.open_browser"), func() {
		if cb.OnOpenCompute != nil {
			cb.OnOpenCompute(v.ComputerID, "browser")
		}
	}, cb)
	if pending {
		skipLbl := i18n.T("decision.browser_use_builtin")
		if busyAction == "skipped" {
			skipLbl = i18n.T("common.saving")
		}
		skipBtn := SecondaryTouchButton(c, skipLbl, busy)
		skipBtn.FillWidth()
		if skipBtn.Clicked() && cb.OnDecide != nil {
			st.SetBusy("skipped")
			cb.OnDecide(roomID, card.DecisionID, api.DecisionRequest{
				Decision:        "skipped",
				ExpectedVersion: card.Version,
			})
		}
	}
}

func renderComputerPermissionCard(
	c *ui.Context, roomID string, card api.DecisionRequestedMessageCard,
	st *DecisionCardState, pending, busy bool, busyAction string, cb DecisionCardCallbacks,
) {
	t := c.Theme()
	var v api.ComputerPermissionDecisionView
	if len(card.ComputerPermission) > 0 {
		_ = json.Unmarshal(card.ComputerPermission, &v)
	}
	ui.Row(c).Wrap().Gap(5).Children(func() {
		if v.Subject != "" {
			StatusPill(c, v.Subject, ToneInfo)
		}
		for _, perm := range v.Permissions {
			StatusPill(c, i18n.SystemPermissionLabel(perm), ToneWarning)
		}
	})
	if v.Reason != nil && *v.Reason != "" {
		ui.Text(c, *v.Reason).FontSize(12.5).TextColor(t.TextMuted)
	}
	renderSettingsOrDeclineBar(c, roomID, card, st, pending, busy, busyAction, i18n.T("decision.open_computer_perms"), func() {
		if cb.OnOpenCompute != nil {
			cb.OnOpenCompute(v.ComputerID, "permissions")
		}
	}, cb)
}

func renderProfileSetupAppsCard(
	c *ui.Context, roomID string, card api.DecisionRequestedMessageCard,
	st *DecisionCardState, pending, busy bool, busyAction string, cb DecisionCardCallbacks,
) {
	var v api.ProfileSetupDecisionView
	if len(card.ProfileSetup) > 0 {
		_ = json.Unmarshal(card.ProfileSetup, &v)
	}
	if len(v.Apps) > 0 {
		ui.Row(c).Wrap().Gap(5).Children(func() {
			for _, appKey := range v.Apps {
				StatusPill(c, appKey, ToneNeutral)
			}
		})
	}
	if !pending {
		return
	}
	ui.Row(c).FillWidth().Gap(8).Children(func() {
		connLbl := i18n.T("decision.connected_btn")
		if busyAction == "connected" {
			connLbl = i18n.T("common.saving")
		}
		b1 := PrimaryTouchButton(c, connLbl, busy)
		b1.Grow(1).Basis(0)
		if b1.Clicked() && cb.OnDecide != nil {
			HapticSuccess()
			st.SetBusy("connected")
			cb.OnDecide(roomID, card.DecisionID, api.DecisionRequest{Decision: "connected", ExpectedVersion: card.Version})
		}
		b2 := SecondaryTouchButton(c, i18n.T("common.skip"), busy)
		b2.Grow(1).Basis(0)
		if b2.Clicked() && cb.OnDecide != nil {
			st.SetBusy("skipped")
			cb.OnDecide(roomID, card.DecisionID, api.DecisionRequest{Decision: "skipped", ExpectedVersion: card.Version})
		}
	})
}

func renderProfileSetupSourcesCard(
	c *ui.Context, roomID string, card api.DecisionRequestedMessageCard,
	st *DecisionCardState, pending, busy bool, busyAction string, cb DecisionCardCallbacks,
) {
	if !pending {
		return
	}
	FormField(c, i18n.T("decision.share_links_label"), i18n.T("decision.share_links_placeholder"), &st.linksInput, false)
	ui.Row(c).FillWidth().Gap(8).Children(func() {
		doneLbl := i18n.T("common.done")
		if busyAction == "done" {
			doneLbl = i18n.T("common.saving")
		}
		b1 := PrimaryTouchButton(c, doneLbl, busy)
		b1.Grow(1).Basis(0)
		if b1.Clicked() && cb.OnDecide != nil {
			var links []string
			for _, raw := range strings.Split(st.linksInput, ",") {
				if trimmed := strings.TrimSpace(raw); trimmed != "" {
					links = append(links, trimmed)
				}
			}
			HapticSuccess()
			st.SetBusy("done")
			cb.OnDecide(roomID, card.DecisionID, api.DecisionRequest{
				Decision:        "done",
				ExpectedVersion: card.Version,
				Links:           links,
			})
		}
		b2 := SecondaryTouchButton(c, i18n.T("common.skip"), busy)
		b2.Grow(1).Basis(0)
		if b2.Clicked() && cb.OnDecide != nil {
			st.SetBusy("skipped")
			cb.OnDecide(roomID, card.DecisionID, api.DecisionRequest{Decision: "skipped", ExpectedVersion: card.Version})
		}
	})
}

func renderSettingsOrDeclineBar(
	c *ui.Context, roomID string, card api.DecisionRequestedMessageCard,
	st *DecisionCardState, pending, busy bool, busyAction, openLabel string, onOpen func(), cb DecisionCardCallbacks,
) {
	if !pending {
		return
	}
	ui.Row(c).FillWidth().Gap(8).Children(func() {
		openBtn := PrimaryTouchButton(c, openLabel, busy)
		openBtn.Grow(1).Basis(0)
		if openBtn.Clicked() && onOpen != nil {
			onOpen()
		}
		denyLbl := i18n.T("decision.decline")
		if busyAction == "deny" {
			denyLbl = i18n.T("decision.declining")
		}
		denyBtn := DangerTouchButton(c, denyLbl, busy)
		if denyBtn.Clicked() && cb.OnDecide != nil {
			HapticWarning()
			st.SetBusy("deny")
			cb.OnDecide(roomID, card.DecisionID, api.DecisionRequest{Decision: "deny", ExpectedVersion: card.Version})
		}
	})
}

func renderExternalAccessRequestCard(
	c *ui.Context, roomID string, card api.DecisionRequestedMessageCard,
	st *DecisionCardState, pending, busy bool, busyAction string, cb DecisionCardCallbacks,
) {
	t := c.Theme()
	ex := theme.Extra(t)
	var v api.ExternalAccessRequestDecisionView
	if len(card.ExternalAccessRequest) > 0 {
		_ = json.Unmarshal(card.ExternalAccessRequest, &v)
	}

	providerLabel := i18n.ExternalProviderLabel(v.Provider)
	workspaceName := sanitizeSingleLineText(v.WorkspaceName, 80)
	workspaceID := sanitizeSingleLineText(v.WorkspaceID, 80)
	workspaceDisplay := workspaceID
	if workspaceName != "" && workspaceName != workspaceID {
		if workspaceID != "" {
			workspaceDisplay = workspaceName + " (" + workspaceID + ")"
		} else {
			workspaceDisplay = workspaceName
		}
	} else if workspaceName != "" {
		workspaceDisplay = workspaceName
	}

	requesterName := sanitizeSingleLineText(v.ExternalDisplayName, 80)
	externalUserID := sanitizeSingleLineText(v.ExternalUserID, 80)
	requesterDisplay := requesterName
	if requesterDisplay == "" {
		requesterDisplay = externalUserID
	} else if externalUserID != "" && externalUserID != requesterName {
		requesterDisplay = requesterName + " (" + externalUserID + ")"
	}

	agentName := sanitizeSingleLineText(v.AgentDisplayName, 80)
	if agentName == "" {
		agentName = sanitizeSingleLineText(card.Requester.DisplayName, 80)
	}
	if agentName == "" {
		agentName = sanitizeSingleLineText(v.AgentActorID, 80)
	}

	var threadParts []string
	if ch := sanitizeSingleLineText(v.ChannelID, 60); ch != "" {
		threadParts = append(threadParts, ch)
	}
	if th := sanitizeSingleLineText(v.ThreadID, 80); th != "" {
		threadParts = append(threadParts, th)
	}
	threadDisplay := strings.Join(threadParts, " · ")

	if providerLabel != "" || workspaceName != "" || workspaceID != "" {
		ui.Row(c).Wrap().Gap(6).Children(func() {
			if providerLabel != "" {
				StatusPill(c, providerLabel, ToneInfo)
			}
			pillWS := workspaceName
			if pillWS == "" {
				pillWS = workspaceID
			}
			if pillWS != "" {
				StatusPill(c, pillWS, ToneNeutral)
			}
		})
	}

	ui.Column(c).FillWidth().Gap(3).Children(func() {
		if requesterDisplay != "" {
			ui.Text(c, i18n.Tf("decision.external_access.requester", map[string]any{"name": requesterDisplay})).
				FontSize(12.5).FontWeight(500).TextColor(t.Text)
		}
		if workspaceDisplay != "" {
			ui.Text(c, i18n.Tf("decision.external_access.workspace", map[string]any{"workspace": workspaceDisplay})).
				FontSize(12).TextColor(t.TextMuted)
		}
		if agentName != "" {
			ui.Text(c, i18n.Tf("decision.external_access.agent", map[string]any{"agent": agentName})).
				FontSize(12).TextColor(t.TextMuted)
		}
		if threadDisplay != "" {
			ui.Text(c, i18n.Tf("decision.external_access.thread", map[string]any{"thread": threadDisplay})).
				FontSize(12).TextColor(t.TextMuted)
		}
	})

	if snippet := sanitizeExternalPreview(v.MessagePreview, 220); snippet != "" {
		ui.Column(c).FillWidth().Padding(9, 11).Radius(10).Background(ex.MutedBg).
			Border(0.75, ex.SubtleBorder).Gap(4).Children(func() {
			ui.Text(c, i18n.T("decision.external_access.preview_label")).
				FontSize(11).FontWeight(600).TextColor(ex.TextSubtle)
			ui.Text(c, snippet).FontSize(12.5).LineHeight(1.38).TextColor(t.Text)
		})
	}

	if safeURL := safeHTTPExternalURL(v.ExternalURL); safeURL != "" {
		openBtn := SecondaryTouchButton(c, i18n.T("decision.external_access.open_source"), false)
		openBtn.FillWidth()
		if openBtn.Clicked() {
			c.OpenURL(safeURL)
		}
	}

	if agentName != "" {
		ui.Text(c, i18n.Tf("decision.external_access.security_note", map[string]any{"agent": agentName})).
			FontSize(11.5).LineHeight(1.35).TextColor(ex.TextSubtle)
	}

	renderApproveDenyBarWithBusy(
		c, roomID, card, st, pending, busy, busyAction,
		i18n.T("decision.grant_access"), i18n.T("decision.granting_access"),
		i18n.T("decision.decline"), i18n.T("decision.declining"),
		false, cb,
	)
}

func renderApproveDenyBar(
	c *ui.Context, roomID string, card api.DecisionRequestedMessageCard,
	st *DecisionCardState, pending, busy bool, busyAction, approveLabel, denyLabel string, requireDenyReason bool, cb DecisionCardCallbacks,
) {
	renderApproveDenyBarWithBusy(
		c, roomID, card, st, pending, busy, busyAction,
		approveLabel, i18n.T("decision.approving"),
		denyLabel, i18n.T("decision.denying"),
		requireDenyReason, cb,
	)
}

func renderApproveDenyBarWithBusy(
	c *ui.Context, roomID string, card api.DecisionRequestedMessageCard,
	st *DecisionCardState, pending, busy bool, busyAction, approveLabel, approvingLabel, denyLabel, denyingLabel string, requireDenyReason bool, cb DecisionCardCallbacks,
) {
	if !pending || st.isHighRiskArmed() {
		return
	}
	if st.denyExpanded {
		reasonLbl := i18n.T("decision.reason_label")
		if requireDenyReason {
			reasonLbl = i18n.T("decision.reason_required_label")
		}
		field := FormField(c, reasonLbl, i18n.T("decision.reason_placeholder"), &st.denyReason, false)
		if field.Changed() && strings.TrimSpace(st.denyReason) != "" {
			st.denyReasonErr = false
		}
		if st.denyReasonErr && requireDenyReason && strings.TrimSpace(st.denyReason) == "" {
			ui.Text(c, i18n.T("decision.reason_required_error")).FontSize(12).FontWeight(500).TextColor(c.Theme().Danger).Role(ui.RoleAlert)
		}
	}
	ui.Row(c).FillWidth().Gap(8).Children(func() {
		appTxt := approveLabel
		if busyAction == "approve" {
			appTxt = approvingLabel
		}
		appBtn := PrimaryTouchButton(c, appTxt, busy)
		appBtn.Grow(1).Basis(0)
		if appBtn.Clicked() && cb.OnDecide != nil {
			triggerCardApprove(roomID, card, st, "approve", api.DecisionRequest{
				Decision:        "approve",
				ExpectedVersion: card.Version,
			}, cb)
		}

		denTxt := denyLabel
		if busyAction == "deny" {
			denTxt = denyingLabel
		}
		denBtn := DangerTouchButton(c, denTxt, busy)
		denBtn.Grow(1).Basis(0)
		if denBtn.Clicked() && cb.OnDecide != nil {
			st.mu.Lock()
			st.highRiskArmedAction = ""
			st.highRiskArmedReq = api.DecisionRequest{}
			st.mu.Unlock()
			reason := strings.TrimSpace(st.denyReason)
			if requireDenyReason && reason == "" {
				HapticWarning()
				st.denyExpanded = true
				st.denyReasonErr = true
				return
			}
			st.denyReasonErr = false
			HapticWarning()
			st.SetBusy("deny")
			var commentPtr *string
			if reason != "" {
				commentPtr = &reason
			}
			cb.OnDecide(roomID, card.DecisionID, api.DecisionRequest{
				Decision:        "deny",
				ExpectedVersion: card.Version,
				Comment:         commentPtr,
			})
		}
	})
}

func sanitizeSingleLineText(raw string, maxRunes int) string {
	cleaned := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || isBidiControlRune(r) {
			return ' '
		}
		return r
	}, raw)
	cleaned = strings.Join(strings.Fields(cleaned), " ")
	return truncateEllipsis(cleaned, maxRunes)
}

func sanitizeExternalPreview(raw string, maxRunes int) string {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	cleaned := strings.Map(func(r rune) rune {
		if r == '\n' || r == '\t' {
			if r == '\t' {
				return ' '
			}
			return '\n'
		}
		if r < 0x20 || r == 0x7f || isBidiControlRune(r) {
			return -1
		}
		return r
	}, normalized)
	lines := strings.Split(cleaned, "\n")
	compact := make([]string, 0, len(lines))
	for _, ln := range lines {
		trimmed := strings.Join(strings.Fields(ln), " ")
		if trimmed != "" {
			compact = append(compact, trimmed)
		}
	}
	return truncateEllipsis(strings.Join(compact, "\n"), maxRunes)
}

func safeHTTPExternalURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.ContainsAny(trimmed, " \t\r\n") {
		return ""
	}
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			return ""
		}
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return ""
	}
	scheme := strings.ToLower(u.Scheme)
	if (scheme != "https" && scheme != "http") || strings.TrimSpace(u.Hostname()) == "" {
		return ""
	}
	return trimmed
}

func isBidiControlRune(r rune) bool {
	return r == 0x061C || (r >= 0x202A && r <= 0x202E) || (r >= 0x2066 && r <= 0x2069) || r == 0x200E || r == 0x200F
}

func truncateEllipsis(raw string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(raw) <= maxRunes {
		return raw
	}
	runes := []rune(raw)
	if maxRunes <= 1 {
		return string(runes[:maxRunes])
	}
	return strings.TrimSpace(string(runes[:maxRunes-1])) + "\u2026"
}

func isPendingDecision(status string) bool {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "pending", "open", "waiting", "requested":
		return true
	default:
		return false
	}
}
