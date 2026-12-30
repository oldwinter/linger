// Inspired by githubnext/pdd-kit (MIT)

package quotamath

const (
	// MaxInt64 is the maximum representable signed 64-bit integer, declared
	// locally so package quotamath stays zero-import for Gobra verification.
	MaxInt64 int64 = 9223372036854775807

	// PriorityHigh is the highest queue scheduling priority tier.
	PriorityHigh int = 1
	// PriorityNormal is the default queue scheduling priority tier.
	PriorityNormal int = 2
	// PriorityLow is the lowest queue scheduling priority tier.
	PriorityLow int = 3

	// DefaultMemberMaxConcurrency is the fallback per-member concurrency cap
	// applied whenever no positive concurrency override is configured.
	DefaultMemberMaxConcurrency int = 2

	// LimitScopeNone indicates a reservation satisfied every configured limit.
	LimitScopeNone int = 0
	// LimitScopeDailyRequests indicates the daily request limit was exceeded.
	LimitScopeDailyRequests int = 1
	// LimitScopeMonthlyRequests indicates the monthly request limit was exceeded.
	LimitScopeMonthlyRequests int = 2
	// LimitScopeDailyTokens indicates the daily token limit was exceeded.
	LimitScopeDailyTokens int = 3
	// LimitScopeMonthlyTokens indicates the monthly token limit was exceeded.
	LimitScopeMonthlyTokens int = 4
)

// Rule defines optional quota, concurrency, and priority overrides for one
// policy layer (org_default, role, or account). Explicit Has* flags avoid
// pointer aliasing so Gobra verifies policy resolution as pure value math.
type Rule struct {
	HasDailyRequestLimit   bool
	DailyRequestLimit      int64
	HasMonthlyRequestLimit bool
	MonthlyRequestLimit    int64
	HasDailyTokenLimit     bool
	DailyTokenLimit        int64
	HasMonthlyTokenLimit   bool
	MonthlyTokenLimit      int64
	HasMaxConcurrency      bool
	MaxConcurrency         int
	HasPriorityTier        bool
	PriorityTier           int
}

// Effective holds concrete, normalized quota limits, concurrency cap, and
// scheduling priority resolved for a single member request.
type Effective struct {
	DailyRequestLimit   int64
	MonthlyRequestLimit int64
	DailyTokenLimit     int64
	MonthlyTokenLimit   int64
	MaxConcurrency      int
	PriorityTier        int
}

// Counters holds non-negative UTC daily and monthly request/token counters for
// one account.
type Counters struct {
	DailyRequests   int64
	MonthlyRequests int64
	DailyTokens     int64
	MonthlyTokens   int64
}

// PersistedBudgetAdjustment holds the result of subtracting persisted historical
// usage from an effective quota before delegating to the in-memory store.
// When Exhausted is true, ExhaustedScope names the first exceeded bucket.
// When Exhausted is false, every positive limit in the input quota remains
// strictly positive (>= 1) in Remaining so no positive limit can collapse to
// 0 (unlimited).
type PersistedBudgetAdjustment struct {
	Exhausted      bool
	ExhaustedScope int
	Remaining      Effective
}

// ClampNonNegative returns v when v > 0, or 0 otherwise.
/*@
requires v <= MaxInt64
ensures res >= 0 && res <= MaxInt64
ensures v > 0 ==> res == v
ensures v <= 0 ==> res == 0
decreases
@*/
func ClampNonNegative(v int64) (res int64) {
	if v > 0 {
		return v
	}
	return 0
}

// NormalizePriority returns p when p is a valid priority tier (1..3), or
// PriorityNormal otherwise.
/*@
ensures res == PriorityHigh || res == PriorityNormal || res == PriorityLow
ensures (p == PriorityHigh || p == PriorityNormal || p == PriorityLow) ==> res == p
ensures (p != PriorityHigh && p != PriorityNormal && p != PriorityLow) ==> res == PriorityNormal
decreases
@*/
func NormalizePriority(p int) (res int) {
	if p == PriorityHigh || p == PriorityNormal || p == PriorityLow {
		return p
	}
	return PriorityNormal
}

// NormalizeMaxConcurrency returns limit when limit > 0, or
// DefaultMemberMaxConcurrency otherwise, guaranteeing a cap of at least 1.
/*@
ensures res >= 1
ensures limit > 0 ==> res == limit
ensures limit <= 0 ==> res == DefaultMemberMaxConcurrency
decreases
@*/
func NormalizeMaxConcurrency(limit int) (res int) {
	if limit > 0 {
		return limit
	}
	return DefaultMemberMaxConcurrency
}

// CanAcquireConcurrencySlot reports whether a member with active in-flight
// requests may acquire another slot under maxConcurrency (normalized to >= 1).
/*@
requires active >= 0
ensures maxConcurrency > 0 ==> allowed == (active < maxConcurrency)
ensures maxConcurrency <= 0 ==> allowed == (active < DefaultMemberMaxConcurrency)
ensures active == 0 ==> allowed
decreases
@*/
func CanAcquireConcurrencySlot(active, maxConcurrency int) (allowed bool) {
	capLimit := NormalizeMaxConcurrency(maxConcurrency)
	return active < capLimit
}

// SaturatingAddNonNegative adds two non-negative int64 values without signed
// overflow, clamping sums exceeding MaxInt64 to MaxInt64.
/*@
requires a >= 0 && a <= MaxInt64 && b >= 0 && b <= MaxInt64
ensures res >= 0 && res <= MaxInt64 && res >= a && res >= b
ensures b <= MaxInt64 - a ==> res == a + b
ensures b > MaxInt64 - a ==> res == MaxInt64
decreases
@*/
func SaturatingAddNonNegative(a, b int64) (res int64) {
	if b > MaxInt64-a {
		return MaxInt64
	}
	return a + b
}

// SaturatingSubNonNegative subtracts two non-negative int64 values without
// underflow, clamping results below 0 to 0.
/*@
requires a >= 0 && a <= MaxInt64 && b >= 0 && b <= MaxInt64
ensures res >= 0 && res <= a && res <= MaxInt64
ensures b <= a ==> res == a - b
ensures b > a ==> res == 0
decreases
@*/
func SaturatingSubNonNegative(a, b int64) (res int64) {
	if b >= a {
		return 0
	}
	return a - b
}

