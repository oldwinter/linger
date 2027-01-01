package inferencepool

import (
	"context"
	"fmt"
	"net/http"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/inferencepool/quotamath"
)

// PriorityTier defines queue scheduling priority where smaller numeric values
// are dispatched ahead of larger values (1=high > 2=normal > 3=low).
type PriorityTier int

// Supported queue priority tiers.
const (
	PriorityHigh   PriorityTier = PriorityTier(quotamath.PriorityHigh)
	PriorityNormal PriorityTier = PriorityTier(quotamath.PriorityNormal)
	PriorityLow    PriorityTier = PriorityTier(quotamath.PriorityLow)
)

// NormalizePriority returns a valid PriorityTier, defaulting unknown values to
// PriorityNormal.
func NormalizePriority(p PriorityTier) PriorityTier {
	return PriorityTier(quotamath.NormalizePriority(int(p)))
}

// Int64Ptr returns a pointer to v for constructing partial QuotaRule overrides.
func Int64Ptr(v int64) *int64 { return &v }

// IntPtr returns a pointer to v for constructing partial QuotaRule overrides.
func IntPtr(v int) *int { return &v }

// PriorityPtr returns a pointer to p for constructing partial QuotaRule overrides.
func PriorityPtr(p PriorityTier) *PriorityTier { return &p }

// QuotaRule defines optional quota and concurrency overrides at one policy
// layer (org_default, role, or account). Nil fields inherit from lower layers;
// non-nil zero or negative request/token limits explicitly mean unlimited.
type QuotaRule struct {
	DailyRequestLimit   *int64
	MonthlyRequestLimit *int64
	DailyTokenLimit     *int64
	MonthlyTokenLimit   *int64
	MaxConcurrency      *int
	PriorityTier        *PriorityTier
}

// QuotaPolicies holds the three-tier quota hierarchy resolved with strict
// account > role > org_default precedence.
type QuotaPolicies struct {
	OrgDefault QuotaRule
	ByRole     map[string]QuotaRule
	ByAccount  map[string]QuotaRule
}

// EffectiveQuota holds concrete quota, concurrency, and priority values
// resolved for a single member request.
type EffectiveQuota struct {
	DailyRequestLimit   int64
	MonthlyRequestLimit int64
	DailyTokenLimit     int64
	MonthlyTokenLimit   int64
	MaxConcurrency      int
	PriorityTier        PriorityTier
}

// ResolveEffectiveQuota computes the effective quota for accountID and role
// using strict account > role > org_default precedence.
func ResolveEffectiveQuota(policies QuotaPolicies, accountID, role string) EffectiveQuota {
	var (
		roleRule    quotamath.Rule
		hasRole     bool
		accountRule quotamath.Rule
		hasAccount  bool
	)
	if role != "" && len(policies.ByRole) > 0 {
		if rule, ok := policies.ByRole[role]; ok {
			roleRule = quotaRuleToMath(rule)
			hasRole = true
		}
	}
	if accountID != "" && len(policies.ByAccount) > 0 {
		if rule, ok := policies.ByAccount[accountID]; ok {
			accountRule = quotaRuleToMath(rule)
			hasAccount = true
		}
	}
	resolved := quotamath.ResolveEffective(
		quotaRuleToMath(policies.OrgDefault),
		hasRole,
		roleRule,
		hasAccount,
		accountRule,
	)
	return EffectiveQuota{
		DailyRequestLimit:   resolved.DailyRequestLimit,
		MonthlyRequestLimit: resolved.MonthlyRequestLimit,
		DailyTokenLimit:     resolved.DailyTokenLimit,
		MonthlyTokenLimit:   resolved.MonthlyTokenLimit,
		MaxConcurrency:      resolved.MaxConcurrency,
		PriorityTier:        PriorityTier(resolved.PriorityTier),
	}
}

