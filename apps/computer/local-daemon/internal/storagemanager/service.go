package storagemanager

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	defaultCacheTTL    = 30 * time.Second
	defaultScanTimeout = 10 * time.Second
)

// Dependencies wires Local Daemon state and active-operation inspectors into
// the Storage Manager service.
type Dependencies struct {
	StateDirectory          string
	ActiveOperations        func() []ActiveOperation
	LiveResidents           func() []LiveResident
	BeforeRemoveRuntimeHome func(provider, homePath string) error
	Logger                  *slog.Logger
	Now                     func() time.Time
	CacheTTL                time.Duration
	ScanTimeout             time.Duration
	// OnScanExecuted is an optional test hook called once per physical disk scan.
	OnScanExecuted func()
}

type inFlightScan struct {
	done       chan struct{}
	summary    StorageSummary
	err        error
	generation uint64
}

// Service implements symlink-safe local disk scanning with a 30s TTL cache,
// singleflight scan coalescing, and strictly allowlisted cleanup categories.
type Service struct {
	deps Dependencies

	mu         sync.Mutex
	cached     *StorageSummary
	cachedAt   time.Time
	generation uint64
	inFlight   *inFlightScan

	cleanupMu sync.Mutex
}

// NewService creates a Local Daemon Storage Manager service.
func NewService(deps Dependencies) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	if deps.CacheTTL <= 0 {
		deps.CacheTTL = defaultCacheTTL
	}
	if deps.ScanTimeout <= 0 {
		deps.ScanTimeout = defaultScanTimeout
	}
	return &Service{deps: deps}
}

// Summary returns a cached (30s TTL) or freshly scanned storage summary for
// StateDirectory, coalescing concurrent scans via singleflight.
func (s *Service) Summary(ctx context.Context, forceRefresh bool) (StorageSummary, error) {
	stateDir := strings.TrimSpace(s.deps.StateDirectory)
	if stateDir == "" {
		return StorageSummary{}, ErrStateDirectoryMissing
	}

	s.mu.Lock()
	now := s.deps.Now()
	if !forceRefresh && s.cached != nil && now.Sub(s.cachedAt) < s.deps.CacheTTL {
		out := cloneSummary(*s.cached)
		out.Cached = true
		s.mu.Unlock()
		return out, nil
	}
	if !forceRefresh && s.inFlight != nil {
		flight := s.inFlight
		s.mu.Unlock()
		select {
		case <-flight.done:
			out := cloneSummary(flight.summary)
			out.Cached = true
			return out, flight.err
		case <-ctx.Done():
			return StorageSummary{}, ctx.Err()
		}
	}

	flight := &inFlightScan{
		done:       make(chan struct{}),
		generation: s.generation,
	}
	if !forceRefresh {
		s.inFlight = flight
	}
	s.mu.Unlock()

	summary, err := s.scanFresh(ctx, filepath.Clean(stateDir))

	s.mu.Lock()
	flight.summary = summary
	flight.err = err
	if err == nil && s.generation == flight.generation {
		copied := cloneSummary(summary)
		copied.Cached = false
		s.cached = &copied
		s.cachedAt = s.deps.Now()
	}
	if s.inFlight == flight {
		s.inFlight = nil
	}
	close(flight.done)
	s.mu.Unlock()

	return summary, err
}

