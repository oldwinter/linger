//go:build !darwin && !linux && !windows

package process

func reapOperationLineagePlatform(string) ReapReport {
	return ReapReport{}
}

func reapDaemonLineagePlatform(string, int) ReapReport {
	return ReapReport{}
}

func reapStaleOrphansPlatform(string, int, string) ReapReport {
	return ReapReport{}
}