// EffectiveTokenTotal returns totalTokens when positive, or the overflow-safe
// sum of non-negative promptTokens and completionTokens otherwise.
/*@
requires promptTokens <= MaxInt64 && completionTokens <= MaxInt64 && totalTokens <= MaxInt64
ensures res >= 0 && res <= MaxInt64
ensures totalTokens > 0 ==> res == totalTokens
ensures (totalTokens <= 0 && promptTokens >= 0 && completionTokens >= 0 && completionTokens <= MaxInt64 - promptTokens) ==> res == promptTokens + completionTokens
ensures (totalTokens <= 0 && promptTokens >= 0 && completionTokens >= 0 && completionTokens > MaxInt64 - promptTokens) ==> res == MaxInt64
ensures (totalTokens <= 0 && promptTokens <= 0 && completionTokens <= 0) ==> res == 0
decreases
@*/
func EffectiveTokenTotal(promptTokens, completionTokens, totalTokens int64) (res int64) {
	if totalTokens > 0 {
		return totalTokens
	}
	p := ClampNonNegative(promptTokens)
	c := ClampNonNegative(completionTokens)
	return SaturatingAddNonNegative(p, c)
}

// ApplyRule overlays one policy tier rule onto base while preserving
// non-negative limits, positive concurrency (>= 1), and valid priority tiers.
/*@
requires base.DailyRequestLimit >= 0 && base.DailyRequestLimit <= MaxInt64
requires base.MonthlyRequestLimit >= 0 && base.MonthlyRequestLimit <= MaxInt64
requires base.DailyTokenLimit >= 0 && base.DailyTokenLimit <= MaxInt64
requires base.MonthlyTokenLimit >= 0 && base.MonthlyTokenLimit <= MaxInt64
requires base.MaxConcurrency >= 1
requires base.PriorityTier == PriorityHigh || base.PriorityTier == PriorityNormal || base.PriorityTier == PriorityLow
requires rule.DailyRequestLimit <= MaxInt64 && rule.MonthlyRequestLimit <= MaxInt64
requires rule.DailyTokenLimit <= MaxInt64 && rule.MonthlyTokenLimit <= MaxInt64
ensures res.DailyRequestLimit >= 0 && res.DailyRequestLimit <= MaxInt64
ensures res.MonthlyRequestLimit >= 0 && res.MonthlyRequestLimit <= MaxInt64
ensures res.DailyTokenLimit >= 0 && res.DailyTokenLimit <= MaxInt64
ensures res.MonthlyTokenLimit >= 0 && res.MonthlyTokenLimit <= MaxInt64
ensures res.MaxConcurrency >= 1
ensures res.PriorityTier == PriorityHigh || res.PriorityTier == PriorityNormal || res.PriorityTier == PriorityLow
ensures rule.HasDailyRequestLimit ==> ((rule.DailyRequestLimit > 0 ==> res.DailyRequestLimit == rule.DailyRequestLimit) && (rule.DailyRequestLimit <= 0 ==> res.DailyRequestLimit == 0))
ensures !rule.HasDailyRequestLimit ==> res.DailyRequestLimit == base.DailyRequestLimit
ensures rule.HasMonthlyRequestLimit ==> ((rule.MonthlyRequestLimit > 0 ==> res.MonthlyRequestLimit == rule.MonthlyRequestLimit) && (rule.MonthlyRequestLimit <= 0 ==> res.MonthlyRequestLimit == 0))
ensures !rule.HasMonthlyRequestLimit ==> res.MonthlyRequestLimit == base.MonthlyRequestLimit
ensures rule.HasDailyTokenLimit ==> ((rule.DailyTokenLimit > 0 ==> res.DailyTokenLimit == rule.DailyTokenLimit) && (rule.DailyTokenLimit <= 0 ==> res.DailyTokenLimit == 0))
ensures !rule.HasDailyTokenLimit ==> res.DailyTokenLimit == base.DailyTokenLimit
ensures rule.HasMonthlyTokenLimit ==> ((rule.MonthlyTokenLimit > 0 ==> res.MonthlyTokenLimit == rule.MonthlyTokenLimit) && (rule.MonthlyTokenLimit <= 0 ==> res.MonthlyTokenLimit == 0))
ensures !rule.HasMonthlyTokenLimit ==> res.MonthlyTokenLimit == base.MonthlyTokenLimit
ensures (rule.HasMaxConcurrency && rule.MaxConcurrency > 0) ==> res.MaxConcurrency == rule.MaxConcurrency
ensures (!rule.HasMaxConcurrency || rule.MaxConcurrency <= 0) ==> res.MaxConcurrency == base.MaxConcurrency
ensures rule.HasPriorityTier ==> (((rule.PriorityTier == PriorityHigh || rule.PriorityTier == PriorityNormal || rule.PriorityTier == PriorityLow) ==> res.PriorityTier == rule.PriorityTier) && ((rule.PriorityTier != PriorityHigh && rule.PriorityTier != PriorityNormal && rule.PriorityTier != PriorityLow) ==> res.PriorityTier == PriorityNormal))
ensures !rule.HasPriorityTier ==> res.PriorityTier == base.PriorityTier
decreases
@*/
func ApplyRule(base Effective, rule Rule) (res Effective) {
	res = base
	if rule.HasDailyRequestLimit {
		res.DailyRequestLimit = ClampNonNegative(rule.DailyRequestLimit)
	}
	if rule.HasMonthlyRequestLimit {
		res.MonthlyRequestLimit = ClampNonNegative(rule.MonthlyRequestLimit)
	}
	if rule.HasDailyTokenLimit {
		res.DailyTokenLimit = ClampNonNegative(rule.DailyTokenLimit)
	}
	if rule.HasMonthlyTokenLimit {
		res.MonthlyTokenLimit = ClampNonNegative(rule.MonthlyTokenLimit)
	}
	if rule.HasMaxConcurrency && rule.MaxConcurrency > 0 {
		res.MaxConcurrency = rule.MaxConcurrency
	}
	if rule.HasPriorityTier {
		res.PriorityTier = NormalizePriority(rule.PriorityTier)
	}
	return res
}