// Cleanup runs strictly allowlisted cleanup categories, protects all active
// operations and held locks, invalidates the cache, and returns real before/after
// byte deltas.
func (s *Service) Cleanup(ctx context.Context, req CleanupRequest) (CleanupResult, error) {
	stateDir := strings.TrimSpace(s.deps.StateDirectory)
	if stateDir == "" {
		return CleanupResult{}, ErrStateDirectoryMissing
	}
	if len(req.Categories) == 0 {
		return CleanupResult{}, ErrInvalidRequest
	}
	categories := make([]CleanupCategory, 0, len(req.Categories))
	for _, cat := range req.Categories {
		if !IsValidCleanupCategory(cat) {
			return CleanupResult{}, fmt.Errorf("%w: %q", ErrInvalidCategory, cat)
		}
		if !slices.Contains(categories, cat) {
			categories = append(categories, cat)
		}
	}

	s.cleanupMu.Lock()
	defer s.cleanupMu.Unlock()

	cleanRoot := filepath.Clean(stateDir)
	beforeSummary, err := s.scanFresh(ctx, cleanRoot)
	if err != nil {
		return CleanupResult{}, err
	}

	results := make([]CleanupCategoryResult, 0, len(categories))
	allErrors := make([]string, 0)
	totalCleaned := 0
	totalSkipped := 0
	totalSkippedActive := 0

	for _, cat := range categories {
		var catRes CleanupCategoryResult
		switch cat {
		case CategoryRuntimeHomesIdle:
			catRes = s.cleanupRuntimeHomesIdle(ctx, cleanRoot)
		case CategoryOperationTmpStale:
			catRes = s.cleanupOperationTmpStale(ctx, cleanRoot)
		case CategoryStaleWorktreesAndCaches:
			catRes = s.cleanupStaleWorktreesAndCaches(ctx, cleanRoot)
		}
		results = append(results, catRes)
		totalCleaned += catRes.CleanedItems
		totalSkipped += catRes.SkippedItems
		totalSkippedActive += catRes.SkippedActiveItems
		allErrors = append(allErrors, catRes.Errors...)
	}

	// Invalidate cache generation and capture an authoritative post-cleanup scan.
	s.mu.Lock()
	s.generation++
	s.cached = nil
	s.inFlight = nil
	s.mu.Unlock()

	afterSummary, err := s.scanFresh(ctx, cleanRoot)
	if err != nil {
		return CleanupResult{}, err
	}

	s.mu.Lock()
	copied := cloneSummary(afterSummary)
	copied.Cached = false
	s.cached = &copied
	s.cachedAt = s.deps.Now()
	s.mu.Unlock()

	freed := beforeSummary.TotalBytes - afterSummary.TotalBytes
	if freed < 0 {
		freed = 0
	}

	return CleanupResult{
		BeforeBytes:        beforeSummary.TotalBytes,
		AfterBytes:         afterSummary.TotalBytes,
		FreedBytes:         freed,
		CleanedItems:       totalCleaned,
		SkippedItems:       totalSkipped,
		SkippedActiveItems: totalSkippedActive,
		Errors:             allErrors,
		Results:            results,
		Summary:            afterSummary,
	}, nil
}

func (s *Service) activeSnapshot() ([]ActiveOperation, []LiveResident, activeTracker) {
	var ops []ActiveOperation
	if s.deps.ActiveOperations != nil {
		ops = s.deps.ActiveOperations()
	}
	var residents []LiveResident
	if s.deps.LiveResidents != nil {
		residents = s.deps.LiveResidents()
	}
	return ops, residents, buildActiveTracker(ops, residents)
}