func quotaRuleToMath(rule QuotaRule) quotamath.Rule {
	out := quotamath.Rule{}
	if rule.DailyRequestLimit != nil {
		out.HasDailyRequestLimit = true
		out.DailyRequestLimit = *rule.DailyRequestLimit
	}
	if rule.MonthlyRequestLimit != nil {
		out.HasMonthlyRequestLimit = true
		out.MonthlyRequestLimit = *rule.MonthlyRequestLimit
	}
	if rule.DailyTokenLimit != nil {
		out.HasDailyTokenLimit = true
		out.DailyTokenLimit = *rule.DailyTokenLimit
	}
	if rule.MonthlyTokenLimit != nil {
		out.HasMonthlyTokenLimit = true
		out.MonthlyTokenLimit = *rule.MonthlyTokenLimit
	}
	if rule.MaxConcurrency != nil {
		out.HasMaxConcurrency = true
		out.MaxConcurrency = *rule.MaxConcurrency
	}
	if rule.PriorityTier != nil {
		out.HasPriorityTier = true
		out.PriorityTier = int(*rule.PriorityTier)
	}
	return out
}

func effectiveQuotaToMath(quota EffectiveQuota) quotamath.Effective {
	return quotamath.Effective{
		DailyRequestLimit:   quotamath.ClampNonNegative(quota.DailyRequestLimit),
		MonthlyRequestLimit: quotamath.ClampNonNegative(quota.MonthlyRequestLimit),
		DailyTokenLimit:     quotamath.ClampNonNegative(quota.DailyTokenLimit),
		MonthlyTokenLimit:   quotamath.ClampNonNegative(quota.MonthlyTokenLimit),
		MaxConcurrency:      quotamath.NormalizeMaxConcurrency(quota.MaxConcurrency),
		PriorityTier:        quotamath.NormalizePriority(int(quota.PriorityTier)),
	}
}

// TokenUsage carries prompt, completion, and total token counts for one request.
type TokenUsage struct {
	PromptTokens     int64 `json:"prompt_tokens"`
	CompletionTokens int64 `json:"completion_tokens"`
	TotalTokens      int64 `json:"total_tokens"`
}

// EffectiveTotal returns TotalTokens when populated, or the overflow-safe sum
// of non-negative PromptTokens and CompletionTokens otherwise.
func (u TokenUsage) EffectiveTotal() int64 {
	return quotamath.EffectiveTokenTotal(u.PromptTokens, u.CompletionTokens, u.TotalTokens)
}

// QuotaReservation tracks an atomically reserved request slot in a QuotaStore
// so completion accounting or pre-upstream rollback targets the exact UTC
// day and month buckets.
type QuotaReservation struct {
	AccountID      string
	DayKey         string
	MonthKey       string
	ReservedTokens int64
	Committed      bool
}

// UsageSnapshot reports a member's current daily and monthly usage counters.
type UsageSnapshot struct {
	AccountID       string
	DayKey          string
	MonthKey        string
	DailyRequests   int64
	MonthlyRequests int64
	DailyTokens     int64
	MonthlyTokens   int64
}

// QuotaStore atomically checks, reserves, reconciles, and rolls back daily and
// monthly request/token quotas per account.
type QuotaStore interface {
	CheckAndReserve(ctx context.Context, accountID string, quota EffectiveQuota, estimatedTokens int64) (QuotaReservation, error)
	CommitUsage(ctx context.Context, res QuotaReservation, usage TokenUsage) error
	ReleaseReservation(ctx context.Context, res QuotaReservation) error
	GetUsage(ctx context.Context, accountID string) UsageSnapshot
}

type accountQuotaCounters struct {
	dayKey          string
	dailyRequests   int64
	dailyTokens     int64
	monthKey        string
	monthlyRequests int64
	monthlyTokens   int64
}

// MemoryQuotaStore is a concurrency-safe in-memory QuotaStore with UTC daily
// and monthly windows.
type MemoryQuotaStore struct {
	now func() time.Time

	mu             sync.Mutex
	accounts       map[string]*accountQuotaCounters
	lastPruneDay   string
	lastPruneMonth string
}

// NewMemoryQuotaStore creates an atomic in-memory QuotaStore using now as its
// clock (defaults to time.Now).
func NewMemoryQuotaStore(now func() time.Time) *MemoryQuotaStore {
	if now == nil {
		now = time.Now
	}
	return &MemoryQuotaStore{
		now:      now,
		accounts: make(map[string]*accountQuotaCounters),
	}
}

