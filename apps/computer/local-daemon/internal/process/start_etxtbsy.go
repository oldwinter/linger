package process

import (
	"context"
	"errors"
	"os/exec"
	"time"
)

// etxtbsyRetries bounds how many fresh commands StartWithETXTBSYRetry builds
// after Unix returns ETXTBSY. The window is a sibling fork that briefly
// inherits a writer's O_CLOEXEC descriptor before its own execve closes it
// (golang/go#22315).
const etxtbsyRetries = 8

func etxtbsyBackoff(attempt int) time.Duration {
	delay := time.Millisecond << attempt
	if delay > 50*time.Millisecond {
		return 50 * time.Millisecond
	}
	return delay
}

// StartWithETXTBSYRetry starts a new command from build until Unix stops
// returning ETXTBSY. Each attempt is a fresh exec.Cmd, so a failed start
// closes its own pipes and start gate before the next build runs. build must
// not reuse a command whose start already failed. A failed attempt never
// returns that command.
func StartWithETXTBSYRetry(ctx context.Context, build func() (*exec.Cmd, error)) (*exec.Cmd, error) {
	if build == nil {
		return nil, errors.New("start owned command: nil builder")
	}
	startCtx := ctx
	if startCtx == nil {
		startCtx = context.Background()
	}
	var last error
	for attempt := 0; attempt <= etxtbsyRetries; attempt++ {
		if attempt > 0 && !waitETXTBSYBackoff(startCtx, attempt-1) {
			return nil, joinETXTBSYCancel(startCtx, last)
		}
		if err := startCtx.Err(); err != nil {
			return nil, joinETXTBSYCancel(startCtx, last)
		}
		cmd, err := build()
		if err != nil {
			return nil, err
		}
		if cmd == nil {
			return nil, errors.New("start owned command: nil command")
		}
		err = start(startCtx, cmd, runOptions{})
		if err == nil {
			return cmd, nil
		}
		if !isETXTBSY(err) {
			return nil, err
		}
		last = err
	}
	return nil, last
}

func joinETXTBSYCancel(ctx context.Context, last error) error {
	if ctx == nil || ctx.Err() == nil {
		return last
	}
	if last == nil {
		return ctx.Err()
	}
	return errors.Join(ctx.Err(), last)
}

func waitETXTBSYBackoff(ctx context.Context, attempt int) bool {
	timer := time.NewTimer(etxtbsyBackoff(attempt))
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}
