package storagemanager

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	lockFileGeneration            = ".generation.lock"
	maxHistoryPreviewItems        = 200
	maxStaleCacheWalkDepth        = 10
	previousContextDirName        = ".previous-context"
	orphanedProjectionDirPrefix   = "orphaned-projection-"
	contextViewCacheIDPrefix      = "cv_cache:"
	contextViewLegacyIDPrefix     = "cv_legacy:"
	contextViewExplicitIDPrefix   = "cv_explicit:"
	workitemDirPrefix             = "workitem_"
	worktreeSubdirPrefix          = "wt"
	reclaimableCacheParentDefault = "workspace"
)

var rebuildableCacheDirNames = map[string]struct{}{
	"node_modules": {},
	".venv":        {},
	"target":       {},
	"dist":         {},
	".next":        {},
}

var contextProjectionCacheSubpaths = [][]string{
	{".agents", "skills"},
	{"memory"},
	{"agent", ".venv"},
	{"agent", "node_modules"},
}

type historyActiveTracker struct {
	opTokens     map[string]struct{}
	agentIDs     map[string]struct{}
	contextKeys  map[string]struct{}
	runtimeHomes map[string]struct{}
}

func (s *Service) historyActiveSnapshot() historyActiveTracker {
	tracker := historyActiveTracker{
		opTokens:     make(map[string]struct{}),
		agentIDs:     make(map[string]struct{}),
		contextKeys:  make(map[string]struct{}),
		runtimeHomes: make(map[string]struct{}),
	}
	addToken := func(m map[string]struct{}, raw string) {
		trimmed := strings.TrimSpace(raw)
		if trimmed != "" {
			m[trimmed] = struct{}{}
		}
	}
	// SharedTaskStorage names the agents directory with SharedTaskKey.
	// Keep supporting literal IDs in older workspace layouts.
	addAgent := func(id string) {
		if id = strings.TrimSpace(id); id != "" {
			tracker.agentIDs[id] = struct{}{}
			tracker.agentIDs[stableShortAgentHash(id, 48)] = struct{}{}
		}
	}
	if s.deps.ActiveOperations != nil {
		for _, op := range s.deps.ActiveOperations() {
			addToken(tracker.opTokens, op.OperationID)
			addToken(tracker.opTokens, op.ExecutionContextKey)
			addToken(tracker.opTokens, op.ContextViewRef)
			addAgent(op.AgentID)
			addToken(tracker.contextKeys, op.ExecutionContextKey)
		}
	}
	if s.deps.LiveResidents != nil {
		for _, res := range s.deps.LiveResidents() {
			// Only non-parked live residents protect active tasks/contexts.
			if res.Parked {
				continue
			}
			addAgent(res.AgentID)
			addToken(tracker.contextKeys, res.ContextKey)
			addToken(tracker.opTokens, res.ContextKey)
			if home := strings.TrimSpace(res.RuntimeHome); home != "" {
				tracker.runtimeHomes[filepath.Clean(home)] = struct{}{}
			}
		}
	}
	if s.deps.ActiveContextKeys != nil {
		for _, key := range s.deps.ActiveContextKeys() {
			addToken(tracker.contextKeys, key)
			addToken(tracker.opTokens, key)
		}
	}
	// Context views are keyed by the first 16 bytes of the key digest.
	// A live context may not have published its record yet.
	for key := range tracker.contextKeys {
		tracker.opTokens[stableShortAgentHash(key, 32)] = struct{}{}
	}
	return tracker
}

func (h historyActiveTracker) matchesTask(taskPath, taskName, agentID string) bool {
	if _, ok := h.runtimeHomes[filepath.Clean(taskPath)]; ok {
		return true
	}
	if agentID != "" {
		if _, ok := h.agentIDs[agentID]; ok {
			return true
		}
	}
	if _, ok := h.opTokens[taskName]; ok {
		return true
	}
	for tok := range h.opTokens {
		if len(tok) >= 6 && (strings.Contains(taskName, tok) || strings.Contains(tok, taskName)) {
			return true
		}
	}
	return false
}

func (h historyActiveTracker) matchesContextView(viewPath, viewHash, executionContextKey, agentID string) bool {
	if _, ok := h.runtimeHomes[filepath.Clean(viewPath)]; ok {
		return true
	}
	if executionContextKey != "" {
		if _, ok := h.contextKeys[executionContextKey]; ok {
			return true
		}
	}
	if agentID != "" {
		if _, ok := h.agentIDs[agentID]; ok {
			return true
		}
	}
	if _, ok := h.opTokens[viewHash]; ok {
		return true
	}
	for tok := range h.opTokens {
		if len(tok) >= 6 && (strings.Contains(viewHash, tok) || (executionContextKey != "" && strings.Contains(executionContextKey, tok))) {
			return true
		}
	}
	return false
}

// directoryHasAnyActiveLock checks .runtime_lock, .resident_lock,
// .operation_lock, and .generation.lock on dirPath and immediate real subdirs.
func directoryHasAnyActiveLock(dirPath string) bool {
	rootInfo, lErr := os.Lstat(dirPath)
	if lErr != nil {
		return !errors.Is(lErr, fs.ErrNotExist)
	}
	if isSymlinkOrReparse(rootInfo) {
		return true
	}
	if !rootInfo.IsDir() {
		return false
	}
	checkOne := func(d string) bool {
		for _, name := range []string{lockFileRuntime, lockFileResident, lockFileEnvRoot, lockFileGeneration} {
			if isLockHeld(filepath.Join(d, name)) {
				return true
			}
		}
		return false
	}
	if checkOne(dirPath) {
		return true
	}
	entries, err := os.ReadDir(dirPath)
	if err != nil {
		return false
	}
	for _, entry := range entries {
		name := entry.Name()
		if !isSinglePathSegment(name) {
			continue
		}
		info, lErr := os.Lstat(filepath.Join(dirPath, name))
		if lErr != nil || isSymlinkOrReparse(info) || !info.IsDir() {
			continue
		}
		if checkOne(filepath.Join(dirPath, name)) {
			return true
		}
	}
	return false
}

// PreviewHistoryReclaim inspects idle task-workspaces and context-views under
// StateDirectory without mutating anything on disk.
func (s *Service) PreviewHistoryReclaim(ctx context.Context, idleDays int) (HistoryReclaimPreview, error) {
	stateDir := strings.TrimSpace(s.deps.StateDirectory)
	if stateDir == "" {
		return HistoryReclaimPreview{}, ErrStateDirectoryMissing
	}
	if !IsValidHistoryReclaimIdleDays(idleDays) {
		return HistoryReclaimPreview{}, fmt.Errorf("%w: %w", ErrInvalidRequest, ErrInvalidIdleDays)
	}
	policy, err := s.HistoryReclaimPolicy()
	if err != nil {
		return HistoryReclaimPreview{}, err
	}
	return s.previewHistoryReclaimLocked(ctx, filepath.Clean(stateDir), idleDays, policy)
}

func (s *Service) previewHistoryReclaimLocked(
	ctx context.Context,
	stateDir string,
	idleDays int,
	policy HistoryReclaimPolicy,
) (HistoryReclaimPreview, error) {
	stateRoot, err := openStateRoot(stateDir)
	if err != nil {
		return HistoryReclaimPreview{}, err
	}
	defer func() { _ = stateRoot.Close() }()

	scanCtx, cancel := context.WithTimeout(ctx, s.deps.ScanTimeout)
	defer cancel()

	now := s.deps.Now()
	threshold := time.Duration(idleDays) * 24 * time.Hour
	budget := newScanBudget(s.deps.MaxScanEntries)
	active := s.historyActiveSnapshot()

	var boundTargets map[string]int
	if s.deps.SharedTaskBoundTargets != nil {
		if targets, tErr := s.deps.SharedTaskBoundTargets(scanCtx); tErr == nil {
			boundTargets = targets
		}
	}

	preview := HistoryReclaimPreview{
		ScannedAtMs: now.UnixMilli(),
		IdleDays:    idleDays,
		Policy:      policy,
		StaleCaches: HistoryReclaimStaleCachesPreview{
			Items: make([]HistoryReclaimStaleCacheItem, 0),
		},
		ArchivedTasks: HistoryReclaimArchivedTasksPreview{
			Items: make([]HistoryReclaimArchivedTaskItem, 0),
		},
		ContextViews: HistoryReclaimContextViewsPreview{
			Items: make([]HistoryReclaimContextViewItem, 0),
		},
	}

	twIncomplete := s.scanTaskWorkspacesHistoryPreview(
		scanCtx,
		stateRoot,
		stateDir,
		now,
		threshold,
		active,
		boundTargets,
		budget,
		&preview.StaleCaches,
		&preview.ArchivedTasks,
	)
	cvIncomplete := s.scanContextViewsHistoryPreview(
		scanCtx,
		stateRoot,
		stateDir,
		now,
		threshold,
		active,
		budget,
		&preview.ContextViews,
	)
	preview.Incomplete = twIncomplete || cvIncomplete || budget.truncated || scanCtx.Err() != nil

	sortStaleCacheItems(preview.StaleCaches.Items)
	if len(preview.StaleCaches.Items) > maxHistoryPreviewItems {
		preview.StaleCaches.Items = preview.StaleCaches.Items[:maxHistoryPreviewItems]
	}
	sortArchivedTaskItems(preview.ArchivedTasks.Items)
	if len(preview.ArchivedTasks.Items) > maxHistoryPreviewItems {
		preview.ArchivedTasks.Items = preview.ArchivedTasks.Items[:maxHistoryPreviewItems]
	}
	sortContextViewItems(preview.ContextViews.Items)
	if len(preview.ContextViews.Items) > maxHistoryPreviewItems {
		preview.ContextViews.Items = preview.ContextViews.Items[:maxHistoryPreviewItems]
	}

	return preview, nil
}

type taskWorkspacesVisitEntry struct {
	tenantKey string
	agentKey  string
	roomKey   string
	taskName  string
	relID     string
	fullPath  string
}

