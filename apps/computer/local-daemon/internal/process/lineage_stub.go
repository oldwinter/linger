//go:build !linux && !darwin

package process

import "time"

// Windows child containment relies on kernel Job Objects with
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (see job_windows.go). Cross-PGID POSIX
// lineage reaping is a safe no-op on Windows.

func setLineageRegistryDirPlatform(string) {}

func trackLineageProcessPlatform(int, string, LineageTags) {}

func snapshotLineageDescendantsPlatform(int, string, LineageTags) {}

func snapshotLaunchDescendantsPlatform(int, int, string, bool, LineageTags) {}

func registerLaunchWatcherPlatform(*ownership, int, int, string, LineageTags) {}

func unregisterLaunchWatcherPlatform(*ownership) {}

func invalidateLaunchPGIDPlatform(int, string, LineageTags) {}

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

func reapOperationLineageBoundedPlatform(string, time.Duration) ReapReport {
	return ReapReport{}
}

func reapDaemonLineagePlatform(string, int, ...LineageScope) ReapReport {
	return ReapReport{}
}

func reapStaleOrphansPlatform(string, int, string, ...LineageScope) ReapReport {
	return ReapReport{}
}
