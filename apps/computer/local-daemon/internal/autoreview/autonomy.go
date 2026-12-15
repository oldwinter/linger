package autoreview

import (
	"sort"
	"strings"
	"sync"
	"time"
)

// GraduatedAutonomyThreshold is the number of consecutive clean human
// approvals after which LingerX gently suggests upgrading a low/medium-risk
// action category to automatic approval.
const GraduatedAutonomyThreshold = 3

type autonomyRecord struct {
	Category            string               `json:"category"`
	RiskTier            RiskTier             `json:"risk_tier"`
	Boundary            IrreversibleBoundary `json:"irreversible_boundary,omitempty"`
	CleanApprovalStreak int                  `json:"clean_approval_streak"`
	AutoAllowed         bool                 `json:"auto_allowed"`
	LastApprovedAt      string               `json:"last_approved_at,omitempty"`
	LastDeniedAt        string               `json:"last_denied_at,omitempty"`
	PromotedAt          string               `json:"promoted_at,omitempty"`
}

// AutonomySnapshot is the persisted JSON shape for GraduatedAutonomyTracker.
type AutonomySnapshot struct {
	Categories map[string]*autonomyRecord `json:"categories,omitempty"`
}

// GraduatedAutonomyTracker tracks per-category consecutive clean human
// approvals and manages safe promotion to automatic approval for eligible
// low/medium-risk categories while permanently locking irreversible boundaries.
type GraduatedAutonomyTracker struct {
	mu      sync.Mutex
	now     func() time.Time
	records map[string]*autonomyRecord
}

// NewGraduatedAutonomyTracker creates an empty tracker.
func NewGraduatedAutonomyTracker(nowFn func() time.Time) *GraduatedAutonomyTracker {
	if nowFn == nil {
		nowFn = time.Now
	}
	return &GraduatedAutonomyTracker{
		now:     nowFn,
		records: map[string]*autonomyRecord{},
	}
}

// IsIrreversibleCategory reports whether a category or boundary is permanently
// locked to Ask First and never eligible for graduated autonomy promotion.
func IsIrreversibleCategory(category string, boundary IrreversibleBoundary) bool {
	if boundary != BoundaryNone {
		return true
	}
	c := normalizeCategory(category)
	return strings.Contains(c, "outbound_send") ||
		strings.Contains(c, "destructive_delete") ||
		strings.Contains(c, "payment_spend") ||
		strings.Contains(c, "payment_submit") ||
		strings.Contains(c, "security_policy") ||
		strings.Contains(c, "security_change") ||
		strings.Contains(c, "sensitive_path") ||
		strings.Contains(c, "outbound_submit") ||
		strings.Contains(c, "destructive_click") ||
		strings.HasSuffix(c, ".delete")
}

// IsEligibleForAutonomy reports whether an action classification may offer
// "Remember rule for this type" or be suggested for automatic approval after
// 3 consecutive clean human approvals.
func IsEligibleForAutonomy(class ActionClassification, lock EnterpriseLock) bool {
	if lock.DisableGraduatedAutonomy {
		return false
	}
	if IsIrreversibleCategory(class.ActionCategory, class.IrreversibleBoundary) {
		return false
	}
	if class.RiskTier == RiskIrreversible || class.RiskTier == RiskHigh {
		return false
	}
	if isCategoryLockedByEnterprise(class.ActionCategory, lock) {
		return false
	}
	return true
}

