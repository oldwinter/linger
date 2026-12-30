//go:build ignore

// Inspired by githubnext/pdd-kit (MIT)

package quotamath

// SpotOverflowDailyTokensDenied proves that near-MaxInt64 daily usage plus a
// positive estimate that would wrap int64 is denied as LimitScopeDailyTokens
// and leaves all counters unchanged.
/*@
decreases
@*/
func SpotOverflowDailyTokensDenied() {
	initial := Counters{
		DailyRequests:   1,
		MonthlyRequests: 1,
		DailyTokens:     MaxInt64 - 10,
		MonthlyTokens:   100,
	}
	quota := Effective{
		DailyTokenLimit: MaxInt64,
		MaxConcurrency:  DefaultMemberMaxConcurrency,
		PriorityTier:    PriorityNormal,
	}
	next, reserved, scope := CheckAndReserve(initial, quota, 100)
	//@ assert scope == LimitScopeDailyTokens
	//@ assert reserved == 0
	//@ assert next == initial
}

// SpotOverflowMonthlyTokensDenied proves that near-MaxInt64 monthly usage plus
// a wrapping estimate is denied as LimitScopeMonthlyTokens without mutation.
/*@
decreases
@*/
func SpotOverflowMonthlyTokensDenied() {
	initial := Counters{
		DailyRequests:   0,
		MonthlyRequests: 5,
		DailyTokens:     0,
		MonthlyTokens:   MaxInt64 - 1,
	}
	quota := Effective{
		MonthlyTokenLimit: MaxInt64,
		MaxConcurrency:    DefaultMemberMaxConcurrency,
		PriorityTier:      PriorityNormal,
	}
	next, reserved, scope := CheckAndReserve(initial, quota, 2)
	//@ assert scope == LimitScopeMonthlyTokens
	//@ assert reserved == 0
	//@ assert next == initial
}

// SpotOverflowRequestLimitDenied proves that MaxInt64 daily requests against
// MaxInt64 DailyRequestLimit is denied rather than wrapping dailyReq+1 to MinInt64.
/*@
decreases
@*/
func SpotOverflowRequestLimitDenied() {
	initial := Counters{
		DailyRequests:   MaxInt64,
		MonthlyRequests: MaxInt64,
		DailyTokens:     0,
		MonthlyTokens:   0,
	}
	quota := Effective{
		DailyRequestLimit: MaxInt64,
		MaxConcurrency:    DefaultMemberMaxConcurrency,
		PriorityTier:      PriorityNormal,
	}
	next, reserved, scope := CheckAndReserve(initial, quota, 0)
	//@ assert scope == LimitScopeDailyRequests
	//@ assert reserved == 0
	//@ assert next == initial
}

// SpotExactTokenBoundary proves that hitting limit exactly is allowed while
// exceeding by 1 token is denied.
/*@
requires used >= 0 && used <= MaxInt64 && limit > 0 && limit <= MaxInt64 && used < limit
decreases
@*/
func SpotExactTokenBoundary(used, limit int64) {
	exact := limit - used
	exceedExact := ExceedsTokenLimit(used, exact, limit)
	//@ assert !exceedExact

	if exact < MaxInt64 {
		exceedOver := ExceedsTokenLimit(used, exact+1, limit)
		//@ assert exceedOver
	}
}

// SpotReserveReleaseConservation proves that reserving and immediately
// releasing in the same UTC day/month window restores exact counters whenever
// the counters did not saturate at MaxInt64.
/*@
requires initial.DailyRequests >= 0 && initial.DailyRequests < MaxInt64
requires initial.MonthlyRequests >= 0 && initial.MonthlyRequests < MaxInt64
requires initial.DailyTokens >= 0 && initial.DailyTokens <= MaxInt64
requires initial.MonthlyTokens >= 0 && initial.MonthlyTokens <= MaxInt64
requires est >= 0 && est <= MaxInt64 - initial.DailyTokens && est <= MaxInt64 - initial.MonthlyTokens
requires quota.DailyRequestLimit >= 0 && quota.DailyRequestLimit <= MaxInt64
requires quota.MonthlyRequestLimit >= 0 && quota.MonthlyRequestLimit <= MaxInt64
requires quota.DailyTokenLimit >= 0 && quota.DailyTokenLimit <= MaxInt64
requires quota.MonthlyTokenLimit >= 0 && quota.MonthlyTokenLimit <= MaxInt64
decreases
@*/
func SpotReserveReleaseConservation(initial Counters, quota Effective, est int64) {
	afterReserve, reserved, scope := CheckAndReserve(initial, quota, est)
	if scope == LimitScopeNone {
		afterRelease := ReleaseCounters(afterReserve, true, true, reserved)
		//@ assert afterRelease == initial
	} else {
		//@ assert afterReserve == initial
		//@ assert reserved == 0
	}
}

