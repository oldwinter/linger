package lingercontext

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	defaultSQLiteVacuumMinBytes     int64         = 16 << 20 // 16 MiB
	defaultSQLiteVacuumMinFreeRatio float64       = 0.30
	maxEmptyOrphanSweepDepth        int           = 32
	hygieneReadDirBatchSize         int           = 256
	generationLockFileName          string        = ".generation.lock"
	defaultGenerationSweepGrace     time.Duration = 10 * time.Minute
)

// SharedTaskHygieneOptions configures one bounded shared_task_links cleanup
// and SQLite compaction pass. Zero values use production defaults.
type SharedTaskHygieneOptions struct {
	VacuumMinBytes     int64
	VacuumMinFreeRatio float64
	AllowVacuum        bool
}

// SharedTaskHygieneReport summarizes the changes performed by one hygiene pass.
type SharedTaskHygieneReport struct {
	DeduplicatedLinks int64
	PrunedDeadLinks   int64
	Checkpointed      bool
	Vacuumed          bool
	BytesBefore       int64
	BytesAfter        int64
}

// ContextViewsSweepReport summarizes the startup sweep of strictly disposable
// crash staging directories and empty orphan context-views shells.
type ContextViewsSweepReport struct {
	RemovedGenerations  int
	RemovedEmptyOrphans int
}

type sharedTaskLinkRow struct {
	executionContextKey string
	taskID              string
	linkPath            string
	targetPath          string
}

type sharedTaskLinkTriple struct {
	linkPath   string
	taskID     string
	targetPath string
}

type sharedTaskLinkDeleteReason uint8

const (
	deleteReasonTargetMissing sharedTaskLinkDeleteReason = iota + 1
	deleteReasonLinkMissing
	deleteReasonDuplicate
)

type sharedTaskLinkDeleteCandidate struct {
	row    sharedTaskLinkRow
	reason sharedTaskLinkDeleteReason
}

