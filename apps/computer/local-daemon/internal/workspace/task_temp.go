package workspace

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

// TaskTempDirPrefix names every Operation temp directory. The sweep only
// considers directories carrying it.
const TaskTempDirPrefix = "linger-operation-"

// taskTempClaimingPrefix identifies an Operation temp directory that has been
// atomically detached by PruneTaskTempDirsDetailed for exclusive deletion.
const taskTempClaimingPrefix = TaskTempDirPrefix + "pruning-"

// taskTempClaimFile exists only while LockTaskTempDir is publishing ownership.
const taskTempClaimFile = ".operation_claim"

// TaskTempPruneReport summarizes exact confirmed deletions, active skips, and
// real deletion failures from one PruneTaskTempDirsDetailed pass.
type TaskTempPruneReport struct {
	Removed       int
	FreedBytes    int64
	ActiveSkipped int
	Failed        int
	Errors        []string
}

// LockTaskTempDir publishes a held lock inside a freshly created Operation
// temp directory. The directory becomes sweepable only once the published
// marker is locked, and exclusive claim creation keeps a second owner out.
func LockTaskTempDir(dir string) (*os.File, error) {
	claim := filepath.Join(dir, taskTempClaimFile)
	marker := filepath.Join(dir, envRootLockFile)
	file, err := privatefs.OpenLock(claim, true)
	if err != nil {
		return nil, err
	}
	fail := func(err error) (*os.File, error) {
		privatefs.ReleaseLock(file)
		_ = os.Remove(claim)
		return nil, err
	}
	if _, err := os.Lstat(marker); err == nil {
		return fail(fmt.Errorf("operation temp directory is already owned: %w", os.ErrExist))
	} else if !errors.Is(err, fs.ErrNotExist) {
		return fail(err)
	}
	acquired, err := privatefs.TryLock(file)
	if err != nil {
		return fail(err)
	}
	if !acquired {
		return fail(fmt.Errorf("operation temp claim is held elsewhere: %w", os.ErrExist))
	}
	if err := os.Rename(claim, marker); err != nil {
		return fail(err)
	}
	return file, nil
}

// ReleaseTaskTempLock drops ownership; the directory may be swept afterwards.
func ReleaseTaskTempLock(file *os.File) { privatefs.ReleaseLock(file) }

// RemoveTaskTempDir deletes the directory while keeping the marker until the
// very end, so a partial failure stays recognizable to a later sweep.
func RemoveTaskTempDir(dir string) error {
	info, err := os.Lstat(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errors.New("operation temp root is not a directory")
	}
	return removeWithMarkerLast(dir, envRootLockFile)
}

// Keep the held marker visible to concurrent pruners while deleting sealed
// contents. Callers verify the directory before handing it over.
func removeWithMarkerLast(dir, markerName string) error {
	entries, err := os.ReadDir(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if entry.Name() == markerName {
			continue
		}
		// RemoveAll removes a symlink itself and never descends into its target.
		child := filepath.Join(dir, entry.Name())
		if err := os.RemoveAll(child); err != nil && !errors.Is(err, fs.ErrNotExist) {
			if runtime.GOOS == "windows" {
				return err
			}
			makeOwnerWritable(child)
			if retryErr := os.RemoveAll(child); retryErr != nil && !errors.Is(retryErr, fs.ErrNotExist) {
				return retryErr
			}
		}
	}
	marker := filepath.Join(dir, markerName)
	if err := os.Remove(marker); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if err := os.Remove(dir); err != nil && !errors.Is(err, fs.ErrNotExist) {
		if file, markErr := privatefs.OpenLock(marker, false); markErr == nil {
			privatefs.ReleaseLock(file)
		}
		return err
	}
	return nil
}

// makeOwnerWritable restores owner write permission on sealed directories and
// files (without following symlinks) so crash-abandoned read-only subtrees can
// be removed on Unix.
func makeOwnerWritable(root string) {
	info, err := os.Lstat(root)
	if err != nil || info.Mode()&os.ModeSymlink != 0 {
		return
	}
	if !info.IsDir() {
		_ = os.Chmod(root, 0o600)
		return
	}
	_ = os.Chmod(root, 0o700) //nolint:gosec // owner-only directory mode before removal
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, entry := range entries {
		makeOwnerWritable(filepath.Join(root, entry.Name()))
	}
}

