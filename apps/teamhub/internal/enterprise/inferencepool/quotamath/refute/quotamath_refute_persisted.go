//go:build ignore

// Inspired by githubnext/pdd-kit (MIT)
// EXPECT_GOBRA_ERROR: Postcondition might not hold.

package quotamath

// RefutePersistedExhaustedBecomesUnlimited is a refuted twin asserting that
// persisted usage equal to or above a positive DailyTokenLimit leaves the
// budget unexhausted (collapsing remaining to 0 / unlimited).
/*@
requires limit > 0 && limit <= MaxInt64 && base >= limit && base <= MaxInt64
ensures !adj.Exhausted
decreases
@*/
func RefutePersistedExhaustedBecomesUnlimited(limit, base int64) (adj PersistedBudgetAdjustment) {
	quota := Effective{
		DailyTokenLimit: limit,
		MaxConcurrency:  DefaultMemberMaxConcurrency,
		PriorityTier:    PriorityNormal,
	}
	return AdjustQuotaForPersistedUsage(quota, Counters{DailyTokens: base})
}
