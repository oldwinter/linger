package lingercontext

import (
	"errors"
	"fmt"
	"log/slog"
	"os"
	"time"
)

var windowsReplaceRetryDelays = []time.Duration{
	20 * time.Millisecond,
	40 * time.Millisecond,
	80 * time.Millisecond,
	120 * time.Millisecond,
	200 * time.Millisecond,
}

type projectionReplaceOps struct {
	stat        func(name string) (os.FileInfo, error)
	chmod       func(name string, mode os.FileMode) error
	rename      func(source, target string) error
	isRetryable func(error) bool
	delays      []time.Duration
	sleep       func(time.Duration)
}

func retryProjectionFileOp(
	opName, target string,
	isRetryable func(error) bool,
	delays []time.Duration,
	sleep func(time.Duration),
	fn func() error,
) error {
	var err error
	for attempt := 0; ; attempt++ {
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
		if sleep != nil {
			sleep(delays[attempt])
		}
	}
}

func replaceProjectionFileWithRetry(source, target string, ops projectionReplaceOps) error {
	var previous os.FileInfo
	err := retryProjectionFileOp("stat", target, ops.isRetryable, ops.delays, ops.sleep, func() error {
		var statErr error
		previous, statErr = ops.stat(target)
		return statErr
	})
	if errors.Is(err, os.ErrNotExist) {
		return retryProjectionFileOp("rename", target, ops.isRetryable, ops.delays, ops.sleep, func() error {
			return ops.rename(source, target)
		})
	}
	if err != nil {
		return err
	}
	if err := retryProjectionFileOp("chmod", target, ops.isRetryable, ops.delays, ops.sleep, func() error {
		return ops.chmod(target, 0o600)
	}); err != nil {
		return err
	}
	if err := retryProjectionFileOp("rename", target, ops.isRetryable, ops.delays, ops.sleep, func() error {
		return ops.rename(source, target)
	}); err != nil {
		_ = ops.chmod(target, previous.Mode())
		return err
	}
	return nil
}
