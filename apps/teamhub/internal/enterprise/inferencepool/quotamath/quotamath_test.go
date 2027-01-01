package quotamath

import (
	"math"
	"testing"

	"pgregory.net/rapid"
)

func TestMaxInt64MatchesStdlib(t *testing.T) {
	t.Parallel()
	if MaxInt64 != math.MaxInt64 {
		t.Fatalf("MaxInt64=%d, want %d", MaxInt64, int64(math.MaxInt64))
	}
}

func TestExceedsTokenLimitOverflowSafety(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name      string
		used      int64
		estimated int64
		limit     int64
		want      bool
	}{
		{name: "unlimited allows huge estimate", used: MaxInt64 - 1, estimated: MaxInt64, limit: 0, want: false},
		{name: "exact fit at MaxInt64 allowed", used: MaxInt64 - 10, estimated: 10, limit: MaxInt64, want: false},
		{name: "overflow by 1 denied", used: MaxInt64 - 10, estimated: 11, limit: MaxInt64, want: true},
		{name: "classic int64 wraparound denied", used: MaxInt64 - 10, estimated: 100, limit: MaxInt64, want: true},
		{name: "both MaxInt64 minus half denied", used: MaxInt64/2 + 1, estimated: MaxInt64/2 + 1, limit: MaxInt64, want: true},
		{name: "used equals limit with zero estimate denied", used: 100, estimated: 0, limit: 100, want: true},
		{name: "used below limit with zero estimate allowed", used: 99, estimated: 0, limit: 100, want: false},
		{name: "exact boundary allowed", used: 40, estimated: 60, limit: 100, want: false},
		{name: "one over boundary denied", used: 40, estimated: 61, limit: 100, want: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := ExceedsTokenLimit(tc.used, tc.estimated, tc.limit); got != tc.want {
				t.Fatalf("ExceedsTokenLimit(%d, %d, %d) = %v, want %v", tc.used, tc.estimated, tc.limit, got, tc.want)
			}
		})
	}
}

func TestExceedsRequestLimitOverflowSafety(t *testing.T) {
	t.Parallel()

	if !ExceedsRequestLimit(MaxInt64, MaxInt64) {
		t.Fatal("expected MaxInt64 used against MaxInt64 limit to be denied without int64 wraparound")
	}
	if ExceedsRequestLimit(MaxInt64-1, MaxInt64) {
		t.Fatal("expected MaxInt64-1 used against MaxInt64 limit to be allowed")
	}
	if ExceedsRequestLimit(MaxInt64, 0) {
		t.Fatal("expected unlimited request limit (0) to allow MaxInt64 used")
	}
}

func TestCheckAndReserveOverflowAndFrame(t *testing.T) {
	t.Parallel()

	initial := Counters{
		DailyRequests:   1,
		MonthlyRequests: 2,
		DailyTokens:     MaxInt64 - 10,
		MonthlyTokens:   500,
	}
	quota := Effective{
		DailyTokenLimit: MaxInt64,
		MaxConcurrency:  DefaultMemberMaxConcurrency,
		PriorityTier:    PriorityNormal,
	}
	next, reserved, scope := CheckAndReserve(initial, quota, 100)
	if scope != LimitScopeDailyTokens {
		t.Fatalf("scope=%d, want LimitScopeDailyTokens (%d)", scope, LimitScopeDailyTokens)
	}
	if reserved != 0 {
		t.Fatalf("reserved=%d, want 0", reserved)
	}
	if next != initial {
		t.Fatalf("denied reservation mutated counters: got %+v, want %+v", next, initial)
	}

	// Monthly token overflow must also deny cleanly without mutation.
	monthlyInitial := Counters{
		DailyRequests:   0,
		MonthlyRequests: 7,
		DailyTokens:     10,
		MonthlyTokens:   MaxInt64 - 1,
	}
	monthlyQuota := Effective{
		MonthlyTokenLimit: MaxInt64,
		MaxConcurrency:    DefaultMemberMaxConcurrency,
		PriorityTier:      PriorityNormal,
	}
	nextMon, reservedMon, scopeMon := CheckAndReserve(monthlyInitial, monthlyQuota, 2)
	if scopeMon != LimitScopeMonthlyTokens || reservedMon != 0 || nextMon != monthlyInitial {
		t.Fatalf("monthly overflow check failed: next=%+v reserved=%d scope=%d", nextMon, reservedMon, scopeMon)
	}
}