// RunSharedTaskHygiene prunes stale/duplicate rows from shared_task_links,
// runs PRAGMA wal_checkpoint(TRUNCATE), and (when AllowVacuum is true and DB
// bloat exceeds thresholds) runs a single non-fatal VACUUM.
//
// Invariants:
//   - Never touches context_views_v3 or assistant_visible_workspaces.
//   - Never prunes or deduplicates any row belonging to an active/in-flight
//     execution_context_key (neither missing target_path nor missing link_path).
//   - Revalidates active-key status and os.Lstat ENOENT under s.mu inside a
//     BEGIN IMMEDIATE transaction before issuing any DELETE.
func (s *ViewStore) RunSharedTaskHygiene(ctx context.Context, opts SharedTaskHygieneOptions) (SharedTaskHygieneReport, error) {
	var report SharedTaskHygieneReport
	if ctx == nil {
		ctx = context.Background()
	}
	minBytes := opts.VacuumMinBytes
	if minBytes <= 0 {
		minBytes = defaultSQLiteVacuumMinBytes
	}
	minFreeRatio := opts.VacuumMinFreeRatio
	if minFreeRatio <= 0 {
		minFreeRatio = defaultSQLiteVacuumMinFreeRatio
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return report, ErrContextClosed
	}

	activeKeys := s.activeExecutionKeys()
	report.BytesBefore = sqliteFootprintBytes(s.path)

	rows, err := s.db.QueryContext(ctx, `SELECT execution_context_key, task_id, link_path, target_path FROM shared_task_links ORDER BY rowid ASC`)
	if err != nil {
		return report, err
	}
	var allRows []sharedTaskLinkRow
	for rows.Next() {
		var row sharedTaskLinkRow
		if scanErr := rows.Scan(&row.executionContextKey, &row.taskID, &row.linkPath, &row.targetPath); scanErr != nil {
			_ = rows.Close()
			return report, scanErr
		}
		allRows = append(allRows, row)
	}
	if rowsErr := rows.Err(); rowsErr != nil {
		_ = rows.Close()
		return report, rowsErr
	}
	if closeErr := rows.Close(); closeErr != nil {
		return report, closeErr
	}

	// Cache os.Lstat existence per unique path string so thousands of duplicate
	// rows sharing the same link_path/target_path perform at most one Lstat each
	// during candidate discovery; selected deletes are revalidated fresh below.
	missingCache := make(map[string]bool, 64)
	isPathMissing := func(p string) bool {
		if missing, ok := missingCache[p]; ok {
			return missing
		}
		_, lErr := os.Lstat(p)
		missing := errors.Is(lErr, os.ErrNotExist)
		missingCache[p] = missing
		return missing
	}

	seenLive := make(map[sharedTaskLinkTriple]bool, len(allRows))
	var candidates []sharedTaskLinkDeleteCandidate
	for _, row := range allRows {
		// Guard active/in-flight keys FIRST so neither missing target_path nor
		// missing link_path can ever prune an active Context's registry rows.
		if _, isActive := activeKeys[row.executionContextKey]; isActive {
			if !isPathMissing(row.targetPath) && !isPathMissing(row.linkPath) {
				seenLive[sharedTaskLinkTriple{
					linkPath:   filepath.Clean(row.linkPath),
					taskID:     row.taskID,
					targetPath: filepath.Clean(row.targetPath),
				}] = true
			}
			continue
		}
		if isPathMissing(row.targetPath) {
			candidates = append(candidates, sharedTaskLinkDeleteCandidate{row: row, reason: deleteReasonTargetMissing})
			continue
		}
		if isPathMissing(row.linkPath) {
			candidates = append(candidates, sharedTaskLinkDeleteCandidate{row: row, reason: deleteReasonLinkMissing})
			continue
		}
		triple := sharedTaskLinkTriple{
			linkPath:   filepath.Clean(row.linkPath),
			taskID:     row.taskID,
			targetPath: filepath.Clean(row.targetPath),
		}
		if seenLive[triple] {
			candidates = append(candidates, sharedTaskLinkDeleteCandidate{row: row, reason: deleteReasonDuplicate})
			continue
		}
		seenLive[triple] = true
	}

	if len(candidates) > 0 {
		pruned, deduped, delErr := s.deleteValidatedSharedTaskLinksLocked(ctx, candidates)
		if delErr != nil {
			return report, delErr
		}
		report.PrunedDeadLinks = pruned
		report.DeduplicatedLinks = deduped
	}

	logger := s.sharedTaskLogger()
	if report.PrunedDeadLinks > 0 || report.DeduplicatedLinks > 0 || walHasBytes(s.path) {
		if _, cpErr := s.db.ExecContext(ctx, `PRAGMA wal_checkpoint(TRUNCATE)`); cpErr != nil {
			logger.Warn("runner.shared_task.wal_checkpoint_failed", "error", cpErr)
		} else {
			report.Checkpointed = true
		}
	}

	if opts.AllowVacuum && isDiskSQLitePath(s.path) {
		if shouldVacuum, pageCount, freeCount, dbBytes := s.shouldVacuumLocked(ctx, minBytes, minFreeRatio); shouldVacuum {
			if _, vacErr := s.db.ExecContext(ctx, `VACUUM`); vacErr != nil {
				// Non-fatal: disk may be tight; keep serving traffic safely.
				logger.Warn("runner.shared_task.vacuum_failed",
					"bytes", dbBytes, "page_count", pageCount, "freelist_count", freeCount, "error", vacErr)
			} else {
				report.Vacuumed = true
				if _, cpErr := s.db.ExecContext(ctx, `PRAGMA wal_checkpoint(TRUNCATE)`); cpErr != nil {
					logger.Warn("runner.shared_task.post_vacuum_checkpoint_failed", "error", cpErr)
				}
			}
		}
	}

	report.BytesAfter = sqliteFootprintBytes(s.path)
	if report.PrunedDeadLinks > 0 || report.DeduplicatedLinks > 0 || report.Vacuumed {
		logger.Info("runner.shared_task.hygiene_completed",
			"pruned_dead_links", report.PrunedDeadLinks,
			"deduplicated_links", report.DeduplicatedLinks,
			"checkpointed", report.Checkpointed,
			"vacuumed", report.Vacuumed,
			"bytes_before", report.BytesBefore,
			"bytes_after", report.BytesAfter)
	}
	return report, nil
}

