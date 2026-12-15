package policy

import (
	"fmt"
	"strings"
)

// AutoReviewLock holds organization-enforced Auto-review and Outbound Circuit
// Breaker constraints merged monotonically through Enterprise Policy Lock.
type AutoReviewLock struct {
	Locked                   bool     `json:"locked"`
	PolicyVersion            string   `json:"policy_version,omitempty"`
	AskFirstCategories       []string `json:"locked_ask_first_categories,omitempty"`
	LockedBlockCategories    []string `json:"locked_block_categories,omitempty"`
	DisableGraduatedAutonomy bool     `json:"disable_graduated_autonomy,omitempty"`
	RequireLocalModel        bool     `json:"require_local_model,omitempty"`
	MaxOutboundRPM           int      `json:"max_outbound_requests_per_minute,omitempty"`
	MaxOutboundRPH           int      `json:"max_outbound_requests_per_hour,omitempty"`
	MaxConsecutiveErrors     int      `json:"max_consecutive_errors,omitempty"`
}

// NormalizeAutoReviewLock canonicalizes and returns a defensive copy of lock.
func NormalizeAutoReviewLock(lock AutoReviewLock) AutoReviewLock {
	out := AutoReviewLock{
		Locked:                   lock.Locked,
		PolicyVersion:            strings.TrimSpace(lock.PolicyVersion),
		DisableGraduatedAutonomy: lock.DisableGraduatedAutonomy,
		RequireLocalModel:        lock.RequireLocalModel,
		MaxOutboundRPM:           max(0, lock.MaxOutboundRPM),
		MaxOutboundRPH:           max(0, lock.MaxOutboundRPH),
		MaxConsecutiveErrors:     max(0, lock.MaxConsecutiveErrors),
	}
	out.AskFirstCategories = normalizeAutoReviewCategories(lock.AskFirstCategories)
	out.LockedBlockCategories = normalizeAutoReviewCategories(lock.LockedBlockCategories)
	if len(out.AskFirstCategories) > 0 || len(out.LockedBlockCategories) > 0 ||
		out.DisableGraduatedAutonomy || out.RequireLocalModel ||
		out.MaxOutboundRPM > 0 || out.MaxOutboundRPH > 0 ||
		out.MaxConsecutiveErrors > 0 {
		out.Locked = true
	}
	return out
}

// ValidateAutoReviewConfigUpdate enforces organization Auto-review ceilings.
func ValidateAutoReviewConfigUpdate(
	lock AutoReviewLock,
	enabled bool,
	preferLocalModel bool,
	breakerEnabled bool,
	maxRPM int,
	maxRPH int,
	maxConsecutive int,
) error {
	if !lock.Locked {
		return nil
	}
	if !enabled {
		return &PolicyLockedError{
			Code:      ErrorCodePolicyLocked,
			Field:     "autoreview.enabled",
			Reason:    "autoreview_locked_by_org",
			OrgFloor:  "true",
			Attempted: "false",
		}
	}
	if lock.RequireLocalModel && !preferLocalModel {
		return &PolicyLockedError{
			Code:      ErrorCodePolicyLocked,
			Field:     "autoreview.local_model.prefer_local_model",
			Reason:    "local_model_required_by_org",
			OrgFloor:  "true",
			Attempted: "false",
		}
	}
	if !breakerEnabled {
		return &PolicyLockedError{
			Code:      ErrorCodePolicyLocked,
			Field:     "autoreview.circuit_breaker.enabled",
			Reason:    "outbound_breaker_locked_by_org",
			OrgFloor:  "true",
			Attempted: "false",
		}
	}
	if lock.MaxOutboundRPM > 0 && (maxRPM <= 0 || maxRPM > lock.MaxOutboundRPM) {
		return &PolicyLockedError{
			Code:      ErrorCodePolicyLocked,
			Field:     "autoreview.circuit_breaker.max_requests_per_minute",
			Reason:    "outbound_rpm_exceeds_org_ceiling",
			OrgFloor:  fmt.Sprintf("%d", lock.MaxOutboundRPM),
			Attempted: fmt.Sprintf("%d", maxRPM),
		}
	}
	if lock.MaxOutboundRPH > 0 && (maxRPH <= 0 || maxRPH > lock.MaxOutboundRPH) {
		return &PolicyLockedError{
			Code:      ErrorCodePolicyLocked,
			Field:     "autoreview.circuit_breaker.max_requests_per_hour",
			Reason:    "outbound_rph_exceeds_org_ceiling",
			OrgFloor:  fmt.Sprintf("%d", lock.MaxOutboundRPH),
			Attempted: fmt.Sprintf("%d", maxRPH),
		}
	}
	if lock.MaxConsecutiveErrors > 0 && (maxConsecutive <= 0 || maxConsecutive > lock.MaxConsecutiveErrors) {
		return &PolicyLockedError{
			Code:      ErrorCodePolicyLocked,
			Field:     "autoreview.circuit_breaker.consecutive_error_threshold",
			Reason:    "outbound_consecutive_errors_exceeds_org_ceiling",
			OrgFloor:  fmt.Sprintf("%d", lock.MaxConsecutiveErrors),
			Attempted: fmt.Sprintf("%d", maxConsecutive),
		}
	}
	return nil
}

// IsCategoryLocked reports whether category is locked to Ask First or Block by org policy.
func (l AutoReviewLock) IsCategoryLocked(category string) bool {
	cat := strings.ToLower(strings.TrimSpace(category))
	if cat == "" {
		return false
	}
	for _, pat := range l.AskFirstCategories {
		if autoReviewCategoryMatches(cat, pat) {
			return true
		}
	}
	for _, pat := range l.LockedBlockCategories {
		if autoReviewCategoryMatches(cat, pat) {
			return true
		}
	}
	return false
}

func autoReviewCategoryMatches(cat, pattern string) bool {
	p := strings.ToLower(strings.TrimSpace(pattern))
	if p == "" {
		return false
	}
	if p == "*" || p == cat {
		return true
	}
	if strings.HasSuffix(p, ".*") {
		return strings.HasPrefix(cat, strings.TrimSuffix(p, "*"))
	}
	return false
}

func normalizeAutoReviewCategories(items []string) []string {
	if len(items) == 0 {
		return nil
	}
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
