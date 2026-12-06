//go:build unix

package herdrcore

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// validateUnixSocket verifies that socketPath refers directly to a Unix domain
// socket owned by the current effective user and not group/world-writable
// inside a 0700-or-stricter parent directory owned by the current effective
// user, with neither path being a symlink.
//
// Unix bind(2) inherits the process umask (commonly 022 -> 0755 on macOS, as
// created by real hc binaries). Enforcing a strict 0700 owner-only parent
// directory prevents other users from traversing to the socket while also
// rejecting group/world-writable socket permissions (0666, 0660, 0777, etc.);
// Client.dial additionally verifies the peer UID via LOCAL_PEERCRED/SO_PEERCRED.
func validateUnixSocket(socketPath string) error {
	dirPath := filepath.Dir(socketPath)
	dirInfo, err := os.Lstat(dirPath)
	if err != nil {
		return err
	}
	if dirInfo.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("herdr-core socket directory %q must not be a symlink", dirPath)
	}
	if !dirInfo.IsDir() {
		return fmt.Errorf("herdr-core socket parent %q is not a directory", dirPath)
	}
	if dirInfo.Mode().Perm()&0o077 != 0 {
		return fmt.Errorf("herdr-core socket directory %q permissions %04o must not allow group or other access", dirPath, dirInfo.Mode().Perm())
	}
	if stat, ok := dirInfo.Sys().(*syscall.Stat_t); ok {
		if int(stat.Uid) != os.Geteuid() {
			return fmt.Errorf("herdr-core socket directory %q is not owned by the current user", dirPath)
		}
	}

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
	if info.Mode().Perm()&0o022 != 0 {
		return fmt.Errorf("herdr-core socket %q permissions %04o must not allow group or other write access", socketPath, info.Mode().Perm())
	}
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		if int(stat.Uid) != os.Geteuid() {
			return fmt.Errorf("herdr-core socket %q is not owned by the current user", socketPath)
		}
	}
	return nil
}
