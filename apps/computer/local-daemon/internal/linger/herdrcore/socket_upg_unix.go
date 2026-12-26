//go:build unix

package herdrcore

import (
	"bufio"
	"errors"
	"io"
	"io/fs"
	"os"
	"os/user"
	"runtime"
	"strconv"
	"strings"
)

// isSafeUnixSocketMode verifies that a Unix domain socket's permission bits do
// not allow other local users to write to it. World-writable sockets (0o002)
// and special-bit sockets (setuid/setgid/sticky) are always rejected. Group
// write (0o020, e.g. 0775 created by real bind(2) under Linux default UPG
// umask 0002) is permitted only when the socket belongs to the current user's
// verified single-member Linux User Private Group.
func isSafeUnixSocketMode(
	mode fs.FileMode,
	sockUID, sockGID, currentUID, currentGID uint32,
	isUPG func(uid, gid uint32) bool,
) bool {
	if mode&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 {
		return false
	}
	perm := mode.Perm()
	if perm&0o002 != 0 {
		return false
	}
	if perm&0o020 == 0 {
		return true
	}
	if sockUID != currentUID || sockGID != currentGID || isUPG == nil {
		return false
	}
	return isUPG(sockUID, sockGID)
}

func isLinuxUserPrivateGroup(uid, gid uint32) bool {
	if runtime.GOOS != "linux" {
		return false
	}
	u, uErr := user.LookupId(strconv.FormatUint(uint64(uid), 10))
	g, gErr := user.LookupGroupId(strconv.FormatUint(uint64(gid), 10))
	if uErr == nil && gErr == nil {
		if u.Username == "" || g.Name != u.Username {
			return false
		}
		if socketGroupHasOtherMembersInFile("/etc/group", gid, u.Username) {
			return false
		}
		if socketPasswdHasOtherPrimaryGIDInFile("/etc/passwd", gid, u.Username) {
			return false
		}
		return true
	}
	// Minimal container without /etc/passwd and /etc/group NSS databases.
	return gid == uid
}

func socketGroupHasOtherMembersInFile(path string, gid uint32, username string) bool {
	file, err := os.Open(path)
	if err != nil {
		return !errors.Is(err, os.ErrNotExist)
	}
	defer file.Close()
	return socketGroupHasOtherMembers(file, gid, username)
}

func socketGroupHasOtherMembers(r io.Reader, gid uint32, username string) bool {
	targetGID := strconv.FormatUint(uint64(gid), 10)
	scanner := bufio.NewScanner(r)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Split(line, ":")
		if len(fields) < 4 || fields[2] != targetGID {
			continue
		}
		if strings.TrimSpace(fields[3]) == "" {
			continue
		}
		for _, member := range strings.Split(fields[3], ",") {
			m := strings.TrimSpace(member)
			if m != "" && m != username {
				return true
			}
		}
	}
	return scanner.Err() != nil
}

func socketPasswdHasOtherPrimaryGIDInFile(path string, gid uint32, username string) bool {
	file, err := os.Open(path)
	if err != nil {
		return !errors.Is(err, os.ErrNotExist)
	}
	defer file.Close()
	return socketPasswdHasOtherPrimaryGID(file, gid, username)
}

func socketPasswdHasOtherPrimaryGID(r io.Reader, gid uint32, username string) bool {
	targetGID := strconv.FormatUint(uint64(gid), 10)
	scanner := bufio.NewScanner(r)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Split(line, ":")
		if len(fields) < 4 {
			continue
		}
		if fields[3] == targetGID && fields[0] != username {
			return true
		}
	}
	return scanner.Err() != nil
}
