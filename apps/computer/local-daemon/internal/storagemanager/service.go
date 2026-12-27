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

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	defaultCacheTTL    = 30 * time.Second
	defaultScanTimeout = 10 * time.Second
)

// Dependencies wires Local Daemon state and active-operation inspectors into
// the Storage Manager service.
type Dependencies struct {
	StateDirectory                       string
	ConfigPath                           string
	HomeDirectory                        string
	ProtectedPaths                       []string
	InitialDefaultAssistantWorkspaceRoot string
	InitialAssistantWorkspaceOverrides   map[string]computerconfig.AssistantWorkspaceOverride
	AssistantWorkspacesInstanceID        string
	AgentContexts                        func(context.Context) ([]AgentContextSnapshot, error)
	ActiveOperations                     func() []ActiveOperation
	LiveResidents                        func() []LiveResident
	AcquireAgentMigrationLock            func(agentID string) (release func(), ok bool)
	ActiveToolDirs                       func() []string
	ClaimToolDirForCleanup               func(dir string) (release func(), ok bool)
	BeforeRemoveRuntimeHome              func(provider, homePath string) error
	Logger                               *slog.Logger
	Now                                  func() time.Time
	CacheTTL                             time.Duration
	ScanTimeout                          time.Duration
	TransientGraceWindow                 time.Duration
	MaxScanEntries                       int
	MaxMigrationBytes                    int64
	MaxMigrationFiles                    int
	// OnScanExecuted is an optional test hook called once per physical disk scan.
	OnScanExecuted func()
	// DropWatcher optionally connects a host-side Living Drop-Folder watcher.
	DropWatcher *WorkspaceDropWatcher
	// History reclaim optional ViewStore hooks (Tier 2 safe reclaim).
	ActiveContextKeys      func() []string
	SharedTaskBoundTargets func(context.Context) (map[string]int, error)
	UnlinkSharedTaskTarget func(ctx context.Context, removedTargetPath string) (UnlinkedSharedTaskLinksResult, error)
}

type inFlightScan struct {
	done       chan struct{}
	summary    StorageSummary
	cacheable  bool
	err        error
	generation uint64
}

// Service implements os.Root-confined, symlink-safe local disk scanning with a
// 30s TTL cache, singleflight scan coalescing, and strictly allowlisted cleanup.
type Service struct {
	deps Dependencies

	mu         sync.Mutex
	cached     *StorageSummary
	cachedAt   time.Time
	generation uint64
	inFlight   *inFlightScan

	cleanupMu sync.Mutex

	awMu               sync.Mutex
	migrateMu          sync.Mutex
	historyPolicyMu    sync.Mutex
	autoHygieneMu      sync.Mutex
	autoHygieneCurrent *autoHygieneRun
	dropWatcher        *WorkspaceDropWatcher

	// Unexported test hooks for deterministic fault/race injection.
	autoHygieneStartDelay          time.Duration
	autoHygieneInterval            time.Duration
	onBeforePublishMigrationFile   func(dstRoot *os.Root, cand string) error
	onMigrationChunkCopied         func(chunkBytes int64) error
	disableHardlinkPublish         bool
	injectConfigReadError          func() error
	injectConfigSyncError          func() error
	injectConfigRollbackError      func() error
	injectStateRenameError         func() error
	injectCrashAfterConfigMirror   bool
	injectPostCommitSummaryError   func() error
	afterUpdateCommitBeforeSummary func()
	injectMigrationMetaSaveError   func() error
	maxFolderCollisionProbes       int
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
	if deps.MaxMigrationBytes <= 0 {
		deps.MaxMigrationBytes = defaultMaxMigrationBytes
	}
	if deps.MaxMigrationFiles <= 0 {
		deps.MaxMigrationFiles = maxMigrationFiles
	}
	return &Service{deps: deps, dropWatcher: deps.DropWatcher}
}

