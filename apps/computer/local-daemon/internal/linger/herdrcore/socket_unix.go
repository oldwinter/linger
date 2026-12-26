//go:build unix

package herdrcore

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"syscall"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

// validateUnixSocket verifies that socketPath refers directly to a Unix domain
// socket owned by the current effective user inside a 0700-or-stricter parent
// directory owned by the current effective user, with neither path being a
// symlink.
//
// Unix bind(2) inherits the process umask (commonly 0022 -> 0755 on macOS, or
// 0002 -> 0775 on Linux User Private Group hosts, as created by real hc
// binaries). Enforcing a strict 0700 owner-only parent directory prevents other
// users from traversing to the socket. On sockets themselves, world-writable
// bits (0o002) are always rejected, and group-writable bits (0o020) are
// rejected except on Linux when the socket has no special mode bits, belongs to
// the current effective primary GID, and privatefs.IsUserPrivateGroup confirms
// the group is an exclusive single-user UPG with no other members. Client.dial
// additionally verifies the peer UID via LOCAL_PEERCRED/SO_PEERCRED.
func validateUnixSocket(socketPath string) error {
	return validateUnixSocketWith(socketPath, runtime.GOOS, privatefs.IsUserPrivateGroup)
}

func validateUnixSocketWith(socketPath, goos string, isUPG func(uid, gid uint32) bool) error {
	euid := os.Geteuid()
	egid := os.Getegid()
	if euid < 0 || egid < 0 {
		return fmt.Errorf("herdr-core socket %q cannot verify current user identity", socketPath)
	}
	currentUID := uint32(euid)
	currentGID := uint32(egid)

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
	dirStat, ok := dirInfo.Sys().(*syscall.Stat_t)
	if !ok || dirStat.Uid != currentUID {
		return fmt.Errorf("herdr-core socket directory %q is not owned by the current user", dirPath)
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
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Uid != currentUID {
		return fmt.Errorf("herdr-core socket %q is not owned by the current user", socketPath)
	}
	if !isAllowedUnixSocketMode(goos, info.Mode(), stat.Uid, stat.Gid, currentUID, currentGID, isUPG) {
		return fmt.Errorf("herdr-core socket %q permissions %04o must not allow group or other write access", socketPath, info.Mode().Perm())
	}
	return nil
}

// isAllowedUnixSocketMode reports whether a Unix domain socket owned by
// currentUID has safe permissions. World-writable sockets (0o002) are always
// rejected. Non-group/world-writable sockets (0600, 0700, 0755, etc.) are
// always accepted. Group-writable-only sockets (such as 0775 from Linux
// bind(2) under default umask 0002) are accepted only on Linux when no special
// mode bits are set, the socket group matches currentGID, and isUPG confirms
// (sockUID, sockGID) is a single-user User Private Group.
func isAllowedUnixSocketMode(
	goos string,
	mode fs.FileMode,
	sockUID, sockGID, currentUID, currentGID uint32,
	isUPG func(uid, gid uint32) bool,
) bool {
	if mode&os.ModeSocket == 0 {
		return false
	}
	if sockUID != currentUID {
		return false
	}
	perm := mode.Perm()
	if perm&0o002 != 0 {
		return false
	}
	if perm&0o020 == 0 {
		return true
	}
	if goos != "linux" {
		return false
	}
	if mode&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 {
		return false
	}
	if sockGID != currentGID {
		return false
	}
	return isUPG != nil && isUPG(sockUID, sockGID)
}