// CheckAndReserve atomically verifies daily and monthly request and token
// quotas for accountID and increments request counters when permitted. On
// violation it returns a *PoolError wrapping ErrQuotaExceeded with HTTP 429 and
// RetryAfter set to the duration until the exceeded UTC window resets.
func (s *MemoryQuotaStore) CheckAndReserve(_ context.Context, accountID string, quota EffectiveQuota, estimatedTokens int64) (QuotaReservation, error) {
	now := s.now().UTC()
	dayKey := now.Format("2006-01-02")
	monthKey := now.Format("2006-01")

	s.mu.Lock()
	defer s.mu.Unlock()

	if s.lastPruneDay != dayKey || s.lastPruneMonth != monthKey {
		s.pruneStaleLocked(dayKey, monthKey)
	}

	var current quotamath.Counters
	if existing, ok := s.accounts[accountID]; ok {
		if existing.dayKey == dayKey {
			current.DailyRequests = quotamath.ClampNonNegative(existing.dailyRequests)
			current.DailyTokens = quotamath.ClampNonNegative(existing.dailyTokens)
		}
		if existing.monthKey == monthKey {
			current.MonthlyRequests = quotamath.ClampNonNegative(existing.monthlyRequests)
			current.MonthlyTokens = quotamath.ClampNonNegative(existing.monthlyTokens)
		}
	}

	next, reservedTokens, exceededScope := quotamath.CheckAndReserve(
		current,
		effectiveQuotaToMath(quota),
		estimatedTokens,
	)
	switch exceededScope {
	case quotamath.LimitScopeDailyRequests:
		return QuotaReservation{}, quotaExceededError("daily_requests", durationUntilNextUTCDay(now))
	case quotamath.LimitScopeMonthlyRequests:
		return QuotaReservation{}, quotaExceededError("monthly_requests", durationUntilNextUTCMonth(now))
	case quotamath.LimitScopeDailyTokens:
		return QuotaReservation{}, quotaExceededError("daily_tokens", durationUntilNextUTCDay(now))
	case quotamath.LimitScopeMonthlyTokens:
		return QuotaReservation{}, quotaExceededError("monthly_tokens", durationUntilNextUTCMonth(now))
	}

	c := s.getOrResetLocked(accountID, dayKey, monthKey)
	c.dailyRequests = next.DailyRequests
	c.monthlyRequests = next.MonthlyRequests
	c.dailyTokens = next.DailyTokens
	c.monthlyTokens = next.MonthlyTokens

	return QuotaReservation{
		AccountID:      accountID,
		DayKey:         dayKey,
		MonthKey:       monthKey,
		ReservedTokens: reservedTokens,
	}, nil
}

// CommitUsage reconciles actual token counts against a previously accepted
// reservation.
func (s *MemoryQuotaStore) CommitUsage(_ context.Context, res QuotaReservation, usage TokenUsage) error {
	actual := usage.EffectiveTotal()

	s.mu.Lock()
	defer s.mu.Unlock()

	c, ok := s.accounts[res.AccountID]
	if !ok {
		return nil
	}
	current := quotamath.Counters{
		DailyRequests:   quotamath.ClampNonNegative(c.dailyRequests),
		MonthlyRequests: quotamath.ClampNonNegative(c.monthlyRequests),
		DailyTokens:     quotamath.ClampNonNegative(c.dailyTokens),
		MonthlyTokens:   quotamath.ClampNonNegative(c.monthlyTokens),
	}
	next := quotamath.CommitCounters(
		current,
		c.dayKey == res.DayKey,
		c.monthKey == res.MonthKey,
		res.ReservedTokens,
		actual,
	)
	c.dailyTokens = next.DailyTokens
	c.monthlyTokens = next.MonthlyTokens
	return nil
}

