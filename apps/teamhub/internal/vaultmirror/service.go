package vaultmirror

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lookaround"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mcpserver"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/personalprofile"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
)

// Config configures the Vault Mirror and Local Recovery domain service.
type Config struct {
	Pool                *pgxpool.Pool
	Artifacts           artifact.ObjectStore
	AgentRegistry       *agentregistry.Service
	AgentRuntimeState   *agentruntimestate.Service
	PersonalProfile     *personalprofile.Service
	Proactive           *proactive.Service
	MCPServers          *mcpserver.Service
	LookAround          *lookaround.Service
	Reminders           *reminder.Service
	Logger              *slog.Logger
	IsLocalInstallation bool
	MirrorRoot          string
	RecoveryRoot        string
	Now                 func() time.Time
}

// Service owns the readable Agent Vault Mirror and Local Recovery time machine.
type Service struct {
	backend             authorityBackend
	logger              *slog.Logger
	isLocalInstallation bool
	mirrorRoot          string
	recoveryRoot        string
	now                 func() time.Time
	coordinator         *syncCoordinator
}

// New constructs a Service from TeamHub dependencies and storage roots.
func New(cfg Config) *Service {
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	backend := &pgAuthorityBackend{
		pool:              cfg.Pool,
		artifacts:         cfg.Artifacts,
		agentRegistry:     cfg.AgentRegistry,
		agentRuntimeState: cfg.AgentRuntimeState,
		personalProfile:   cfg.PersonalProfile,
		proactive:         cfg.Proactive,
		mcpServers:        cfg.MCPServers,
		lookAround:        cfg.LookAround,
		reminders:         cfg.Reminders,
		logger:            logger,
	}
	return newWithBackend(backend, logger, cfg.IsLocalInstallation, cfg.MirrorRoot, cfg.RecoveryRoot, nowFn)
}

func newWithBackend(
	backend authorityBackend,
	logger *slog.Logger,
	isLocalInstallation bool,
	mirrorRoot, recoveryRoot string,
	nowFn func() time.Time,
) *Service {
	if nowFn == nil {
		nowFn = time.Now
	}
	if logger == nil {
		logger = slog.Default()
	}
	svc := &Service{
		backend:             backend,
		logger:              logger,
		isLocalInstallation: isLocalInstallation,
		mirrorRoot:          strings.TrimSpace(mirrorRoot),
		recoveryRoot:        strings.TrimSpace(recoveryRoot),
		now:                 nowFn,
	}
	svc.coordinator = newSyncCoordinator(nowFn, svc.flushScheduledSync)
	return svc
}

// BeginClose stops pending sync timers and cancels any in-flight flushes
// without waiting for them to exit.
func (s *Service) BeginClose() {
	if s == nil || s.coordinator == nil {
		return
	}
	s.coordinator.BeginClose()
}

// CloseContext cancels pending timers and in-flight debounced sync flushes,
// then waits until every flush goroutine exits or ctx expires.
func (s *Service) CloseContext(ctx context.Context) error {
	if s == nil || s.coordinator == nil {
		return nil
	}
	return s.coordinator.CloseContext(ctx)
}

// Close cancels pending timers and in-flight debounced sync flushes and waits
// until every flush goroutine exits without leaking goroutines.
func (s *Service) Close() {
	_ = s.CloseContext(context.Background())
}

func (s *Service) beginOp(ctx context.Context) (context.Context, func(), bool) {
	if s == nil {
		return nil, func() {}, false
	}
	if s.coordinator == nil {
		if ctx == nil {
			ctx = context.Background()
		}
		return ctx, func() {}, true
	}
	return s.coordinator.beginOp(ctx)
}

func (s *Service) opErr(ctx context.Context) error {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return err
		}
	}
	if s != nil && s.coordinator != nil && s.coordinator.baseCtx != nil {
		if err := s.coordinator.baseCtx.Err(); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) lockOwnerCtx(ctx context.Context, owner OwnerIdentity) (func(), error) {
	if err := s.opErr(ctx); err != nil {
		return nil, err
	}
	unlock := s.coordinator.lockOwner(owner.TenantID, owner.OwnerActorID)
	if err := s.opErr(ctx); err != nil {
		unlock()
		return nil, err
	}
	return unlock, nil
}

// MirrorDirForOwner returns the isolated on-disk mirror root for one (tenant, owner).
func (s *Service) MirrorDirForOwner(tenantID, ownerActorID string) string {
	return filepath.Join(s.mirrorRoot, sanitizeDirSegment(tenantID), sanitizeDirSegment(ownerActorID))
}

// RecoveryDirForOwner returns the strictly separate Local Recovery root for one (tenant, owner).
func (s *Service) RecoveryDirForOwner(tenantID, ownerActorID string) string {
	return filepath.Join(s.recoveryRoot, sanitizeDirSegment(tenantID), sanitizeDirSegment(ownerActorID))
}

// GetStatus returns mirror sync status, pending external edits, and recovery metrics.
func (s *Service) GetStatus(ctx context.Context, accountID, tenantID string) (MirrorStatus, error) {
	opCtx, done, ok := s.beginOp(ctx)
	if !ok {
		return MirrorStatus{}, ErrUnavailable
	}
	defer done()
	owner, err := s.backend.ResolveOwner(opCtx, accountID, tenantID)
	if err != nil {
		return MirrorStatus{}, err
	}
	unlock, err := s.lockOwnerCtx(opCtx, owner)
	if err != nil {
		return MirrorStatus{}, err
	}
	defer unlock()
	return s.statusLocked(opCtx, owner, nil, nil)
}

// UpdateSettings updates mirror auto-sync, debounce, and retention caps, pruning immediately.
func (s *Service) UpdateSettings(ctx context.Context, accountID, tenantID string, patch PolicyPatch) (MirrorStatus, error) {
	opCtx, done, ok := s.beginOp(ctx)
	if !ok {
		return MirrorStatus{}, ErrUnavailable
	}
	defer done()
	owner, err := s.backend.ResolveOwner(opCtx, accountID, tenantID)
	if err != nil {
		return MirrorStatus{}, err
	}
	unlock, err := s.lockOwnerCtx(opCtx, owner)
	if err != nil {
		return MirrorStatus{}, err
	}
	defer unlock()

	recoveryDir := s.RecoveryDirForOwner(owner.TenantID, owner.OwnerActorID)
	policy, err := LoadPolicy(recoveryDir)
	if err != nil {
		return MirrorStatus{}, err
	}
	if patch.AutoSync != nil {
		policy.AutoSync = *patch.AutoSync
	}
	if patch.DebounceMS != nil {
		policy.DebounceMS = *patch.DebounceMS
	}
	if patch.RetentionDays != nil {
		policy.RetentionDays = *patch.RetentionDays
	}
	if patch.MaxSnapshots != nil {
		policy.MaxSnapshots = *patch.MaxSnapshots
	}
	if patch.MaxTotalBytes != nil {
		policy.MaxTotalBytes = *patch.MaxTotalBytes
	}
	if err := s.opErr(opCtx); err != nil {
		return MirrorStatus{}, err
	}
	saved, err := SavePolicy(recoveryDir, policy)
	if err != nil {
		return MirrorStatus{}, err
	}
	now := s.now().UTC()
	if err := s.opErr(opCtx); err != nil {
		return MirrorStatus{}, err
	}
	_, _ = PruneSnapshots(recoveryDir, saved, now)
	return s.statusLocked(opCtx, owner, nil, nil)
}