func (s *Service) scanFresh(ctx context.Context, stateDir string) (StorageSummary, error) {
	if s.deps.OnScanExecuted != nil {
		s.deps.OnScanExecuted()
	}
	scanCtx, cancel := context.WithTimeout(ctx, s.deps.ScanTimeout)
	defer cancel()

	ops, _, active := s.activeSnapshot()
	categories := make([]StorageDirectoryStat, 0, 10)
	contexts := make([]ContextUsageItem, 0, 16)

	// 1. context-views
	cvStat, cvContexts := scanNamedContexts(scanCtx, "context_views", filepath.Join(stateDir, "context-views"), active)
	categories = append(categories, cvStat)
	contexts = append(contexts, cvContexts...)

	// 2. task-workspaces
	twStat, twContexts := scanNamedContexts(scanCtx, "task_workspaces", filepath.Join(stateDir, "task-workspaces"), active)
	categories = append(categories, twStat)
	contexts = append(contexts, twContexts...)

	// 3. runtime-homes
	rhStat, rhContexts := scanRuntimeHomes(scanCtx, filepath.Join(stateDir, "runtime-homes"), active)
	categories = append(categories, rhStat)
	contexts = append(contexts, rhContexts...)

	// 4. worktrees
	wtStat, wtContexts := scanNamedContexts(scanCtx, "worktrees", filepath.Join(stateDir, "worktrees"), active)
	categories = append(categories, wtStat)
	contexts = append(contexts, wtContexts...)

	// 5. operation-tmp
	opTmpStat, _ := scanOperationTmp(scanCtx, filepath.Join(stateDir, "operation-tmp"), active)
	categories = append(categories, opTmpStat)

	// 6. local-models, local-speech, local-tts (read-only accounting; never cleaned here)
	for _, spec := range []struct {
		key string
		dir string
	}{
		{key: "local_models", dir: "local-models"},
		{key: "local_speech", dir: "local-speech"},
		{key: "local_tts", dir: "local-tts"},
	} {
		dirPath := filepath.Join(stateDir, spec.dir)
		res := scanTreeSafe(scanCtx, dirPath, treeScanOptions{})
		categories = append(categories, StorageDirectoryStat{
			Key:        spec.key,
			Bytes:      res.Bytes,
			EntryCount: res.EntryCount,
			Exists:     res.Exists,
			Truncated:  res.Truncated,
			Path:       dirPath,
		})
	}

	// 7. computer-tools (excluding browser-profiles subdir to prevent double counting)
	toolsRoot := filepath.Join(stateDir, "computer-tools")
	toolsRes := scanTreeSafe(scanCtx, toolsRoot, treeScanOptions{SkipDirectSubdir: "browser-profiles"})
	toolsReclaimable := scanComputerToolsCachesReclaimable(scanCtx, toolsRoot, active)
	categories = append(categories, StorageDirectoryStat{
		Key:              "computer_tools",
		Bytes:            toolsRes.Bytes,
		ReclaimableBytes: toolsReclaimable,
		EntryCount:       toolsRes.EntryCount,
		Exists:           toolsRes.Exists,
		Truncated:        toolsRes.Truncated,
		Path:             toolsRoot,
	})

	// 8. browser-profiles (prefer <state>/computer-tools/browser-profiles, also account <state>/browser-profiles)
	bpNested := filepath.Join(toolsRoot, "browser-profiles")
	bpTop := filepath.Join(stateDir, "browser-profiles")
	bpNestedRes := scanTreeSafe(scanCtx, bpNested, treeScanOptions{})
	bpTopRes := scanTreeSafe(scanCtx, bpTop, treeScanOptions{})
	bpPath := bpNested
	if !bpNestedRes.Exists && bpTopRes.Exists {
		bpPath = bpTop
	}
	categories = append(categories, StorageDirectoryStat{
		Key:        "browser_profiles",
		Bytes:      bpNestedRes.Bytes + bpTopRes.Bytes,
		EntryCount: bpNestedRes.EntryCount + bpTopRes.EntryCount,
		Exists:     bpNestedRes.Exists || bpTopRes.Exists,
		Truncated:  bpNestedRes.Truncated || bpTopRes.Truncated,
		Path:       bpPath,
	})

	var totalBytes int64
	var reclaimableBytes int64
	for _, cat := range categories {
		totalBytes += cat.Bytes
		reclaimableBytes += cat.ReclaimableBytes
	}

	return StorageSummary{
		ScannedAtMs:           s.deps.Now().UnixMilli(),
		Cached:                false,
		StateDirectory:        stateDir,
		TotalBytes:            totalBytes,
		ReclaimableBytes:      reclaimableBytes,
		ActiveOperationsCount: len(ops),
		Categories:            categories,
		Contexts:              sortAndCapContexts(contexts),
	}, nil
}

