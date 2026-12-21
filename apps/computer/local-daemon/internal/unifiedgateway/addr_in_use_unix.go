//go:build !windows

package unifiedgateway

import (
	"errors"
	"syscall"
)

func isAddrInUseError(err error) bool {
	return errors.Is(err, syscall.EADDRINUSE)
}

func isTransientAddrNotAvailError(err error) bool {
	return errors.Is(err, syscall.EADDRNOTAVAIL)
}