func (s *Service) scanTaskWorkspacesHistoryPreview(
	ctx context.Context,
	stateRoot *os.Root,
	stateDir string,
	now time.Time,
	threshold time.Duration,
	active historyActiveTracker,
	boundTargets map[string]int,
	budget *scanBudget,
	staleOut *HistoryReclaimStaleCachesPreview,
	archivedOut *HistoryReclaimArchivedTasksPreview,
) bool {
	twRoot, exists, unsafeLink, openErr := openRealSubroot(stateRoot, "task-workspaces")
	if unsafeLink || !exists || twRoot == nil {
		return openErr != nil && !unsafeLink && !errors.Is(openErr, fs.ErrNotExist)
	}
	defer func() { _ = twRoot.Close() }()

	incomplete := false
	twDisplayPath := filepath.Join(stateDir, "task-workspaces")

	walkTaskWorkspaces(ctx, twRoot, twDisplayPath, budget, &incomplete, func(tasksRoot *os.Root, entry taskWorkspacesVisitEntry) bool {
		if !strings.HasPrefix(entry.taskName, workitemDirPrefix) {
			return true
		}
		taskRoot, taskExists, taskUnsafe, taskOpenErr := openRealSubroot(tasksRoot, entry.taskName)
		if taskUnsafe || !taskExists || taskRoot == nil {
			if taskOpenErr != nil && !taskUnsafe && !errors.Is(taskOpenErr, fs.ErrNotExist) {
				incomplete = true
			}
			return true
		}

		sub := scanRootTreeSafe(ctx, taskRoot, treeScanOptions{Budget: budget})
		empty := isDirectoryTreeStrictlyEmpty(taskRoot, 8)
		_ = taskRoot.Close()

		if sub.Truncated || sub.Incomplete {
			incomplete = true
			return true
		}
		age := now.Sub(sub.ModTime)
		if age < threshold {
			return true
		}
		idleDaysCount := int(age / (24 * time.Hour))
		isGrace := isWithinGraceWindow(now, sub.ModTime, s.deps.TransientGraceWindow)
		isLockedOrActive := isGrace ||
			directoryHasAnyActiveLock(entry.fullPath) ||
			active.matchesTask(entry.fullPath, entry.taskName, entry.agentKey)

		if isLockedOrActive {
			staleOut.SkippedActiveCount++
		}

		// Inspect wt* worktrees and rebuildable cache dirs inside idle workitem_*.
		dirtyWtCount := 0
		if !isLockedOrActive {
			if empty {
				staleOut.EmptyDirCount++
				staleOut.Items = append(staleOut.Items, HistoryReclaimStaleCacheItem{
					ID:          entry.relID,
					TaskID:      entry.taskName,
					Kind:        "empty_dir",
					Label:       friendlyTaskLabel(entry.taskName),
					Bytes:       0,
					IdleDays:    idleDaysCount,
					UpdatedAtMs: sub.ModTime.UnixMilli(),
				})
			} else {
				taskRoot2, t2Exists, t2Unsafe, _ := openRealSubroot(tasksRoot, entry.taskName)
				if t2Exists && !t2Unsafe && taskRoot2 != nil {
					inspectTaskStaleCaches(
						ctx,
						taskRoot2,
						stateDir,
						entry,
						idleDaysCount,
						sub.ModTime.UnixMilli(),
						budget,
						staleOut,
						&dirtyWtCount,
						&incomplete,
					)
					_ = taskRoot2.Close()
				}
			}
		} else {
			// Even when active/locked, check if wt* worktrees exist for accurate badges.
			taskRoot2, t2Exists, t2Unsafe, _ := openRealSubroot(tasksRoot, entry.taskName)
			if t2Exists && !t2Unsafe && taskRoot2 != nil {
				dirtyWtCount = countDirtyWorktreesInTask(ctx, taskRoot2, entry.fullPath, stateDir)
				_ = taskRoot2.Close()
			}
		}

		archivedOut.TotalBytes += sub.Bytes
		hasBoundLink := boundTargets != nil && boundTargets[canonicalPathKey(entry.fullPath)] > 0

		protectedReason := ""
		eligible := true
		switch {
		case isGrace:
			eligible = false
			protectedReason = "within_grace_window"
		case isLockedOrActive:
			eligible = false
			protectedReason = "active_or_locked"
		case dirtyWtCount > 0:
			eligible = false
			protectedReason = "dirty_worktree"
		}
		if eligible {
			archivedOut.EligibleCount++
			archivedOut.ReclaimableBytes += sub.Bytes
		} else {
			archivedOut.ProtectedCount++
		}

		archivedOut.Items = append(archivedOut.Items, HistoryReclaimArchivedTaskItem{
			ID:                 entry.relID,
			TaskID:             entry.taskName,
			Label:              friendlyTaskLabel(entry.taskName),
			AgentID:            entry.agentKey,
			RoomKey:            entry.roomKey,
			Bytes:              sub.Bytes,
			IdleDays:           idleDaysCount,
			UpdatedAtMs:        sub.ModTime.UnixMilli(),
			LockedOrActive:     isLockedOrActive,
			HasDirtyWorktree:   dirtyWtCount > 0,
			DirtyWorktreeCount: dirtyWtCount,
			HasBoundLink:       hasBoundLink,
			Eligible:           eligible,
			ProtectedReason:    protectedReason,
		})
		return true
	})

	return incomplete
}

func countDirtyWorktreesInTask(ctx context.Context, taskRoot *os.Root, taskFullPath string, stateDir string) int {
	f, err := taskRoot.Open(".")
	if err != nil {
		return 0
	}
	defer func() { _ = f.Close() }()
	entries, err := f.ReadDir(-1)
	if err != nil {
		return 0
	}
	dirty := 0
	for _, entry := range entries {
		name := entry.Name()
		if !isSinglePathSegment(name) || !strings.HasPrefix(name, worktreeSubdirPrefix) {
			continue
		}
		info, lErr := taskRoot.Lstat(name)
		if lErr != nil || isSymlinkOrReparse(info) || !info.IsDir() {
			continue
		}
		if !verifyCleanGitWorktree(ctx, filepath.Join(taskFullPath, name), stateDir).Clean {
			dirty++
		}
	}
	return dirty
}

func inspectTaskStaleCaches(
	ctx context.Context,
	taskRoot *os.Root,
	stateDir string,
	entry taskWorkspacesVisitEntry,
	idleDaysCount int,
	updatedAtMs int64,
	budget *scanBudget,
	staleOut *HistoryReclaimStaleCachesPreview,
	dirtyWtCount *int,
	incomplete *bool,
) {
	walkTaskStaleCacheCandidates(ctx, taskRoot, stateDir, entry.fullPath, "", 0, budget, incomplete, func(relSubPath string, kind string, dirBytes int64) {
		switch kind {
		case "dirty_worktree":
			*dirtyWtCount++
			staleOut.SkippedDirtyWorktreeCount++
		case "clean_worktree":
			staleOut.CleanWorktreeCount++
			staleOut.ReclaimableBytes += dirBytes
			staleOut.Items = append(staleOut.Items, HistoryReclaimStaleCacheItem{
				ID:          entry.relID + "::" + relSubPath,
				TaskID:      entry.taskName,
				Kind:        "clean_worktree",
				Label:       friendlyTaskLabel(entry.taskName) + " / " + filepath.Base(relSubPath),
				Bytes:       dirBytes,
				IdleDays:    idleDaysCount,
				UpdatedAtMs: updatedAtMs,
			})
		case "dependency_cache":
			staleOut.CacheDirCount++
			staleOut.ReclaimableBytes += dirBytes
			staleOut.Items = append(staleOut.Items, HistoryReclaimStaleCacheItem{
				ID:          entry.relID + "::" + relSubPath,
				TaskID:      entry.taskName,
				Kind:        "dependency_cache",
				Label:       friendlyTaskLabel(entry.taskName) + " / " + filepath.Base(relSubPath),
				Bytes:       dirBytes,
				IdleDays:    idleDaysCount,
				UpdatedAtMs: updatedAtMs,
			})
		}
	})
}

func walkTaskStaleCacheCandidates(
	ctx context.Context,
	dirRoot *os.Root,
	stateDir string,
	dirFullPath string,
	relPrefix string,
	depth int,
	budget *scanBudget,
	incomplete *bool,
	onMatch func(relSubPath string, kind string, dirBytes int64),
) {
	if depth > maxStaleCacheWalkDepth || ctx.Err() != nil {
		return
	}
	trunc, err := readRootDirBatched(ctx, dirRoot, budget, func(entry os.DirEntry) bool {
		name := entry.Name()
		if !isSinglePathSegment(name) || isProtectedName(name) {
			return true
		}
		info, lErr := dirRoot.Lstat(name)
		if lErr != nil {
			if !errors.Is(lErr, fs.ErrNotExist) {
				*incomplete = true
			}
			return true
		}
		// Never follow symlinks or reparse points.
		if isSymlinkOrReparse(info) || !info.IsDir() {
			return true
		}
		childRel := name
		if relPrefix != "" {
			childRel = relPrefix + "/" + name
		}
		childFull := filepath.Join(dirFullPath, name)

		// Top-level wt* directories inside a workitem_* are inspected via git.
		if depth == 0 && strings.HasPrefix(name, worktreeSubdirPrefix) {
			verdict := verifyCleanGitWorktree(ctx, childFull, stateDir)
			if !verdict.Clean {
				onMatch(childRel, "dirty_worktree", 0)
				return true
			}
			sub := scanChildTreeSafe(ctx, dirRoot, name, treeScanOptions{Budget: budget})
			if sub.Truncated || sub.Incomplete {
				*incomplete = true
				// Fail closed on incomplete scan of worktree.
				onMatch(childRel, "dirty_worktree", 0)
				return true
			}
			onMatch(childRel, "clean_worktree", sub.Bytes)
			return true
		}

		// Exact rebuildable dependency/build cache directories.
		if _, isCache := rebuildableCacheDirNames[name]; isCache {
			sub := scanChildTreeSafe(ctx, dirRoot, name, treeScanOptions{Budget: budget})
			if sub.Truncated || sub.Incomplete {
				*incomplete = true
			}
			onMatch(childRel, "dependency_cache", sub.Bytes)
			return true
		}

		// Never descend into .git internals.
		if name == ".git" {
			return true
		}

		childRoot, exists, unsafeLink, openErr := openRealSubroot(dirRoot, name)
		if unsafeLink || !exists || childRoot == nil {
			if openErr != nil && !unsafeLink && !errors.Is(openErr, fs.ErrNotExist) {
				*incomplete = true
			}
			return true
		}
		walkTaskStaleCacheCandidates(ctx, childRoot, stateDir, childFull, childRel, depth+1, budget, incomplete, onMatch)
		_ = childRoot.Close()
		return true
	})
	if trunc || (err != nil && !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded)) {
		*incomplete = true
	}
}