func (s *ViewStore) shouldVacuumLocked(ctx context.Context, minBytes int64, minFreeRatio float64) (bool, int64, int64, int64) {
	var pageCount, freeCount, pageSize int64
	if err := s.db.QueryRowContext(ctx, `PRAGMA page_count`).Scan(&pageCount); err != nil || pageCount <= 0 {
		return false, 0, 0, 0
	}
	if err := s.db.QueryRowContext(ctx, `PRAGMA freelist_count`).Scan(&freeCount); err != nil || freeCount <= 0 {
		return false, pageCount, 0, 0
	}
	if err := s.db.QueryRowContext(ctx, `PRAGMA page_size`).Scan(&pageSize); err != nil || pageSize <= 0 {
		pageSize = 4096
	}
	dbBytes := sqliteMainFileBytes(s.path)
	logicalBytes := pageCount * pageSize
	if logicalBytes > dbBytes {
		dbBytes = logicalBytes
	}
	freeRatio := float64(freeCount) / float64(pageCount)
	return freeRatio > minFreeRatio && dbBytes > minBytes, pageCount, freeCount, dbBytes
}

func (s *ViewStore) deleteValidatedSharedTaskLinksLocked(
	ctx context.Context,
	candidates []sharedTaskLinkDeleteCandidate,
) (pruned int64, deduped int64, err error) {
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return 0, 0, err
	}
	defer func() { _ = conn.Close() }()

	if _, err := conn.ExecContext(ctx, `BEGIN IMMEDIATE`); err != nil {
		return 0, 0, err
	}
	committed := false
	defer func() {
		if !committed {
			_, _ = conn.ExecContext(context.WithoutCancel(ctx), `ROLLBACK`)
		}
	}()

	stmt, err := conn.PrepareContext(ctx, `DELETE FROM shared_task_links
		WHERE execution_context_key=? AND task_id=? AND link_path=? AND target_path=?`)
	if err != nil {
		return 0, 0, err
	}
	defer func() { _ = stmt.Close() }()

	for _, cand := range candidates {
		// Revalidate inside BEGIN IMMEDIATE while holding s.mu so a concurrent
		// Ensure() or target/link creation cannot race with deletion.
		if s.isExecutionKeyActive(cand.row.executionContextKey) {
			continue
		}
		switch cand.reason {
		case deleteReasonTargetMissing:
			if _, lErr := os.Lstat(cand.row.targetPath); !errors.Is(lErr, os.ErrNotExist) {
				continue
			}
			// A target can be temporarily offline. Forgetting a still-managed
			// link would make it look like a user-owned conflict on resume.
			info, linkErr := os.Lstat(cand.row.linkPath)
			if linkErr == nil && directoryLink(info) {
				target, readErr := os.Readlink(cand.row.linkPath)
				if readErr != nil || filepath.Clean(target) == filepath.Clean(cand.row.targetPath) {
					continue
				}
			} else if linkErr != nil && !errors.Is(linkErr, os.ErrNotExist) {
				continue
			}
		case deleteReasonLinkMissing:
			if _, lErr := os.Lstat(cand.row.linkPath); !errors.Is(lErr, os.ErrNotExist) {
				continue
			}
		case deleteReasonDuplicate:
			// Exact live duplicate; keep canonical row intact.
		}
		res, execErr := stmt.ExecContext(ctx, cand.row.executionContextKey, cand.row.taskID, cand.row.linkPath, cand.row.targetPath)
		if execErr != nil {
			return pruned, deduped, execErr
		}
		if n, raErr := res.RowsAffected(); raErr == nil {
			if cand.reason == deleteReasonDuplicate {
				deduped += n
			} else {
				pruned += n
			}
		}
	}

	if _, err := conn.ExecContext(ctx, `COMMIT`); err != nil {
		return pruned, deduped, err
	}
	committed = true
	return pruned, deduped, nil
}

func (s *ViewStore) isExecutionKeyActive(key string) bool {
	s.ensureMu.Lock()
	inFlight := s.inFlightEnsure[key] > 0
	s.ensureMu.Unlock()
	if inFlight {
		return true
	}
	now := s.currentTime()
	s.shared.mu.Lock()
	defer s.shared.mu.Unlock()
	if _, ok := s.shared.loops[key]; ok {
		return true
	}
	if entry, ok := s.shared.activeAlterEgos[key]; ok && now.Sub(entry.lastSeen) <= s.alterEgoActiveWindowLocked() {
		return true
	}
	return false
}

