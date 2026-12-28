package vaultmirror

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
)

// ListSnapshots lists recovery snapshots newest first with cursor pagination.
func (s *Service) ListSnapshots(ctx context.Context, accountID, tenantID string, filter SnapshotListFilter) (SnapshotListPage, error) {
	opCtx, done, ok := s.beginOp(ctx)
	if !ok {
		return SnapshotListPage{}, ErrUnavailable
	}
	defer done()
	owner, err := s.backend.ResolveOwner(opCtx, accountID, tenantID)
	if err != nil {
		return SnapshotListPage{}, err
	}
	unlock, err := s.lockOwnerCtx(opCtx, owner)
	if err != nil {
		return SnapshotListPage{}, err
	}
	defer unlock()
	return ListSnapshots(s.RecoveryDirForOwner(owner.TenantID, owner.OwnerActorID), filter)
}

// CreateManualSnapshot creates an explicit user-triggered snapshot with an optional note.
func (s *Service) CreateManualSnapshot(ctx context.Context, accountID, tenantID, note, agentActorID string) (SnapshotDetail, error) {
	opCtx, done, ok := s.beginOp(ctx)
	if !ok {
		return SnapshotDetail{}, ErrUnavailable
	}
	defer done()
	ctx = opCtx
	owner, err := s.backend.ResolveOwner(ctx, accountID, tenantID)
	if err != nil {
		return SnapshotDetail{}, err
	}
	unlock, err := s.lockOwnerCtx(ctx, owner)
	if err != nil {
		return SnapshotDetail{}, err
	}
	defer unlock()

	ws, err := s.backend.CollectWorkspace(ctx, owner)
	if err != nil {
		return SnapshotDetail{}, err
	}
	if err := s.opErr(ctx); err != nil {
		return SnapshotDetail{}, err
	}
	rendered, _, redactions, err := s.renderWorkspace(ws)
	if err != nil {
		return SnapshotDetail{}, err
	}
	if err := s.opErr(ctx); err != nil {
		return SnapshotDetail{}, err
	}
	files := mapValuesSorted(rendered)
	scope := ScopeWorkspace
	targetName := ""
	if strings.TrimSpace(agentActorID) != "" {
		scope = ScopeAsset
		filtered := make([]RenderedFile, 0)
		for _, f := range files {
			if f.AgentActorID == agentActorID {
				filtered = append(filtered, f)
				if targetName == "" {
					targetName = f.AgentName
				}
			}
		}
		if len(filtered) == 0 {
			return SnapshotDetail{}, ErrNotFound
		}
		files = filtered
	}
	recoveryDir := s.RecoveryDirForOwner(owner.TenantID, owner.OwnerActorID)
	policy, err := LoadPolicy(recoveryDir)
	if err != nil {
		return SnapshotDetail{}, err
	}
	snapshotNow := s.now().UTC()
	if err := s.opErr(ctx); err != nil {
		return SnapshotDetail{}, err
	}
	manifest, _, err := WriteSnapshot(recoveryDir, WriteSnapshotInput{
		TenantID:           owner.TenantID,
		OwnerActorID:       owner.OwnerActorID,
		Trigger:            TriggerManual,
		Scope:              scope,
		TargetAgentActorID: agentActorID,
		TargetAgentName:    targetName,
		Note:               note,
		Files:              files,
		Redactions:         redactions,
		Now:                snapshotNow,
	}, policy)
	if err != nil {
		return SnapshotDetail{}, err
	}
	return SnapshotDetail{Summary: summaryFromManifest(manifest), Entries: manifest.Entries}, nil
}

