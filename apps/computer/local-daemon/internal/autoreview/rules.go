package autoreview

import (
	"fmt"
	"slices"
	"strings"
)

const (
	maxPersonalRules        = 128
	maxRuleInstructionRunes = 500
	maxRuleLabelRunes       = 120
)

// RuleMatch describes a deterministic match against one PersonalRule.
type RuleMatch struct {
	Matched bool
	Rule    PersonalRule
}

// ValidatePersonalRule validates and normalizes a personal natural-language review rule.
func ValidatePersonalRule(rule PersonalRule) (PersonalRule, error) {
	rule.ID = strings.TrimSpace(rule.ID)
	rule.Label = strings.TrimSpace(rule.Label)
	rule.Instruction = strings.TrimSpace(rule.Instruction)
	if rule.Instruction == "" {
		return PersonalRule{}, fmt.Errorf("%w: rule instruction is required", ErrInvalidInput)
	}
	if len([]rune(rule.Instruction)) > maxRuleInstructionRunes {
		return PersonalRule{}, fmt.Errorf("%w: rule instruction exceeds %d characters", ErrInvalidInput, maxRuleInstructionRunes)
	}
	if len([]rune(rule.Label)) > maxRuleLabelRunes {
		return PersonalRule{}, fmt.Errorf("%w: rule label exceeds %d characters", ErrInvalidInput, maxRuleLabelRunes)
	}
	switch rule.Action {
	case RuleAskFirst, RuleAllowAutomatically:
	default:
		return PersonalRule{}, fmt.Errorf("%w: rule action must be ask_first or allow_automatically", ErrInvalidInput)
	}
	rule.Surfaces = normalizeStringList(rule.Surfaces)
	rule.Categories = normalizeCategoryList(rule.Categories)
	rule.Domains = normalizeDomainList(rule.Domains)
	rule.Tools = normalizeStringList(rule.Tools)
	if rule.Source == "" {
		rule.Source = "user"
	}
	return rule, nil
}

// EvaluatePersonalRules evaluates structured matchers on enabled personal rules.
// Precedence invariant: ANY matching "ask_first" rule ALWAYS overrides any
// matching "allow_automatically" rule, regardless of rule ordering.
func EvaluatePersonalRules(rules []PersonalRule, req EvalRequest, class ActionClassification) RuleMatch {
	var allowMatch *PersonalRule
	for _, rule := range rules {
		if !rule.Enabled {
			continue
		}
		if !ruleMatchesDeterministically(rule, req, class) {
			continue
		}
		if rule.Action == RuleAskFirst {
			// Ask first always wins immediately over any allow_automatically rule.
			return RuleMatch{Matched: true, Rule: rule}
		}
		if rule.Action == RuleAllowAutomatically && allowMatch == nil {
			cp := rule
			allowMatch = &cp
		}
	}
	if allowMatch != nil {
		return RuleMatch{Matched: true, Rule: *allowMatch}
	}
	return RuleMatch{}
}

func ruleMatchesDeterministically(rule PersonalRule, req EvalRequest, class ActionClassification) bool {
	hasStructured := len(rule.Surfaces) > 0 || len(rule.Categories) > 0 || len(rule.Domains) > 0 || len(rule.Tools) > 0
	if !hasStructured {
		// Pure natural-language rules without structured matchers are evaluated
		// by the local small model; in deterministic fallback they do not
		// wildcard-match unrelated actions.
		return false
	}
	if len(rule.Surfaces) > 0 && !slices.Contains(rule.Surfaces, strings.ToLower(class.Surface)) {
		return false
	}
	if len(rule.Categories) > 0 {
		matchedCat := false
		for _, pat := range rule.Categories {
			if matchesCategoryPattern(class.ActionCategory, pat) {
				matchedCat = true
				break
			}
		}
		if !matchedCat {
			return false
		}
	}
	if len(rule.Domains) > 0 {
		if class.TargetDomain == "" {
			return false
		}
		matchedDomain := false
		for _, dom := range rule.Domains {
			if domainRuleMatches(class.TargetDomain, dom) {
				matchedDomain = true
				break
			}
		}
		if !matchedDomain {
			return false
		}
	}
	if len(rule.Tools) > 0 {
		toolLower := strings.ToLower(strings.TrimSpace(req.Tool))
		matchedTool := false
		for _, t := range rule.Tools {
			if t == "*" || t == toolLower || (strings.HasSuffix(t, "*") && strings.HasPrefix(toolLower, strings.TrimSuffix(t, "*"))) {
				matchedTool = true
				break
			}
		}
		if !matchedTool {
			return false
		}
	}
	return true
}

