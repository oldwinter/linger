//go:build !darwin && !linux && !windows

package process

import (
	"errors"
	"os"
	"syscall"
)

func setLineageRegistryDirPlatform(string) {}

func trackLineageProcessPlatform(int, string, LineageTags) {}

func snapshotLineageDescendantsPlatform(int, string, LineageTags) {}

func snapshotOperationLineagePlatform(string) {}

func snapshotTrackedLineageEntriesPlatform() []TrackedLineageEntry {
	return nil
}

func snapshotTrackedLineageWithPlatform(fn trackedLineageVisitor) {
	if fn != nil {
		fn(nil)
	}
}

func lookupProcessStartTokenPlatform(int) string {
	return ""
}

func pruneDeadLineageEntriesPlatform([]TrackedLineageEntry) {}

func reapOperationLineagePlatform(string, string) ReapReport {
	return ReapReport{}
}

func reapDaemonLineagePlatform(string, int) ReapReport {
	return ReapReport{}
}

func reapStaleOrphansPlatform(string, int, string) ReapReport {
	return ReapReport{}
}

func signalOwnedGroupPlatform(pgid int, sig syscall.Signal, _ int, _ string, _ bool, _ LineageTags) error {
	if pgid <= 0 {
		return os.ErrProcessDone
	}
	err := syscall.Kill(-pgid, sig)
	if errors.Is(err, syscall.ESRCH) {
		return nil
	}
	return err
}

func isOwnedGroupEmptyPlatform(pgid int, _ int, _ string, _ bool, _ LineageTags) (bool, error) {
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
