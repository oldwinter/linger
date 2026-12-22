//go:build !windows

package localmodels

import (
	"errors"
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
