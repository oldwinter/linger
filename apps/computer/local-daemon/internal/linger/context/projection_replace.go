package lingercontext

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"time"
)

var defaultRollbackRetryDelays = []time.Duration{
	20 * time.Millisecond,
	40 * time.Millisecond,
	80 * time.Millisecond,
}

const defaultRollbackMaxTotalWait = 140 * time.Millisecond

type projectionReplaceOps struct {
	stat           func(name string) (os.FileInfo, error)
	chmod          func(name string, mode os.FileMode) error
	rename         func(source, target string) error
	isRetryable    func(error) bool
	delays         []time.Duration
	maxTotalWait   time.Duration
	rollbackDelays []time.Duration
	sleep          func(context.Context, time.Duration) error
}

type temporaryRemoveOps struct {
	remove       func(name string) error
	isRetryable  func(error) bool
	delays       []time.Duration
	maxTotalWait time.Duration
	sleep        func(context.Context, time.Duration) error
}

type retryBudget struct {
	limited   bool
	remaining time.Duration
}

func newRetryBudget(maxTotalWait time.Duration) *retryBudget {
	if maxTotalWait <= 0 {
		return &retryBudget{}
	}
	return &retryBudget{limited: true, remaining: maxTotalWait}
}

func (b *retryBudget) take(d time.Duration) (time.Duration, bool) {
	if b == nil || !b.limited {
		return d, true
	}
	if b.remaining <= 0 {
		return 0, false
	}
	if d > b.remaining {
		d = b.remaining
	}
	b.remaining -= d
	return d, true
}

func sleepWithContext(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func retryProjectionFileOp(
	ctx context.Context,
	opName, target string,
	isRetryable func(error) bool,
	delays []time.Duration,
	budget *retryBudget,
	sleep func(context.Context, time.Duration) error,
	fn func() error,
) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if sleep == nil {
		sleep = sleepWithContext
	}
	var err error
	for attempt := 0; ; attempt++ {
		if ctxErr := ctx.Err(); ctxErr != nil {
			if err != nil {
				return fmt.Errorf("replace projection file %q (%s cancelled after %d attempts): %w", target, opName, attempt, errors.Join(ctxErr, err))
			}
			return fmt.Errorf("replace projection file %q (%s cancelled): %w", target, opName, ctxErr)
		}
		err = fn()
		if err == nil {
			if attempt > 0 {
				slog.Warn("linger.context.projection_replace_retried",
					"op", opName,
					"target", target,
					"attempts", attempt+1,
				)
			}
			return nil
		}
		if isRetryable == nil || !isRetryable(err) {
			return err
		}
		if attempt >= len(delays) {
			return fmt.Errorf("replace projection file %q (%s failed after %d attempts): %w", target, opName, attempt+1, err)
		}
		wait, ok := budget.take(delays[attempt])
		if !ok {
			return fmt.Errorf("replace projection file %q (%s retry budget exhausted after %d attempts): %w", target, opName, attempt+1, err)
		}
		if sleepErr := sleep(ctx, wait); sleepErr != nil {
			return fmt.Errorf("replace projection file %q (%s cancelled after %d attempts): %w", target, opName, attempt+1, errors.Join(sleepErr, err))
		}
	}
}

func replaceProjectionFile(ctx context.Context, root *os.Root, source, target string) error {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return err
		}
	}
	ops, hasRetry := platformProjectionReplaceOps(root)
	if !hasRetry {
		return root.Rename(source, target)
	}
	return replaceProjectionFileWithRetry(ctx, source, target, ops)
}

func replaceProjectionFileWithRetry(ctx context.Context, source, target string, ops projectionReplaceOps) error {
	if ctx == nil {
		ctx = context.Background()
	}
	budget := newRetryBudget(ops.maxTotalWait)
	var previous os.FileInfo
	err := retryProjectionFileOp(ctx, "stat", target, ops.isRetryable, ops.delays, budget, ops.sleep, func() error {
		var statErr error
		previous, statErr = ops.stat(target)
		return statErr
	})
	if errors.Is(err, os.ErrNotExist) {
		return retryProjectionFileOp(ctx, "rename", target, ops.isRetryable, ops.delays, budget, ops.sleep, func() error {
			return ops.rename(source, target)
		})
	}
	if err != nil {
		return err
	}
	if err := retryProjectionFileOp(ctx, "chmod", target, ops.isRetryable, ops.delays, budget, ops.sleep, func() error {
		return ops.chmod(target, 0o600)
	}); err != nil {
		return err
	}
	if err := retryProjectionFileOp(ctx, "rename", target, ops.isRetryable, ops.delays, budget, ops.sleep, func() error {
		return ops.rename(source, target)
	}); err != nil {
		rollbackDelays := ops.rollbackDelays
		if rollbackDelays == nil {
			rollbackDelays = defaultRollbackRetryDelays
		}
		rollbackBudget := newRetryBudget(defaultRollbackMaxTotalWait)
		rollbackCtx := context.WithoutCancel(ctx)
		if rollbackErr := retryProjectionFileOp(rollbackCtx, "rollback_chmod", target, ops.isRetryable, rollbackDelays, rollbackBudget, ops.sleep, func() error {
			return ops.chmod(target, previous.Mode())
		}); rollbackErr != nil {
			slog.Warn("linger.context.projection_replace_rollback_failed",
				"target", target,
				"mode", fmt.Sprintf("%04o", previous.Mode().Perm()),
				"error", rollbackErr,
			)
			return errors.Join(err, fmt.Errorf("restore projection file %q mode %04o: %w", target, previous.Mode().Perm(), rollbackErr))
		}
		return err
	}
	return nil
}

func removeTemporaryFileWithRetry(ctx context.Context, target string, ops temporaryRemoveOps) error {
	if ctx == nil {
		ctx = context.Background()
	}
	budget := newRetryBudget(ops.maxTotalWait)
	return retryProjectionFileOp(ctx, "remove_temp", target, ops.isRetryable, ops.delays, budget, ops.sleep, func() error {
		err := ops.remove(target)
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	})
}
