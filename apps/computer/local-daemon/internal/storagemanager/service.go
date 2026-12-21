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
	ActiveToolDirs          func() []string
	BeforeRemoveRuntimeHome func(provider, homePath string) error
	Logger                  *slog.Logger
	Now                     func() time.Time
	CacheTTL                time.Duration
	ScanTimeout             time.Duration
	TransientGraceWindow    time.Duration
	MaxScanEntries          int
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
	if deps.TransientGraceWindow == 0 {
		deps.TransientGraceWindow = defaultTransientGraceWindow
	}
	if deps.MaxScanEntries <= 0 {
		deps.MaxScanEntries = defaultMaxScanEntries
	}
	return &Service{deps: deps}
}

// Summary returns a cached (30s TTL) or freshly scanned storage summary for
// StateDirectory, coalescing concurrent scans via singleflight. Truncated
// partial scans are never cached as complete summaries.
func (s *Service) Summary(ctx context.Context, forceRefresh bool) (StorageSummary, error) {
	stateDir := strings.TrimSpace(s.deps.StateDirectory)
	if stateDir == "" {
		return StorageSummary{}, ErrStateDirectoryMissing
	}

	s.mu.Lock()
	now := s.deps.Now()
	if !forceRefresh && s.cached != nil && !s.cached.Truncated && now.Sub(s.cachedAt) < s.deps.CacheTTL {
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
			out.Cached = !out.Truncated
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
	if err == nil && !summary.Truncated && s.generation == flight.generation {
		copied := cloneSummary(summary)
		copied.Cached = false
		s.cached = &copied
		s.cachedAt = s.deps.Now()
	} else if err == nil && summary.Truncated && s.generation == flight.generation {
		s.cached = nil
	}
	if s.inFlight == flight {
		s.inFlight = nil
	}
	close(flight.done)
	s.mu.Unlock()

	return summary, err
}

// Cleanup runs strictly allowlisted cleanup categories, protects all active
// operations, active tool prewarm/verify dirs, and held locks, invalidates the
// cache, and reports strictly confirmed freed bytes (never global scan delta).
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
	var totalFreed int64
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
			catRes = s.cleanupStaleToolCaches(ctx, cleanRoot)
		}
		catRes.Status = classifyCategoryStatus(catRes)
		results = append(results, catRes)
		totalFreed += catRes.FreedBytes
		totalCleaned += catRes.CleanedItems
		totalSkipped += catRes.SkippedItems
		totalSkippedActive += catRes.SkippedActiveItems
		allErrors = append(allErrors, catRes.Errors...)
	}

	// Invalidate cache generation and capture a post-cleanup scan.
	s.mu.Lock()
	s.generation++
	s.cached = nil
	s.inFlight = nil
	s.mu.Unlock()

	afterSummary, err := s.scanFresh(ctx, cleanRoot)
	if err != nil {
		return CleanupResult{}, err
	}

	if !afterSummary.Truncated {
		s.mu.Lock()
		copied := cloneSummary(afterSummary)
		copied.Cached = false
		s.cached = &copied
		s.cachedAt = s.deps.Now()
		s.mu.Unlock()
	}

	return CleanupResult{
		BeforeBytes:        beforeSummary.TotalBytes,
		AfterBytes:         afterSummary.TotalBytes,
		FreedBytes:         totalFreed,
		Incomplete:         beforeSummary.Truncated || afterSummary.Truncated,
		CleanedItems:       totalCleaned,
		SkippedItems:       totalSkipped,
		SkippedActiveItems: totalSkippedActive,
		Errors:             allErrors,
		Results:            results,
		Summary:            afterSummary,
	}, nil
}

func classifyCategoryStatus(res CleanupCategoryResult) CleanupCategoryStatus {
	if len(res.Errors) > 0 {
		if res.CleanedItems > 0 || res.FreedBytes > 0 {
			return CleanupStatusPartial
		}
		return CleanupStatusFailed
	}
	if res.CleanedItems == 0 && (res.SkippedItems > 0 || res.SkippedActiveItems > 0) {
		return CleanupStatusSkipped
	}
	if res.CleanedItems > 0 && (res.SkippedItems > 0 || res.SkippedActiveItems > 0) {
		return CleanupStatusPartial
	}
	return CleanupStatusSucceeded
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
	var toolDirs []string
	if s.deps.ActiveToolDirs != nil {
		toolDirs = s.deps.ActiveToolDirs()
	}
	return ops, residents, buildActiveTracker(ops, residents, toolDirs)
}