// ResolveEffective computes effective member quotas with strict
// account > role > org_default precedence.
/*@
requires orgDefault.DailyRequestLimit <= MaxInt64 && orgDefault.MonthlyRequestLimit <= MaxInt64
requires orgDefault.DailyTokenLimit <= MaxInt64 && orgDefault.MonthlyTokenLimit <= MaxInt64
requires roleRule.DailyRequestLimit <= MaxInt64 && roleRule.MonthlyRequestLimit <= MaxInt64
requires roleRule.DailyTokenLimit <= MaxInt64 && roleRule.MonthlyTokenLimit <= MaxInt64
requires accountRule.DailyRequestLimit <= MaxInt64 && accountRule.MonthlyRequestLimit <= MaxInt64
requires accountRule.DailyTokenLimit <= MaxInt64 && accountRule.MonthlyTokenLimit <= MaxInt64
ensures res.DailyRequestLimit >= 0 && res.DailyRequestLimit <= MaxInt64
ensures res.MonthlyRequestLimit >= 0 && res.MonthlyRequestLimit <= MaxInt64
ensures res.DailyTokenLimit >= 0 && res.DailyTokenLimit <= MaxInt64
ensures res.MonthlyTokenLimit >= 0 && res.MonthlyTokenLimit <= MaxInt64
ensures res.MaxConcurrency >= 1
ensures res.PriorityTier == PriorityHigh || res.PriorityTier == PriorityNormal || res.PriorityTier == PriorityLow
ensures (hasAccount && accountRule.HasDailyRequestLimit) ==> ((accountRule.DailyRequestLimit > 0 ==> res.DailyRequestLimit == accountRule.DailyRequestLimit) && (accountRule.DailyRequestLimit <= 0 ==> res.DailyRequestLimit == 0))
ensures (!(hasAccount && accountRule.HasDailyRequestLimit) && hasRole && roleRule.HasDailyRequestLimit) ==> ((roleRule.DailyRequestLimit > 0 ==> res.DailyRequestLimit == roleRule.DailyRequestLimit) && (roleRule.DailyRequestLimit <= 0 ==> res.DailyRequestLimit == 0))
ensures (!(hasAccount && accountRule.HasDailyRequestLimit) && !(hasRole && roleRule.HasDailyRequestLimit) && orgDefault.HasDailyRequestLimit) ==> ((orgDefault.DailyRequestLimit > 0 ==> res.DailyRequestLimit == orgDefault.DailyRequestLimit) && (orgDefault.DailyRequestLimit <= 0 ==> res.DailyRequestLimit == 0))
ensures (!(hasAccount && accountRule.HasDailyRequestLimit) && !(hasRole && roleRule.HasDailyRequestLimit) && !orgDefault.HasDailyRequestLimit) ==> res.DailyRequestLimit == 0
ensures (hasAccount && accountRule.HasMonthlyRequestLimit) ==> ((accountRule.MonthlyRequestLimit > 0 ==> res.MonthlyRequestLimit == accountRule.MonthlyRequestLimit) && (accountRule.MonthlyRequestLimit <= 0 ==> res.MonthlyRequestLimit == 0))
ensures (!(hasAccount && accountRule.HasMonthlyRequestLimit) && hasRole && roleRule.HasMonthlyRequestLimit) ==> ((roleRule.MonthlyRequestLimit > 0 ==> res.MonthlyRequestLimit == roleRule.MonthlyRequestLimit) && (roleRule.MonthlyRequestLimit <= 0 ==> res.MonthlyRequestLimit == 0))
ensures (!(hasAccount && accountRule.HasMonthlyRequestLimit) && !(hasRole && roleRule.HasMonthlyRequestLimit) && orgDefault.HasMonthlyRequestLimit) ==> ((orgDefault.MonthlyRequestLimit > 0 ==> res.MonthlyRequestLimit == orgDefault.MonthlyRequestLimit) && (orgDefault.MonthlyRequestLimit <= 0 ==> res.MonthlyRequestLimit == 0))
ensures (!(hasAccount && accountRule.HasMonthlyRequestLimit) && !(hasRole && roleRule.HasMonthlyRequestLimit) && !orgDefault.HasMonthlyRequestLimit) ==> res.MonthlyRequestLimit == 0
ensures (hasAccount && accountRule.HasDailyTokenLimit) ==> ((accountRule.DailyTokenLimit > 0 ==> res.DailyTokenLimit == accountRule.DailyTokenLimit) && (accountRule.DailyTokenLimit <= 0 ==> res.DailyTokenLimit == 0))
ensures (!(hasAccount && accountRule.HasDailyTokenLimit) && hasRole && roleRule.HasDailyTokenLimit) ==> ((roleRule.DailyTokenLimit > 0 ==> res.DailyTokenLimit == roleRule.DailyTokenLimit) && (roleRule.DailyTokenLimit <= 0 ==> res.DailyTokenLimit == 0))
ensures (!(hasAccount && accountRule.HasDailyTokenLimit) && !(hasRole && roleRule.HasDailyTokenLimit) && orgDefault.HasDailyTokenLimit) ==> ((orgDefault.DailyTokenLimit > 0 ==> res.DailyTokenLimit == orgDefault.DailyTokenLimit) && (orgDefault.DailyTokenLimit <= 0 ==> res.DailyTokenLimit == 0))
ensures (!(hasAccount && accountRule.HasDailyTokenLimit) && !(hasRole && roleRule.HasDailyTokenLimit) && !orgDefault.HasDailyTokenLimit) ==> res.DailyTokenLimit == 0
ensures (hasAccount && accountRule.HasMonthlyTokenLimit) ==> ((accountRule.MonthlyTokenLimit > 0 ==> res.MonthlyTokenLimit == accountRule.MonthlyTokenLimit) && (accountRule.MonthlyTokenLimit <= 0 ==> res.MonthlyTokenLimit == 0))
ensures (!(hasAccount && accountRule.HasMonthlyTokenLimit) && hasRole && roleRule.HasMonthlyTokenLimit) ==> ((roleRule.MonthlyTokenLimit > 0 ==> res.MonthlyTokenLimit == roleRule.MonthlyTokenLimit) && (roleRule.MonthlyTokenLimit <= 0 ==> res.MonthlyTokenLimit == 0))
ensures (!(hasAccount && accountRule.HasMonthlyTokenLimit) && !(hasRole && roleRule.HasMonthlyTokenLimit) && orgDefault.HasMonthlyTokenLimit) ==> ((orgDefault.MonthlyTokenLimit > 0 ==> res.MonthlyTokenLimit == orgDefault.MonthlyTokenLimit) && (orgDefault.MonthlyTokenLimit <= 0 ==> res.MonthlyTokenLimit == 0))
ensures (!(hasAccount && accountRule.HasMonthlyTokenLimit) && !(hasRole && roleRule.HasMonthlyTokenLimit) && !orgDefault.HasMonthlyTokenLimit) ==> res.MonthlyTokenLimit == 0
ensures (hasAccount && accountRule.HasMaxConcurrency && accountRule.MaxConcurrency > 0) ==> res.MaxConcurrency == accountRule.MaxConcurrency
ensures (!(hasAccount && accountRule.HasMaxConcurrency && accountRule.MaxConcurrency > 0) && hasRole && roleRule.HasMaxConcurrency && roleRule.MaxConcurrency > 0) ==> res.MaxConcurrency == roleRule.MaxConcurrency
ensures (!(hasAccount && accountRule.HasMaxConcurrency && accountRule.MaxConcurrency > 0) && !(hasRole && roleRule.HasMaxConcurrency && roleRule.MaxConcurrency > 0) && orgDefault.HasMaxConcurrency && orgDefault.MaxConcurrency > 0) ==> res.MaxConcurrency == orgDefault.MaxConcurrency
ensures (!(hasAccount && accountRule.HasMaxConcurrency && accountRule.MaxConcurrency > 0) && !(hasRole && roleRule.HasMaxConcurrency && roleRule.MaxConcurrency > 0) && !(orgDefault.HasMaxConcurrency && orgDefault.MaxConcurrency > 0)) ==> res.MaxConcurrency == DefaultMemberMaxConcurrency
ensures (hasAccount && accountRule.HasPriorityTier) ==> (((accountRule.PriorityTier == PriorityHigh || accountRule.PriorityTier == PriorityNormal || accountRule.PriorityTier == PriorityLow) ==> res.PriorityTier == accountRule.PriorityTier) && ((accountRule.PriorityTier != PriorityHigh && accountRule.PriorityTier != PriorityNormal && accountRule.PriorityTier != PriorityLow) ==> res.PriorityTier == PriorityNormal))
ensures (!(hasAccount && accountRule.HasPriorityTier) && hasRole && roleRule.HasPriorityTier) ==> (((roleRule.PriorityTier == PriorityHigh || roleRule.PriorityTier == PriorityNormal || roleRule.PriorityTier == PriorityLow) ==> res.PriorityTier == roleRule.PriorityTier) && ((roleRule.PriorityTier != PriorityHigh && roleRule.PriorityTier != PriorityNormal && roleRule.PriorityTier != PriorityLow) ==> res.PriorityTier == PriorityNormal))
ensures (!(hasAccount && accountRule.HasPriorityTier) && !(hasRole && roleRule.HasPriorityTier) && orgDefault.HasPriorityTier) ==> (((orgDefault.PriorityTier == PriorityHigh || orgDefault.PriorityTier == PriorityNormal || orgDefault.PriorityTier == PriorityLow) ==> res.PriorityTier == orgDefault.PriorityTier) && ((orgDefault.PriorityTier != PriorityHigh && orgDefault.PriorityTier != PriorityNormal && orgDefault.PriorityTier != PriorityLow) ==> res.PriorityTier == PriorityNormal))
ensures (!(hasAccount && accountRule.HasPriorityTier) && !(hasRole && roleRule.HasPriorityTier) && !orgDefault.HasPriorityTier) ==> res.PriorityTier == PriorityNormal
decreases
@*/
func ResolveEffective(orgDefault Rule, hasRole bool, roleRule Rule, hasAccount bool, accountRule Rule) (res Effective) {
	res = Effective{
		MaxConcurrency: DefaultMemberMaxConcurrency,
		PriorityTier:   PriorityNormal,
	}
	res = ApplyRule(res, orgDefault)
	if hasRole {
		res = ApplyRule(res, roleRule)
	}
	if hasAccount {
		res = ApplyRule(res, accountRule)
	}
	return res
}