// SyncNow executes an immediate incremental mirror projection (never overwriting external edits).
func (s *Service) SyncNow(ctx context.Context, accountID, tenantID string) (SyncResult, error) {
	opCtx, done, ok := s.beginOp(ctx)
	if !ok {
		return SyncResult{}, ErrUnavailable
	}
	defer done()
	owner, err := s.backend.ResolveOwner(opCtx, accountID, tenantID)
	if err != nil {
		return SyncResult{}, err
	}
	unlock, err := s.lockOwnerCtx(opCtx, owner)
	if err != nil {
		return SyncResult{}, err
	}
	defer unlock()
	return s.syncLocked(opCtx, owner, nil)
}

// GetTree returns the live mirror file tree and per-file external edit / conflict state.
func (s *Service) GetTree(ctx context.Context, accountID, tenantID, agentActorID string) (MirrorStatus, []TreeEntry, error) {
	opCtx, done, ok := s.beginOp(ctx)
	if !ok {
		return MirrorStatus{}, nil, ErrUnavailable
	}
	defer done()
	owner, err := s.backend.ResolveOwner(opCtx, accountID, tenantID)
	if err != nil {
		return MirrorStatus{}, nil, err
	}
	unlock, err := s.lockOwnerCtx(opCtx, owner)
	if err != nil {
		return MirrorStatus{}, nil, err
	}
	defer unlock()

	ws, err := s.backend.CollectWorkspace(opCtx, owner)
	if err != nil {
		return MirrorStatus{}, nil, err
	}
	if err := s.opErr(opCtx); err != nil {
		return MirrorStatus{}, nil, err
	}
	rendered, _, redactions, err := s.renderWorkspace(ws)
	if err != nil {
		return MirrorStatus{}, nil, err
	}
	if err := s.detectOutOfBandDreamingLocked(opCtx, owner, ws, rendered, redactions); err != nil {
		return MirrorStatus{}, nil, err
	}

	mirrorDir := s.MirrorDirForOwner(owner.TenantID, owner.OwnerActorID)
	_, _, entries, err := InspectDisk(mirrorDir, rendered)
	if err != nil {
		return MirrorStatus{}, nil, err
	}
	status, err := s.statusLocked(opCtx, owner, rendered, entries)
	if err != nil {
		return MirrorStatus{}, nil, err
	}
	if agentActorID != "" {
		filtered := make([]TreeEntry, 0, len(entries))
		for _, e := range entries {
			if e.AgentActorID == agentActorID {
				filtered = append(filtered, e)
			}
		}
		entries = filtered
	}
	return status, entries, nil
}

// GetFileDetail returns authoritative text, optional on-disk text, and unified line diff.
func (s *Service) GetFileDetail(ctx context.Context, accountID, tenantID, relativePath string) (FileDetail, error) {
	opCtx, done, ok := s.beginOp(ctx)
	if !ok {
		return FileDetail{}, ErrUnavailable
	}
	defer done()
	cleanRel, err := ValidateRelativePath(relativePath)
	if err != nil {
		return FileDetail{}, err
	}
	owner, err := s.backend.ResolveOwner(opCtx, accountID, tenantID)
	if err != nil {
		return FileDetail{}, err
	}
	unlock, err := s.lockOwnerCtx(opCtx, owner)
	if err != nil {
		return FileDetail{}, err
	}
	defer unlock()

	ws, err := s.backend.CollectWorkspace(opCtx, owner)
	if err != nil {
		return FileDetail{}, err
	}
	rendered, _, _, err := s.renderWorkspace(ws)
	if err != nil {
		return FileDetail{}, err
	}
	mirrorDir := s.MirrorDirForOwner(owner.TenantID, owner.OwnerActorID)
	_, _, entries, err := InspectDisk(mirrorDir, rendered)
	if err != nil {
		return FileDetail{}, err
	}
	var matched *TreeEntry
	for i := range entries {
		if entries[i].RelativePath == cleanRel {
			matched = &entries[i]
			break
		}
	}
	if matched == nil {
		return FileDetail{}, ErrNotFound
	}
	authContent := ""
	var redactions []RedactionFinding
	if file, ok := rendered[cleanRel]; ok {
		authContent = string(file.Content)
		redactions = file.Redactions
	}
	if redactions == nil {
		redactions = []RedactionFinding{}
	}

	var diskContent *string
	var diffHunks []DiffHunk
	var added, removed int
	if rawDisk, readErr := readContainedFile(mirrorDir, cleanRel, MaxMirrorFileReadBytes); readErr == nil {
		str := string(rawDisk)
		diskContent = &str
		if str != authContent {
			diffHunks, added, removed, _ = ComputeLineDiff(authContent, str, 3)
		}
	}
	if diffHunks == nil {
		diffHunks = []DiffHunk{}
	}
	return FileDetail{
		Entry:            *matched,
		AuthorityContent: authContent,
		DiskContent:      diskContent,
		DiffHunks:        diffHunks,
		AddedLines:       added,
		RemovedLines:     removed,
		Redactions:       redactions,
	}, nil
}