func (s *ViewStore) activeExecutionKeys() map[string]struct{} {
	active := make(map[string]struct{})
	s.ensureMu.Lock()
	for key, count := range s.inFlightEnsure {
		if count > 0 {
			active[key] = struct{}{}
		}
	}
	s.ensureMu.Unlock()

	now := s.currentTime()
	s.shared.mu.Lock()
	window := s.alterEgoActiveWindowLocked()
	for key := range s.shared.loops {
		active[key] = struct{}{}
	}
	for key, entry := range s.shared.activeAlterEgos {
		if now.Sub(entry.lastSeen) <= window {
			active[key] = struct{}{}
		}
	}
	s.shared.mu.Unlock()
	return active
}

func isDiskSQLitePath(path string) bool {
	trimmed := strings.TrimSpace(path)
	return trimmed != "" && trimmed != ":memory:" && !strings.HasPrefix(trimmed, "file::memory:")
}

func sqliteMainFileBytes(path string) int64 {
	if !isDiskSQLitePath(path) {
		return 0
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return 0
	}
	return info.Size()
}

func walHasBytes(path string) bool {
	if !isDiskSQLitePath(path) {
		return false
	}
	info, err := os.Lstat(path + "-wal")
	return err == nil && info.Mode().IsRegular() && info.Size() > 0
}

func sqliteFootprintBytes(path string) int64 {
	if !isDiskSQLitePath(path) {
		return 0
	}
	var total int64
	for _, suffix := range []string{"", "-wal", "-shm"} {
		if info, err := os.Lstat(path + suffix); err == nil && info.Mode().IsRegular() {
			total += info.Size()
		}
	}
	return total
}

type contextViewsSweepOptions struct {
	ctx             context.Context
	now             func() time.Time
	generationGrace time.Duration
	withHashGuard   func(hashName string, sweep func(canRemoveEmptyOrphan bool))
}

// acquireGenerationLease takes an exclusive non-blocking OS file lock on
// .generation.lock inside a newly created .generation-* staging directory so
// startup sweeps never remove an active generation while materialization or
// publication is in progress.
func acquireGenerationLease(stagingDir string) (*os.File, error) {
	lockPath := filepath.Join(stagingDir, generationLockFileName)
	file, acquired, err := privatefs.AcquireLock(lockPath)
	if err != nil {
		return nil, err
	}
	if !acquired {
		return nil, fmt.Errorf("generation staging directory is locked: %s", stagingDir)
	}
	return file, nil
}

// sweepContextViewsStartup runs once during OpenViewStore before any Ensure
// executes. It removes strictly disposable crash artifacts:
//  1. Verified non-symlink context-views/<hash>/.generation-* staging dirs
//     that are NOT locked by an active OS lease and (when unlocked with no
//     .generation.lock file) are older than the startup grace window.
//  2. Orphan context-views/<hash> directories that have NO row in
//     context_views_v3 AND contain ZERO regular files and ZERO symlinks
//     anywhere beneath (strictly empty directory trees only).
func sweepContextViewsStartup(db *sql.DB, root string, logger *slog.Logger) (ContextViewsSweepReport, error) {
	return sweepContextViewsStartupWithOptions(db, root, logger, contextViewsSweepOptions{})
}

func sweepContextViewsStartupWithOptions(db *sql.DB, root string, logger *slog.Logger, opts contextViewsSweepOptions) (ContextViewsSweepReport, error) {
	referencedHashes, refErr := loadReferencedContextViewHashes(db, filepath.Clean(root))
	return sweepContextViewsStartupWithRefs(root, logger, opts, referencedHashes, refErr)
}

