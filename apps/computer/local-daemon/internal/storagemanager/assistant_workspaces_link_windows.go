//go:build windows

package storagemanager

import (
	"errors"
	"syscall"
)

const (
	winErrInvalidFunction syscall.Errno = 1
	winErrNotSupported    syscall.Errno = 50
	winErrTooManyLinks    syscall.Errno = 1142
)

func isHardlinkUnsupported(err error) bool {
	if err == nil {
		return false
	}
	return errors.Is(err, errors.ErrUnsupported) ||
		errors.Is(err, syscall.EXDEV) ||
		errors.Is(err, winErrInvalidFunction) ||
		errors.Is(err, winErrNotSupported) ||
		errors.Is(err, winErrTooManyLinks)
}