// ApplyExternalEdits explicitly validates, scans for secrets, captures a
// pre_mirror_apply snapshot, and applies external disk edits back to TeamHub authority.
func (s *Service) ApplyExternalEdits(ctx context.Context, accountID, tenantID string, paths []string, force bool) (ApplyResult, error) {
	opCtx, done, ok := s.beginOp(ctx)
	if !ok {
		return ApplyResult{}, ErrUnavailable
	}
	defer done()
	ctx = opCtx
	owner, err := s.backend.ResolveOwner(ctx, accountID, tenantID)
	if err != nil {
		return ApplyResult{}, err
	}
	unlock, err := s.lockOwnerCtx(ctx, owner)
	if err != nil {
		return ApplyResult{}, err
	}
	defer unlock()

	ws, err := s.backend.CollectWorkspace(ctx, owner)
	if err != nil {
		return ApplyResult{}, err
	}
	rendered, _, redactions, err := s.renderWorkspace(ws)
	if err != nil {
		return ApplyResult{}, err
	}
	mirrorDir := s.MirrorDirForOwner(owner.TenantID, owner.OwnerActorID)
	_, _, entries, err := InspectDisk(mirrorDir, rendered)
	if err != nil {
		return ApplyResult{}, err
	}
	entryByPath := make(map[string]TreeEntry, len(entries))
	for _, e := range entries {
		entryByPath[e.RelativePath] = e
	}

	targetPaths := make([]string, 0, len(paths))
	if len(paths) == 0 {
		for _, e := range entries {
			if e.SyncStatus == SyncStatusLocalModified || (force && e.SyncStatus == SyncStatusConflict) {
				targetPaths = append(targetPaths, e.RelativePath)
			}
		}
	} else {
		for _, p := range paths {
			clean, valErr := ValidateRelativePath(p)
			if valErr != nil {
				return ApplyResult{}, valErr
			}
			targetPaths = append(targetPaths, clean)
		}
	}
	slices.Sort(targetPaths)
	targetPaths = slices.Compact(targetPaths)

	if len(targetPaths) == 0 {
		status, stErr := s.statusLocked(ctx, owner, rendered, entries)
		if stErr != nil {
			return ApplyResult{}, stErr
		}
		return ApplyResult{
			AppliedPaths:   []string{},
			Conflicts:      []ApplyConflict{},
			BlockedSecrets: []RedactionFinding{},
			Status:         status,
		}, nil
	}

	type parsedEdit struct {
		path      string
		file      RenderedFile
		rawText   string
		diskSHA   string
		soul      *ParsedAgentSoul
		memory    *ParsedAgentMemory
		profileMD string
		styleMD   string
		rules     []proactive.Rule
	}

	edits := make([]parsedEdit, 0, len(targetPaths))
	var conflicts []ApplyConflict
	var blockedSecrets []RedactionFinding

	for _, rel := range targetPaths {
		file, inDesired := rendered[rel]
		entry, inEntries := entryByPath[rel]
		if !inDesired || !inEntries {
			return ApplyResult{}, fmt.Errorf("%w: %s", ErrNotFound, rel)
		}
		if file.ApplyBackBlocked || !file.Editable {
			return ApplyResult{}, fmt.Errorf("%w: %s (%s)", ErrReadOnly, rel, file.ReadOnlyReason)
		}
		diskBytes, readErr := readContainedFile(mirrorDir, rel, MaxMirrorFileReadBytes)
		if readErr != nil {
			if errors.Is(readErr, os.ErrNotExist) {
				return ApplyResult{}, fmt.Errorf("%w: %s is missing on disk", ErrNotFound, rel)
			}
			return ApplyResult{}, readErr
		}
		rawText := string(diskBytes)

		// Layer 4: refuse secrets OR redaction placeholders before writing back.
		if findings := ScanLocalEdit(rel, rawText); len(findings) > 0 {
			blockedSecrets = append(blockedSecrets, findings...)
			continue
		}
		if entry.SyncStatus == SyncStatusConflict && !force {
			conflicts = append(conflicts, ApplyConflict{
				RelativePath: rel,
				Reason:       "authority_changed_since_last_sync",
			})
			continue
		}

		pe := parsedEdit{path: rel, file: file, rawText: rawText, diskSHA: sha256Hex(diskBytes)}
		switch file.AssetKind {
		case AssetKindAgentSoul:
			parsed, parseErr := ParseAgentSoul(rawText)
			if parseErr != nil {
				return ApplyResult{}, parseErr
			}
			pe.soul = &parsed
		case AssetKindAgentMemory:
			parsed, parseErr := ParseAgentMemory(rawText)
			if parseErr != nil {
				return ApplyResult{}, parseErr
			}
			pe.memory = &parsed
		case AssetKindUserProfile:
			md, parseErr := ParseUserProfile(rawText)
			if parseErr != nil {
				return ApplyResult{}, parseErr
			}
			pe.profileMD = md
		case AssetKindStyleProfile:
			md, parseErr := ParseStyleProfile(rawText)
			if parseErr != nil {
				return ApplyResult{}, parseErr
			}
			pe.styleMD = md
		case AssetKindRules:
			rules, parseErr := ParseRulesMarkdown(rawText, ws.Rules)
			if parseErr != nil {
				return ApplyResult{}, parseErr
			}
			pe.rules = rules
		default:
			return ApplyResult{}, fmt.Errorf("%w: %s", ErrReadOnly, rel)
		}
		edits = append(edits, pe)
	}

	if len(blockedSecrets) > 0 {
		status, _ := s.statusLocked(ctx, owner, rendered, entries)
		return ApplyResult{
			AppliedPaths:   []string{},
			Conflicts:      conflicts,
			BlockedSecrets: blockedSecrets,
			Status:         status,
		}, ErrSecretBlocked
	}
	if len(conflicts) > 0 {
		status, _ := s.statusLocked(ctx, owner, rendered, entries)
		return ApplyResult{
			AppliedPaths:   []string{},
			Conflicts:      conflicts,
			BlockedSecrets: []RedactionFinding{},
			Status:         status,
		}, ErrConflict
	}

	// Fail-Closed pre_mirror_apply snapshot before mutating TeamHub authority.
	recoveryDir := s.RecoveryDirForOwner(owner.TenantID, owner.OwnerActorID)
	policy, err := LoadPolicy(recoveryDir)
	if err != nil {
		return ApplyResult{}, err
	}
	snapshotFiles := mapValuesSorted(rendered)
	snapshotNow := s.now().UTC()
	if err := s.opErr(ctx); err != nil {
		return ApplyResult{}, err
	}
	safetySnap, _, err := WriteSnapshot(recoveryDir, WriteSnapshotInput{
		TenantID:     owner.TenantID,
		OwnerActorID: owner.OwnerActorID,
		Trigger:      TriggerPreMirrorApply,
		Scope:        ScopeWorkspace,
		Note:         "",
		Files:        snapshotFiles,
		Redactions:   redactions,
		Now:          snapshotNow,
	}, policy)
	if err != nil {
		return ApplyResult{}, fmt.Errorf("create pre-apply safety snapshot: %w", err)
	}

	agentByActorID := make(map[string]AgentWorkspaceData, len(ws.Agents))
	for _, a := range ws.Agents {
		agentByActorID[a.Agent.ActorID] = a
	}

	appliedPaths := make([]string, 0, len(edits))
	appliedDiskSHA := make(map[string]string, len(edits))
	notifyMgmtIDs := make([]string, 0)
	computeForceSync := func() map[string]bool {
		forceSync := make(map[string]bool, len(appliedDiskSHA))
		for rel, expectedSHA := range appliedDiskSHA {
			// Only overwrite on disk if the file has not been edited again concurrently.
			currentDisk, readErr := readContainedFile(mirrorDir, rel, MaxMirrorFileReadBytes)
			if readErr == nil && sha256Hex(currentDisk) == expectedSHA {
				forceSync[rel] = true
			}
		}
		return forceSync
	}
	finishedCleanly := false
	defer func() {
		if finishedCleanly || len(appliedPaths) == 0 {
			return
		}
		if len(notifyMgmtIDs) > 0 {
			slices.Sort(notifyMgmtIDs)
			notifyMgmtIDs = slices.Compact(notifyMgmtIDs)
			s.backend.NotifyAgentsChanged(ctx, notifyMgmtIDs)
		}
		_, _ = s.syncLocked(ctx, owner, computeForceSync())
	}()

	for _, pe := range edits {
		switch pe.file.AssetKind {
		case AssetKindAgentSoul:
			ag, ok := agentByActorID[pe.file.AgentActorID]
			if !ok {
				return ApplyResult{}, ErrNotFound
			}
			if err := s.backend.UpdateAgentSoul(ctx, owner, ag.Agent, *pe.soul); err != nil {
				return ApplyResult{}, err
			}
			if ag.Agent.AgentManagementID != "" {
				notifyMgmtIDs = append(notifyMgmtIDs, ag.Agent.AgentManagementID)
			}
		case AssetKindAgentMemory:
			ag, ok := agentByActorID[pe.file.AgentActorID]
			if !ok {
				return ApplyResult{}, ErrNotFound
			}
			var summaryPtr *string
			if pe.memory.HasSummary {
				sVal := pe.memory.Summary
				summaryPtr = &sVal
			}
			if err := s.backend.UpdateAgentMemory(ctx, owner, ag.Agent, ag.Memory.Revision, pe.memory.Memory, summaryPtr, "Applied local edit from Vault Mirror"); err != nil {
				return ApplyResult{}, err
			}
			if ag.Agent.AgentManagementID != "" {
				notifyMgmtIDs = append(notifyMgmtIDs, ag.Agent.AgentManagementID)
			}
		case AssetKindUserProfile:
			if !ws.HasProfile || ws.ProfileRevisionID == "" {
				return ApplyResult{}, ErrNotFound
			}
			if err := s.backend.UpdateUserProfile(ctx, owner, ws.ProfileRevisionID, pe.profileMD); err != nil {
				return ApplyResult{}, err
			}
		case AssetKindStyleProfile:
			if err := s.saveStyleProfileLocked(owner, pe.styleMD); err != nil {
				return ApplyResult{}, err
			}
		case AssetKindRules:
			if err := s.backend.UpdateRules(ctx, owner, pe.rules, ws.DeletedRules, "Applied local edit from Vault Mirror"); err != nil {
				return ApplyResult{}, err
			}
		}
		appliedPaths = append(appliedPaths, pe.path)
		appliedDiskSHA[pe.path] = pe.diskSHA
	}

	if len(notifyMgmtIDs) > 0 {
		slices.Sort(notifyMgmtIDs)
		notifyMgmtIDs = slices.Compact(notifyMgmtIDs)
		s.backend.NotifyAgentsChanged(ctx, notifyMgmtIDs)
	}

	syncRes, err := s.syncLocked(ctx, owner, computeForceSync())
	if err != nil {
		return ApplyResult{}, err
	}
	finishedCleanly = true
	return ApplyResult{
		SafetySnapshotID: safetySnap.ID,
		AppliedPaths:     appliedPaths,
		Conflicts:        []ApplyConflict{},
		BlockedSecrets:   []RedactionFinding{},
		Status:           syncRes.Status,
	}, nil
}

