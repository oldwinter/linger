//go:build windows

package localmodels

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"
)

func sameFilesystemForRelocate(a, b string) bool {
	return strings.EqualFold(filepath.VolumeName(filepath.Clean(a)), filepath.VolumeName(filepath.Clean(b)))
}

func isCrossDeviceError(err error) bool {
	if errors.Is(err, syscall.EXDEV) {
		return true
	}
	text := err.Error()
	return strings.Contains(text, "not same device") || strings.Contains(text, "different device")
}

func fileIdentityOf(info os.FileInfo) (dev, ino uint64) {
	return 0, 0
}

// restoreIsolatedNoReplace atomically restores isolated to orig without
// MOVEFILE_REPLACE_EXISTING: when orig already exists the move fails and
// the isolated file stays intact at its own path.
func restoreIsolatedNoReplace(isolated, orig string) error {
	from, err := windows.UTF16PtrFromString(isolated)
	if err != nil {
		return err
	}
	to, err := windows.UTF16PtrFromString(orig)
	if err != nil {
		return err
	}
	return windows.MoveFileEx(from, to, 0)
}

// fileLinkCount is conservatively unknown on Windows here (no handle-based
// inspection), so callers never credit reclaimed bytes for it.
func fileLinkCount(info os.FileInfo) (uint32, bool) {
	return 0, false
}