// ReleaseReservation rolls back a reservation when a request fails before being
// dispatched to any inference node (for example, queue timeout or no node).
func (s *MemoryQuotaStore) ReleaseReservation(_ context.Context, res QuotaReservation) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	c, ok := s.accounts[res.AccountID]
	if !ok {
		return nil
	}
	current := quotamath.Counters{
		DailyRequests:   quotamath.ClampNonNegative(c.dailyRequests),
		MonthlyRequests: quotamath.ClampNonNegative(c.monthlyRequests),
		DailyTokens:     quotamath.ClampNonNegative(c.dailyTokens),
		MonthlyTokens:   quotamath.ClampNonNegative(c.monthlyTokens),
	}
	next := quotamath.ReleaseCounters(
		current,
		c.dayKey == res.DayKey,
		c.monthKey == res.MonthKey,
		res.ReservedTokens,
	)
	c.dailyRequests = next.DailyRequests
	c.dailyTokens = next.DailyTokens
	c.monthlyRequests = next.MonthlyRequests
	c.monthlyTokens = next.MonthlyTokens
	return nil
}

// GetUsage returns the current UTC daily and monthly counters for accountID
// without mutating internal map state.
func (s *MemoryQuotaStore) GetUsage(_ context.Context, accountID string) UsageSnapshot {
	now := s.now().UTC()
	dayKey := now.Format("2006-01-02")
	monthKey := now.Format("2006-01")

	s.mu.Lock()
	defer s.mu.Unlock()

	snap := UsageSnapshot{
		AccountID: accountID,
		DayKey:    dayKey,
		MonthKey:  monthKey,
	}
	c, ok := s.accounts[accountID]
	if !ok {
		return snap
	}
	if c.dayKey == dayKey {
		snap.DailyRequests = c.dailyRequests
		snap.DailyTokens = c.dailyTokens
	}
	if c.monthKey == monthKey {
		snap.MonthlyRequests = c.monthlyRequests
		snap.MonthlyTokens = c.monthlyTokens
	}
	return snap
}

func (s *MemoryQuotaStore) pruneStaleLocked(dayKey, monthKey string) {
	for id, c := range s.accounts {
		if c.monthKey != monthKey {
			delete(s.accounts, id)
			continue
		}
		if c.dayKey != dayKey && c.monthlyRequests == 0 && c.monthlyTokens == 0 {
			delete(s.accounts, id)
		}
	}
	s.lastPruneDay = dayKey
	s.lastPruneMonth = monthKey
}

func (s *MemoryQuotaStore) getOrResetLocked(accountID, dayKey, monthKey string) *accountQuotaCounters {
	c, ok := s.accounts[accountID]
	if !ok {
		c = &accountQuotaCounters{
			dayKey:   dayKey,
			monthKey: monthKey,
		}
		s.accounts[accountID] = c
		return c
	}
	if c.dayKey != dayKey {
		c.dayKey = dayKey
		c.dailyRequests = 0
		c.dailyTokens = 0
	}
	if c.monthKey != monthKey {
		c.monthKey = monthKey
		c.monthlyRequests = 0
		c.monthlyTokens = 0
	}
	return c
}

func quotaExceededError(scope string, retryAfter time.Duration) error {
	if retryAfter < time.Second {
		retryAfter = time.Second
	}
	return &PoolError{
		Code:       ErrCodeQuotaExceeded,
		Message:    fmt.Sprintf("quota limit exceeded for %s", scope),
		HTTPStatus: http.StatusTooManyRequests,
		RetryAfter: retryAfter,
		LimitScope: scope,
		Err:        ErrQuotaExceeded,
	}
}

func durationUntilNextUTCDay(now time.Time) time.Duration {
	next := time.Date(now.Year(), now.Month(), now.Day()+1, 0, 0, 0, 0, time.UTC)
	d := next.Sub(now)
	if d < time.Second {
		return time.Second
	}
	return d
}

func durationUntilNextUTCMonth(now time.Time) time.Duration {
	next := time.Date(now.Year(), now.Month()+1, 1, 0, 0, 0, 0, time.UTC)
	d := next.Sub(now)
	if d < time.Second {
		return time.Second
	}
	return d
}