// ExceedsRequestLimit reports whether admitting one more request would exceed
// limit (<= 0 means unlimited) without risking int64 addition overflow on used+1.
/*@
requires used >= 0 && used <= MaxInt64 && limit <= MaxInt64
ensures limit <= 0 ==> !exceeded
ensures limit > 0 ==> exceeded == (used >= limit)
decreases
@*/
func ExceedsRequestLimit(used, limit int64) (exceeded bool) {
	if limit <= 0 {
		return false
	}
	return used >= limit
}

// ExceedsTokenLimit reports whether reserving estimated tokens against used
// would exceed limit (<= 0 means unlimited), using overflow-safe subtraction
// (estimated > limit - used) rather than wrapping used + estimated.
/*@
requires used >= 0 && used <= MaxInt64
requires estimated >= 0 && estimated <= MaxInt64
requires limit <= MaxInt64
ensures limit <= 0 ==> !exceeded
ensures limit > 0 ==> exceeded == (used >= limit || (estimated > 0 && estimated > limit - used))
ensures (limit > 0 && !exceeded) ==> (used < limit && estimated <= limit - used)
decreases
@*/
func ExceedsTokenLimit(used, estimated, limit int64) (exceeded bool) {
	if limit <= 0 {
		return false
	}
	if used >= limit {
		return true
	}
	if estimated > 0 && estimated > limit-used {
		return true
	}
	return false
}