func sweepContextViewsStartupWithRefs(root string, logger *slog.Logger, opts contextViewsSweepOptions, referencedHashes map[string]struct{}, refErr error) (ContextViewsSweepReport, error) {
	var report ContextViewsSweepReport
	nowFn := opts.now
	if nowFn == nil {
		nowFn = time.Now
	}
	grace := opts.generationGrace
	if grace <= 0 {
		grace = defaultGenerationSweepGrace
	}
	now := nowFn()

	cleanRoot := filepath.Clean(root)
	rootInfo, err := os.Lstat(cleanRoot)
	if errors.Is(err, os.ErrNotExist) {
		return report, nil
	}
	if err != nil {
		return report, err
	}
	if !realDirectory(rootInfo) {
		return report, nil
	}
	viewRoot, err := os.OpenRoot(cleanRoot)
	if err != nil {
		return report, err
	}
	defer func() { _ = viewRoot.Close() }()
	openedInfo, err := viewRoot.Stat(".")
	if err != nil || !os.SameFile(rootInfo, openedInfo) {
		return report, err
	}

	entries, err := readRootDirNames(viewRoot)
	if err != nil {
		return report, err
	}
	for _, hashName := range entries {
		if opts.ctx != nil && opts.ctx.Err() != nil {
			return report, opts.ctx.Err()
		}
		if !isHex32(hashName) {
			continue
		}
		sweepOne := func(canRemoveEmptyOrphan bool) {
			hashRoot, ok, openErr := openRealContextSubroot(viewRoot, hashName)
			if openErr != nil || !ok {
				return
			}
			children, readErr := readRootDirNames(hashRoot)
			if readErr == nil {
				for _, childName := range children {
					if !strings.HasPrefix(childName, ".generation-") || !isSingleContextSegment(childName) {
						continue
					}
					if !canSweepGenerationDir(hashRoot, childName, now, grace) {
						continue
					}
					if removed, rmErr := removeStagingDirInRoot(hashRoot, childName, 0); rmErr == nil && removed {
						report.RemovedGenerations++
					}
				}
			}
			_ = hashRoot.Close()

			// Only sweep strictly empty orphan hash directories when the DB query
			// succeeded (fail-closed) and no row references this hash directory.
			if refErr != nil || !canRemoveEmptyOrphan {
				return
			}
			if _, referenced := referencedHashes[hashName]; referenced {
				return
			}
			if removed, _ := removeEmptyOrphanDirInRoot(viewRoot, hashName, 0); removed {
				report.RemovedEmptyOrphans++
			}
		}
		if opts.withHashGuard != nil {
			opts.withHashGuard(hashName, sweepOne)
		} else {
			sweepOne(true)
		}
	}

	if logger != nil && (report.RemovedGenerations > 0 || report.RemovedEmptyOrphans > 0) {
		logger.Info("runner.context_view.startup_sweep_completed",
			"removed_generations", report.RemovedGenerations,
			"removed_empty_orphans", report.RemovedEmptyOrphans)
	}
	return report, nil
}

// canSweepGenerationDir verifies that a .generation-* staging directory is safe
// to remove:
//   - If .generation.lock exists, it must be a regular non-symlink file and a
//     non-blocking exclusive OS lock probe must succeed (proving no active
//     materialization holds the lease).
//   - If .generation.lock does not exist (legacy/external writer or a process
//     that just created the directory), the directory and its entries must all
//     have mtimes strictly older than the grace window.
//   - Any non-ENOENT error or suspicious non-regular lock entry fails closed
//     and preserves the directory.
func canSweepGenerationDir(hashRoot *os.Root, name string, now time.Time, grace time.Duration) bool {
	genRoot, ok, err := openRealContextSubroot(hashRoot, name)
	if err != nil || !ok {
		return false
	}
	defer func() { _ = genRoot.Close() }()

	lockInfo, lErr := genRoot.Lstat(generationLockFileName)
	switch {
	case lErr == nil:
		if directoryLink(lockInfo) || !lockInfo.Mode().IsRegular() {
			return false
		}
		lockFile, openErr := genRoot.OpenFile(generationLockFileName, os.O_RDWR, 0)
		if openErr != nil {
			return false
		}
		acquired, tryErr := privatefs.TryLock(lockFile)
		privatefs.ReleaseLock(lockFile)
		return tryErr == nil && acquired
	case errors.Is(lErr, fs.ErrNotExist):
		latestMod, okMod := generationLatestModTime(genRoot, 0)
		if !okMod {
			return false
		}
		return now.Sub(latestMod) >= grace
	default:
		return false
	}
}

