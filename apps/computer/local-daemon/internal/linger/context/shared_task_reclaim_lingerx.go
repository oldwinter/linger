package lingercontext

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// SharedTaskReclaimLinksReport summarizes verified symlink unlinking and
// shared_task_links SQLite pruning for one removed task directory.
type SharedTaskReclaimLinksReport struct {
	UnlinkedSymlinks int
	PrunedRows       int64
	SkippedActive    int
	SkippedUnsafe    int
}

// ActiveExecutionKeySnapshot returns the currently active execution_context_key
// set tracked in memory by this ViewStore (in-flight Ensure calls, live Meta
// discovery loops, and active alter_ego siblings).
func (s *ViewStore) ActiveExecutionKeySnapshot() []string {
	if s == nil {
		return nil
	}
	active := s.activeExecutionKeys()
	if len(active) == 0 {
		return nil
	}
	out := make([]string, 0, len(active))
	for key := range active {
		out = append(out, key)
	}
	return out
}

// SharedTaskBoundTargets returns the set of cleaned target_path values that
// currently have at least one registered symlink in shared_task_links.
func (s *ViewStore) SharedTaskBoundTargets(ctx context.Context) (map[string]int, error) {
	if s == nil {
		return nil, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil, ErrContextClosed
	}
	s.mu.Unlock()

	rows, err := s.db.QueryContext(ctx, `SELECT target_path FROM shared_task_links`)
	if err != nil {
		if s.isClosed() {
			return nil, ErrContextClosed
		}
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	counts := make(map[string]int)
	for rows.Next() {
		var target string
		if scanErr := rows.Scan(&target); scanErr != nil {
			return nil, scanErr
		}
		norm := canonicalComparablePath(target)
		if norm != "" {
			counts[norm]++
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return counts, nil
}

// UnlinkAndPruneSharedTaskLinksForTarget unlinks ONLY daemon-registered
// symlinks (or Windows directory junctions) recorded in shared_task_links whose
// os.Readlink target matches removedTargetPath, and prunes their SQLite rows
// inside a BEGIN IMMEDIATE transaction. Real files, real directories, active
// execution keys, and symlinks pointing to any other path are strictly left
// untouched.
func (s *ViewStore) UnlinkAndPruneSharedTaskLinksForTarget(ctx context.Context, removedTargetPath string) (SharedTaskReclaimLinksReport, error) {
	var report SharedTaskReclaimLinksReport
	if s == nil {
		return report, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	cleanedTarget := filepath.Clean(strings.TrimSpace(removedTargetPath))
	if cleanedTarget == "" || !filepath.IsAbs(cleanedTarget) {
		return report, nil
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return report, ErrContextClosed
	}

	conn, err := s.db.Conn(ctx)
	if err != nil {
		return report, err
	}
	defer func() { _ = conn.Close() }()

	if _, err := conn.ExecContext(ctx, `BEGIN IMMEDIATE`); err != nil {
		return report, err
	}
	committed := false
	defer func() {
		if !committed {
			_, _ = conn.ExecContext(context.WithoutCancel(ctx), `ROLLBACK`)
		}
	}()

	rows, err := conn.QueryContext(ctx, `SELECT execution_context_key, task_id, link_path, target_path FROM shared_task_links`)
	if err != nil {
		return report, err
	}
	var matched []sharedTaskLinkRow
	for rows.Next() {
		var row sharedTaskLinkRow
		if scanErr := rows.Scan(&row.executionContextKey, &row.taskID, &row.linkPath, &row.targetPath); scanErr != nil {
			_ = rows.Close()
			return report, scanErr
		}
		if sameNormalizedTargetPath(row.targetPath, cleanedTarget) {
			matched = append(matched, row)
		}
	}
	if rowsErr := rows.Err(); rowsErr != nil {
		_ = rows.Close()
		return report, rowsErr
	}
	if closeErr := rows.Close(); closeErr != nil {
		return report, closeErr
	}

	if len(matched) == 0 {
		if _, err := conn.ExecContext(ctx, `COMMIT`); err != nil {
			return report, err
		}
		committed = true
		return report, nil
	}

	delStmt, err := conn.PrepareContext(ctx, `DELETE FROM shared_task_links
		WHERE execution_context_key=? AND task_id=? AND link_path=? AND target_path=?`)
	if err != nil {
		return report, err
	}
	defer func() { _ = delStmt.Close() }()

	for _, row := range matched {
		// A resume or restore may have recreated the task since the move.
		if _, err := os.Lstat(cleanedTarget); !errors.Is(err, os.ErrNotExist) {
			report.SkippedUnsafe++
			continue
		}
		if s.isExecutionKeyActive(row.executionContextKey) {
			report.SkippedActive++
			continue
		}
		linkPath := filepath.Clean(strings.TrimSpace(row.linkPath))
		if linkPath == "" || !filepath.IsAbs(linkPath) {
			report.SkippedUnsafe++
			continue
		}

		info, lstatErr := os.Lstat(linkPath)
		switch {
		case errors.Is(lstatErr, os.ErrNotExist):
			// Symlink already gone; prune the stale registry row.
		case lstatErr != nil:
			report.SkippedUnsafe++
			continue
		case !directoryLink(info):
			// Never delete a real file or real directory inside Assistants/.
			report.SkippedUnsafe++
			continue
		default:
			resolvedTarget, rlErr := readLinkTargetNormalized(linkPath)
			if rlErr != nil || !sameNormalizedTargetPath(resolvedTarget, cleanedTarget) {
				// Link was repointed to a different target; leave it alone.
				report.SkippedUnsafe++
				continue
			}
			if rmErr := os.Remove(linkPath); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
				report.SkippedUnsafe++
				continue
			}
			report.UnlinkedSymlinks++
		}

		res, delErr := delStmt.ExecContext(ctx, row.executionContextKey, row.taskID, row.linkPath, row.targetPath)
		if delErr != nil {
			return report, delErr
		}
		if n, raErr := res.RowsAffected(); raErr == nil {
			report.PrunedRows += n
		}
	}

	if _, err := conn.ExecContext(ctx, `COMMIT`); err != nil {
		return report, err
	}
	committed = true
	return report, nil
}

func readLinkTargetNormalized(linkPath string) (string, error) {
	raw, err := os.Readlink(linkPath)
	if err != nil {
		return "", err
	}
	trimmed := strings.TrimPrefix(raw, `\\?\`)
	if !filepath.IsAbs(trimmed) {
		trimmed = filepath.Join(filepath.Dir(linkPath), trimmed)
	}
	return filepath.Clean(trimmed), nil
}

func canonicalComparablePath(raw string) string {
	trimmed := strings.TrimPrefix(strings.TrimSpace(raw), `\\?\`)
	if trimmed == "" {
		return ""
	}
	cleaned := filepath.Clean(trimmed)
	parent := filepath.Dir(cleaned)
	base := filepath.Base(cleaned)
	if realParent, err := filepath.EvalSymlinks(parent); err == nil && realParent != "" {
		cleaned = filepath.Join(realParent, base)
	}
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		cleaned = strings.ToLower(cleaned)
	}
	return cleaned
}

func sameNormalizedTargetPath(left, right string) bool {
	a := canonicalComparablePath(left)
	b := canonicalComparablePath(right)
	return a != "" && a == b
}