func randomTaskTempSuffix() string {
	var raw [8]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(raw[:])
}

func isSymlinkOrIrregular(info fs.FileInfo) bool {
	if info == nil {
		return true
	}
	mode := info.Mode()
	return mode&os.ModeSymlink != 0 || mode&os.ModeIrregular != 0
}

// removeTaskTempDirCounted removes a claimed Operation temp directory bottom-up
// without following symlinks, crediting freedBytes ONLY for regular files whose
// os.Remove call returns nil (never crediting ENOENT from concurrent deletes).
func removeTaskTempDirCounted(dir string) (removedDir bool, freedBytes int64, err error) {
	info, statErr := os.Lstat(dir)
	if errors.Is(statErr, fs.ErrNotExist) {
		return false, 0, nil
	}
	if statErr != nil {
		return false, 0, statErr
	}
	if !info.IsDir() || isSymlinkOrIrregular(info) {
		return false, 0, errors.New("operation temp root is not a directory")
	}
	entries, readErr := os.ReadDir(dir)
	if errors.Is(readErr, fs.ErrNotExist) {
		return false, 0, nil
	}
	if readErr != nil {
		return false, 0, readErr
	}
	var firstErr error
	for _, entry := range entries {
		if entry.Name() == envRootLockFile {
			continue
		}
		child := filepath.Join(dir, entry.Name())
		subFreed, subErr := removeTreeNoFollowCounted(child)
		freedBytes += subFreed
		if subErr != nil && firstErr == nil {
			firstErr = subErr
		}
	}
	if firstErr != nil {
		return false, freedBytes, firstErr
	}

	marker := filepath.Join(dir, envRootLockFile)
	if markerInfo, mErr := os.Lstat(marker); mErr == nil {
		markerSize := int64(0)
		if markerInfo.Mode().IsRegular() {
			markerSize = markerInfo.Size()
		}
		if rmErr := os.Remove(marker); rmErr != nil && !errors.Is(rmErr, fs.ErrNotExist) {
			return false, freedBytes, rmErr
		} else if rmErr == nil {
			freedBytes += markerSize
		}
	}
	if rmErr := os.Remove(dir); rmErr != nil {
		if errors.Is(rmErr, fs.ErrNotExist) {
			return false, freedBytes, nil
		}
		if runtime.GOOS != "windows" {
			_ = os.Chmod(dir, 0o700) //nolint:gosec // owner-only directory mode before removal
			retryErr := os.Remove(dir)
			if retryErr == nil {
				return true, freedBytes, nil
			}
			if errors.Is(retryErr, fs.ErrNotExist) {
				return false, freedBytes, nil
			}
			rmErr = retryErr
		}
		if file, markErr := privatefs.OpenLock(marker, false); markErr == nil {
			privatefs.ReleaseLock(file)
		}
		return false, freedBytes, rmErr
	}
	return true, freedBytes, nil
}

func removeTreeNoFollowCounted(path string) (freedBytes int64, err error) {
	info, statErr := os.Lstat(path)
	if errors.Is(statErr, fs.ErrNotExist) {
		return 0, nil
	}
	if statErr != nil {
		return 0, statErr
	}
	if isSymlinkOrIrregular(info) || !info.IsDir() {
		size := int64(0)
		if info.Mode().IsRegular() {
			size = info.Size()
		}
		rmErr := os.Remove(path)
		if rmErr != nil && !errors.Is(rmErr, fs.ErrNotExist) && runtime.GOOS != "windows" {
			makeOwnerWritable(filepath.Dir(path))
			makeOwnerWritable(path)
			rmErr = os.Remove(path)
		}
		if errors.Is(rmErr, fs.ErrNotExist) {
			return 0, nil
		}
		if rmErr != nil {
			return 0, rmErr
		}
		return size, nil
	}

	entries, readErr := os.ReadDir(path)
	if readErr != nil && runtime.GOOS != "windows" {
		makeOwnerWritable(path)
		entries, readErr = os.ReadDir(path)
	}
	if errors.Is(readErr, fs.ErrNotExist) {
		return 0, nil
	}
	if readErr != nil {
		return 0, readErr
	}
	var firstErr error
	for _, entry := range entries {
		subFreed, subErr := removeTreeNoFollowCounted(filepath.Join(path, entry.Name()))
		freedBytes += subFreed
		if subErr != nil && firstErr == nil {
			firstErr = subErr
		}
	}
	if firstErr != nil {
		return freedBytes, firstErr
	}
	rmErr := os.Remove(path)
	if rmErr != nil && !errors.Is(rmErr, fs.ErrNotExist) && runtime.GOOS != "windows" {
		makeOwnerWritable(filepath.Dir(path))
		makeOwnerWritable(path)
		rmErr = os.Remove(path)
	}
	if rmErr != nil && !errors.Is(rmErr, fs.ErrNotExist) {
		return freedBytes, rmErr
	}
	return freedBytes, nil
}