// SpotReserveCommitReconciliation proves that reserving est tokens and later
// committing actual tokens settles both daily and monthly token counters to
// exactly initial + actual (whether actual > est, actual == est, or actual < est)
// whenever non-saturating, while keeping request counters incremented by 1.
/*@
requires initial.DailyRequests >= 0 && initial.DailyRequests < MaxInt64
requires initial.MonthlyRequests >= 0 && initial.MonthlyRequests < MaxInt64
requires initial.DailyTokens >= 0 && initial.DailyTokens <= MaxInt64
requires initial.MonthlyTokens >= 0 && initial.MonthlyTokens <= MaxInt64
requires est >= 0 && actual >= 0
requires est <= MaxInt64 - initial.DailyTokens && est <= MaxInt64 - initial.MonthlyTokens
requires actual <= MaxInt64 - initial.DailyTokens && actual <= MaxInt64 - initial.MonthlyTokens
requires quota.DailyRequestLimit >= 0 && quota.DailyRequestLimit <= MaxInt64
requires quota.MonthlyRequestLimit >= 0 && quota.MonthlyRequestLimit <= MaxInt64
requires quota.DailyTokenLimit >= 0 && quota.DailyTokenLimit <= MaxInt64
requires quota.MonthlyTokenLimit >= 0 && quota.MonthlyTokenLimit <= MaxInt64
decreases
@*/
func SpotReserveCommitReconciliation(initial Counters, quota Effective, est, actual int64) {
	afterReserve, reserved, scope := CheckAndReserve(initial, quota, est)
	if scope == LimitScopeNone {
		afterCommit := CommitCounters(afterReserve, true, true, reserved, actual)
		//@ assert afterCommit.DailyRequests == initial.DailyRequests + 1
		//@ assert afterCommit.MonthlyRequests == initial.MonthlyRequests + 1
		//@ assert afterCommit.DailyTokens == initial.DailyTokens + actual
		//@ assert afterCommit.MonthlyTokens == initial.MonthlyTokens + actual
	}
}

// SpotCommitNearMaxInt64NoReset proves that committing extra tokens near
// MaxInt64 saturates at MaxInt64 rather than overflowing to negative and
// resetting the account counter to 0.
/*@
decreases
@*/
func SpotCommitNearMaxInt64NoReset() {
	next := CommitTokenCounter(MaxInt64-5, 0, 100)
	//@ assert next == MaxInt64
}

// SpotTierPrecedenceAccountBeatsRoleBeatsOrg proves strict
// account > role > org_default precedence and fallback invariants.
/*@
requires orgReq > 0 && orgReq <= MaxInt64
requires roleReq > 0 && roleReq <= MaxInt64
requires acctReq > 0 && acctReq <= MaxInt64
requires orgConc > 0 && roleConc > 0
decreases
@*/
func SpotTierPrecedenceAccountBeatsRoleBeatsOrg(orgReq, roleReq, acctReq int64, orgConc, roleConc int) {
	org := Rule{
		HasDailyRequestLimit: true,
		DailyRequestLimit:    orgReq,
		HasMaxConcurrency:    true,
		MaxConcurrency:       orgConc,
		HasPriorityTier:      true,
		PriorityTier:         PriorityLow,
	}
	role := Rule{
		HasDailyRequestLimit: true,
		DailyRequestLimit:    roleReq,
		HasMaxConcurrency:    true,
		MaxConcurrency:       roleConc,
		HasPriorityTier:      true,
		PriorityTier:         PriorityNormal,
	}
	acct := Rule{
		HasDailyRequestLimit: true,
		DailyRequestLimit:    acctReq,
		HasPriorityTier:      true,
		PriorityTier:         PriorityHigh,
	}

	effOrg := ResolveEffective(org, false, Rule{}, false, Rule{})
	//@ assert effOrg.DailyRequestLimit == orgReq
	//@ assert effOrg.MaxConcurrency == orgConc
	//@ assert effOrg.PriorityTier == PriorityLow

	effRole := ResolveEffective(org, true, role, false, Rule{})
	//@ assert effRole.DailyRequestLimit == roleReq
	//@ assert effRole.MaxConcurrency == roleConc
	//@ assert effRole.PriorityTier == PriorityNormal

	effAcct := ResolveEffective(org, true, role, true, acct)
	//@ assert effAcct.DailyRequestLimit == acctReq
	//@ assert effAcct.MaxConcurrency == roleConc
	//@ assert effAcct.PriorityTier == PriorityHigh
}