func TestCommitAndReleaseEdgeCases(t *testing.T) {
	t.Parallel()

	// Near-MaxInt64 commit must saturate at MaxInt64 instead of wrapping negative and clamping to 0.
	if got := CommitTokenCounter(MaxInt64-5, 0, 100); got != MaxInt64 {
		t.Fatalf("CommitTokenCounter near MaxInt64 = %d, want MaxInt64", got)
	}
	// Refund larger than current clamps to 0.
	if got := CommitTokenCounter(10, 100, 20); got != 0 {
		t.Fatalf("CommitTokenCounter refund underflow = %d, want 0", got)
	}
	// Negative reserved/actual values clamp safely.
	if got := CommitTokenCounter(50, -10, math.MinInt64); got != 50 {
		t.Fatalf("CommitTokenCounter negative inputs = %d, want 50", got)
	}
	// Release with negative reservedTokens does not add tokens.
	req, tok := ReleaseBucket(1, 50, math.MinInt64)
	if req != 0 || tok != 50 {
		t.Fatalf("ReleaseBucket negative reserved = (%d, %d), want (0, 50)", req, tok)
	}
	// EffectiveTokenTotal saturates instead of wrapping.
	if got := EffectiveTokenTotal(MaxInt64-5, 100, 0); got != MaxInt64 {
		t.Fatalf("EffectiveTokenTotal overflow = %d, want MaxInt64", got)
	}
	if got := EffectiveTokenTotal(math.MinInt64, -1, 0); got != 0 {
		t.Fatalf("EffectiveTokenTotal negative = %d, want 0", got)
	}
}

func TestResolveEffectivePrecedenceAndConcurrencyFloor(t *testing.T) {
	t.Parallel()

	org := Rule{
		HasDailyRequestLimit:   true,
		DailyRequestLimit:      100,
		HasMonthlyRequestLimit: true,
		MonthlyRequestLimit:    1000,
		HasDailyTokenLimit:     true,
		DailyTokenLimit:        50000,
		HasMonthlyTokenLimit:   true,
		MonthlyTokenLimit:      500000,
		HasMaxConcurrency:      true,
		MaxConcurrency:         0,
		HasPriorityTier:        true,
		PriorityTier:           99,
	}
	role := Rule{
		HasDailyRequestLimit: true,
		DailyRequestLimit:    500,
		HasMaxConcurrency:    true,
		MaxConcurrency:       4,
		HasPriorityTier:      true,
		PriorityTier:         PriorityLow,
	}
	acct := Rule{
		HasDailyRequestLimit: true,
		DailyRequestLimit:    -5, // explicit unlimited
		HasMaxConcurrency:    true,
		MaxConcurrency:       -1, // non-positive ignored, keeps role cap
		HasPriorityTier:      true,
		PriorityTier:         PriorityHigh,
	}

	eff := ResolveEffective(org, true, role, true, acct)
	if eff.DailyRequestLimit != 0 {
		t.Fatalf("account negative limit should resolve to 0 (unlimited), got %d", eff.DailyRequestLimit)
	}
	if eff.MonthlyRequestLimit != 1000 {
		t.Fatalf("monthly request limit=%d, want 1000", eff.MonthlyRequestLimit)
	}
	if eff.MaxConcurrency != 4 {
		t.Fatalf("account non-positive concurrency should keep role cap 4, got %d", eff.MaxConcurrency)
	}
	if eff.PriorityTier != PriorityHigh {
		t.Fatalf("priority=%d, want PriorityHigh", eff.PriorityTier)
	}

	// All layers <= 0 falls back to DefaultMemberMaxConcurrency (>= 1).
	zeroRule := Rule{HasMaxConcurrency: true, MaxConcurrency: 0}
	effFloor := ResolveEffective(zeroRule, true, zeroRule, true, zeroRule)
	if effFloor.MaxConcurrency != DefaultMemberMaxConcurrency || effFloor.MaxConcurrency < 1 {
		t.Fatalf("concurrency floor=%d, want %d (>= 1)", effFloor.MaxConcurrency, DefaultMemberMaxConcurrency)
	}
}