// GetSnapshotDetail loads full metadata and asset entries for one snapshot.
func (s *Service) GetSnapshotDetail(ctx context.Context, accountID, tenantID, snapshotID string) (SnapshotDetail, error) {
	opCtx, done, ok := s.beginOp(ctx)
	if !ok {
		return SnapshotDetail{}, ErrUnavailable
	}
	defer done()
	owner, err := s.backend.ResolveOwner(opCtx, accountID, tenantID)
	if err != nil {
		return SnapshotDetail{}, err
	}
	unlock, err := s.lockOwnerCtx(opCtx, owner)
	if err != nil {
		return SnapshotDetail{}, err
	}
	defer unlock()
	m, err := GetSnapshot(s.RecoveryDirForOwner(owner.TenantID, owner.OwnerActorID), snapshotID)
	if err != nil {
		return SnapshotDetail{}, err
	}
	return SnapshotDetail{Summary: summaryFromManifest(m), Entries: m.Entries}, nil
}

// UpdateSnapshot updates a snapshot's note and/or pinned flag.
func (s *Service) UpdateSnapshot(ctx context.Context, accountID, tenantID, snapshotID string, note *string, pinned *bool) (SnapshotDetail, error) {
	opCtx, done, ok := s.beginOp(ctx)
	if !ok {
		return SnapshotDetail{}, ErrUnavailable
	}
	defer done()
	owner, err := s.backend.ResolveOwner(opCtx, accountID, tenantID)
	if err != nil {
		return SnapshotDetail{}, err
	}
	unlock, err := s.lockOwnerCtx(opCtx, owner)
	if err != nil {
		return SnapshotDetail{}, err
	}
	defer unlock()
	m, err := UpdateSnapshotMeta(s.RecoveryDirForOwner(owner.TenantID, owner.OwnerActorID), snapshotID, note, pinned)
	if err != nil {
		return SnapshotDetail{}, err
	}
	return SnapshotDetail{Summary: summaryFromManifest(m), Entries: m.Entries}, nil
}

// DeleteSnapshot removes a snapshot and sweeps unreferenced CAS blobs.
func (s *Service) DeleteSnapshot(ctx context.Context, accountID, tenantID, snapshotID string) error {
	opCtx, done, ok := s.beginOp(ctx)
	if !ok {
		return ErrUnavailable
	}
	defer done()
	owner, err := s.backend.ResolveOwner(opCtx, accountID, tenantID)
	if err != nil {
		return err
	}
	unlock, err := s.lockOwnerCtx(opCtx, owner)
	if err != nil {
		return err
	}
	defer unlock()
	return DeleteSnapshot(s.RecoveryDirForOwner(owner.TenantID, owner.OwnerActorID), snapshotID)
}

