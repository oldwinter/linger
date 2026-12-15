package permissionreview

import (
	"context"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

// AutoReviewHint carries structured metadata from the Local Computer Daemon's
// local Auto-review Gate (Track T07). Server-side classification still enforces
// irreversible boundaries and Enterprise Policy Lock independently.
type AutoReviewHint struct {
	Decision              string   `json:"decision"`
	RiskTier              string   `json:"risk_tier,omitempty"`
	ActionCategory        string   `json:"action_category,omitempty"`
	IrreversibleBoundary  string   `json:"irreversible_boundary,omitempty"`
	ReasonCode            string   `json:"reason_code,omitempty"`
	Rationale             string   `json:"rationale,omitempty"`
	Engine                string   `json:"engine,omitempty"`
	LocalZeroEgress       bool     `json:"local_zero_egress,omitempty"`
	ModelID               string   `json:"model_id,omitempty"`
	InjectionDetected     bool     `json:"injection_detected,omitempty"`
	InjectionSignals      []string `json:"injection_signals,omitempty"`
	EnterpriseLocked      bool     `json:"enterprise_locked,omitempty"`
	CanRemember           bool     `json:"can_remember"`
	CleanApprovalStreak   int      `json:"clean_approval_streak,omitempty"`
	SuggestAutoAllow      bool     `json:"suggest_auto_allow,omitempty"`
	CircuitBreakerTripped bool     `json:"circuit_breaker_tripped,omitempty"`
	CircuitBreakerTarget  string   `json:"circuit_breaker_target,omitempty"`
	CircuitBreakerRetryAt string   `json:"circuit_breaker_retry_at,omitempty"`
}

// AutonomyCategoryInspector reads durable per-category clean approval streaks
// and remembered auto-allow status; typedcard.Service implements it.
type AutonomyCategoryInspector interface {
	RuntimeCategoryAutonomyStatus(ctx context.Context, tenantID, deciderActorID, actionCategory string) (typedcard.CategoryAutonomySummary, error)
}

// EnterpriseAutoReviewLockChecker optionally checks whether an organization's
// Enterprise Policy Lock forbids graduated autonomy or locks a category.
type EnterpriseAutoReviewLockChecker func(ctx context.Context, tenantID, actionCategory string) (locked bool, disableGraduatedAutonomy bool)

func classifyServerActionAutonomy(action Action, evidence Evidence, hint *AutoReviewHint) (category, riskTier, boundary string) {
	if hint != nil && strings.TrimSpace(hint.ActionCategory) != "" {
		category = strings.ToLower(strings.TrimSpace(hint.ActionCategory))
		riskTier = strings.ToLower(strings.TrimSpace(hint.RiskTier))
		boundary = strings.ToLower(strings.TrimSpace(hint.IrreversibleBoundary))
	}
	if category == "" {
		surface := strings.ToLower(strings.TrimSpace(action.Surface))
		tool := strings.ToLower(strings.TrimSpace(action.Tool))
		switch surface {
		case "shell":
			category = "shell.workspace_command"
			riskTier = "medium"
		case "browser":
			category = "browser.interact"
			riskTier = "medium"
		case "file_edit":
			category = "file_edit.workspace"
			riskTier = "low"
		case "connected_app":
			category = "connected_app.workspace_write"
			riskTier = "medium"
		case "automation":
			category = "automation.mutation"
			riskTier = "medium"
		case "subtask_dispatch":
			category = "subtask.dispatch"
			riskTier = "medium"
		default:
			if tool == "" {
				tool = "action"
			}
			category = "tool." + tool
			riskTier = "medium"
		}
	}

	// Server-side irreversible boundary enforcement never trusts client hints to
	// downgrade a high-risk irreversible operation.
	lowerCmd := strings.ToLower(action.Command + " " + action.Input)
	if evidence.Browser != nil {
		lowerCmd += " " + strings.ToLower(evidence.Browser.TargetName)
	}
	switch {
	case strings.Contains(lowerCmd, "rm -rf") || strings.Contains(lowerCmd, "drop table") || strings.Contains(lowerCmd, "git push --force"):
		boundary = "destructive_delete"
		riskTier = "irreversible"
	case strings.Contains(lowerCmd, "pay now") || strings.Contains(lowerCmd, "checkout") || strings.Contains(lowerCmd, "place order") || strings.Contains(lowerCmd, "wire transfer"):
		boundary = "payment_spend"
		riskTier = "irreversible"
	case strings.Contains(lowerCmd, "send_email") || strings.Contains(lowerCmd, "send_draft") || strings.Contains(lowerCmd, "sendmail"):
		boundary = "outbound_send"
		riskTier = "irreversible"
	case strings.Contains(lowerCmd, "sudo ") || strings.Contains(lowerCmd, ".ssh/") || strings.Contains(lowerCmd, "policy_lock"):
		boundary = "security_policy_mutation"
		riskTier = "irreversible"
	}
	if typedcard.IsIrreversibleActionCategory(category, boundary) {
		riskTier = "irreversible"
		if boundary == "" {
			switch {
			case strings.Contains(category, "outbound"):
				boundary = "outbound_send"
			case strings.Contains(category, "delete"):
				boundary = "destructive_delete"
			case strings.Contains(category, "payment"):
				boundary = "payment_spend"
			default:
				boundary = "security_policy_mutation"
			}
		}
	}
	if riskTier == "" {
		riskTier = "medium"
	}
	return category, riskTier, boundary
}

func (s *Service) buildActionAutonomy(
	ctx context.Context,
	input ReviewInput,
	a authority,
) (*typedcard.ActionAutonomyView, bool) {
	category, riskTier, boundary := classifyServerActionAutonomy(input.Action, input.Evidence, input.AutoReview)
	irreversible := typedcard.IsIrreversibleActionCategory(category, boundary)

	enterpriseLocked := input.AutoReview != nil && input.AutoReview.EnterpriseLocked
	disableAutonomy := false
	if s.EnterpriseAutoReviewLock != nil {
		catLocked, disabled := s.EnterpriseAutoReviewLock(ctx, a.tenantID, category)
		enterpriseLocked = enterpriseLocked || catLocked
		disableAutonomy = disabled
	}

	streak := 0
	autoAllowed := false
	if input.AutoReview != nil && input.AutoReview.CleanApprovalStreak > streak {
		streak = input.AutoReview.CleanApprovalStreak
	}
	if inspector, ok := s.Cards.(AutonomyCategoryInspector); ok {
		if summary, err := inspector.RuntimeCategoryAutonomyStatus(ctx, a.tenantID, a.sponsorActorID, category); err == nil {
			if summary.CleanApprovalStreak > streak {
				streak = summary.CleanApprovalStreak
			}
			autoAllowed = summary.AutoAllowed
		}
	}

	injectionDetected := input.AutoReview != nil && input.AutoReview.InjectionDetected
	askFirstMatched := input.AutoReview != nil &&
		(input.AutoReview.ReasonCode == "personal_rule_ask_first" || input.AutoReview.ReasonCode == "local_model_rule_ask_first")
	eligible := !irreversible && !enterpriseLocked && !disableAutonomy && !injectionDetected && riskTier != "high" && riskTier != "irreversible"

	engine := "cloud_judge"
	localZeroEgress := false
	if input.AutoReview != nil && strings.TrimSpace(input.AutoReview.Engine) != "" {
		engine = strings.TrimSpace(input.AutoReview.Engine)
		localZeroEgress = input.AutoReview.LocalZeroEgress
	}

	view := &typedcard.ActionAutonomyView{
		ActionCategory:       category,
		RiskTier:             riskTier,
		IrreversibleBoundary: boundary,
		CanRemember:          eligible,
		CleanApprovalStreak:  streak,
		RequiredStreak:       typedcard.GraduatedAutonomyRequiredStreak,
		SuggestAutoAllow:     eligible && !autoAllowed && streak >= typedcard.GraduatedAutonomyRequiredStreak,
		EnterpriseLocked:     enterpriseLocked || disableAutonomy,
		ReviewEngine:         engine,
		LocalZeroEgress:      localZeroEgress,
	}

	canAutoAllowNow := eligible && autoAllowed && !askFirstMatched
	return view, canAutoAllowNow
}

func shouldSkipCloudJudgeWithLocalAutoReview(hint *AutoReviewHint) bool {
	if hint == nil {
		return false
	}
	return strings.EqualFold(strings.TrimSpace(hint.Decision), "ask") && strings.TrimSpace(hint.Rationale) != ""
}
