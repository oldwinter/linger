package main

import (
	"log/slog"
	"os"
	"path/filepath"
	"strings"

	daemonproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	daemonnative "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func setupDaemonOrphanHygiene(stateDirectory string) func() {
	if strings.TrimSpace(stateDirectory) != "" {
		_ = sandbox.ConfigureWindowsACLJournalDir(filepath.Join(stateDirectory, "sandbox-acl-journal"))
	}
	if err := sandbox.RecoverStaleWindowsACLLeases(); err != nil {
		slog.Warn("daemon.startup_windows_acl_recovery_failed", "error", err)
	}
	daemonInstanceID := daemonproc.CurrentDaemonInstanceID()
	daemonPID := os.Getpid()
	daemonproc.SetLineageRegistryDir(stateDirectory)
	taskWorkspacesRoot := filepath.Join(stateDirectory, "task-workspaces")
	if report := daemonproc.ReapStaleOrphans(daemonInstanceID, daemonPID, taskWorkspacesRoot, daemonReapScopes()...); report.Matched > 0 || report.Skipped > 0 {
		slog.Info("daemon.startup_orphan_reap",
			"matched", report.Matched,
			"signaled", report.Signaled,
			"killed", report.Killed,
			"skipped", report.Skipped,
			"remaining", report.Remaining,
		)
	}
	return func() {
		releaseFastShutdown := daemonnative.AcquireFastShutdown()
		defer releaseFastShutdown()
		if report := daemonproc.ReapDaemonLineage(daemonInstanceID, daemonPID, daemonReapScopes()...); report.Matched > 0 {
			slog.Info("daemon.shutdown_lineage_reap",
				"matched", report.Matched,
				"signaled", report.Signaled,
				"killed", report.Killed,
				"remaining", report.Remaining,
			)
		}
		if report := daemonproc.ReapStaleOrphans(daemonInstanceID, daemonPID, taskWorkspacesRoot, daemonReapScopes()...); report.Matched > 0 {
			slog.Info("daemon.shutdown_orphan_reap",
				"matched", report.Matched,
				"signaled", report.Signaled,
				"killed", report.Killed,
				"remaining", report.Remaining,
			)
		}
	}
}

// A gateway fixture owns a private state directory and registry. Never reap
// another daemon's orphan just because both daemons run under the same UID.
// Take a fresh snapshot at both startup and shutdown. An empty registry is
// an empty scope. Production builds have no runtime switch for this.
func daemonReapScopes() []daemonproc.LineageScope {
	if !restrictToFixtureRegistry {
		return nil
	}
	entries := daemonproc.SnapshotTrackedLineageEntries()
	return []daemonproc.LineageScope{func(candidate int, birth string) bool {
		for _, entry := range entries {
			if entry.PID == candidate && entry.StartToken == birth && birth != "" {
				return true
			}
		}
		return false
	}}
}

func currentDaemonMemoryPressure(d interface{ CurrentHostMemoryPressure() string }) string {
	if d == nil {
		return "normal"
	}
	return d.CurrentHostMemoryPressure()
}
