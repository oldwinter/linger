//go:build !windows

package localmodels

import (
	"os"
	"path/filepath"
	"syscall"
)

// deviceOf returns the filesystem device of path, walking up to the nearest
// existing ancestor when path does not exist yet (e.g. a Trash directory
// that has not been created).
func deviceOf(path string) (uint64, error) {
	current := filepath.Clean(path)
	for {
		info, err := os.Stat(current)
		if err == nil {
			stat, ok := info.Sys().(*syscall.Stat_t)
			if !ok {
				return 0, os.ErrInvalid
			}
			return uint64(stat.Dev), nil
		}
		if !os.IsNotExist(err) {
			return 0, err
		}
		parent := filepath.Dir(current)
		if parent == current {
			return 0, err
		}
		current = parent
	}
}

// diskFreeBytesForDir returns free bytes on the volume holding dir.
func diskFreeBytesForDir(dir string) (uint64, error) {
	var stat syscall.Statfs_t
	if err := syscall.Statfs(dir, &stat); err != nil {
		return 0, err
	}
	return stat.Bavail * uint64(stat.Bsize), nil
}
