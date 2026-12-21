//go:build windows

package unifiedgateway

import (
	"errors"
	"syscall"
)

// wsaeAddrInUse is Windows Sockets error WSAEADDRINUSE (10048).
const wsaeAddrInUse = syscall.Errno(10048)

func isAddrInUseError(err error) bool {
	return errors.Is(err, wsaeAddrInUse) || errors.Is(err, syscall.EADDRINUSE)
}