func (s *Service) scanContextViewsHistoryPreview(
	ctx context.Context,
	stateRoot *os.Root,
	stateDir string,
	now time.Time,
	threshold time.Duration,
	active historyActiveTracker,
	budget *scanBudget,
	out *HistoryReclaimContextViewsPreview,
) bool {
	cvRoot, exists, unsafeLink, openErr := openRealSubroot(stateRoot, "context-views")
	if unsafeLink || !exists || cvRoot == nil {
		return openErr != nil && !unsafeLink && !errors.Is(openErr, fs.ErrNotExist)
	}
	defer func() { _ = cvRoot.Close() }()

	incomplete := false
	snapshotsByHash, snapshotErr := s.contextSnapshotsByHash(ctx, stateDir)
	if snapshotErr != nil {
		return true
	}
	migratedByAgent := s.readAssistantMigrationTimestamps(stateDir)
	cvDisplayPath := filepath.Join(stateDir, "context-views")

	trunc, err := readRootDirBatched(ctx, cvRoot, budget, func(entry os.DirEntry) bool {
		hashName := entry.Name()
		if !isSinglePathSegment(hashName) || isProtectedName(hashName) {
			return true
		}
		info, lErr := cvRoot.Lstat(hashName)
		if lErr != nil {
			if !errors.Is(lErr, fs.ErrNotExist) {
				incomplete = true
			}
			return true
		}
		if isSymlinkOrReparse(info) || !info.IsDir() {
			return true
		}
		viewRoot, vExists, vUnsafe, vErr := openRealSubroot(cvRoot, hashName)
		if vUnsafe || !vExists || viewRoot == nil {
			if vErr != nil && !vUnsafe && !errors.Is(vErr, fs.ErrNotExist) {
				incomplete = true
			}
			return true
		}
		defer func() { _ = viewRoot.Close() }()

		viewFullPath := filepath.Join(cvDisplayPath, hashName)
		viewScan := scanRootTreeSafe(ctx, viewRoot, treeScanOptions{Budget: budget})
		if viewScan.Truncated || viewScan.Incomplete {
			incomplete = true
			return true
		}
		age := now.Sub(viewScan.ModTime)
		if age < threshold {
			return true
		}
		idleDaysCount := int(age / (24 * time.Hour))
		snap := snapshotsByHash[hashName]
		isGrace := isWithinGraceWindow(now, viewScan.ModTime, s.deps.TransientGraceWindow)
		isLockedOrActive := isGrace ||
			directoryHasAnyActiveLock(viewFullPath) ||
			active.matchesContextView(viewFullPath, hashName, snap.ExecutionContextKey, snap.AgentID)

		protectedReason := ""
		if isGrace {
			protectedReason = "within_grace_window"
		} else if isLockedOrActive {
			protectedReason = "active_or_locked"
		}

		// (a) Re-materializable projections & agent caches under workspace/.
		wsRoot, wsExists, wsUnsafe, _ := openRealSubroot(viewRoot, reclaimableCacheParentDefault)
		if wsExists && !wsUnsafe && wsRoot != nil {
			var cacheBytes int64
			for _, subpath := range contextProjectionCacheSubpaths {
				b, subInc := measureNestedRealSubdir(ctx, wsRoot, subpath, budget)
				cacheBytes += b
				if subInc {
					incomplete = true
				}
			}
			if cacheBytes > 0 {
				out.TotalBytes += cacheBytes
				out.ProjectionCacheBytes += cacheBytes
				eligible := !isLockedOrActive
				if eligible {
					out.EligibleCount++
					out.ReclaimableBytes += cacheBytes
				} else {
					out.ProtectedCount++
				}
				out.Items = append(out.Items, HistoryReclaimContextViewItem{
					ID:                        contextViewCacheIDPrefix + hashName,
					Kind:                      "projection_caches",
					ViewHash:                  hashName,
					Label:                     friendlyContextLabel(hashName, snap.AgentID),
					AgentID:                   snap.AgentID,
					Bytes:                     cacheBytes,
					IdleDays:                  idleDaysCount,
					UpdatedAtMs:               viewScan.ModTime.UnixMilli(),
					LockedOrActive:            isLockedOrActive,
					Migrated:                  true,
					DefaultSuggested:          eligible,
					RequiresExplicitSelection: false,
					Eligible:                  eligible,
					ProtectedReason:           protectedReason,
				})
			}

			// (b) Unbound legacy workspace/playground/ (excludes .previous-context and orphaned-projection-*).
			if strings.TrimSpace(snap.VisibleWorkspacePath) == "" {
				pgBytes, prevCtxBytes, pgInc := measureLegacyPlaygroundExcludingProtected(ctx, wsRoot, budget)
				if pgInc {
					incomplete = true
				}
				migrated := snap.AgentID != "" && migratedByAgent[snap.AgentID] > 0
				if pgBytes > 0 {
					out.TotalBytes += pgBytes
					if migrated {
						out.MigratedLegacyBytes += pgBytes
					} else {
						out.UnmigratedLegacyBytes += pgBytes
					}
					eligible := !isLockedOrActive
					if eligible {
						out.EligibleCount++
						out.ReclaimableBytes += pgBytes
					} else {
						out.ProtectedCount++
					}
					kind := "unmigrated_legacy_playground"
					if migrated {
						kind = "migrated_legacy_playground"
					}
					out.Items = append(out.Items, HistoryReclaimContextViewItem{
						ID:                        contextViewLegacyIDPrefix + hashName,
						Kind:                      kind,
						ViewHash:                  hashName,
						Label:                     friendlyContextLabel(hashName, snap.AgentID),
						AgentID:                   snap.AgentID,
						Bytes:                     pgBytes,
						IdleDays:                  idleDaysCount,
						UpdatedAtMs:               viewScan.ModTime.UnixMilli(),
						LockedOrActive:            isLockedOrActive,
						Migrated:                  migrated,
						DefaultSuggested:          eligible && migrated,
						RequiresExplicitSelection: !migrated,
						Eligible:                  eligible,
						ProtectedReason:           protectedReason,
					})
				}
				if prevCtxBytes > 0 {
					out.TotalBytes += prevCtxBytes
					eligible := !isLockedOrActive
					if !eligible {
						out.ProtectedCount++
					}
					out.Items = append(out.Items, HistoryReclaimContextViewItem{
						ID:                        contextViewExplicitIDPrefix + hashName + "/playground/" + previousContextDirName,
						Kind:                      "protected_legacy_artifact",
						ViewHash:                  hashName,
						Label:                     friendlyContextLabel(hashName, snap.AgentID) + " (previous backup)",
						AgentID:                   snap.AgentID,
						Bytes:                     prevCtxBytes,
						IdleDays:                  idleDaysCount,
						UpdatedAtMs:               viewScan.ModTime.UnixMilli(),
						LockedOrActive:            isLockedOrActive,
						Migrated:                  false,
						DefaultSuggested:          false,
						RequiresExplicitSelection: true,
						Eligible:                  eligible,
						ProtectedReason:           protectedReason,
					})
				}
			}
			_ = wsRoot.Close()
		}

		// Also surface orphaned-projection-* directories beside workspace ONLY as explicit-only artifacts.
		scanOrphanedProjectionArtifacts(ctx, viewRoot, hashName, snap.AgentID, idleDaysCount, viewScan.ModTime.UnixMilli(), isLockedOrActive, protectedReason, budget, out, &incomplete)
		return true
	})
	if trunc || (err != nil && !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded)) {
		incomplete = true
	}
	return incomplete
}

func scanOrphanedProjectionArtifacts(
	ctx context.Context,
	viewRoot *os.Root,
	hashName string,
	agentID string,
	idleDaysCount int,
	updatedAtMs int64,
	isLockedOrActive bool,
	protectedReason string,
	budget *scanBudget,
	out *HistoryReclaimContextViewsPreview,
	incomplete *bool,
) {
	f, err := viewRoot.Open(".")
	if err != nil {
		return
	}
	entries, readErr := f.ReadDir(-1)
	_ = f.Close()
	if readErr != nil {
		*incomplete = true
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		if !isSinglePathSegment(name) || !strings.HasPrefix(name, orphanedProjectionDirPrefix) {
			continue
		}
		info, lErr := viewRoot.Lstat(name)
		if lErr != nil || isSymlinkOrReparse(info) || !info.IsDir() {
			continue
		}
		sub := scanChildTreeSafe(ctx, viewRoot, name, treeScanOptions{Budget: budget})
		if sub.Truncated || sub.Incomplete {
			*incomplete = true
		}
		if sub.Bytes == 0 && sub.EntryCount == 0 {
			continue
		}
		out.TotalBytes += sub.Bytes
		eligible := !isLockedOrActive
		if !eligible {
			out.ProtectedCount++
		}
		out.Items = append(out.Items, HistoryReclaimContextViewItem{
			ID:                        contextViewExplicitIDPrefix + hashName + "/" + name,
			Kind:                      "protected_legacy_artifact",
			ViewHash:                  hashName,
			Label:                     friendlyContextLabel(hashName, agentID) + " (" + name + ")",
			AgentID:                   agentID,
			Bytes:                     sub.Bytes,
			IdleDays:                  idleDaysCount,
			UpdatedAtMs:               updatedAtMs,
			LockedOrActive:            isLockedOrActive,
			Migrated:                  false,
			DefaultSuggested:          false,
			RequiresExplicitSelection: true,
			Eligible:                  eligible,
			ProtectedReason:           protectedReason,
		})
	}
}

// ExecuteHistoryReclaim executes one or more Tier 2 controlled history reclaim
// categories under s.cleanupMu, revalidating active operations, locks, grace
// windows, git cleanliness, and symlink boundaries immediately before every
// mutation.
func (s *Service) ExecuteHistoryReclaim(ctx context.Context, req HistoryReclaimExecuteRequest) (HistoryReclaimExecuteResult, error) {
	stateDir := strings.TrimSpace(s.deps.StateDirectory)
	if stateDir == "" {
		return HistoryReclaimExecuteResult{}, ErrStateDirectoryMissing
	}
	if len(req.Categories) == 0 {
		return HistoryReclaimExecuteResult{}, fmt.Errorf("%w: at least one category is required", ErrInvalidRequest)
	}
	categories := make([]CleanupCategory, 0, len(req.Categories))
	for _, cat := range req.Categories {
		if !IsValidHistoryReclaimCategory(cat) {
			return HistoryReclaimExecuteResult{}, fmt.Errorf("%w: %q", ErrInvalidCategory, cat)
		}
		if !slices.Contains(categories, cat) {
			categories = append(categories, cat)
		}
	}

	if !IsValidHistoryReclaimIdleDays(req.IdleDays) {
		return HistoryReclaimExecuteResult{}, fmt.Errorf("%w: %w", ErrInvalidRequest, ErrInvalidIdleDays)
	}
	idleDays := req.IdleDays

	policy, err := s.HistoryReclaimPolicy()
	if err != nil {
		return HistoryReclaimExecuteResult{}, err
	}

	mode := req.Mode
	if mode == "" {
		mode = HistoryReclaimModeTrash
	}
	switch mode {
	case HistoryReclaimModeTrash:
	case HistoryReclaimModePermanent:
		if !req.ConfirmPermanent {
			return HistoryReclaimExecuteResult{}, fmt.Errorf("%w: permanent deletion requires confirm_permanent=true", ErrInvalidRequest)
		}
	default:
		return HistoryReclaimExecuteResult{}, fmt.Errorf("%w: unsupported mode %q", ErrInvalidRequest, mode)
	}

	selectedSet := make(map[string]struct{}, len(req.SelectedItemIDs))
	for _, id := range req.SelectedItemIDs {
		if trimmed := strings.TrimSpace(id); trimmed != "" {
			selectedSet[trimmed] = struct{}{}
		}
	}
	explicitSet := make(map[string]struct{}, len(req.ExplicitItemIDs))
	for _, id := range req.ExplicitItemIDs {
		if trimmed := strings.TrimSpace(id); trimmed != "" {
			explicitSet[trimmed] = struct{}{}
		}
	}

	s.cleanupMu.Lock()
	defer s.cleanupMu.Unlock()

	cleanState := filepath.Clean(stateDir)
	threshold := time.Duration(idleDays) * 24 * time.Hour

	results := make([]HistoryReclaimCategoryResult, 0, len(categories))
	allErrors := make([]string, 0)
	out := HistoryReclaimExecuteResult{
		Mode:     mode,
		IdleDays: idleDays,
		Errors:   allErrors,
		Policy:   policy,
	}

	for _, cat := range categories {
		var catRes HistoryReclaimCategoryResult
		switch cat {
		case CategoryTaskWorkspacesStaleCaches:
			catRes = s.executeTaskWorkspacesStaleCaches(ctx, cleanState, threshold, mode)
		case CategoryTaskWorkspacesArchived:
			catRes = s.executeTaskWorkspacesArchived(ctx, cleanState, threshold, mode, selectedSet)
		case CategoryContextViewsReclaimable:
			catRes = s.executeContextViewsReclaimable(ctx, cleanState, threshold, mode, selectedSet, explicitSet)
		}
		catRes.Status = classifyHistoryCategoryStatus(catRes)
		results = append(results, catRes)
		out.FreedBytes += catRes.FreedBytes
		out.TrashedBytes += catRes.TrashedBytes
		out.QuarantinedBytes += catRes.QuarantinedBytes
		out.CleanedItems += catRes.CleanedItems
		out.TrashedItems += catRes.TrashedItems
		out.QuarantinedItems += catRes.QuarantinedItems
		out.SkippedItems += catRes.SkippedItems
		out.SkippedActiveItems += catRes.SkippedActiveItems
		out.SkippedDirtyWorktrees += catRes.SkippedDirtyWorktrees
		out.UnlinkedSymlinks += catRes.UnlinkedSymlinks
		out.PrunedLinkRows += catRes.PrunedLinkRows
		out.Errors = append(out.Errors, catRes.Errors...)
	}

	// Invalidate StorageSummary cache so disk totals update immediately.
	s.mu.Lock()
	s.generation++
	s.cached = nil
	s.inFlight = nil
	s.mu.Unlock()

	afterPreview, prevErr := s.previewHistoryReclaimLocked(ctx, cleanState, idleDays, policy)
	if prevErr != nil {
		out.Incomplete = true
		out.Errors = append(out.Errors, prevErr.Error())
	} else {
		out.Preview = afterPreview
		out.Incomplete = afterPreview.Incomplete
	}
	out.Results = results
	return out, nil
}