// DiffSnapshot computes unified line-level diffs comparing a snapshot against
// current live authority (compareTo == "" or "current") or another snapshot ID.
func (s *Service) DiffSnapshot(ctx context.Context, accountID, tenantID, snapshotID, compareTo, pathFilter string) (SnapshotDiffResult, error) {
	opCtx, done, ok := s.beginOp(ctx)
	if !ok {
		return SnapshotDiffResult{}, ErrUnavailable
	}
	defer done()
	ctx = opCtx
	owner, err := s.backend.ResolveOwner(ctx, accountID, tenantID)
	if err != nil {
		return SnapshotDiffResult{}, err
	}
	unlock, err := s.lockOwnerCtx(ctx, owner)
	if err != nil {
		return SnapshotDiffResult{}, err
	}
	defer unlock()

	recoveryDir := s.RecoveryDirForOwner(owner.TenantID, owner.OwnerActorID)
	snap, err := GetSnapshot(recoveryDir, snapshotID)
	if err != nil {
		return SnapshotDiffResult{}, err
	}
	targetMap := make(map[string]struct {
		content   string
		assetKind AssetKind
		agentID   string
		agentName string
	})
	compareLabel := "current"
	if strings.TrimSpace(compareTo) == "" || compareTo == "current" {
		ws, wsErr := s.backend.CollectWorkspace(ctx, owner)
		if wsErr != nil {
			return SnapshotDiffResult{}, wsErr
		}
		rendered, _, _, rErr := s.renderWorkspace(ws)
		if rErr != nil {
			return SnapshotDiffResult{}, rErr
		}
		for rel, f := range rendered {
			if rel == ReadmeFilename || rel == ManifestFilename {
				continue
			}
			targetMap[rel] = struct {
				content   string
				assetKind AssetKind
				agentID   string
				agentName string
			}{
				content:   string(f.Content),
				assetKind: f.AssetKind,
				agentID:   f.AgentActorID,
				agentName: f.AgentName,
			}
		}
	} else {
		compareLabel = compareTo
		other, otherErr := GetSnapshot(recoveryDir, compareTo)
		if otherErr != nil {
			return SnapshotDiffResult{}, otherErr
		}
		for _, e := range other.Entries {
			raw, bErr := ReadBlob(recoveryDir, e.ContentSHA256)
			if bErr != nil {
				return SnapshotDiffResult{}, bErr
			}
			targetMap[e.RelativePath] = struct {
				content   string
				assetKind AssetKind
				agentID   string
				agentName string
			}{
				content:   string(raw),
				assetKind: e.AssetKind,
				agentID:   e.AgentActorID,
				agentName: e.AgentName,
			}
		}
	}

	snapByPath := make(map[string]SnapshotEntry, len(snap.Entries))
	allPaths := make(map[string]struct{}, len(snap.Entries)+len(targetMap))
	for _, e := range snap.Entries {
		snapByPath[e.RelativePath] = e
		allPaths[e.RelativePath] = struct{}{}
	}
	for p := range targetMap {
		if snap.Scope == ScopeWorkspace {
			allPaths[p] = struct{}{}
		}
	}
	sortedPaths := make([]string, 0, len(allPaths))
	for p := range allPaths {
		if pathFilter != "" && p != pathFilter {
			continue
		}
		sortedPaths = append(sortedPaths, p)
	}
	slices.Sort(sortedPaths)

	files := make([]FileDiff, 0)
	addedTotal := 0
	removedTotal := 0
	for _, rel := range sortedPaths {
		sEntry, inSnap := snapByPath[rel]
		tEntry, inTarget := targetMap[rel]

		var snapContent string
		if inSnap {
			raw, bErr := ReadBlob(recoveryDir, sEntry.ContentSHA256)
			if bErr != nil {
				return SnapshotDiffResult{}, bErr
			}
			snapContent = string(raw)
		}
		targetContent := tEntry.content

		if inSnap && inTarget && snapContent == targetContent {
			continue
		}
		hunks, addedLines, removedLines, truncated := ComputeLineDiff(targetContent, snapContent, 3)
		status := "modified"
		if !inTarget && inSnap {
			status = "added"
		} else if inTarget && !inSnap {
			status = "removed"
		}
		kind := sEntry.AssetKind
		agentID := sEntry.AgentActorID
		agentName := sEntry.AgentName
		if !inSnap {
			kind = tEntry.assetKind
			agentID = tEntry.agentID
			agentName = tEntry.agentName
		}
		files = append(files, FileDiff{
			RelativePath: rel,
			AssetKind:    kind,
			AgentActorID: agentID,
			AgentName:    agentName,
			Status:       status,
			AddedLines:   addedLines,
			RemovedLines: removedLines,
			Truncated:    truncated,
			Hunks:        hunks,
		})
		addedTotal += addedLines
		removedTotal += removedLines
	}
	return SnapshotDiffResult{
		SnapshotID:   snapshotID,
		CompareTo:    compareLabel,
		Files:        files,
		AddedTotal:   addedTotal,
		RemovedTotal: removedTotal,
	}, nil
}

