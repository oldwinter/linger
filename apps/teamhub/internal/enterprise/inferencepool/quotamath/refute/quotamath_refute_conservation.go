//go:build ignore

// Inspired by githubnext/pdd-kit (MIT)
// EXPECT_GOBRA_ERROR: Postcondition might not hold.

package quotamath

// RefuteReleaseLeaksRequest is a refuted twin asserting that releasing an
// accepted reservation still leaves DailyRequests higher than initial.
/*@
requires initial.DailyRequests >= 0 && initial.DailyRequests < MaxInt64
requires initial.MonthlyRequests >= 0 && initial.MonthlyRequests < MaxInt64
requires initial.DailyTokens >= 0 && initial.DailyTokens <= MaxInt64
requires initial.MonthlyTokens >= 0 && initial.MonthlyTokens <= MaxInt64
requires est >= 0 && est <= MaxInt64 - initial.DailyTokens && est <= MaxInt64 - initial.MonthlyTokens
ensures after.DailyRequests > initial.DailyRequests
decreases
@*/
func RefuteReleaseLeaksRequest(initial Counters, est int64) (after Counters) {
	unlimited := Effective{MaxConcurrency: DefaultMemberMaxConcurrency, PriorityTier: PriorityNormal}
	next, reserved, _ := CheckAndReserve(initial, unlimited, est)
	return ReleaseCounters(next, true, true, reserved)
}
