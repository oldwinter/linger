//go:build !windows

package opscanvas

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

const fileLockPollInterval = 5 * time.Millisecond

// withExclusiveFileLock serializes cross-process read-modify-write operations
// on sidecar files using an advisory POSIX flock on a sibling 0600 .lock file.
func withExclusiveFileLock(targetPath string, fn func() error) error {
	return withExclusiveFileLockCtx(context.Background(), targetPath, fn)
}

// withExclusiveFileLockCtx serializes cross-process read-modify-write
// operations on sidecar files using non-blocking advisory POSIX flock retries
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
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
				return ctxErr
			}
			break
		}
		if errors.Is(err, syscall.EINTR) {
			continue
		}
		if !errors.Is(err, syscall.EWOULDBLOCK) && !errors.Is(err, syscall.EAGAIN) {
			return fmt.Errorf("acquire ops canvas flock: %w", err)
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
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	}()

	if err := ctx.Err(); err != nil {
		return err
	}
	return fn()
}
