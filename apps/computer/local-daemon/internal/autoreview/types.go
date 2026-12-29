// Package autoreview implements LingerX's local small-model Auto-review Gate,
// Outbound Rate-Limit Circuit Breaker, and 3-Run Graduated Autonomy engine
// (Track T07). It runs strictly on the local machine with zero cloud egress
// when a local small model is available and gracefully degrades to
// deterministic security rules and prompt-injection heuristics otherwise.
package autoreview

import (
	"errors"
	"fmt"
	"strings"
)

// Decision is the orthogonal 3-state verdict produced by the Auto-review Gate.
// It never overrides T01's payload hash lock on execution.
type Decision string

const (
	// DecisionAllow permits execution without escalating to a human card.
	DecisionAllow Decision = "allow"
	// DecisionAsk pauses execution and requests human confirmation.
	DecisionAsk Decision = "ask"
	// DecisionBlock denies execution immediately on the local host.
	DecisionBlock Decision = "block"
)

// RiskTier classifies the intrinsic impact level of a tool action.
type RiskTier string

const (
	// RiskLow covers bounded, easily reversible local or read-oriented actions.
	RiskLow RiskTier = "low"
	// RiskMedium covers routine workspace or browser state transitions.
	RiskMedium RiskTier = "medium"
	// RiskHigh covers sensitive operations requiring explicit review.
	RiskHigh RiskTier = "high"
	// RiskIrreversible covers high-risk boundaries permanently locked to Ask First.
	RiskIrreversible RiskTier = "irreversible"
)

// IrreversibleBoundary names high-risk action boundaries permanently locked to
// Ask First. Graduated autonomy never suggests auto-allowing them.
type IrreversibleBoundary string

const (
	// BoundaryNone indicates the action does not cross an irreversible boundary.
	BoundaryNone IrreversibleBoundary = ""
	// BoundaryOutboundSend covers external email, IM, webhook, or social sends.
	BoundaryOutboundSend IrreversibleBoundary = "outbound_send"
	// BoundaryDestructiveDelete covers deleting files, databases, repos, or records.
	BoundaryDestructiveDelete IrreversibleBoundary = "destructive_delete"
	// BoundaryPaymentSpend covers payments, checkouts, transfers, or purchases.
	BoundaryPaymentSpend IrreversibleBoundary = "payment_spend"
	// BoundarySecurityPolicyMutation covers mutating core security policies, auth, or keys.
	BoundarySecurityPolicyMutation IrreversibleBoundary = "security_policy_mutation"
)

// AllIrreversibleBoundaries lists every boundary permanently locked to Ask First.
var AllIrreversibleBoundaries = []IrreversibleBoundary{
	BoundaryOutboundSend,
	BoundaryDestructiveDelete,
	BoundaryPaymentSpend,
	BoundarySecurityPolicyMutation,
}

// ReviewEngine identifies which local evaluation path produced a verdict.
type ReviewEngine string

const (
	// EngineLocalModel indicates zero-egress loopback small-model inference.
	EngineLocalModel ReviewEngine = "local_model"
	// EngineDeterministicFallback indicates deterministic rules + prompt-injection scan.
	EngineDeterministicFallback ReviewEngine = "deterministic_fallback"
)

// RuleAction selects whether a personal rule requires confirmation or allows automatically.
// AskFirst ALWAYS takes precedence over AllowAutomatically.
type RuleAction string

const (
	// RuleAskFirst requires human confirmation whenever matched; always wins ties.
	RuleAskFirst RuleAction = "ask_first"
	// RuleAllowAutomatically permits matching non-irreversible actions automatically.
	RuleAllowAutomatically RuleAction = "allow_automatically"
)

// PersonalRule defines one user-authored natural-language review rule with
// optional structured matchers for deterministic fallback when no local LLM is ready.
type PersonalRule struct {
	ID          string     `json:"id"`
	Label       string     `json:"label,omitempty"`
	Instruction string     `json:"instruction"`
	Action      RuleAction `json:"action"`
	Surfaces    []string   `json:"surfaces,omitempty"`
	Categories  []string   `json:"categories,omitempty"`
	Domains     []string   `json:"domains,omitempty"`
	Tools       []string   `json:"tools,omitempty"`
	Enabled     bool       `json:"enabled"`
	Source      string     `json:"source,omitempty"`
	CreatedAt   string     `json:"created_at,omitempty"`
	UpdatedAt   string     `json:"updated_at,omitempty"`
}

