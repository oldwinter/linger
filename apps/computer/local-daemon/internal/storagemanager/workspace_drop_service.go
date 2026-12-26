package storagemanager

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"path/filepath"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

// DropInboxStatus is returned by GET/PUT /v1/storage/assistant-workspaces/drop-inbox
// so the Web assistant-folder panel can toggle the watcher and open Inbox/_RULES.md
// directly in the Markdown property editor with zero new settings pages.
type DropInboxStatus struct {
	AgentID        string    `json:"agent_id"`
	WorkspacePath  string    `json:"workspace_path"`
	InboxPath      string    `json:"inbox_path"`
	OutboxPath     string    `json:"outbox_path"`
	RulesPath      string    `json:"rules_path"`
	RulesExists    bool      `json:"rules_exists"`
	Enabled        bool      `json:"enabled"`
	Rules          DropRules `json:"rules"`
	RulesMarkdown  string    `json:"rules_markdown"`
	WatcherRunning bool      `json:"watcher_running"`
	WatcherActive  bool      `json:"watcher_active"`
	LastBatchAtMs  int64     `json:"last_batch_at_ms,omitempty"`
	ProcessedCount int       `json:"processed_count"`
	RejectedCount  int       `json:"rejected_count"`
}

// DropInboxConfigUpdateRequest is accepted by PUT /v1/storage/assistant-workspaces/drop-inbox.
type DropInboxConfigUpdateRequest struct {
	AgentID       string  `json:"agent_id"`
	Enabled       *bool   `json:"enabled,omitempty"`
	RulesMarkdown *string `json:"rules_markdown,omitempty"`
	// ScaffoldOnly creates Inbox/, Outbox/, and default _RULES.md (enabled: false)
	// without enabling background watching.
	ScaffoldOnly bool `json:"scaffold_only,omitempty"`
}

// StartDropWatcher starts the optional Living Drop-Folder watcher and
// rehydrates all persisted enabled: true assistant targets without mutating disk.
func (s *Service) StartDropWatcher(ctx context.Context) {
	if s == nil || s.dropWatcher == nil || ctx == nil {
		return
	}
	s.dropWatcher.Start(ctx)
	if err := s.SyncDropWatchers(ctx); err != nil {
		logger := s.deps.Logger
		if logger == nil {
			logger = slog.Default()
		}
		logger.Warn("drop_watcher.startup_sync_failed", "error", err)
	}
}

// StopDropWatcher gracefully stops the background drop-folder watcher and
// releases any open directory cursors.
func (s *Service) StopDropWatcher() {
	if s == nil || s.dropWatcher == nil {
		return
	}
	s.dropWatcher.Stop()
}

// SyncDropWatchers enumerates registered assistants in read-only mode,
// registers every assistant whose Inbox/_RULES.md has enabled: true, and
// unregisters stale or disabled targets.
func (s *Service) SyncDropWatchers(ctx context.Context) error {
	if s == nil || s.dropWatcher == nil {
		return nil
	}
	if ctx != nil && ctx.Err() != nil {
		return ctx.Err()
	}
	state, err := s.loadAssistantStateReadOnly()
	if err != nil {
		return err
	}
	s.syncDropWatchersFromState(state)
	return nil
}

func (s *Service) syncDropWatchersFromState(state persistedAssistantWorkspaces) {
	if s == nil || s.dropWatcher == nil {
		return
	}
	workspaces := s.registeredAssistantWorkspacesFromState(state)
	desired := make(map[string]string, len(workspaces))
	agentIDs := make([]string, 0, len(workspaces))
	for agentID := range workspaces {
		agentIDs = append(agentIDs, agentID)
	}
	slices.Sort(agentIDs)

	logger := s.deps.Logger
	if logger == nil {
		logger = slog.Default()
	}

	for _, agentID := range agentIDs {
		wsPath := workspaces[agentID]
		rules, _, exists, err := readWorkspaceDropRules(wsPath)
		if err != nil {
			logger.Warn("drop_watcher.sync_rules_error", "agent_id", agentID, "error", err)
			continue
		}
		if !exists || !rules.Enabled {
			continue
		}
		if err := s.dropWatcher.Register(DropTarget{AgentID: agentID, WorkspaceDir: wsPath}); err != nil {
			logger.Warn("drop_watcher.sync_register_failed", "agent_id", agentID, "error", err)
			continue
		}
		desired[agentID] = wsPath
	}

	for _, existingID := range s.dropWatcher.TargetIDs() {
		if _, keep := desired[existingID]; !keep {
			s.dropWatcher.Unregister(existingID)
		}
	}
}