func TestQuotaMathRapidProperties(t *testing.T) {
	t.Parallel()

	t.Run("reserve_release_and_commit_conservation", rapid.MakeCheck(func(t *rapid.T) {
		initial := Counters{
			DailyRequests:   rapid.Int64Range(0, MaxInt64-1).Draw(t, "dailyReq"),
			MonthlyRequests: rapid.Int64Range(0, MaxInt64-1).Draw(t, "monthlyReq"),
			DailyTokens:     rapid.Int64Range(0, MaxInt64/2).Draw(t, "dailyTok"),
			MonthlyTokens:   rapid.Int64Range(0, MaxInt64/2).Draw(t, "monthlyTok"),
		}
		quota := Effective{
			DailyRequestLimit:   rapid.Int64Range(0, MaxInt64).Draw(t, "dailyReqLim"),
			MonthlyRequestLimit: rapid.Int64Range(0, MaxInt64).Draw(t, "monthlyReqLim"),
			DailyTokenLimit:     rapid.Int64Range(0, MaxInt64).Draw(t, "dailyTokLim"),
			MonthlyTokenLimit:   rapid.Int64Range(0, MaxInt64).Draw(t, "monthlyTokLim"),
			MaxConcurrency:      NormalizeMaxConcurrency(rapid.IntRange(-10, 100).Draw(t, "conc")),
			PriorityTier:        NormalizePriority(rapid.IntRange(-5, 10).Draw(t, "prio")),
		}
		est := rapid.Int64Range(-100, MaxInt64/2).Draw(t, "est")
		actual := rapid.Int64Range(0, MaxInt64/2).Draw(t, "actual")

		afterReserve, reserved, scope := CheckAndReserve(initial, quota, est)
		if scope != LimitScopeNone {
			if afterReserve != initial || reserved != 0 {
				t.Fatalf("denied CheckAndReserve mutated state: initial=%+v next=%+v reserved=%d scope=%d", initial, afterReserve, reserved, scope)
			}
			return
		}

		// Check all configured limits hold after acceptance.
		if quota.DailyRequestLimit > 0 && afterReserve.DailyRequests > quota.DailyRequestLimit {
			t.Fatalf("daily requests exceeded limit: %d > %d", afterReserve.DailyRequests, quota.DailyRequestLimit)
		}
		if quota.MonthlyRequestLimit > 0 && afterReserve.MonthlyRequests > quota.MonthlyRequestLimit {
			t.Fatalf("monthly requests exceeded limit: %d > %d", afterReserve.MonthlyRequests, quota.MonthlyRequestLimit)
		}
		if quota.DailyTokenLimit > 0 && afterReserve.DailyTokens > quota.DailyTokenLimit {
			t.Fatalf("daily tokens exceeded limit: %d > %d", afterReserve.DailyTokens, quota.DailyTokenLimit)
		}
		if quota.MonthlyTokenLimit > 0 && afterReserve.MonthlyTokens > quota.MonthlyTokenLimit {
			t.Fatalf("monthly tokens exceeded limit: %d > %d", afterReserve.MonthlyTokens, quota.MonthlyTokenLimit)
		}

		// Non-saturating release restores exact initial counters.
		if reserved <= MaxInt64-initial.DailyTokens && reserved <= MaxInt64-initial.MonthlyTokens {
			afterRelease := ReleaseCounters(afterReserve, true, true, reserved)
			if afterRelease != initial {
				t.Fatalf("ReleaseCounters did not conserve initial state: got %+v, want %+v", afterRelease, initial)
			}
		}

		// Non-saturating commit reconciles to exact initial + actual.
		if reserved <= MaxInt64-initial.DailyTokens && reserved <= MaxInt64-initial.MonthlyTokens &&
			actual <= MaxInt64-initial.DailyTokens && actual <= MaxInt64-initial.MonthlyTokens {
			afterCommit := CommitCounters(afterReserve, true, true, reserved, actual)
			if afterCommit.DailyRequests != initial.DailyRequests+1 ||
				afterCommit.MonthlyRequests != initial.MonthlyRequests+1 ||
				afterCommit.DailyTokens != initial.DailyTokens+actual ||
				afterCommit.MonthlyTokens != initial.MonthlyTokens+actual {
				t.Fatalf("CommitCounters mismatch: got %+v, initial=%+v actual=%d", afterCommit, initial, actual)
			}
		}
	}))

	t.Run("overflow_boundary_never_wraps_negative", rapid.MakeCheck(func(t *rapid.T) {
		used := rapid.Int64Range(MaxInt64-1000, MaxInt64).Draw(t, "used")
		est := rapid.Int64Range(1, MaxInt64).Draw(t, "est")
		limit := rapid.Int64Range(1, MaxInt64).Draw(t, "limit")

		exceeded := ExceedsTokenLimit(used, est, limit)
		want := used >= limit || est > limit-used
		if exceeded != want {
			t.Fatalf("ExceedsTokenLimit(%d, %d, %d) = %v, want %v", used, est, limit, exceeded, want)
		}
		if !exceeded {
			sum := SaturatingAddNonNegative(used, est)
			if sum < used || sum > limit {
				t.Fatalf("allowed reservation sum out of bounds: used=%d est=%d sum=%d limit=%d", used, est, sum, limit)
			}
		}
	}))

	t.Run("tier_precedence_and_invariants", rapid.MakeCheck(func(t *rapid.T) {
		drawRule := func(prefix string) Rule {
			return Rule{
				HasDailyRequestLimit:   rapid.Bool().Draw(t, prefix+"_hdr"),
				DailyRequestLimit:      rapid.Int64Range(-10, 1000).Draw(t, prefix+"_dr"),
				HasMonthlyRequestLimit: rapid.Bool().Draw(t, prefix+"_hmr"),
				MonthlyRequestLimit:    rapid.Int64Range(-10, 1000).Draw(t, prefix+"_mr"),
				HasDailyTokenLimit:     rapid.Bool().Draw(t, prefix+"_hdt"),
				DailyTokenLimit:        rapid.Int64Range(-10, 100000).Draw(t, prefix+"_dt"),
				HasMonthlyTokenLimit:   rapid.Bool().Draw(t, prefix+"_hmt"),
				MonthlyTokenLimit:      rapid.Int64Range(-10, 100000).Draw(t, prefix+"_mt"),
				HasMaxConcurrency:      rapid.Bool().Draw(t, prefix+"_hmc"),
				MaxConcurrency:         rapid.IntRange(-5, 32).Draw(t, prefix+"_mc"),
				HasPriorityTier:        rapid.Bool().Draw(t, prefix+"_hp"),
				PriorityTier:           rapid.IntRange(-2, 6).Draw(t, prefix+"_p"),
			}
		}
		org := drawRule("org")
		role := drawRule("role")
		acct := drawRule("acct")
		hasRole := rapid.Bool().Draw(t, "hasRole")
		hasAcct := rapid.Bool().Draw(t, "hasAcct")

		eff := ResolveEffective(org, hasRole, role, hasAcct, acct)
		if eff.DailyRequestLimit < 0 || eff.MonthlyRequestLimit < 0 || eff.DailyTokenLimit < 0 || eff.MonthlyTokenLimit < 0 {
			t.Fatalf("negative resolved limit: %+v", eff)
		}
		if eff.MaxConcurrency < 1 {
			t.Fatalf("resolved MaxConcurrency < 1: %+v", eff)
		}
		if eff.PriorityTier != PriorityHigh && eff.PriorityTier != PriorityNormal && eff.PriorityTier != PriorityLow {
			t.Fatalf("invalid resolved PriorityTier: %+v", eff)
		}
		if !CanAcquireConcurrencySlot(0, eff.MaxConcurrency) {
			t.Fatalf("active=0 must always be acquirable for cap=%d", eff.MaxConcurrency)
		}
		if CanAcquireConcurrencySlot(eff.MaxConcurrency, eff.MaxConcurrency) {
			t.Fatalf("active==cap (%d) must not be acquirable", eff.MaxConcurrency)
		}
	}))

	t.Run("persisted_budget_adjustment_never_collapses_or_overflows", rapid.MakeCheck(func(t *rapid.T) {
		quota := Effective{
			DailyRequestLimit:   rapid.Int64Range(-10, MaxInt64).Draw(t, "drl"),
			MonthlyRequestLimit: rapid.Int64Range(-10, MaxInt64).Draw(t, "mrl"),
			DailyTokenLimit:     rapid.Int64Range(-10, MaxInt64).Draw(t, "dtl"),
			MonthlyTokenLimit:   rapid.Int64Range(-10, MaxInt64).Draw(t, "mtl"),
			MaxConcurrency:      rapid.IntRange(-5, 32).Draw(t, "mc"),
			PriorityTier:        rapid.IntRange(-2, 6).Draw(t, "pt"),
		}
		persisted := Counters{
			DailyRequests:   rapid.Int64Range(math.MinInt64, MaxInt64).Draw(t, "pdr"),
			MonthlyRequests: rapid.Int64Range(math.MinInt64, MaxInt64).Draw(t, "pmr"),
			DailyTokens:     rapid.Int64Range(math.MinInt64, MaxInt64).Draw(t, "pdt"),
			MonthlyTokens:   rapid.Int64Range(math.MinInt64, MaxInt64).Draw(t, "pmt"),
		}
		adj := AdjustQuotaForPersistedUsage(quota, persisted)
		if adj.Exhausted != (adj.ExhaustedScope != LimitScopeNone) {
			t.Fatalf("Exhausted/Scope mismatch: %+v", adj)
		}
		if adj.Remaining.MaxConcurrency < 1 {
			t.Fatalf("Remaining.MaxConcurrency < 1: %+v", adj)
		}
		if !adj.Exhausted {
			check := func(name string, lim, base, rem int64) {
				if lim <= 0 {
					if rem != 0 {
						t.Fatalf("%s unlimited collapsed to %d", name, rem)
					}
					return
				}
				if base >= lim {
					t.Fatalf("%s should have exhausted: lim=%d base=%d", name, lim, base)
				}
				want := lim - ClampNonNegative(base)
				if rem < 1 || rem > lim || rem != want {
					t.Fatalf("%s remaining=%d want=%d (lim=%d base=%d)", name, rem, want, lim, base)
				}
			}
			check("daily_req", quota.DailyRequestLimit, persisted.DailyRequests, adj.Remaining.DailyRequestLimit)
			check("monthly_req", quota.MonthlyRequestLimit, persisted.MonthlyRequests, adj.Remaining.MonthlyRequestLimit)
			check("daily_tok", quota.DailyTokenLimit, persisted.DailyTokens, adj.Remaining.DailyTokenLimit)
			check("monthly_tok", quota.MonthlyTokenLimit, persisted.MonthlyTokens, adj.Remaining.MonthlyTokenLimit)
		}
	}))
}