// Inspect returns the current streak, auto-allow status, and suggestion flag
// for one classified action without mutating state.
func (t *GraduatedAutonomyTracker) Inspect(class ActionClassification, lock EnterpriseLock) AutonomyCategoryState {
	cat := normalizeCategory(class.ActionCategory)
	eligible := IsEligibleForAutonomy(class, lock)

	t.mu.Lock()
	defer t.mu.Unlock()

	rec := t.records[cat]
	streak := 0
	autoAllowed := false
	lastApproved := ""
	lastDenied := ""
	promotedAt := ""
	if rec != nil {
		streak = rec.CleanApprovalStreak
		autoAllowed = rec.AutoAllowed && eligible
		lastApproved = rec.LastApprovedAt
		lastDenied = rec.LastDeniedAt
		promotedAt = rec.PromotedAt
	}

	suggest := eligible && !autoAllowed && streak >= GraduatedAutonomyThreshold
	return AutonomyCategoryState{
		Category:             cat,
		RiskTier:             class.RiskTier,
		IrreversibleBoundary: class.IrreversibleBoundary,
		CleanApprovalStreak:  streak,
		RequiredStreak:       GraduatedAutonomyThreshold,
		SuggestAutoAllow:     suggest,
		AutoAllowed:          autoAllowed,
		LockedAskFirst:       !eligible,
		LastApprovedAt:       lastApproved,
		LastDeniedAt:         lastDenied,
		PromotedAt:           promotedAt,
	}
}

// RecordDecision updates the consecutive clean-approval streak after a human
// approves or denies an action category (or when execution fails/is corrected).
// Returns the updated category state and any Enterprise Policy Lock error if
// remember was requested for a locked or irreversible category.
func (t *GraduatedAutonomyTracker) RecordDecision(
	category string,
	riskTier RiskTier,
	boundary IrreversibleBoundary,
	approved bool,
	remember bool,
	correctedOrFailed bool,
	lock EnterpriseLock,
) (AutonomyCategoryState, error) {
	cat := normalizeCategory(category)
	if cat == "" {
		return AutonomyCategoryState{}, ErrInvalidInput
	}
	class := ActionClassification{
		ActionCategory:       cat,
		RiskTier:             riskTier,
		IrreversibleBoundary: boundary,
	}
	eligible := IsEligibleForAutonomy(class, lock)

	if remember && !eligible {
		if lock.DisableGraduatedAutonomy || isCategoryLockedByEnterprise(cat, lock) {
			return AutonomyCategoryState{}, &PolicyLockedError{
				Code:   ErrorCodePolicyLocked,
				Field:  "graduated_autonomy." + cat,
				Reason: "enterprise policy locks this category to Ask First",
			}
		}
		return AutonomyCategoryState{}, &PolicyLockedError{
			Code:   ErrorCodePolicyLocked,
			Field:  "irreversible_boundary." + cat,
			Reason: "high-risk irreversible actions are permanently locked to Ask First",
		}
	}

	t.mu.Lock()
	defer t.mu.Unlock()

	nowStr := t.now().UTC().Format(time.RFC3339)
	rec := t.records[cat]
	if rec == nil {
		rec = &autonomyRecord{
			Category: cat,
			RiskTier: riskTier,
			Boundary: boundary,
		}
		t.records[cat] = rec
	}
	if riskTier != "" {
		rec.RiskTier = riskTier
	}
	if boundary != BoundaryNone {
		rec.Boundary = boundary
	}

	if !approved || correctedOrFailed {
		rec.CleanApprovalStreak = 0
		rec.AutoAllowed = false
		rec.LastDeniedAt = nowStr
	} else {
		rec.CleanApprovalStreak++
		rec.LastApprovedAt = nowStr
		if remember && eligible {
			rec.AutoAllowed = true
			rec.PromotedAt = nowStr
		}
	}

	autoAllowed := rec.AutoAllowed && eligible
	return AutonomyCategoryState{
		Category:             cat,
		RiskTier:             rec.RiskTier,
		IrreversibleBoundary: rec.Boundary,
		CleanApprovalStreak:  rec.CleanApprovalStreak,
		RequiredStreak:       GraduatedAutonomyThreshold,
		SuggestAutoAllow:     eligible && !autoAllowed && rec.CleanApprovalStreak >= GraduatedAutonomyThreshold,
		AutoAllowed:          autoAllowed,
		LockedAskFirst:       !eligible,
		LastApprovedAt:       rec.LastApprovedAt,
		LastDeniedAt:         rec.LastDeniedAt,
		PromotedAt:           rec.PromotedAt,
	}, nil
}