// RestoreSnapshot executes the 5-step reversible Time Machine rollback:
// 1. Fail-Closed pre_rollback safety snapshot of current live state;
// 2. Read & SHA-256-verify target snapshot blobs;
// 3. Restore authoritative TeamHub entities;
// 4. Refresh local disk mirror immediately;
// 5. Notify daemon via NotifyAgentRegistrationsChanged so runtime re-projects.
func (s *Service) RestoreSnapshot(ctx context.Context, accountID, tenantID, snapshotID string, paths []string, agentActorID string) (RestoreResult, error) {
	opCtx, done, ok := s.beginOp(ctx)
	if !ok {
		return RestoreResult{}, ErrUnavailable
	}
	defer done()
	ctx = opCtx
	owner, err := s.backend.ResolveOwner(ctx, accountID, tenantID)
	if err != nil {
		return RestoreResult{}, err
	}
	unlock, err := s.lockOwnerCtx(ctx, owner)
	if err != nil {
		return RestoreResult{}, err
	}
	defer unlock()

	recoveryDir := s.RecoveryDirForOwner(owner.TenantID, owner.OwnerActorID)
	snap, err := GetSnapshot(recoveryDir, snapshotID)
	if err != nil {
		return RestoreResult{}, err
	}

	pathFilter := make(map[string]bool, len(paths))
	for _, p := range paths {
		clean, valErr := ValidateRelativePath(p)
		if valErr != nil {
			return RestoreResult{}, valErr
		}
		pathFilter[clean] = true
	}

	// Pre-read and SHA-256-verify all blobs needed from the target snapshot
	// BEFORE Step 1 WriteSnapshot triggers retention pruning / blob GC.
	type preloadedEntry struct {
		entry      SnapshotEntry
		rawContent []byte
		rawStruct  []byte
	}
	selectedEntries := make([]preloadedEntry, 0, len(snap.Entries))
	skippedItems := make([]RestoreSkippedItem, 0)
	for _, entry := range snap.Entries {
		if len(pathFilter) > 0 && !pathFilter[entry.RelativePath] {
			continue
		}
		if agentActorID != "" && entry.AgentActorID != agentActorID {
			continue
		}
		if !entry.Restorable {
			reason := entry.ReadOnlyReason
			if reason == "" {
				reason = "read_only_asset"
			}
			skippedItems = append(skippedItems, RestoreSkippedItem{
				RelativePath: entry.RelativePath,
				Reason:       reason,
			})
			continue
		}
		rawContent, bErr := ReadBlob(recoveryDir, entry.ContentSHA256)
		if bErr != nil {
			return RestoreResult{}, bErr
		}
		var rawStruct []byte
		if entry.StructuredSHA256 != "" {
			rawStruct, bErr = ReadBlob(recoveryDir, entry.StructuredSHA256)
			if bErr != nil {
				return RestoreResult{}, bErr
			}
		}
		selectedEntries = append(selectedEntries, preloadedEntry{
			entry:      entry,
			rawContent: rawContent,
			rawStruct:  rawStruct,
		})
	}

	ws, err := s.backend.CollectWorkspace(ctx, owner)
	if err != nil {
		return RestoreResult{}, err
	}
	if err := s.opErr(ctx); err != nil {
		return RestoreResult{}, err
	}
	liveRendered, _, liveRedactions, err := s.renderWorkspace(ws)
	if err != nil {
		return RestoreResult{}, err
	}
	if err := s.opErr(ctx); err != nil {
		return RestoreResult{}, err
	}

	// Step 1: Mandatory Fail-Closed pre_rollback safety snapshot so the rollback
	// itself is 100% reversible with one click. Retention pruning explicitly
	// protects both safetySnap.ID and RestoredFromSnapshotID.
	policy, err := LoadPolicy(recoveryDir)
	if err != nil {
		return RestoreResult{}, err
	}
	safetyFiles := mapValuesSorted(liveRendered)
	safetyNow := s.now().UTC()
	if err := s.opErr(ctx); err != nil {
		return RestoreResult{}, err
	}
	safetySnap, _, err := WriteSnapshot(recoveryDir, WriteSnapshotInput{
		TenantID:               owner.TenantID,
		OwnerActorID:           owner.OwnerActorID,
		Trigger:                TriggerPreRollback,
		Scope:                  ScopeWorkspace,
		RestoredFromSnapshotID: snapshotID,
		Note:                   "",
		Files:                  safetyFiles,
		Redactions:             liveRedactions,
		Now:                    safetyNow,
	}, policy)
	if err != nil {
		return RestoreResult{}, fmt.Errorf("create mandatory pre_rollback safety snapshot: %w", err)
	}

	agentByActorID := make(map[string]AgentWorkspaceData, len(ws.Agents))
	for _, ag := range ws.Agents {
		agentByActorID[ag.Agent.ActorID] = ag
	}

	appliedPaths := make([]string, 0)
	forceMirror := make(map[string]bool)
	notifyMgmtIDs := make([]string, 0)
	finishedCleanly := false
	defer func() {
		if finishedCleanly || len(appliedPaths) == 0 {
			return
		}
		// Partial restore succeeded for earlier entries before an error: still
		// re-sync mirror and notify daemons so authority, disk, and runtime stay aligned.
		_, _ = s.syncLocked(ctx, owner, forceMirror)
		if len(notifyMgmtIDs) > 0 {
			slices.Sort(notifyMgmtIDs)
			notifyMgmtIDs = slices.Compact(notifyMgmtIDs)
			s.backend.NotifyAgentsChanged(ctx, notifyMgmtIDs)
		}
	}()

	// Step 2 & 3: Restore each pre-verified entry into authoritative TeamHub state.
	for _, item := range selectedEntries {
		entry := item.entry
		rawContent := item.rawContent
		rawStruct := item.rawStruct

		if entry.AssetKind != AssetKindMCPs && ContainsRedactionPlaceholder(string(rawContent)) {
			skippedItems = append(skippedItems, RestoreSkippedItem{
				RelativePath: entry.RelativePath,
				Reason:       "redacted_secret",
			})
			continue
		}

		switch entry.AssetKind {
		case AssetKindAgentSoul:
			ag, ok := agentByActorID[entry.AgentActorID]
			if !ok {
				skippedItems = append(skippedItems, RestoreSkippedItem{RelativePath: entry.RelativePath, Reason: "agent_not_found"})
				continue
			}
			if ag.Agent.AgentType == "anotherme" {
				skippedItems = append(skippedItems, RestoreSkippedItem{RelativePath: entry.RelativePath, Reason: "anotherme_system_managed"})
				continue
			}
			if ag.Agent.Status != "active" {
				skippedItems = append(skippedItems, RestoreSkippedItem{RelativePath: entry.RelativePath, Reason: "agent_archived"})
				continue
			}
			parsed, parseErr := ParseAgentSoul(string(rawContent))
			if parseErr != nil {
				skippedItems = append(skippedItems, RestoreSkippedItem{RelativePath: entry.RelativePath, Reason: "invalid_soul_snapshot"})
				continue
			}
			// Explicit full-field restore: omitted optional YAML keys clear back to empty string.
			parsed.HasDescription = true
			parsed.HasHelperRule = true
			if err := s.backend.UpdateAgentSoul(ctx, owner, ag.Agent, parsed); err != nil {
				return RestoreResult{}, err
			}
			appliedPaths = append(appliedPaths, entry.RelativePath)
			forceMirror[entry.RelativePath] = true
			if ag.Agent.AgentManagementID != "" {
				notifyMgmtIDs = append(notifyMgmtIDs, ag.Agent.AgentManagementID)
			}

		case AssetKindAgentMemory:
			ag, ok := agentByActorID[entry.AgentActorID]
			if !ok {
				skippedItems = append(skippedItems, RestoreSkippedItem{RelativePath: entry.RelativePath, Reason: "agent_not_found"})
				continue
			}
			if ag.Agent.Status != "active" {
				skippedItems = append(skippedItems, RestoreSkippedItem{RelativePath: entry.RelativePath, Reason: "agent_archived"})
				continue
			}
			parsed, parseErr := ParseAgentMemory(string(rawContent))
			if parseErr != nil {
				skippedItems = append(skippedItems, RestoreSkippedItem{RelativePath: entry.RelativePath, Reason: "invalid_memory_snapshot"})
				continue
			}
			// Explicit summary restore so rolling back to an empty summary clears it.
			summaryVal := parsed.Summary
			summaryPtr := &summaryVal
			if err := s.backend.UpdateAgentMemory(ctx, owner, ag.Agent, ag.Memory.Revision, parsed.Memory, summaryPtr, "Restored from recovery snapshot "+snapshotID); err != nil {
				return RestoreResult{}, err
			}
			appliedPaths = append(appliedPaths, entry.RelativePath)
			forceMirror[entry.RelativePath] = true
			if ag.Agent.AgentManagementID != "" {
				notifyMgmtIDs = append(notifyMgmtIDs, ag.Agent.AgentManagementID)
			}

		case AssetKindUserProfile:
			if !ws.HasProfile || ws.ProfileRevisionID == "" {
				skippedItems = append(skippedItems, RestoreSkippedItem{RelativePath: entry.RelativePath, Reason: "profile_not_initialized"})
				continue
			}
			md, parseErr := ParseUserProfile(string(rawContent))
			if parseErr != nil {
				skippedItems = append(skippedItems, RestoreSkippedItem{RelativePath: entry.RelativePath, Reason: "invalid_profile_snapshot"})
				continue
			}
			if err := s.backend.UpdateUserProfile(ctx, owner, ws.ProfileRevisionID, md); err != nil {
				return RestoreResult{}, err
			}
			appliedPaths = append(appliedPaths, entry.RelativePath)
			forceMirror[entry.RelativePath] = true

		case AssetKindStyleProfile:
			md, parseErr := ParseStyleProfile(string(rawContent))
			if parseErr != nil {
				skippedItems = append(skippedItems, RestoreSkippedItem{RelativePath: entry.RelativePath, Reason: "invalid_style_profile_snapshot"})
				continue
			}
			if err := s.saveStyleProfileLocked(owner, md); err != nil {
				return RestoreResult{}, err
			}
			appliedPaths = append(appliedPaths, entry.RelativePath)
			forceMirror[entry.RelativePath] = true

		case AssetKindRules:
			if len(rawStruct) > 0 {
				var payload RulesSnapshotPayload
				if err := json.Unmarshal(rawStruct, &payload); err != nil {
					return RestoreResult{}, err
				}
				if err := s.backend.UpdateRules(ctx, owner, payload.Rules, payload.DeletedRules, "Restored from recovery snapshot "+snapshotID); err != nil {
					return RestoreResult{}, err
				}
			} else {
				rules, parseErr := ParseRulesMarkdown(string(rawContent), ws.Rules)
				if parseErr != nil {
					return RestoreResult{}, parseErr
				}
				if err := s.backend.UpdateRules(ctx, owner, rules, ws.DeletedRules, "Restored from recovery snapshot "+snapshotID); err != nil {
					return RestoreResult{}, err
				}
			}
			appliedPaths = append(appliedPaths, entry.RelativePath)
			forceMirror[entry.RelativePath] = true

		case AssetKindLookAround:
			ag, ok := agentByActorID[entry.AgentActorID]
			if !ok || ag.Agent.Status != "active" || len(rawStruct) == 0 {
				skippedItems = append(skippedItems, RestoreSkippedItem{RelativePath: entry.RelativePath, Reason: "agent_unavailable"})
				continue
			}
			var doc LookAroundMirrorDoc
			if err := json.Unmarshal(rawStruct, &doc); err != nil {
				return RestoreResult{}, err
			}
			if err := s.backend.UpdateLookAround(ctx, owner, ag.Agent.ActorID, doc); err != nil {
				return RestoreResult{}, err
			}
			appliedPaths = append(appliedPaths, entry.RelativePath)
			forceMirror[entry.RelativePath] = true

		case AssetKindRoutines:
			ag, ok := agentByActorID[entry.AgentActorID]
			if !ok || ag.Agent.Status != "active" || len(rawStruct) == 0 {
				skippedItems = append(skippedItems, RestoreSkippedItem{RelativePath: entry.RelativePath, Reason: "agent_unavailable"})
				continue
			}
			var items []RoutineMirrorItem
			if err := json.Unmarshal(rawStruct, &items); err != nil {
				return RestoreResult{}, err
			}
			if extraSkipped := s.backend.RestoreRoutines(ctx, owner, ag.Agent.ActorID, items); len(extraSkipped) > 0 {
				skippedItems = append(skippedItems, extraSkipped...)
			}
			appliedPaths = append(appliedPaths, entry.RelativePath)
			forceMirror[entry.RelativePath] = true

		case AssetKindMCPs:
			ag, ok := agentByActorID[entry.AgentActorID]
			if !ok || ag.Agent.Status != "active" || len(rawStruct) == 0 {
				skippedItems = append(skippedItems, RestoreSkippedItem{RelativePath: entry.RelativePath, Reason: "agent_unavailable"})
				continue
			}
			var doc MCPsMirrorDoc
			if err := json.Unmarshal(rawStruct, &doc); err != nil {
				return RestoreResult{}, err
			}
			// Check redaction placeholders ONLY on fields RestoreMCPs actually
			// writes back (Name, AllowedTools), so read-only sanitized Args/URLs
			// never block restoring MCP enablement, inheritance, or tool allowlists.
			safeDoc := MCPsMirrorDoc{
				InheritSharedMCPs: doc.InheritSharedMCPs,
				Servers:           make([]MCPMirrorServer, 0, len(doc.Servers)),
			}
			for _, srv := range doc.Servers {
				if srv.Scope != "agent" {
					continue
				}
				if mcpRestoredFieldsRedacted(srv) {
					skippedItems = append(skippedItems, RestoreSkippedItem{
						RelativePath: fmt.Sprintf("%s#%s", entry.RelativePath, srv.ID),
						Reason:       "redacted_secret",
					})
					continue
				}
				safeDoc.Servers = append(safeDoc.Servers, srv)
			}
			if extraSkipped := s.backend.RestoreMCPs(ctx, owner, ag.Agent.ActorID, safeDoc); len(extraSkipped) > 0 {
				skippedItems = append(skippedItems, extraSkipped...)
			}
			appliedPaths = append(appliedPaths, entry.RelativePath)
			forceMirror[entry.RelativePath] = true
			if ag.Agent.AgentManagementID != "" {
				notifyMgmtIDs = append(notifyMgmtIDs, ag.Agent.AgentManagementID)
			}
		}
	}

	// Step 4: Immediately refresh local mirror for restored paths.
	syncRes, err := s.syncLocked(ctx, owner, forceMirror)
	if err != nil {
		return RestoreResult{}, err
	}

	// Step 5: Trigger daemon re-projection on next turn.
	if len(notifyMgmtIDs) > 0 {
		slices.Sort(notifyMgmtIDs)
		notifyMgmtIDs = slices.Compact(notifyMgmtIDs)
		s.backend.NotifyAgentsChanged(ctx, notifyMgmtIDs)
	}
	finishedCleanly = true

	return RestoreResult{
		SafetySnapshotID:       safetySnap.ID,
		RestoredFromSnapshotID: snapshotID,
		AppliedPaths:           appliedPaths,
		SkippedItems:           skippedItems,
		MirrorSyncedAt:         s.now().UTC(),
		Status:                 syncRes.Status,
	}, nil
}

func mcpRestoredFieldsRedacted(srv MCPMirrorServer) bool {
	if ContainsRedactionPlaceholder(srv.Name) {
		return true
	}
	for _, tool := range srv.AllowedTools {
		if ContainsRedactionPlaceholder(tool) {
			return true
		}
	}
	return false
}
