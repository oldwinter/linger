//go:build windows

package winupdate

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/windows"
)

// removeTreeNoReparse deletes a file or directory tree without descending into
// Windows junctions or symbolic links (reparse points are unlinked directly via
// os.Remove instead of traversing their targets).
func removeTreeNoReparse(target string) error {
	info, err := statNoReparse(target)
	if err != nil {
		if isNotExist(err) {
			return nil
		}
		return err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 ||
		info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
		err := os.Remove(target)
		if isNotExist(err) {
			return nil
		}
		return err
	}
	entries, err := os.ReadDir(target)
	if err != nil {
		if isNotExist(err) {
			return nil
		}
		return err
	}
	var firstErr error
	for _, entry := range entries {
		if rmErr := removeTreeNoReparse(filepath.Join(target, entry.Name())); rmErr != nil && firstErr == nil {
			firstErr = rmErr
		}
	}
	if rmErr := os.Remove(target); rmErr != nil && !isNotExist(rmErr) && firstErr == nil {
		firstErr = rmErr
	}
	return firstErr
}

func cleanupWrapperDir(
	ctx context.Context,
	wrapperDir string,
	timeout, interval time.Duration,
	logger *applyLogger,
) {
	if err := verifyDirNoReparse(wrapperDir); err != nil {
		if !isNotExist(err) {
			logger.printf("cleanup wrapper %s skipped: %v", wrapperDir, err)
		}
		return
	}
	archivePath := filepath.Join(wrapperDir, RetainedArchiveFileName)
	info, err := statNoReparse(archivePath)
	if err == nil {
		if info.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DIRECTORY) != 0 {
			logger.printf("cleanup retained archive %s skipped: refusing non-regular or reparse entry", archivePath)
			return
		}
		if rmErr := removeWithRetry(ctx, archivePath, timeout, interval, false); rmErr != nil {
			logger.printf("cleanup retained archive %s skipped: %v", archivePath, rmErr)
		}
	} else if !isNotExist(err) {
		logger.printf("cleanup retained archive %s skipped: %v", archivePath, err)
	}
	if err := removeWithRetry(ctx, wrapperDir, timeout, interval, true); err != nil {
		logger.printf("cleanup wrapper %s skipped: %v", wrapperDir, err)
	}
}

func removeWithRetry(ctx context.Context, target string, timeout, interval time.Duration, retryDirNotEmpty bool) error {
	if interval <= 0 {
		interval = 50 * time.Millisecond
	}
	deadline := time.Now().Add(timeout)
	for {
		err := os.Remove(target)
		if err == nil || isNotExist(err) {
			return nil
		}
		retryable := isTransientStagedReadLockError(err) || (retryDirNotEmpty && errors.Is(err, windows.ERROR_DIR_NOT_EMPTY))
		if !retryable {
			return err
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return err
		}
		if ctxErr := ctx.Err(); ctxErr != nil {
			return err
		}
		wait := interval
		if wait > remaining {
			wait = remaining
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return err
		case <-timer.C:
		}
	}
}
