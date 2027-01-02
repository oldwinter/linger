//go:build !windows

package reminder

import (
	"errors"
	"io"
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

func verifyExistingRegularSingleLinkFile(target string) error {
	fd, err := syscall.Open(target, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return err
	}
	defer func() { _ = syscall.Close(fd) }()

	var fst syscall.Stat_t
	if err := syscall.Fstat(fd, &fst); err != nil {
		return err
	}
	if fst.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return errors.New("not a regular file")
	}
	if precheckStatNlinkUint64(fst.Nlink) != 1 {
		return errors.New("hard-link file is forbidden")
	}
	return nil
}

func readBoundedRegularSingleLinkFile(target string, maxBytes int64) ([]byte, error) {
	return readBoundedRegularFileInternal(target, maxBytes, true)
}

func readBoundedRegularFile(target string, maxBytes int64) ([]byte, error) {
	return readBoundedRegularFileInternal(target, maxBytes, false)
}

func readBoundedRegularFileInternal(target string, maxBytes int64, requireSingleLink bool) ([]byte, error) {
	fd, err := syscall.Open(target, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	var fst syscall.Stat_t
	if err := syscall.Fstat(fd, &fst); err != nil {
		_ = syscall.Close(fd)
		return nil, err
	}
	if fst.Mode&syscall.S_IFMT != syscall.S_IFREG {
		_ = syscall.Close(fd)
		return nil, errors.New("not a regular file")
	}
	if requireSingleLink && precheckStatNlinkUint64(fst.Nlink) != 1 {
		_ = syscall.Close(fd)
		return nil, errors.New("hard-link file is forbidden")
	}
	if fst.Size < 0 || fst.Size > maxBytes {
		_ = syscall.Close(fd)
		return nil, errors.New("metadata file exceeds size limit")
	}
	f := os.NewFile(uintptr(fd), target)
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, errors.New("metadata file exceeds size limit")
	}
	return data, nil
}

func readRegularFilePrefix(target string, prefixLen int) ([]byte, error) {
	if prefixLen <= 0 {
		return nil, errors.New("invalid prefix length")
	}
	fd, err := syscall.Open(target, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	var fst syscall.Stat_t
	if err := syscall.Fstat(fd, &fst); err != nil {
		_ = syscall.Close(fd)
		return nil, err
	}
	if fst.Mode&syscall.S_IFMT != syscall.S_IFREG {
		_ = syscall.Close(fd)
		return nil, errors.New("not a regular file")
	}
	if fst.Size < int64(prefixLen) {
		_ = syscall.Close(fd)
		return nil, errors.New("metadata file shorter than required header")
	}
	f := os.NewFile(uintptr(fd), target)
	defer f.Close()
	buf := make([]byte, prefixLen)
	if _, err := io.ReadFull(f, buf); err != nil {
		return nil, err
	}
	return buf, nil
}
