//go:build !windows

package localmodels

import (
	"errors"
	"os"
	"syscall"
)

func sameFilesystemForRelocate(a, b string) bool {
	da, errA := deviceOf(a)
	db, errB := deviceOf(b)
	if errA != nil || errB != nil {
		return false
	}
	return da == db
}

func isCrossDeviceError(err error) bool {
	return errors.Is(err, syscall.EXDEV)
}

func removeTreeWithRetry(path string) error {
	err := os.RemoveAll(path)
	if err == nil {
		return nil
	}
	// One bounded retry for transient Windows-style file locks.
	return os.RemoveAll(path)
}
