package storagemanager

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	defaultMaxScanDepth         = 16
	defaultMaxScanEntries       = 200_000
	defaultTransientGraceWindow = 10 * time.Minute
	readDirBatchSize            = 256
	maxContextItems             = 50

	lockFileRuntime  = ".runtime_lock"
	lockFileResident = ".resident_lock"
	lockFileEnvRoot  = ".operation_lock"
)

// scanBudget enforces one shared global entry budget across all directory
// branches in a single storage scan so nested scans cannot reset limits.
type scanBudget struct {
	maxEntries int
	visited    int
	truncated  bool
}

func newScanBudget(maxEntries int) *scanBudget {
	if maxEntries <= 0 {
		maxEntries = defaultMaxScanEntries
	}
	return &scanBudget{maxEntries: maxEntries}
}

func (b *scanBudget) consume() bool {
	if b == nil {
		return true
	}
	if b.visited >= b.maxEntries {
		b.truncated = true
		return false
	}
	b.visited++
	return true
}

func (b *scanBudget) markTruncated() {
	if b != nil {
		b.truncated = true
	}
}

type treeScanOptions struct {
	MaxDepth         int
	MaxEntries       int
	Budget           *scanBudget
	SkipDirectSubdir string
}

type treeScanResult struct {
	Bytes      int64
	EntryCount int
	Exists     bool
	Truncated  bool
	IsSymlink  bool
	ModTime    time.Time
}

// readDirBatched iterates entries in dir using bounded ReadDir(N) chunks so
// very large directories never materialize unbounded slices in memory.
func readDirBatched(
	ctx context.Context,
	dir string,
	budget *scanBudget,
	visit func(entry os.DirEntry) bool,
) (truncated bool, err error) {
	f, openErr := os.Open(dir)
	if openErr != nil {
		return false, openErr
	}
	defer func() { _ = f.Close() }()

	for {
		if ctx.Err() != nil {
			budget.markTruncated()
			return true, nil
		}
		batch, readErr := f.ReadDir(readDirBatchSize)
		for _, entry := range batch {
			if ctx.Err() != nil {
				budget.markTruncated()
				return true, nil
			}
			if !budget.consume() {
				return true, nil
			}
			if !visit(entry) {
				return false, nil
			}
		}
		if errors.Is(readErr, io.EOF) {
			return false, nil
		}
		if readErr != nil {
			return false, readErr
		}
	}
}

// scanTreeSafe measures regular-file bytes beneath root using Lstat semantics
// only: symlinks are never followed, directories are read in bounded batches,
// depth and shared entry budgets are enforced, and transient permission or
// not-exist errors are gracefully skipped.
func scanTreeSafe(ctx context.Context, root string, opts treeScanOptions) treeScanResult {
	if opts.MaxDepth <= 0 {
		opts.MaxDepth = defaultMaxScanDepth
	}
	budget := opts.Budget
	if budget == nil {
		budget = newScanBudget(opts.MaxEntries)
	}
	info, err := os.Lstat(root)
	if err != nil {
		return treeScanResult{}
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return treeScanResult{Exists: true, IsSymlink: true, ModTime: info.ModTime()}
	}
	res := treeScanResult{Exists: true, ModTime: info.ModTime()}
	if !info.IsDir() {
		if info.Mode().IsRegular() {
			res.Bytes = info.Size()
			res.EntryCount = 1
		}
		return res
	}

	type frame struct {
		path  string
		depth int
	}
	stack := []frame{{path: root, depth: 0}}

	for len(stack) > 0 {
		if ctx.Err() != nil {
			budget.markTruncated()
			res.Truncated = true
			return res
		}
		top := stack[len(stack)-1]
		stack = stack[:len(stack)-1]

		batchTruncated, readErr := readDirBatched(ctx, top.path, budget, func(entry os.DirEntry) bool {
			name := entry.Name()
			if top.depth == 0 && opts.SkipDirectSubdir != "" && name == opts.SkipDirectSubdir {
				return true
			}
			childPath := filepath.Join(top.path, name)
			childInfo, statErr := os.Lstat(childPath)
			if statErr != nil {
				return true
			}
			if childInfo.Mode()&os.ModeSymlink != 0 {
				// Never follow symlinks or attribute target size outside state root.
				return true
			}
			if childInfo.ModTime().After(res.ModTime) {
				res.ModTime = childInfo.ModTime()
			}
			if childInfo.IsDir() {
				if top.depth < opts.MaxDepth {
					stack = append(stack, frame{path: childPath, depth: top.depth + 1})
				} else {
					budget.markTruncated()
					res.Truncated = true
				}
				return true
			}
			if childInfo.Mode().IsRegular() {
				res.Bytes += childInfo.Size()
				res.EntryCount++
			}
			return true
		})
		if batchTruncated {
			res.Truncated = true
			return res
		}
		if readErr != nil {
			// Gracefully skip unreadable or concurrently removed directories.
			continue
		}
	}
	return res
}