// EnterpriseLock carries administrator-enforced Auto-review constraints sourced
// from Enterprise Policy Lock. Members can never weaken or delete these locks.
type EnterpriseLock struct {
	Locked                       bool     `json:"locked"`
	PolicyVersion                string   `json:"policy_version,omitempty"`
	LockedAskFirstCategories     []string `json:"locked_ask_first_categories,omitempty"`
	LockedBlockCategories        []string `json:"locked_block_categories,omitempty"`
	DisableGraduatedAutonomy     bool     `json:"disable_graduated_autonomy,omitempty"`
	RequireLocalModel            bool     `json:"require_local_model,omitempty"`
	MaxOutboundRequestsPerMinute int      `json:"max_outbound_requests_per_minute,omitempty"`
	MaxOutboundRequestsPerHour   int      `json:"max_outbound_requests_per_hour,omitempty"`
	MaxConsecutiveErrors         int      `json:"max_consecutive_errors,omitempty"`
}

// LocalModelConfig configures loopback-only local small-model Auto-review.
type LocalModelConfig struct {
	PreferLocalModel bool   `json:"prefer_local_model"`
	EndpointURL      string `json:"endpoint_url,omitempty"`
	ModelID          string `json:"model_id,omitempty"`
	TimeoutMs        int    `json:"timeout_ms,omitempty"`
}

// LocalModelStatus reports whether a loopback local small model is ready now.
type LocalModelStatus struct {
	Ready              bool   `json:"ready"`
	Provider           string `json:"provider,omitempty"`
	ModelID            string `json:"model_id,omitempty"`
	EndpointURL        string `json:"endpoint_url,omitempty"`
	ZeroEgressVerified bool   `json:"zero_egress_verified"`
	FallbackReason     string `json:"fallback_reason,omitempty"`
}

// CircuitBreakerConfig configures conservative per-domain/service rate limits
// and consecutive 429/403 exponential-backoff tripping.
type CircuitBreakerConfig struct {
	Enabled                   bool `json:"enabled"`
	MaxRequestsPerMinute      int  `json:"max_requests_per_minute"`
	MaxRequestsPerHour        int  `json:"max_requests_per_hour"`
	ConsecutiveErrorThreshold int  `json:"consecutive_error_threshold"`
	BaseCooldownSeconds       int  `json:"base_cooldown_seconds"`
	MaxCooldownSeconds        int  `json:"max_cooldown_seconds"`
}

// GateConfig aggregates user-configurable Auto-review and breaker settings.
type GateConfig struct {
	Enabled        bool                 `json:"enabled"`
	LocalModel     LocalModelConfig     `json:"local_model"`
	CircuitBreaker CircuitBreakerConfig `json:"circuit_breaker"`
}

// DefaultGateConfig returns LingerX's conservative anti-ban and zero-egress defaults.
func DefaultGateConfig() GateConfig {
	return GateConfig{
		Enabled: true,
		LocalModel: LocalModelConfig{
			PreferLocalModel: true,
			TimeoutMs:        2500,
		},
		CircuitBreaker: DefaultCircuitBreakerConfig(),
	}
}

// DefaultCircuitBreakerConfig returns conservative outbound thresholds that
// prevent background agents from triggering external account bans.
func DefaultCircuitBreakerConfig() CircuitBreakerConfig {
	return CircuitBreakerConfig{
		Enabled:                   true,
		MaxRequestsPerMinute:      15,
		MaxRequestsPerHour:        80,
		ConsecutiveErrorThreshold: 3,
		BaseCooldownSeconds:       900,  // 15 minutes
		MaxCooldownSeconds:        7200, // 2 hours
	}
}

// TranscriptSnippet carries bounded untrusted context from recent tool outputs,
// emails, or webpages so the local scanner can detect prompt-injection hijacks.
type TranscriptSnippet struct {
	Kind string `json:"kind"`
	Tool string `json:"tool,omitempty"`
	Text string `json:"text"`
}

// EvalRequest describes one pending tool invocation entering the Auto-review Gate.
type EvalRequest struct {
	Surface      string              `json:"surface"`
	Tool         string              `json:"tool"`
	Command      string              `json:"command,omitempty"`
	Input        string              `json:"input,omitempty"`
	TargetURL    string              `json:"target_url,omitempty"`
	TargetDomain string              `json:"target_domain,omitempty"`
	TargetRole   string              `json:"target_role,omitempty"`
	TargetName   string              `json:"target_name,omitempty"`
	Workspace    string              `json:"workspace,omitempty"`
	Subagent     string              `json:"subagent,omitempty"`
	Transcript   []TranscriptSnippet `json:"transcript,omitempty"`
	DryRun       bool                `json:"dry_run,omitempty"`
}

