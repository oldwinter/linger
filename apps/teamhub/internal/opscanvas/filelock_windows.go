//go:build windows

package opscanvas

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/windows"
)

const fileLockPollInterval = 5 * time.Millisecond

// withExclusiveFileLock serializes cross-process read-modify-write operations
// on sidecar files using Windows LockFileEx on a sibling .lock file.
func withExclusiveFileLock(targetPath string, fn func() error) error {
	return withExclusiveFileLockCtx(context.Background(), targetPath, fn)
}

// withExclusiveFileLockCtx serializes cross-process read-modify-write
// operations on sidecar files using non-blocking Windows LockFileEx retries
// that honor ctx cancellation and deadlines before and immediately after lock
// acquisition.
func withExclusiveFileLockCtx(ctx context.Context, targetPath string, fn func() error) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create ops canvas lock dir: %w", err)
	}
	lockPath := targetPath + ".lock"
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return fmt.Errorf("open ops canvas lock file: %w", err)
	}
	defer func() {
		_ = f.Close()
	}()

	handle := windows.Handle(f.Fd())
	var timer *time.Timer
	defer func() {
		if timer != nil {
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
		}
	}()

	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		var overlapped windows.Overlapped
		err = windows.LockFileEx(handle, windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &overlapped)
		if err == nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				var unlockOverlapped windows.Overlapped
				_ = windows.UnlockFileEx(handle, 0, 1, 0, &unlockOverlapped)
				return ctxErr
			}
			break
		}
		if !errors.Is(err, windows.ERROR_LOCK_VIOLATION) {
			return fmt.Errorf("acquire ops canvas LockFileEx: %w", err)
		}
		if timer == nil {
			timer = time.NewTimer(fileLockPollInterval)
		} else {
			timer.Reset(fileLockPollInterval)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-timer.C:
		}
	}
	defer func() {
		var unlockOverlapped windows.Overlapped
		_ = windows.UnlockFileEx(handle, 0, 1, 0, &unlockOverlapped)
	}()

	if err := ctx.Err(); err != nil {
		return err
	}
	return fn()
}