// isLockHeld probes whether lockPath exists and is currently held by another
// process or open file descriptor. Missing lock files return false.
func isLockHeld(lockPath string) bool {
	info, err := os.Lstat(lockPath)
	if errors.Is(err, fs.ErrNotExist) {
		return false
	}
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return true
	}
	file, acquired, err := privatefs.AcquireLock(lockPath)
	if errors.Is(err, fs.ErrNotExist) {
		return false
	}
	if err != nil || !acquired {
		return true
	}
	privatefs.ReleaseLock(file)
	return false
}

func directoryHasActiveLock(dir string) bool {
	for _, name := range []string{lockFileRuntime, lockFileResident, lockFileEnvRoot} {
		if isLockHeld(filepath.Join(dir, name)) {
			return true
		}
	}
	return false
}

// isProtectedName guards critical metadata, credentials, and databases against
// any cleanup pass.
func isProtectedName(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	if lower == "" {
		return true
	}
	if strings.HasSuffix(lower, ".sqlite") ||
		strings.HasSuffix(lower, ".sqlite-wal") ||
		strings.HasSuffix(lower, ".sqlite-shm") ||
		strings.HasSuffix(lower, ".db") ||
		lower == ".teamhub" ||
		strings.Contains(lower, "credential") ||
		strings.Contains(lower, "secret") {
		return true
	}
	return false
}

func isDirNotEmptyErr(err error) bool {
	if err == nil {
		return false
	}
	return errors.Is(err, syscall.ENOTEMPTY) || errors.Is(err, syscall.EEXIST)
}

// removeEmptyTreeAtomic removes an empty directory tree strictly bottom-up
// using atomic os.Remove (rmdir) ONLY. It never unlinks regular files or
// symlinks; if a concurrent writer creates a file inside any directory before
// rmdir runs, the OS kernel atomically rejects rmdir with ENOTEMPTY and the
// file survives untouched.
func removeEmptyTreeAtomic(dir string, maxDepth int) (removed bool, skippedNonEmpty bool, err error) {
	return removeEmptyTreeAtomicDepth(dir, 0, maxDepth)
}