func classifyHistoryCategoryStatus(res HistoryReclaimCategoryResult) CleanupCategoryStatus {
	acted := res.CleanedItems + res.TrashedItems + res.QuarantinedItems
	skipped := res.SkippedItems + res.SkippedActiveItems + res.SkippedDirtyWorktrees
	if len(res.Errors) > 0 {
		if acted > 0 || res.FreedBytes > 0 || res.TrashedBytes > 0 || res.QuarantinedBytes > 0 {
			return CleanupStatusPartial
		}
		return CleanupStatusFailed
	}
	if acted == 0 && skipped > 0 {
		return CleanupStatusSkipped
	}
	if acted > 0 && skipped > 0 {
		return CleanupStatusPartial
	}
	return CleanupStatusSucceeded
}

func (s *Service) executeTaskWorkspacesStaleCaches(
	ctx context.Context,
	stateDir string,
	threshold time.Duration,
	mode HistoryReclaimMode,
) HistoryReclaimCategoryResult {
	res := HistoryReclaimCategoryResult{
		Category: CategoryTaskWorkspacesStaleCaches,
		Mode:     mode,
	}
	stateRoot, err := openStateRoot(stateDir)
	if err != nil {
		res.Errors = append(res.Errors, err.Error())
		return res
	}
	defer func() { _ = stateRoot.Close() }()

	twRoot, exists, unsafeLink, openErr := openRealSubroot(stateRoot, "task-workspaces")
	if unsafeLink {
		res.SkippedItems++
		res.Errors = append(res.Errors, "task-workspaces is a symlink or reparse point and was refused")
		return res
	}
	if openErr != nil {
		res.Errors = append(res.Errors, openErr.Error())
		return res
	}
	if !exists || twRoot == nil {
		return res
	}
	defer func() { _ = twRoot.Close() }()

	now := s.deps.Now()
	budget := newScanBudget(s.deps.MaxScanEntries)
	incomplete := false
	twDisplayPath := filepath.Join(stateDir, "task-workspaces")

	walkTaskWorkspaces(ctx, twRoot, twDisplayPath, budget, &incomplete, func(tasksRoot *os.Root, entry taskWorkspacesVisitEntry) bool {
		if !strings.HasPrefix(entry.taskName, workitemDirPrefix) {
			return true
		}
		// Initial active & idle check before descending.
		active := s.historyActiveSnapshot()
		taskRoot, taskExists, taskUnsafe, taskOpenErr := openRealSubroot(tasksRoot, entry.taskName)
		if taskUnsafe || !taskExists || taskRoot == nil {
			if taskOpenErr != nil && !taskUnsafe && !errors.Is(taskOpenErr, fs.ErrNotExist) {
				res.Errors = append(res.Errors, taskOpenErr.Error())
			}
			return true
		}
		sub := scanRootTreeSafe(ctx, taskRoot, treeScanOptions{Budget: budget})
		empty := isDirectoryTreeStrictlyEmpty(taskRoot, 8)
		_ = taskRoot.Close()

		if sub.Truncated || sub.Incomplete {
			res.SkippedItems++
			return true
		}
		if now.Sub(sub.ModTime) < threshold {
			return true
		}
		if isWithinGraceWindow(now, sub.ModTime, s.deps.TransientGraceWindow) ||
			directoryHasAnyActiveLock(entry.fullPath) ||
			active.matchesTask(entry.fullPath, entry.taskName, entry.agentKey) {
			res.SkippedActiveItems++
			res.SkippedItems++
			return true
		}

		// (a) Strictly empty workitem_* directory.
		if empty {
			// Fresh per-target TOCTOU recheck immediately before mutating.
			freshActive := s.historyActiveSnapshot()
			if directoryHasAnyActiveLock(entry.fullPath) || freshActive.matchesTask(entry.fullPath, entry.taskName, entry.agentKey) {
				res.SkippedActiveItems++
				res.SkippedItems++
				return true
			}
			recheckRoot, reExists, reUnsafe, reErr := openRealSubroot(tasksRoot, entry.taskName)
			if reUnsafe || reErr != nil || !reExists || recheckRoot == nil {
				return true
			}
			reSub := scanRootTreeSafe(ctx, recheckRoot, treeScanOptions{Budget: budget})
			stillEmpty := isDirectoryTreeStrictlyEmpty(recheckRoot, 8)
			_ = recheckRoot.Close()
			if !stillEmpty || reSub.Truncated || reSub.Incomplete {
				res.SkippedItems++
				return true
			}
			if now.Sub(reSub.ModTime) < threshold || isWithinGraceWindow(now, reSub.ModTime, s.deps.TransientGraceWindow) {
				res.SkippedActiveItems++
				res.SkippedItems++
				return true
			}

			if mode == HistoryReclaimModeTrash {
				outcome, trashErr := moveToTrashOrQuarantine(ctx, stateDir, s.deps.HomeDirectory, entry.fullPath, now)
				if trashErr != nil {
					res.SkippedItems++
					res.Errors = append(res.Errors, trashErr.Error())
					return true
				}
				if outcome.Location == TrashLocationSoftQuarantine {
					res.QuarantinedItems++
				} else {
					res.TrashedItems++
				}
				s.unlinkSharedTaskLinksAfterRemoval(ctx, entry.fullPath, &res)
				return true
			}

			removed, skippedNonEmpty, rmErr := removeEmptyTreeAtomic(tasksRoot, entry.taskName, 8)
			if rmErr != nil {
				res.SkippedItems++
				res.Errors = append(res.Errors, rmErr.Error())
				return true
			}
			if skippedNonEmpty {
				res.SkippedItems++
				return true
			}
			if removed {
				res.CleanedItems++
				s.unlinkSharedTaskLinksAfterRemoval(ctx, entry.fullPath, &res)
			}
			return true
		}

		// (b) Clean wt* worktrees & (c) rebuildable cache dirs inside idle workitem_*.
		taskRoot2, t2Exists, t2Unsafe, _ := openRealSubroot(tasksRoot, entry.taskName)
		if !t2Exists || t2Unsafe || taskRoot2 == nil {
			return true
		}
		s.cleanTaskStaleSubdirs(ctx, taskRoot2, stateDir, entry, entry.fullPath, 0, mode, now, threshold, budget, &res)
		_ = taskRoot2.Close()
		// Preserve the idle task directory's pre-cleanup mtime so cleaning
		// caches inside an idle task does not reset its historical idle age.
		_ = os.Chtimes(entry.fullPath, sub.ModTime, sub.ModTime)
		return true
	})

	return res
}

func (s *Service) cleanTaskStaleSubdirs(
	ctx context.Context,
	dirRoot *os.Root,
	stateDir string,
	taskEntry taskWorkspacesVisitEntry,
	dirFullPath string,
	depth int,
	mode HistoryReclaimMode,
	now time.Time,
	threshold time.Duration,
	budget *scanBudget,
	res *HistoryReclaimCategoryResult,
) {
	if depth > maxStaleCacheWalkDepth || ctx.Err() != nil {
		return
	}
	f, err := dirRoot.Open(".")
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			res.Errors = append(res.Errors, err.Error())
		}
		return
	}
	var names []string
	for {
		batch, readErr := f.ReadDir(readDirBatchSize)
		for _, entry := range batch {
			names = append(names, entry.Name())
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			_ = f.Close()
			res.Errors = append(res.Errors, readErr.Error())
			return
		}
	}
	_ = f.Close()

	if len(names) > 0 {
		if dirInfo, statErr := dirRoot.Stat("."); statErr == nil {
			defer func(orig time.Time) {
				_ = os.Chtimes(dirFullPath, orig, orig)
			}(dirInfo.ModTime())
		}
	}

	for _, name := range names {
		if !isSinglePathSegment(name) || isProtectedName(name) || name == ".git" {
			continue
		}
		info, lErr := dirRoot.Lstat(name)
		if lErr != nil || isSymlinkOrReparse(info) || !info.IsDir() {
			continue
		}
		childFull := filepath.Join(dirFullPath, name)

		// (b) Verified clean wt* git worktree at depth 0.
		if depth == 0 && strings.HasPrefix(name, worktreeSubdirPrefix) {
			// Fresh per-target active/lock check immediately before mutating.
			freshActive := s.historyActiveSnapshot()
			if freshActive.matchesTask(taskEntry.fullPath, taskEntry.taskName, taskEntry.agentKey) ||
				directoryHasAnyActiveLock(taskEntry.fullPath) ||
				directoryHasAnyActiveLock(childFull) {
				res.SkippedActiveItems++
				res.SkippedItems++
				continue
			}
			verdict := verifyCleanGitWorktree(ctx, childFull, stateDir)
			if !verdict.Clean {
				res.SkippedDirtyWorktrees++
				res.SkippedItems++
				continue
			}
			sub := scanChildTreeSafe(ctx, dirRoot, name, treeScanOptions{Budget: budget})
			if sub.Truncated || sub.Incomplete {
				res.SkippedDirtyWorktrees++
				res.SkippedItems++
				continue
			}
			if now.Sub(sub.ModTime) < threshold || isWithinGraceWindow(now, sub.ModTime, s.deps.TransientGraceWindow) {
				res.SkippedActiveItems++
				res.SkippedItems++
				continue
			}
			if mode == HistoryReclaimModePermanent {
				_ = makeRealSubtreeWritableRoot(dirRoot, name)
			}
			if mode == HistoryReclaimModeTrash {
				outcome, trashErr := moveToTrashOrQuarantine(ctx, stateDir, s.deps.HomeDirectory, childFull, now)
				if trashErr != nil {
					res.SkippedItems++
					res.Errors = append(res.Errors, trashErr.Error())
					continue
				}
				if outcome.Location == TrashLocationSoftQuarantine {
					res.QuarantinedItems++
					res.QuarantinedBytes += sub.Bytes
				} else {
					res.TrashedItems++
					res.TrashedBytes += sub.Bytes
				}
				continue
			}
			_, subSkipped, subFreed, subErrs := removeSubtreeRootCounted(dirRoot, name)
			res.FreedBytes += subFreed
			res.SkippedItems += subSkipped
			res.Errors = append(res.Errors, subErrs...)
			if len(subErrs) == 0 && subSkipped == 0 {
				res.CleanedItems++
			}
			continue
		}

		// (c) Exact rebuildable dependency/build cache dir.
		if _, isCache := rebuildableCacheDirNames[name]; isCache {
			// Fresh per-target active/lock/mtime check immediately before mutating.
			freshActive := s.historyActiveSnapshot()
			if freshActive.matchesTask(taskEntry.fullPath, taskEntry.taskName, taskEntry.agentKey) ||
				directoryHasAnyActiveLock(taskEntry.fullPath) ||
				directoryHasAnyActiveLock(childFull) {
				res.SkippedActiveItems++
				res.SkippedItems++
				continue
			}
			sub := scanChildTreeSafe(ctx, dirRoot, name, treeScanOptions{Budget: budget})
			if sub.Truncated || sub.Incomplete {
				res.SkippedItems++
				continue
			}
			if now.Sub(sub.ModTime) < threshold || isWithinGraceWindow(now, sub.ModTime, s.deps.TransientGraceWindow) {
				res.SkippedActiveItems++
				res.SkippedItems++
				continue
			}
			if mode == HistoryReclaimModePermanent {
				_ = makeRealSubtreeWritableRoot(dirRoot, name)
			}
			if mode == HistoryReclaimModeTrash {
				outcome, trashErr := moveToTrashOrQuarantine(ctx, stateDir, s.deps.HomeDirectory, childFull, now)
				if trashErr != nil {
					res.SkippedItems++
					res.Errors = append(res.Errors, trashErr.Error())
					continue
				}
				if outcome.Location == TrashLocationSoftQuarantine {
					res.QuarantinedItems++
					res.QuarantinedBytes += sub.Bytes
				} else {
					res.TrashedItems++
					res.TrashedBytes += sub.Bytes
				}
				continue
			}
			_, subSkipped, subFreed, subErrs := removeSubtreeRootCounted(dirRoot, name)
			res.FreedBytes += subFreed
			res.SkippedItems += subSkipped
			res.Errors = append(res.Errors, subErrs...)
			if len(subErrs) == 0 && subSkipped == 0 {
				res.CleanedItems++
			}
			continue
		}

		childRoot, exists, unsafeLink, _ := openRealSubroot(dirRoot, name)
		if unsafeLink || !exists || childRoot == nil {
			continue
		}
		s.cleanTaskStaleSubdirs(ctx, childRoot, stateDir, taskEntry, childFull, depth+1, mode, now, threshold, budget, res)
		_ = childRoot.Close()
	}
}

