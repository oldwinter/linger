package components

import (
	"encoding/json"
	"math"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

const (
	maxCliActionDiffDisplay    = 50
	maxCliActionRationaleRunes = 240
	maxCliActionSummaryRunes   = 240
	maxCliActionCodeRunes      = 96
	maxCliActionDomainRunes    = 48
	cliActionWarnWindow        = 10 * time.Minute
	cliActionUrgentWindow      = 2 * time.Minute
)

// CliActionDiffDisplay holds one localized, sanitized before/after row for
// Layer 2 of a cli_action_confirmation card.
type CliActionDiffDisplay struct {
	FieldLabel string
	Before     string
	After      string
}

// CliActionResolved holds the authoritative, client-localized, sanitized
// rendering model for a Tier C cli_action_confirmation decision card.
type CliActionResolved struct {
	ActionCode        string
	Domain            string
	Title             string
	ApproveLabel      string
	DenyLabel         string
	Critical          bool
	RequiresTwoStep   bool
	SecurityDowngrade bool
	Irreversible      bool
	TargetSummary     string
	CommandPreview    string
	FrozenDiff        []CliActionDiffDisplay
	AgentRationale    string
	ParseValid        bool
}

// EffectiveDecisionStatus returns "expired" when a pending decision has passed
// its server-assigned ExpiresAt deadline, otherwise returning card.Status.
func EffectiveDecisionStatus(card api.DecisionRequestedMessageCard, now time.Time) string {
	if isPendingDecision(card.Status) && card.ExpiresAt != nil && !card.ExpiresAt.IsZero() && !now.Before(*card.ExpiresAt) {
		return "expired"
	}
	return card.Status
}

// IsDecisionExpired reports whether card is expired either on the server or
// according to now relative to card.ExpiresAt.
func IsDecisionExpired(card api.DecisionRequestedMessageCard, now time.Time) bool {
	return strings.EqualFold(strings.TrimSpace(EffectiveDecisionStatus(card, now)), "expired")
}

// CanDecideCliAction enforces fail-closed Sponsor ownership for Tier C
// cli_action_confirmation cards: both IDs must be non-empty and identical.
func CanDecideCliAction(card api.DecisionRequestedMessageCard, currentActorID string) bool {
	cur := strings.TrimSpace(currentActorID)
	owner := strings.TrimSpace(card.DecisionOwner.ID)
	return cur != "" && owner != "" && cur == owner
}

// CliActionExpiryCountdownLabel formats the remaining lifetime before expiresAt
// along with its urgency tone. Returns show=false when expiresAt is absent or
// already reached.
func CliActionExpiryCountdownLabel(expiresAt *time.Time, now time.Time) (label string, tone Tone, show bool) {
	if expiresAt == nil || expiresAt.IsZero() || !now.Before(*expiresAt) {
		return "", ToneNeutral, false
	}
	rem := expiresAt.Sub(now)
	switch {
	case rem < time.Minute:
		return i18n.T("decision.cli_action.expires_soon"), ToneDanger, true
	case rem <= cliActionUrgentWindow:
		mins := int(math.Ceil(rem.Minutes()))
		return i18n.Tf("decision.cli_action.expires_in_minutes", map[string]any{"minutes": mins}), ToneDanger, true
	case rem <= cliActionWarnWindow:
		mins := int(math.Ceil(rem.Minutes()))
		return i18n.Tf("decision.cli_action.expires_in_minutes", map[string]any{"minutes": mins}), ToneWarning, true
	default:
		mins := int(math.Ceil(rem.Minutes()))
		return i18n.Tf("decision.cli_action.expires_in_minutes", map[string]any{"minutes": mins}), ToneNeutral, true
	}
}

// NextExpirationTickDelay returns how long a precision expiration timer should
// wait before requesting the next UI redraw for a pending card with expiresAt.
func NextExpirationTickDelay(expiresAt *time.Time, now time.Time) (time.Duration, bool) {
	if expiresAt == nil || expiresAt.IsZero() || !now.Before(*expiresAt) {
		return 0, false
	}
	rem := expiresAt.Sub(now)
	if rem <= time.Minute {
		return rem, true
	}
	if rem <= cliActionWarnWindow {
		// Wake on each whole-minute boundary down to 1 minute remaining, then
		// wake at exact expiresAt on the final minute.
		prevMinute := ((rem - 1) / time.Minute) * time.Minute
		delay := rem - prevMinute
		if delay < 25*time.Millisecond {
			delay = 25 * time.Millisecond
		}
		return delay, true
	}
	return rem - cliActionWarnWindow, true
}

// ParseCliActionConfirmation extracts the server-frozen cli_action_confirmation
// view, binds client-authoritative localized titles/labels strictly from
// action_code, enforces can_remember=false, and sanitizes all display fields.
func ParseCliActionConfirmation(card api.DecisionRequestedMessageCard) (CliActionResolved, bool) {
	var v api.CliActionConfirmationDecisionView
	parseOK := len(card.CliActionConfirmation) > 0 && json.Unmarshal(card.CliActionConfirmation, &v) == nil
	// Client hard-disables can_remember regardless of server payload.
	v.CanRemember = false

	actionCode := sanitizeCliActionSingleLine(v.ActionCode, maxCliActionCodeRunes)
	domain := sanitizeCliActionSingleLine(v.Domain, maxCliActionDomainRunes)
	actionDigest := strings.TrimSpace(v.ActionDigest)
	valid := parseOK && actionCode != "" && domain != "" && actionDigest != ""
	pres := i18n.CliActionPresentationForCode(actionCode)

	secDowngrade := v.RiskFlags.SecurityDowngrade || pres.SecurityDowngrade
	irreversible := v.RiskFlags.Irreversible || pres.Irreversible
	critical := !valid ||
		!pres.Known ||
		strings.EqualFold(strings.TrimSpace(v.RiskLevel), "critical") ||
		secDowngrade ||
		irreversible ||
		pres.DefaultCritical

	diffLimit := len(v.FrozenDiff)
	if diffLimit > maxCliActionDiffDisplay {
		diffLimit = maxCliActionDiffDisplay
	}
	diffs := make([]CliActionDiffDisplay, 0, diffLimit)
	for i := 0; i < diffLimit; i++ {
		item := v.FrozenDiff[i]
		rawField := sanitizeCliActionSingleLine(item.Field, 120)
		fieldLbl := i18n.CliActionDiffFieldLabel(rawField)
		if fieldLbl == "" {
			fieldLbl = rawField
		}
		beforeRaw := sanitizeCliActionSingleLine(item.Before, 240)
		afterRaw := sanitizeCliActionSingleLine(item.After, 240)
		beforeVal := i18n.CliActionDiffValueLabel(rawField, beforeRaw)
		afterVal := i18n.CliActionDiffValueLabel(rawField, afterRaw)
		if fieldLbl == "" && beforeVal == "" && afterVal == "" {
			continue
		}
		diffs = append(diffs, CliActionDiffDisplay{
			FieldLabel: fieldLbl,
			Before:     beforeVal,
			After:      afterVal,
		})
	}

	return CliActionResolved{
		ActionCode:        actionCode,
		Domain:            domain,
		Title:             pres.Title,
		ApproveLabel:      pres.ApproveLabel,
		DenyLabel:         pres.DenyLabel,
		Critical:          critical,
		RequiresTwoStep:   critical,
		SecurityDowngrade: secDowngrade,
		Irreversible:      irreversible,
		TargetSummary:     sanitizeCliActionSingleLine(v.TargetSummary, maxCliActionSummaryRunes),
		CommandPreview:    sanitizeCliActionSingleLine(v.CommandPreview, maxCliActionSummaryRunes),
		FrozenDiff:        diffs,
		AgentRationale:    sanitizeCliActionRationale(v.AgentRationale, maxCliActionRationaleRunes),
		ParseValid:        valid,
	}, valid
}

func renderCliActionConfirmationCard(
	c *ui.Context,
	roomID string,
	card api.DecisionRequestedMessageCard,
	resolved CliActionResolved,
	st *DecisionCardState,
	pending, busy bool,
	busyAction string,
	now time.Time,
	nowFn func() time.Time,
	cb DecisionCardCallbacks,
) {
	t := c.Theme()
	ex := theme.Extra(t)

	// Layer 1 risk & metadata strip derived strictly from server-frozen fields.
	ui.Row(c).FillWidth().Wrap().AlignItems(ui.Center).Gap(6).Children(func() {
		if resolved.Critical {
			StatusPill(c, i18n.T("decision.cli_action.risk_critical"), ToneDanger)
		} else {
			StatusPill(c, i18n.T("decision.cli_action.risk_high"), ToneWarning)
		}
		if resolved.SecurityDowngrade {
			StatusPill(c, i18n.T("decision.cli_action.flag_security_downgrade"), ToneDanger)
		}
		if resolved.Irreversible {
			StatusPill(c, i18n.T("decision.cli_action.flag_irreversible"), ToneDanger)
		}
		if resolved.ActionCode != "" {
			StatusPill(c, resolved.ActionCode, ToneNeutral)
		}
		if pending {
			if cdLbl, cdTone, show := CliActionExpiryCountdownLabel(card.ExpiresAt, now); show {
				StatusDotPill(c, cdLbl, cdTone)
			}
		}
	})

	// Fail-closed when the server-frozen payload is missing, malformed, or lacks
	// required identity/digest fields: never display unverified details or permit approval.
	if !resolved.ParseValid {
		st.clearHighRiskArm()
		errBg, errFg := toneColors(t, ToneDanger)
		ui.Column(c).FillWidth().Padding(10, 12).Radius(12).Background(errBg).
			Role(ui.RoleAlert).Children(func() {
			ui.Text(c, i18n.T("decision.cli_action.invalid_payload")).
				FontSize(12.5).FontWeight(500).LineHeight(1.38).TextColor(errFg)
		})
		if !pending {
			if IsDecisionExpired(card, now) {
				ui.Column(c).FillWidth().Padding(10, 12).Radius(12).Background(errBg).
					Role(ui.RoleStatus).Children(func() {
					ui.Text(c, i18n.T("decision.cli_action.expired_notice")).
						FontSize(12.5).FontWeight(500).LineHeight(1.38).TextColor(errFg)
				})
			}
			return
		}
		if !CanDecideCliAction(card, cb.CurrentActorID) {
			ownerMsg := i18n.T("decision.cli_action.owner_only_generic")
			if ownerName := sanitizeCliActionSingleLine(card.DecisionOwner.DisplayName, 80); ownerName != "" {
				ownerMsg = i18n.Tf("decision.cli_action.owner_only", map[string]any{"owner": ownerName})
			}
			ui.Column(c).FillWidth().Padding(10, 12).Radius(12).Background(ex.MutedBg).
				Border(0.75, ex.SubtleBorder).Role(ui.RoleStatus).Children(func() {
				ui.Text(c, ownerMsg).FontSize(12.5).LineHeight(1.38).TextColor(t.TextMuted)
			})
			return
		}
		denyTxt := resolved.DenyLabel
		if busyAction == "deny" {
			denyTxt = i18n.T("decision.denying")
		}
		denyBtn := SecondaryTouchButton(c, denyTxt, busy)
		denyBtn.FillWidth()
		if denyBtn.Clicked() && !busy && cb.OnDecide != nil {
			if IsDecisionExpired(card, nowFn()) || !CanDecideCliAction(card, cb.CurrentActorID) {
				st.clearHighRiskArm()
				return
			}
			st.clearHighRiskArm()
			HapticWarning()
			st.SetBusy("deny")
			cb.OnDecide(roomID, card.DecisionID, api.DecisionRequest{
				Decision:        "deny",
				ExpectedVersion: card.Version,
				Remember:        false,
				ApprovalScope:   "",
			})
		}
		return
	}

	// Layer 2: Server-frozen facts (target summary, localized diff, redacted command preview).
	if resolved.TargetSummary != "" || len(resolved.FrozenDiff) > 0 || resolved.CommandPreview != "" {
		ui.Column(c.Key("cli_l2_"+card.DecisionID)).FillWidth().Padding(11, 13).Radius(12).
			Background(ex.MutedBg).Border(0.75, ex.SubtleBorder).Gap(8).Children(func() {
			ui.Text(c, i18n.T("decision.cli_action.verified_details")).
				FontSize(11).FontWeight(700).LetterSpacing(0.25).TextColor(ex.TextSubtle)

			if resolved.TargetSummary != "" {
				ui.Column(c).FillWidth().Gap(2).Children(func() {
					ui.Text(c, i18n.T("decision.cli_action.target_label")).
						FontSize(11).FontWeight(600).TextColor(t.TextMuted)
					ui.Text(c, resolved.TargetSummary).
						FontSize(13).FontWeight(500).LineHeight(1.36).TextColor(t.Text)
				})
			}

			for i, item := range resolved.FrozenDiff {
				ui.Column(c.Key(i)).FillWidth().Padding(8, 10).Radius(10).
					Background(t.Surface).Border(0.5, ex.SubtleBorder).Gap(3).Children(func() {
					if item.FieldLabel != "" {
						ui.Text(c, item.FieldLabel).FontSize(11).FontWeight(600).TextColor(t.TextMuted)
					}
					if item.Before != "" {
						ui.Text(c, "- "+item.Before).FontSize(12.5).LineHeight(1.35).TextColor(t.Danger)
					}
					if item.After != "" {
						ui.Text(c, "+ "+item.After).FontSize(12.5).FontWeight(500).LineHeight(1.35).TextColor(t.Success)
					}
				})
			}

			if resolved.CommandPreview != "" {
				plate := theme.TerminalPlateColors(t)
				ui.Column(c).FillWidth().Padding(10, 12).Radius(10).
					Background(plate.Bg).Border(1, plate.Border).Gap(4).Children(func() {
					ui.Text(c, i18n.T("decision.cli_action.command_preview")).
						FontSize(11).FontWeight(600).TextColor(plate.Muted)
					ui.Text(c, resolved.CommandPreview).
						Font("monospace").FontSize(12).LineHeight(1.4).TextColor(plate.Ink)
				})
			}
		})
	}

	// Layer 3: Untrusted Agent rationale, visually isolated, collapsed by default,
	// rendered strictly as inert plain text (never Markdown, never clickable links).
	if resolved.AgentRationale != "" {
		expanded := st.isRationaleExpanded()
		ui.Column(c.Key("cli_l3_"+card.DecisionID)).FillWidth().Padding(4, 12, 8, 12).Radius(12).
			Background(t.Background).Border(1, ex.SubtleBorder).Gap(6).Children(func() {
			toggle := ui.Row(c.Key("cli_l3_toggle_" + card.DecisionID)).FillWidth().
				MinHeight(theme.TouchTarget).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).
				Role(ui.RoleButton).Label(i18n.T("decision.cli_action.rationale_toggle_a11y"))
			toggle.Children(func() {
				ui.Text(c, i18n.T("decision.cli_action.rationale_title")).
					FontSize(12).FontWeight(500).LineHeight(1.3).TextColor(t.TextMuted).
					Grow(1).Basis(0)
				stateLbl := i18n.T("decision.cli_action.rationale_show")
				iconFn := theme.IconChevronRight
				if expanded {
					stateLbl = i18n.T("decision.cli_action.rationale_hide")
					iconFn = theme.IconChevronDown
				}
				ui.Row(c).AlignItems(ui.Center).Gap(4).Shrink(0).Children(func() {
					ui.Text(c, stateLbl).FontSize(12).FontWeight(600).TextColor(ex.TextSubtle).NoWrap()
					theme.IconBox(c, 12, ex.TextSubtle, iconFn)
				})
			})
			if toggle.Clicked() {
				HapticLight()
				st.toggleRationaleExpanded()
			}
			if expanded {
				ui.Text(c, resolved.AgentRationale).
					FontSize(12.5).LineHeight(1.4).TextColor(t.TextMuted)
			}
		})
	}

	// Expired notice replaces interactive controls once the 10-minute TTL elapses.
	if !pending {
		if IsDecisionExpired(card, now) {
			errBg, errFg := toneColors(t, ToneDanger)
			ui.Column(c).FillWidth().Padding(10, 12).Radius(12).Background(errBg).
				Role(ui.RoleStatus).Children(func() {
				ui.Text(c, i18n.T("decision.cli_action.expired_notice")).
					FontSize(12.5).FontWeight(500).LineHeight(1.38).TextColor(errFg)
			})
		}
		return
	}

	// Fail-closed Sponsor ownership check: non-owners see a read-only notice only.
	if !CanDecideCliAction(card, cb.CurrentActorID) {
		ownerMsg := i18n.T("decision.cli_action.owner_only_generic")
		if ownerName := sanitizeCliActionSingleLine(card.DecisionOwner.DisplayName, 80); ownerName != "" {
			ownerMsg = i18n.Tf("decision.cli_action.owner_only", map[string]any{"owner": ownerName})
		}
		ui.Column(c).FillWidth().Padding(10, 12).Radius(12).Background(ex.MutedBg).
			Border(0.75, ex.SubtleBorder).Role(ui.RoleStatus).Children(func() {
			ui.Text(c, ownerMsg).FontSize(12.5).LineHeight(1.38).TextColor(t.TextMuted)
		})
		return
	}

	ui.Text(c, i18n.T("decision.cli_action.no_remember_note")).
		FontSize(11.5).LineHeight(1.35).TextColor(ex.TextSubtle)

	if st.isHighRiskArmed() {
		return
	}

	// Never render any "Always allow" / can_remember option for cli_action_confirmation.
	ui.Row(c).FillWidth().Gap(8).Children(func() {
		denyTxt := resolved.DenyLabel
		if busyAction == "deny" {
			denyTxt = i18n.T("decision.denying")
		}
		denyBtn := SecondaryTouchButton(c, denyTxt, busy)
		denyBtn.Grow(1).Basis(0)
		if denyBtn.Clicked() && !busy && cb.OnDecide != nil {
			if IsDecisionExpired(card, nowFn()) || !CanDecideCliAction(card, cb.CurrentActorID) {
				st.clearHighRiskArm()
				return
			}
			st.clearHighRiskArm()
			HapticWarning()
			st.SetBusy("deny")
			cb.OnDecide(roomID, card.DecisionID, api.DecisionRequest{
				Decision:        "deny",
				ExpectedVersion: card.Version,
				Remember:        false,
				ApprovalScope:   "",
			})
		}

		appTxt := resolved.ApproveLabel
		if busyAction == "approve" {
			appTxt = i18n.T("decision.approving")
		}
		var appBtn ui.Element
		if resolved.RequiresTwoStep {
			appBtn = DangerTouchButton(c, appTxt, busy)
		} else {
			appBtn = PrimaryTouchButton(c, appTxt, busy)
		}
		appBtn.Grow(1).Basis(0)
		if appBtn.Clicked() && !busy && cb.OnDecide != nil {
			if !resolved.ParseValid || IsDecisionExpired(card, nowFn()) || !CanDecideCliAction(card, cb.CurrentActorID) {
				st.clearHighRiskArm()
				return
			}
			req := api.DecisionRequest{
				Decision:        "approve",
				ExpectedVersion: card.Version,
				Remember:        false,
				ApprovalScope:   "",
			}
			if resolved.RequiresTwoStep {
				HapticWarning()
				st.armHighRisk(
					"approve",
					req,
					resolved.Title,
					i18n.T("decision.cli_action.arm_confirm_btn"),
				)
				return
			}
			HapticSuccess()
			st.SetBusy("approve")
			cb.OnDecide(roomID, card.DecisionID, req)
		}
	})
}