func removeEmptyTreeAtomicDepth(dir string, depth, maxDepth int) (removed bool, skippedNonEmpty bool, err error) {
	info, statErr := os.Lstat(dir)
	if errors.Is(statErr, fs.ErrNotExist) {
		return false, false, nil
	}
	if statErr != nil {
		return false, true, statErr
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || isProtectedName(filepath.Base(dir)) {
		return false, true, nil
	}
	if depth > maxDepth {
		return false, true, nil
	}

	f, openErr := os.Open(dir)
	if errors.Is(openErr, fs.ErrNotExist) {
		return false, false, nil
	}
	if openErr != nil {
		return false, true, openErr
	}
	var childDirs []string
	hasBlockingEntry := false
	for {
		batch, readErr := f.ReadDir(readDirBatchSize)
		for _, entry := range batch {
			name := entry.Name()
			if isProtectedName(name) {
				hasBlockingEntry = true
				continue
			}
			childPath := filepath.Join(dir, name)
			childInfo, lErr := os.Lstat(childPath)
			if errors.Is(lErr, fs.ErrNotExist) {
				continue
			}
			if lErr != nil || childInfo.Mode()&os.ModeSymlink != 0 || !childInfo.IsDir() {
				// Never unlink regular files, symlinks, or unreadable entries.
				hasBlockingEntry = true
				continue
			}
			if depth >= maxDepth {
				hasBlockingEntry = true
				continue
			}
			childDirs = append(childDirs, childPath)
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			_ = f.Close()
			return false, true, readErr
		}
	}
	_ = f.Close()

	for _, childDir := range childDirs {
		_, childSkipped, childErr := removeEmptyTreeAtomicDepth(childDir, depth+1, maxDepth)
		if childSkipped || childErr != nil {
			hasBlockingEntry = true
		}
	}
	if hasBlockingEntry {
		return false, true, nil
	}

	// Atomic OS rmdir: fails with ENOTEMPTY if any file appeared concurrently.
	if rmErr := os.Remove(dir); rmErr != nil {
		if errors.Is(rmErr, fs.ErrNotExist) {
			return false, false, nil
		}
		if isDirNotEmptyErr(rmErr) {
			return false, true, nil
		}
		return false, true, rmErr
	}
	return true, false, nil
}

// removeChildrenSafe removes regular files and subdirectories strictly beneath
// root without following symlinks and without removing root itself, returning
// exact confirmed freed bytes from succeeded os.Remove calls only.
func removeChildrenSafe(root string, skipSymlinks bool) (removedItems int, skippedItems int, freedBytes int64, errs []string) {
	rootInfo, err := os.Lstat(root)
	if errors.Is(err, fs.ErrNotExist) {
		return 0, 0, 0, nil
	}
	if err != nil {
		return 0, 0, 0, []string{err.Error()}
	}
	if !rootInfo.IsDir() || rootInfo.Mode()&os.ModeSymlink != 0 {
		return 0, 1, 0, nil
	}

	f, openErr := os.Open(root)
	if openErr != nil {
		return 0, 0, 0, []string{openErr.Error()}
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
			return 0, 0, 0, []string{readErr.Error()}
		}
	}
	_ = f.Close()

	for _, name := range names {
		if isProtectedName(name) {
			skippedItems++
			continue
		}
		childPath := filepath.Join(root, name)
		childInfo, statErr := os.Lstat(childPath)
		if statErr != nil {
			continue
		}
		if childInfo.Mode()&os.ModeSymlink != 0 {
			if skipSymlinks {
				skippedItems++
				continue
			}
		}
		if childInfo.IsDir() {
			subRemoved, subSkipped, subFreed, subErrs := removeSubtreeNoFollowCounted(childPath)
			freedBytes += subFreed
			skippedItems += subSkipped
			errs = append(errs, subErrs...)
			if subRemoved > 0 && len(subErrs) == 0 {
				removedItems++
			}
			continue
		}
		if childInfo.Mode().IsRegular() {
			size := childInfo.Size()
			if removeErr := os.Remove(childPath); removeErr != nil {
				if !errors.Is(removeErr, fs.ErrNotExist) {
					errs = append(errs, removeErr.Error())
					skippedItems++
				}
				continue
			}
			removedItems++
			freedBytes += size
		}
	}
	return removedItems, skippedItems, freedBytes, errs
}

