package main

import (
	"log/slog"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	smnative "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/storagemanager"
)

func newDaemonStorageManager(
	stateDir string,
	localDaemon *daemon.Daemon,
	toolManager *localtools.Manager,
) *storagemanager.Service {
	return storagemanager.NewService(storagemanager.Dependencies{
		StateDirectory: stateDir,
		Logger:         slog.Default(),
		ActiveOperations: func() []storagemanager.ActiveOperation {
			if localDaemon == nil {
				return nil
			}
			raw := localDaemon.ActiveOperationsSnapshot()
			out := make([]storagemanager.ActiveOperation, 0, len(raw))
			for _, op := range raw {
				out = append(out, storagemanager.ActiveOperation{
					OperationID:         op.OperationID,
					AgentID:             op.AgentID,
					RuntimeType:         op.RuntimeType,
					ExecutionContextKey: op.ExecutionContextKey,
					ContextViewRef:      op.ContextViewRef,
				})
			}
			return out
		},
		LiveResidents: func() []storagemanager.LiveResident {
			snaps := smnative.LiveResidentSnapshots()
			out := make([]storagemanager.LiveResident, 0, len(snaps))
			for _, snap := range snaps {
				out = append(out, storagemanager.LiveResident{
					Provider:    snap.Provider,
					AgentID:     snap.AgentID,
					ContextKey:  snap.ContextKey,
					RuntimeHome: snap.RuntimeHome,
				})
			}
			return out
		},
		ActiveToolDirs: func() []string {
			if toolManager == nil {
				return nil
			}
			return toolManager.ActiveTransientDirsSnapshot()
		},
		ClaimToolDirForCleanup: func(dir string) (func(), bool) {
			if toolManager == nil {
				return func() {}, true
			}
			return toolManager.TryClaimTransientDirForCleanup(dir)
		},
	})
}
