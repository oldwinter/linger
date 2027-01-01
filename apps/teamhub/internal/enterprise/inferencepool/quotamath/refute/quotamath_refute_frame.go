//go:build ignore

// Inspired by githubnext/pdd-kit (MIT)
// EXPECT_GOBRA_ERROR: Postcondition might not hold.

package quotamath

// RefuteDeniedMutatesCounter is a refuted twin asserting that a denied
// CheckAndReserve still increments DailyRequests.
/*@
requires initial.DailyRequests >= 1 && initial.DailyRequests <= MaxInt64
requires initial.MonthlyRequests >= 0 && initial.MonthlyRequests <= MaxInt64
requires initial.DailyTokens >= 0 && initial.DailyTokens <= MaxInt64
requires initial.MonthlyTokens >= 0 && initial.MonthlyTokens <= MaxInt64
ensures next.DailyRequests > initial.DailyRequests
decreases
@*/
func RefuteDeniedMutatesCounter(initial Counters) (next Counters) {
	quota := Effective{
		DailyRequestLimit: initial.DailyRequests,
		MaxConcurrency:    DefaultMemberMaxConcurrency,
		PriorityTier:      PriorityNormal,
	}
	next, _, _ = CheckAndReserve(initial, quota, 0)
	return next
}
