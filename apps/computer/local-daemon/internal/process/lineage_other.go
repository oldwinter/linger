//go:build !darwin && !linux && !windows

package process

import (
	"errors"
	"os"
	"syscall"
)

func signalOwnedGroupPlatform(pgid int, sig syscall.Signal, _ int, _ string, _ bool, _ LineageTags, _ *launchGuardState) error {
	if pgid <= 0 {
		return os.ErrProcessDone
	}
	err := syscall.Kill(-pgid, sig)
	if errors.Is(err, syscall.ESRCH) {
		return nil
	}
	return err
}

func isOwnedGroupEmptyPlatform(pgid int, _ int, _ string, _ bool, _ LineageTags, _ *launchGuardState) (bool, error) {
	if pgid <= 0 {
		return false, os.ErrProcessDone
	}
	err := syscall.Kill(-pgid, 0)
	if errors.Is(err, syscall.ESRCH) {
		return true, nil
	}
	if errors.Is(err, syscall.EPERM) {
		return false, nil
	}
	return false, err
}
