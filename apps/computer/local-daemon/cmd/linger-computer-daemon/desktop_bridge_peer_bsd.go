//go:build darwin || freebsd || dragonfly

package main

import (
	"errors"
	"fmt"
	"net"
	"os"

	"golang.org/x/sys/unix"
)

// verifyDesktopPeerUID verifies that the Unix domain socket peer belongs to the
// current effective UID via LOCAL_PEERCRED.
func verifyDesktopPeerUID(conn net.Conn) error {
	unixConn, ok := conn.(*net.UnixConn)
	if !ok {
		return errors.New("desktop bridge connection is not a Unix domain socket")
	}
	rawConn, err := unixConn.SyscallConn()
	if err != nil {
		return fmt.Errorf("inspect desktop bridge peer: %w", err)
	}
	var cred *unix.Xucred
	var sockErr error
	if err := rawConn.Control(func(fd uintptr) {
		cred, sockErr = unix.GetsockoptXucred(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
	}); err != nil {
		return fmt.Errorf("query desktop bridge peer credentials: %w", err)
	}
	if sockErr != nil {
		return fmt.Errorf("read desktop bridge LOCAL_PEERCRED: %w", sockErr)
	}
	return validateDesktopPeerXucred(cred, os.Geteuid())
}

// desktopBridgeXucredVersion matches XUCRED_VERSION (0) from <sys/ucred.h> on
// Darwin, FreeBSD, and DragonFly BSD (golang.org/x/sys/unix does not export the
// constant).
const desktopBridgeXucredVersion uint32 = 0

func validateDesktopPeerXucred(cred *unix.Xucred, expectedEUID int) error {
	if cred == nil {
		return errors.New("desktop bridge peer credentials are missing")
	}
	if cred.Version != desktopBridgeXucredVersion {
		return fmt.Errorf("desktop bridge peer credential version %d does not match expected %d", cred.Version, desktopBridgeXucredVersion)
	}
	if expectedEUID < 0 || uint64(cred.Uid) != uint64(expectedEUID) {
		return errors.New("desktop bridge peer UID does not match current user")
	}
	return nil
}
