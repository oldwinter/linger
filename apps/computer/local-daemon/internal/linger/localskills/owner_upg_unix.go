//go:build !windows

package localskills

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

// isSafeSkillStatMode verifies that a Local Skill directory or file cannot be
// written by another local user. World-writable modes (0o002) and special-bit
// modes (setuid/setgid/sticky) are always rejected. Group-write (0o020, such as
// 0775 dirs and 0664 files created under Linux default UPG umask 0002) is
// allowed only when the entry belongs to the current user's verified
// single-member Linux User Private Group.
func isSafeSkillStatMode(
	mode fs.FileMode,
	fileUID, fileGID, currentUID, currentGID uint32,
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
	if fileUID != currentUID || fileGID != currentGID || isUPG == nil {
		return false
	}
	return isUPG(fileUID, fileGID)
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
		if skillGroupHasOtherMembersInFile("/etc/group", gid, u.Username) {
			return false
		}
		if skillPasswdHasOtherPrimaryGIDInFile("/etc/passwd", gid, u.Username) {
			return false
		}
		return true
	}
	// Minimal container without /etc/passwd and /etc/group NSS databases.
	return gid == uid
}

func skillGroupHasOtherMembersInFile(path string, gid uint32, username string) bool {
	file, err := os.Open(path)
	if err != nil {
		return !errors.Is(err, os.ErrNotExist)
	}
	defer file.Close()
	return skillGroupHasOtherMembers(file, gid, username)
}

func skillGroupHasOtherMembers(r io.Reader, gid uint32, username string) bool {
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

func skillPasswdHasOtherPrimaryGIDInFile(path string, gid uint32, username string) bool {
	file, err := os.Open(path)
	if err != nil {
		return !errors.Is(err, os.ErrNotExist)
	}
	defer file.Close()
	return skillPasswdHasOtherPrimaryGID(file, gid, username)
}

func skillPasswdHasOtherPrimaryGID(r io.Reader, gid uint32, username string) bool {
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
