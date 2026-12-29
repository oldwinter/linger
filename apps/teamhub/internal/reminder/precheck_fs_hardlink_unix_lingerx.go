//go:build !windows

package reminder

import (
	"errors"
	"os"
	"syscall"
)

func precheckStatNlinkUint64[T ~int16 | ~uint16 | ~int32 | ~uint32 | ~int64 | ~uint64](n T) uint64 {
	if n < 0 {
		return 0
	}
	return uint64(n)
}

func precheckFileLinkCount(_ string, info os.FileInfo) (uint64, error) {
	if info == nil {
		return 0, errors.New("missing file info")
	}
	if info.IsDir() {
		return 1, nil
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st == nil {
		return 0, errors.New("missing unix stat metadata")
	}
	return precheckStatNlinkUint64(st.Nlink), nil
}

func isPrecheckReparsePoint(_ string, info os.FileInfo) bool {
	return info == nil || info.Mode()&os.ModeSymlink != 0
}