// Verdict is the structured result returned by Gate.Evaluate.
type Verdict struct {
	Decision              Decision             `json:"decision"`
	RiskTier              RiskTier             `json:"risk_tier"`
	ActionCategory        string               `json:"action_category"`
	IrreversibleBoundary  IrreversibleBoundary `json:"irreversible_boundary,omitempty"`
	ReasonCode            string               `json:"reason_code"`
	Rationale             string               `json:"rationale"`
	Engine                ReviewEngine         `json:"engine"`
	LocalZeroEgress       bool                 `json:"local_zero_egress"`
	ModelID               string               `json:"model_id,omitempty"`
	InjectionDetected     bool                 `json:"injection_detected,omitempty"`
	InjectionSignals      []string             `json:"injection_signals,omitempty"`
	MatchedRuleID         string               `json:"matched_rule_id,omitempty"`
	MatchedRuleAction     RuleAction           `json:"matched_rule_action,omitempty"`
	EnterpriseLocked      bool                 `json:"enterprise_locked,omitempty"`
	CanRemember           bool                 `json:"can_remember"`
	CleanApprovalStreak   int                  `json:"clean_approval_streak"`
	SuggestAutoAllow      bool                 `json:"suggest_auto_allow"`
	CircuitBreakerTripped bool                 `json:"circuit_breaker_tripped,omitempty"`
	CircuitBreakerTarget  string               `json:"circuit_breaker_target,omitempty"`
	CircuitBreakerRetryAt string               `json:"circuit_breaker_retry_at,omitempty"`
	LatencyMs             int64                `json:"latency_ms"`
}

// AutonomyCategoryState tracks consecutive clean approvals and remembered
// auto-allow status for one action category.
type AutonomyCategoryState struct {
	Category             string               `json:"category"`
	RiskTier             RiskTier             `json:"risk_tier"`
	IrreversibleBoundary IrreversibleBoundary `json:"irreversible_boundary,omitempty"`
	CleanApprovalStreak  int                  `json:"clean_approval_streak"`
	RequiredStreak       int                  `json:"required_streak"`
	SuggestAutoAllow     bool                 `json:"suggest_auto_allow"`
	AutoAllowed          bool                 `json:"auto_allowed"`
	LockedAskFirst       bool                 `json:"locked_ask_first"`
	LastApprovedAt       string               `json:"last_approved_at,omitempty"`
	LastDeniedAt         string               `json:"last_denied_at,omitempty"`
	PromotedAt           string               `json:"promoted_at,omitempty"`
}

// BreakerTripReason classifies why an outbound circuit breaker opened.
type BreakerTripReason string

const (
	// TripReasonMinuteQuota reports exceeding per-minute request caps.
	TripReasonMinuteQuota BreakerTripReason = "minute_quota_exceeded"
	// TripReasonHourQuota reports exceeding per-hour request caps.
	TripReasonHourQuota BreakerTripReason = "hour_quota_exceeded"
	// TripReasonConsecutiveHTTP reports consecutive 429/403 upstream rejections.
	TripReasonConsecutiveHTTP BreakerTripReason = "consecutive_429_403"
	// TripReasonUpstreamRateLimit reports an explicit upstream rate-limit signal.
	TripReasonUpstreamRateLimit BreakerTripReason = "upstream_rate_limited"
	// TripReasonExplicitDenial requires a manual reset after a target refused access.
	TripReasonExplicitDenial BreakerTripReason = "explicit_denial"
	// TripReasonTransientLimit requires a manual reset after repeated transient failures.
	TripReasonTransientLimit BreakerTripReason = "transient_limit"
)

// BreakerTargetState describes live counters and open-circuit state for one domain/service.
type BreakerTargetState struct {
	Target            string            `json:"target"`
	State             string            `json:"state"` // "closed" | "open"
	RequestsLastMin   int               `json:"requests_last_minute"`
	RequestsLastHour  int               `json:"requests_last_hour"`
	ConsecutiveErrors int               `json:"consecutive_errors"`
	LastStatusCode    int               `json:"last_status_code,omitempty"`
	TripCount         int               `json:"trip_count"`
	TripReason        BreakerTripReason `json:"trip_reason,omitempty"`
	TrippedAt         string            `json:"tripped_at,omitempty"`
	CooldownUntil     string            `json:"cooldown_until,omitempty"`
	Halted            bool              `json:"halted,omitempty"`
	HaltedAt          string            `json:"halted_at,omitempty"`
	AlertEmitted      bool              `json:"alert_emitted,omitempty"`
	RetryAfterUntil   string            `json:"retry_after_until,omitempty"`
	LastRequestAt     string            `json:"last_request_at,omitempty"`
}