func (s *Service) executeTaskWorkspacesArchived(
	ctx context.Context,
	stateDir string,
	threshold time.Duration,
	mode HistoryReclaimMode,
	selectedSet map[string]struct{},
) HistoryReclaimCategoryResult {
	res := HistoryReclaimCategoryResult{
		Category: CategoryTaskWorkspacesArchived,
		Mode:     mode,
	}
	if len(selectedSet) == 0 {
		return res
	}
	stateRoot, err := openStateRoot(stateDir)
	if err != nil {
		res.Errors = append(res.Errors, err.Error())
		return res
	}
	defer func() { _ = stateRoot.Close() }()

	twRoot, exists, unsafeLink, openErr := openRealSubroot(stateRoot, "task-workspaces")
	if unsafeLink || openErr != nil || !exists || twRoot == nil {
		if unsafeLink {
			res.Errors = append(res.Errors, "task-workspaces is a symlink or reparse point and was refused")
		} else if openErr != nil {
			res.Errors = append(res.Errors, openErr.Error())
		}
		return res
	}
	defer func() { _ = twRoot.Close() }()

	now := s.deps.Now()
	budget := newScanBudget(s.deps.MaxScanEntries)
	twDisplayPath := filepath.Join(stateDir, "task-workspaces")

	sortedIDs := make([]string, 0, len(selectedSet))
	for id := range selectedSet {
		sortedIDs = append(sortedIDs, id)
	}
	slices.Sort(sortedIDs)

	for _, relID := range sortedIDs {
		tenantKey, agentKey, roomKey, taskName, ok := parseArchivedTaskRelID(relID)
		if !ok {
			res.SkippedItems++
			continue
		}
		tasksRoot, closeParents, openTaskParentErr := openTaskParentRoot(twRoot, tenantKey, agentKey, roomKey)
		if openTaskParentErr != nil || tasksRoot == nil {
			res.SkippedItems++
			continue
		}

		func() {
			defer closeParents()

			taskFullPath := filepath.Join(twDisplayPath, "tenants", tenantKey, "agents", agentKey, "rooms", roomKey, "tasks", taskName)
			taskRoot, taskExists, taskUnsafe, taskOpenErr := openRealSubroot(tasksRoot, taskName)
			if taskUnsafe {
				res.SkippedItems++
				res.Errors = append(res.Errors, fmt.Sprintf("%s is a symlink or reparse point and was refused", taskName))
				return
			}
			if taskOpenErr != nil {
				res.SkippedItems++
				res.Errors = append(res.Errors, taskOpenErr.Error())
				return
			}
			if !taskExists || taskRoot == nil {
				return
			}

			// Query fresh active state BEFORE scanning live mtime so any
			// concurrent op or file write happening right before mutation is caught.
			active := s.historyActiveSnapshot()
			sub := scanRootTreeSafe(ctx, taskRoot, treeScanOptions{Budget: budget})
			dirtyWt := countDirtyWorktreesInTask(ctx, taskRoot, taskFullPath, stateDir)
			_ = taskRoot.Close()

			if sub.Truncated || sub.Incomplete {
				res.SkippedItems++
				return
			}
			if now.Sub(sub.ModTime) < threshold ||
				isWithinGraceWindow(now, sub.ModTime, s.deps.TransientGraceWindow) ||
				directoryHasAnyActiveLock(taskFullPath) ||
				active.matchesTask(taskFullPath, taskName, agentKey) {
				res.SkippedActiveItems++
				res.SkippedItems++
				return
			}
			if dirtyWt > 0 {
				res.SkippedDirtyWorktrees += dirtyWt
				res.SkippedItems++
				return
			}
			// Final fresh active/lock recheck immediately before mutating.
			if finalActive := s.historyActiveSnapshot(); finalActive.matchesTask(taskFullPath, taskName, agentKey) || directoryHasAnyActiveLock(taskFullPath) {
				res.SkippedActiveItems++
				res.SkippedItems++
				return
			}

			if mode == HistoryReclaimModeTrash {
				outcome, trashErr := moveToTrashOrQuarantine(ctx, stateDir, s.deps.HomeDirectory, taskFullPath, now)
				if trashErr != nil {
					res.SkippedItems++
					res.Errors = append(res.Errors, trashErr.Error())
					return
				}
				if outcome.Location == TrashLocationSoftQuarantine {
					res.QuarantinedItems++
					res.QuarantinedBytes += sub.Bytes
				} else {
					res.TrashedItems++
					res.TrashedBytes += sub.Bytes
				}
				s.unlinkSharedTaskLinksAfterRemoval(ctx, taskFullPath, &res)
				return
			}

			// Explicit permanent delete (confirm_permanent=true already validated).
			_ = makeRealSubtreeWritableRoot(tasksRoot, taskName)
			_, subSkipped, subFreed, subErrs := removeSubtreeRootCounted(tasksRoot, taskName)
			res.FreedBytes += subFreed
			res.SkippedItems += subSkipped
			res.Errors = append(res.Errors, subErrs...)
			if len(subErrs) == 0 && subSkipped == 0 {
				res.CleanedItems++
				s.unlinkSharedTaskLinksAfterRemoval(ctx, taskFullPath, &res)
			}
		}()
	}

	return res
}

func (s *Service) executeContextViewsReclaimable(
	ctx context.Context,
	stateDir string,
	threshold time.Duration,
	mode HistoryReclaimMode,
	selectedSet map[string]struct{},
	explicitSet map[string]struct{},
) HistoryReclaimCategoryResult {
	res := HistoryReclaimCategoryResult{
		Category: CategoryContextViewsReclaimable,
		Mode:     mode,
	}
	if len(selectedSet) == 0 && len(explicitSet) == 0 {
		return res
	}
	stateRoot, err := openStateRoot(stateDir)
	if err != nil {
		res.Errors = append(res.Errors, err.Error())
		return res
	}
	defer func() { _ = stateRoot.Close() }()

	cvRoot, exists, unsafeLink, openErr := openRealSubroot(stateRoot, "context-views")
	if unsafeLink || openErr != nil || !exists || cvRoot == nil {
		if unsafeLink {
			res.Errors = append(res.Errors, "context-views is a symlink or reparse point and was refused")
		} else if openErr != nil {
			res.Errors = append(res.Errors, openErr.Error())
		}
		return res
	}
	defer func() { _ = cvRoot.Close() }()

	now := s.deps.Now()
	budget := newScanBudget(s.deps.MaxScanEntries)
	snapshotsByHash, snapshotErr := s.contextSnapshotsByHash(ctx, stateDir)
	if snapshotErr != nil {
		res.Errors = append(res.Errors, "context snapshot unavailable")
		return res
	}
	migratedByAgent := s.readAssistantMigrationTimestamps(stateDir)
	cvDisplayPath := filepath.Join(stateDir, "context-views")

	// Merge requested IDs into deterministic sorted order while remembering
	// whether each ID was explicitly named in ExplicitItemIDs.
	allIDs := make(map[string]bool, len(selectedSet)+len(explicitSet))
	for id := range selectedSet {
		allIDs[id] = false
	}
	for id := range explicitSet {
		allIDs[id] = true
	}
	sortedIDs := make([]string, 0, len(allIDs))
	for id := range allIDs {
		sortedIDs = append(sortedIDs, id)
	}
	slices.Sort(sortedIDs)

	for _, itemID := range sortedIDs {
		isExplicit := allIDs[itemID]
		switch {
		case strings.HasPrefix(itemID, contextViewCacheIDPrefix):
			hashName := strings.TrimPrefix(itemID, contextViewCacheIDPrefix)
			if !isSinglePathSegment(hashName) || isProtectedName(hashName) {
				res.SkippedItems++
				continue
			}
			s.reclaimContextViewProjectionCaches(ctx, cvRoot, stateDir, cvDisplayPath, hashName, snapshotsByHash[hashName], now, threshold, mode, budget, &res)

		case strings.HasPrefix(itemID, contextViewLegacyIDPrefix):
			hashName := strings.TrimPrefix(itemID, contextViewLegacyIDPrefix)
			if !isSinglePathSegment(hashName) || isProtectedName(hashName) {
				res.SkippedItems++
				continue
			}
			snap := snapshotsByHash[hashName]
			if strings.TrimSpace(snap.VisibleWorkspacePath) != "" {
				// Bound context view's playground is NOT an unbound legacy copy.
				res.SkippedItems++
				continue
			}
			migrated := snap.AgentID != "" && migratedByAgent[snap.AgentID] > 0
			if !migrated && !isExplicit {
				// Unmigrated legacy playgrounds require explicit per-item confirmation.
				res.SkippedItems++
				continue
			}
			s.reclaimContextViewLegacyPlayground(ctx, cvRoot, stateDir, cvDisplayPath, hashName, snap, now, threshold, mode, budget, &res)

		case strings.HasPrefix(itemID, contextViewExplicitIDPrefix):
			// .previous-context and orphaned-projection-* NEVER run unless explicitly requested.
			if !isExplicit {
				res.SkippedItems++
				continue
			}
			s.reclaimContextViewExplicitArtifact(ctx, cvRoot, stateDir, cvDisplayPath, strings.TrimPrefix(itemID, contextViewExplicitIDPrefix), snapshotsByHash, now, threshold, mode, budget, &res)
		}
	}

	return res
}

