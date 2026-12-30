//go:build ignore

// Inspired by githubnext/pdd-kit (MIT)
// EXPECT_GOBRA_ERROR: Postcondition might not hold.

package quotamath

// RefuteZeroConcurrency is a refuted twin asserting that ResolveEffective can
// return MaxConcurrency == 0 when every policy layer configures 0.
/*@
ensures res.MaxConcurrency == 0
decreases
@*/
func RefuteZeroConcurrency() (res Effective) {
	zero := Rule{HasMaxConcurrency: true, MaxConcurrency: 0}
	return ResolveEffective(zero, true, zero, true, zero)
}