// DiscardLocalEdits overwrites specified local mirror files (or all modified ones)
// with the current authoritative TeamHub state.
func (s *Service) DiscardLocalEdits(ctx context.Context, accountID, tenantID string, paths []string) (DiscardResult, error) {
	opCtx, done, ok := s.beginOp(ctx)
	if !ok {
		return DiscardResult{}, ErrUnavailable
	}
	defer done()
	ctx = opCtx
	owner, err := s.backend.ResolveOwner(ctx, accountID, tenantID)
	if err != nil {
		return DiscardResult{}, err
	}
	unlock, err := s.lockOwnerCtx(ctx, owner)
	if err != nil {
		return DiscardResult{}, err
	}
	defer unlock()

	ws, err := s.backend.CollectWorkspace(ctx, owner)
	if err != nil {
		return DiscardResult{}, err
	}
	if err := s.opErr(ctx); err != nil {
		return DiscardResult{}, err
	}
	rendered, _, _, err := s.renderWorkspace(ws)
	if err != nil {
		return DiscardResult{}, err
	}
	if err := s.opErr(ctx); err != nil {
		return DiscardResult{}, err
	}
	mirrorDir := s.MirrorDirForOwner(owner.TenantID, owner.OwnerActorID)
	_, _, entries, err := InspectDisk(mirrorDir, rendered)
	if err != nil {
		return DiscardResult{}, err
	}

	forceMap := make(map[string]bool)
	restoredPaths := make([]string, 0)
	if len(paths) == 0 {
		for _, e := range entries {
			if e.SyncStatus != SyncStatusSynced && e.SyncStatus != SyncStatusRedactedReadOnly {
				forceMap[e.RelativePath] = true
				restoredPaths = append(restoredPaths, e.RelativePath)
			}
		}
	} else {
		for _, raw := range paths {
			clean, valErr := ValidateRelativePath(raw)
			if valErr != nil {
				return DiscardResult{}, valErr
			}
			forceMap[clean] = true
			restoredPaths = append(restoredPaths, clean)
		}
	}
	slices.Sort(restoredPaths)
	restoredPaths = slices.Compact(restoredPaths)
	if err := s.opErr(ctx); err != nil {
		return DiscardResult{}, err
	}

	syncRes, err := s.syncLocked(ctx, owner, forceMap)
	if err != nil {
		return DiscardResult{}, err
	}
	return DiscardResult{
		RestoredPaths: restoredPaths,
		Status:        syncRes.Status,
	}, nil
}

// ExportArchiveZIP builds a strictly redacted deterministic ZIP snapshot of the
// current mirror for Web-only browser download.
func (s *Service) ExportArchiveZIP(ctx context.Context, accountID, tenantID string) ([]byte, string, error) {
	opCtx, done, ok := s.beginOp(ctx)
	if !ok {
		return nil, "", ErrUnavailable
	}
	defer done()
	ctx = opCtx
	owner, err := s.backend.ResolveOwner(ctx, accountID, tenantID)
	if err != nil {
		return nil, "", err
	}
	ws, err := s.backend.CollectWorkspace(ctx, owner)
	if err != nil {
		return nil, "", err
	}
	rendered, agentDirs, redactions, err := s.renderWorkspace(ws)
	if err != nil {
		return nil, "", err
	}
	entries := make(map[string]ManifestEntry, len(rendered))
	for rel, f := range rendered {
		entries[rel] = ManifestEntry{
			RelativePath:     rel,
			AssetKind:        f.AssetKind,
			AgentActorID:     f.AgentActorID,
			AgentName:        f.AgentName,
			Editable:         f.Editable && !f.ApplyBackBlocked,
			ReadOnlyReason:   f.ReadOnlyReason,
			BaseRevision:     f.BaseRevision,
			SyncedSHA256:     f.SHA256,
			SizeBytes:        int64(len(f.Content)),
			RedactionCount:   len(f.Redactions),
			ApplyBackBlocked: f.ApplyBackBlocked,
			UpdatedAt:        f.UpdatedAt.UTC(),
		}
	}
	manifest := Manifest{
		SchemaVersion: ManifestSchemaVersion,
		TenantID:      owner.TenantID,
		OwnerActorID:  owner.OwnerActorID,
		SyncedAt:      s.now().UTC(),
		AgentDirs:     agentDirs,
		Entries:       entries,
		Redactions:    redactions,
	}
	data, _, err := BuildMirrorZIP(rendered, manifest)
	if err != nil {
		return nil, "", err
	}
	filename := fmt.Sprintf("linger-vault-mirror-%s.zip", s.now().UTC().Format("20060102-150405"))
	return data, filename, nil
}

