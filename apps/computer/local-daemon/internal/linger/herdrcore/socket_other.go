//go:build !unix

package herdrcore

import (
	"fmt"
	"net"
	"os"
)

func validateUnixSocket(socketPath string) error {
	info, err := os.Lstat(socketPath)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("herdr-core socket %q must not be a symlink", socketPath)
	}
	if info.Mode()&os.ModeSocket == 0 {
		return fmt.Errorf("herdr-core socket %q is not a Unix domain socket", socketPath)
	}
	return nil
}

func verifyUnixPeerUID(_ net.Conn) error {
	return nil
}