// removeSubtreeNoFollowCounted deletes a real directory subtree bottom-up
// while refusing to traverse or unlink targets of symlinks or protected files,
// summing exact freed bytes strictly for regular files confirmed removed by os.Remove.
func removeSubtreeNoFollowCounted(dir string) (removedItems int, skippedItems int, freedBytes int64, errs []string) {
	info, err := os.Lstat(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return 0, 0, 0, nil
	}
	if err != nil {
		return 0, 1, 0, []string{err.Error()}
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return 0, 1, 0, nil
	}
	if isProtectedName(filepath.Base(dir)) {
		return 0, 1, 0, nil
	}
	if !info.IsDir() {
		size := int64(0)
		if info.Mode().IsRegular() {
			size = info.Size()
		}
		if rmErr := os.Remove(dir); rmErr != nil {
			if errors.Is(rmErr, fs.ErrNotExist) {
				return 0, 0, 0, nil
			}
			return 0, 1, 0, []string{rmErr.Error()}
		}
		return 1, 0, size, nil
	}

	f, openErr := os.Open(dir)
	if openErr != nil {
		if errors.Is(openErr, fs.ErrNotExist) {
			return 0, 0, 0, nil
		}
		return 0, 1, 0, []string{openErr.Error()}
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
			return 0, 1, 0, []string{readErr.Error()}
		}
	}
	_ = f.Close()

	preservedChild := false
	for _, name := range names {
		if isProtectedName(name) {
			preservedChild = true
			skippedItems++
			continue
		}
		childPath := filepath.Join(dir, name)
		childInfo, statErr := os.Lstat(childPath)
		if errors.Is(statErr, fs.ErrNotExist) {
			continue
		}
		if statErr != nil {
			preservedChild = true
			skippedItems++
			errs = append(errs, statErr.Error())
			continue
		}
		if childInfo.Mode()&os.ModeSymlink != 0 {
			// Leave symlink entries and external targets untouched.
			preservedChild = true
			skippedItems++
			continue
		}
		if childInfo.IsDir() {
			subRemoved, subSkipped, subFreed, subErrs := removeSubtreeNoFollowCounted(childPath)
			removedItems += subRemoved
			skippedItems += subSkipped
			freedBytes += subFreed
			errs = append(errs, subErrs...)
			if subSkipped > 0 || len(subErrs) > 0 {
				preservedChild = true
			}
			continue
		}
		size := int64(0)
		if childInfo.Mode().IsRegular() {
			size = childInfo.Size()
		}
		if rmErr := os.Remove(childPath); rmErr != nil {
			if !errors.Is(rmErr, fs.ErrNotExist) {
				preservedChild = true
				skippedItems++
				errs = append(errs, rmErr.Error())
			}
			continue
		}
		removedItems++
		freedBytes += size
	}

	if preservedChild {
		return removedItems, skippedItems, freedBytes, errs
	}
	if rmErr := os.Remove(dir); rmErr != nil && !errors.Is(rmErr, fs.ErrNotExist) {
		if !isDirNotEmptyErr(rmErr) {
			errs = append(errs, rmErr.Error())
		} else {
			skippedItems++
		}
		return removedItems, skippedItems, freedBytes, errs
	}
	removedItems++
	return removedItems, skippedItems, freedBytes, errs
}

type activeTracker struct {
	hasActiveOps bool
	tokens       map[string]struct{}
	runtimeHomes map[string]struct{}
	toolDirs     map[string]struct{}
}

func buildActiveTracker(ops []ActiveOperation, residents []LiveResident, toolDirs []string) activeTracker {
	tracker := activeTracker{
		hasActiveOps: len(ops) > 0,
		tokens:       make(map[string]struct{}, len(ops)*3+len(residents)*2),
		runtimeHomes: make(map[string]struct{}, len(residents)),
		toolDirs:     make(map[string]struct{}, len(toolDirs)),
	}
	addToken := func(raw string) {
		trimmed := strings.TrimSpace(raw)
		if trimmed != "" {
			tracker.tokens[trimmed] = struct{}{}
		}
	}
	for _, op := range ops {
		addToken(op.OperationID)
		addToken(op.AgentID)
		addToken(op.ExecutionContextKey)
		addToken(op.ContextViewRef)
	}
	for _, res := range residents {
		addToken(res.AgentID)
		addToken(res.ContextKey)
		if home := strings.TrimSpace(res.RuntimeHome); home != "" {
			tracker.runtimeHomes[filepath.Clean(home)] = struct{}{}
		}
	}
	for _, dir := range toolDirs {
		if cleaned := strings.TrimSpace(dir); cleaned != "" {
			tracker.toolDirs[filepath.Clean(cleaned)] = struct{}{}
		}
	}
	return tracker
}

