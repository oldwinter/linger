//go:build ignore

// Inspired by githubnext/pdd-kit (MIT)
// EXPECT_GOBRA_ERROR: Postcondition might not hold.

package quotamath

// RefuteOverflowAddAllowed is a refuted twin asserting that a wrapping
// int64 token estimate near MaxInt64 is permitted. Gobra must reject its
// false postcondition (proving overflow-safe denial is genuinely enforced).
/*@
ensures scope == LimitScopeNone
decreases
@*/
func RefuteOverflowAddAllowed() (scope int) {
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
	_, _, scope = CheckAndReserve(initial, quota, 100)
	return scope
}
