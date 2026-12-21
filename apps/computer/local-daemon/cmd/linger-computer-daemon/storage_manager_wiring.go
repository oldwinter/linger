package main

import (
	"log/slog"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	smnative "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/storagemanager"
)

func newDaemonStorageManager(
	stateDir string,
	localDaemon *daemon.Daemon,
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
	})
}