// SpotConcurrencyFloorAndAdmission proves that MaxConcurrency is always >= 1
// even when all layers pass non-positive caps, and active == 0 is always
// admitted while active == cap is always rejected.
/*@
requires badOrg <= 0 && badRole <= 0 && badAcct <= 0
decreases
@*/
func SpotConcurrencyFloorAndAdmission(badOrg, badRole, badAcct int) {
	org := Rule{HasMaxConcurrency: true, MaxConcurrency: badOrg}
	role := Rule{HasMaxConcurrency: true, MaxConcurrency: badRole}
	acct := Rule{HasMaxConcurrency: true, MaxConcurrency: badAcct}
	eff := ResolveEffective(org, true, role, true, acct)
	//@ assert eff.MaxConcurrency >= 1
	//@ assert eff.MaxConcurrency == DefaultMemberMaxConcurrency
	allowedZero := CanAcquireConcurrencySlot(0, eff.MaxConcurrency)
	//@ assert allowedZero
	allowedAtCap := CanAcquireConcurrencySlot(eff.MaxConcurrency, eff.MaxConcurrency)
	//@ assert !allowedAtCap
}

// SpotDenialScopePrecedence proves that when both daily request and monthly
// token limits are exceeded, LimitScopeDailyRequests takes precedence.
/*@
decreases
@*/
func SpotDenialScopePrecedence() {
	c := Counters{
		DailyRequests:   10,
		MonthlyRequests: 100,
		DailyTokens:     500,
		MonthlyTokens:   5000,
	}
	q := Effective{
		DailyRequestLimit:   10,
		MonthlyRequestLimit: 100,
		DailyTokenLimit:     500,
		MonthlyTokenLimit:   5000,
		MaxConcurrency:      2,
		PriorityTier:        PriorityNormal,
	}
	next, reserved, scope := CheckAndReserve(c, q, 1)
	//@ assert scope == LimitScopeDailyRequests
	//@ assert reserved == 0
	//@ assert next == c
}

// SpotUnlimitedMaxInt64Saturates proves that when all limits are <= 0
// (unlimited) and all counters are already MaxInt64, CheckAndReserve succeeds
// and saturates every counter at MaxInt64 without signed overflow.
/*@
requires est >= 0 && est <= MaxInt64
decreases
@*/
func SpotUnlimitedMaxInt64Saturates(est int64) {
	initial := Counters{
		DailyRequests:   MaxInt64,
		MonthlyRequests: MaxInt64,
		DailyTokens:     MaxInt64,
		MonthlyTokens:   MaxInt64,
	}
	unlimited := Effective{
		DailyRequestLimit:   0,
		MonthlyRequestLimit: -1,
		DailyTokenLimit:     0,
		MonthlyTokenLimit:   -5,
		MaxConcurrency:      DefaultMemberMaxConcurrency,
		PriorityTier:        PriorityNormal,
	}
	next, reserved, scope := CheckAndReserve(initial, unlimited, est)
	//@ assert scope == LimitScopeNone
	//@ assert reserved == est
	//@ assert next == initial
}

// SpotPersistedBudgetAdjustment proves that AdjustQuotaForPersistedUsage never
// collapses an exhausted positive limit into 0 (unlimited), enforces
// daily_requests -> daily_tokens -> monthly_tokens precedence, preserves
// positive Remaining >= 1 when non-exhausted, and clamps negative persisted
// bases without signed overflow.
/*@
requires limit > 0 && limit <= MaxInt64
requires negBase <= 0
decreases
@*/
func SpotPersistedBudgetAdjustment(limit, negBase int64) {
	q := Effective{
		DailyRequestLimit: limit,
		DailyTokenLimit:   limit,
		MonthlyTokenLimit: limit,
		MaxConcurrency:    DefaultMemberMaxConcurrency,
		PriorityTier:      PriorityNormal,
	}

	// Exhausted at exact boundary (base == limit) and MaxInt64.
	adjExact := AdjustQuotaForPersistedUsage(q, Counters{DailyRequests: limit, DailyTokens: MaxInt64, MonthlyTokens: MaxInt64})
	//@ assert adjExact.Exhausted
	//@ assert adjExact.ExhaustedScope == LimitScopeDailyRequests

	// Daily tokens exhausted ahead of monthly tokens when daily requests are below limit.
	adjTok := AdjustQuotaForPersistedUsage(q, Counters{DailyRequests: 0, DailyTokens: MaxInt64, MonthlyTokens: MaxInt64})
	//@ assert adjTok.Exhausted
	//@ assert adjTok.ExhaustedScope == LimitScopeDailyTokens

	// Negative persisted base clamps to 0 without inflating Remaining above limit.
	adjNeg := AdjustQuotaForPersistedUsage(q, Counters{DailyRequests: negBase, DailyTokens: negBase, MonthlyTokens: negBase})
	//@ assert !adjNeg.Exhausted
	//@ assert adjNeg.ExhaustedScope == LimitScopeNone
	//@ assert adjNeg.Remaining.DailyRequestLimit == limit
	//@ assert adjNeg.Remaining.DailyTokenLimit == limit
	//@ assert adjNeg.Remaining.MonthlyTokenLimit == limit
	//@ assert adjNeg.Remaining.DailyRequestLimit >= 1
}
