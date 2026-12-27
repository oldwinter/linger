package native

import (
	"context"
	"errors"
	"fmt"
	"time"
)

// ErrUserStop distinguishes an explicit Run stop from shutdown or a scheduler yield.
// Tool cleanup must still recognize the cause as a cancellation.
var ErrUserStop = fmt.Errorf("user stopped the run: %w", context.Canceled)

// errRunBudgetExpired is the cancellation cause of an expired RunSpec.Budget.
var errRunBudgetExpired = errors.New("native run budget expired")

// defaultHumanWaitWallClockCap bounds pause-aware execution budgets so an
// orphaned human wait cannot keep a run alive forever.
var defaultHumanWaitWallClockCap = 24 * time.Hour

// pauseAwareBudgetPollInterval controls how frequently pauseAwareBudgetContext
// samples active vs. human-waiting time. Tests may lower it.
var pauseAwareBudgetPollInterval = 100 * time.Millisecond

// budgetContext bounds a run by its budget. A zero or negative budget leaves
// only the parent in charge.
func budgetContext(parent context.Context, budget time.Duration) (context.Context, context.CancelFunc) {
	if budget <= 0 {
		return context.WithCancel(parent)
	}
	return context.WithTimeoutCause(parent, budget, errRunBudgetExpired)
}

// pauseAwareBudgetContext bounds a run by active execution time rather than
// wall-clock time spent waiting on human approval/input, while still enforcing
// a hard wallCap ceiling (defaulting to 24h) so orphaned waits cannot leak.
func pauseAwareBudgetContext(
	parent context.Context,
	activeBudget, wallCap time.Duration,
	isWaiting func() bool,
) (context.Context, context.CancelFunc) {
	if activeBudget <= 0 {
		return context.WithCancel(parent)
	}
	if isWaiting == nil {
		return budgetContext(parent, activeBudget)
	}
	if wallCap <= 0 {
		wallCap = defaultHumanWaitWallClockCap
	}
	if wallCap < activeBudget {
		wallCap = activeBudget
	}
	ctx, cancel := context.WithCancelCause(parent)
	interval := pauseAwareBudgetPollInterval
	if quarter := activeBudget / 4; quarter > 0 && quarter < interval {
		interval = quarter
	}
	if interval < time.Millisecond {
		interval = time.Millisecond
	}
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		wallStart := time.Now()
		lastTick := wallStart
		var activeElapsed time.Duration
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-ticker.C:
				delta := now.Sub(lastTick)
				if delta < 0 {
					delta = 0
				}
				lastTick = now
				if !isWaiting() {
					activeElapsed += delta
				}
				if activeElapsed >= activeBudget || now.Sub(wallStart) >= wallCap {
					cancel(errRunBudgetExpired)
					return
				}
			}
		}
	}()
	return ctx, func() { cancel(context.Canceled) }
}

// interruptedStatus names how a run context ended: "timeout" when its own
// budget expired, "aborted" for any other cancellation, "" while it is live.
func interruptedStatus(runCtx context.Context) string {
	if runCtx.Err() == nil {
		return ""
	}
	if errors.Is(context.Cause(runCtx), errRunBudgetExpired) {
		return statusTimeout
	}
	return statusAborted
}
