//go:build windows

package localmodels

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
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
