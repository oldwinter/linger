//go:build darwin || freebsd || dragonfly

package herdrcore

import (
	"fmt"
	"net"
	"os"

	"golang.org/x/sys/unix"
)

// verifyUnixPeerUID checks the connected Unix socket peer's effective UID via
// LOCAL_PEERCRED and rejects connections not owned by the current effective user.
func verifyUnixPeerUID(conn net.Conn) error {
	unixConn, ok := conn.(*net.UnixConn)
	if !ok {
		return nil
	}
	rawConn, err := unixConn.SyscallConn()
	if err != nil {
		return fmt.Errorf("inspect herdr-core Unix socket peer: %w", err)
	}
	var cred *unix.Xucred
	var sockErr error
	if err := rawConn.Control(func(fd uintptr) {
		cred, sockErr = unix.GetsockoptXucred(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
	}); err != nil {
		return fmt.Errorf("query herdr-core Unix socket peer credentials: %w", err)
	}
	if sockErr != nil {
		return fmt.Errorf("read herdr-core LOCAL_PEERCRED: %w", sockErr)
	}
	if cred == nil || int(cred.Uid) != os.Geteuid() {
		return fmt.Errorf("herdr-core socket peer UID does not match current user")
	}
	return nil
}