// CheckAndReserve validates daily and monthly request/token limits in strict
// order (daily_requests -> monthly_requests -> daily_tokens -> monthly_tokens)
// and returns the updated counters, clamped reserved tokens, and exceeded scope
// (LimitScopeNone when permitted). On denial, counters remain unchanged. When
// any limit is <= 0 (unlimited) and the corresponding counter is already
// MaxInt64, the counter saturates at MaxInt64 without signed overflow.
/*@
requires counters.DailyRequests >= 0 && counters.DailyRequests <= MaxInt64
requires counters.MonthlyRequests >= 0 && counters.MonthlyRequests <= MaxInt64
requires counters.DailyTokens >= 0 && counters.DailyTokens <= MaxInt64
requires counters.MonthlyTokens >= 0 && counters.MonthlyTokens <= MaxInt64
requires quota.DailyRequestLimit <= MaxInt64
requires quota.MonthlyRequestLimit <= MaxInt64
requires quota.DailyTokenLimit <= MaxInt64
requires quota.MonthlyTokenLimit <= MaxInt64
requires estimatedTokens <= MaxInt64
ensures next.DailyRequests >= 0 && next.DailyRequests <= MaxInt64
ensures next.MonthlyRequests >= 0 && next.MonthlyRequests <= MaxInt64
ensures next.DailyTokens >= 0 && next.DailyTokens <= MaxInt64
ensures next.MonthlyTokens >= 0 && next.MonthlyTokens <= MaxInt64
ensures reservedTokens >= 0 && reservedTokens <= MaxInt64
ensures exceededScope == LimitScopeNone || exceededScope == LimitScopeDailyRequests || exceededScope == LimitScopeMonthlyRequests || exceededScope == LimitScopeDailyTokens || exceededScope == LimitScopeMonthlyTokens
ensures (exceededScope == LimitScopeDailyRequests) == (quota.DailyRequestLimit > 0 && counters.DailyRequests >= quota.DailyRequestLimit)
ensures (exceededScope == LimitScopeMonthlyRequests) == (!(quota.DailyRequestLimit > 0 && counters.DailyRequests >= quota.DailyRequestLimit) && quota.MonthlyRequestLimit > 0 && counters.MonthlyRequests >= quota.MonthlyRequestLimit)
ensures (exceededScope == LimitScopeDailyTokens) == (!(quota.DailyRequestLimit > 0 && counters.DailyRequests >= quota.DailyRequestLimit) && !(quota.MonthlyRequestLimit > 0 && counters.MonthlyRequests >= quota.MonthlyRequestLimit) && quota.DailyTokenLimit > 0 && (counters.DailyTokens >= quota.DailyTokenLimit || (estimatedTokens > 0 && estimatedTokens > quota.DailyTokenLimit - counters.DailyTokens)))
ensures (exceededScope == LimitScopeMonthlyTokens) == (!(quota.DailyRequestLimit > 0 && counters.DailyRequests >= quota.DailyRequestLimit) && !(quota.MonthlyRequestLimit > 0 && counters.MonthlyRequests >= quota.MonthlyRequestLimit) && !(quota.DailyTokenLimit > 0 && (counters.DailyTokens >= quota.DailyTokenLimit || (estimatedTokens > 0 && estimatedTokens > quota.DailyTokenLimit - counters.DailyTokens))) && quota.MonthlyTokenLimit > 0 && (counters.MonthlyTokens >= quota.MonthlyTokenLimit || (estimatedTokens > 0 && estimatedTokens > quota.MonthlyTokenLimit - counters.MonthlyTokens)))
ensures (quota.DailyRequestLimit <= 0 && quota.MonthlyRequestLimit <= 0 && quota.DailyTokenLimit <= 0 && quota.MonthlyTokenLimit <= 0) ==> exceededScope == LimitScopeNone
ensures exceededScope != LimitScopeNone ==> (next == counters && reservedTokens == 0)
ensures exceededScope == LimitScopeNone ==> ((estimatedTokens > 0 ==> reservedTokens == estimatedTokens) && (estimatedTokens <= 0 ==> reservedTokens == 0))
ensures (exceededScope == LimitScopeNone && counters.DailyRequests < MaxInt64) ==> next.DailyRequests == counters.DailyRequests + 1
ensures (exceededScope == LimitScopeNone && counters.DailyRequests == MaxInt64) ==> next.DailyRequests == MaxInt64
ensures (exceededScope == LimitScopeNone && quota.DailyRequestLimit <= 0 && counters.DailyRequests == MaxInt64) ==> next.DailyRequests == MaxInt64
ensures (exceededScope == LimitScopeNone && counters.MonthlyRequests < MaxInt64) ==> next.MonthlyRequests == counters.MonthlyRequests + 1
ensures (exceededScope == LimitScopeNone && counters.MonthlyRequests == MaxInt64) ==> next.MonthlyRequests == MaxInt64
ensures (exceededScope == LimitScopeNone && quota.MonthlyRequestLimit <= 0 && counters.MonthlyRequests == MaxInt64) ==> next.MonthlyRequests == MaxInt64
ensures (exceededScope == LimitScopeNone && reservedTokens <= MaxInt64 - counters.DailyTokens) ==> next.DailyTokens == counters.DailyTokens + reservedTokens
ensures (exceededScope == LimitScopeNone && reservedTokens > MaxInt64 - counters.DailyTokens) ==> next.DailyTokens == MaxInt64
ensures (exceededScope == LimitScopeNone && quota.DailyTokenLimit <= 0 && counters.DailyTokens == MaxInt64) ==> next.DailyTokens == MaxInt64
ensures (exceededScope == LimitScopeNone && reservedTokens <= MaxInt64 - counters.MonthlyTokens) ==> next.MonthlyTokens == counters.MonthlyTokens + reservedTokens
ensures (exceededScope == LimitScopeNone && reservedTokens > MaxInt64 - counters.MonthlyTokens) ==> next.MonthlyTokens == MaxInt64
ensures (exceededScope == LimitScopeNone && quota.MonthlyTokenLimit <= 0 && counters.MonthlyTokens == MaxInt64) ==> next.MonthlyTokens == MaxInt64
ensures (exceededScope == LimitScopeNone && quota.DailyRequestLimit > 0) ==> next.DailyRequests <= quota.DailyRequestLimit
ensures (exceededScope == LimitScopeNone && quota.MonthlyRequestLimit > 0) ==> next.MonthlyRequests <= quota.MonthlyRequestLimit
ensures (exceededScope == LimitScopeNone && quota.DailyTokenLimit > 0) ==> next.DailyTokens <= quota.DailyTokenLimit
ensures (exceededScope == LimitScopeNone && quota.MonthlyTokenLimit > 0) ==> next.MonthlyTokens <= quota.MonthlyTokenLimit
decreases
@*/
func CheckAndReserve(counters Counters, quota Effective, estimatedTokens int64) (next Counters, reservedTokens int64, exceededScope int) {
	est := ClampNonNegative(estimatedTokens)
	if ExceedsRequestLimit(counters.DailyRequests, quota.DailyRequestLimit) {
		return counters, 0, LimitScopeDailyRequests
	}
	if ExceedsRequestLimit(counters.MonthlyRequests, quota.MonthlyRequestLimit) {
		return counters, 0, LimitScopeMonthlyRequests
	}
	if ExceedsTokenLimit(counters.DailyTokens, est, quota.DailyTokenLimit) {
		return counters, 0, LimitScopeDailyTokens
	}
	if ExceedsTokenLimit(counters.MonthlyTokens, est, quota.MonthlyTokenLimit) {
		return counters, 0, LimitScopeMonthlyTokens
	}
	next = Counters{
		DailyRequests:   SaturatingAddNonNegative(counters.DailyRequests, 1),
		MonthlyRequests: SaturatingAddNonNegative(counters.MonthlyRequests, 1),
		DailyTokens:     SaturatingAddNonNegative(counters.DailyTokens, est),
		MonthlyTokens:   SaturatingAddNonNegative(counters.MonthlyTokens, est),
	}
	return next, est, LimitScopeNone
}