// Revoke removes automatic approval and resets the clean-approval streak for category.
func (t *GraduatedAutonomyTracker) Revoke(category string) bool {
	cat := normalizeCategory(category)
	t.mu.Lock()
	defer t.mu.Unlock()

	rec, ok := t.records[cat]
	if !ok {
		return false
	}
	rec.AutoAllowed = false
	rec.CleanApprovalStreak = 0
	rec.PromotedAt = ""
	rec.LastDeniedAt = t.now().UTC().Format(time.RFC3339)
	return true
}

// List returns all tracked category states sorted with promoted and ready categories first.
func (t *GraduatedAutonomyTracker) List(lock EnterpriseLock) []AutonomyCategoryState {
	t.mu.Lock()
	defer t.mu.Unlock()

	out := make([]AutonomyCategoryState, 0, len(t.records))
	for _, rec := range t.records {
		class := ActionClassification{
			ActionCategory:       rec.Category,
			RiskTier:             rec.RiskTier,
			IrreversibleBoundary: rec.Boundary,
		}
		eligible := IsEligibleForAutonomy(class, lock)
		autoAllowed := rec.AutoAllowed && eligible
		out = append(out, AutonomyCategoryState{
			Category:             rec.Category,
			RiskTier:             rec.RiskTier,
			IrreversibleBoundary: rec.Boundary,
			CleanApprovalStreak:  rec.CleanApprovalStreak,
			RequiredStreak:       GraduatedAutonomyThreshold,
			SuggestAutoAllow:     eligible && !autoAllowed && rec.CleanApprovalStreak >= GraduatedAutonomyThreshold,
			AutoAllowed:          autoAllowed,
			LockedAskFirst:       !eligible,
			LastApprovedAt:       rec.LastApprovedAt,
			LastDeniedAt:         rec.LastDeniedAt,
			PromotedAt:           rec.PromotedAt,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].AutoAllowed != out[j].AutoAllowed {
			return out[i].AutoAllowed
		}
		if out[i].SuggestAutoAllow != out[j].SuggestAutoAllow {
			return out[i].SuggestAutoAllow
		}
		return out[i].Category < out[j].Category
	})
	return out
}

// ExportSnapshot returns a deep copy for atomic disk persistence.
func (t *GraduatedAutonomyTracker) ExportSnapshot() AutonomySnapshot {
	t.mu.Lock()
	defer t.mu.Unlock()

	snap := AutonomySnapshot{
		Categories: make(map[string]*autonomyRecord, len(t.records)),
	}
	for k, v := range t.records {
		cp := *v
		snap.Categories[k] = &cp
	}
	return snap
}

// ImportSnapshot restores persisted autonomy streaks and promotions.
func (t *GraduatedAutonomyTracker) ImportSnapshot(snap AutonomySnapshot) {
	t.mu.Lock()
	defer t.mu.Unlock()

	t.records = map[string]*autonomyRecord{}
	for rawKey, rec := range snap.Categories {
		if rec == nil {
			continue
		}
		cat := normalizeCategory(rawKey)
		if cat == "" {
			cat = normalizeCategory(rec.Category)
		}
		if cat == "" {
			continue
		}
		cp := *rec
		cp.Category = cat
		t.records[cat] = &cp
	}
}

func isCategoryLockedByEnterprise(category string, lock EnterpriseLock) bool {
	cat := normalizeCategory(category)
	for _, locked := range lock.LockedAskFirstCategories {
		if matchesCategoryPattern(cat, locked) {
			return true
		}
	}
	for _, blocked := range lock.LockedBlockCategories {
		if matchesCategoryPattern(cat, blocked) {
			return true
		}
	}
	return false
}

func matchesCategoryPattern(category, pattern string) bool {
	p := normalizeCategory(pattern)
	if p == "" {
		return false
	}
	if p == "*" || p == category {
		return true
	}
	if strings.HasSuffix(p, ".*") {
		prefix := strings.TrimSuffix(p, "*")
		return strings.HasPrefix(category, prefix)
	}
	return false
}
