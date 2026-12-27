//go:build unix

package herdrcore

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

// validateUnixSocket verifies that socketPath refers directly to a Unix domain
// socket owned by the current effective user and not group/world-writable
// inside a 0700-or-stricter parent directory owned by the current effective
// user, with neither path being a symlink.
//
// Unix bind(2) inherits the process umask (commonly 022 -> 0755 on macOS, or
// 002 -> 0775 under Linux User Private Groups). Enforcing a strict 0700
// owner-only parent directory prevents other users from traversing to the
// socket while rejecting world-writable sockets (0666, 0777, etc.) and
// shared-group writable sockets, permitting group-write (0o020) only for a
// verified single-user Linux UPG. Client.dial additionally verifies the peer
// UID via LOCAL_PEERCRED/SO_PEERCRED.
func validateUnixSocket(socketPath string) error {
	return validateUnixSocketWithUPG(socketPath, privatefs.IsLinuxUserPrivateGroup)
}

func validateUnixSocketWithUPG(socketPath string, isUPG func(uid, gid uint32) bool) error {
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
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		euid := os.Geteuid()
		if int(stat.Uid) != euid {
			return fmt.Errorf("herdr-core socket %q is not owned by the current user", socketPath)
		}
		if !privatefs.IsPrivateWriteMode(info.Mode(), stat.Uid, stat.Gid, uint32(euid), uint32(os.Getegid()), isUPG) {
			return fmt.Errorf("herdr-core socket %q permissions %04o must not allow group or other write access", socketPath, info.Mode().Perm())
		}
	} else if info.Mode().Perm()&0o022 != 0 {
		return fmt.Errorf("herdr-core socket %q permissions %04o must not allow group or other write access", socketPath, info.Mode().Perm())
	}
	return nil
}
