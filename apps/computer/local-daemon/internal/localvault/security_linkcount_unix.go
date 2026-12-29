//go:build !windows

package localvault

import (
	"os"
	"syscall"
)

// openedFileSingleLink reports whether an opened regular file has exactly one
// hard link (Nlink == 1), failing closed on missing metadata or errors.
func openedFileSingleLink(f *os.File, info os.FileInfo) bool {
	if info == nil && f != nil {
		var err error
		info, err = f.Stat()
		if err != nil {
			return false
		}
	}
	if info == nil {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && stat.Nlink == 1
}
