package storagemanager

import (
	"context"
	"errors"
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
	defaultMaxScanDepth   = 16
	defaultMaxScanEntries = 200_000
	maxContextItems       = 50

	lockFileRuntime  = ".runtime_lock"
	lockFileResident = ".resident_lock"
	lockFileEnvRoot  = ".operation_lock"
)

type treeScanOptions struct {
	MaxDepth         int
	MaxEntries       int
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

// scanTreeSafe measures regular-file bytes beneath root using Lstat semantics
// only: symlinks are never followed, depth and entry counts are bounded, and
// transient permission or not-exist errors are gracefully skipped.
func scanTreeSafe(ctx context.Context, root string, opts treeScanOptions) treeScanResult {
	if opts.MaxDepth <= 0 {
		opts.MaxDepth = defaultMaxScanDepth
	}
	if opts.MaxEntries <= 0 {
		opts.MaxEntries = defaultMaxScanEntries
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
	visited := 0

	for len(stack) > 0 {
		if ctx.Err() != nil {
			res.Truncated = true
			return res
		}
		top := stack[len(stack)-1]
		stack = stack[:len(stack)-1]

		entries, readErr := os.ReadDir(top.path)
		if readErr != nil {
			// Gracefully skip unreadable or concurrently removed directories.
			continue
		}
		for _, entry := range entries {
			if ctx.Err() != nil {
				res.Truncated = true
				return res
			}
			visited++
			if visited > opts.MaxEntries {
				res.Truncated = true
				return res
			}
			name := entry.Name()
			if top.depth == 0 && opts.SkipDirectSubdir != "" && name == opts.SkipDirectSubdir {
				continue
			}
			childPath := filepath.Join(top.path, name)
			childInfo, statErr := os.Lstat(childPath)
			if statErr != nil {
				continue
			}
			if childInfo.Mode()&os.ModeSymlink != 0 {
				// Never follow symlinks or attribute target size outside state root.
				continue
			}
			if childInfo.ModTime().After(res.ModTime) {
				res.ModTime = childInfo.ModTime()
			}
			if childInfo.IsDir() {
				if top.depth < opts.MaxDepth {
					stack = append(stack, frame{path: childPath, depth: top.depth + 1})
				} else {
					res.Truncated = true
				}
				continue
			}
			if childInfo.Mode().IsRegular() {
				res.Bytes += childInfo.Size()
				res.EntryCount++
			}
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

// isStrictlyEmptyTree reports whether dir is a real directory (not a symlink)
// containing zero regular files, zero symlinks, and zero protected files anywhere
// inside its bounded subtree. Any uncertainty returns false so user work is
// never deleted.
func isStrictlyEmptyTree(dir string, maxDepth int) bool {
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return false
	}
	if isProtectedName(filepath.Base(dir)) {
		return false
	}
	type frame struct {
		path  string
		depth int
	}
	stack := []frame{{path: dir, depth: 0}}
	for len(stack) > 0 {
		top := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		entries, readErr := os.ReadDir(top.path)
		if readErr != nil {
			return false
		}
		for _, entry := range entries {
			if isProtectedName(entry.Name()) {
				return false
			}
			childPath := filepath.Join(top.path, entry.Name())
			childInfo, statErr := os.Lstat(childPath)
			if statErr != nil || childInfo.Mode()&os.ModeSymlink != 0 {
				return false
			}
			if !childInfo.IsDir() {
				return false
			}
			if top.depth >= maxDepth {
				return false
			}
			stack = append(stack, frame{path: childPath, depth: top.depth + 1})
		}
	}
	return true
}

// removeChildrenSafe removes regular files and subdirectories strictly beneath
// root without following symlinks and without removing root itself.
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
	entries, err := os.ReadDir(root)
	if err != nil {
		return 0, 0, 0, []string{err.Error()}
	}
	for _, entry := range entries {
		if isProtectedName(entry.Name()) {
			skippedItems++
			continue
		}
		childPath := filepath.Join(root, entry.Name())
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
			sub := scanTreeSafe(context.Background(), childPath, treeScanOptions{})
			if removeErr := removeSubtreeNoFollow(childPath); removeErr != nil {
				errs = append(errs, removeErr.Error())
				skippedItems++
				continue
			}
			removedItems++
			freedBytes += sub.Bytes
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

// removeSubtreeNoFollow deletes a real directory subtree bottom-up while
// refusing to traverse or unlink targets of symlinks.
func removeSubtreeNoFollow(dir string) error {
	info, err := os.Lstat(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return errors.New("refusing to follow symlink during cleanup")
	}
	if !info.IsDir() {
		return os.Remove(dir)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		childPath := filepath.Join(dir, entry.Name())
		childInfo, statErr := os.Lstat(childPath)
		if errors.Is(statErr, fs.ErrNotExist) {
			continue
		}
		if statErr != nil {
			return statErr
		}
		if childInfo.Mode()&os.ModeSymlink != 0 {
			// Skip symlink entry itself and leave external target untouched.
			continue
		}
		if childInfo.IsDir() {
			if err := removeSubtreeNoFollow(childPath); err != nil {
				return err
			}
			continue
		}
		if err := os.Remove(childPath); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	// If any symlink was deliberately skipped inside, os.Remove leaves the dir
	// intact cleanly instead of deleting symlink targets.
	if err := os.Remove(dir); err != nil && !errors.Is(err, fs.ErrNotExist) {
		remaining, readErr := os.ReadDir(dir)
		if readErr == nil && len(remaining) > 0 {
			allSymlinks := true
			for _, rem := range remaining {
				if remInfo, lErr := os.Lstat(filepath.Join(dir, rem.Name())); lErr != nil || remInfo.Mode()&os.ModeSymlink == 0 {
					allSymlinks = false
					break
				}
			}
			if allSymlinks {
				return nil
			}
		}
		return err
	}
	return nil
}

type activeTracker struct {
	hasActiveOps bool
	tokens       map[string]struct{}
	runtimeHomes map[string]struct{}
}

func buildActiveTracker(ops []ActiveOperation, residents []LiveResident) activeTracker {
	tracker := activeTracker{
		hasActiveOps: len(ops) > 0,
		tokens:       make(map[string]struct{}, len(ops)*3+len(residents)*2),
		runtimeHomes: make(map[string]struct{}, len(residents)),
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

func scanOperationTmp(ctx context.Context, root string, active activeTracker) (StorageDirectoryStat, error) {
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
	entries, err := os.ReadDir(root)
	if err != nil {
		return stat, nil
	}
	for _, entry := range entries {
		if ctx.Err() != nil {
			stat.Truncated = true
			break
		}
		childPath := filepath.Join(root, entry.Name())
		childInfo, statErr := os.Lstat(childPath)
		if statErr != nil || childInfo.Mode()&os.ModeSymlink != 0 {
			continue
		}
		if !childInfo.IsDir() {
			if childInfo.Mode().IsRegular() {
				stat.Bytes += childInfo.Size()
				stat.EntryCount++
			}
			continue
		}
		sub := scanTreeSafe(ctx, childPath, treeScanOptions{})
		stat.Bytes += sub.Bytes
		stat.EntryCount += sub.EntryCount
		if sub.Truncated {
			stat.Truncated = true
		}
		if !strings.HasPrefix(entry.Name(), workspace.TaskTempDirPrefix) {
			continue
		}
		marker := filepath.Join(childPath, lockFileEnvRoot)
		markerInfo, markerErr := os.Lstat(marker)
		if markerErr != nil || markerInfo.Mode()&os.ModeSymlink != 0 || !markerInfo.Mode().IsRegular() {
			// Unpublished/in-progress claim directory is treated as active.
			stat.ActiveCount++
			continue
		}
		if isLockHeld(marker) || active.matchesPathOrName(childPath, entry.Name()) {
			stat.ActiveCount++
			continue
		}
		stat.ReclaimableBytes += sub.Bytes
	}
	return stat, nil
}

func scanRuntimeHomes(ctx context.Context, root string, active activeTracker) (StorageDirectoryStat, []ContextUsageItem) {
	stat := StorageDirectoryStat{
		Key:  "runtime_homes",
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
	providers, err := os.ReadDir(root)
	if err != nil {
		return stat, nil
	}
	contexts := make([]ContextUsageItem, 0)
	for _, providerEntry := range providers {
		if ctx.Err() != nil {
			stat.Truncated = true
			break
		}
		providerPath := filepath.Join(root, providerEntry.Name())
		providerInfo, statErr := os.Lstat(providerPath)
		if statErr != nil || providerInfo.Mode()&os.ModeSymlink != 0 || !providerInfo.IsDir() {
			continue
		}
		homes, readErr := os.ReadDir(providerPath)
		if readErr != nil {
			continue
		}
		for _, homeEntry := range homes {
			if ctx.Err() != nil {
				stat.Truncated = true
				break
			}
			homePath := filepath.Join(providerPath, homeEntry.Name())
			homeInfo, hErr := os.Lstat(homePath)
			if hErr != nil || homeInfo.Mode()&os.ModeSymlink != 0 || !homeInfo.IsDir() {
				continue
			}
			sub := scanTreeSafe(ctx, homePath, treeScanOptions{})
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
			contexts = append(contexts, ContextUsageItem{
				ID:               providerEntry.Name() + "/" + homeEntry.Name(),
				Category:         "runtime_homes",
				Label:            label,
				Provider:         providerEntry.Name(),
				Bytes:            sub.Bytes,
				ReclaimableBytes: reclaimable,
				Active:           isActive,
				UpdatedAtMs:      sub.ModTime.UnixMilli(),
			})
		}
	}
	return stat, contexts
}

func scanNamedContexts(ctx context.Context, key, root string, active activeTracker) (StorageDirectoryStat, []ContextUsageItem) {
	stat := StorageDirectoryStat{
		Key:  key,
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
	entries, err := os.ReadDir(root)
	if err != nil {
		return stat, nil
	}
	contexts := make([]ContextUsageItem, 0, len(entries))
	for _, entry := range entries {
		if ctx.Err() != nil {
			stat.Truncated = true
			break
		}
		childPath := filepath.Join(root, entry.Name())
		childInfo, statErr := os.Lstat(childPath)
		if statErr != nil || childInfo.Mode()&os.ModeSymlink != 0 {
			continue
		}
		if !childInfo.IsDir() {
			if childInfo.Mode().IsRegular() {
				stat.Bytes += childInfo.Size()
				stat.EntryCount++
			}
			continue
		}
		sub := scanTreeSafe(ctx, childPath, treeScanOptions{})
		stat.Bytes += sub.Bytes
		stat.EntryCount += sub.EntryCount
		if sub.Truncated {
			stat.Truncated = true
		}
		isActive := directoryHasActiveLock(childPath) || active.matchesPathOrName(childPath, entry.Name())
		if isActive {
			stat.ActiveCount++
		}
		contexts = append(contexts, ContextUsageItem{
			ID:               entry.Name(),
			Category:         key,
			Label:            shortContextLabel(entry.Name()),
			Bytes:            sub.Bytes,
			ReclaimableBytes: 0,
			Active:           isActive,
			UpdatedAtMs:      sub.ModTime.UnixMilli(),
		})
	}
	return stat, contexts
}

func scanComputerToolsCachesReclaimable(ctx context.Context, toolsRoot string, active activeTracker) int64 {
	var total int64
	catalogDir := filepath.Join(toolsRoot, "catalog")
	if info, err := os.Lstat(catalogDir); err == nil && info.IsDir() && info.Mode()&os.ModeSymlink == 0 {
		sub := scanTreeSafe(ctx, catalogDir, treeScanOptions{})
		total += sub.Bytes
	}
	if active.hasActiveOps {
		return total
	}
	entries, err := os.ReadDir(toolsRoot)
	if err != nil {
		return total
	}
	for _, entry := range entries {
		if !strings.HasPrefix(entry.Name(), "browser-verify-") {
			continue
		}
		childPath := filepath.Join(toolsRoot, entry.Name())
		info, statErr := os.Lstat(childPath)
		if statErr != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			continue
		}
		if directoryHasActiveLock(childPath) {
			continue
		}
		sub := scanTreeSafe(ctx, childPath, treeScanOptions{})
		total += sub.Bytes
	}
	return total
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

func sortAndCapContexts(items []ContextUsageItem) []ContextUsageItem {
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
	if len(items) > maxContextItems {
		items = items[:maxContextItems]
	}
	return items
}
