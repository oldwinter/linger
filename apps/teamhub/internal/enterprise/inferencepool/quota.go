package inferencepool

import (
	"context"
	"fmt"
	"net/http"
	"sync"
	"time"
)

// PriorityTier defines queue scheduling priority where smaller numeric values
// are dispatched ahead of larger values (1=high > 2=normal > 3=low).
type PriorityTier int

// Supported queue priority tiers.
const (
	PriorityHigh   PriorityTier = 1
	PriorityNormal PriorityTier = 2
	PriorityLow    PriorityTier = 3
)

// NormalizePriority returns a valid PriorityTier, defaulting unknown values to
// PriorityNormal.
func NormalizePriority(p PriorityTier) PriorityTier {
	switch p {
	case PriorityHigh, PriorityNormal, PriorityLow:
		return p
	default:
		return PriorityNormal
	}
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

const defaultMemberMaxConcurrency = 2

// ResolveEffectiveQuota computes the effective quota for accountID and role
// using strict account > role > org_default precedence.
func ResolveEffectiveQuota(policies QuotaPolicies, accountID, role string) EffectiveQuota {
	effective := EffectiveQuota{
		MaxConcurrency: defaultMemberMaxConcurrency,
		PriorityTier:   PriorityNormal,
	}
	applyQuotaRule(&effective, policies.OrgDefault)
	if role != "" && len(policies.ByRole) > 0 {
		if rule, ok := policies.ByRole[role]; ok {
			applyQuotaRule(&effective, rule)
		}
	}
	if accountID != "" && len(policies.ByAccount) > 0 {
		if rule, ok := policies.ByAccount[accountID]; ok {
			applyQuotaRule(&effective, rule)
		}
	}
	if effective.MaxConcurrency <= 0 {
		effective.MaxConcurrency = defaultMemberMaxConcurrency
	}
	effective.PriorityTier = NormalizePriority(effective.PriorityTier)
	return effective
}

func applyQuotaRule(dst *EffectiveQuota, rule QuotaRule) {
	if rule.DailyRequestLimit != nil {
		dst.DailyRequestLimit = max(*rule.DailyRequestLimit, 0)
	}
	if rule.MonthlyRequestLimit != nil {
		dst.MonthlyRequestLimit = max(*rule.MonthlyRequestLimit, 0)
	}
	if rule.DailyTokenLimit != nil {
		dst.DailyTokenLimit = max(*rule.DailyTokenLimit, 0)
	}
	if rule.MonthlyTokenLimit != nil {
		dst.MonthlyTokenLimit = max(*rule.MonthlyTokenLimit, 0)
	}
	if rule.MaxConcurrency != nil && *rule.MaxConcurrency > 0 {
		dst.MaxConcurrency = *rule.MaxConcurrency
	}
	if rule.PriorityTier != nil {
		dst.PriorityTier = NormalizePriority(*rule.PriorityTier)
	}
}

// TokenUsage carries prompt, completion, and total token counts for one request.
type TokenUsage struct {
	PromptTokens     int64 `json:"prompt_tokens"`
	CompletionTokens int64 `json:"completion_tokens"`
	TotalTokens      int64 `json:"total_tokens"`
}

// EffectiveTotal returns TotalTokens when populated, or PromptTokens +
// CompletionTokens otherwise.
func (u TokenUsage) EffectiveTotal() int64 {
	if u.TotalTokens > 0 {
		return u.TotalTokens
	}
	return u.PromptTokens + u.CompletionTokens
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
	if estimatedTokens < 0 {
		estimatedTokens = 0
	}
	now := s.now().UTC()
	dayKey := now.Format("2006-01-02")
	monthKey := now.Format("2006-01")

	s.mu.Lock()
	defer s.mu.Unlock()

	if s.lastPruneDay != dayKey || s.lastPruneMonth != monthKey {
		s.pruneStaleLocked(dayKey, monthKey)
	}

	var dailyReq, dailyTok, monthlyReq, monthlyTok int64
	if existing, ok := s.accounts[accountID]; ok {
		if existing.dayKey == dayKey {
			dailyReq = existing.dailyRequests
			dailyTok = existing.dailyTokens
		}
		if existing.monthKey == monthKey {
			monthlyReq = existing.monthlyRequests
			monthlyTok = existing.monthlyTokens
		}
	}

	if quota.DailyRequestLimit > 0 && dailyReq+1 > quota.DailyRequestLimit {
		return QuotaReservation{}, quotaExceededError("daily_requests", durationUntilNextUTCDay(now))
	}
	if quota.MonthlyRequestLimit > 0 && monthlyReq+1 > quota.MonthlyRequestLimit {
		return QuotaReservation{}, quotaExceededError("monthly_requests", durationUntilNextUTCMonth(now))
	}
	if quota.DailyTokenLimit > 0 && (dailyTok >= quota.DailyTokenLimit || (estimatedTokens > 0 && dailyTok+estimatedTokens > quota.DailyTokenLimit)) {
		return QuotaReservation{}, quotaExceededError("daily_tokens", durationUntilNextUTCDay(now))
	}
	if quota.MonthlyTokenLimit > 0 && (monthlyTok >= quota.MonthlyTokenLimit || (estimatedTokens > 0 && monthlyTok+estimatedTokens > quota.MonthlyTokenLimit)) {
		return QuotaReservation{}, quotaExceededError("monthly_tokens", durationUntilNextUTCMonth(now))
	}

	c := s.getOrResetLocked(accountID, dayKey, monthKey)
	c.dailyRequests++
	c.monthlyRequests++
	c.dailyTokens += estimatedTokens
	c.monthlyTokens += estimatedTokens

	return QuotaReservation{
		AccountID:      accountID,
		DayKey:         dayKey,
		MonthKey:       monthKey,
		ReservedTokens: estimatedTokens,
	}, nil
}

// CommitUsage reconciles actual token counts against a previously accepted
// reservation.
func (s *MemoryQuotaStore) CommitUsage(_ context.Context, res QuotaReservation, usage TokenUsage) error {
	actual := usage.EffectiveTotal()
	if actual < 0 {
		actual = 0
	}
	delta := actual - res.ReservedTokens

	s.mu.Lock()
	defer s.mu.Unlock()

	c, ok := s.accounts[res.AccountID]
	if !ok {
		return nil
	}
	if c.dayKey == res.DayKey {
		c.dailyTokens = max(c.dailyTokens+delta, 0)
	}
	if c.monthKey == res.MonthKey {
		c.monthlyTokens = max(c.monthlyTokens+delta, 0)
	}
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
	if c.dayKey == res.DayKey {
		c.dailyRequests = max(c.dailyRequests-1, 0)
		c.dailyTokens = max(c.dailyTokens-res.ReservedTokens, 0)
	}
	if c.monthKey == res.MonthKey {
		c.monthlyRequests = max(c.monthlyRequests-1, 0)
		c.monthlyTokens = max(c.monthlyTokens-res.ReservedTokens, 0)
	}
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
