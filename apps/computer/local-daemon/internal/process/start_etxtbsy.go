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
// returning ETXTBSY. Each attempt is a fresh exec.Cmd, so a failed Start
// closes its own pipes and start gate before the next build runs. build must
// not reuse a command whose Start already failed.
func StartWithETXTBSYRetry(ctx context.Context, build func() (*exec.Cmd, error)) (*exec.Cmd, error) {
	if build == nil {
		return nil, errors.New("start owned command: nil builder")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	var last error
	for attempt := 0; attempt <= etxtbsyRetries; attempt++ {
		if attempt > 0 && !waitETXTBSYBackoff(ctx, attempt-1) {
			return nil, last
		}
		if err := ctx.Err(); err != nil {
			if last != nil {
				return nil, last
			}
			return nil, err
		}
		cmd, err := build()
		if err != nil {
			return nil, err
		}
		if err = Start(cmd); err == nil || !isETXTBSY(err) {
			return cmd, err
		}
		last = err
	}
	return nil, last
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
