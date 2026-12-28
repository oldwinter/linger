//go:build race

package native

import "time"

func piAbortLatencyBudget() time.Duration {
	return 1500 * time.Millisecond
}

func piUnreapedTurnAbortBudget() time.Duration {
	return 1500 * time.Millisecond
}
