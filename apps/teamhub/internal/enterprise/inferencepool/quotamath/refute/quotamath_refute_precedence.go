//go:build ignore

// Inspired by githubnext/pdd-kit (MIT)
// EXPECT_GOBRA_ERROR: Postcondition might not hold.

package quotamath

// RefuteRoleBeatsAccount is a refuted twin asserting that role overrides
// account when both define distinct DailyRequestLimit values.
/*@
requires acctReq > 0 && acctReq <= MaxInt64 && roleReq > 0 && roleReq <= MaxInt64 && acctReq != roleReq
ensures res.DailyRequestLimit == roleReq
decreases
@*/
func RefuteRoleBeatsAccount(roleReq, acctReq int64) (res Effective) {
	role := Rule{HasDailyRequestLimit: true, DailyRequestLimit: roleReq}
	acct := Rule{HasDailyRequestLimit: true, DailyRequestLimit: acctReq}
	return ResolveEffective(Rule{}, true, role, true, acct)
}