// PruneTaskTempDirs removes Operation temp directories under base whose
// published marker is no longer locked. Age never matters: only an unlocked
// marker proves that the owner is gone.
func PruneTaskTempDirs(base string, logger *slog.Logger) (removed int, freedBytes int64) {
	report, _ := PruneTaskTempDirsDetailed(base, logger)
	return report.Removed, report.FreedBytes
}

// acquireExistingTaskTempLock opens an already-published lock marker WITHOUT
// O_CREAT so probing or pruning never resurrects a marker that
// OperationTemp.Close() just unlinked before rmdir.
func acquireExistingTaskTempLock(dirRoot *os.Root, lockName string) (*os.File, bool, error) {
	info, err := dirRoot.Lstat(lockName)
	if err != nil {
		return nil, false, err
	}
	if !info.Mode().IsRegular() || isSymlinkOrIrregular(info) {
		return nil, false, errors.New("operation temp lock marker is not a regular file")
	}
	file, err := dirRoot.OpenFile(lockName, os.O_RDWR, 0)
	if err != nil {
		return nil, false, err
	}
	if err := privatefs.CheckFile(file, "file", false); err != nil {
		_ = file.Close()
		return nil, false, err
	}
	acquired, err := privatefs.TryLock(file)
	if err != nil || !acquired {
		_ = file.Close()
		return nil, false, err
	}
	fdInfo, fdErr := file.Stat()
	afterInfo, afterErr := dirRoot.Lstat(lockName)
	if fdErr != nil || afterErr != nil || !os.SameFile(fdInfo, info) || !os.SameFile(fdInfo, afterInfo) {
		privatefs.ReleaseLock(file)
		if errors.Is(afterErr, fs.ErrNotExist) {
			return nil, false, fs.ErrNotExist
		}
		return nil, false, nil
	}
	return file, true, nil
}

// PruneTaskTempDirsDetailed atomically claims unlocked Operation temp
// directories before deleting them so concurrent OperationTemp.Close() removals
// are never falsely credited as freed bytes, and surfaces real deletion errors
// instead of swallowing them.
func PruneTaskTempDirsDetailed(base string, logger *slog.Logger) (TaskTempPruneReport, error) {
	return PruneTaskTempDirsDetailedContext(context.Background(), base, logger)
}

