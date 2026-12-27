package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	smnative "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/storagemanager"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

const (
	dropInboxQueueDirName       = "drop-inbox-queue"
	dropInboxQueueSchemaVersion = 1
)

type dropInboxQueuedTrigger struct {
	SchemaVersion  int                               `json:"schema_version"`
	TriggerID      string                            `json:"trigger_id"`
	InstanceID     string                            `json:"instance_id,omitempty"`
	AgentID        string                            `json:"agent_id"`
	WorkspaceDir   string                            `json:"workspace_dir"`
	InboxDir       string                            `json:"inbox_dir"`
	OutboxDir      string                            `json:"outbox_dir"`
	PolicyGuard    storagemanager.DropPolicyGuard    `json:"policy_guard"`
	Rules          storagemanager.DropRules          `json:"rules"`
	Files          []storagemanager.DroppedFileItem  `json:"files"`
	RejectedFiles  []storagemanager.RejectedDropFile `json:"rejected_files,omitempty"`
	BatchSHA256    string                            `json:"batch_sha256"`
	PromptEnvelope string                            `json:"prompt_envelope"`
	DispatchedAt   time.Time                         `json:"dispatched_at"`
	QueuedAt       time.Time                         `json:"queued_at"`
}

func daemonDropInboxQueueDir(stateDir, instanceID string) (string, error) {
	cleanState := strings.TrimSpace(stateDir)
	if cleanState == "" {
		return "", storagemanager.ErrStateDirectoryMissing
	}
	cleanState = filepath.Clean(cleanState)
	inst := strings.TrimSpace(instanceID)
	if inst == "" {
		return filepath.Join(cleanState, dropInboxQueueDirName), nil
	}
	if !computerconfig.IsValidOpaqueAssistantID(inst) {
		return "", fmt.Errorf("invalid assistant workspaces instance id: %q", inst)
	}
	return filepath.Join(cleanState, "assistant-workspaces-instances", inst, dropInboxQueueDirName), nil
}

// openValidatedDropInboxQueueRoot ensures queueDir exists with owner-only
// privatefs permissions, pins it with os.OpenRoot, verifies identity against
// the non-symlink Lstat result, and validates permissions directly on the
// opened directory handle used for subsequent I/O.
func openValidatedDropInboxQueueRoot(queueDir string) (*os.Root, error) {
	if err := privatefs.EnsureDir(queueDir); err != nil {
		return nil, fmt.Errorf("ensure drop inbox queue dir: %w", err)
	}
	lstatInfo, err := os.Lstat(queueDir)
	if err != nil {
		return nil, fmt.Errorf("stat drop inbox queue dir: %w", err)
	}
	if !lstatInfo.IsDir() || lstatInfo.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("drop inbox queue dir %q is not a regular directory", queueDir)
	}
	queueRoot, err := os.OpenRoot(queueDir)
	if err != nil {
		return nil, fmt.Errorf("open drop inbox queue root: %w", err)
	}
	rootInfo, err := queueRoot.Stat(".")
	if err != nil {
		_ = queueRoot.Close()
		return nil, fmt.Errorf("stat drop inbox queue root: %w", err)
	}
	if !os.SameFile(lstatInfo, rootInfo) {
		_ = queueRoot.Close()
		return nil, errors.New("drop inbox queue directory changed while opening root")
	}
	dirFile, err := queueRoot.Open(".")
	if err != nil {
		_ = queueRoot.Close()
		return nil, fmt.Errorf("verify drop inbox queue root: %w", err)
	}
	checkErr := privatefs.CheckFile(dirFile, "directory", true)
	closeErr := dirFile.Close()
	if checkErr != nil || closeErr != nil {
		_ = queueRoot.Close()
		return nil, fmt.Errorf("verify drop inbox queue dir permissions: %w", errors.Join(checkErr, closeErr))
	}
	return queueRoot, nil
}

// writeDropInboxTriggerAtomically stages payload to an exclusive 0600 temp file
// inside the single pinned queueRoot, fsyncs and closes it once, rechecks ctx,
// and atomically publishes targetName via queueRoot.Rename so neither staging
// nor publication re-resolves directory names. Secondary close or cleanup
// failures (other than absence) are joined while preserving primary error
// identity for errors.Is.
func writeDropInboxTriggerAtomically(
	ctx context.Context,
	queueRoot *os.Root,
	targetName string,
	payload []byte,
	afterStage func(tmpName string),
) (retErr error) {
	var nonce [8]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return err
	}
	tmpName := ".drop-batch." + hex.EncodeToString(nonce[:]) + ".tmp"
	tmpFile, err := queueRoot.OpenFile(tmpName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed {
			if removeErr := queueRoot.Remove(tmpName); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
				retErr = errors.Join(retErr, fmt.Errorf("remove staged drop batch temp file %q: %w", tmpName, removeErr))
			}
		}
	}()

	var writeErr error
	if _, err := tmpFile.Write(payload); err != nil {
		writeErr = err
	} else if err := tmpFile.Sync(); err != nil {
		writeErr = err
	}
	closeErr := tmpFile.Close()
	if writeErr != nil || closeErr != nil {
		return errors.Join(writeErr, closeErr)
	}
	if afterStage != nil {
		afterStage(tmpName)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := queueRoot.Rename(tmpName, targetName); err != nil {
		return err
	}
	committed = true
	return nil
}