// Summary returns a cached (30s TTL) or freshly scanned storage summary for
// StateDirectory, coalescing concurrent scans via singleflight. Summaries with
// read errors or truncated fast/reclaimable categories are never cached.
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
			out.Cached = flight.cacheable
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

	summary, cacheable, err := s.scanFresh(ctx, filepath.Clean(stateDir))

	s.mu.Lock()
	flight.summary = summary
	flight.cacheable = cacheable
	flight.err = err
	if err == nil && cacheable && s.generation == flight.generation {
		copied := cloneSummary(summary)
		copied.Cached = false
		s.cached = &copied
		s.cachedAt = s.deps.Now()
	} else if err == nil && !cacheable && s.generation == flight.generation {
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
	beforeSummary, _, err := s.scanFresh(ctx, cleanRoot)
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
		case CategoryStaleToolCachesV2:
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

	afterSummary, afterCacheable, err := s.scanFresh(ctx, cleanRoot)
	if err != nil {
		return CleanupResult{}, err
	}

	if afterCacheable {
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
		Incomplete:         beforeSummary.Truncated || beforeSummary.Incomplete || afterSummary.Truncated || afterSummary.Incomplete,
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

func (s *Service) claimToolDirForCleanup(dir string) (func(), bool) {
	if s.deps.ClaimToolDirForCleanup == nil {
		return func() {}, true
	}
	return s.deps.ClaimToolDirForCleanup(dir)
}

func (s *Service) scanFresh(ctx context.Context, stateDir string) (StorageSummary, bool, error) {
	if s.deps.OnScanExecuted != nil {
		s.deps.OnScanExecuted()
	}
	stateRoot, err := openStateRoot(stateDir)
	if err != nil {
		return StorageSummary{}, false, err
	}
	defer func() { _ = stateRoot.Close() }()

	scanCtx, cancel := context.WithTimeout(ctx, s.deps.ScanTimeout)
	defer cancel()

	now := s.deps.Now()
	globalBudget := newScanBudget(s.deps.MaxScanEntries)
	topK := newContextTopK(maxContextItems)

	ops, _, active := s.activeSnapshot()
	categories := make([]StorageDirectoryStat, 0, 10)
	fastTruncated := false
	hasReadError := false

	// Scan fast and reclaimable roots FIRST so large historical context-views
	// or task-workspaces trees can never starve reclaimable accounting.
	fastBudget := func() *scanBudget {
		return newChildScanBudget(globalBudget, s.deps.MaxScanEntries)
	}

	// 1. operation-tmp (reclaimable)
	opTmpStat := scanOperationTmpRoot(scanCtx, stateRoot, "operation-tmp", filepath.Join(stateDir, "operation-tmp"), active, fastBudget())
	if opTmpStat.Truncated {
		fastTruncated = true
	}
	categories = append(categories, opTmpStat)

	// 2. runtime-homes (reclaimable)
	rhStat := scanRuntimeHomesRoot(scanCtx, stateRoot, "runtime-homes", filepath.Join(stateDir, "runtime-homes"), active, fastBudget(), topK)
	if rhStat.Truncated {
		fastTruncated = true
	}
	categories = append(categories, rhStat)

	// 3. computer-tools (reclaimable; confined through verified real *os.Root so
	// a symlinked or junctioned computer-tools directory can never escape
	// StateDirectory; excludes browser-profiles subdir to avoid double counting).
	toolsPath := filepath.Join(stateDir, "computer-tools")
	toolsSubRoot, toolsExists, toolsUnsafe, toolsErr := openRealSubroot(stateRoot, "computer-tools")
	var toolsStat StorageDirectoryStat
	toolsStat.Key = "computer_tools"
	toolsStat.Path = toolsPath
	toolsStat.Exists = toolsExists

	var bpNestedRes treeScanResult
	if toolsErr == nil && !toolsUnsafe && toolsSubRoot != nil {
		toolsBudget := fastBudget()
		toolsRes := scanRootTreeSafe(scanCtx, toolsSubRoot, treeScanOptions{Budget: toolsBudget, SkipDirectSubdir: "browser-profiles"})
		toolsReclaimable, toolsActiveCount, toolsCacheTruncated := scanComputerToolsCachesReclaimableRoot(
			scanCtx,
			toolsSubRoot,
			toolsPath,
			active,
			now,
			s.deps.TransientGraceWindow,
			toolsBudget,
		)
		toolsStat.Bytes = toolsRes.Bytes
		toolsStat.ReclaimableBytes = toolsReclaimable
		toolsStat.EntryCount = toolsRes.EntryCount
		toolsStat.ActiveCount = toolsActiveCount
		toolsStat.Truncated = toolsRes.Truncated || toolsRes.Incomplete || toolsCacheTruncated
		if toolsRes.Incomplete {
			hasReadError = true
		}

		// Descend into computer-tools/browser-profiles ONLY through the verified toolsSubRoot.
		bpNestedRes = scanChildTreeSafe(scanCtx, toolsSubRoot, "browser-profiles", treeScanOptions{Budget: fastBudget()})
		_ = toolsSubRoot.Close()
	} else if toolsErr != nil && !toolsUnsafe && !errors.Is(toolsErr, os.ErrNotExist) {
		toolsStat.Truncated = true
		hasReadError = true
	}
	if toolsStat.Truncated {
		fastTruncated = true
	}
	categories = append(categories, toolsStat)

	// 4. browser-profiles (prefer <state>/computer-tools/browser-profiles, also account <state>/browser-profiles)
	bpNested := filepath.Join(toolsPath, "browser-profiles")
	bpTop := filepath.Join(stateDir, "browser-profiles")
	bpTopRes := scanChildTreeSafe(scanCtx, stateRoot, "browser-profiles", treeScanOptions{Budget: fastBudget()})
	bpPath := bpNested
	if !bpNestedRes.Exists && bpTopRes.Exists {
		bpPath = bpTop
	}
	bpStat := StorageDirectoryStat{
		Key:        "browser_profiles",
		Bytes:      bpNestedRes.Bytes + bpTopRes.Bytes,
		EntryCount: bpNestedRes.EntryCount + bpTopRes.EntryCount,
		Exists:     bpNestedRes.Exists || bpTopRes.Exists,
		Truncated:  bpNestedRes.Truncated || bpNestedRes.Incomplete || bpTopRes.Truncated || bpTopRes.Incomplete,
		Path:       bpPath,
	}
	if bpNestedRes.Incomplete || bpTopRes.Incomplete {
		hasReadError = true
	}
	if bpStat.Truncated {
		fastTruncated = true
	}
	categories = append(categories, bpStat)

	// 5. local-models, local-speech, local-tts (read-only accounting; never cleaned here)
	for _, spec := range []struct {
		key string
		dir string
	}{
		{key: "local_models", dir: "local-models"},
		{key: "local_speech", dir: "local-speech"},
		{key: "local_tts", dir: "local-tts"},
	} {
		res := scanChildTreeSafe(scanCtx, stateRoot, spec.dir, treeScanOptions{Budget: fastBudget()})
		if res.Incomplete {
			hasReadError = true
		}
		stat := StorageDirectoryStat{
			Key:        spec.key,
			Bytes:      res.Bytes,
			EntryCount: res.EntryCount,
			Exists:     res.Exists,
			Truncated:  res.Truncated || res.Incomplete,
			Path:       filepath.Join(stateDir, spec.dir),
		}
		if stat.Truncated {
			fastTruncated = true
		}
		categories = append(categories, stat)
	}

	// 6. worktrees (read-only accounting; never cleaned by Storage Manager)
	wtCap := s.deps.MaxScanEntries
	if rem := globalBudget.remaining(); s.deps.MaxScanEntries >= 64 && rem > 0 {
		wtCap = max(1, rem/3)
	}
	wtStat, wtIncomplete := scanNamedContextsRoot(scanCtx, stateRoot, "worktrees", "worktrees", filepath.Join(stateDir, "worktrees"), active, newChildScanBudget(globalBudget, wtCap), topK)
	if wtIncomplete {
		hasReadError = true
	}
	if wtStat.Truncated {
		fastTruncated = true
	}
	categories = append(categories, wtStat)

	if globalBudget.truncated || scanCtx.Err() != nil {
		fastTruncated = true
	}

	// Helper for splitting remaining time cleanly between heavy roots so one
	// heavy root cannot starve the next or trip the outer scan deadline.
	childTimeSlice := func(fraction float64) (context.Context, context.CancelFunc) {
		deadline, ok := scanCtx.Deadline()
		if !ok {
			return scanCtx, func() {}
		}
		rem := time.Until(deadline)
		if rem <= 20*time.Millisecond {
			return scanCtx, func() {}
		}
		slice := time.Duration(float64(rem) * fraction)
		if slice < 10*time.Millisecond {
			slice = 10 * time.Millisecond
		}
		return context.WithTimeout(scanCtx, slice)
	}

	// 7. context-views (heavy; isolated entry/time budget + SQLite footprint)
	cvCap := max(1, globalBudget.remaining()/2)
	cvCtx, cvCancel := childTimeSlice(0.5)
	cvStat, cvIncomplete := scanNamedContextsRoot(cvCtx, stateRoot, "context_views", "context-views", filepath.Join(stateDir, "context-views"), active, newChildScanBudget(globalBudget, cvCap), topK)
	cvCancel()
	if addContextViewsSQLiteUsage(stateRoot, &cvStat, topK) {
		cvIncomplete = true
	}
	if cvIncomplete {
		hasReadError = true
	}
	categories = append(categories, cvStat)

	// 8. task-workspaces (heavy; isolated entry/time budget + per-task drill-down)
	twCap := max(1, globalBudget.remaining())
	twCtx, twCancel := childTimeSlice(0.9)
	twStat, twIncomplete := scanTaskWorkspacesRoot(twCtx, stateRoot, "task-workspaces", filepath.Join(stateDir, "task-workspaces"), active, newChildScanBudget(globalBudget, twCap), topK)
	twCancel()
	if twIncomplete {
		hasReadError = true
	}
	categories = append(categories, twStat)

	var totalBytes int64
	var reclaimableBytes int64
	truncated := globalBudget.truncated || scanCtx.Err() != nil
	for _, cat := range categories {
		totalBytes += cat.Bytes
		reclaimableBytes += cat.ReclaimableBytes
		if cat.Truncated {
			truncated = true
		}
	}

	heavyBudgetOnly := truncated && !fastTruncated && !hasReadError && scanCtx.Err() == nil && (cvStat.Truncated || twStat.Truncated)
	cacheable := (!truncated && !hasReadError) || heavyBudgetOnly

	return StorageSummary{
		ScannedAtMs:           now.UnixMilli(),
		Cached:                false,
		Truncated:             truncated,
		Incomplete:            truncated || hasReadError,
		StateDirectory:        stateDir,
		TotalBytes:            totalBytes,
		ReclaimableBytes:      reclaimableBytes,
		ActiveOperationsCount: len(ops),
		Categories:            categories,
		Contexts:              topK.finalize(),
	}, cacheable, nil
}

func (s *Service) cleanupRuntimeHomesIdle(ctx context.Context, stateDir string) CleanupCategoryResult {
	res := CleanupCategoryResult{
		Category: CategoryRuntimeHomesIdle,
	}
	stateRoot, err := openStateRoot(stateDir)
	if err != nil {
		res.Errors = append(res.Errors, err.Error())
		return res
	}
	defer func() { _ = stateRoot.Close() }()

	before := scanChildTreeSafe(ctx, stateRoot, "runtime-homes", treeScanOptions{Budget: newScanBudget(s.deps.MaxScanEntries)})
	res.BeforeBytes = before.Bytes
	if before.IsSymlink {
		res.AfterBytes = before.Bytes
		res.SkippedItems++
		res.Errors = append(res.Errors, "runtime-homes is a symlink or reparse point and was refused")
		return res
	}
	if !before.Exists {
		res.AfterBytes = 0
		return res
	}
	root := filepath.Join(stateDir, "runtime-homes")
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
	after := scanChildTreeSafe(ctx, stateRoot, "runtime-homes", treeScanOptions{Budget: newScanBudget(s.deps.MaxScanEntries)})
	res.AfterBytes = after.Bytes
	// Strictly sum confirmed removals returned by PruneRuntimeHomes (never global diff).
	res.FreedBytes = report.TotalFreedBytes
	res.CleanedItems = report.TotalRemovedDirs
	res.SkippedActiveItems = report.TotalActiveDirs
	// This cleanup has no retention quota. Remaining homes include active
	// leases, uncertain session activity and failed removals, each counted once.
	res.SkippedItems = report.TotalAfterDirs
	for _, p := range report.Providers {
		if p.FailedRemovals > 0 {
			res.Errors = append(res.Errors, fmt.Sprintf("failed to remove %d runtime home(s) for %s", p.FailedRemovals, p.Provider))
		}
	}
	return res
}

func (s *Service) cleanupOperationTmpStale(ctx context.Context, stateDir string) CleanupCategoryResult {
	res := CleanupCategoryResult{
		Category: CategoryOperationTmpStale,
	}
	stateRoot, err := openStateRoot(stateDir)
	if err != nil {
		res.Errors = append(res.Errors, err.Error())
		return res
	}
	defer func() { _ = stateRoot.Close() }()

	before := scanChildTreeSafe(ctx, stateRoot, "operation-tmp", treeScanOptions{Budget: newScanBudget(s.deps.MaxScanEntries)})
	res.BeforeBytes = before.Bytes
	if before.IsSymlink {
		res.AfterBytes = before.Bytes
		res.SkippedItems++
		res.Errors = append(res.Errors, "operation-tmp is a symlink or reparse point and was refused")
		return res
	}
	if !before.Exists {
		res.AfterBytes = 0
		return res
	}

	root := filepath.Join(stateDir, "operation-tmp")
	report, pruneErr := workspace.PruneOperationTempsDetailed(root, s.deps.Logger)
	if pruneErr != nil {
		res.Errors = append(res.Errors, pruneErr.Error())
	}
	res.Errors = append(res.Errors, report.Errors...)

	_, _, active := s.activeSnapshot()
	after := scanChildTreeSafe(ctx, stateRoot, "operation-tmp", treeScanOptions{Budget: newScanBudget(s.deps.MaxScanEntries)})
	afterStat := scanOperationTmpRoot(ctx, stateRoot, "operation-tmp", root, active, newScanBudget(s.deps.MaxScanEntries))
	res.AfterBytes = after.Bytes
	// Strictly report confirmed freed bytes from PruneOperationTempsDetailed
	// (never global diff and never ENOENT from concurrent OperationTemp.Close).
	res.FreedBytes = report.FreedBytes
	res.CleanedItems = report.Removed
	res.SkippedActiveItems = max(report.ActiveSkipped, afterStat.ActiveCount)
	res.SkippedItems = res.SkippedActiveItems + report.Failed
	return res
}

// cleanupStaleToolCaches cleans ONLY verified stale computer-tools transient
// caches (computer-tools/catalog and expired computer-tools/browser-verify-*)
// confined through pinned *os.Root handles, guarded by mutual-exclusion cleanup
// claims against localtools.Manager, and refusing truncated/incomplete scans.
// Git worktrees are strictly excluded from generic storage cleanup.
func (s *Service) cleanupStaleToolCaches(ctx context.Context, stateDir string) CleanupCategoryResult {
	res := CleanupCategoryResult{
		Category: CategoryStaleToolCachesV2,
	}
	stateRoot, err := openStateRoot(stateDir)
	if err != nil {
		res.Errors = append(res.Errors, err.Error())
		return res
	}
	defer func() { _ = stateRoot.Close() }()

	toolsRoot, toolsExists, toolsUnsafe, toolsErr := openRealSubroot(stateRoot, "computer-tools")
	if toolsUnsafe {
		res.SkippedItems++
		res.Errors = append(res.Errors, "computer-tools is a symlink or reparse point and was refused")
		return res
	}
	if toolsErr != nil {
		res.Errors = append(res.Errors, toolsErr.Error())
		return res
	}
	if !toolsExists || toolsRoot == nil {
		return res
	}
	defer func() { _ = toolsRoot.Close() }()

	toolsPath := filepath.Join(stateDir, "computer-tools")
	catalogPath := filepath.Join(toolsPath, "catalog")
	now := s.deps.Now()
	grace := s.deps.TransientGraceWindow

	measureScope := func() int64 {
		budget := newScanBudget(s.deps.MaxScanEntries)
		var total int64
		total += scanChildTreeSafe(ctx, toolsRoot, "catalog", treeScanOptions{Budget: budget}).Bytes
		_, _ = readRootDirBatched(ctx, toolsRoot, budget, func(entry os.DirEntry) bool {
			if strings.HasPrefix(entry.Name(), "browser-verify-") {
				total += scanChildTreeSafe(ctx, toolsRoot, entry.Name(), treeScanOptions{Budget: budget}).Bytes
			}
			return true
		})
		return total
	}

	res.BeforeBytes = measureScope()
	cleanupBudget := newScanBudget(s.deps.MaxScanEntries)
	var confirmedFreed int64

	// 1. Clean stale computer-tools/catalog cache ONLY while holding an
	// exclusive cleanup claim against Prewarm and after confirming the scan is
	// complete (not truncated), non-active, unlocked, and past grace window.
	func() {
		releaseClaim, claimed := s.claimToolDirForCleanup(catalogPath)
		if !claimed {
			if info, statErr := toolsRoot.Lstat("catalog"); statErr == nil && info.IsDir() && !isSymlinkOrReparse(info) {
				res.SkippedActiveItems++
				res.SkippedItems++
			}
			return
		}
		defer releaseClaim()

		catalogRoot, exists, unsafeLink, openErr := openRealSubroot(toolsRoot, "catalog")
		if unsafeLink {
			res.SkippedItems++
			res.Errors = append(res.Errors, "computer-tools/catalog is a symlink or reparse point and was refused")
			return
		}
		if openErr != nil {
			res.Errors = append(res.Errors, openErr.Error())
			return
		}
		if !exists || catalogRoot == nil {
			return
		}
		defer func() { _ = catalogRoot.Close() }()

		_, _, active := s.activeSnapshot()
		sub := scanRootTreeSafe(ctx, catalogRoot, treeScanOptions{Budget: cleanupBudget})
		if sub.Truncated || sub.Incomplete {
			res.SkippedItems++
			res.Errors = append(res.Errors, "skipped computer-tools/catalog cleanup because directory scan was incomplete")
			return
		}
		if sub.EntryCount == 0 && sub.Bytes == 0 {
			return
		}
		if active.hasActiveOps || active.isToolDirActive(catalogPath) || directoryHasActiveLock(catalogPath) || isWithinGraceWindow(now, sub.ModTime, grace) {
			res.SkippedActiveItems++
			res.SkippedItems++
			return
		}
		cleaned, skipped, freed, errs := removeChildrenRootSafe(catalogRoot)
		res.CleanedItems += cleaned
		res.SkippedItems += skipped
		confirmedFreed += freed
		res.Errors = append(res.Errors, errs...)
	}()

	// 2. Clean stale browser-verify-* temporary directories ONLY while holding
	// an exclusive cleanup claim and after confirming complete scan & staleness.
	var verifyNames []string
	listTruncated, listErr := readRootDirBatched(ctx, toolsRoot, cleanupBudget, func(entry os.DirEntry) bool {
		name := entry.Name()
		if strings.HasPrefix(name, "browser-verify-") && isSinglePathSegment(name) {
			verifyNames = append(verifyNames, name)
		}
		return true
	})
	if listErr != nil {
		res.Errors = append(res.Errors, listErr.Error())
	}
	if listTruncated {
		res.Errors = append(res.Errors, "skipped remaining computer-tools cache cleanup because directory listing was incomplete")
	}

	for _, name := range verifyNames {
		func() {
			childPath := filepath.Join(toolsPath, name)
			releaseClaim, claimed := s.claimToolDirForCleanup(childPath)
			if !claimed {
				res.SkippedActiveItems++
				res.SkippedItems++
				return
			}
			defer releaseClaim()

			childRoot, exists, unsafeLink, openErr := openRealSubroot(toolsRoot, name)
			if unsafeLink {
				res.SkippedItems++
				res.Errors = append(res.Errors, fmt.Sprintf("%s is a symlink or reparse point and was refused", name))
				return
			}
			if openErr != nil {
				res.Errors = append(res.Errors, openErr.Error())
				return
			}
			if !exists || childRoot == nil {
				return
			}

			_, _, active := s.activeSnapshot()
			sub := scanRootTreeSafe(ctx, childRoot, treeScanOptions{Budget: cleanupBudget})
			// Close childRoot handle before deciding/deleting so Windows rmdir succeeds.
			_ = childRoot.Close()

			if sub.Truncated || sub.Incomplete {
				res.SkippedItems++
				res.Errors = append(res.Errors, fmt.Sprintf("skipped %s cleanup because directory scan was incomplete", name))
				return
			}
			if active.hasActiveOps || active.isToolDirActive(childPath) || directoryHasActiveLock(childPath) || isWithinGraceWindow(now, sub.ModTime, grace) {
				res.SkippedActiveItems++
				res.SkippedItems++
				return
			}
			removed, skipped, freed, errs := removeSubtreeRootCounted(toolsRoot, name)
			confirmedFreed += freed
			res.SkippedItems += skipped
			res.Errors = append(res.Errors, errs...)
			if removed > 0 && len(errs) == 0 {
				res.CleanedItems++
			}
		}()
	}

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