// CapturePreMutationSnapshot records an automatic pre-change snapshot for a Human
// owner before an authoritative mutation runs. Failures are logged and never block
// regular TeamHub writes (except explicit pre_rollback / pre_mirror_apply which are fail-closed).
func (s *Service) CapturePreMutationSnapshot(ctx context.Context, accountID, tenantID string, trigger SnapshotTrigger, targetAgentActorID, note string) {
	if s == nil || s.recoveryRoot == "" {
		return
	}
	opCtx, done, ok := s.beginOp(ctx)
	if !ok {
		return
	}
	defer done()
	owner, err := s.backend.ResolveOwner(opCtx, accountID, tenantID)
	if err != nil {
		return
	}
	s.capturePreMutationForOwner(opCtx, owner, trigger, targetAgentActorID, note)
}

// CapturePreMutationForAgentManagementID captures a throttled pre-change snapshot
// before an autonomous runtime memory consolidation commits.
func (s *Service) CapturePreMutationForAgentManagementID(ctx context.Context, agentManagementID string, trigger SnapshotTrigger, note string) {
	if s == nil || s.recoveryRoot == "" || strings.TrimSpace(agentManagementID) == "" {
		return
	}
	opCtx, done, ok := s.beginOp(ctx)
	if !ok {
		return
	}
	defer done()
	owner, agentActorID, err := s.backend.ResolveOwnerByAgentManagementID(opCtx, agentManagementID)
	if err != nil {
		return
	}
	if !s.coordinator.ShouldCaptureRuntimeCommit(agentActorID, s.now().UTC()) {
		return
	}
	s.capturePreMutationForOwner(opCtx, owner, trigger, agentActorID, note)
}

// CapturePreMutationSnapshotByRoutineID resolves the authorized Human owner
// and target Agent for routineID before a Routine update or delete runs.
func (s *Service) CapturePreMutationSnapshotByRoutineID(ctx context.Context, accountID, routineID string, trigger SnapshotTrigger, note string) {
	if s == nil || s.recoveryRoot == "" || strings.TrimSpace(accountID) == "" || strings.TrimSpace(routineID) == "" {
		return
	}
	opCtx, done, ok := s.beginOp(ctx)
	if !ok {
		return
	}
	defer done()
	owner, targetAgentActorID, err := s.backend.ResolveRoutineTarget(opCtx, accountID, routineID)
	if err != nil {
		return
	}
	s.capturePreMutationForOwner(opCtx, owner, trigger, targetAgentActorID, note)
}

// ScheduleSync queues a coalesced debounced mirror sync for a Human owner.
func (s *Service) ScheduleSync(ctx context.Context, accountID, tenantID string) {
	if s == nil || s.mirrorRoot == "" {
		return
	}
	opCtx, done, ok := s.beginOp(ctx)
	if !ok {
		return
	}
	defer done()
	owner, err := s.backend.ResolveOwner(opCtx, accountID, tenantID)
	if err != nil {
		return
	}
	s.scheduleSyncForOwner(owner)
}

// ScheduleSyncForAgentManagementID queues a coalesced debounced mirror sync for
// the owner of an Agent after runtime memory consolidation.
func (s *Service) ScheduleSyncForAgentManagementID(ctx context.Context, agentManagementID string) {
	if s == nil || s.mirrorRoot == "" || strings.TrimSpace(agentManagementID) == "" {
		return
	}
	opCtx, done, ok := s.beginOp(ctx)
	if !ok {
		return
	}
	defer done()
	owner, _, err := s.backend.ResolveOwnerByAgentManagementID(opCtx, agentManagementID)
	if err != nil {
		return
	}
	s.scheduleSyncForOwner(owner)
}

func (s *Service) scheduleSyncForOwner(owner OwnerIdentity) {
	recoveryDir := s.RecoveryDirForOwner(owner.TenantID, owner.OwnerActorID)
	policy, err := LoadPolicy(recoveryDir)
	if err != nil {
		policy = DefaultPolicy()
	}
	if !policy.AutoSync {
		return
	}
	s.coordinator.Schedule(owner.TenantID, owner.OwnerActorID, time.Duration(policy.DebounceMS)*time.Millisecond)
}

func (s *Service) flushScheduledSync(ctx context.Context, tenantID, ownerActorID string) {
	if s.opErr(ctx) != nil {
		return
	}
	owner, err := s.backend.ResolveOwnerByActorID(ctx, tenantID, ownerActorID)
	if err != nil {
		return
	}
	unlock, err := s.lockOwnerCtx(ctx, owner)
	if err != nil {
		return
	}
	defer unlock()
	if _, err := s.syncLocked(ctx, owner, nil); err != nil && !errors.Is(err, context.Canceled) && s.logger != nil {
		s.logger.Warn("vaultmirror.scheduled_sync_failed", "tenant_id", tenantID, "owner_actor_id", ownerActorID, "error", err)
	}
}

func (s *Service) capturePreMutationForOwner(ctx context.Context, owner OwnerIdentity, trigger SnapshotTrigger, targetAgentActorID, note string) {
	unlock, err := s.lockOwnerCtx(ctx, owner)
	if err != nil {
		return
	}
	defer unlock()

	ws, err := s.backend.CollectWorkspace(ctx, owner)
	if err != nil {
		return
	}
	if s.opErr(ctx) != nil {
		return
	}
	rendered, _, redactions, err := s.renderWorkspace(ws)
	if err != nil {
		return
	}
	if s.opErr(ctx) != nil {
		return
	}
	files := mapValuesSorted(rendered)
	scope := ScopeWorkspace
	targetName := ""
	if strings.TrimSpace(targetAgentActorID) != "" {
		scope = ScopeAsset
		filtered := make([]RenderedFile, 0)
		for _, f := range files {
			if f.AgentActorID == targetAgentActorID {
				filtered = append(filtered, f)
				if targetName == "" {
					targetName = f.AgentName
				}
			}
		}
		if len(filtered) > 0 {
			files = filtered
		} else {
			scope = ScopeWorkspace
		}
	}
	recoveryDir := s.RecoveryDirForOwner(owner.TenantID, owner.OwnerActorID)
	policy, err := LoadPolicy(recoveryDir)
	if err != nil {
		policy = DefaultPolicy()
	}
	snapshotNow := s.now().UTC()
	if s.opErr(ctx) != nil {
		return
	}
	if _, _, err := WriteSnapshot(recoveryDir, WriteSnapshotInput{
		TenantID:           owner.TenantID,
		OwnerActorID:       owner.OwnerActorID,
		Trigger:            trigger,
		Scope:              scope,
		TargetAgentActorID: targetAgentActorID,
		TargetAgentName:    targetName,
		Note:               "",
		Files:              files,
		Redactions:         redactions,
		Now:                snapshotNow,
	}, policy); err != nil && s.logger != nil {
		s.logger.Warn("vaultmirror.capture_pre_mutation_failed", "trigger", trigger, "error", err)
	}
}