func (s *Service) cleanupRuntimeHomesIdle(ctx context.Context, stateDir string) CleanupCategoryResult {
	root := filepath.Join(stateDir, "runtime-homes")
	before := scanTreeSafe(ctx, root, treeScanOptions{})
	res := CleanupCategoryResult{
		Category:    CategoryRuntimeHomesIdle,
		BeforeBytes: before.Bytes,
	}
	if !before.Exists || before.IsSymlink {
		res.AfterBytes = before.Bytes
		return res
	}
	_, _, active := s.activeSnapshot()
	// Use PruneRuntimeHomes with a future clock and zero retention bounds so
	// every unlocked, non-active managed runtime home is evicted while every
	// directory holding .runtime_lock, .resident_lock, or live resident lease is
	// strictly preserved.
	futureNow := s.deps.Now().Add(time.Hour)
	report, err := workspace.PruneRuntimeHomes(root, workspace.RuntimeHomePruneOptions{
		MaxIdleAge:         time.Nanosecond,
		MinKeepPerProvider: 0,
		Now:                func() time.Time { return futureNow },
		BeforeRemove: func(provider, homePath string) error {
			if active.matchesPathOrName(homePath, filepath.Base(homePath)) {
				return errors.New("runtime home is actively referenced")
			}
			if s.deps.BeforeRemoveRuntimeHome != nil {
				return s.deps.BeforeRemoveRuntimeHome(provider, homePath)
			}
			return nil
		},
	}, s.deps.Logger)
	if err != nil {
		res.Errors = append(res.Errors, err.Error())
	}
	after := scanTreeSafe(ctx, root, treeScanOptions{})
	res.AfterBytes = after.Bytes
	if diff := before.Bytes - after.Bytes; diff > 0 {
		res.FreedBytes = diff
	}
	res.CleanedItems = report.TotalRemovedDirs
	res.SkippedActiveItems = report.TotalActiveDirs
	res.SkippedItems = report.TotalActiveDirs
	for _, p := range report.Providers {
		if p.FailedRemovals > 0 {
			res.SkippedItems += p.FailedRemovals
		}
	}
	return res
}

func (s *Service) cleanupOperationTmpStale(ctx context.Context, stateDir string) CleanupCategoryResult {
	root := filepath.Join(stateDir, "operation-tmp")
	before := scanTreeSafe(ctx, root, treeScanOptions{})
	res := CleanupCategoryResult{
		Category:    CategoryOperationTmpStale,
		BeforeBytes: before.Bytes,
	}
	if !before.Exists || before.IsSymlink {
		res.AfterBytes = before.Bytes
		return res
	}
	_, _, active := s.activeSnapshot()
	beforeStat, _ := scanOperationTmp(ctx, root, active)
	removed, _, err := workspace.PruneOperationTemps(root, s.deps.Logger)
	if err != nil {
		res.Errors = append(res.Errors, err.Error())
	}
	after := scanTreeSafe(ctx, root, treeScanOptions{})
	afterStat, _ := scanOperationTmp(ctx, root, active)
	res.AfterBytes = after.Bytes
	if diff := before.Bytes - after.Bytes; diff > 0 {
		res.FreedBytes = diff
	}
	res.CleanedItems = removed
	res.SkippedActiveItems = max(beforeStat.ActiveCount, afterStat.ActiveCount)
	res.SkippedItems = res.SkippedActiveItems
	return res
}

