//go:build !windows

package storagemanager

import (
	"errors"
	"syscall"
)

func isHardlinkUnsupported(err error) bool {
	if err == nil {
		return false
	}
	return errors.Is(err, errors.ErrUnsupported) ||
		errors.Is(err, syscall.ENOTSUP) ||
		errors.Is(err, syscall.EOPNOTSUPP) ||
		errors.Is(err, syscall.ENOSYS) ||
		errors.Is(err, syscall.EXDEV) ||
		errors.Is(err, syscall.EMLINK)
}
