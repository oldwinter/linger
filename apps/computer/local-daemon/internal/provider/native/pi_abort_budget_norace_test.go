//go:build !race

package native

import "time"

func piAbortLatencyBudget() time.Duration {
	return 600 * time.Millisecond
}

func piUnreapedTurnAbortBudget() time.Duration {
	return 500 * time.Millisecond
}