// AssistantDropInboxStatus returns the current drop-folder configuration and
// watcher stats for one assistant without mutating disk or config state.
func (s *Service) AssistantDropInboxStatus(ctx context.Context, agentID string) (DropInboxStatus, error) {
	trimmed := strings.TrimSpace(agentID)
	if trimmed == "" {
		return DropInboxStatus{}, ErrInvalidAgentID
	}
	if ctx != nil && ctx.Err() != nil {
		return DropInboxStatus{}, ctx.Err()
	}
	wsPath, found, err := s.resolveAssistantWorkspacePathReadOnly(trimmed)
	if err != nil {
		return DropInboxStatus{}, err
	}
	if !found {
		status := DropInboxStatus{
			AgentID:     trimmed,
			RulesExists: false,
			Enabled:     false,
			Rules:       DefaultDropRules(),
		}
		return status, nil
	}
	rules, raw, exists, err := readWorkspaceDropRules(wsPath)
	if err != nil {
		return DropInboxStatus{}, err
	}
	status := DropInboxStatus{
		AgentID:       trimmed,
		WorkspacePath: wsPath,
		InboxPath:     filepath.Join(wsPath, DropInboxDirName),
		OutboxPath:    filepath.Join(wsPath, DropOutboxDirName),
		RulesPath:     filepath.Join(wsPath, DropInboxDirName, DropRulesFileName),
		RulesExists:   exists,
		Enabled:       exists && rules.Enabled,
		Rules:         rules,
		RulesMarkdown: string(raw),
	}
	s.attachDropWatcherStatus(&status)
	return status, nil
}