func (s *Service) syncLocked(ctx context.Context, owner OwnerIdentity, forceOverwrite map[string]bool) (SyncResult, error) {
	if err := s.opErr(ctx); err != nil {
		return SyncResult{}, err
	}
	ws, err := s.backend.CollectWorkspace(ctx, owner)
	if err != nil {
		return SyncResult{}, err
	}
	if err := s.opErr(ctx); err != nil {
		return SyncResult{}, err
	}
	rendered, agentDirs, redactions, err := s.renderWorkspace(ws)
	if err != nil {
		return SyncResult{}, err
	}
	if err := s.detectOutOfBandDreamingLocked(ctx, owner, ws, rendered, redactions); err != nil {
		return SyncResult{}, err
	}

	mirrorDir := s.MirrorDirForOwner(owner.TenantID, owner.OwnerActorID)
	syncNow := s.now().UTC()
	if err := s.opErr(ctx); err != nil {
		return SyncResult{}, err
	}
	outcome, err := SyncToDisk(mirrorDir, owner.TenantID, owner.OwnerActorID, rendered, agentDirs, redactions, forceOverwrite, syncNow)
	if err != nil {
		return SyncResult{}, err
	}
	_, _, entries, err := InspectDisk(mirrorDir, rendered)
	if err != nil {
		return SyncResult{}, err
	}
	status, err := s.statusLocked(ctx, owner, rendered, entries)
	if err != nil {
		return SyncResult{}, err
	}
	return SyncResult{
		Status:                 status,
		WrittenFiles:           outcome.WrittenFiles,
		UnchangedFiles:         outcome.UnchangedFiles,
		RemovedFiles:           outcome.RemovedFiles,
		PreservedExternalEdits: outcome.PreservedExternalEdits,
		Redactions:             redactions,
	}, nil
}

func (s *Service) statusLocked(ctx context.Context, owner OwnerIdentity, rendered map[string]RenderedFile, entries []TreeEntry) (MirrorStatus, error) {
	mirrorDir := s.MirrorDirForOwner(owner.TenantID, owner.OwnerActorID)
	recoveryDir := s.RecoveryDirForOwner(owner.TenantID, owner.OwnerActorID)
	policy, err := LoadPolicy(recoveryDir)
	if err != nil {
		policy = DefaultPolicy()
	}

	if rendered == nil {
		ws, wsErr := s.backend.CollectWorkspace(ctx, owner)
		if wsErr != nil {
			return MirrorStatus{}, wsErr
		}
		if err := s.opErr(ctx); err != nil {
			return MirrorStatus{}, err
		}
		var redactions []RedactionFinding
		rendered, _, redactions, err = s.renderWorkspace(ws)
		if err != nil {
			return MirrorStatus{}, err
		}
		if err := s.detectOutOfBandDreamingLocked(ctx, owner, ws, rendered, redactions); err != nil {
			return MirrorStatus{}, err
		}
	}
	manifest, hasManifest, inspected, err := InspectDisk(mirrorDir, rendered)
	if err != nil {
		return MirrorStatus{}, err
	}
	if entries == nil {
		entries = inspected
	}

	var totalMirrorBytes int64
	var pendingEdits, conflicts, redactionCount int
	for _, e := range entries {
		totalMirrorBytes += e.SizeBytes
		redactionCount += e.RedactionCount
		switch e.SyncStatus {
		case SyncStatusLocalModified:
			pendingEdits++
		case SyncStatusConflict:
			pendingEdits++
			conflicts++
		}
	}

	snapCount, recoveryBytes, _ := StorageStats(recoveryDir)
	status := MirrorStatus{
		TenantID:             owner.TenantID,
		OwnerActorID:         owner.OwnerActorID,
		IsLocalInstallation:  s.isLocalInstallation,
		AutoSync:             policy.AutoSync,
		FileCount:            len(entries),
		TotalMirrorBytes:     totalMirrorBytes,
		PendingExternalEdits: pendingEdits,
		ConflictCount:        conflicts,
		RedactionCount:       redactionCount,
		SnapshotCount:        snapCount,
		RecoveryTotalBytes:   recoveryBytes,
		Policy:               policy,
	}
	if s.isLocalInstallation {
		status.LocalMirrorPath = mirrorDir
		status.LocalRecoveryPath = recoveryDir
	}
	if hasManifest && !manifest.SyncedAt.IsZero() {
		ts := manifest.SyncedAt.UTC()
		status.LastSyncedAt = &ts
	}
	return status, nil
}

// detectOutOfBandDreamingLocked records a nightly_dreaming snapshot on-demand
// when proactive_guidelines.version moved directly in PG outside TeamHub HTTP handlers.
func (s *Service) detectOutOfBandDreamingLocked(ctx context.Context, owner OwnerIdentity, ws WorkspaceSnapshotData, rendered map[string]RenderedFile, redactions []RedactionFinding) error {
	if err := s.opErr(ctx); err != nil {
		return err
	}
	if ws.RulesVersion <= 0 {
		return nil
	}
	mirrorDir := s.MirrorDirForOwner(owner.TenantID, owner.OwnerActorID)
	manifest, hasManifest, err := ReadManifest(mirrorDir)
	if err != nil || !hasManifest {
		return s.opErr(ctx)
	}
	prevEntry, ok := manifest.Entries["profile/RULES.md"]
	if !ok || prevEntry.BaseRevision == "" {
		return s.opErr(ctx)
	}
	prevVersion, convErr := strconv.Atoi(prevEntry.BaseRevision)
	if convErr != nil || ws.RulesVersion <= prevVersion {
		return s.opErr(ctx)
	}
	rulesFile, ok := rendered["profile/RULES.md"]
	if !ok {
		return s.opErr(ctx)
	}
	recoveryDir := s.RecoveryDirForOwner(owner.TenantID, owner.OwnerActorID)
	// Distinguish normal human/app rule edits made while AutoSync was off or
	// before a debounced mirror flush from true out-of-band Nightly Dreaming:
	// if a pre_rules_edit / pre_mirror_apply / pre_rollback snapshot was already
	// captured for version ws.RulesVersion-1 (or after the manifest was written
	// covering this transition), do not misclassify it as nightly_dreaming.
	tracked, trackErr := s.hasTrackedRulesTransition(ctx, recoveryDir, prevVersion, ws.RulesVersion)
	if trackErr != nil {
		return trackErr
	}
	if tracked {
		return s.opErr(ctx)
	}
	policy, _ := LoadPolicy(recoveryDir)
	snapshotNow := s.now().UTC()
	if err := s.opErr(ctx); err != nil {
		return err
	}
	_, _, _ = WriteSnapshot(recoveryDir, WriteSnapshotInput{
		TenantID:     owner.TenantID,
		OwnerActorID: owner.OwnerActorID,
		Trigger:      TriggerNightlyDreaming,
		Scope:        ScopeAsset,
		Note:         "",
		Files:        []RenderedFile{rulesFile},
		Redactions:   redactions,
		Now:          snapshotNow,
	}, policy)
	return nil
}

