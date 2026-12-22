//go:build !windows

package localmodels

import (
	"errors"
	"fmt"
	"os"
	"strconv"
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

func fileIdentityOf(info os.FileInfo) (dev, ino uint64) {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, 0
	}
	dev, _ = strconv.ParseUint(fmt.Sprint(stat.Dev), 10, 64)
	ino, _ = strconv.ParseUint(fmt.Sprint(stat.Ino), 10, 64)
	return dev, ino
}
