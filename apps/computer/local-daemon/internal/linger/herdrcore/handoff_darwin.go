//go:build darwin

package herdrcore

import (
	"context"
	"errors"
	"log/slog"
	"math"
	"os"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

type darwinProcessIdentity struct {
	UID           uint32
	Comm          string
	StartTimeSec  int64
	StartTimeUsec int32
	HasStartTime  bool
}

func inspectDarwinProcess(pid int) (darwinProcessIdentity, error) {
	if pid <= 1 || pid > math.MaxInt32 {
		return darwinProcessIdentity{}, errors.New("pid out of range")
	}
	kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil {
		return darwinProcessIdentity{}, err
	}
	return darwinProcessIdentity{
		UID:           kp.Eproc.Ucred.Uid,
		Comm:          cStringFromCChars(kp.Proc.P_comm[:]),
		StartTimeSec:  kp.Proc.P_starttime.Sec,
		StartTimeUsec: kp.Proc.P_starttime.Usec,
		HasStartTime:  true,
	}, nil
}

func cStringFromCChars[T ~byte | ~int8](buf []T) string {
	out := make([]byte, 0, len(buf))
	for _, b := range buf {
		if b == 0 {
			break
		}
		out = append(out, byte(b))
	}
	return strings.TrimSpace(string(out))
}

func isHerdrCoreHolderComm(comm string) bool {
	lower := strings.ToLower(strings.TrimSpace(comm))
	if lower == "" {
		return false
	}
	return lower == "hc" || strings.Contains(lower, "herdr")
}

// handoffRetiredHoldersDarwin verifies each retired holder's positive pid_t
// bounds, current-user UID, process start time, and executable name via Darwin
// sysctl before sending SIGHUP so PID reuse or uncertain targets never receive
// a signal.
func handoffRetiredHoldersDarwin(ctx context.Context, targets []RetiredHolderTarget) (int, error) {
	return handoffRetiredHoldersWith(
		ctx,
		targets,
		os.Getpid(),
		uint32(os.Getuid()),
		inspectDarwinProcess,
		func(pid int) error {
			return syscall.Kill(pid, syscall.SIGHUP)
		},
	)
}

func handoffRetiredHoldersWith(
	ctx context.Context,
	targets []RetiredHolderTarget,
	selfPID int,
	selfUID uint32,
	inspectProc func(pid int) (darwinProcessIdentity, error),
	signalHUP func(pid int) error,
) (int, error) {
	handedOff := 0
	var firstErr error
	for _, target := range targets {
		if err := ctx.Err(); err != nil {
			return handedOff, err
		}
		if target.PID <= 1 || target.PID > math.MaxInt32 {
			slog.Warn("herdrcore.handoff_skipped_invalid_pid", "pid", target.PID)
			continue
		}
		pid := int(target.PID)
		if pid == selfPID {
			slog.Warn("herdrcore.handoff_skipped_self_pid", "pid", pid)
			continue
		}
		if !target.HasStartTime {
			slog.Warn("herdrcore.handoff_skipped_unverified", "pid", pid, "reason", "missing_continuity_fingerprint")
			continue
		}
		if target.HasUID && target.UID != selfUID {
			slog.Warn("herdrcore.handoff_skipped_uid_mismatch", "pid", pid, "got_uid", target.UID, "want_uid", selfUID)
			continue
		}
		if inspectProc == nil {
			slog.Warn("herdrcore.handoff_skipped_unverified", "pid", pid, "reason", "missing_inspector")
			continue
		}
		ident, err := inspectProc(pid)
		if err != nil {
			if errors.Is(err, syscall.ESRCH) {
				continue
			}
			slog.Warn("herdrcore.handoff_skipped_inspect_failed", "pid", pid, "error", err)
			continue
		}
		if ident.UID != selfUID {
			slog.Warn("herdrcore.handoff_skipped_uid_mismatch", "pid", pid, "got_uid", ident.UID, "want_uid", selfUID)
			continue
		}
		if !isHerdrCoreHolderComm(ident.Comm) {
			slog.Warn("herdrcore.handoff_skipped_comm_mismatch", "pid", pid, "comm", ident.Comm)
			continue
		}
		if !ident.HasStartTime || ident.StartTimeSec != target.StartTimeSec || ident.StartTimeUsec != target.StartTimeUsec {
			slog.Warn("herdrcore.handoff_skipped_starttime_mismatch", "pid", pid)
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
