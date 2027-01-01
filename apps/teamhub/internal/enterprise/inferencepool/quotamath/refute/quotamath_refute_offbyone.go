//go:build ignore

// Inspired by githubnext/pdd-kit (MIT)
// EXPECT_GOBRA_ERROR: Postcondition might not hold.

package quotamath

// RefuteOffByOneTokenAllowed is a refuted twin asserting that exceeding
// DailyTokenLimit by 1 token is still allowed.
/*@
requires used >= 0 && used <= MaxInt64 && limit > 0 && limit <= MaxInt64 && used < limit && limit - used < MaxInt64
ensures !exceeded
decreases
@*/
func RefuteOffByOneTokenAllowed(used, limit int64) (exceeded bool) {
	return ExceedsTokenLimit(used, (limit-used)+1, limit)
}