func (s *Service) openSafeContextViewRoot(
	cvRoot *os.Root,
	cvDisplayPath string,
	hashName string,
	snap AgentContextSnapshot,
) (*os.Root, bool) {
	viewRoot, vExists, vUnsafe, vErr := openRealSubroot(cvRoot, hashName)
	if vUnsafe || vErr != nil || !vExists || viewRoot == nil {
		return nil, false
	}
	viewFullPath := filepath.Join(cvDisplayPath, hashName)
	active := s.historyActiveSnapshot()
	if directoryHasAnyActiveLock(viewFullPath) ||
		active.matchesContextView(viewFullPath, hashName, snap.ExecutionContextKey, snap.AgentID) {
		_ = viewRoot.Close()
		return nil, false
	}
	return viewRoot, true
}

func (s *Service) reclaimContextViewProjectionCaches(
	ctx context.Context,
	cvRoot *os.Root,
	stateDir string,
	cvDisplayPath string,
	hashName string,
	snap AgentContextSnapshot,
	now time.Time,
	threshold time.Duration,
	mode HistoryReclaimMode,
	budget *scanBudget,
	res *HistoryReclaimCategoryResult,
) {
	viewRoot, safe := s.openSafeContextViewRoot(cvRoot, cvDisplayPath, hashName, snap)
	if !safe {
		res.SkippedActiveItems++
		res.SkippedItems++
		return
	}
	defer func() { _ = viewRoot.Close() }()

	viewFullPath := filepath.Join(cvDisplayPath, hashName)
	var origViewModTime time.Time
	if vInfo, err := viewRoot.Stat("."); err == nil {
		origViewModTime = vInfo.ModTime()
	}

	wsRoot, wsExists, wsUnsafe, _ := openRealSubroot(viewRoot, reclaimableCacheParentDefault)
	if wsUnsafe || !wsExists || wsRoot == nil {
		return
	}
	defer func() { _ = wsRoot.Close() }()

	wsFullPath := filepath.Join(viewFullPath, reclaimableCacheParentDefault)
	var origWSModTime time.Time
	if wsInfo, err := wsRoot.Stat("."); err == nil {
		origWSModTime = wsInfo.ModTime()
	}

	actedAny := false
	usedQuarantine := false
	for _, subpath := range contextProjectionCacheSubpaths {
		targetBytes, removedOrMoved, skippedActive, trashLoc, errs := s.reclaimNestedRealSubdir(
			ctx,
			wsRoot,
			wsFullPath,
			viewFullPath,
			hashName,
			snap,
			stateDir,
			subpath,
			mode,
			now,
			threshold,
			budget,
		)
		res.Errors = append(res.Errors, errs...)
		if skippedActive {
			res.SkippedActiveItems++
			res.SkippedItems++
			continue
		}
		if !removedOrMoved {
			continue
		}
		actedAny = true
		switch {
		case mode == HistoryReclaimModePermanent:
			res.FreedBytes += targetBytes
		case trashLoc == TrashLocationSoftQuarantine:
			usedQuarantine = true
			res.QuarantinedBytes += targetBytes
		default:
			res.TrashedBytes += targetBytes
		}
	}
	if actedAny {
		// Restore only parent dir mtimes bumped by our own removal so sibling
		// legacy items retain their true historical idle age.
		if !origWSModTime.IsZero() {
			for _, restorePath := range []string{
				filepath.Join(wsFullPath, ".agents"),
				filepath.Join(wsFullPath, "agent"),
				wsFullPath,
			} {
				_ = os.Chtimes(restorePath, origWSModTime, origWSModTime)
			}
		}
		if !origViewModTime.IsZero() {
			_ = os.Chtimes(viewFullPath, origViewModTime, origViewModTime)
		}
		switch {
		case mode == HistoryReclaimModePermanent:
			res.CleanedItems++
		case usedQuarantine:
			res.QuarantinedItems++
		default:
			res.TrashedItems++
		}
	}
}

func (s *Service) reclaimContextViewLegacyPlayground(
	ctx context.Context,
	cvRoot *os.Root,
	stateDir string,
	cvDisplayPath string,
	hashName string,
	snap AgentContextSnapshot,
	now time.Time,
	threshold time.Duration,
	mode HistoryReclaimMode,
	budget *scanBudget,
	res *HistoryReclaimCategoryResult,
) {
	viewRoot, safe := s.openSafeContextViewRoot(cvRoot, cvDisplayPath, hashName, snap)
	if !safe {
		res.SkippedActiveItems++
		res.SkippedItems++
		return
	}
	defer func() { _ = viewRoot.Close() }()

	viewFullPath := filepath.Join(cvDisplayPath, hashName)
	var origViewModTime time.Time
	if vInfo, err := viewRoot.Stat("."); err == nil {
		origViewModTime = vInfo.ModTime()
	}

	wsRoot, wsExists, wsUnsafe, _ := openRealSubroot(viewRoot, reclaimableCacheParentDefault)
	if wsUnsafe || !wsExists || wsRoot == nil {
		return
	}
	defer func() { _ = wsRoot.Close() }()

	pgRoot, pgExists, pgUnsafe, _ := openRealSubroot(wsRoot, "playground")
	if pgUnsafe || !pgExists || pgRoot == nil {
		return
	}
	defer func() { _ = pgRoot.Close() }()

	var origPGModTime time.Time
	if pgInfo, err := pgRoot.Stat("."); err == nil {
		origPGModTime = pgInfo.ModTime()
	}

	f, err := pgRoot.Open(".")
	if err != nil {
		res.Errors = append(res.Errors, err.Error())
		return
	}
	entries, readErr := f.ReadDir(-1)
	_ = f.Close()
	if readErr != nil {
		res.Errors = append(res.Errors, readErr.Error())
		return
	}

	pgFullPath := filepath.Join(viewFullPath, reclaimableCacheParentDefault, "playground")
	acted := false
	usedQuarantine := false
	for _, entry := range entries {
		name := entry.Name()
		// Strictly preserve .previous-context and orphaned-projection-* unless explicitly requested.
		if !isSinglePathSegment(name) || isProtectedName(name) || name == previousContextDirName || strings.HasPrefix(name, orphanedProjectionDirPrefix) {
			continue
		}
		info, lErr := pgRoot.Lstat(name)
		if lErr != nil {
			if !errors.Is(lErr, fs.ErrNotExist) {
				res.SkippedItems++
			}
			continue
		}
		if isSymlinkOrReparse(info) {
			continue
		}
		if !info.IsDir() && !info.Mode().IsRegular() {
			continue
		}

		childFull := filepath.Join(pgFullPath, name)

		// Fresh per-target active, lock (real dirs only), and live mtime check right before mutating.
		freshActive := s.historyActiveSnapshot()
		if freshActive.matchesContextView(viewFullPath, hashName, snap.ExecutionContextKey, snap.AgentID) ||
			directoryHasAnyActiveLock(viewFullPath) ||
			(info.IsDir() && directoryHasAnyActiveLock(childFull)) {
			res.SkippedActiveItems++
			res.SkippedItems++
			continue
		}

		current, statErr := pgRoot.Lstat(name)
		if statErr != nil || isSymlinkOrReparse(current) || !os.SameFile(info, current) {
			res.SkippedItems++
			continue
		}
		info = current
		var childBytes int64
		var childModTime time.Time
		if info.IsDir() {
			sub := scanChildTreeSafe(ctx, pgRoot, name, treeScanOptions{Budget: budget})
			if sub.Truncated || sub.Incomplete {
				res.SkippedItems++
				continue
			}
			childBytes = sub.Bytes
			childModTime = sub.ModTime
		} else {
			childBytes = info.Size()
			childModTime = info.ModTime()
		}
		if now.Sub(childModTime) < threshold || isWithinGraceWindow(now, childModTime, s.deps.TransientGraceWindow) {
			res.SkippedActiveItems++
			res.SkippedItems++
			continue
		}

		if mode == HistoryReclaimModeTrash {
			outcome, trashErr := moveToTrashOrQuarantine(ctx, stateDir, s.deps.HomeDirectory, childFull, now)
			if trashErr != nil {
				res.SkippedItems++
				res.Errors = append(res.Errors, trashErr.Error())
				continue
			}
			acted = true
			if outcome.Location == TrashLocationSoftQuarantine {
				usedQuarantine = true
				res.QuarantinedBytes += childBytes
			} else {
				res.TrashedBytes += childBytes
			}
			continue
		}

		// Permanent delete.
		if info.IsDir() {
			_ = makeRealSubtreeWritableRoot(pgRoot, name)
			_, subSkipped, subFreed, subErrs := removeSubtreeRootCounted(pgRoot, name)
			res.FreedBytes += subFreed
			res.SkippedItems += subSkipped
			res.Errors = append(res.Errors, subErrs...)
			if len(subErrs) == 0 && subSkipped == 0 {
				acted = true
			}
		} else {
			if rmErr := pgRoot.Remove(name); rmErr != nil {
				res.SkippedItems++
				if !errors.Is(rmErr, fs.ErrNotExist) {
					res.Errors = append(res.Errors, rmErr.Error())
				}
			} else {
				res.FreedBytes += childBytes
				acted = true
			}
		}
	}

	if acted {
		if !origPGModTime.IsZero() {
			_ = os.Chtimes(pgFullPath, origPGModTime, origPGModTime)
		}
		if !origViewModTime.IsZero() {
			_ = os.Chtimes(filepath.Join(viewFullPath, reclaimableCacheParentDefault), origViewModTime, origViewModTime)
			_ = os.Chtimes(viewFullPath, origViewModTime, origViewModTime)
		}
		switch {
		case mode == HistoryReclaimModePermanent:
			res.CleanedItems++
		case usedQuarantine:
			res.QuarantinedItems++
		default:
			res.TrashedItems++
		}
	}
}

