//go:build !windows

package process

import (
	"os"
	"os/exec"
	"syscall"

	"golang.org/x/sys/unix"
)

type platformResource struct{ group int }

func preparePlatform(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = new(syscall.SysProcAttr)
	}
	// A session leader (Setsid) already becomes its own process group leader;
	// setting both Setsid and Setpgid returns EINVAL on Unix.
	if !cmd.SysProcAttr.Setsid {
		cmd.SysProcAttr.Setpgid = true
	}
}
func (*platformResource) create(*exec.Cmd, runOptions) error { return nil }
func (r *platformResource) attach(cmd *exec.Cmd) error       { r.group = cmd.Process.Pid; return nil }
func (r *platformResource) processGroupID() int              { return r.group }
func (r *platformResource) signal(sig syscall.Signal, rootPID int, rootStartToken string, tracked bool, tags LineageTags, guard *launchGuardState) error {
	if r.group <= 0 {
		return os.ErrProcessDone
	}
	return signalOwnedGroupPlatform(r.group, sig, rootPID, rootStartToken, tracked, tags, guard)
}
func (r *platformResource) empty(rootPID int, rootStartToken string, tracked bool, tags LineageTags, guard *launchGuardState) (bool, error) {
	if r.group <= 0 {
		return false, os.ErrProcessDone
	}
	return isOwnedGroupEmptyPlatform(r.group, rootPID, rootStartToken, tracked, tags, guard)
}
func (*platformResource) close() {}

// HideWindow is a no-op on non-Windows platforms.
func HideWindow(*exec.Cmd) {}
func ExitSignal(state *os.ProcessState) string {
	if state == nil {
		return ""
	}
	if status, ok := state.Sys().(syscall.WaitStatus); ok && status.Signaled() {
		return unix.SignalName(status.Signal())
	}
	return ""
}