func (a activeTracker) matchesPathOrName(dirPath, name string) bool {
	if _, ok := a.runtimeHomes[filepath.Clean(dirPath)]; ok {
		return true
	}
	if _, ok := a.tokens[name]; ok {
		return true
	}
	for token := range a.tokens {
		if len(token) >= 6 && strings.Contains(name, token) {
			return true
		}
	}
	return false
}

func (a activeTracker) isToolDirActive(dirPath string) bool {
	cleaned := filepath.Clean(dirPath)
	if _, ok := a.toolDirs[cleaned]; ok {
		return true
	}
	prefix := cleaned + string(filepath.Separator)
	for activeDir := range a.toolDirs {
		if strings.HasPrefix(activeDir, prefix) || strings.HasPrefix(cleaned, activeDir+string(filepath.Separator)) {
			return true
		}
	}
	return false
}

func isWithinGraceWindow(now time.Time, modTime time.Time, grace time.Duration) bool {
	if grace <= 0 || modTime.IsZero() {
		return false
	}
	age := now.Sub(modTime)
	return age < grace
}

type contextTopK struct {
	items []ContextUsageItem
	limit int
}

func newContextTopK(limit int) *contextTopK {
	if limit <= 0 {
		limit = maxContextItems
	}
	return &contextTopK{
		items: make([]ContextUsageItem, 0, limit),
		limit: limit,
	}
}

func (c *contextTopK) add(item ContextUsageItem) {
	c.items = append(c.items, item)
	if len(c.items) >= c.limit*2 {
		c.items = sortAndCapContextsLimit(c.items, c.limit)
	}
}

func (c *contextTopK) finalize() []ContextUsageItem {
	return sortAndCapContextsLimit(c.items, c.limit)
}

func scanOperationTmp(ctx context.Context, root string, active activeTracker, budget *scanBudget) (StorageDirectoryStat, error) {
	stat := StorageDirectoryStat{
		Key:  "operation_tmp",
		Path: root,
	}
	rootInfo, err := os.Lstat(root)
	if err != nil {
		return stat, nil
	}
	if rootInfo.Mode()&os.ModeSymlink != 0 || !rootInfo.IsDir() {
		stat.Exists = true
		return stat, nil
	}
	stat.Exists = true
	truncated, _ := readDirBatched(ctx, root, budget, func(entry os.DirEntry) bool {
		childPath := filepath.Join(root, entry.Name())
		childInfo, statErr := os.Lstat(childPath)
		if statErr != nil || childInfo.Mode()&os.ModeSymlink != 0 {
			return true
		}
		if !childInfo.IsDir() {
			if childInfo.Mode().IsRegular() {
				stat.Bytes += childInfo.Size()
				stat.EntryCount++
			}
			return true
		}
		sub := scanTreeSafe(ctx, childPath, treeScanOptions{Budget: budget})
		stat.Bytes += sub.Bytes
		stat.EntryCount += sub.EntryCount
		if sub.Truncated {
			stat.Truncated = true
		}
		if !strings.HasPrefix(entry.Name(), workspace.TaskTempDirPrefix) {
			return true
		}
		marker := filepath.Join(childPath, lockFileEnvRoot)
		markerInfo, markerErr := os.Lstat(marker)
		if markerErr != nil || markerInfo.Mode()&os.ModeSymlink != 0 || !markerInfo.Mode().IsRegular() {
			// Unpublished/in-progress claim directory is treated as active.
			stat.ActiveCount++
			return true
		}
		if isLockHeld(marker) || active.matchesPathOrName(childPath, entry.Name()) {
			stat.ActiveCount++
			return true
		}
		stat.ReclaimableBytes += sub.Bytes
		return true
	})
	if truncated {
		stat.Truncated = true
	}
	return stat, nil
}

