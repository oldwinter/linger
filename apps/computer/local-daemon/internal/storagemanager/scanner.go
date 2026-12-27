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

var errUnsafeSymlink = errors.New("path component is a symlink or reparse point")

// isSymlinkOrReparse reports whether info represents a symbolic link or a
// non-regular reparse/junction/special filesystem entry that must never be
// traversed. Checking ModeIrregular alongside ModeSymlink also catches
// Windows directory junctions and mount points.
func isSymlinkOrReparse(info fs.FileInfo) bool {
	if info == nil {
		return true
	}
	mode := info.Mode()
	return mode&os.ModeSymlink != 0 || mode&os.ModeIrregular != 0
}

func isSinglePathSegment(name string) bool {
	return name != "" && name != "." && name != ".." && !strings.ContainsAny(name, "/\\")
}

// openStateRoot validates stateDir with Lstat (refusing symlink/reparse roots)
// and pins it with os.OpenRoot so all downstream scans and cleanups stay
// strictly confined within the real StateDirectory handle.
func openStateRoot(stateDir string) (*os.Root, error) {
	clean := filepath.Clean(stateDir)
	info, err := os.Lstat(clean)
	if err != nil {
		return nil, err
	}
	if isSymlinkOrReparse(info) || !info.IsDir() {
		return nil, errUnsafeSymlink
	}
	root, err := os.OpenRoot(clean)
	if err != nil {
		return nil, err
	}
	rootInfo, statErr := root.Stat(".")
	if statErr != nil || !os.SameFile(info, rootInfo) {
		_ = root.Close()
		if statErr != nil {
			return nil, statErr
		}
		return nil, errUnsafeSymlink
	}
	return root, nil
}

// openRealSubroot opens one direct child directory segment of parent as a
// pinned *os.Root after verifying via Lstat + SameFile that the segment is a
// real directory and NOT a symlink, Windows junction, or reparse point.
func openRealSubroot(parent *os.Root, name string) (sub *os.Root, exists bool, unsafeLink bool, err error) {
	if parent == nil || !isSinglePathSegment(name) {
		return nil, false, false, fs.ErrInvalid
	}
	info, lErr := parent.Lstat(name)
	if errors.Is(lErr, fs.ErrNotExist) {
		return nil, false, false, nil
	}
	if lErr != nil {
		return nil, false, false, lErr
	}
	if isSymlinkOrReparse(info) {
		return nil, true, true, errUnsafeSymlink
	}
	if !info.IsDir() {
		return nil, true, false, nil
	}
	sub, openErr := parent.OpenRoot(name)
	if errors.Is(openErr, fs.ErrNotExist) {
		return nil, false, false, nil
	}
	if openErr != nil {
		return nil, true, false, openErr
	}
	subInfo, sErr := sub.Stat(".")
	if sErr != nil {
		_ = sub.Close()
		// P1-1: Real stat/permission error (e.g. EACCES on 0400 dir) is NOT a
		// symlink; return unsafeLink=false so callers mark Incomplete=true.
		return nil, true, false, sErr
	}
	if !os.SameFile(info, subInfo) {
		_ = sub.Close()
		return nil, true, true, errUnsafeSymlink
	}
	return sub, true, false, nil
}

// scanBudget enforces a bounded entry budget across directory traversal. A
// child budget enforces its own per-category cap while still charging a shared
// parent global budget so one heavy category cannot starve sibling roots.
type scanBudget struct {
	maxEntries int
	visited    int
	truncated  bool
	parent     *scanBudget
}

func newScanBudget(maxEntries int) *scanBudget {
	if maxEntries <= 0 {
		maxEntries = defaultMaxScanEntries
	}
	return &scanBudget{maxEntries: maxEntries}
}

func newChildScanBudget(parent *scanBudget, maxEntries int) *scanBudget {
	if maxEntries <= 0 {
		maxEntries = 1
	}
	return &scanBudget{
		maxEntries: maxEntries,
		parent:     parent,
	}
}

func (b *scanBudget) remaining() int {
	if b == nil {
		return 0
	}
	if b.visited >= b.maxEntries {
		return 0
	}
	return b.maxEntries - b.visited
}