func isUnsafeCliActionRune(r rune) bool {
	return r < 0x20 || (r >= 0x7F && r <= 0x9F) || isBidiControlRune(r) || r == 0x2028 || r == 0x2029
}

// SanitizeCliActionLabel strips ASCII/C1 control and Bidi characters and
// normalizes whitespace for single-line display labels on cli_action_confirmation cards.
func SanitizeCliActionLabel(raw string, maxRunes int) string {
	return sanitizeCliActionSingleLine(raw, maxRunes)
}

func sanitizeCliActionSingleLine(raw string, maxRunes int) string {
	if !utf8.ValidString(raw) {
		raw = strings.ToValidUTF8(raw, "\uFFFD")
	}
	cleaned := strings.Map(func(r rune) rune {
		if isUnsafeCliActionRune(r) {
			return ' '
		}
		return r
	}, raw)
	cleaned = strings.Join(strings.Fields(cleaned), " ")
	return truncateEllipsis(cleaned, maxRunes)
}

func sanitizeCliActionRationale(raw string, maxRunes int) string {
	if !utf8.ValidString(raw) {
		raw = strings.ToValidUTF8(raw, "\uFFFD")
	}
	cleaned := strings.Map(func(r rune) rune {
		if r == '\n' || r == '\r' || r == '\t' {
			return ' '
		}
		if isUnsafeCliActionRune(r) {
			return -1
		}
		return r
	}, raw)
	cleaned = strings.Join(strings.Fields(cleaned), " ")
	return truncateEllipsis(cleaned, maxRunes)
}