// AdjustQuotaForPersistedUsage subtracts persisted historical usage from quota
// without signed overflow or collapsing an exhausted positive limit into 0
// (unlimited). Exhaustion is checked in exact scope order:
// daily_requests -> daily_tokens -> monthly_tokens -> monthly_requests.
/*@
requires quota.DailyRequestLimit <= MaxInt64 && quota.MonthlyRequestLimit <= MaxInt64
requires quota.DailyTokenLimit <= MaxInt64 && quota.MonthlyTokenLimit <= MaxInt64
requires persisted.DailyRequests <= MaxInt64 && persisted.MonthlyRequests <= MaxInt64
requires persisted.DailyTokens <= MaxInt64 && persisted.MonthlyTokens <= MaxInt64
ensures adj.Remaining.DailyRequestLimit >= 0 && adj.Remaining.DailyRequestLimit <= MaxInt64
ensures adj.Remaining.MonthlyRequestLimit >= 0 && adj.Remaining.MonthlyRequestLimit <= MaxInt64
ensures adj.Remaining.DailyTokenLimit >= 0 && adj.Remaining.DailyTokenLimit <= MaxInt64
ensures adj.Remaining.MonthlyTokenLimit >= 0 && adj.Remaining.MonthlyTokenLimit <= MaxInt64
ensures adj.Remaining.MaxConcurrency >= 1
ensures adj.Remaining.PriorityTier == PriorityHigh || adj.Remaining.PriorityTier == PriorityNormal || adj.Remaining.PriorityTier == PriorityLow
ensures adj.Exhausted == (adj.ExhaustedScope != LimitScopeNone)
ensures adj.ExhaustedScope == LimitScopeNone || adj.ExhaustedScope == LimitScopeDailyRequests || adj.ExhaustedScope == LimitScopeDailyTokens || adj.ExhaustedScope == LimitScopeMonthlyTokens || adj.ExhaustedScope == LimitScopeMonthlyRequests
ensures (adj.ExhaustedScope == LimitScopeDailyRequests) == (quota.DailyRequestLimit > 0 && persisted.DailyRequests >= quota.DailyRequestLimit)
ensures (adj.ExhaustedScope == LimitScopeDailyTokens) == (!(quota.DailyRequestLimit > 0 && persisted.DailyRequests >= quota.DailyRequestLimit) && quota.DailyTokenLimit > 0 && persisted.DailyTokens >= quota.DailyTokenLimit)
ensures (adj.ExhaustedScope == LimitScopeMonthlyTokens) == (!(quota.DailyRequestLimit > 0 && persisted.DailyRequests >= quota.DailyRequestLimit) && !(quota.DailyTokenLimit > 0 && persisted.DailyTokens >= quota.DailyTokenLimit) && quota.MonthlyTokenLimit > 0 && persisted.MonthlyTokens >= quota.MonthlyTokenLimit)
ensures (adj.ExhaustedScope == LimitScopeMonthlyRequests) == (!(quota.DailyRequestLimit > 0 && persisted.DailyRequests >= quota.DailyRequestLimit) && !(quota.DailyTokenLimit > 0 && persisted.DailyTokens >= quota.DailyTokenLimit) && !(quota.MonthlyTokenLimit > 0 && persisted.MonthlyTokens >= quota.MonthlyTokenLimit) && quota.MonthlyRequestLimit > 0 && persisted.MonthlyRequests >= quota.MonthlyRequestLimit)
ensures (!adj.Exhausted && quota.DailyRequestLimit > 0) ==> (adj.Remaining.DailyRequestLimit >= 1 && adj.Remaining.DailyRequestLimit <= quota.DailyRequestLimit && (persisted.DailyRequests > 0 ==> adj.Remaining.DailyRequestLimit == quota.DailyRequestLimit - persisted.DailyRequests) && (persisted.DailyRequests <= 0 ==> adj.Remaining.DailyRequestLimit == quota.DailyRequestLimit))
ensures (!adj.Exhausted && quota.DailyRequestLimit <= 0) ==> adj.Remaining.DailyRequestLimit == 0
ensures (!adj.Exhausted && quota.DailyTokenLimit > 0) ==> (adj.Remaining.DailyTokenLimit >= 1 && adj.Remaining.DailyTokenLimit <= quota.DailyTokenLimit && (persisted.DailyTokens > 0 ==> adj.Remaining.DailyTokenLimit == quota.DailyTokenLimit - persisted.DailyTokens) && (persisted.DailyTokens <= 0 ==> adj.Remaining.DailyTokenLimit == quota.DailyTokenLimit))
ensures (!adj.Exhausted && quota.DailyTokenLimit <= 0) ==> adj.Remaining.DailyTokenLimit == 0
ensures (!adj.Exhausted && quota.MonthlyTokenLimit > 0) ==> (adj.Remaining.MonthlyTokenLimit >= 1 && adj.Remaining.MonthlyTokenLimit <= quota.MonthlyTokenLimit && (persisted.MonthlyTokens > 0 ==> adj.Remaining.MonthlyTokenLimit == quota.MonthlyTokenLimit - persisted.MonthlyTokens) && (persisted.MonthlyTokens <= 0 ==> adj.Remaining.MonthlyTokenLimit == quota.MonthlyTokenLimit))
ensures (!adj.Exhausted && quota.MonthlyTokenLimit <= 0) ==> adj.Remaining.MonthlyTokenLimit == 0
ensures (!adj.Exhausted && quota.MonthlyRequestLimit > 0) ==> (adj.Remaining.MonthlyRequestLimit >= 1 && adj.Remaining.MonthlyRequestLimit <= quota.MonthlyRequestLimit && (persisted.MonthlyRequests > 0 ==> adj.Remaining.MonthlyRequestLimit == quota.MonthlyRequestLimit - persisted.MonthlyRequests) && (persisted.MonthlyRequests <= 0 ==> adj.Remaining.MonthlyRequestLimit == quota.MonthlyRequestLimit))
ensures (!adj.Exhausted && quota.MonthlyRequestLimit <= 0) ==> adj.Remaining.MonthlyRequestLimit == 0
decreases
@*/
func AdjustQuotaForPersistedUsage(quota Effective, persisted Counters) (adj PersistedBudgetAdjustment) {
	dailyReqLimit := ClampNonNegative(quota.DailyRequestLimit)
	monthlyReqLimit := ClampNonNegative(quota.MonthlyRequestLimit)
	dailyTokLimit := ClampNonNegative(quota.DailyTokenLimit)
	monthlyTokLimit := ClampNonNegative(quota.MonthlyTokenLimit)

	baseDailyReq := ClampNonNegative(persisted.DailyRequests)
	baseMonthlyReq := ClampNonNegative(persisted.MonthlyRequests)
	baseDailyTok := ClampNonNegative(persisted.DailyTokens)
	baseMonthlyTok := ClampNonNegative(persisted.MonthlyTokens)

	norm := Effective{
		DailyRequestLimit:   dailyReqLimit,
		MonthlyRequestLimit: monthlyReqLimit,
		DailyTokenLimit:     dailyTokLimit,
		MonthlyTokenLimit:   monthlyTokLimit,
		MaxConcurrency:      NormalizeMaxConcurrency(quota.MaxConcurrency),
		PriorityTier:        NormalizePriority(quota.PriorityTier),
	}

	if dailyReqLimit > 0 && baseDailyReq >= dailyReqLimit {
		return PersistedBudgetAdjustment{
			Exhausted:      true,
			ExhaustedScope: LimitScopeDailyRequests,
			Remaining:      norm,
		}
	}
	if dailyTokLimit > 0 && baseDailyTok >= dailyTokLimit {
		return PersistedBudgetAdjustment{
			Exhausted:      true,
			ExhaustedScope: LimitScopeDailyTokens,
			Remaining:      norm,
		}
	}
	if monthlyTokLimit > 0 && baseMonthlyTok >= monthlyTokLimit {
		return PersistedBudgetAdjustment{
			Exhausted:      true,
			ExhaustedScope: LimitScopeMonthlyTokens,
			Remaining:      norm,
		}
	}
	if monthlyReqLimit > 0 && baseMonthlyReq >= monthlyReqLimit {
		return PersistedBudgetAdjustment{
			Exhausted:      true,
			ExhaustedScope: LimitScopeMonthlyRequests,
			Remaining:      norm,
		}
	}

	rem := norm
	if dailyReqLimit > 0 {
		rem.DailyRequestLimit = dailyReqLimit - baseDailyReq
	}
	if monthlyReqLimit > 0 {
		rem.MonthlyRequestLimit = monthlyReqLimit - baseMonthlyReq
	}
	if dailyTokLimit > 0 {
		rem.DailyTokenLimit = dailyTokLimit - baseDailyTok
	}
	if monthlyTokLimit > 0 {
		rem.MonthlyTokenLimit = monthlyTokLimit - baseMonthlyTok
	}
	return PersistedBudgetAdjustment{
		Exhausted:      false,
		ExhaustedScope: LimitScopeNone,
		Remaining:      rem,
	}
}