func (s *Service) hasTrackedRulesTransition(ctx context.Context, recoveryDir string, prevVersion, liveVersion int) (bool, error) {
	if err := s.opErr(ctx); err != nil {
		return false, err
	}
	summaries, err := readSnapshotIndex(recoveryDir)
	if err != nil || len(summaries) == 0 {
		return false, s.opErr(ctx)
	}
	// Inspect the most recent snapshots (newest-first) for a handled pre-mutation
	// snapshot captured at liveVersion-1 (or an already-recorded nightly_dreaming
	// snapshot at liveVersion).
	limit := min(len(summaries), 25)
	for _, summary := range summaries[:limit] {
		if err := s.opErr(ctx); err != nil {
			return false, err
		}
		switch summary.Trigger {
		case TriggerPreRulesEdit, TriggerPreMirrorApply, TriggerPreRollback, TriggerNightlyDreaming:
		default:
			continue
		}
		m, mErr := GetSnapshot(recoveryDir, summary.ID)
		if mErr != nil {
			continue
		}
		for _, entry := range m.Entries {
			if entry.RelativePath != "profile/RULES.md" || entry.BaseRevision == "" {
				continue
			}
			rev, convErr := strconv.Atoi(entry.BaseRevision)
			if convErr != nil {
				continue
			}
			if summary.Trigger == TriggerNightlyDreaming && rev == liveVersion {
				return true, nil
			}
			if summary.Trigger != TriggerNightlyDreaming && rev >= prevVersion && rev >= liveVersion-1 {
				return true, nil
			}
		}
	}
	return false, s.opErr(ctx)
}

