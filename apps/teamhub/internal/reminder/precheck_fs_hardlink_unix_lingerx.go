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

func precheckVerifyRegularSingleLinkControlFile(target string, info os.FileInfo) bool {
	if info == nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return false
	}
	links, err := precheckFileLinkCount(target, info)
	if err != nil || links != 1 {
		return false
	}
	fd, openErr := syscall.Open(target, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if openErr != nil {
		return errors.Is(openErr, syscall.ENOENT)
	}
	defer func() { _ = syscall.Close(fd) }()

	var fst syscall.Stat_t
	if err := syscall.Fstat(fd, &fst); err != nil {
		return false
	}
	if fst.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return false
	}
	return precheckStatNlinkUint64(fst.Nlink) == 1
}