func (s *Service) scanFresh(ctx context.Context, stateDir string) (StorageSummary, error) {
	if s.deps.OnScanExecuted != nil {
		s.deps.OnScanExecuted()
	}
	scanCtx, cancel := context.WithTimeout(ctx, s.deps.ScanTimeout)
	defer cancel()

	now := s.deps.Now()
	budget := newScanBudget(s.deps.MaxScanEntries)
	topK := newContextTopK(maxContextItems)

	ops, _, active := s.activeSnapshot()
	categories := make([]StorageDirectoryStat, 0, 10)

	// 1. context-views
	cvStat := scanNamedContexts(scanCtx, "context_views", filepath.Join(stateDir, "context-views"), active, budget, topK)
	categories = append(categories, cvStat)

	// 2. task-workspaces
	twStat := scanNamedContexts(scanCtx, "task_workspaces", filepath.Join(stateDir, "task-workspaces"), active, budget, topK)
	categories = append(categories, twStat)

	// 3. runtime-homes
	rhStat := scanRuntimeHomes(scanCtx, filepath.Join(stateDir, "runtime-homes"), active, budget, topK)
	categories = append(categories, rhStat)

	// 4. worktrees (read-only accounting; never cleaned by Storage Manager)
	wtStat := scanNamedContexts(scanCtx, "worktrees", filepath.Join(stateDir, "worktrees"), active, budget, topK)
	categories = append(categories, wtStat)

	// 5. operation-tmp
	opTmpStat, _ := scanOperationTmp(scanCtx, filepath.Join(stateDir, "operation-tmp"), active, budget)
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
		res := scanTreeSafe(scanCtx, dirPath, treeScanOptions{Budget: budget})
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
	toolsRes := scanTreeSafe(scanCtx, toolsRoot, treeScanOptions{Budget: budget, SkipDirectSubdir: "browser-profiles"})
	toolsReclaimable, toolsActiveCount, toolsCacheTruncated := scanComputerToolsCachesReclaimable(
		scanCtx,
		toolsRoot,
		active,
		now,
		s.deps.TransientGraceWindow,
		budget,
	)
	categories = append(categories, StorageDirectoryStat{
		Key:              "computer_tools",
		Bytes:            toolsRes.Bytes,
		ReclaimableBytes: toolsReclaimable,
		EntryCount:       toolsRes.EntryCount,
		ActiveCount:      toolsActiveCount,
		Exists:           toolsRes.Exists,
		Truncated:        toolsRes.Truncated || toolsCacheTruncated,
		Path:             toolsRoot,
	})

	// 8. browser-profiles (prefer <state>/computer-tools/browser-profiles, also account <state>/browser-profiles)
	bpNested := filepath.Join(toolsRoot, "browser-profiles")
	bpTop := filepath.Join(stateDir, "browser-profiles")
	bpNestedRes := scanTreeSafe(scanCtx, bpNested, treeScanOptions{Budget: budget})
	bpTopRes := scanTreeSafe(scanCtx, bpTop, treeScanOptions{Budget: budget})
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
	truncated := budget.truncated || scanCtx.Err() != nil
	for _, cat := range categories {
		totalBytes += cat.Bytes
		reclaimableBytes += cat.ReclaimableBytes
		if cat.Truncated {
			truncated = true
		}
	}

	return StorageSummary{
		ScannedAtMs:           now.UnixMilli(),
		Cached:                false,
		Truncated:             truncated,
		StateDirectory:        stateDir,
		TotalBytes:            totalBytes,
		ReclaimableBytes:      reclaimableBytes,
		ActiveOperationsCount: len(ops),
		Categories:            categories,
		Contexts:              topK.finalize(),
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
	// Strictly sum confirmed removals returned by PruneRuntimeHomes (never global diff).
	res.FreedBytes = report.TotalFreedBytes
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
	beforeStat, _ := scanOperationTmp(ctx, root, active, nil)
	removed, bytesFreed, err := workspace.PruneOperationTemps(root, s.deps.Logger)
	if err != nil {
		res.Errors = append(res.Errors, err.Error())
	}
	after := scanTreeSafe(ctx, root, treeScanOptions{})
	afterStat, _ := scanOperationTmp(ctx, root, active, nil)
	res.AfterBytes = after.Bytes
	// Strictly report confirmed freed bytes from PruneOperationTemps.
	res.FreedBytes = bytesFreed
	res.CleanedItems = removed
	res.SkippedActiveItems = max(beforeStat.ActiveCount, afterStat.ActiveCount)
	res.SkippedItems = res.SkippedActiveItems
	return res
}

// cleanupStaleToolCaches cleans ONLY verified stale computer-tools transient
// caches (computer-tools/catalog and expired computer-tools/browser-verify-*).
// Git worktrees are strictly excluded from generic storage cleanup so
// concurrently initialized or edited worktrees can never be harmed.
func (s *Service) cleanupStaleToolCaches(ctx context.Context, stateDir string) CleanupCategoryResult {
	toolsRoot := filepath.Join(stateDir, "computer-tools")
	catalogDir := filepath.Join(toolsRoot, "catalog")
	now := s.deps.Now()
	grace := s.deps.TransientGraceWindow

	measureScope := func() int64 {
		var total int64
		total += scanTreeSafe(ctx, catalogDir, treeScanOptions{}).Bytes
		_, _ = readDirBatched(ctx, toolsRoot, nil, func(entry os.DirEntry) bool {
			if strings.HasPrefix(entry.Name(), "browser-verify-") {
				total += scanTreeSafe(ctx, filepath.Join(toolsRoot, entry.Name()), treeScanOptions{}).Bytes
			}
			return true
		})
		return total
	}

	beforeBytes := measureScope()
	res := CleanupCategoryResult{
		Category:    CategoryStaleWorktreesAndCaches,
		BeforeBytes: beforeBytes,
	}

	_, _, active := s.activeSnapshot()
	var confirmedFreed int64

	// 1. Clean stale computer-tools/catalog cache ONLY when no Operation,
	// Prewarm lease, active lock, or recent mtime grace window protects it.
	if info, err := os.Lstat(catalogDir); err == nil && info.IsDir() && info.Mode()&os.ModeSymlink == 0 {
		sub := scanTreeSafe(ctx, catalogDir, treeScanOptions{})
		if sub.EntryCount > 0 || sub.Bytes > 0 {
			if active.hasActiveOps || active.isToolDirActive(catalogDir) || directoryHasActiveLock(catalogDir) || isWithinGraceWindow(now, sub.ModTime, grace) {
				res.SkippedActiveItems++
				res.SkippedItems++
			} else {
				cleaned, skipped, freed, errs := removeChildrenSafe(catalogDir, true)
				res.CleanedItems += cleaned
				res.SkippedItems += skipped
				confirmedFreed += freed
				res.Errors = append(res.Errors, errs...)
			}
		}
	}

	// 2. Clean stale browser-verify-* temporary directories ONLY when no
	// Operation, verifyUserChrome lease, active lock, or grace window protects them.
	_, _ = readDirBatched(ctx, toolsRoot, nil, func(entry os.DirEntry) bool {
		if !strings.HasPrefix(entry.Name(), "browser-verify-") {
			return true
		}
		childPath := filepath.Join(toolsRoot, entry.Name())
		info, statErr := os.Lstat(childPath)
		if statErr != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return true
		}
		sub := scanTreeSafe(ctx, childPath, treeScanOptions{})
		if active.hasActiveOps || active.isToolDirActive(childPath) || directoryHasActiveLock(childPath) || isWithinGraceWindow(now, sub.ModTime, grace) {
			res.SkippedActiveItems++
			res.SkippedItems++
			return true
		}
		removed, skipped, freed, errs := removeSubtreeNoFollowCounted(childPath)
		confirmedFreed += freed
		res.SkippedItems += skipped
		res.Errors = append(res.Errors, errs...)
		if removed > 0 && len(errs) == 0 {
			res.CleanedItems++
		}
		return true
	})

	res.AfterBytes = measureScope()
	res.FreedBytes = confirmedFreed
	return res
}

func cloneSummary(src StorageSummary) StorageSummary {
	out := src
	out.Categories = slices.Clone(src.Categories)
	out.Contexts = slices.Clone(src.Contexts)
	return out
}