func TestAdjustQuotaForPersistedUsageAndUnlimitedSaturation(t *testing.T) {
	t.Parallel()

	quota := Effective{
		DailyRequestLimit: 100,
		DailyTokenLimit:   5000,
		MonthlyTokenLimit: 50000,
		MaxConcurrency:    4,
		PriorityTier:      PriorityHigh,
	}

	// Exact boundary (base == limit) must exhaust, never collapse to 0 (unlimited).
	adjEq := AdjustQuotaForPersistedUsage(quota, Counters{DailyTokens: 5000})
	if !adjEq.Exhausted || adjEq.ExhaustedScope != LimitScopeDailyTokens {
		t.Fatalf("base==limit: got %+v, want exhausted daily_tokens", adjEq)
	}

	// base > limit and MaxInt64 must exhaust with precedence daily_requests -> daily_tokens -> monthly_tokens.
	adjMax := AdjustQuotaForPersistedUsage(quota, Counters{DailyRequests: MaxInt64, DailyTokens: MaxInt64, MonthlyTokens: MaxInt64})
	if !adjMax.Exhausted || adjMax.ExhaustedScope != LimitScopeDailyRequests {
		t.Fatalf("MaxInt64 persisted: got %+v, want exhausted daily_requests", adjMax)
	}

	// Negative persisted base (including MinInt64) must clamp to 0 without signed overflow or inflating limits.
	adjNeg := AdjustQuotaForPersistedUsage(
		Effective{DailyRequestLimit: MaxInt64, DailyTokenLimit: MaxInt64, MonthlyTokenLimit: MaxInt64},
		Counters{DailyRequests: math.MinInt64, DailyTokens: -100, MonthlyTokens: math.MinInt64},
	)
	if adjNeg.Exhausted || adjNeg.Remaining.DailyRequestLimit != MaxInt64 || adjNeg.Remaining.DailyTokenLimit != MaxInt64 || adjNeg.Remaining.MonthlyTokenLimit != MaxInt64 {
		t.Fatalf("negative persisted base: got %+v", adjNeg)
	}

	// Unlimited limits (<= 0) with counters already at MaxInt64 saturate without overflow.
	initial := Counters{DailyRequests: MaxInt64, MonthlyRequests: MaxInt64, DailyTokens: MaxInt64, MonthlyTokens: MaxInt64}
	unlimited := Effective{DailyRequestLimit: 0, MonthlyRequestLimit: -1, DailyTokenLimit: 0, MonthlyTokenLimit: -5}
	next, reserved, scope := CheckAndReserve(initial, unlimited, 100)
	if scope != LimitScopeNone || reserved != 100 || next != initial {
		t.Fatalf("unlimited MaxInt64 saturation failed: next=%+v reserved=%d scope=%d", next, reserved, scope)
	}
}