// Enabled reflects the persisted rule. Only a live dispatcher registered for
// this exact workspace can report that its Inbox is being watched.
func (s *Service) attachDropWatcherStatus(status *DropInboxStatus) {
	w := s.dropWatcher
	if !status.Enabled || w == nil {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	st := w.targets[status.AgentID]
	if st == nil || st.workspaceDir != status.WorkspacePath {
		return
	}
	status.WatcherRunning = w.done != nil && w.onBatch != nil
	// A canceled loop may still be draining a callback before Stop returns.
	select {
	case <-w.stopping:
		status.WatcherActive = false
	default:
		status.WatcherActive = status.WatcherRunning
	}
	status.ProcessedCount = st.processedCount
	status.RejectedCount = st.rejectedCount
	if !st.lastBatchAt.IsZero() {
		status.LastBatchAtMs = st.lastBatchAt.UnixMilli()
	}
}

// ConfigureAssistantDropInbox creates the scaffold, updates just the switch,
// or saves the supplied rules document verbatim and returns the disk snapshot.
func (s *Service) ConfigureAssistantDropInbox(ctx context.Context, req DropInboxConfigUpdateRequest) (DropInboxStatus, error) {
	trimmed := strings.TrimSpace(req.AgentID)
	if trimmed == "" {
		return DropInboxStatus{}, ErrInvalidAgentID
	}
	// Validate before registering a workspace or creating any files.
	if req.ScaffoldOnly && (req.Enabled != nil || req.RulesMarkdown != nil) {
		return DropInboxStatus{}, errInvalidDropRules
	}
	if req.RulesMarkdown != nil {
		if len(*req.RulesMarkdown) > maxDropRulesFileBytes {
			return DropInboxStatus{}, errDropRulesTooLarge
		}
		if strings.TrimSpace(*req.RulesMarkdown) == "" {
			return DropInboxStatus{}, errInvalidDropRules
		}
		rules, err := ParseDropRules([]byte(*req.RulesMarkdown))
		if err != nil || (req.Enabled != nil && rules.Enabled != *req.Enabled) {
			return DropInboxStatus{}, errInvalidDropRules
		}
	} else if req.Enabled == nil && !req.ScaffoldOnly {
		return DropInboxStatus{}, errInvalidDropRules
	}
	wsPath, _, err := s.resolveAssistantWorkspacePath(ctx, trimmed, true)
	if err != nil {
		return DropInboxStatus{}, err
	}
	if req.RulesMarkdown != nil {
		root, err := ensureDropInboxRoot(wsPath)
		if err != nil {
			return DropInboxStatus{}, err
		}
		defer root.Close()
		if err := replaceDropRules(root, []byte(*req.RulesMarkdown)); err != nil {
			return DropInboxStatus{}, err
		}
	} else if req.Enabled != nil && !req.ScaffoldOnly {
		if _, _, err := WriteDropRulesEnabled(wsPath, *req.Enabled); err != nil {
			return DropInboxStatus{}, err
		}
	} else {
		if _, err := EnsureDropInboxScaffold(wsPath, DefaultDropRules()); err != nil {
			return DropInboxStatus{}, err
		}
	}
	status, err := s.AssistantDropInboxStatus(ctx, trimmed)
	if err != nil {
		return DropInboxStatus{}, err
	}
	if !status.RulesExists || strings.TrimSpace(status.RulesMarkdown) == "" || status.WorkspacePath != wsPath ||
		(req.RulesMarkdown != nil && status.RulesMarkdown != *req.RulesMarkdown) ||
		(!req.ScaffoldOnly && req.Enabled != nil && status.Enabled != *req.Enabled) {
		return DropInboxStatus{}, errors.New("drop inbox rules changed before readback")
	}
	if s.dropWatcher != nil {
		if status.Enabled {
			if err := s.dropWatcher.Register(DropTarget{AgentID: trimmed, WorkspaceDir: status.WorkspacePath}); err != nil {
				return DropInboxStatus{}, err
			}
			s.attachDropWatcherStatus(&status)
		} else {
			s.dropWatcher.Unregister(trimmed)
		}
	}
	return status, nil
}

// loadAssistantStateReadOnly reconstructs the current persisted assistant
// workspace state strictly in memory without creating directories, lock files,
// or baseline JSON files on disk.
func (s *Service) loadAssistantStateReadOnly() (persistedAssistantWorkspaces, error) {
	state := persistedAssistantWorkspaces{
		Version:    1,
		Assistants: make(map[string]persistedAssistantEntry),
	}
	stateDir := strings.TrimSpace(s.deps.StateDirectory)
	if stateDir == "" {
		return state, ErrStateDirectoryMissing
	}
	s.awMu.Lock()
	defer s.awMu.Unlock()

	stateDataDir, dirErr := s.assistantStateDir(filepath.Clean(stateDir))
	if dirErr != nil {
		return state, dirErr
	}
	stateFile := filepath.Join(stateDataDir, assistantWorkspacesStateFile)
	stateFileExists := false
	raw, readErr := privatefs.ReadFile(stateFile, maxAssistantStateBytes)
	if readErr == nil {
		var decoded persistedAssistantWorkspaces
		if unmarshalErr := decodeStrictJSONObject(raw, &decoded); unmarshalErr != nil {
			return state, fmt.Errorf("decode assistant workspaces state: %w", unmarshalErr)
		}
		if decoded.Version != 1 || decoded.Revision < 0 {
			return state, errors.New("decode assistant workspaces state: invalid version or revision")
		}
		stateFileExists = true
		state.Version = 1
		state.Revision = decoded.Revision
		state.SyncedConfigDigest = strings.TrimSpace(decoded.SyncedConfigDigest)
		state.DefaultRoot = strings.TrimSpace(decoded.DefaultRoot)
		for agentID, entry := range decoded.Assistants {
			if !computerconfig.IsValidOpaqueAssistantID(agentID) {
				continue
			}
			state.Assistants[agentID] = entry
		}
	} else if !errors.Is(readErr, fs.ErrNotExist) {
		return state, readErr
	}

	cfgMeta, cfgErr := s.readAssistantConfigTupleMetaFromDisk(s.deps.ConfigPath)
	if cfgErr != nil {
		return state, cfgErr
	}
	cfgRoot, cfgOverrides, cfgInstanceID, cfgRevision, cfgExists := cfgMeta.defaultRoot, cfgMeta.overrides, cfgMeta.instanceID, cfgMeta.revision, cfgMeta.exists
	svcInstanceID := strings.TrimSpace(s.deps.AssistantWorkspacesInstanceID)
	if !mirrorBelongsToInstance(svcInstanceID, cfgInstanceID) || isEmptyPlaceholderMirror(cfgMeta) {
		cfgExists = false
		cfgRoot = ""
		cfgOverrides = nil
		cfgRevision = nil
	}
	if !cfgExists && !stateFileExists {
		if r := strings.TrimSpace(s.deps.InitialDefaultAssistantWorkspaceRoot); r != "" {
			cfgRoot = filepath.Clean(r)
		}
		if len(s.deps.InitialAssistantWorkspaceOverrides) > 0 {
			cfgOverrides = make(map[string]computerconfig.AssistantWorkspaceOverride, len(s.deps.InitialAssistantWorkspaceOverrides))
			for agentID, ov := range s.deps.InitialAssistantWorkspaceOverrides {
				if !computerconfig.IsValidOpaqueAssistantID(agentID) {
					continue
				}
				cfgOverrides[agentID] = ov
			}
		}
	}
	builtIn := s.builtInDefaultAssistantRoot()
	maxProbes := s.folderCollisionMaxProbes()

	if !stateFileExists {
		state.DefaultRoot = cfgRoot
		for agentID, ov := range cfgOverrides {
			if !computerconfig.IsValidOpaqueAssistantID(agentID) {
				continue
			}
			entry := state.Assistants[agentID]
			if strings.TrimSpace(ov.CustomPath) != "" {
				entry.CustomPath = filepath.Clean(strings.TrimSpace(ov.CustomPath))
			}
			if strings.TrimSpace(ov.FolderName) != "" && isSinglePathSegment(ov.FolderName) {
				entry.FolderName = strings.TrimSpace(ov.FolderName)
			}
			state.Assistants[agentID] = entry
		}
		if _, err := reconcileFolderNameCollisionsLocked(&state, builtIn, maxProbes); err != nil {
			return state, err
		}
		return state, nil
	}

	if cfgExists {
		staleMirror := cfgRevision != nil && *cfgRevision < state.Revision
		baselineDigest := state.SyncedConfigDigest
		if baselineDigest == "" {
			baselineDigest = hashAssistantConfigTuple(state.DefaultRoot, overridesFromState(state))
		}
		cfgDigest := hashAssistantConfigTuple(cfgRoot, cfgOverrides)
		if !staleMirror && cfgDigest != baselineDigest {
			state.DefaultRoot = cfgRoot
			for agentID, entry := range state.Assistants {
				if _, stillPresent := cfgOverrides[agentID]; !stillPresent {
					entry.CustomPath = ""
					state.Assistants[agentID] = entry
				}
			}
			for agentID, ov := range cfgOverrides {
				if !computerconfig.IsValidOpaqueAssistantID(agentID) {
					continue
				}
				entry := state.Assistants[agentID]
				if strings.TrimSpace(ov.CustomPath) != "" {
					entry.CustomPath = filepath.Clean(strings.TrimSpace(ov.CustomPath))
				} else {
					entry.CustomPath = ""
				}
				if entry.FolderName == "" && strings.TrimSpace(ov.FolderName) != "" && isSinglePathSegment(ov.FolderName) {
					entry.FolderName = strings.TrimSpace(ov.FolderName)
				}
				state.Assistants[agentID] = entry
			}
		}
	}

	if _, err := reconcileFolderNameCollisionsLocked(&state, builtIn, maxProbes); err != nil {
		return state, err
	}
	return state, nil
}

func (s *Service) registeredAssistantWorkspacesFromState(state persistedAssistantWorkspaces) map[string]string {
	builtIn := s.builtInDefaultAssistantRoot()
	valOpts := s.workspaceValidationOptions()
	out := make(map[string]string, len(state.Assistants))
	for agentID, entry := range state.Assistants {
		if strings.TrimSpace(entry.FolderName) == "" && strings.TrimSpace(entry.CustomPath) == "" {
			continue
		}
		effectivePath, _, _ := resolveEffectivePathForAssistant(state, builtIn, agentID, entry.FolderName)
		cleanPath := filepath.Clean(strings.TrimSpace(effectivePath))
		if cleanPath == "" || cleanPath == "." {
			continue
		}
		if err := ValidateAssistantWorkspacePath(cleanPath, valOpts); err != nil {
			continue
		}
		out[agentID] = cleanPath
	}
	return out
}

func (s *Service) resolveAssistantWorkspacePathReadOnly(agentID string) (string, bool, error) {
	state, err := s.loadAssistantStateReadOnly()
	if err != nil {
		return "", false, err
	}
	entry, hasPersisted := state.Assistants[agentID]
	if !hasPersisted || (strings.TrimSpace(entry.FolderName) == "" && strings.TrimSpace(entry.CustomPath) == "") {
		return "", false, nil
	}
	builtIn := s.builtInDefaultAssistantRoot()
	effectivePath, _, _ := resolveEffectivePathForAssistant(state, builtIn, agentID, entry.FolderName)
	cleanPath := filepath.Clean(strings.TrimSpace(effectivePath))
	if cleanPath == "" || cleanPath == "." {
		return "", false, nil
	}
	if err := ValidateAssistantWorkspacePath(cleanPath, s.workspaceValidationOptions()); err != nil {
		return "", false, err
	}
	return cleanPath, true, nil
}

func (s *Service) resolveAssistantWorkspacePath(ctx context.Context, agentID string, allowCreate bool) (string, bool, error) {
	path, found, err := s.resolveAssistantWorkspacePathReadOnly(agentID)
	if err != nil {
		return "", false, err
	}
	if found || !allowCreate {
		return path, found, nil
	}
	// If the assistant is not yet registered, ensure an entry safely only for
	// explicit mutating PUT requests.
	updated, err := s.UpdateAssistantWorkspaceConfig(ctx, AssistantWorkspaceConfigUpdateRequest{
		AgentID:     agentID,
		EnsureAgent: true,
	})
	if err != nil {
		return "", false, err
	}
	for _, item := range updated.Assistants {
		if item.AgentID == agentID && strings.TrimSpace(item.EffectivePath) != "" {
			return filepath.Clean(item.EffectivePath), true, nil
		}
	}
	return "", false, ErrInvalidAgentID
}