// CommitTokenCounter reconciles one token counter bucket against previously
// reservedTokens and actualTokens without signed overflow or negative drift.
/*@
requires currentTokens >= 0 && currentTokens <= MaxInt64
requires reservedTokens <= MaxInt64 && actualTokens <= MaxInt64
ensures nextTokens >= 0 && nextTokens <= MaxInt64
ensures (reservedTokens >= 0 && actualTokens >= 0 && actualTokens >= reservedTokens && actualTokens - reservedTokens <= MaxInt64 - currentTokens) ==> nextTokens == currentTokens + (actualTokens - reservedTokens)
ensures (reservedTokens >= 0 && actualTokens >= 0 && actualTokens >= reservedTokens && actualTokens - reservedTokens > MaxInt64 - currentTokens) ==> nextTokens == MaxInt64
ensures (reservedTokens >= 0 && actualTokens >= 0 && actualTokens < reservedTokens && reservedTokens - actualTokens <= currentTokens) ==> nextTokens == currentTokens - (reservedTokens - actualTokens)
ensures (reservedTokens >= 0 && actualTokens >= 0 && actualTokens < reservedTokens && reservedTokens - actualTokens > currentTokens) ==> nextTokens == 0
decreases
@*/
func CommitTokenCounter(currentTokens, reservedTokens, actualTokens int64) (nextTokens int64) {
	reserved := ClampNonNegative(reservedTokens)
	actual := ClampNonNegative(actualTokens)
	if actual >= reserved {
		extra := actual - reserved
		return SaturatingAddNonNegative(currentTokens, extra)
	}
	refund := reserved - actual
	return SaturatingSubNonNegative(currentTokens, refund)
}

