package main

import (
	"log/slog"
	"os"
	"path/filepath"

	daemonproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	daemonnative "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func setupDaemonOrphanHygiene(stateDirectory string) func() {
	daemonInstanceID := daemonproc.CurrentDaemonInstanceID()
	daemonPID := os.Getpid()
	daemonproc.SetLineageRegistryDir(stateDirectory)
	taskWorkspacesRoot := filepath.Join(stateDirectory, "task-workspaces")
	if report := daemonproc.ReapStaleOrphans(daemonInstanceID, daemonPID, taskWorkspacesRoot); report.Matched > 0 || report.Skipped > 0 {
		slog.Info("daemon.startup_orphan_reap",
			"matched", report.Matched,
			"signaled", report.Signaled,
			"killed", report.Killed,
			"skipped", report.Skipped,
			"remaining", report.Remaining,
		)
	}
	return func() {
		daemonnative.SetFastShutdown(true)
		defer daemonnative.SetFastShutdown(false)
		if report := daemonproc.ReapDaemonLineage(daemonInstanceID, daemonPID); report.Matched > 0 {
			slog.Info("daemon.shutdown_lineage_reap",
				"matched", report.Matched,
				"signaled", report.Signaled,
				"killed", report.Killed,
				"remaining", report.Remaining,
			)
		}
		if report := daemonproc.ReapStaleOrphans(daemonInstanceID, daemonPID, taskWorkspacesRoot); report.Matched > 0 {
			slog.Info("daemon.shutdown_orphan_reap",
				"matched", report.Matched,
				"signaled", report.Signaled,
				"killed", report.Killed,
				"remaining", report.Remaining,
			)
		}
	}
}

func currentDaemonMemoryPressure(d interface{ CurrentHostMemoryPressure() string }) string {
	if d == nil {
		return "normal"
	}
	return d.CurrentHostMemoryPressure()
}
