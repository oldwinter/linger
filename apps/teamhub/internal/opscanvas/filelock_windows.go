//go:build windows

package opscanvas

import (
	"fmt"
	"os"
	"path/filepath"

	"golang.org/x/sys/windows"
)

// withExclusiveFileLock serializes cross-process read-modify-write operations
// on sidecar files using Windows LockFileEx on a sibling .lock file.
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

	handle := windows.Handle(f.Fd())
	var overlapped windows.Overlapped
	if err := windows.LockFileEx(handle, windows.LOCKFILE_EXCLUSIVE_LOCK, 0, 1, 0, &overlapped); err != nil {
		return fmt.Errorf("acquire ops canvas LockFileEx: %w", err)
	}
	defer func() {
		var unlockOverlapped windows.Overlapped
		_ = windows.UnlockFileEx(handle, 0, 1, 0, &unlockOverlapped)
	}()

	return fn()
}