func (s *Service) reclaimContextViewExplicitArtifact(
	ctx context.Context,
	cvRoot *os.Root,
	stateDir string,
	cvDisplayPath string,
	spec string,
	snapshotsByHash map[string]AgentContextSnapshot,
	now time.Time,
	threshold time.Duration,
	mode HistoryReclaimMode,
	budget *scanBudget,
	res *HistoryReclaimCategoryResult,
) {
	parts := strings.Split(spec, "/")
	if len(parts) < 2 || !isSinglePathSegment(parts[0]) || isProtectedName(parts[0]) {
		res.SkippedItems++
		return
	}
	hashName := parts[0]
	snap := snapshotsByHash[hashName]
	viewRoot, safe := s.openSafeContextViewRoot(cvRoot, cvDisplayPath, hashName, snap)
	if !safe {
		res.SkippedActiveItems++
		res.SkippedItems++
		return
	}
	defer func() { _ = viewRoot.Close() }()

	viewFullPath := filepath.Join(cvDisplayPath, hashName)
	var parentRoot *os.Root
	var closeParent func()
	var targetName string
	var targetFullPath string

	switch {
	case len(parts) == 3 && parts[1] == "playground" && parts[2] == previousContextDirName:
		if strings.TrimSpace(snapshotsByHash[hashName].VisibleWorkspacePath) != "" {
			res.SkippedItems++
			return
		}
		wsRoot, wsExists, wsUnsafe, _ := openRealSubroot(viewRoot, reclaimableCacheParentDefault)
		if wsUnsafe || !wsExists || wsRoot == nil {
			return
		}
		pgRoot, pgExists, pgUnsafe, _ := openRealSubroot(wsRoot, "playground")
		if pgUnsafe || !pgExists || pgRoot == nil {
			_ = wsRoot.Close()
			return
		}
		parentRoot = pgRoot
		closeParent = func() {
			_ = pgRoot.Close()
			_ = wsRoot.Close()
		}
		targetName = previousContextDirName
		targetFullPath = filepath.Join(viewFullPath, reclaimableCacheParentDefault, "playground", previousContextDirName)

	case len(parts) == 2 && isSinglePathSegment(parts[1]) && strings.HasPrefix(parts[1], orphanedProjectionDirPrefix):
		parentRoot = viewRoot
		closeParent = func() {}
		targetName = parts[1]
		targetFullPath = filepath.Join(viewFullPath, parts[1])

	default:
		res.SkippedItems++
		return
	}
	defer closeParent()

	info, lErr := parentRoot.Lstat(targetName)
	if lErr != nil || isSymlinkOrReparse(info) || !info.IsDir() {
		res.SkippedItems++
		return
	}

	// Fresh per-target active, lock, and live mtime check right before mutating.
	freshActive := s.historyActiveSnapshot()
	if freshActive.matchesContextView(viewFullPath, hashName, snap.ExecutionContextKey, snap.AgentID) ||
		directoryHasAnyActiveLock(viewFullPath) ||
		directoryHasAnyActiveLock(targetFullPath) {
		res.SkippedActiveItems++
		res.SkippedItems++
		return
	}
	sub := scanChildTreeSafe(ctx, parentRoot, targetName, treeScanOptions{Budget: budget})
	if sub.Truncated || sub.Incomplete {
		res.SkippedItems++
		return
	}
	if now.Sub(sub.ModTime) < threshold || isWithinGraceWindow(now, sub.ModTime, s.deps.TransientGraceWindow) {
		res.SkippedActiveItems++
		res.SkippedItems++
		return
	}

	if mode == HistoryReclaimModePermanent {
		_ = makeRealSubtreeWritableRoot(parentRoot, targetName)
	}
	if mode == HistoryReclaimModeTrash {
		outcome, trashErr := moveToTrashOrQuarantine(ctx, stateDir, s.deps.HomeDirectory, targetFullPath, now)
		if trashErr != nil {
			res.SkippedItems++
			res.Errors = append(res.Errors, trashErr.Error())
			return
		}
		if outcome.Location == TrashLocationSoftQuarantine {
			res.QuarantinedItems++
			res.QuarantinedBytes += sub.Bytes
		} else {
			res.TrashedItems++
			res.TrashedBytes += sub.Bytes
		}
		return
	}

	_, subSkipped, subFreed, subErrs := removeSubtreeRootCounted(parentRoot, targetName)
	res.FreedBytes += subFreed
	res.SkippedItems += subSkipped
	res.Errors = append(res.Errors, subErrs...)
	if len(subErrs) == 0 && subSkipped == 0 {
		res.CleanedItems++
	}
}

func (s *Service) reclaimNestedRealSubdir(
	ctx context.Context,
	baseRoot *os.Root,
	baseFullPath string,
	viewFullPath string,
	hashName string,
	snap AgentContextSnapshot,
	stateDir string,
	subpath []string,
	mode HistoryReclaimMode,
	now time.Time,
	threshold time.Duration,
	budget *scanBudget,
) (int64, bool, bool, TrashLocation, []string) {
	if len(subpath) == 0 {
		return 0, false, false, "", nil
	}
	opened := make([]*os.Root, 0, len(subpath))
	defer func() {
		for i := len(opened) - 1; i >= 0; i-- {
			_ = opened[i].Close()
		}
	}()

	cur := baseRoot
	fullParts := []string{baseFullPath}
	for i := 0; i < len(subpath)-1; i++ {
		seg := subpath[i]
		next, exists, unsafeLink, err := openRealSubroot(cur, seg)
		if unsafeLink || err != nil || !exists || next == nil {
			return 0, false, false, "", nil
		}
		opened = append(opened, next)
		cur = next
		fullParts = append(fullParts, seg)
	}

	leaf := subpath[len(subpath)-1]
	info, lErr := cur.Lstat(leaf)
	if errors.Is(lErr, fs.ErrNotExist) {
		return 0, false, false, "", nil
	}
	if lErr != nil || isSymlinkOrReparse(info) || !info.IsDir() {
		return 0, false, false, "", nil
	}
	targetFull := filepath.Join(append(fullParts, leaf)...)

	// Fresh per-target active, lock, and live subtree mtime check right before
	// mutating (never rely on a stale pre-scan whole-view mtime).
	freshActive := s.historyActiveSnapshot()
	if freshActive.matchesContextView(viewFullPath, hashName, snap.ExecutionContextKey, snap.AgentID) ||
		directoryHasAnyActiveLock(viewFullPath) ||
		directoryHasAnyActiveLock(targetFull) {
		return 0, false, true, "", nil
	}

	sub := scanChildTreeSafe(ctx, cur, leaf, treeScanOptions{Budget: budget})
	if sub.Truncated || sub.Incomplete {
		return 0, false, false, "", []string{fmt.Sprintf("skipped %s because scan was incomplete", strings.Join(subpath, "/"))}
	}
	if now.Sub(sub.ModTime) < threshold || isWithinGraceWindow(now, sub.ModTime, s.deps.TransientGraceWindow) {
		return 0, false, true, "", nil
	}

	// Only the parent needs to be writable for a rename. It can be a
	// retained read-only projection, so restore it on success and failure.
	if parentDir, openErr := cur.Open("."); openErr == nil {
		defer func() { _ = parentDir.Close() }()
		if info, err := parentDir.Stat(); err == nil && info.Mode().Perm()&0o200 == 0 {
			if parentDir.Chmod(info.Mode().Perm()|0o200) == nil {
				defer func() { _ = parentDir.Chmod(info.Mode().Perm()) }()
			}
		}
	}
	if mode == HistoryReclaimModePermanent {
		_ = makeRealSubtreeWritableRoot(cur, leaf)
	}
	if mode == HistoryReclaimModeTrash {
		outcome, trashErr := moveToTrashOrQuarantine(ctx, stateDir, s.deps.HomeDirectory, targetFull, now)
		if trashErr != nil {
			return 0, false, false, "", []string{trashErr.Error()}
		}
		return sub.Bytes, true, false, outcome.Location, nil
	}

	_, subSkipped, subFreed, subErrs := removeSubtreeRootCounted(cur, leaf)
	return subFreed, len(subErrs) == 0 && subSkipped == 0, false, "", subErrs
}

func (s *Service) unlinkSharedTaskLinksAfterRemoval(ctx context.Context, removedTaskPath string, res *HistoryReclaimCategoryResult) {
	if s.deps.UnlinkSharedTaskTarget == nil {
		return
	}
	linkRes, err := s.deps.UnlinkSharedTaskTarget(ctx, removedTaskPath)
	if err != nil {
		res.Errors = append(res.Errors, err.Error())
		return
	}
	res.UnlinkedSymlinks += linkRes.UnlinkedSymlinks
	res.PrunedLinkRows += linkRes.PrunedRows
	res.SkippedItems += linkRes.SkippedUnsafe + linkRes.SkippedActive
	res.SkippedActiveItems += linkRes.SkippedActive
}

func (s *Service) contextSnapshotsByHash(ctx context.Context, stateDir string) (map[string]AgentContextSnapshot, error) {
	out := make(map[string]AgentContextSnapshot)
	if s.deps.AgentContexts == nil {
		return out, nil
	}
	snaps, err := s.deps.AgentContexts(ctx)
	if err != nil {
		return nil, err
	}
	cvRoot := filepath.Join(filepath.Clean(stateDir), "context-views")
	for _, snap := range snaps {
		if key := strings.TrimSpace(snap.ExecutionContextKey); key != "" {
			out[stableShortAgentHash(key, 32)] = snap
		}
		ws := filepath.Clean(strings.TrimSpace(snap.WorkspacePath))
		if ws == "" {
			continue
		}
		rel, relErr := filepath.Rel(cvRoot, ws)
		if relErr != nil || strings.HasPrefix(rel, "..") {
			continue
		}
		segs := strings.Split(filepath.ToSlash(rel), "/")
		if len(segs) > 0 && isSinglePathSegment(segs[0]) {
			out[segs[0]] = snap
		}
	}
	return out, nil
}

func (s *Service) readAssistantMigrationTimestamps(stateDir string) map[string]int64 {
	out := make(map[string]int64)
	stateDataDir, err := s.assistantStateDir(stateDir)
	if err != nil {
		return out
	}
	raw, err := privatefs.ReadFile(filepath.Join(stateDataDir, assistantWorkspacesStateFile), maxAssistantStateBytes)
	if err != nil {
		return out
	}
	var decoded persistedAssistantWorkspaces
	if json.Unmarshal(raw, &decoded) != nil {
		return out
	}
	for agentID, entry := range decoded.Assistants {
		if entry.LastMigratedAtMs > 0 {
			out[agentID] = entry.LastMigratedAtMs
		}
	}
	return out
}

func measureNestedRealSubdir(ctx context.Context, baseRoot *os.Root, subpath []string, budget *scanBudget) (int64, bool) {
	if len(subpath) == 0 {
		return 0, false
	}
	opened := make([]*os.Root, 0, len(subpath))
	defer func() {
		for i := len(opened) - 1; i >= 0; i-- {
			_ = opened[i].Close()
		}
	}()
	cur := baseRoot
	for i := 0; i < len(subpath)-1; i++ {
		next, exists, unsafeLink, err := openRealSubroot(cur, subpath[i])
		if unsafeLink || err != nil || !exists || next == nil {
			return 0, false
		}
		opened = append(opened, next)
		cur = next
	}
	leaf := subpath[len(subpath)-1]
	info, lErr := cur.Lstat(leaf)
	if lErr != nil || isSymlinkOrReparse(info) || !info.IsDir() {
		return 0, false
	}
	sub := scanChildTreeSafe(ctx, cur, leaf, treeScanOptions{Budget: budget})
	return sub.Bytes, sub.Truncated || sub.Incomplete
}

