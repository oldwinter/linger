//go:build darwin

package herdrcore

import (
	"context"
	"errors"
	"os"
	"syscall"
)

// handoffRetiredHoldersDarwin sends a graceful SIGHUP handoff signal to
// retired SSH holder processes owned by the current user so their live
// terminals detach from the retired Background holder and reattach cleanly
// under the Aqua holder.
func handoffRetiredHoldersDarwin(ctx context.Context, pids []uint32) (int, error) {
	return handoffRetiredHoldersWith(ctx, pids, os.Getpid(), func(pid int) error {
		return syscall.Kill(pid, syscall.SIGHUP)
	})
}

func handoffRetiredHoldersWith(
	ctx context.Context,
	pids []uint32,
	selfPID int,
	signalHUP func(pid int) error,
) (int, error) {
	handedOff := 0
	var firstErr error
	for _, rawPID := range pids {
		if err := ctx.Err(); err != nil {
			return handedOff, err
		}
		pid := int(rawPID)
		if pid <= 1 || pid == selfPID {
			continue
		}
		if err := signalHUP(pid); err != nil {
			if errors.Is(err, syscall.ESRCH) {
				// Holder already exited cleanly during restart.
				continue
			}
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		handedOff++
	}
	return handedOff, firstErr
}
