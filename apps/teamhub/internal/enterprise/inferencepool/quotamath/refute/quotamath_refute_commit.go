//go:build ignore

// Inspired by githubnext/pdd-kit (MIT)
// EXPECT_GOBRA_ERROR: Postcondition might not hold.

package quotamath

// RefuteCommitNegativeDrift is a refuted twin asserting that reconciling a
// smaller actual token count than reserved can make the counter negative.
/*@
requires current >= 0 && current <= MaxInt64
requires reserved <= MaxInt64 && actual <= MaxInt64
ensures next < 0
decreases
@*/
func RefuteCommitNegativeDrift(current, reserved, actual int64) (next int64) {
	return CommitTokenCounter(current, reserved, actual)
}