func measureLegacyPlaygroundExcludingProtected(
	ctx context.Context,
	wsRoot *os.Root,
	budget *scanBudget,
) (playgroundBytes int64, previousContextBytes int64, incomplete bool) {
	pgRoot, exists, unsafeLink, err := openRealSubroot(wsRoot, "playground")
	if unsafeLink || !exists || pgRoot == nil {
		return 0, 0, err != nil && !unsafeLink && !errors.Is(err, fs.ErrNotExist)
	}
	defer func() { _ = pgRoot.Close() }()

	trunc, readErr := readRootDirBatched(ctx, pgRoot, budget, func(entry os.DirEntry) bool {
		name := entry.Name()
		if !isSinglePathSegment(name) || isProtectedName(name) {
			return true
		}
		info, lErr := pgRoot.Lstat(name)
		if lErr != nil || isSymlinkOrReparse(info) {
			return true
		}
		if name == previousContextDirName {
			if info.IsDir() {
				sub := scanChildTreeSafe(ctx, pgRoot, name, treeScanOptions{Budget: budget})
				previousContextBytes += sub.Bytes
				if sub.Truncated || sub.Incomplete {
					incomplete = true
				}
			}
			return true
		}
		if strings.HasPrefix(name, orphanedProjectionDirPrefix) {
			return true
		}
		if info.IsDir() {
			sub := scanChildTreeSafe(ctx, pgRoot, name, treeScanOptions{Budget: budget})
			playgroundBytes += sub.Bytes
			if sub.Truncated || sub.Incomplete {
				incomplete = true
			}
		} else if info.Mode().IsRegular() {
			playgroundBytes += info.Size()
		}
		return true
	})
	if trunc || (readErr != nil && !errors.Is(readErr, fs.ErrNotExist) && !errors.Is(readErr, context.Canceled) && !errors.Is(readErr, context.DeadlineExceeded)) {
		incomplete = true
	}
	return playgroundBytes, previousContextBytes, incomplete
}

func makeRealSubtreeWritableRoot(parentRoot *os.Root, name string) error {
	return makeRealSubtreeWritableDepth(parentRoot, name, 0, defaultMaxScanDepth+4)
}

func makeRealSubtreeWritableDepth(parentRoot *os.Root, name string, depth, maxDepth int) error {
	if parentRoot == nil || !isSinglePathSegment(name) || depth > maxDepth {
		return nil
	}
	childRoot, exists, unsafeLink, err := openRealSubroot(parentRoot, name)
	if unsafeLink || err != nil || !exists || childRoot == nil {
		return nil
	}
	defer func() { _ = childRoot.Close() }()

	if dirFile, openErr := childRoot.Open("."); openErr == nil {
		_ = dirFile.Chmod(0o700)
		entries, _ := dirFile.ReadDir(-1)
		_ = dirFile.Close()
		for _, entry := range entries {
			childName := entry.Name()
			if !isSinglePathSegment(childName) {
				continue
			}
			info, lErr := childRoot.Lstat(childName)
			if lErr != nil || isSymlinkOrReparse(info) {
				continue
			}
			if info.IsDir() {
				_ = makeRealSubtreeWritableDepth(childRoot, childName, depth+1, maxDepth)
			} else if runtime.GOOS == "windows" && info.Mode().IsRegular() && info.Mode().Perm()&0o200 == 0 {
				if f, fErr := childRoot.Open(childName); fErr == nil {
					_ = f.Chmod(0o600)
					_ = f.Close()
				}
			}
		}
	}
	return nil
}

func isDirectoryTreeStrictlyEmpty(dirRoot *os.Root, maxDepth int) bool {
	return isDirectoryTreeStrictlyEmptyDepth(dirRoot, 0, maxDepth)
}

func isDirectoryTreeStrictlyEmptyDepth(dirRoot *os.Root, depth, maxDepth int) bool {
	if dirRoot == nil || depth > maxDepth {
		return false
	}
	f, err := dirRoot.Open(".")
	if err != nil {
		return false
	}
	defer func() { _ = f.Close() }()
	for {
		batch, readErr := f.ReadDir(readDirBatchSize)
		for _, entry := range batch {
			name := entry.Name()
			if !isSinglePathSegment(name) {
				return false
			}
			info, lErr := dirRoot.Lstat(name)
			if lErr != nil || isSymlinkOrReparse(info) || !info.IsDir() {
				return false
			}
			sub, exists, unsafeLink, openErr := openRealSubroot(dirRoot, name)
			if unsafeLink || openErr != nil || !exists || sub == nil {
				return false
			}
			ok := isDirectoryTreeStrictlyEmptyDepth(sub, depth+1, maxDepth)
			_ = sub.Close()
			if !ok {
				return false
			}
		}
		if errors.Is(readErr, io.EOF) {
			return true
		}
		if readErr != nil {
			return false
		}
	}
}

func walkTaskWorkspaces(
	ctx context.Context,
	twRoot *os.Root,
	twDisplayPath string,
	budget *scanBudget,
	incomplete *bool,
	onTask func(tasksRoot *os.Root, entry taskWorkspacesVisitEntry) bool,
) {
	openNamedChild := func(parent *os.Root, name string, fn func(*os.Root) bool) bool {
		child, exists, unsafeLink, err := openRealSubroot(parent, name)
		if unsafeLink || !exists || child == nil {
			if err != nil && !unsafeLink && !errors.Is(err, fs.ErrNotExist) {
				*incomplete = true
			}
			return true
		}
		keepGoing := fn(child)
		_ = child.Close()
		return keepGoing
	}

	visitKeys := func(parent *os.Root, fn func(key string, root *os.Root) bool) bool {
		trunc, err := readRootDirBatched(ctx, parent, budget, func(entry os.DirEntry) bool {
			key := entry.Name()
			if !isSinglePathSegment(key) {
				return true
			}
			child, exists, unsafeLink, openErr := openRealSubroot(parent, key)
			if unsafeLink || !exists || child == nil {
				if openErr != nil && !unsafeLink && !errors.Is(openErr, fs.ErrNotExist) {
					*incomplete = true
				}
				return true
			}
			keepGoing := fn(key, child)
			_ = child.Close()
			return keepGoing
		})
		if trunc || (err != nil && !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded)) {
			*incomplete = true
		}
		return !trunc && ctx.Err() == nil && !budget.truncated
	}

	openNamedChild(twRoot, "tenants", func(tenantsRoot *os.Root) bool {
		return visitKeys(tenantsRoot, func(tenantKey string, tenantRoot *os.Root) bool {
			return openNamedChild(tenantRoot, "agents", func(agentsRoot *os.Root) bool {
				return visitKeys(agentsRoot, func(agentKey string, agentRoot *os.Root) bool {
					return openNamedChild(agentRoot, "rooms", func(roomsRoot *os.Root) bool {
						return visitKeys(roomsRoot, func(roomKey string, roomRoot *os.Root) bool {
							return openNamedChild(roomRoot, "tasks", func(tasksRoot *os.Root) bool {
								trunc, err := readRootDirBatched(ctx, tasksRoot, budget, func(entry os.DirEntry) bool {
									taskName := entry.Name()
									if !isSinglePathSegment(taskName) {
										return true
									}
									info, lErr := tasksRoot.Lstat(taskName)
									if lErr != nil || isSymlinkOrReparse(info) || !info.IsDir() {
										return true
									}
									relID := filepath.ToSlash(filepath.Join("tenants", tenantKey, "agents", agentKey, "rooms", roomKey, "tasks", taskName))
									fullPath := filepath.Join(twDisplayPath, "tenants", tenantKey, "agents", agentKey, "rooms", roomKey, "tasks", taskName)
									return onTask(tasksRoot, taskWorkspacesVisitEntry{
										tenantKey: tenantKey,
										agentKey:  agentKey,
										roomKey:   roomKey,
										taskName:  taskName,
										relID:     relID,
										fullPath:  fullPath,
									})
								})
								if trunc || (err != nil && !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded)) {
									*incomplete = true
								}
								return !trunc && ctx.Err() == nil && !budget.truncated
							})
						})
					})
				})
			})
		})
	})
}

func parseArchivedTaskRelID(relID string) (tenantKey, agentKey, roomKey, taskName string, ok bool) {
	parts := strings.Split(strings.TrimSpace(relID), "/")
	if len(parts) != 8 || parts[0] != "tenants" || parts[2] != "agents" || parts[4] != "rooms" || parts[6] != "tasks" {
		return "", "", "", "", false
	}
	tenantKey, agentKey, roomKey, taskName = parts[1], parts[3], parts[5], parts[7]
	if !isSinglePathSegment(tenantKey) || !isSinglePathSegment(agentKey) || !isSinglePathSegment(roomKey) || !isSinglePathSegment(taskName) {
		return "", "", "", "", false
	}
	if !strings.HasPrefix(taskName, workitemDirPrefix) || isProtectedName(taskName) {
		return "", "", "", "", false
	}
	return tenantKey, agentKey, roomKey, taskName, true
}

func openTaskParentRoot(twRoot *os.Root, tenantKey, agentKey, roomKey string) (*os.Root, func(), error) {
	segments := []string{"tenants", tenantKey, "agents", agentKey, "rooms", roomKey, "tasks"}
	opened := make([]*os.Root, 0, len(segments))
	closeAll := func() {
		for i := len(opened) - 1; i >= 0; i-- {
			_ = opened[i].Close()
		}
	}
	cur := twRoot
	for _, seg := range segments {
		next, exists, unsafeLink, err := openRealSubroot(cur, seg)
		if unsafeLink || err != nil || !exists || next == nil {
			closeAll()
			if err != nil {
				return nil, func() {}, err
			}
			return nil, func() {}, fs.ErrNotExist
		}
		opened = append(opened, next)
		cur = next
	}
	return cur, closeAll, nil
}

func friendlyTaskLabel(taskName string) string {
	trimmed := strings.TrimSpace(taskName)
	trimmed = strings.TrimPrefix(trimmed, workitemDirPrefix)
	if len(trimmed) > 16 {
		return "Task " + trimmed[:8] + "…" + trimmed[len(trimmed)-4:]
	}
	if trimmed == "" {
		return "Task"
	}
	return "Task " + trimmed
}

func friendlyContextLabel(hashName, agentID string) string {
	shortHash := hashName
	if len(shortHash) > 8 {
		shortHash = shortHash[:8]
	}
	if strings.TrimSpace(agentID) != "" {
		return agentID + " · " + shortHash
	}
	return "Workspace " + shortHash
}

func canonicalPathKey(raw string) string {
	cleaned := filepath.Clean(strings.TrimSpace(raw))
	if cleaned == "" {
		return ""
	}
	if realParent, err := filepath.EvalSymlinks(filepath.Dir(cleaned)); err == nil && realParent != "" {
		cleaned = filepath.Join(realParent, filepath.Base(cleaned))
	}
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		cleaned = strings.ToLower(cleaned)
	}
	return cleaned
}

func sortStaleCacheItems(items []HistoryReclaimStaleCacheItem) {
	slices.SortFunc(items, func(a, b HistoryReclaimStaleCacheItem) int {
		if a.Bytes != b.Bytes {
			if a.Bytes > b.Bytes {
				return -1
			}
			return 1
		}
		return strings.Compare(a.ID, b.ID)
	})
}

func sortArchivedTaskItems(items []HistoryReclaimArchivedTaskItem) {
	slices.SortFunc(items, func(a, b HistoryReclaimArchivedTaskItem) int {
		if a.Bytes != b.Bytes {
			if a.Bytes > b.Bytes {
				return -1
			}
			return 1
		}
		if a.IdleDays != b.IdleDays {
			if a.IdleDays > b.IdleDays {
				return -1
			}
			return 1
		}
		return strings.Compare(a.ID, b.ID)
	})
}

func sortContextViewItems(items []HistoryReclaimContextViewItem) {
	slices.SortFunc(items, func(a, b HistoryReclaimContextViewItem) int {
		if a.Bytes != b.Bytes {
			if a.Bytes > b.Bytes {
				return -1
			}
			return 1
		}
		return strings.Compare(a.ID, b.ID)
	})
}