func isValidHexSHA256(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func validateDropBatchPolicyGuard(batch storagemanager.DropBatchEvent) error {
	if !computerconfig.IsValidOpaqueAssistantID(batch.AgentID) {
		return fmt.Errorf("%w: %q", storagemanager.ErrInvalidAgentID, batch.AgentID)
	}
	if len(batch.Files) == 0 {
		return errors.New("drop batch contains no files")
	}
	if !isValidHexSHA256(batch.BatchSHA256) {
		return errors.New("drop batch has invalid batch_sha256")
	}
	if batch.PolicyGuard.TrustClassification != storagemanager.TrustClassificationExternalUntrustedFile ||
		!batch.PolicyGuard.RequireTierCForWrites ||
		!batch.PolicyGuard.ForbidConfigMutation ||
		!batch.PolicyGuard.ForbidBypassApproval {
		return errors.New("drop batch missing mandatory ExternalUntrustedFile policy guard")
	}
	for _, f := range batch.Files {
		if f.TrustClassification != storagemanager.TrustClassificationExternalUntrustedFile ||
			strings.TrimSpace(f.Name) == "" ||
			!isValidHexSHA256(f.SHA256) {
			return errors.New("drop batch file missing mandatory ExternalUntrustedFile trust metadata")
		}
	}
	return nil
}

// newDaemonDropBatchDispatcher persists each validated, ExternalUntrustedFile-
// guarded drop batch atomically into an os.Root-confined, instance-isolated
// local trigger queue under StateDirectory. Any policy, lock, airgap, or disk
// failure returns an error so WorkspaceDropWatcher never falsely marks files
// processed or archives them.
func newDaemonDropBatchDispatcher(
	computer computerconfig.Config,
	getDaemon func() *daemon.Daemon,
	logger *slog.Logger,
) storagemanager.DropBatchDispatcher {
	return newDaemonDropBatchDispatcherWithHook(computer, getDaemon, logger, nil)
}

func newDaemonDropBatchDispatcherWithHook(
	computer computerconfig.Config,
	getDaemon func() *daemon.Daemon,
	logger *slog.Logger,
	afterStage func(tmpName string),
) storagemanager.DropBatchDispatcher {
	if logger == nil {
		logger = slog.Default()
	}
	return func(ctx context.Context, batch storagemanager.DropBatchEvent) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := validateDropBatchPolicyGuard(batch); err != nil {
			return err
		}
		effectiveAirgap := batch.PolicyGuard.AirgapOnly || batch.Rules.AirgapOnly || airgap.Enabled()
		enforced := batch
		enforced.PolicyGuard.AirgapOnly = effectiveAirgap
		enforced.Rules.AirgapOnly = effectiveAirgap

		if localDaemon := getDaemon(); localDaemon != nil {
			release, ok := localDaemon.TryAcquireAgentMigrationLock(batch.AgentID)
			if !ok {
				return errors.New("assistant workspace migration in progress; deferring drop batch")
			}
			defer release()
		}

		queueDir, err := daemonDropInboxQueueDir(computer.StateDirectory, computer.AssistantWorkspacesInstanceID)
		if err != nil {
			return err
		}
		queueRoot, err := openValidatedDropInboxQueueRoot(queueDir)
		if err != nil {
			return err
		}
		defer queueRoot.Close()

		targetName := fmt.Sprintf("%s-%s.json", batch.AgentID, batch.BatchSHA256[:16])
		if info, statErr := queueRoot.Lstat(targetName); statErr == nil {
			if !info.Mode().IsRegular() {
				return fmt.Errorf("existing drop batch trigger %q is not a regular file", targetName)
			}
			return nil
		} else if !errors.Is(statErr, fs.ErrNotExist) {
			return statErr
		}

		record := dropInboxQueuedTrigger{
			SchemaVersion:  dropInboxQueueSchemaVersion,
			TriggerID:      batch.BatchSHA256,
			InstanceID:     strings.TrimSpace(computer.AssistantWorkspacesInstanceID),
			AgentID:        batch.AgentID,
			WorkspaceDir:   batch.WorkspaceDir,
			InboxDir:       batch.InboxDir,
			OutboxDir:      batch.OutboxDir,
			PolicyGuard:    enforced.PolicyGuard,
			Rules:          enforced.Rules,
			Files:          batch.Files,
			RejectedFiles:  batch.RejectedFiles,
			BatchSHA256:    batch.BatchSHA256,
			PromptEnvelope: storagemanager.BuildUntrustedDropBatchPrompt(enforced),
			DispatchedAt:   batch.DispatchedAt.UTC(),
			QueuedAt:       time.Now().UTC(),
		}
		payload, err := json.MarshalIndent(record, "", "  ")
		if err != nil {
			return err
		}
		payload = append(payload, '\n')

		if err := writeDropInboxTriggerAtomically(ctx, queueRoot, targetName, payload, afterStage); err != nil {
			return err
		}
		logger.Info(
			"drop_watcher.batch_queued",
			"agent_id", batch.AgentID,
			"batch_sha256", batch.BatchSHA256,
			"file_count", len(batch.Files),
			"airgap_only", effectiveAirgap,
		)
		return nil
	}
}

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
	logger := slog.Default()
	dropWatcher := storagemanager.NewWorkspaceDropWatcher(storagemanager.DropWatcherOptions{
		Logger:  logger,
		OnBatch: newDaemonDropBatchDispatcher(computer, getDaemon, logger),
	})
	return storagemanager.NewService(storagemanager.Dependencies{
		StateDirectory:                       computer.StateDirectory,
		ConfigPath:                           configPath,
		HomeDirectory:                        homeDir,
		ProtectedPaths:                       protected,
		InitialDefaultAssistantWorkspaceRoot: computer.DefaultAssistantWorkspaceRoot,
		InitialAssistantWorkspaceOverrides:   computer.AssistantWorkspaceOverrides,
		AssistantWorkspacesInstanceID:        computer.AssistantWorkspacesInstanceID,
		Logger:                               logger,
		DropWatcher:                          dropWatcher,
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
