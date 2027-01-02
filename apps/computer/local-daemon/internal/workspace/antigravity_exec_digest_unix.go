//go:build !windows

package workspace

import (
	"errors"
	"os"
	"syscall"
)

// openNonBlockingRegularExecutable opens path without blocking on FIFOs or
// special devices (and without following a leaf symlink when noFollow is true)
// and verifies via fstat on the exact opened descriptor that the target is a
// regular file before returning.
func openNonBlockingRegularExecutable(path string, noFollow bool) (*os.File, os.FileInfo, error) {
	flags := os.O_RDONLY | syscall.O_NONBLOCK | syscall.O_CLOEXEC
	if noFollow {
		flags |= syscall.O_NOFOLLOW
	}
	file, err := os.OpenFile(path, flags, 0)
	if err != nil {
		if noFollow && (errors.Is(err, syscall.ELOOP) || errors.Is(err, syscall.EMLINK)) {
			return nil, nil, ErrNotRegularExecutable
		}
		if errors.Is(err, syscall.ENXIO) || errors.Is(err, syscall.EOPNOTSUPP) {
			return nil, nil, ErrNotRegularExecutable
		}
		return nil, nil, err
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, nil, err
	}
	if !info.Mode().IsRegular() {
		_ = file.Close()
		return nil, nil, ErrNotRegularExecutable
	}
	return file, info, nil
}