// PruneTaskTempDirsDetailedContext behaves like PruneTaskTempDirsDetailed while
// honoring ctx cancellation between directory entries so daemon shutdown never
// blocks on large prune passes.
func PruneTaskTempDirsDetailedContext(ctx context.Context, base string, logger *slog.Logger) (TaskTempPruneReport, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	var report TaskTempPruneReport
	if err := ctx.Err(); err != nil {
		return report, err
	}
	baseInfo, err := os.Lstat(base)
	if errors.Is(err, fs.ErrNotExist) {
		return report, nil
	}
	if err != nil {
		return report, err
	}
	if !baseInfo.IsDir() || isSymlinkOrIrregular(baseInfo) {
		return report, errors.New("operation temp base is not a real directory")
	}

	baseRoot, err := os.OpenRoot(base)
	if err != nil {
		return report, err
	}
	defer func() { _ = baseRoot.Close() }()

	entries, err := os.ReadDir(base)
	if err != nil {
		return report, err
	}
	for _, entry := range entries {
		if err := ctx.Err(); err != nil {
			return report, err
		}
		name := entry.Name()
		if !strings.HasPrefix(name, TaskTempDirPrefix) {
			continue
		}
		info, lErr := baseRoot.Lstat(name)
		if errors.Is(lErr, fs.ErrNotExist) {
			continue
		}
		if lErr != nil {
			report.Failed++
			report.Errors = append(report.Errors, lErr.Error())
			continue
		}
		if !info.IsDir() || isSymlinkOrIrregular(info) {
			continue
		}

		dir := filepath.Join(base, name)

		// Crash-abandoned claimed directories from a previous prune pass can be
		// finished directly once confirmed unlocked.
		if strings.HasPrefix(name, taskTempClaimingPrefix) {
			subRoot, openErr := baseRoot.OpenRoot(name)
			if errors.Is(openErr, fs.ErrNotExist) {
				continue
			}
			if openErr == nil {
				lock, acquired, lockErr := acquireExistingTaskTempLock(subRoot, envRootLockFile)
				_ = subRoot.Close()
				if lockErr != nil && !errors.Is(lockErr, fs.ErrNotExist) {
					report.ActiveSkipped++
					continue
				}
				if lockErr == nil && !acquired {
					report.ActiveSkipped++
					continue
				}
				privatefs.ReleaseLock(lock)
			}
			removedDir, freed, rmErr := removeTaskTempDirCounted(dir)
			report.FreedBytes += freed
			if rmErr != nil {
				report.Failed++
				report.Errors = append(report.Errors, rmErr.Error())
				if logger != nil {
					logger.Warn("operation temp removal failed", "error", rmErr)
				}
				continue
			}
			if removedDir {
				report.Removed++
			}
			continue
		}

		subRoot, openErr := baseRoot.OpenRoot(name)
		if errors.Is(openErr, fs.ErrNotExist) {
			continue
		}
		if openErr != nil {
			report.Failed++
			report.Errors = append(report.Errors, openErr.Error())
			continue
		}
		lock, acquired, lockErr := acquireExistingTaskTempLock(subRoot, envRootLockFile)
		_ = subRoot.Close()
		if errors.Is(lockErr, fs.ErrNotExist) {
			// Either unpublished claim or already removed concurrently by owner.
			if _, statErr := baseRoot.Lstat(name); statErr == nil {
				if _, claimErr := os.Lstat(filepath.Join(dir, taskTempClaimFile)); claimErr == nil {
					report.ActiveSkipped++
				}
			}
			continue
		}
		if lockErr != nil || !acquired {
			report.ActiveSkipped++
			continue
		}

		claimedName := taskTempClaimingPrefix + randomTaskTempSuffix()
		claimedDir := filepath.Join(base, claimedName)
		var renameErr error
		if runtime.GOOS != "windows" {
			// Atomically detach while holding the OS flock so no concurrent
			// remover can double-count or race against our deletion.
			renameErr = baseRoot.Rename(name, claimedName)
			privatefs.ReleaseLock(lock)
		} else {
			// Windows cannot rename/delete a directory while an open handle exists inside it.
			privatefs.ReleaseLock(lock)
			renameErr = baseRoot.Rename(name, claimedName)
		}
		if errors.Is(renameErr, fs.ErrNotExist) {
			// Original operation already removed dir before we claimed it.
			continue
		}
		if renameErr != nil {
			report.Failed++
			report.Errors = append(report.Errors, renameErr.Error())
			if logger != nil {
				logger.Warn("operation temp claim failed", "error", renameErr)
			}
			continue
		}

		removedDir, freed, rmErr := removeTaskTempDirCounted(claimedDir)
		report.FreedBytes += freed
		if rmErr != nil {
			report.Failed++
			report.Errors = append(report.Errors, rmErr.Error())
			if logger != nil {
				logger.Warn("operation temp removal failed", "error", rmErr)
			}
			continue
		}
		if removedDir {
			report.Removed++
		}
	}
	return report, nil
}