func domainRuleMatches(targetDomain, pattern string) bool {
	t := NormalizeDomain(targetDomain)
	p := strings.ToLower(strings.TrimSpace(pattern))
	if t == "" || p == "" {
		return false
	}
	if p == "*" {
		return true
	}
	if strings.HasPrefix(p, "*.") {
		base := strings.TrimPrefix(p, "*.")
		return t == base || strings.HasSuffix(t, "."+base)
	}
	return t == NormalizeDomain(p)
}

// ValidateConfigAgainstEnterpriseLock enforces monotonic Enterprise Policy Lock
// ceilings: members can tighten rate limits or keep Auto-review enabled, but
// can never disable a locked gate or loosen rate limits past the org ceiling.
func ValidateConfigAgainstEnterpriseLock(cfg GateConfig, lock EnterpriseLock) error {
	if !lock.Locked {
		return nil
	}
	if !cfg.Enabled {
		return &PolicyLockedError{
			Code:   ErrorCodePolicyLocked,
			Field:  "autoreview.enabled",
			Reason: "organization security policy locks Local Auto-review enabled",
		}
	}
	if lock.RequireLocalModel && !cfg.LocalModel.PreferLocalModel {
		return &PolicyLockedError{
			Code:   ErrorCodePolicyLocked,
			Field:  "autoreview.local_model.prefer_local_model",
			Reason: "organization security policy requires local-only Auto-review inference",
		}
	}
	if !cfg.CircuitBreaker.Enabled {
		return &PolicyLockedError{
			Code:   ErrorCodePolicyLocked,
			Field:  "autoreview.circuit_breaker.enabled",
			Reason: "organization security policy locks the outbound circuit breaker enabled",
		}
	}
	if lock.MaxOutboundRequestsPerMinute > 0 && cfg.CircuitBreaker.MaxRequestsPerMinute > lock.MaxOutboundRequestsPerMinute {
		return &PolicyLockedError{
			Code:   ErrorCodePolicyLocked,
			Field:  "autoreview.circuit_breaker.max_requests_per_minute",
			Reason: fmt.Sprintf("cannot exceed organization ceiling of %d requests/minute", lock.MaxOutboundRequestsPerMinute),
		}
	}
	if lock.MaxOutboundRequestsPerHour > 0 && cfg.CircuitBreaker.MaxRequestsPerHour > lock.MaxOutboundRequestsPerHour {
		return &PolicyLockedError{
			Code:   ErrorCodePolicyLocked,
			Field:  "autoreview.circuit_breaker.max_requests_per_hour",
			Reason: fmt.Sprintf("cannot exceed organization ceiling of %d requests/hour", lock.MaxOutboundRequestsPerHour),
		}
	}
	if lock.MaxConsecutiveErrors > 0 && cfg.CircuitBreaker.ConsecutiveErrorThreshold > lock.MaxConsecutiveErrors {
		return &PolicyLockedError{
			Code:   ErrorCodePolicyLocked,
			Field:  "autoreview.circuit_breaker.consecutive_error_threshold",
			Reason: fmt.Sprintf("cannot exceed organization ceiling of %d consecutive errors", lock.MaxConsecutiveErrors),
		}
	}
	return nil
}

