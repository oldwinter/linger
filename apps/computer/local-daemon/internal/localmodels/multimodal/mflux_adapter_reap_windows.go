//go:build windows

package multimodal

import (
	"io"
	"os/exec"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

type managedCommandTracker struct{}

type procPipeReapOps struct{}

func (procPipeReapOps) active() bool {
	return false
}

func (procPipeReapOps) hasPipeSentinel() bool {
	return false
}

func startManagedCommand(
	cmd *exec.Cmd,
	_ io.Writer,
	prepHook func(*exec.Cmd, *managedCommandTracker),
	startFn func(*exec.Cmd) error,
) error {
	if startFn == nil {
		startFn = process.Start
	}
	if prepHook != nil {
		prepHook(cmd, nil)
	}
	return startFn(cmd)
}

func signalManagedCommandGroup(_ *exec.Cmd, _ syscall.Signal) {}

func waitManagedCommand(cmd *exec.Cmd) error {
	return process.Wait(cmd)
}

func lookupManagedTrackerOverrides(_ *exec.Cmd) managedTrackerHookOverrides {
	return managedTrackerHookOverrides{}
}

func snapshotManagedTrackerPipeOps(_ *exec.Cmd, _ func() time.Time) procPipeReapOps {
	return procPipeReapOps{}
}

func reapManagedCommandPlatform(_ *exec.Cmd, _ time.Time, _ func() time.Time) procPipeReapReport {
	return procPipeReapReport{status: managedReapClean}
}

func retryProcPipeReapOps(ops procPipeReapOps, _ time.Time) procPipeReapReport {
	return procPipeReapReport{status: managedReapClean, ops: ops}
}

func drainAndDetachManagedCommandTracker(_ *exec.Cmd, _ time.Duration, _ time.Time, _ func() time.Time) bool {
	return false
}
