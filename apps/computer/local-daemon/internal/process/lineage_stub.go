//go:build !linux && !darwin

package process

import "time"

// Windows child containment relies on kernel Job Objects with
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (see job_windows.go). Cross-PGID POSIX
// lineage reaping is a safe no-op on Windows.

func setLineageRegistryDirPlatform(string) {}

func trackLineageProcessPlatform(int, string, LineageTags) {}

func snapshotLineageDescendantsPlatform(int, string, LineageTags) {}

func snapshotLaunchDescendantsPlatform(int, int, string, bool, LineageTags, *launchGuardState) {}

func registerLaunchWatcherPlatform(*ownership, int, int, string, LineageTags, *launchGuardState) {}

func unregisterLaunchWatcherPlatform(*ownership) {}

func syncLaunchWatcherBarrierPlatform(*ownership) {}

func syncLaunchWatcherBarrierBoundedPlatform(*ownership, time.Duration) bool {
	return true
}

func evictLaunchWatcherCachePlatform(string, int) {}

func hasLiveLaunchLineageTargetsPlatform(*ownership) bool {
	return false
}

func invalidateLaunchGuardPlatform(*launchGuardState) {}

func retireLaunchGuardPlatform(*launchGuardState) {}

func pruneDeadLaunchEntriesPlatform(string) {}

func reapLaunchLineagePlatform(*ownership) ReapReport {
	return ReapReport{}
}

func reapLaunchLineageBoundedPlatform(*ownership, time.Duration) ReapReport {
	return ReapReport{}
}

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

func lookupOwnedRootStartTokenPlatform(int) string {
	return ""
}

func pruneDeadLineageEntriesPlatform([]TrackedLineageEntry) {}

func reapOperationLineagePlatform(string, string) ReapReport {
	return ReapReport{}
}

func reapDaemonLineagePlatform(string, int, ...LineageScope) ReapReport {
	return ReapReport{}
}

func reapStaleOrphansPlatform(string, int, string, ...LineageScope) ReapReport {
	return ReapReport{}
}
