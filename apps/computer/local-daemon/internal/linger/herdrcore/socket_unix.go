//go:build unix

package herdrcore

import (
	"fmt"
	"os"
	"syscall"
)

// validateUnixSocket verifies that socketPath refers directly to a Unix domain
// socket owned by the current effective user and is neither a symlink nor
// world-writable.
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
	if info.Mode().Perm()&0o002 != 0 {
		return fmt.Errorf("herdr-core socket %q must not be world-writable", socketPath)
	}
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		if int(stat.Uid) != os.Geteuid() {
			return fmt.Errorf("herdr-core socket %q is not owned by the current user", socketPath)
		}
	}
	return nil
}