// CommitCounters reconciles daily and/or monthly token counters for buckets
// still matching the reservation window, leaving request counts and rolled-over
// buckets untouched.
/*@
requires counters.DailyRequests >= 0 && counters.DailyRequests <= MaxInt64
requires counters.MonthlyRequests >= 0 && counters.MonthlyRequests <= MaxInt64
requires counters.DailyTokens >= 0 && counters.DailyTokens <= MaxInt64
requires counters.MonthlyTokens >= 0 && counters.MonthlyTokens <= MaxInt64
requires reservedTokens <= MaxInt64 && actualTokens <= MaxInt64
ensures next.DailyRequests == counters.DailyRequests
ensures next.MonthlyRequests == counters.MonthlyRequests
ensures next.DailyTokens >= 0 && next.DailyTokens <= MaxInt64
ensures next.MonthlyTokens >= 0 && next.MonthlyTokens <= MaxInt64
ensures !sameDay ==> next.DailyTokens == counters.DailyTokens
ensures !sameMonth ==> next.MonthlyTokens == counters.MonthlyTokens
ensures (sameDay && reservedTokens >= 0 && actualTokens >= 0 && actualTokens >= reservedTokens && actualTokens - reservedTokens <= MaxInt64 - counters.DailyTokens) ==> next.DailyTokens == counters.DailyTokens + (actualTokens - reservedTokens)
ensures (sameDay && reservedTokens >= 0 && actualTokens >= 0 && actualTokens < reservedTokens && reservedTokens - actualTokens <= counters.DailyTokens) ==> next.DailyTokens == counters.DailyTokens - (reservedTokens - actualTokens)
ensures (sameMonth && reservedTokens >= 0 && actualTokens >= 0 && actualTokens >= reservedTokens && actualTokens - reservedTokens <= MaxInt64 - counters.MonthlyTokens) ==> next.MonthlyTokens == counters.MonthlyTokens + (actualTokens - reservedTokens)
ensures (sameMonth && reservedTokens >= 0 && actualTokens >= 0 && actualTokens < reservedTokens && reservedTokens - actualTokens <= counters.MonthlyTokens) ==> next.MonthlyTokens == counters.MonthlyTokens - (reservedTokens - actualTokens)
decreases
@*/
func CommitCounters(counters Counters, sameDay, sameMonth bool, reservedTokens, actualTokens int64) (next Counters) {
	next = counters
	if sameDay {
		next.DailyTokens = CommitTokenCounter(counters.DailyTokens, reservedTokens, actualTokens)
	}
	if sameMonth {
		next.MonthlyTokens = CommitTokenCounter(counters.MonthlyTokens, reservedTokens, actualTokens)
	}
	return next
}

// ReleaseBucket rolls back one reserved request and reservedTokens from a
// single UTC window bucket without underflow.
/*@
requires requests >= 0 && requests <= MaxInt64
requires tokens >= 0 && tokens <= MaxInt64
requires reservedTokens <= MaxInt64
ensures nextRequests >= 0 && nextRequests <= requests && nextRequests <= MaxInt64
ensures nextTokens >= 0 && nextTokens <= tokens && nextTokens <= MaxInt64
ensures requests >= 1 ==> nextRequests == requests - 1
ensures requests == 0 ==> nextRequests == 0
ensures (reservedTokens >= 0 && reservedTokens <= tokens) ==> nextTokens == tokens - reservedTokens
ensures (reservedTokens >= 0 && reservedTokens > tokens) ==> nextTokens == 0
ensures reservedTokens <= 0 ==> nextTokens == tokens
decreases
@*/
func ReleaseBucket(requests, tokens, reservedTokens int64) (nextRequests, nextTokens int64) {
	reserved := ClampNonNegative(reservedTokens)
	return SaturatingSubNonNegative(requests, 1), SaturatingSubNonNegative(tokens, reserved)
}

// ReleaseCounters rolls back daily and/or monthly request and token counters
// for buckets still matching the reservation window, leaving rolled-over
// buckets untouched.
/*@
requires counters.DailyRequests >= 0 && counters.DailyRequests <= MaxInt64
requires counters.MonthlyRequests >= 0 && counters.MonthlyRequests <= MaxInt64
requires counters.DailyTokens >= 0 && counters.DailyTokens <= MaxInt64
requires counters.MonthlyTokens >= 0 && counters.MonthlyTokens <= MaxInt64
requires reservedTokens <= MaxInt64
ensures next.DailyRequests >= 0 && next.DailyRequests <= MaxInt64
ensures next.MonthlyRequests >= 0 && next.MonthlyRequests <= MaxInt64
ensures next.DailyTokens >= 0 && next.DailyTokens <= MaxInt64
ensures next.MonthlyTokens >= 0 && next.MonthlyTokens <= MaxInt64
ensures !sameDay ==> (next.DailyRequests == counters.DailyRequests && next.DailyTokens == counters.DailyTokens)
ensures !sameMonth ==> (next.MonthlyRequests == counters.MonthlyRequests && next.MonthlyTokens == counters.MonthlyTokens)
ensures (sameDay && counters.DailyRequests >= 1) ==> next.DailyRequests == counters.DailyRequests - 1
ensures (sameDay && counters.DailyRequests == 0) ==> next.DailyRequests == 0
ensures (sameDay && reservedTokens >= 0 && reservedTokens <= counters.DailyTokens) ==> next.DailyTokens == counters.DailyTokens - reservedTokens
ensures (sameMonth && counters.MonthlyRequests >= 1) ==> next.MonthlyRequests == counters.MonthlyRequests - 1
ensures (sameMonth && counters.MonthlyRequests == 0) ==> next.MonthlyRequests == 0
ensures (sameMonth && reservedTokens >= 0 && reservedTokens <= counters.MonthlyTokens) ==> next.MonthlyTokens == counters.MonthlyTokens - reservedTokens
decreases
@*/
func ReleaseCounters(counters Counters, sameDay, sameMonth bool, reservedTokens int64) (next Counters) {
	next = counters
	if sameDay {
		next.DailyRequests, next.DailyTokens = ReleaseBucket(counters.DailyRequests, counters.DailyTokens, reservedTokens)
	}
	if sameMonth {
		next.MonthlyRequests, next.MonthlyTokens = ReleaseBucket(counters.MonthlyRequests, counters.MonthlyTokens, reservedTokens)
	}
	return next
}
