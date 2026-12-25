//go:build !windows

package transcript

import (
	"os"
	"syscall"
)

// openNoFollowNonBlock opens path read-only with O_NOFOLLOW | O_NONBLOCK so a
// swapped symlink or FIFO fails immediately without blocking.
func openNoFollowNonBlock(path string) (*os.File, error) {
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(fd), path), nil
}

func fileInode(info os.FileInfo) uint64 {
	if st, ok := info.Sys().(*syscall.Stat_t); ok && st != nil {
		return st.Ino
	}
	return 0
}