func (b *scanBudget) consume() bool {
	if b == nil {
		return true
	}
	if b.visited >= b.maxEntries {
		b.truncated = true
		return false
	}
	if b.parent != nil && !b.parent.consume() {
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
	Incomplete bool
	Cancelled  bool
	IsSymlink  bool
	ModTime    time.Time
}

// readRootDirBatched iterates entries in a pinned *os.Root using bounded
// ReadDir(N) chunks so huge directories never materialize unbounded slices.
func readRootDirBatched(
	ctx context.Context,
	dirRoot *os.Root,
	budget *scanBudget,
	visit func(entry os.DirEntry) bool,
) (truncated bool, err error) {
	f, openErr := dirRoot.Open(".")
	if openErr != nil {
		return false, openErr
	}
	defer func() { _ = f.Close() }()

	for {
		if ctxErr := ctx.Err(); ctxErr != nil {
			budget.markTruncated()
			return true, ctxErr
		}
		batch, readErr := f.ReadDir(readDirBatchSize)
		for _, entry := range batch {
			if ctxErr := ctx.Err(); ctxErr != nil {
				budget.markTruncated()
				return true, ctxErr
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

// scanRootTreeSafe measures regular-file bytes strictly inside dirRoot using
// pinned *os.Root handles and Lstat + SameFile checks at every segment:
// symlinks and Windows junctions are never followed, directories are read in
// bounded batches, depth and shared entry budgets are enforced, and max open
// directory handles stay bounded by O(MaxDepth).
func scanRootTreeSafe(ctx context.Context, dirRoot *os.Root, opts treeScanOptions) treeScanResult {
	if dirRoot == nil {
		return treeScanResult{}
	}
	if opts.MaxDepth <= 0 {
		opts.MaxDepth = defaultMaxScanDepth
	}
	budget := opts.Budget
	if budget == nil {
		budget = newScanBudget(opts.MaxEntries)
	}
	rootInfo, err := dirRoot.Stat(".")
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return treeScanResult{}
		}
		return treeScanResult{Exists: true, Incomplete: true}
	}
	res := treeScanResult{Exists: true, ModTime: rootInfo.ModTime()}
	scanRootTreeDepth(ctx, dirRoot, 0, opts, budget, &res)
	return res
}

func scanRootTreeDepth(
	ctx context.Context,
	dirRoot *os.Root,
	depth int,
	opts treeScanOptions,
	budget *scanBudget,
	res *treeScanResult,
) {
	if ctx.Err() != nil {
		budget.markTruncated()
		res.Truncated = true
		res.Cancelled = true
		return
	}
	batchTruncated, readErr := readRootDirBatched(ctx, dirRoot, budget, func(entry os.DirEntry) bool {
		name := entry.Name()
		if !isSinglePathSegment(name) {
			return true
		}
		if depth == 0 && opts.SkipDirectSubdir != "" && name == opts.SkipDirectSubdir {
			return true
		}
		childInfo, statErr := dirRoot.Lstat(name)
		if statErr != nil {
			if !errors.Is(statErr, fs.ErrNotExist) {
				res.Incomplete = true
			}
			return true
		}
		if isSymlinkOrReparse(childInfo) {
			// Never follow symlinks or Windows junctions/reparse points.
			return true
		}
		if childInfo.ModTime().After(res.ModTime) {
			res.ModTime = childInfo.ModTime()
		}
		if childInfo.IsDir() {
			if depth < opts.MaxDepth {
				childRoot, exists, unsafeLink, openErr := openRealSubroot(dirRoot, name)
				if unsafeLink {
					return true
				}
				if openErr != nil {
					if !errors.Is(openErr, fs.ErrNotExist) {
						res.Incomplete = true
					}
					return true
				}
				if !exists || childRoot == nil {
					return true
				}
				scanRootTreeDepth(ctx, childRoot, depth+1, opts, budget, res)
				_ = childRoot.Close()
				if res.Truncated && (ctx.Err() != nil || budget.truncated) {
					return false
				}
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
	}
	if readErr != nil && !errors.Is(readErr, fs.ErrNotExist) &&
		!errors.Is(readErr, context.DeadlineExceeded) && !errors.Is(readErr, context.Canceled) {
		res.Incomplete = true
	}
}

func scanChildTreeSafe(ctx context.Context, parentRoot *os.Root, name string, opts treeScanOptions) treeScanResult {
	if parentRoot == nil || !isSinglePathSegment(name) {
		return treeScanResult{}
	}
	info, err := parentRoot.Lstat(name)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return treeScanResult{}
		}
		return treeScanResult{Exists: true, Incomplete: true}
	}
	if isSymlinkOrReparse(info) {
		return treeScanResult{Exists: true, IsSymlink: true, ModTime: info.ModTime()}
	}
	if !info.IsDir() {
		res := treeScanResult{Exists: true, ModTime: info.ModTime()}
		if info.Mode().IsRegular() {
			res.Bytes = info.Size()
			res.EntryCount = 1
		}
		return res
	}
	childRoot, exists, unsafeLink, openErr := openRealSubroot(parentRoot, name)
	if unsafeLink {
		return treeScanResult{Exists: true, IsSymlink: true, ModTime: info.ModTime()}
	}
	if openErr != nil {
		if errors.Is(openErr, fs.ErrNotExist) {
			return treeScanResult{}
		}
		return treeScanResult{Exists: exists, Incomplete: true, ModTime: info.ModTime()}
	}
	if !exists || childRoot == nil {
		return treeScanResult{Exists: exists, ModTime: info.ModTime()}
	}
	defer func() { _ = childRoot.Close() }()
	return scanRootTreeSafe(ctx, childRoot, opts)
}

// isLockHeld probes whether lockPath exists and is currently held by another
// process or open file descriptor. Opens WITHOUT O_CREAT so probing never
// creates or resurrects a lock file during concurrent directory removal.
func isLockHeld(lockPath string) bool {
	info, err := os.Lstat(lockPath)
	if errors.Is(err, fs.ErrNotExist) {
		return false
	}
	if err != nil || isSymlinkOrReparse(info) || !info.Mode().IsRegular() {
		return true
	}
	file, err := os.OpenFile(lockPath, os.O_RDWR, 0)
	if errors.Is(err, fs.ErrNotExist) {
		return false
	}
	if err != nil {
		return true
	}
	acquired, lockErr := privatefs.TryLock(file)
	privatefs.ReleaseLock(file)
	if lockErr != nil || !acquired {
		return true
	}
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

// removeEmptyTreeAtomic removes an empty directory tree strictly bottom-up
// within parentRoot using OS-level directory-only rmdir (rmdirInRoot) ONLY.
// It never unlinks regular files or symlinks; if a concurrent writer creates
// a file or swaps a regular file in place before rmdir runs, the OS kernel
// atomically rejects the syscall (ENOTEMPTY / ENOTDIR) and preserves the file.
func removeEmptyTreeAtomic(parentRoot *os.Root, name string, maxDepth int) (removed bool, skippedNonEmpty bool, err error) {
	return removeEmptyTreeAtomicDepth(parentRoot, name, 0, maxDepth)
}

func removeEmptyTreeAtomicDepth(parentRoot *os.Root, name string, depth, maxDepth int) (removed bool, skippedNonEmpty bool, err error) {
	if parentRoot == nil || !isSinglePathSegment(name) || isProtectedName(name) {
		return false, true, nil
	}
	if depth > maxDepth {
		return false, true, nil
	}
	dirRoot, exists, unsafeLink, openErr := openRealSubroot(parentRoot, name)
	if !exists {
		return false, false, nil
	}
	if unsafeLink || dirRoot == nil {
		return false, true, nil
	}
	if openErr != nil {
		_ = dirRoot.Close()
		return false, true, openErr
	}

	var childDirs []string
	hasBlockingEntry := false
	f, openDirErr := dirRoot.Open(".")
	if openDirErr != nil {
		_ = dirRoot.Close()
		if errors.Is(openDirErr, fs.ErrNotExist) {
			return false, false, nil
		}
		return false, true, openDirErr
	}
	for {
		batch, readErr := f.ReadDir(readDirBatchSize)
		for _, entry := range batch {
			childName := entry.Name()
			if !isSinglePathSegment(childName) || isProtectedName(childName) {
				hasBlockingEntry = true
				continue
			}
			childInfo, lErr := dirRoot.Lstat(childName)
			if errors.Is(lErr, fs.ErrNotExist) {
				continue
			}
			if lErr != nil || isSymlinkOrReparse(childInfo) || !childInfo.IsDir() {
				// Never unlink regular files, symlinks, or unreadable entries.
				hasBlockingEntry = true
				continue
			}
			if depth >= maxDepth {
				hasBlockingEntry = true
				continue
			}
			childDirs = append(childDirs, childName)
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			_ = f.Close()
			_ = dirRoot.Close()
			return false, true, readErr
		}
	}
	_ = f.Close()

	for _, childName := range childDirs {
		_, childSkipped, childErr := removeEmptyTreeAtomicDepth(dirRoot, childName, depth+1, maxDepth)
		if childSkipped || childErr != nil {
			hasBlockingEntry = true
		}
	}
	// Close dirRoot BEFORE rmdir so Windows never blocks RemoveDirectoryW on an open handle.
	_ = dirRoot.Close()

	if hasBlockingEntry {
		return false, true, nil
	}

	if rmErr := rmdirInRoot(parentRoot, name); rmErr != nil {
		if errors.Is(rmErr, fs.ErrNotExist) {
			return false, false, nil
		}
		if isDirNotEmptyErr(rmErr) || isNotDirErr(rmErr) {
			return false, true, nil
		}
		return false, true, rmErr
	}
	return true, false, nil
}

// removeChildrenRootSafe removes regular files and subdirectories strictly
// beneath the pinned dirRoot without following symlinks/junctions and without
// removing dirRoot itself, summing exact freed bytes from confirmed removals
// and using OS-level rmdirInRoot for emptied directories.
func removeChildrenRootSafe(dirRoot *os.Root) (removedItems int, skippedItems int, freedBytes int64, errs []string) {
	if dirRoot == nil {
		return 0, 0, 0, nil
	}
	f, openErr := dirRoot.Open(".")
	if openErr != nil {
		if errors.Is(openErr, fs.ErrNotExist) {
			return 0, 0, 0, nil
		}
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
		if !isSinglePathSegment(name) || isProtectedName(name) {
			skippedItems++
			continue
		}
		childInfo, statErr := dirRoot.Lstat(name)
		if statErr != nil {
			continue
		}
		if isSymlinkOrReparse(childInfo) {
			skippedItems++
			continue
		}
		if childInfo.IsDir() {
			subRemoved, subSkipped, subFreed, subErrs := removeSubtreeRootCounted(dirRoot, name)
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
			if removeErr := dirRoot.Remove(name); removeErr != nil {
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

// removeSubtreeRootCounted deletes one real child directory subtree within
// parentRoot bottom-up while refusing symlinks/junctions and protected entries,
// summing exact confirmed regular-file removals and deleting emptied
// directories strictly with OS-level rmdirInRoot.
func removeSubtreeRootCounted(parentRoot *os.Root, name string) (removedItems int, skippedItems int, freedBytes int64, errs []string) {
	if parentRoot == nil || !isSinglePathSegment(name) || isProtectedName(name) {
		return 0, 1, 0, nil
	}
	childRoot, exists, unsafeLink, openErr := openRealSubroot(parentRoot, name)
	if !exists {
		return 0, 0, 0, nil
	}
	if unsafeLink {
		return 0, 1, 0, nil
	}
	if openErr != nil {
		return 0, 1, 0, []string{openErr.Error()}
	}
	if childRoot == nil {
		// Non-directory entry encountered where directory was expected; never unlink blindly.
		return 0, 1, 0, nil
	}

	f, openDirErr := childRoot.Open(".")
	if openDirErr != nil {
		_ = childRoot.Close()
		if errors.Is(openDirErr, fs.ErrNotExist) {
			return 0, 0, 0, nil
		}
		return 0, 1, 0, []string{openDirErr.Error()}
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
			_ = childRoot.Close()
			return 0, 1, 0, []string{readErr.Error()}
		}
	}
	_ = f.Close()

	preservedChild := false
	for _, childName := range names {
		if !isSinglePathSegment(childName) || isProtectedName(childName) {
			preservedChild = true
			skippedItems++
			continue
		}
		childInfo, statErr := childRoot.Lstat(childName)
		if errors.Is(statErr, fs.ErrNotExist) {
			continue
		}
		if statErr != nil {
			preservedChild = true
			skippedItems++
			errs = append(errs, statErr.Error())
			continue
		}
		if isSymlinkOrReparse(childInfo) {
			// Leave symlink/junction entries and external targets untouched.
			preservedChild = true
			skippedItems++
			continue
		}
		if childInfo.IsDir() {
			subRemoved, subSkipped, subFreed, subErrs := removeSubtreeRootCounted(childRoot, childName)
			removedItems += subRemoved
			skippedItems += subSkipped
			freedBytes += subFreed
			errs = append(errs, subErrs...)
			if subSkipped > 0 || len(subErrs) > 0 {
				preservedChild = true
			}
			continue
		}
		if !childInfo.Mode().IsRegular() {
			preservedChild = true
			skippedItems++
			continue
		}
		size := childInfo.Size()
		if rmErr := childRoot.Remove(childName); rmErr != nil {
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

	// Close childRoot handle before rmdir so Windows RemoveDirectoryW succeeds.
	_ = childRoot.Close()

	if preservedChild {
		return removedItems, skippedItems, freedBytes, errs
	}
	// P2-1: ENOENT during rmdir means another actor already removed the dir;
	// return idempotently WITHOUT incrementing removedItems.
	if rmErr := rmdirInRoot(parentRoot, name); rmErr != nil {
		if errors.Is(rmErr, fs.ErrNotExist) {
			return removedItems, skippedItems, freedBytes, errs
		}
		if isDirNotEmptyErr(rmErr) || isNotDirErr(rmErr) {
			skippedItems++
		} else {
			errs = append(errs, rmErr.Error())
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

func scanOperationTmpRoot(
	ctx context.Context,
	stateRoot *os.Root,
	dirName string,
	displayPath string,
	active activeTracker,
	budget *scanBudget,
) StorageDirectoryStat {
	stat := StorageDirectoryStat{
		Key:  "operation_tmp",
		Path: displayPath,
	}
	dirRoot, exists, unsafeLink, openErr := openRealSubroot(stateRoot, dirName)
	stat.Exists = exists
	if openErr != nil && !unsafeLink && !errors.Is(openErr, fs.ErrNotExist) {
		stat.Truncated = true
		return stat
	}
	if unsafeLink || dirRoot == nil {
		return stat
	}
	defer func() { _ = dirRoot.Close() }()

	truncated, batchErr := readRootDirBatched(ctx, dirRoot, budget, func(entry os.DirEntry) bool {
		name := entry.Name()
		if !isSinglePathSegment(name) {
			return true
		}
		childInfo, statErr := dirRoot.Lstat(name)
		if statErr != nil {
			if !errors.Is(statErr, fs.ErrNotExist) {
				stat.Truncated = true
			}
			return true
		}
		if isSymlinkOrReparse(childInfo) {
			return true
		}
		if !childInfo.IsDir() {
			if childInfo.Mode().IsRegular() {
				stat.Bytes += childInfo.Size()
				stat.EntryCount++
			}
			return true
		}
		sub := scanChildTreeSafe(ctx, dirRoot, name, treeScanOptions{Budget: budget})
		stat.Bytes += sub.Bytes
		stat.EntryCount += sub.EntryCount
		if sub.Truncated || sub.Incomplete {
			stat.Truncated = true
		}
		if !strings.HasPrefix(name, workspace.TaskTempDirPrefix) {
			return true
		}
		childPath := filepath.Join(displayPath, name)
		marker := filepath.Join(childPath, lockFileEnvRoot)
		markerInfo, markerErr := os.Lstat(marker)
		if markerErr != nil || isSymlinkOrReparse(markerInfo) || !markerInfo.Mode().IsRegular() {
			// Unpublished/in-progress claim directory is treated as active.
			stat.ActiveCount++
			return true
		}
		if isLockHeld(marker) || active.matchesPathOrName(childPath, name) {
			stat.ActiveCount++
			return true
		}
		stat.ReclaimableBytes += sub.Bytes
		return true
	})
	if truncated || (batchErr != nil && !errors.Is(batchErr, fs.ErrNotExist)) {
		stat.Truncated = true
	}
	return stat
}

func scanRuntimeHomesRoot(
	ctx context.Context,
	stateRoot *os.Root,
	dirName string,
	displayPath string,
	active activeTracker,
	budget *scanBudget,
	topK *contextTopK,
) StorageDirectoryStat {
	stat := StorageDirectoryStat{
		Key:  "runtime_homes",
		Path: displayPath,
	}
	dirRoot, exists, unsafeLink, openErr := openRealSubroot(stateRoot, dirName)
	stat.Exists = exists
	if openErr != nil && !unsafeLink && !errors.Is(openErr, fs.ErrNotExist) {
		stat.Truncated = true
		return stat
	}
	if unsafeLink || dirRoot == nil {
		return stat
	}
	defer func() { _ = dirRoot.Close() }()

	truncated, batchErr := readRootDirBatched(ctx, dirRoot, budget, func(providerEntry os.DirEntry) bool {
		providerName := providerEntry.Name()
		providerRoot, provExists, provUnsafe, provErr := openRealSubroot(dirRoot, providerName)
		if provErr != nil && !provUnsafe && !errors.Is(provErr, fs.ErrNotExist) {
			stat.Truncated = true
			return true
		}
		if provUnsafe || !provExists || providerRoot == nil {
			return true
		}
		defer func() { _ = providerRoot.Close() }()

		provTruncated, provReadErr := readRootDirBatched(ctx, providerRoot, budget, func(homeEntry os.DirEntry) bool {
			homeName := homeEntry.Name()
			homeRoot, homeExists, homeUnsafe, homeErr := openRealSubroot(providerRoot, homeName)
			if homeErr != nil && !homeUnsafe && !errors.Is(homeErr, fs.ErrNotExist) {
				stat.Truncated = true
				return true
			}
			if homeUnsafe || !homeExists || homeRoot == nil {
				return true
			}
			sub := scanRootTreeSafe(ctx, homeRoot, treeScanOptions{Budget: budget})
			_ = homeRoot.Close()

			stat.Bytes += sub.Bytes
			stat.EntryCount += sub.EntryCount
			if sub.Truncated || sub.Incomplete {
				stat.Truncated = true
			}
			homePath := filepath.Join(displayPath, providerName, homeName)
			isActive := directoryHasActiveLock(homePath) || active.matchesPathOrName(homePath, homeName)
			isManagedDigest := isHex64(homeName)
			var reclaimable int64
			if isActive {
				stat.ActiveCount++
			} else if isManagedDigest && !sub.Incomplete && !sub.Truncated {
				// A partial scan can miss session activity that protects the whole home.
				reclaimable = sub.Bytes
				stat.ReclaimableBytes += reclaimable
			}
			label := providerName
			if len(homeName) >= 8 {
				label = providerName + " · " + homeName[:8]
			}
			topK.add(ContextUsageItem{
				ID:               providerName + "/" + homeName,
				Category:         "runtime_homes",
				Label:            label,
				Provider:         providerName,
				Bytes:            sub.Bytes,
				ReclaimableBytes: reclaimable,
				Active:           isActive,
				UpdatedAtMs:      sub.ModTime.UnixMilli(),
			})
			return true
		})
		if provReadErr != nil && !errors.Is(provReadErr, fs.ErrNotExist) {
			stat.Truncated = true
		}
		if provTruncated {
			stat.Truncated = true
			return false
		}
		return true
	})
	if truncated || (batchErr != nil && !errors.Is(batchErr, fs.ErrNotExist)) {
		stat.Truncated = true
	}
	return stat
}

func scanNamedContextsRoot(
	ctx context.Context,
	stateRoot *os.Root,
	key string,
	dirName string,
	displayPath string,
	active activeTracker,
	budget *scanBudget,
	topK *contextTopK,
) (StorageDirectoryStat, bool) {
	stat := StorageDirectoryStat{
		Key:  key,
		Path: displayPath,
	}
	readIncomplete := false
	dirRoot, exists, unsafeLink, openErr := openRealSubroot(stateRoot, dirName)
	stat.Exists = exists
	if openErr != nil && !unsafeLink && !errors.Is(openErr, fs.ErrNotExist) {
		stat.Truncated = true
		return stat, true
	}
	if unsafeLink || dirRoot == nil {
		return stat, false
	}
	defer func() { _ = dirRoot.Close() }()

	truncated, batchErr := readRootDirBatched(ctx, dirRoot, budget, func(entry os.DirEntry) bool {
		name := entry.Name()
		if !isSinglePathSegment(name) {
			return true
		}
		childInfo, statErr := dirRoot.Lstat(name)
		if statErr != nil {
			if !errors.Is(statErr, fs.ErrNotExist) {
				stat.Truncated = true
				readIncomplete = true
			}
			return true
		}
		if isSymlinkOrReparse(childInfo) {
			return true
		}
		if !childInfo.IsDir() {
			if childInfo.Mode().IsRegular() {
				stat.Bytes += childInfo.Size()
				stat.EntryCount++
			}
			return true
		}
		sub := scanChildTreeSafe(ctx, dirRoot, name, treeScanOptions{Budget: budget})
		stat.Bytes += sub.Bytes
		stat.EntryCount += sub.EntryCount
		if sub.Truncated || sub.Incomplete {
			stat.Truncated = true
		}
		if sub.Incomplete {
			readIncomplete = true
		}
		childPath := filepath.Join(displayPath, name)
		isActive := directoryHasActiveLock(childPath) || active.matchesPathOrName(childPath, name)
		if isActive {
			stat.ActiveCount++
		}
		topK.add(ContextUsageItem{
			ID:               name,
			Category:         key,
			Label:            shortContextLabel(name),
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
	if batchErr != nil && !errors.Is(batchErr, fs.ErrNotExist) &&
		!errors.Is(batchErr, context.DeadlineExceeded) && !errors.Is(batchErr, context.Canceled) {
		stat.Truncated = true
		readIncomplete = true
	}
	return stat, readIncomplete
}

// addContextViewsSQLiteUsage accounts for <StateDirectory>/context-views.sqlite
// and its WAL/SHM/journal sidecars under the context_views category so SQLite
// metadata bloat is visible in storage summaries.
func addContextViewsSQLiteUsage(stateRoot *os.Root, stat *StorageDirectoryStat, topK *contextTopK) bool {
	if stateRoot == nil || stat == nil {
		return false
	}
	var dbBytes int64
	var dbEntries int
	var latestMod time.Time
	readIncomplete := false
	for _, name := range []string{
		"context-views.sqlite",
		"context-views.sqlite-wal",
		"context-views.sqlite-shm",
		"context-views.sqlite-journal",
	} {
		info, err := stateRoot.Lstat(name)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			stat.Truncated = true
			readIncomplete = true
			continue
		}
		if isSymlinkOrReparse(info) || !info.Mode().IsRegular() {
			continue
		}
		dbBytes += info.Size()
		dbEntries++
		if info.ModTime().After(latestMod) {
			latestMod = info.ModTime()
		}
	}
	if dbEntries > 0 {
		stat.Exists = true
		stat.Bytes += dbBytes
		stat.EntryCount += dbEntries
		if topK != nil {
			topK.add(ContextUsageItem{
				ID:               "context-views.sqlite",
				Category:         "context_views",
				Label:            "context-views.sqlite",
				Bytes:            dbBytes,
				ReclaimableBytes: 0,
				Active:           true,
				UpdatedAtMs:      latestMod.UnixMilli(),
			})
		}
	}
	return readIncomplete
}

// scanTaskWorkspacesRoot traverses the shared-task hierarchy
// tenants/<t>/agents/<a>/rooms/<r>/tasks/<taskID> through pinned *os.Root
// handles without following symlinks, surfacing individual task directories in
// StorageSummary.Contexts instead of collapsing them under a single "tenants"
// entry. ReclaimableBytes stays 0 (Tier 2 retention policy is separate).
func scanTaskWorkspacesRoot(
	ctx context.Context,
	stateRoot *os.Root,
	dirName string,
	displayPath string,
	active activeTracker,
	budget *scanBudget,
	topK *contextTopK,
) (StorageDirectoryStat, bool) {
	stat := StorageDirectoryStat{
		Key:  "task_workspaces",
		Path: displayPath,
	}
	readIncomplete := false
	dirRoot, exists, unsafeLink, openErr := openRealSubroot(stateRoot, dirName)
	stat.Exists = exists
	if openErr != nil && !unsafeLink && !errors.Is(openErr, fs.ErrNotExist) {
		stat.Truncated = true
		return stat, true
	}
	if unsafeLink || dirRoot == nil {
		return stat, false
	}
	defer func() { _ = dirRoot.Close() }()

	accountSubtree := func(parent *os.Root, name string) (treeScanResult, bool) {
		sub := scanChildTreeSafe(ctx, parent, name, treeScanOptions{Budget: budget})
		stat.Bytes += sub.Bytes
		stat.EntryCount += sub.EntryCount
		if sub.Truncated || sub.Incomplete {
			stat.Truncated = true
		}
		if sub.Incomplete {
			readIncomplete = true
		}
		return sub, !sub.Truncated && ctx.Err() == nil && !budget.truncated
	}

	handleErr := func(err error) {
		if err != nil && !errors.Is(err, fs.ErrNotExist) &&
			!errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, context.Canceled) {
			stat.Truncated = true
			readIncomplete = true
		}
	}

	visitTasksDir := func(tasksRoot *os.Root, tenantKey, agentKey, roomKey string) bool {
		trunc, err := readRootDirBatched(ctx, tasksRoot, budget, func(taskEntry os.DirEntry) bool {
			taskName := taskEntry.Name()
			if !isSinglePathSegment(taskName) {
				return true
			}
			info, statErr := tasksRoot.Lstat(taskName)
			if statErr != nil {
				handleErr(statErr)
				return true
			}
			if isSymlinkOrReparse(info) {
				return true
			}
			if !info.IsDir() {
				if info.Mode().IsRegular() {
					stat.Bytes += info.Size()
					stat.EntryCount++
				}
				return true
			}
			sub, keepGoing := accountSubtree(tasksRoot, taskName)
			taskDisplayPath := filepath.Join(displayPath, "tenants", tenantKey, "agents", agentKey, "rooms", roomKey, "tasks", taskName)
			isActive := directoryHasActiveLock(taskDisplayPath) || active.matchesPathOrName(taskDisplayPath, taskName)
			if isActive {
				stat.ActiveCount++
			}
			relID := filepath.ToSlash(filepath.Join("tenants", tenantKey, "agents", agentKey, "rooms", roomKey, "tasks", taskName))
			topK.add(ContextUsageItem{
				ID:               relID,
				Category:         "task_workspaces",
				Label:            taskContextLabel(taskName),
				Bytes:            sub.Bytes,
				ReclaimableBytes: 0,
				Active:           isActive,
				UpdatedAtMs:      sub.ModTime.UnixMilli(),
			})
			return keepGoing
		})
		if trunc {
			stat.Truncated = true
		}
		handleErr(err)
		return !trunc && ctx.Err() == nil && !budget.truncated
	}

	visitExpectedChildDir := func(parent *os.Root, expected string, onExpected func(childRoot *os.Root) bool) bool {
		trunc, err := readRootDirBatched(ctx, parent, budget, func(entry os.DirEntry) bool {
			name := entry.Name()
			if !isSinglePathSegment(name) {
				return true
			}
			info, statErr := parent.Lstat(name)
			if statErr != nil {
				handleErr(statErr)
				return true
			}
			if isSymlinkOrReparse(info) {
				return true
			}
			if !info.IsDir() {
				if info.Mode().IsRegular() {
					stat.Bytes += info.Size()
					stat.EntryCount++
				}
				return true
			}
			if name != expected {
				_, keepGoing := accountSubtree(parent, name)
				return keepGoing
			}
			childRoot, childExists, childUnsafe, childErr := openRealSubroot(parent, name)
			if childUnsafe {
				return true
			}
			if childErr != nil {
				handleErr(childErr)
				return true
			}
			if !childExists || childRoot == nil {
				return true
			}
			keepGoing := onExpected(childRoot)
			_ = childRoot.Close()
			return keepGoing
		})
		if trunc {
			stat.Truncated = true
		}
		handleErr(err)
		return !trunc && ctx.Err() == nil && !budget.truncated
	}

	visitKeyedLevel := func(parent *os.Root, onEntry func(keyName string, entryRoot *os.Root) bool) bool {
		trunc, err := readRootDirBatched(ctx, parent, budget, func(entry os.DirEntry) bool {
			keyName := entry.Name()
			if !isSinglePathSegment(keyName) {
				return true
			}
			info, statErr := parent.Lstat(keyName)
			if statErr != nil {
				handleErr(statErr)
				return true
			}
			if isSymlinkOrReparse(info) {
				return true
			}
			if !info.IsDir() {
				if info.Mode().IsRegular() {
					stat.Bytes += info.Size()
					stat.EntryCount++
				}
				return true
			}
			entryRoot, entryExists, entryUnsafe, entryErr := openRealSubroot(parent, keyName)
			if entryUnsafe {
				return true
			}
			if entryErr != nil {
				handleErr(entryErr)
				return true
			}
			if !entryExists || entryRoot == nil {
				return true
			}
			keepGoing := onEntry(keyName, entryRoot)
			_ = entryRoot.Close()
			return keepGoing
		})
		if trunc {
			stat.Truncated = true
		}
		handleErr(err)
		return !trunc && ctx.Err() == nil && !budget.truncated
	}

	visitExpectedChildDir(dirRoot, "tenants", func(tenantsRoot *os.Root) bool {
		return visitKeyedLevel(tenantsRoot, func(tenantKey string, tenantRoot *os.Root) bool {
			return visitExpectedChildDir(tenantRoot, "agents", func(agentsRoot *os.Root) bool {
				return visitKeyedLevel(agentsRoot, func(agentKey string, agentRoot *os.Root) bool {
					return visitExpectedChildDir(agentRoot, "rooms", func(roomsRoot *os.Root) bool {
						return visitKeyedLevel(roomsRoot, func(roomKey string, roomRoot *os.Root) bool {
							return visitExpectedChildDir(roomRoot, "tasks", func(tasksRoot *os.Root) bool {
								return visitTasksDir(tasksRoot, tenantKey, agentKey, roomKey)
							})
						})
					})
				})
			})
		})
	})

	return stat, readIncomplete
}

func taskContextLabel(name string) string {
	trimmed := strings.TrimSpace(name)
	if len(trimmed) <= 48 {
		return trimmed
	}
	return shortContextLabel(trimmed)
}

func scanComputerToolsCachesReclaimableRoot(
	ctx context.Context,
	toolsRoot *os.Root,
	toolsDisplayPath string,
	active activeTracker,
	now time.Time,
	grace time.Duration,
	budget *scanBudget,
) (reclaimable int64, activeCount int, truncated bool) {
	if toolsRoot == nil {
		return 0, 0, false
	}
	catalogPath := filepath.Join(toolsDisplayPath, "catalog")
	if catalogRoot, exists, unsafeLink, err := openRealSubroot(toolsRoot, "catalog"); err == nil && exists && !unsafeLink && catalogRoot != nil {
		sub := scanRootTreeSafe(ctx, catalogRoot, treeScanOptions{Budget: budget})
		_ = catalogRoot.Close()
		if sub.Truncated || sub.Incomplete {
			truncated = true
		}
		if sub.Bytes > 0 {
			if sub.Incomplete || active.hasActiveOps || active.isToolDirActive(catalogPath) || directoryHasActiveLock(catalogPath) || isWithinGraceWindow(now, sub.ModTime, grace) {
				activeCount++
			} else {
				reclaimable += sub.Bytes
			}
		}
	} else if err != nil && !unsafeLink && !errors.Is(err, fs.ErrNotExist) {
		truncated = true
	}

	batchTrunc, batchErr := readRootDirBatched(ctx, toolsRoot, budget, func(entry os.DirEntry) bool {
		name := entry.Name()
		if !strings.HasPrefix(name, "browser-verify-") || !isSinglePathSegment(name) {
			return true
		}
		childRoot, exists, unsafeLink, err := openRealSubroot(toolsRoot, name)
		if unsafeLink {
			return true
		}
		if err != nil {
			if !errors.Is(err, fs.ErrNotExist) {
				truncated = true
			}
			return true
		}
		if !exists || childRoot == nil {
			return true
		}
		sub := scanRootTreeSafe(ctx, childRoot, treeScanOptions{Budget: budget})
		_ = childRoot.Close()
		if sub.Truncated || sub.Incomplete {
			truncated = true
		}
		childPath := filepath.Join(toolsDisplayPath, name)
		if sub.Incomplete || active.hasActiveOps || active.isToolDirActive(childPath) || directoryHasActiveLock(childPath) || isWithinGraceWindow(now, sub.ModTime, grace) {
			activeCount++
			return true
		}
		reclaimable += sub.Bytes
		return true
	})
	if batchTrunc || (batchErr != nil && !errors.Is(batchErr, fs.ErrNotExist)) {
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