func (s *Service) cleanupStaleWorktreesAndCaches(ctx context.Context, stateDir string) CleanupCategoryResult {
	toolsRoot := filepath.Join(stateDir, "computer-tools")
	catalogDir := filepath.Join(toolsRoot, "catalog")
	worktreesRoot := filepath.Join(stateDir, "worktrees")

	measureScope := func() int64 {
		var total int64
		total += scanTreeSafe(ctx, catalogDir, treeScanOptions{}).Bytes
		total += scanTreeSafe(ctx, worktreesRoot, treeScanOptions{}).Bytes
		if entries, err := os.ReadDir(toolsRoot); err == nil {
			for _, entry := range entries {
				if strings.HasPrefix(entry.Name(), "browser-verify-") {
					total += scanTreeSafe(ctx, filepath.Join(toolsRoot, entry.Name()), treeScanOptions{}).Bytes
				}
			}
		}
		return total
	}

	beforeBytes := measureScope()
	res := CleanupCategoryResult{
		Category:    CategoryStaleWorktreesAndCaches,
		BeforeBytes: beforeBytes,
	}

	_, _, active := s.activeSnapshot()

	// 1. Clean transient computer-tools/catalog cache (never follows symlinks).
	if info, err := os.Lstat(catalogDir); err == nil && info.IsDir() && info.Mode()&os.ModeSymlink == 0 {
		cleaned, skipped, _, errs := removeChildrenSafe(catalogDir, true)
		res.CleanedItems += cleaned
		res.SkippedItems += skipped
		res.Errors = append(res.Errors, errs...)
	}

	// 2. Clean unlocked browser-verify-* temporary directories only when no Operations are running.
	if entries, err := os.ReadDir(toolsRoot); err == nil {
		for _, entry := range entries {
			if !strings.HasPrefix(entry.Name(), "browser-verify-") {
				continue
			}
			childPath := filepath.Join(toolsRoot, entry.Name())
			info, statErr := os.Lstat(childPath)
			if statErr != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
				continue
			}
			if active.hasActiveOps || directoryHasActiveLock(childPath) {
				res.SkippedActiveItems++
				res.SkippedItems++
				continue
			}
			if removeErr := removeSubtreeNoFollow(childPath); removeErr != nil {
				res.Errors = append(res.Errors, removeErr.Error())
				res.SkippedItems++
				continue
			}
			res.CleanedItems++
		}
	}

	// 3. Worktrees: ultra-conservative rule. Never remove any directory containing
	// files (potential uncommitted user work), never touch protected files, and
	// skip everything when any Operation is currently running. Only empty leftover
	// directories are removed; uncertain/non-empty worktrees increment skipped_active_items.
	if wtInfo, err := os.Lstat(worktreesRoot); err == nil && wtInfo.IsDir() && wtInfo.Mode()&os.ModeSymlink == 0 {
		if entries, readErr := os.ReadDir(worktreesRoot); readErr == nil {
			for _, entry := range entries {
				childPath := filepath.Join(worktreesRoot, entry.Name())
				childInfo, statErr := os.Lstat(childPath)
				if statErr != nil {
					continue
				}
				if childInfo.Mode()&os.ModeSymlink != 0 || isProtectedName(entry.Name()) {
					res.SkippedItems++
					continue
				}
				if active.hasActiveOps || directoryHasActiveLock(childPath) || active.matchesPathOrName(childPath, entry.Name()) {
					res.SkippedActiveItems++
					res.SkippedItems++
					continue
				}
				if !childInfo.IsDir() || !isStrictlyEmptyTree(childPath, defaultMaxScanDepth) {
					res.SkippedActiveItems++
					res.SkippedItems++
					continue
				}
				if removeErr := removeSubtreeNoFollow(childPath); removeErr != nil {
					res.Errors = append(res.Errors, removeErr.Error())
					res.SkippedItems++
					continue
				}
				res.CleanedItems++
			}
		}
	}

	afterBytes := measureScope()
	res.AfterBytes = afterBytes
	if diff := beforeBytes - afterBytes; diff > 0 {
		res.FreedBytes = diff
	}
	return res
}

func cloneSummary(src StorageSummary) StorageSummary {
	out := src
	out.Categories = slices.Clone(src.Categories)
	out.Contexts = slices.Clone(src.Contexts)
	return out
}
