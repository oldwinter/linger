//go:build windows

package unifiedgateway

import (
	"errors"
	"syscall"
)

// wsaeAddrInUse is Windows Sockets error WSAEADDRINUSE (10048).
const wsaeAddrInUse = syscall.Errno(10048)

// wsaeAddrNotAvail is Windows Sockets error WSAEADDRNOTAVAIL (10049).
const wsaeAddrNotAvail = syscall.Errno(10049)

func isAddrInUseError(err error) bool {
	return errors.Is(err, wsaeAddrInUse) || errors.Is(err, syscall.EADDRINUSE)
}

func isTransientAddrNotAvailError(err error) bool {
	return errors.Is(err, wsaeAddrNotAvail) || errors.Is(err, syscall.EADDRNOTAVAIL)
}