func (s *Service) renderWorkspace(ws WorkspaceSnapshotData) (map[string]RenderedFile, map[string]string, []RedactionFinding, error) {
	desired := make(map[string]RenderedFile)
	agentDirs := make(map[string]string, len(ws.Agents))
	allRedactions := make([]RedactionFinding, 0)
	now := s.now().UTC()

	addFile := func(f RenderedFile) {
		redactedText, findings := RedactContent(f.RelativePath, string(f.Content))
		f.Content = []byte(redactedText)
		f.SHA256 = sha256Hex(f.Content)
		if len(f.StructuredJSON) > 0 {
			redactedJSON, jsonFindings := RedactContent(f.RelativePath, string(f.StructuredJSON))
			f.StructuredJSON = []byte(redactedJSON)
			f.StructuredSHA256 = sha256Hex(f.StructuredJSON)
			findings = append(findings, jsonFindings...)
		}
		if len(findings) > 0 {
			f.Redactions = findings
			f.ApplyBackBlocked = true
			f.Editable = false
			f.ReadOnlyReason = "redacted_secret"
			allRedactions = append(allRedactions, findings...)
		}
		if f.UpdatedAt.IsZero() {
			f.UpdatedAt = now
		}
		desired[f.RelativePath] = f
	}

	// README.md
	addFile(RenderedFile{
		RelativePath:   ReadmeFilename,
		AssetKind:      AssetKindReadme,
		Editable:       false,
		ReadOnlyReason: "generated_guide",
		Content:        []byte(RenderReadmeMarkdown()),
		UpdatedAt:      now,
	})

	// profile/USER_PROFILE.md
	if ws.HasProfile {
		profileDoc, err := RenderUserProfile(ws.Owner.OwnerActorID, ws.ProfileRevisionID, ws.ProfileMarkdown, ws.ProfileUpdatedAt)
		if err != nil {
			return nil, nil, nil, err
		}
		addFile(RenderedFile{
			RelativePath: "profile/USER_PROFILE.md",
			AssetKind:    AssetKindUserProfile,
			Editable:     true,
			BaseRevision: ws.ProfileRevisionID,
			Content:      []byte(profileDoc),
			UpdatedAt:    ws.ProfileUpdatedAt,
		})
	}

	// profile/style-profile.md (owner-local writing style profile, zero SQL migrations)
	styleBody, styleUpdated, hasStyle, styleErr := s.loadStyleProfileLocked(ws.Owner)
	if styleErr != nil {
		return nil, nil, nil, styleErr
	}
	if hasStyle {
		styleDoc, err := RenderStyleProfile(ws.Owner.OwnerActorID, styleBody, styleUpdated)
		if err != nil {
			return nil, nil, nil, err
		}
		addFile(RenderedFile{
			RelativePath: StyleProfileRelativePath,
			AssetKind:    AssetKindStyleProfile,
			Editable:     true,
			BaseRevision: styleUpdated.UTC().Format(time.RFC3339Nano),
			Content:      []byte(styleDoc),
			UpdatedAt:    styleUpdated,
		})
	}

	// profile/RULES.md
	rulesDoc, err := RenderRulesMarkdown(ws.Owner.OwnerActorID, ws.RulesVersion, ws.Rules)
	if err != nil {
		return nil, nil, nil, err
	}
	rulesPayloadBytes, err := json.Marshal(RulesSnapshotPayload{
		Version:      ws.RulesVersion,
		Rules:        ws.Rules,
		DeletedRules: ws.DeletedRules,
	})
	if err != nil {
		return nil, nil, nil, err
	}
	addFile(RenderedFile{
		RelativePath:   "profile/RULES.md",
		AssetKind:      AssetKindRules,
		Editable:       true,
		BaseRevision:   strconv.Itoa(ws.RulesVersion),
		Content:        []byte(rulesDoc),
		StructuredJSON: rulesPayloadBytes,
		UpdatedAt:      now,
	})

	// agents/<dir>/*
	for _, ag := range ws.Agents {
		dirName := SafeAgentDirName(ag.Agent.DisplayName, ag.Agent.ActorID)
		agentDirs[ag.Agent.ActorID] = dirName
		prefix := "agents/" + dirName

		// SOUL.md
		soulDoc, soulEditable, soulReadOnly, err := RenderAgentSoul(ag.Agent)
		if err != nil {
			return nil, nil, nil, err
		}
		addFile(RenderedFile{
			RelativePath:   prefix + "/SOUL.md",
			AssetKind:      AssetKindAgentSoul,
			AgentActorID:   ag.Agent.ActorID,
			AgentName:      ag.Agent.DisplayName,
			Editable:       soulEditable,
			ReadOnlyReason: soulReadOnly,
			BaseRevision:   strconv.FormatInt(ag.Agent.ConfigurationRevision, 10),
			Content:        []byte(soulDoc),
			UpdatedAt:      ag.Agent.UpdatedAt,
		})

		// MEMORY.md & journal/YYYY-MM.md
		if ag.HasMemory {
			memDoc, memEditable, memReadOnly, err := RenderAgentMemory(ag.Agent, ag.Memory)
			if err != nil {
				return nil, nil, nil, err
			}
			memUpdated := ag.Agent.UpdatedAt
			if ag.Memory.UpdatedAt != nil && !ag.Memory.UpdatedAt.IsZero() {
				memUpdated = ag.Memory.UpdatedAt.UTC()
			}
			addFile(RenderedFile{
				RelativePath:   prefix + "/MEMORY.md",
				AssetKind:      AssetKindAgentMemory,
				AgentActorID:   ag.Agent.ActorID,
				AgentName:      ag.Agent.DisplayName,
				Editable:       memEditable,
				ReadOnlyReason: memReadOnly,
				BaseRevision:   strconv.Itoa(ag.Memory.Revision),
				Content:        []byte(memDoc),
				UpdatedAt:      memUpdated,
			})
			for _, jm := range ag.Memory.JournalMonths {
				if strings.TrimSpace(jm.Month) == "" || strings.TrimSpace(jm.Markdown) == "" {
					continue
				}
				jPath := prefix + "/journal/" + strings.TrimSpace(jm.Month) + ".md"
				if _, valErr := ValidateRelativePath(jPath); valErr != nil {
					continue
				}
				addFile(RenderedFile{
					RelativePath:   jPath,
					AssetKind:      AssetKindJournal,
					AgentActorID:   ag.Agent.ActorID,
					AgentName:      ag.Agent.DisplayName,
					Editable:       false,
					ReadOnlyReason: "derived_work_journal",
					Content:        []byte(jm.Markdown),
					UpdatedAt:      memUpdated,
				})
			}
		}

		// routines.yaml
		if len(ag.Routines) > 0 {
			rYAML, rJSON, err := RenderRoutinesYAML(ag.Routines)
			if err != nil {
				return nil, nil, nil, err
			}
			addFile(RenderedFile{
				RelativePath:   prefix + "/routines.yaml",
				AssetKind:      AssetKindRoutines,
				AgentActorID:   ag.Agent.ActorID,
				AgentName:      ag.Agent.DisplayName,
				Editable:       false,
				ReadOnlyReason: "managed_in_linger_ui",
				Content:        []byte(rYAML),
				StructuredJSON: rJSON,
				UpdatedAt:      ag.Agent.UpdatedAt,
			})
		}

		// look_around.yaml
		if ag.HasLookAround {
			laYAML, laJSON, err := RenderLookAroundYAML(ag.LookAround)
			if err != nil {
				return nil, nil, nil, err
			}
			addFile(RenderedFile{
				RelativePath:   prefix + "/look_around.yaml",
				AssetKind:      AssetKindLookAround,
				AgentActorID:   ag.Agent.ActorID,
				AgentName:      ag.Agent.DisplayName,
				Editable:       false,
				ReadOnlyReason: "managed_in_linger_ui",
				Content:        []byte(laYAML),
				StructuredJSON: laJSON,
				UpdatedAt:      ag.Agent.UpdatedAt,
			})
		}

		// mcps.yaml
		if len(ag.MCPServers) > 0 || len(ag.SharedMCPServers) > 0 || !ag.InheritSharedMCPs {
			mYAML, mJSON, err := RenderMCPsYAML(ag.InheritSharedMCPs, ag.MCPServers, ag.SharedMCPServers)
			if err != nil {
				return nil, nil, nil, err
			}
			addFile(RenderedFile{
				RelativePath:   prefix + "/mcps.yaml",
				AssetKind:      AssetKindMCPs,
				AgentActorID:   ag.Agent.ActorID,
				AgentName:      ag.Agent.DisplayName,
				Editable:       false,
				ReadOnlyReason: "redacted_mcp_declarations",
				Content:        []byte(mYAML),
				StructuredJSON: mJSON,
				UpdatedAt:      ag.Agent.UpdatedAt,
			})
		}

		// connectors.yaml
		if len(ag.ConnectedApps) > 0 || len(ag.Webhooks) > 0 {
			cYAML, err := RenderConnectorsYAML(ag.ConnectedApps, ag.Webhooks)
			if err != nil {
				return nil, nil, nil, err
			}
			addFile(RenderedFile{
				RelativePath:   prefix + "/connectors.yaml",
				AssetKind:      AssetKindConnectors,
				AgentActorID:   ag.Agent.ActorID,
				AgentName:      ag.Agent.DisplayName,
				Editable:       false,
				ReadOnlyReason: "redacted_connector_names",
				Content:        []byte(cYAML),
				UpdatedAt:      ag.Agent.UpdatedAt,
			})
		}

		// skills/<slug>/*
		for _, sk := range ag.Skills {
			if !safeSkillDirPattern.MatchString(sk.Name) {
				continue
			}
			fileNames := make([]string, 0, len(sk.Files))
			for rel := range sk.Files {
				fileNames = append(fileNames, rel)
			}
			slices.Sort(fileNames)
			for _, rel := range fileNames {
				if IsSensitiveFilename(rel) {
					continue
				}
				fullRel := prefix + "/skills/" + sk.Name + "/" + rel
				cleanRel, valErr := ValidateRelativePath(fullRel)
				if valErr != nil {
					continue
				}
				addFile(RenderedFile{
					RelativePath:   cleanRel,
					AssetKind:      AssetKindSkillFile,
					AgentActorID:   ag.Agent.ActorID,
					AgentName:      ag.Agent.DisplayName,
					Editable:       false,
					ReadOnlyReason: "sealed_skill_package",
					BaseRevision:   sk.ManifestVersion,
					Content:        sk.Files[rel],
					UpdatedAt:      ag.Agent.UpdatedAt,
				})
			}
		}
	}

	return desired, agentDirs, allRedactions, nil
}

func mapValuesSorted(m map[string]RenderedFile) []RenderedFile {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	out := make([]RenderedFile, 0, len(keys))
	for _, k := range keys {
		out = append(out, m[k])
	}
	return out
}

func sanitizeDirSegment(raw string) string {
	clean := strings.TrimSpace(raw)
	if clean == "" {
		return "unknown"
	}
	var b strings.Builder
	for _, r := range clean {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	res := b.String()
	if res == "" || res == "." || res == ".." {
		return "unknown"
	}
	return res
}
