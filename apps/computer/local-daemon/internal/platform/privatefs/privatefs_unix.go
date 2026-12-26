//go:build !windows

package privatefs

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"os/user"
	"strconv"
	"syscall"
)

var errUnsafePathPermissions = errors.New("path permissions are unsafe")

func safe(file *os.File, kind string, ownerOnly bool) error {
	info, err := file.Stat()
	if err != nil {
		return err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || uint64(stat.Uid) != uint64(os.Getuid()) {
		return errors.New("path is not owned by the current user")
	}
	if kind == "directory" {
		if !info.IsDir() {
			return errors.New("path is not a directory")
		}
	} else if !info.Mode().IsRegular() {
		return errors.New("path is not a single regular file")
	} else if stat.Nlink == 0 {
		return fs.ErrNotExist
	} else if stat.Nlink != 1 {
		return errors.New("path is not a single regular file")
	}
	mask := os.FileMode(0o022)
	if ownerOnly {
		mask = 0o077
	}
	if info.Mode().Perm()&mask != 0 {
		return errUnsafePathPermissions
	}
	return nil
}

// isTightenableUPGDir reports whether an existing directory that failed the
// 0o022 permission check is a plain self-owned Linux User Private Group (UPG)
// directory whose solely unsafe bit is group-write (such as 0775 or 0770
// created under default Linux umask 0002).
//
// Threat model invariants:
//   - Symlinks are rejected earlier via O_NOFOLLOW.
//   - World-writable directories (mode & 0o002 != 0, e.g. 0777 or 0757) are
//     always rejected fail-closed without modification.
//   - Special-bit directories (setuid, setgid team directories like 2775, or
//     sticky shared roots like 1777) are always rejected without modification.
//   - Directories owned by another UID or assigned to a non-UPG group (such as
//     macOS staff, Linux users, docker, or sudo) are always rejected without
//     modification.
func isTightenableUPGDir(
	mode fs.FileMode,
	dirUID, dirGID, currentUID, currentGID uint32,
	isUPG func(uid, gid uint32) bool,
) bool {
	if !mode.IsDir() {
		return false
	}
	if mode&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 {
		return false
	}
	if dirUID != currentUID {
		return false
	}
	perm := mode.Perm()
	if perm&0o002 != 0 || perm&0o020 == 0 {
		return false
	}
	if dirGID != currentGID {
		return false
	}
	return isUPG(dirUID, dirGID)
}

func isUserPrivateGroup(uid, gid uint32) bool {
	u, uErr := user.LookupId(strconv.FormatUint(uint64(uid), 10))
	g, gErr := user.LookupGroupId(strconv.FormatUint(uint64(gid), 10))
	if uErr == nil && gErr == nil {
		return u.Username != "" && g.Name == u.Username
	}
	// Minimal containers without /etc/passwd or /etc/group follow the Linux UPG
	// convention where a user's private primary group shares the same numeric ID.
	return gid == uid
}

func isCurrentUserHomeDir(dirInfo os.FileInfo) bool {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return false
	}
	homeInfo, err := os.Stat(home)
	if err != nil {
		return false
	}
	return os.SameFile(dirInfo, homeInfo)
}

// ensureParentDir validates an existing parent directory for WriteFileContext,
// creates it with 0700 via EnsureDir if absent, and preserves already-safe
// permissions (such as 0755). When a self-owned Linux UPG directory was created
// under umask 0002 (0775 / 0770), it tightens permissions in place on the
// O_NOFOLLOW handle (0700 for private state dirs, or stripping only 0o020 if
// the target is the user's HOME directory) and re-validates fail-closed.
func ensureParentDir(parent string) error {
	file, err := os.OpenFile(parent, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return EnsureDir(parent)
		}
		return err
	}
	defer file.Close()

	if err := safe(file, "directory", false); err == nil {
		return nil
	} else if !errors.Is(err, errUnsafePathPermissions) {
		return err
	}

	info, err := file.Stat()
	if err != nil {
		return err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !isTightenableUPGDir(info.Mode(), stat.Uid, stat.Gid, uint32(os.Getuid()), uint32(os.Getgid()), isUserPrivateGroup) {
		return errUnsafePathPermissions
	}
	targetMode := os.FileMode(0o700)
	ownerOnlyCheck := true
	if isCurrentUserHomeDir(info) {
		targetMode = info.Mode().Perm() &^ 0o020
		ownerOnlyCheck = false
	}
	if err := file.Chmod(targetMode); err != nil {
		return err
	}
	return safe(file, "directory", ownerOnlyCheck)
}
func CheckPath(path, kind string, ownerOnly bool) error {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer file.Close()
	return safe(file, kind, ownerOnly)
}

// CheckFile validates the identity and permissions of an already opened object.
func CheckFile(file *os.File, kind string, ownerOnly bool) error {
	return safe(file, kind, ownerOnly)
}
func OpenRead(path string, ownerOnly bool) (*os.File, error) {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	if err := safe(file, "file", ownerOnly); err != nil {
		_ = file.Close()
		return nil, err
	}
	return file, nil
}
func EnsureDir(path string) error {
	if err := os.MkdirAll(path, 0o700); err != nil {
		return err
	}
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.IsDir() || uint64(stat.Uid) != uint64(os.Getuid()) {
		return errors.New("private directory is unsafe")
	}
	if err := file.Chmod(0o700); err != nil {
		return err
	}
	return safe(file, "directory", true)
}

// ProtectFile tightens an existing regular file owned by the current user to
// owner-only permissions (0o600). Symlinks, directories, hard-linked files,
// and files owned by another user are refused without modification.
func ProtectFile(path string) error {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || uint64(stat.Uid) != uint64(os.Getuid()) {
		return errors.New("path is not owned by the current user")
	}
	if !info.Mode().IsRegular() {
		return errors.New("path is not a single regular file")
	}
	if stat.Nlink == 0 {
		return fs.ErrNotExist
	}
	if stat.Nlink != 1 {
		return errors.New("path is not a single regular file")
	}
	if info.Mode().Perm()&0o077 == 0 {
		return nil
	}
	if err := file.Chmod(0o600); err != nil {
		return err
	}
	return safe(file, "file", true)
}
func openWrite(path string, exclusive bool) (*os.File, error) {
	flags := os.O_WRONLY | os.O_CREATE | syscall.O_NOFOLLOW | syscall.O_NONBLOCK
	if exclusive {
		flags |= os.O_EXCL
	} else {
		flags |= os.O_APPEND
	}
	file, err := os.OpenFile(path, flags, 0o600)
	if err != nil {
		return nil, err
	}
	if err := safe(file, "file", true); err != nil {
		_ = file.Close()
		return nil, err
	}
	return file, nil
}
func OpenLog(path string) (*os.File, error) { return openWrite(path, false) }

// ReplaceFile atomically moves source onto destination.
func ReplaceFile(source, destination string) error {
	return ReplaceFileContext(context.Background(), source, destination)
}

// ReplaceFileContext checks ctx immediately before atomically replacing destination.
func ReplaceFileContext(ctx context.Context, source, destination string) error {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return err
		}
	}
	return os.Rename(source, destination)
}
