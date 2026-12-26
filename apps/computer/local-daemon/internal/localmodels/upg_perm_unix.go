//go:build !windows

package localmodels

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
	"syscall"
)

type writePermPolicy struct {
	goos       string
	currentUID uint32
	currentGID uint32
	isUPG      func(uid, gid uint32) bool
}

func defaultWritePermPolicy() writePermPolicy {
	return writePermPolicy{
		goos:       runtime.GOOS,
		currentUID: uint32(os.Getuid()),
		currentGID: uint32(os.Getgid()),
		isUPG:      isLinuxUserPrivateGroup,
	}
}

func ownedByPolicyUser(info os.FileInfo, policy writePermPolicy) bool {
	if info == nil {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && stat.Uid == policy.currentUID
}

// hasSafeWritePermissions reports whether info has safe POSIX write permissions
// for the policy user. World-writable entries are always rejected. Group-write
// (0o020) is permitted only on Linux for a plain (non-symlink, no
// setuid/setgid/sticky) entry owned by the policy user and assigned to a
// verified single-user User Private Group (UPG).
func hasSafeWritePermissions(info os.FileInfo, policy writePermPolicy) bool {
	if info == nil {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return false
	}
	return hasSafeWriteMode(
		policy.goos,
		info.Mode(),
		stat.Uid,
		stat.Gid,
		policy.currentUID,
		policy.currentGID,
		policy.isUPG,
	)
}

func hasSafeWriteMode(
	goos string,
	mode fs.FileMode,
	entryUID, entryGID, currentUID, currentGID uint32,
	isUPG func(uid, gid uint32) bool,
) bool {
	if mode&os.ModeSymlink != 0 {
		return false
	}
	if entryUID != currentUID {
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
	if entryGID != currentGID {
		return false
	}
	if isUPG == nil {
		return false
	}
	return isUPG(entryUID, entryGID)
}

// isPrimaryGroupNamedForUser reports whether (uid, gid) names a User Private
// Group: the group name matches the username when NSS lookup succeeds, or
// gid == uid when group lookup is unavailable in minimal containers.
func isPrimaryGroupNamedForUser(uid, gid uint32) (string, bool) {
	u, uErr := user.LookupId(strconv.FormatUint(uint64(uid), 10))
	g, gErr := user.LookupGroupId(strconv.FormatUint(uint64(gid), 10))
	if uErr == nil && gErr == nil {
		return u.Username, u.Username != "" && g.Name == u.Username
	}
	if uErr == nil && gErr != nil {
		return u.Username, u.Username != "" && gid == uid
	}
	if uErr != nil && gErr != nil {
		return "", gid == uid
	}
	return "", false
}

// isLinuxUserPrivateGroup verifies that (uid, gid) is a strict single-user
// Linux User Private Group with zero other accounts in /etc/group or
// /etc/passwd.
func isLinuxUserPrivateGroup(uid, gid uint32) bool {
	username, ok := isPrimaryGroupNamedForUser(uid, gid)
	if !ok {
		return false
	}
	if groupHasOtherMembersInFile("/etc/group", gid, username) {
		return false
	}
	if passwdHasOtherPrimaryGIDInFile("/etc/passwd", uid, gid, username) {
		return false
	}
	return true
}

func groupHasOtherMembersInFile(path string, gid uint32, username string) bool {
	file, err := os.Open(path)
	if err != nil {
		return !errors.Is(err, fs.ErrNotExist)
	}
	defer file.Close()
	return groupHasOtherMembers(file, gid, username)
}

func groupHasOtherMembers(r io.Reader, gid uint32, username string) bool {
	targetGID := strconv.FormatUint(uint64(gid), 10)
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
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
		for member := range strings.SplitSeq(fields[3], ",") {
			m := strings.TrimSpace(member)
			if m != "" && (username == "" || m != username) {
				return true
			}
		}
	}
	return scanner.Err() != nil
}

func passwdHasOtherPrimaryGIDInFile(path string, uid, gid uint32, username string) bool {
	file, err := os.Open(path)
	if err != nil {
		return !errors.Is(err, fs.ErrNotExist)
	}
	defer file.Close()
	return passwdHasOtherPrimaryGID(file, uid, gid, username)
}

func passwdHasOtherPrimaryGID(r io.Reader, uid, gid uint32, username string) bool {
	targetUID := strconv.FormatUint(uint64(uid), 10)
	targetGID := strconv.FormatUint(uint64(gid), 10)
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Split(line, ":")
		if len(fields) < 4 || fields[3] != targetGID {
			continue
		}
		if username != "" {
			if fields[0] != username {
				return true
			}
		} else if fields[2] != targetUID {
			return true
		}
	}
	return scanner.Err() != nil
}
