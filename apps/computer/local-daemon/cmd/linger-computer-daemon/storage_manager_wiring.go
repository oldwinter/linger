package main

import (
	"context"
	"log/slog"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	smnative "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/storagemanager"
)

func configureViewStoreInstanceOwnership(
	ctx context.Context,
	views *lingercontext.ViewStore,
	computer computerconfig.Config,
) (int64, error) {
	if views == nil {
		return 0, nil
	}
	views.SetInstanceID(computer.AssistantWorkspacesInstanceID)
	tenantIDs := make([]string, 0, len(computer.Owners))
	for _, owner := range computer.Owners {
		if trimmed := strings.TrimSpace(owner.TenantID); trimmed != "" {
			tenantIDs = append(tenantIDs, trimmed)
		}
	}
	return views.AdoptLegacyInstanceViews(ctx, lingercontext.LegacyInstanceOwner{
		RunnerID:  computer.ComputerID,
		TenantIDs: tenantIDs,
	})
}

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
		cleanConfig := filepath.Clean(configPath)
		configDir := filepath.Dir(cleanConfig)
		if shouldProtectConfigDir(configDir, homeDir) {
			protected = append(protected, configDir)
		} else {
			protected = append(protected, cleanConfig)
		}
	}
	if views != nil {
		// Legacy pre-v0.12.0 Context View adoption runs once during daemon
		// startup via configureViewStoreInstanceOwnership in main.go; keep
		// newDaemonStorageManager free of duplicate SQLite write transactions.
		views.SetInstanceID(computer.AssistantWorkspacesInstanceID)
	}
	return storagemanager.NewService(storagemanager.Dependencies{
		StateDirectory:                       computer.StateDirectory,
		ConfigPath:                           configPath,
		HomeDirectory:                        homeDir,
		ProtectedPaths:                       protected,
		InitialDefaultAssistantWorkspaceRoot: computer.DefaultAssistantWorkspaceRoot,
		InitialAssistantWorkspaceOverrides:   computer.AssistantWorkspaceOverrides,
		AssistantWorkspacesInstanceID:        computer.AssistantWorkspacesInstanceID,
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
		ActiveContextKeys: func() []string {
			if views == nil {
				return nil
			}
			return views.ActiveExecutionKeySnapshot()
		},
		SharedTaskBoundTargets: func(ctx context.Context) (map[string]int, error) {
			if views == nil {
				return nil, nil
			}
			return views.SharedTaskBoundTargets(ctx)
		},
		UnlinkSharedTaskTarget: func(ctx context.Context, removedTargetPath string) (storagemanager.UnlinkedSharedTaskLinksResult, error) {
			if views == nil {
				return storagemanager.UnlinkedSharedTaskLinksResult{}, nil
			}
			rep, err := views.UnlinkAndPruneSharedTaskLinksForTarget(ctx, removedTargetPath)
			return storagemanager.UnlinkedSharedTaskLinksResult{
				UnlinkedSymlinks: rep.UnlinkedSymlinks,
				PrunedRows:       rep.PrunedRows,
				SkippedActive:    rep.SkippedActive,
				SkippedUnsafe:    rep.SkippedUnsafe,
			}, err
		},
	})
}

// shouldProtectConfigDir returns true when configDir is a dedicated app/daemon
// directory rather than HOME itself or an ancestor of HOME (as occurs in OS
// sandbox tests or `--config $HOME/computer.json` layouts, where blocking
// configDir would block every subdirectory of HOME including ~/LingerX/Assistants).
func shouldProtectConfigDir(configDir, homeDir string) bool {
	cleanDir := filepath.Clean(strings.TrimSpace(configDir))
	if cleanDir == "" || cleanDir == string(filepath.Separator) {
		return false
	}
	cleanHome := filepath.Clean(strings.TrimSpace(homeDir))
	if cleanHome == "" {
		return true
	}
	if isAncestorOrEqual(cleanDir, cleanHome) {
		return false
	}
	realDir, errDir := filepath.EvalSymlinks(cleanDir)
	realHome, errHome := filepath.EvalSymlinks(cleanHome)
	if errDir == nil && errHome == nil && isAncestorOrEqual(filepath.Clean(realDir), filepath.Clean(realHome)) {
		return false
	}
	return true
}

func isAncestorOrEqual(parent, target string) bool {
	sep := string(filepath.Separator)
	p := filepath.Clean(parent)
	t := filepath.Clean(target)
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		p = strings.ToLower(p)
		t = strings.ToLower(t)
	}
	if p == t {
		return true
	}
	if strings.HasSuffix(p, sep) {
		return strings.HasPrefix(t, p)
	}
	return strings.HasPrefix(t, p+sep)
}
