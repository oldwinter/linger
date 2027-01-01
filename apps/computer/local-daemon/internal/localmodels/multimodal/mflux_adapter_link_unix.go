//go:build !windows

package multimodal

import (
	"os"
	"syscall"
)

// multimodalOutputOpenFlags avoids blocking if a compromised subprocess
// replaces an expected regular output file with a FIFO inside tmpDir.
const multimodalOutputOpenFlags = os.O_RDONLY | syscall.O_NONBLOCK

func isOneLinkCount[T ~uint16 | ~uint32 | ~uint64 | ~int | ~int32 | ~int64](n T) bool {
	return n == 1
}

// isSingleLinkRegularFile verifies on the open descriptor that file is a
// non-symlink, single-link (nlink == 1) regular file. Fails closed on error.
func isSingleLinkRegularFile(file *os.File) bool {
	if file == nil {
		return false
	}
	info, err := file.Stat()
	if err != nil {
		return false
	}
	if !info.Mode().IsRegular() || info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat == nil {
		return false
	}
	return isOneLinkCount(stat.Nlink)
}