func generationLatestModTime(dirRoot *os.Root, depth int) (time.Time, bool) {
	if depth > maxEmptyOrphanSweepDepth {
		return time.Time{}, false
	}
	info, err := dirRoot.Stat(".")
	if err != nil {
		return time.Time{}, false
	}
	latest := info.ModTime()
	entries, err := readRootDirNames(dirRoot)
	if err != nil {
		return time.Time{}, false
	}
	for _, entryName := range entries {
		if !isSingleContextSegment(entryName) {
			return time.Time{}, false
		}
		entryInfo, lErr := dirRoot.Lstat(entryName)
		if errors.Is(lErr, fs.ErrNotExist) {
			continue
		}
		if lErr != nil {
			return time.Time{}, false
		}
		if entryInfo.ModTime().After(latest) {
			latest = entryInfo.ModTime()
		}
		if realDirectory(entryInfo) {
			subRoot, ok, openErr := openRealContextSubroot(dirRoot, entryName)
			if openErr != nil || !ok {
				return time.Time{}, false
			}
			subMod, subOK := generationLatestModTime(subRoot, depth+1)
			_ = subRoot.Close()
			if !subOK {
				return time.Time{}, false
			}
			if subMod.After(latest) {
				latest = subMod
			}
		}
	}
	return latest, true
}

