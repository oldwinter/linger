package permission

import (
	"context"
	"strings"
)

// AutoReviewDecision values returned by an attached local AutoReviewer.
const (
	AutoReviewAllow = "allow"
	AutoReviewAsk   = "ask"
	AutoReviewBlock = "block"
)

// AutoReviewHint carries structured local Auto-review metadata forwarded with
// an escalated permission review request to TeamHub so approval cards can
// render 3-tier controls, graduated autonomy suggestions, and irreversible
// boundary locks without duplicating cloud judge work.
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

// AutoReviewOutcome is returned by AutoReviewer.ReviewTool.
type AutoReviewOutcome struct {
	Decision      string
	Message       string
	Hint          *AutoReviewHint
	ExplicitAllow bool
}

// AutoReviewer is an orthogonal local pre-execution gate attached by LingerX
// (Track T07). It produces allow | ask | block without altering T01 payload
// hash locks or macOS system privacy invariants.
type AutoReviewer interface {
	ReviewTool(ctx context.Context, request Request) AutoReviewOutcome
}

func (r *Reviewer) runAutoReview(ctx context.Context, request *Request) (AutoReviewOutcome, bool) {
	if r == nil || r.AutoReview == nil || request == nil {
		return AutoReviewOutcome{}, false
	}
	outcome := r.AutoReview.ReviewTool(ctx, *request)
	if outcome.Hint != nil {
		request.AutoReview = outcome.Hint
	}
	switch strings.ToLower(strings.TrimSpace(outcome.Decision)) {
	case AutoReviewAllow, AutoReviewAsk, AutoReviewBlock:
		outcome.Decision = strings.ToLower(strings.TrimSpace(outcome.Decision))
		return outcome, true
	default:
		return AutoReviewOutcome{}, false
	}
}