func scanRuntimeHomes(ctx context.Context, root string, active activeTracker, budget *scanBudget, topK *contextTopK) StorageDirectoryStat {
	stat := StorageDirectoryStat{
		Key:  "runtime_homes",
		Path: root,
	}
	rootInfo, err := os.Lstat(root)
	if err != nil {
		return stat
	}
	if rootInfo.Mode()&os.ModeSymlink != 0 || !rootInfo.IsDir() {
		stat.Exists = true
		return stat
	}
	stat.Exists = true
	truncated, _ := readDirBatched(ctx, root, budget, func(providerEntry os.DirEntry) bool {
		providerPath := filepath.Join(root, providerEntry.Name())
		providerInfo, statErr := os.Lstat(providerPath)
		if statErr != nil || providerInfo.Mode()&os.ModeSymlink != 0 || !providerInfo.IsDir() {
			return true
		}
		provTruncated, _ := readDirBatched(ctx, providerPath, budget, func(homeEntry os.DirEntry) bool {
			homePath := filepath.Join(providerPath, homeEntry.Name())
			homeInfo, hErr := os.Lstat(homePath)
			if hErr != nil || homeInfo.Mode()&os.ModeSymlink != 0 || !homeInfo.IsDir() {
				return true
			}
			sub := scanTreeSafe(ctx, homePath, treeScanOptions{Budget: budget})
			stat.Bytes += sub.Bytes
			stat.EntryCount += sub.EntryCount
			if sub.Truncated {
				stat.Truncated = true
			}
			isActive := directoryHasActiveLock(homePath) || active.matchesPathOrName(homePath, homeEntry.Name())
			isManagedDigest := isHex64(homeEntry.Name())
			var reclaimable int64
			if isActive {
				stat.ActiveCount++
			} else if isManagedDigest {
				reclaimable = sub.Bytes
				stat.ReclaimableBytes += reclaimable
			}
			label := providerEntry.Name()
			if len(homeEntry.Name()) >= 8 {
				label = providerEntry.Name() + " · " + homeEntry.Name()[:8]
			}
			topK.add(ContextUsageItem{
				ID:               providerEntry.Name() + "/" + homeEntry.Name(),
				Category:         "runtime_homes",
				Label:            label,
				Provider:         providerEntry.Name(),
				Bytes:            sub.Bytes,
				ReclaimableBytes: reclaimable,
				Active:           isActive,
				UpdatedAtMs:      sub.ModTime.UnixMilli(),
			})
			return true
		})
		if provTruncated {
			stat.Truncated = true
			return false
		}
		return true
	})
	if truncated {
		stat.Truncated = true
	}
	return stat
}

