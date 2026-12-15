//go:build !darwin && !linux && !windows

package process

func setLineageRegistryDirPlatform(string) {}

func trackLineageProcessPlatform(int, LineageTags) {}

func snapshotLineageDescendantsPlatform(int, LineageTags) {}

func snapshotOperationLineagePlatform(string) {}

func snapshotTrackedLineageEntriesPlatform() []TrackedLineageEntry {
	return nil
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