func loadReferencedContextViewHashes(db *sql.DB, cleanRoot string) (map[string]struct{}, error) {
	rows, err := db.Query(`SELECT execution_context_key, workspace_path FROM context_views_v3`)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	referenced := make(map[string]struct{})
	rootPrefix := cleanRoot + string(filepath.Separator)
	for rows.Next() {
		var key, wsPath string
		if scanErr := rows.Scan(&key, &wsPath); scanErr != nil {
			return nil, scanErr
		}
		sum := sha256.Sum256([]byte(key))
		referenced[hex.EncodeToString(sum[:16])] = struct{}{}
		cleanWS := filepath.Clean(wsPath)
		if strings.HasPrefix(cleanWS, rootPrefix) {
			rel := strings.TrimPrefix(cleanWS, rootPrefix)
			if first, _, _ := strings.Cut(rel, string(filepath.Separator)); isSingleContextSegment(first) {
				referenced[first] = struct{}{}
			}
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return referenced, nil
}

func openRealContextSubroot(parent *os.Root, name string) (*os.Root, bool, error) {
	if parent == nil || !isSingleContextSegment(name) {
		return nil, false, fs.ErrInvalid
	}
	info, err := parent.Lstat(name)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if !realDirectory(info) {
		return nil, false, nil
	}
	sub, err := parent.OpenRoot(name)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	subInfo, statErr := sub.Stat(".")
	if statErr != nil || !os.SameFile(info, subInfo) {
		_ = sub.Close()
		return nil, false, statErr
	}
	return sub, true, nil
}

func readRootDirNames(dirRoot *os.Root) ([]string, error) {
	f, err := dirRoot.Open(".")
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	var names []string
	for {
		batch, readErr := f.ReadDir(hygieneReadDirBatchSize)
		for _, entry := range batch {
			names = append(names, entry.Name())
		}
		if errors.Is(readErr, io.EOF) {
			return names, nil
		}
		if readErr != nil {
			return nil, readErr
		}
	}
}

// removeStagingDirInRoot removes one verified non-symlink .generation-* crash
// staging directory strictly within parentRoot. Symlinks and Windows junctions
// encountered inside are never followed or chmodded.
func removeStagingDirInRoot(parentRoot *os.Root, name string, depth int) (bool, error) {
	if depth > maxEmptyOrphanSweepDepth || !isSingleContextSegment(name) {
		return false, nil
	}
	childRoot, ok, err := openRealContextSubroot(parentRoot, name)
	if err != nil || !ok {
		return false, err
	}
	_ = childRoot.Chmod(".", 0o700)
	entries, readErr := readRootDirNames(childRoot)
	if readErr != nil {
		_ = childRoot.Close()
		return false, readErr
	}
	for _, entryName := range entries {
		if !isSingleContextSegment(entryName) {
			continue
		}
		entryInfo, lErr := childRoot.Lstat(entryName)
		if errors.Is(lErr, fs.ErrNotExist) {
			continue
		}
		if lErr != nil {
			_ = childRoot.Close()
			return false, lErr
		}
		if directoryLink(entryInfo) {
			// Unlink the link entry itself without following or modifying its target.
			if rmErr := childRoot.Remove(entryName); rmErr != nil && !errors.Is(rmErr, fs.ErrNotExist) {
				_ = childRoot.Close()
				return false, rmErr
			}
			continue
		}
		if entryInfo.IsDir() {
			if _, subErr := removeStagingDirInRoot(childRoot, entryName, depth+1); subErr != nil {
				_ = childRoot.Close()
				return false, subErr
			}
			continue
		}
		if entryInfo.Mode().IsRegular() {
			_ = childRoot.Chmod(entryName, 0o600)
		}
		if rmErr := childRoot.Remove(entryName); rmErr != nil && !errors.Is(rmErr, fs.ErrNotExist) {
			_ = childRoot.Close()
			return false, rmErr
		}
	}
	_ = childRoot.Close()
	if rmErr := parentRoot.Remove(name); rmErr != nil {
		if errors.Is(rmErr, fs.ErrNotExist) {
			return false, nil
		}
		return false, rmErr
	}
	return true, nil
}

// removeEmptyOrphanDirInRoot deletes an orphan directory tree ONLY when every
// node beneath it is an empty real directory containing ZERO regular files,
// ZERO symlinks, and ZERO irregular entries. It never unlinks files or links.
func removeEmptyOrphanDirInRoot(parentRoot *os.Root, name string, depth int) (removed bool, kept bool) {
	if depth > maxEmptyOrphanSweepDepth || !isSingleContextSegment(name) {
		return false, true
	}
	childRoot, ok, err := openRealContextSubroot(parentRoot, name)
	if err != nil {
		return false, true
	}
	if !ok {
		// Either absent or not a real directory (e.g. symlink/file): never remove.
		if _, lErr := parentRoot.Lstat(name); errors.Is(lErr, fs.ErrNotExist) {
			return false, false
		}
		return false, true
	}
	entries, readErr := readRootDirNames(childRoot)
	if readErr != nil {
		_ = childRoot.Close()
		return false, true
	}
	var subdirs []string
	hasBlockingEntry := false
	for _, entryName := range entries {
		if !isSingleContextSegment(entryName) {
			hasBlockingEntry = true
			continue
		}
		entryInfo, lErr := childRoot.Lstat(entryName)
		if errors.Is(lErr, fs.ErrNotExist) {
			continue
		}
		if lErr != nil || !realDirectory(entryInfo) {
			// Any regular file, symlink, junction, or unreadable entry preserves
			// the entire orphan tree untouched.
			hasBlockingEntry = true
			continue
		}
		subdirs = append(subdirs, entryName)
	}
	if hasBlockingEntry {
		_ = childRoot.Close()
		return false, true
	}
	// First check recursively without deleting anything if a deeper branch
	// contains a file/symlink, so non-empty orphans keep their intact layout.
	for _, subName := range subdirs {
		if !isStrictlyEmptyDirTree(childRoot, subName, depth+1) {
			_ = childRoot.Close()
			return false, true
		}
	}
	for _, subName := range subdirs {
		_, subKept := removeEmptyOrphanDirInRoot(childRoot, subName, depth+1)
		if subKept {
			hasBlockingEntry = true
		}
	}
	_ = childRoot.Close()
	if hasBlockingEntry {
		return false, true
	}
	if rmErr := parentRoot.Remove(name); rmErr != nil {
		if errors.Is(rmErr, fs.ErrNotExist) {
			return false, false
		}
		return false, true
	}
	return true, false
}

func isStrictlyEmptyDirTree(parentRoot *os.Root, name string, depth int) bool {
	if depth > maxEmptyOrphanSweepDepth || !isSingleContextSegment(name) {
		return false
	}
	childRoot, ok, err := openRealContextSubroot(parentRoot, name)
	if err != nil || !ok {
		return false
	}
	entries, readErr := readRootDirNames(childRoot)
	if readErr != nil {
		_ = childRoot.Close()
		return false
	}
	var subdirs []string
	for _, entryName := range entries {
		if !isSingleContextSegment(entryName) {
			_ = childRoot.Close()
			return false
		}
		entryInfo, lErr := childRoot.Lstat(entryName)
		if errors.Is(lErr, fs.ErrNotExist) {
			continue
		}
		if lErr != nil || !realDirectory(entryInfo) {
			_ = childRoot.Close()
			return false
		}
		subdirs = append(subdirs, entryName)
	}
	for _, subName := range subdirs {
		if !isStrictlyEmptyDirTree(childRoot, subName, depth+1) {
			_ = childRoot.Close()
			return false
		}
	}
	_ = childRoot.Close()
	return true
}

func isSingleContextSegment(name string) bool {
	return name != "" && name != "." && name != ".." && !strings.ContainsAny(name, "/\\")
}

func isHex32(name string) bool {
	if len(name) != 32 {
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