func scanNamedContexts(ctx context.Context, key, root string, active activeTracker, budget *scanBudget, topK *contextTopK) StorageDirectoryStat {
	stat := StorageDirectoryStat{
		Key:  key,
		Path: root,
	}
	rootInfo, err := os.Lstat(root)
	if err != nil {
		return stat
	}
	if rootInfo.Mode()&os.ModeSymlink != 0 || !rootInfo.IsDir() {
		stat.Exists = true
		return stat
	}
	stat.Exists = true
	truncated, _ := readDirBatched(ctx, root, budget, func(entry os.DirEntry) bool {
		childPath := filepath.Join(root, entry.Name())
		childInfo, statErr := os.Lstat(childPath)
		if statErr != nil || childInfo.Mode()&os.ModeSymlink != 0 {
			return true
		}
		if !childInfo.IsDir() {
			if childInfo.Mode().IsRegular() {
				stat.Bytes += childInfo.Size()
				stat.EntryCount++
			}
			return true
		}
		sub := scanTreeSafe(ctx, childPath, treeScanOptions{Budget: budget})
		stat.Bytes += sub.Bytes
		stat.EntryCount += sub.EntryCount
		if sub.Truncated {
			stat.Truncated = true
		}
		isActive := directoryHasActiveLock(childPath) || active.matchesPathOrName(childPath, entry.Name())
		if isActive {
			stat.ActiveCount++
		}
		topK.add(ContextUsageItem{
			ID:               entry.Name(),
			Category:         key,
			Label:            shortContextLabel(entry.Name()),
			Bytes:            sub.Bytes,
			ReclaimableBytes: 0,
			Active:           isActive,
			UpdatedAtMs:      sub.ModTime.UnixMilli(),
		})
		return true
	})
	if truncated {
		stat.Truncated = true
	}
	return stat
}

func scanComputerToolsCachesReclaimable(
	ctx context.Context,
	toolsRoot string,
	active activeTracker,
	now time.Time,
	grace time.Duration,
	budget *scanBudget,
) (reclaimable int64, activeCount int, truncated bool) {
	catalogDir := filepath.Join(toolsRoot, "catalog")
	if info, err := os.Lstat(catalogDir); err == nil && info.IsDir() && info.Mode()&os.ModeSymlink == 0 {
		sub := scanTreeSafe(ctx, catalogDir, treeScanOptions{Budget: budget})
		if sub.Truncated {
			truncated = true
		}
		if sub.Bytes > 0 {
			if active.hasActiveOps || active.isToolDirActive(catalogDir) || directoryHasActiveLock(catalogDir) || isWithinGraceWindow(now, sub.ModTime, grace) {
				activeCount++
			} else {
				reclaimable += sub.Bytes
			}
		}
	}

	batchTrunc, _ := readDirBatched(ctx, toolsRoot, budget, func(entry os.DirEntry) bool {
		if !strings.HasPrefix(entry.Name(), "browser-verify-") {
			return true
		}
		childPath := filepath.Join(toolsRoot, entry.Name())
		info, statErr := os.Lstat(childPath)
		if statErr != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return true
		}
		sub := scanTreeSafe(ctx, childPath, treeScanOptions{Budget: budget})
		if sub.Truncated {
			truncated = true
		}
		if active.hasActiveOps || active.isToolDirActive(childPath) || directoryHasActiveLock(childPath) || isWithinGraceWindow(now, sub.ModTime, grace) {
			activeCount++
			return true
		}
		reclaimable += sub.Bytes
		return true
	})
	if batchTrunc {
		truncated = true
	}
	return reclaimable, activeCount, truncated
}

func isHex64(name string) bool {
	if len(name) != 64 {
		return false
	}
	for i := range len(name) {
		c := name[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func shortContextLabel(name string) string {
	trimmed := strings.TrimSpace(name)
	if len(trimmed) > 24 {
		return trimmed[:12] + "…" + trimmed[len(trimmed)-8:]
	}
	return trimmed
}

func sortAndCapContextsLimit(items []ContextUsageItem, limit int) []ContextUsageItem {
	slices.SortFunc(items, func(a, b ContextUsageItem) int {
		if a.Bytes > b.Bytes {
			return -1
		}
		if a.Bytes < b.Bytes {
			return 1
		}
		if a.UpdatedAtMs > b.UpdatedAtMs {
			return -1
		}
		if a.UpdatedAtMs < b.UpdatedAtMs {
			return 1
		}
		return strings.Compare(a.ID, b.ID)
	})
	if len(items) > limit {
		items = items[:limit]
	}
	return items
}
