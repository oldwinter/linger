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

// restoreIsolatedNoReplace atomically restores isolated to orig without ever
// replacing an existing orig: it hard-links isolated at orig (failing with
// EEXIST when orig is taken) and then removes the isolated name.
func restoreIsolatedNoReplace(isolated, orig string) error {
	if err := os.Link(isolated, orig); err != nil {
		return err
	}
	return os.Remove(isolated)
}

// fileLinkCount returns the hard link count for info where the OS exposes
// it; ok is false when unknown (conservative: never credit reclamation).
func fileLinkCount(info os.FileInfo) (uint32, bool) {
	stat, okStat := info.Sys().(*syscall.Stat_t)
	if !okStat {
		return 0, false
	}
	n, err := strconv.ParseUint(fmt.Sprint(stat.Nlink), 10, 32)
	if err != nil {
		return 0, false
	}
	return uint32(n), true
}