// ClampConfigWithEnterpriseLock applies monotonic enterprise ceilings onto cfg.
func ClampConfigWithEnterpriseLock(cfg GateConfig, lock EnterpriseLock) GateConfig {
	cfg.CircuitBreaker = normalizeCircuitBreakerConfig(cfg.CircuitBreaker)
	if !lock.Locked {
		return cfg
	}
	cfg.Enabled = true
	if lock.RequireLocalModel {
		cfg.LocalModel.PreferLocalModel = true
	}
	cfg.CircuitBreaker.Enabled = true
	if lock.MaxOutboundRequestsPerMinute > 0 && cfg.CircuitBreaker.MaxRequestsPerMinute > lock.MaxOutboundRequestsPerMinute {
		cfg.CircuitBreaker.MaxRequestsPerMinute = lock.MaxOutboundRequestsPerMinute
	}
	if lock.MaxOutboundRequestsPerHour > 0 && cfg.CircuitBreaker.MaxRequestsPerHour > lock.MaxOutboundRequestsPerHour {
		cfg.CircuitBreaker.MaxRequestsPerHour = lock.MaxOutboundRequestsPerHour
	}
	if cfg.CircuitBreaker.MaxRequestsPerHour < cfg.CircuitBreaker.MaxRequestsPerMinute {
		cfg.CircuitBreaker.MaxRequestsPerHour = cfg.CircuitBreaker.MaxRequestsPerMinute
	}
	if lock.MaxConsecutiveErrors > 0 && cfg.CircuitBreaker.ConsecutiveErrorThreshold > lock.MaxConsecutiveErrors {
		cfg.CircuitBreaker.ConsecutiveErrorThreshold = lock.MaxConsecutiveErrors
	}
	return cfg
}

// ValidateRuleAgainstEnterpriseLock prevents a member from creating an
// allow_automatically rule targeting a category locked by enterprise policy or
// permanently locked as an irreversible boundary.
func ValidateRuleAgainstEnterpriseLock(rule PersonalRule, lock EnterpriseLock) error {
	if rule.Action != RuleAllowAutomatically {
		return nil
	}
	for _, cat := range rule.Categories {
		if IsIrreversibleCategory(cat, BoundaryNone) {
			return &PolicyLockedError{
				Code:   ErrorCodePolicyLocked,
				Field:  "rules.categories." + cat,
				Reason: "irreversible high-risk boundaries are permanently locked to Ask First",
			}
		}
		if isCategoryLockedByEnterprise(cat, lock) {
			return &PolicyLockedError{
				Code:   ErrorCodePolicyLocked,
				Field:  "rules.categories." + cat,
				Reason: "organization policy locks this category to Ask First or Block",
			}
		}
	}
	return nil
}

func normalizeStringList(items []string) []string {
	out := make([]string, 0, len(items))
	seen := map[string]bool{}
	for _, item := range items {
		norm := strings.ToLower(strings.TrimSpace(item))
		if norm == "" || seen[norm] {
			continue
		}
		seen[norm] = true
		out = append(out, norm)
	}
	return out
}

func normalizeCategoryList(items []string) []string {
	out := make([]string, 0, len(items))
	seen := map[string]bool{}
	for _, item := range items {
		norm := normalizeCategory(item)
		if norm == "" || seen[norm] {
			continue
		}
		seen[norm] = true
		out = append(out, norm)
	}
	return out
}

func normalizeDomainList(items []string) []string {
	out := make([]string, 0, len(items))
	seen := map[string]bool{}
	for _, item := range items {
		trimmed := strings.ToLower(strings.TrimSpace(item))
		if trimmed == "" {
			continue
		}
		norm := trimmed
		if !strings.HasPrefix(trimmed, "*.") && trimmed != "*" {
			norm = NormalizeDomain(trimmed)
		}
		if norm == "" || seen[norm] {
			continue
		}
		seen[norm] = true
		out = append(out, norm)
	}
	return out
}
