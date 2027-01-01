package process

import (
	"context"
	"os"
	"os/exec"
	"time"
)

// startPreparedProcess starts cmd, retrying only Unix ETXTBSY. Each attempt
// rebuilds the platform start gate because a failed Start has already closed
// the pipe ends that gate installed. The caller's command pointer is unchanged
// on failure. On a successful retry the live child is copied back into it.
func startPreparedProcess(ctx context.Context, cmd *exec.Cmd, tracked bool) (*startGate, error) {
	gate := prepareStartGatePlatform(cmd, tracked)
	err := cmd.Start()
	gate.afterStart(cmd, err)
	if err == nil || !isETXTBSY(err) || cmd == nil {
		return gate, err
	}
	for attempt := 0; attempt < etxtbsyRetries; attempt++ {
		if !waitETXTBSYBackoff(ctx, attempt) {
			return gate, err
		}
		next := cloneExecCmd(cmd)
		nextGate := prepareStartGatePlatform(next, tracked)
		nextErr := next.Start()
		nextGate.afterStart(next, nextErr)
		if nextErr != nil {
			nextGate.abort()
			err = nextErr
			if !isETXTBSY(nextErr) {
				return gate, err
			}
			continue
		}
		gate.abort()
		adoptStartedCmd(cmd, next)
		return nextGate, nil
	}
	return gate, err
}

func waitETXTBSYBackoff(ctx context.Context, attempt int) bool {
	timer := time.NewTimer(etxtbsyBackoff(attempt))
	defer timer.Stop()
	if ctx == nil || ctx.Done() == nil {
		<-timer.C
		return true
	}
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

// adoptStartedCmd moves a successfully started clone into the command the
// caller still holds. The launch map stays keyed by the caller's pointer.
func adoptStartedCmd(dst, src *exec.Cmd) {
	if dst == nil || src == nil || dst == src {
		return
	}
	*dst = *src
}

// etxtbsyRetries bounds how many times Start rebuilds a failed exec.Cmd after
// Unix returns ETXTBSY. The window is a sibling fork that briefly inherits a
// writer's O_CLOEXEC descriptor before its own execve closes it
// (golang/go#22315). os/exec refuses a second Start on the same command, and
// a failed Start has already closed the pipe ends it created, so each attempt
// is a new command with the same caller-visible launch fields.
const etxtbsyRetries = 8

func etxtbsyBackoff(attempt int) time.Duration {
	delay := time.Millisecond << attempt
	if delay > 50*time.Millisecond {
		return 50 * time.Millisecond
	}
	return delay
}

// cloneExecCmd copies the caller-visible launch fields onto a new command.
// Process, pipe ends, and the one-shot start flag stay zero so a retry cannot
// leak the previous attempt's descriptors.

func cloneExecCmd(cmd *exec.Cmd) *exec.Cmd {
	if cmd == nil {
		return nil
	}
	return &exec.Cmd{
		Path:        cmd.Path,
		Args:        append([]string(nil), cmd.Args...),
		Env:         append([]string(nil), cmd.Env...),
		Dir:         cmd.Dir,
		Stdin:       cmd.Stdin,
		Stdout:      cmd.Stdout,
		Stderr:      cmd.Stderr,
		ExtraFiles:  append([]*os.File(nil), cmd.ExtraFiles...),
		SysProcAttr: cloneSysProcAttr(cmd.SysProcAttr),
		Cancel:      cmd.Cancel,
		WaitDelay:   cmd.WaitDelay,
	}
}
