package main

import (
	"context"
	"log/slog"
	"path/filepath"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	smnative "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/storagemanager"
)

func newDaemonStorageManager(
	computer computerconfig.Config,
	configPath string,
	homeDir string,
	views *lingercontext.ViewStore,
	getDaemon func() *daemon.Daemon,
	getToolManager func() *localtools.Manager,
) *storagemanager.Service {
	protected := []string{computer.StateDirectory}
	if configPath != "" {
		protected = append(protected, filepath.Dir(configPath))
	}
	return storagemanager.NewService(storagemanager.Dependencies{
		StateDirectory:                       computer.StateDirectory,
		ConfigPath:                           configPath,
		HomeDirectory:                        homeDir,
		ProtectedPaths:                       protected,
		InitialDefaultAssistantWorkspaceRoot: computer.DefaultAssistantWorkspaceRoot,
		InitialAssistantWorkspaceOverrides:   computer.AssistantWorkspaceOverrides,
		Logger:                               slog.Default(),
		AgentContexts: func(ctx context.Context) ([]storagemanager.AgentContextSnapshot, error) {
			if views == nil {
				return nil, nil
			}
			raw, err := views.AgentContextSnapshots(ctx)
			if err != nil {
				return nil, err
			}
			out := make([]storagemanager.AgentContextSnapshot, 0, len(raw))
			for _, item := range raw {
				out = append(out, storagemanager.AgentContextSnapshot{
					ExecutionContextKey:  item.ExecutionContextKey,
					AgentID:              item.AgentID,
					WorkspacePath:        item.WorkspacePath,
					VisibleWorkspacePath: item.VisibleWorkspacePath,
				})
			}
			return out, nil
		},
		ActiveOperations: func() []storagemanager.ActiveOperation {
			localDaemon := getDaemon()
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
					Parked:      snap.Parked,
				})
			}
			return out
		},
		AcquireAgentMigrationLock: func(agentID string) (func(), bool) {
			localDaemon := getDaemon()
			if localDaemon == nil {
				return func() {}, true
			}
			return localDaemon.TryAcquireAgentMigrationLock(agentID)
		},
		ActiveToolDirs: func() []string {
			toolManager := getToolManager()
			if toolManager == nil {
				return nil
			}
			return toolManager.ActiveTransientDirsSnapshot()
		},
		ClaimToolDirForCleanup: func(dir string) (func(), bool) {
			toolManager := getToolManager()
			if toolManager == nil {
				return func() {}, true
			}
			return toolManager.TryClaimTransientDirForCleanup(dir)
		},
	})
}
