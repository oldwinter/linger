//go:build unix

package storagemanager

import (
	"io/fs"
	"os"
	"syscall"
)

const dropNlinkSupported = true

func openRootRegularNoBlock(root *os.Root, name string) (*os.File, error) {
	return root.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
}

func dropFileNlink(_ *os.Root, _ string, info fs.FileInfo) (uint64, bool) {
	if info == nil {
		return 0, false
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st == nil {
		return 0, false
	}
	return statNlinkUint64(st.Nlink), true
}

func statNlinkUint64[T ~int16 | ~uint16 | ~uint32 | ~uint64](n T) uint64 {
	return uint64(n)
}

func dropOpenedFileNlink(_ *os.File, info fs.FileInfo) (uint64, bool) {
	return dropFileNlink(nil, "", info)
}
