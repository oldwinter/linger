//go:build !windows

package opscanvas

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// withExclusiveFileLock serializes cross-process read-modify-write operations
// on sidecar files using an advisory POSIX flock on a sibling 0600 .lock file.
func withExclusiveFileLock(targetPath string, fn func() error) error {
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

	for {
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX)
		if errors.Is(err, syscall.EINTR) {
			continue
		}
		if err != nil {
			return fmt.Errorf("acquire ops canvas flock: %w", err)
		}
		break
	}
	defer func() {
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	}()

	return fn()
}