// BreakerAlert is an operator-facing active alert emitted when a domain/service trips.
type BreakerAlert struct {
	Target               string            `json:"target"`
	State                string            `json:"state"`
	Kind                 string            `json:"kind"`
	Reason               BreakerTripReason `json:"reason"`
	RequestsLastMin      int               `json:"requests_last_minute"`
	RequestsLastHour     int               `json:"requests_last_hour"`
	LimitPerMin          int               `json:"limit_per_minute"`
	LimitPerHour         int               `json:"limit_per_hour"`
	ConsecutiveErrors    int               `json:"consecutive_errors"`
	LastStatusCode       int               `json:"last_status_code,omitempty"`
	TrippedAt            string            `json:"tripped_at"`
	CooldownUntil        string            `json:"cooldown_until"`
	RetryAfterUntil      string            `json:"retry_after_until,omitempty"`
	ShouldNotify         bool              `json:"should_notify,omitempty"`
	CanManualReset       bool              `json:"can_manual_reset"`
	ManualResumeRequired bool              `json:"manual_resume_required"`
}

// AuditRecord stores one secret-free Auto-review evaluation entry.
type AuditRecord struct {
	ID                   string               `json:"id"`
	Timestamp            string               `json:"timestamp"`
	Surface              string               `json:"surface"`
	Tool                 string               `json:"tool"`
	ActionCategory       string               `json:"action_category"`
	Decision             Decision             `json:"decision"`
	RiskTier             RiskTier             `json:"risk_tier"`
	IrreversibleBoundary IrreversibleBoundary `json:"irreversible_boundary,omitempty"`
	Engine               ReviewEngine         `json:"engine"`
	ReasonCode           string               `json:"reason_code"`
	TargetDomain         string               `json:"target_domain,omitempty"`
	InjectionDetected    bool                 `json:"injection_detected,omitempty"`
	LatencyMs            int64                `json:"latency_ms"`
}

// StatusSnapshot aggregates live Auto-review, circuit breaker, rules, and autonomy state.
type StatusSnapshot struct {
	Config                 GateConfig              `json:"config"`
	LocalModelStatus       LocalModelStatus        `json:"local_model_status"`
	EnterpriseLock         EnterpriseLock          `json:"enterprise_lock"`
	PersonalRules          []PersonalRule          `json:"personal_rules"`
	CircuitBreakerAlerts   []BreakerAlert          `json:"circuit_breaker_alerts"`
	CircuitBreakerTargets  []BreakerTargetState    `json:"circuit_breaker_targets"`
	AutonomyCategories     []AutonomyCategoryState `json:"autonomy_categories"`
	IrreversibleBoundaries []IrreversibleBoundary  `json:"irreversible_boundaries"`
	RecentAudits           []AuditRecord           `json:"recent_audits"`
}

// ErrorCodePolicyLocked matches TeamHub Enterprise Policy Lock's machine-readable code.
const ErrorCodePolicyLocked = "POLICY_LOCKED"

// ErrPolicyLocked is matched with errors.Is when an enterprise lock rejects a mutation.
var ErrPolicyLocked = errors.New("setting is locked by enterprise policy")

// ErrInvalidInput indicates malformed rule, config, or evaluation input.
var ErrInvalidInput = errors.New("invalid autoreview input")

// ErrNonLoopbackEndpoint rejects any attempt to send local Auto-review inference
// to a non-loopback host, guaranteeing 0 bytes of cloud egress.
var ErrNonLoopbackEndpoint = errors.New("local autoreview model endpoint must be loopback")

// PolicyLockedError carries structured detail when enterprise policy blocks a downgrade.
type PolicyLockedError struct {
	Code   string `json:"code"`
	Field  string `json:"field"`
	Reason string `json:"reason"`
}

// Error implements error.
func (e *PolicyLockedError) Error() string {
	if e == nil {
		return ErrorCodePolicyLocked
	}
	return fmt.Sprintf("%s: %s (%s)", e.Code, e.Field, e.Reason)
}

// Is allows errors.Is(err, ErrPolicyLocked).
func (e *PolicyLockedError) Is(target error) bool {
	return target == ErrPolicyLocked
}

// normalizeCategory canonicalizes an action category key.
func normalizeCategory(raw string) string {
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	trimmed = strings.ReplaceAll(trimmed, " ", "_")
	return trimmed
}
