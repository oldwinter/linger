//go:build !windows

package privatefs

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// unlinkedOpenRetryDelays bounds retries when an O_NOFOLLOW open observes
// stat.Nlink == 0 on a live path during an in-flight atomic rename (on Linux
// ext4, drop_nlink runs before d_move updates the dentry cache). The first
// retry yields immediately so genuine deletions observe ENOENT without delay;
// subsequent progressive delays span typical filesystem rename latency.
var unlinkedOpenRetryDelays = []time.Duration{
	0,
	100 * time.Microsecond,
	200 * time.Microsecond,
	500 * time.Microsecond,
	1 * time.Millisecond,
	2 * time.Millisecond,
	4 * time.Millisecond,
	8 * time.Millisecond,
	10 * time.Millisecond,
	15 * time.Millisecond,
	20 * time.Millisecond,
	25 * time.Millisecond,
}

var (
	errUnsafePathPermissions = errors.New("path permissions are unsafe")
	errUnlinkedRegularFile   = errors.New("private file was unlinked during validation")
	errPrivateFileReplaced   = errors.New("private file was concurrently replaced")
)

func waitUnlinkedRetry(delay time.Duration, sleep func(time.Duration)) {
	if delay <= 0 {
		runtime.Gosched()
		return
	}
	if sleep != nil {
		sleep(delay)
		return
	}
	time.Sleep(delay)
}

func openNoFollowReadOnly(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
}

func safe(file *os.File, kind string, ownerOnly bool) error {
	_, err := safeStat(file, kind, ownerOnly)
	return err
}

func safeStat(file *os.File, kind string, ownerOnly bool) (os.FileInfo, error) {
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || uint64(stat.Uid) != uint64(os.Getuid()) {
		return nil, errors.New("path is not owned by the current user")
	}
	if kind == "directory" {
		if !info.IsDir() {
			return nil, errors.New("path is not a directory")
		}
	} else if !info.Mode().IsRegular() {
		return nil, errors.New("path is not a single regular file")
	} else if stat.Nlink == 0 {
		return nil, errUnlinkedRegularFile
	} else if stat.Nlink != 1 {
		return nil, errors.New("path is not a single regular file")
	}
	if info.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 {
		return nil, errUnsafePathPermissions
	}
	mask := os.FileMode(0o022)
	if ownerOnly {
		mask = 0o077
	}
	if info.Mode().Perm()&mask != 0 {
		return nil, errUnsafePathPermissions
	}
	return info, nil
}

// IsPrivateWriteMode rejects special bits and writes by other users. The
// caller verifies ownership separately. Group write is safe only for a
// verified Linux User Private Group matching the effective UID and GID.
func IsPrivateWriteMode(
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

// isPrimaryGroupNamedForUser reports whether (uid, gid) names a User Private
// Group (group name equals username when NSS lookup succeeds, or gid == uid in
// minimal containers without /etc/passwd and /etc/group).
func isPrimaryGroupNamedForUser(uid, gid uint32) (string, bool) {
	return resolvePrimaryGroup(uid, gid, "/etc/passwd", "/etc/group", user.LookupId, user.LookupGroupId)
}

func resolvePrimaryGroup(uid, gid uint32, passwdPath, groupPath string, lookupUser func(string) (*user.User, error), lookupGroup func(string) (*user.Group, error)) (string, bool) {
	_, passwdErr := os.Stat(passwdPath)
	_, groupErr := os.Stat(groupPath)
	if errors.Is(passwdErr, os.ErrNotExist) && errors.Is(groupErr, os.ErrNotExist) {
		return "", uid == gid
	}
	if passwdErr != nil || groupErr != nil {
		return "", false
	}
	u, err := lookupUser(strconv.FormatUint(uint64(uid), 10))
	if err != nil || u.Username == "" {
		return "", false
	}
	groupID := strconv.FormatUint(uint64(gid), 10)
	g, err := lookupGroup(groupID)
	return u.Username, err == nil && u.Gid == groupID && g.Name == u.Username
}

// IsLinuxUserPrivateGroup reports whether group write access is confined to
// this Linux user. Callers must also check the effective UID and primary GID.
func IsLinuxUserPrivateGroup(uid, gid uint32) bool {
	return runtime.GOOS == "linux" && IsUserPrivateGroup(uid, gid)
}

// IsUserPrivateGroup verifies that (uid, gid) is a strict single-user Linux
// User Private Group:
//   - The group name matches the user's username (or gid == uid in minimal
//     containers without /etc/passwd and /etc/group).
//   - When /etc/group (or /etc/passwd) is readable, zero other user accounts
//     appear as supplementary members of gid or share gid as their primary GID.
//
// Failing closed when another user belongs to the group prevents trusting or
// mutating a group-writable path that another local account could write to.
func IsUserPrivateGroup(uid, gid uint32) bool {
	username, ok := isPrimaryGroupNamedForUser(uid, gid)
	if !ok {
		return false
	}
	if username == "" {
		return true
	}
	if groupHasOtherMembersInFile("/etc/group", gid, username) {
		return false
	}
	if passwdHasOtherPrimaryGIDInFile("/etc/passwd", gid, username) {
		return false
	}
	return true
}

func groupHasOtherMembersInFile(path string, gid uint32, username string) bool {
	file, err := os.Open(path)
	if err != nil {
		return true
	}
	defer file.Close()
	return groupHasOtherMembers(file, gid, username)
}

func groupHasOtherMembers(r io.Reader, gid uint32, username string) bool {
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

func passwdHasOtherPrimaryGIDInFile(path string, gid uint32, username string) bool {
	file, err := os.Open(path)
	if err != nil {
		return true
	}
	defer file.Close()
	return passwdHasOtherPrimaryGID(file, gid, username)
}

func passwdHasOtherPrimaryGID(r io.Reader, gid uint32, username string) bool {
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

// hasOwnerOnlyAncestor reports whether parent is strictly enclosed inside a
// self-owned owner-only (perm & 0o077 == 0, no special bits) ancestor directory
// with no symlinks along the enclosing chain. Because Unix traversal requires
// execute permission on every ancestor, no other non-root user can reach parent
// even if another account was added to the user's primary group (e.g. a shared
// dev host running Go t.TempDir() whose outer mkdtemp dir is 0700).
func hasOwnerOnlyAncestor(parent string, currentUID uint32) bool {
	if parent == "" || !filepath.IsAbs(parent) {
		return false
	}
	cur := filepath.Dir(filepath.Clean(parent))
	for {
		f, openErr := os.OpenFile(cur, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
		if openErr != nil {
			return false
		}
		info, statErr := f.Stat()
		_ = f.Close()
		if statErr != nil || !info.IsDir() {
			return false
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if ok &&
			stat.Uid == currentUID &&
			info.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) == 0 &&
			info.Mode().Perm()&0o077 == 0 {
			return true
		}
		next := filepath.Dir(cur)
		if next == cur {
			return false
		}
		cur = next
	}
}

func isCurrentUserHomeDir(parent string, dirInfo os.FileInfo) bool {
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) {
		return false
	}
	absParent, err := filepath.Abs(parent)
	if err != nil {
		return false
	}
	if filepath.Clean(home) != filepath.Clean(absParent) {
		return false
	}
	homeInfo, err := os.Lstat(home)
	if err != nil || homeInfo.Mode()&os.ModeSymlink != 0 {
		return false
	}
	return os.SameFile(dirInfo, homeInfo)
}

func canTightenUPGParentDir(parent string, mode fs.FileMode, dirUID, dirGID, currentUID, currentGID uint32) bool {
	return canTightenUPGParentDirWith(
		parent,
		mode,
		dirUID,
		dirGID,
		currentUID,
		currentGID,
		IsUserPrivateGroup,
		hasOwnerOnlyAncestor,
	)
}

func canTightenUPGParentDirWith(
	parent string,
	mode fs.FileMode,
	dirUID, dirGID, currentUID, currentGID uint32,
	isUPG func(uid, gid uint32) bool,
	hasPrivateAncestor func(path string, currentUID uint32) bool,
) bool {
	if isUPG != nil && isTightenableUPGDir(mode, dirUID, dirGID, currentUID, currentGID, isUPG) {
		return true
	}
	// When the directory uses the current user's primary group (including
	// non-UPG primary groups such as macOS staff or multi-member Linux groups),
	// allow tightening only when a symlink-free self-owned 0700 ancestor makes
	// the directory unreachable to every other non-root local user.
	if !isTightenableUPGDir(mode, dirUID, dirGID, currentUID, currentGID, func(uint32, uint32) bool {
		return true
	}) {
		return false
	}
	return hasPrivateAncestor != nil && hasPrivateAncestor(parent, currentUID)
}

// HasTrustedUnixWritePermissions reports whether info (obtained from os.Lstat
// or an O_NOFOLLOW handle) has safe POSIX write permissions for a path owned by
// the current user. World-writable permissions (0o002) and symlinks are always
// rejected. Non-group/world-writable permissions (0o022 == 0) are accepted.
// Group-writable-only permissions (0o020, such as 0775 directories or
// 0664/0775 files created under default Linux UPG umask 0002) are accepted only
// on Linux when no special mode bits (setuid, setgid, sticky) are set, the
// entry belongs to the current user's primary GID, and either
// IsUserPrivateGroup verifies a strict single-user UPG or (when path is an
// absolute path to a directory or single-link regular file) the primary group
// is named for the user and path is enclosed inside a symlink-free self-owned
// 0700 ancestor directory.
func HasTrustedUnixWritePermissions(path string, info fs.FileInfo) bool {
	return hasTrustedUnixWritePermissionsWith(
		runtime.GOOS,
		path,
		info,
		IsUserPrivateGroup,
		func(uid, gid uint32) bool {
			_, ok := isPrimaryGroupNamedForUser(uid, gid)
			return ok
		},
		hasOwnerOnlyAncestor,
	)
}

func hasTrustedUnixWritePermissionsWith(
	goos string,
	path string,
	info fs.FileInfo,
	isUPG func(uid, gid uint32) bool,
	isNamedPrimary func(uid, gid uint32) bool,
	hasPrivateAncestor func(path string, currentUID uint32) bool,
) bool {
	if info == nil || info.Mode()&os.ModeSymlink != 0 {
		return false
	}
	uid := os.Getuid()
	gid := os.Getgid()
	if uid < 0 || gid < 0 {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return false
	}
	return isTrustedUnixWriteMode(
		goos,
		path,
		info.Mode(),
		stat.Uid,
		stat.Gid,
		statNlinkUint64(stat.Nlink),
		uint32(uid),
		uint32(gid),
		isUPG,
		isNamedPrimary,
		hasPrivateAncestor,
	)
}

// statNlinkUint64 widens syscall.Stat_t.Nlink without platform-specific
// unconvert warnings across Unix targets (int16 on aix, uint16 on darwin,
// uint32 on linux/arm64, uint64 on linux/amd64).
func statNlinkUint64[T ~int16 | ~uint16 | ~uint32 | ~uint64](n T) uint64 {
	return uint64(n)
}

func isTrustedUnixWriteMode(
	goos string,
	path string,
	mode fs.FileMode,
	entryUID, entryGID uint32,
	nlink uint64,
	currentUID, currentGID uint32,
	isUPG func(uid, gid uint32) bool,
	isNamedPrimary func(uid, gid uint32) bool,
	hasPrivateAncestor func(path string, currentUID uint32) bool,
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
	if isUPG != nil && isUPG(entryUID, entryGID) {
		return true
	}
	// When another local account belongs to the user's named primary group,
	// allow group-write only for directories or single-link regular files
	// enclosed inside a symlink-free self-owned 0700 ancestor directory.
	if path == "" || !filepath.IsAbs(path) {
		return false
	}
	if !mode.IsDir() && (!mode.IsRegular() || nlink != 1) {
		return false
	}
	if isNamedPrimary == nil || !isNamedPrimary(entryUID, entryGID) {
		return false
	}
	return hasPrivateAncestor != nil && hasPrivateAncestor(path, currentUID)
}

// validateOrTightenDirHandle enforces the shared fail-closed directory
// permission policy for both openValidatedParentDir and EnsureDir on an
// already-opened O_NOFOLLOW handle. World-writable directories, special mode
// bits (setuid, setgid, sticky), foreign owners, and non-UPG group-writable
// directories are rejected without calling Chmod.
func validateOrTightenDirHandle(path string, file *os.File, targetOwnerOnly bool) error {
	info, err := safeStat(file, "directory", false)
	if err == nil {
		if !targetOwnerOnly {
			return nil
		}
		if info.Mode().Perm() == 0o700 {
			return nil
		}
		if err := file.Chmod(0o700); err != nil {
			return err
		}
		return safe(file, "directory", true)
	}
	if !errors.Is(err, errUnsafePathPermissions) {
		return err
	}

	info, err = file.Stat()
	if err != nil {
		return err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !canTightenUPGParentDir(path, info.Mode(), stat.Uid, stat.Gid, uint32(os.Getuid()), uint32(os.Getgid())) {
		return errUnsafePathPermissions
	}
	targetMode := os.FileMode(0o700)
	ownerOnlyCheck := true
	if !targetOwnerOnly && isCurrentUserHomeDir(path, info) {
		targetMode = info.Mode().Perm() &^ 0o020
		ownerOnlyCheck = false
	}
	if err := file.Chmod(targetMode); err != nil {
		return err
	}
	return safe(file, "directory", ownerOnlyCheck)
}

// isTrustedSystemTempRoot reports whether path names a canonical root-owned
// sticky temporary root (such as /tmp or /private/tmp) where creating a new
// owner-only 0700 subdirectory is safe.
func isTrustedSystemTempRoot(path string) bool {
	switch filepath.Clean(path) {
	case "/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp":
	default:
		return false
	}
	linfo, err := os.Lstat(path)
	if err != nil {
		return false
	}
	lstat, ok := linfo.Sys().(*syscall.Stat_t)
	if !ok || lstat.Uid != 0 {
		return false
	}
	info := linfo
	if linfo.Mode()&os.ModeSymlink != 0 {
		info, err = os.Stat(path)
		if err != nil {
			return false
		}
	}
	if !info.IsDir() {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Uid != 0 {
		return false
	}
	mode := info.Mode()
	return mode&os.ModeSticky != 0 && mode&(os.ModeSetuid|os.ModeSetgid) == 0
}

// validateExistingAncestorDir verifies that the nearest pre-existing ancestor
// directory is safe before EnsureDir creates missing child directories beneath
// it, without mutating the ancestor's own permissions.
func validateExistingAncestorDir(path string) error {
	if isTrustedSystemTempRoot(path) {
		return nil
	}
	file, err := openNoFollowReadOnly(path)
	if err != nil {
		return err
	}
	defer file.Close()
	_, err = safeStat(file, "directory", false)
	if err == nil {
		return nil
	}
	if !errors.Is(err, errUnsafePathPermissions) {
		return err
	}
	info, err := file.Stat()
	if err != nil {
		return err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !canTightenUPGParentDir(path, info.Mode(), stat.Uid, stat.Gid, uint32(os.Getuid()), uint32(os.Getgid())) {
		return errUnsafePathPermissions
	}
	return nil
}

func ensureDirHandle(path string) (*os.File, error) {
	if path == "" {
		return nil, &os.PathError{Op: "mkdir", Path: "", Err: syscall.ENOENT}
	}
	cleanPath := filepath.Clean(path)

	file, err := openNoFollowReadOnly(cleanPath)
	if err == nil {
		if valErr := validateOrTightenDirHandle(cleanPath, file, true); valErr != nil {
			_ = file.Close()
			return nil, valErr
		}
		return file, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}

	var missing []string
	cur := cleanPath
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return nil, err
		}
		missing = append(missing, cur)
		cur = parent
		_, lstatErr := os.Lstat(cur)
		if lstatErr == nil {
			break
		}
		if !errors.Is(lstatErr, os.ErrNotExist) {
			return nil, lstatErr
		}
	}

	if err := validateExistingAncestorDir(cur); err != nil {
		return nil, err
	}

	for i := len(missing) - 1; i >= 0; i-- {
		target := missing[i]
		mkErr := os.Mkdir(target, 0o700)
		if mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
			return nil, mkErr
		}
		dirFile, openErr := openNoFollowReadOnly(target)
		if openErr != nil {
			return nil, openErr
		}
		if valErr := validateOrTightenDirHandle(target, dirFile, true); valErr != nil {
			_ = dirFile.Close()
			return nil, valErr
		}
		if i == 0 {
			return dirFile, nil
		}
		_ = dirFile.Close()
	}

	return nil, errors.New("private directory could not be created")
}

// openValidatedParentDir opens parent via O_NOFOLLOW and validates or tightens
// it for WriteFileContext / RemoveFileContext. When createIfMissing is true and
// parent does not exist, ensureDirHandle creates it as 0700. When
// createIfMissing is false and parent does not exist, it returns (nil, os.ErrNotExist).
func openValidatedParentDir(parent string, createIfMissing bool) (*os.File, error) {
	file, err := openNoFollowReadOnly(parent)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) && createIfMissing {
			return ensureDirHandle(parent)
		}
		return nil, err
	}
	if err := validateOrTightenDirHandle(parent, file, false); err != nil {
		_ = file.Close()
		return nil, err
	}
	return file, nil
}

// ensureParentDir validates an existing parent directory for WriteFileContext,
// creates it with 0700 via EnsureDir if absent, and preserves already-safe
// permissions (such as 0755). When a self-owned Linux UPG directory was created
// under umask 0002 (0775 / 0770), it tightens permissions in place on the
// O_NOFOLLOW handle (0700 for private state dirs, or stripping only 0o020 if
// the target is the user's HOME directory) and re-validates fail-closed.
func ensureParentDir(parent string) error {
	file, err := openValidatedParentDir(parent, true)
	if err != nil {
		return err
	}
	return file.Close()
}

// RemoveFileContext validates and pins the parent directory via O_NOFOLLOW and
// os.OpenRoot (verified with os.SameFile), validates the target via root.Lstat,
// and unlinks strictly relative to the pinned root. Missing parents or missing
// targets return nil; unsafe parents, symlinks, non-regular files, hardlinks,
// foreign-owned files, and group/world-accessible files fail closed.
func RemoveFileContext(ctx context.Context, path string) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	cleanPath := filepath.Clean(path)
	parent := filepath.Dir(cleanPath)
	base := filepath.Base(cleanPath)
	if base == "" || base == "." || base == ".." || base == string(filepath.Separator) {
		return errors.New("invalid private file path")
	}

	parentFile, err := openValidatedParentDir(parent, false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	defer parentFile.Close()

	parentInfo, err := parentFile.Stat()
	if err != nil {
		return err
	}
	root, err := os.OpenRoot(parent)
	if err != nil {
		return err
	}
	defer root.Close()
	rootInfo, err := root.Stat(".")
	if err != nil {
		return err
	}
	if !os.SameFile(parentInfo, rootInfo) {
		return errors.New("private directory changed during verification")
	}

	if err := ctx.Err(); err != nil {
		return err
	}
	info, err := root.Lstat(base)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%w: target is a symlink", errUnsafePathPermissions)
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || uint64(stat.Uid) != uint64(os.Getuid()) {
		return fmt.Errorf("%w: target is not owned by the current user", errUnsafePathPermissions)
	}
	if !info.Mode().IsRegular() || stat.Nlink != 1 {
		return fmt.Errorf("%w: target is not a single regular file", errUnsafePathPermissions)
	}
	if info.Mode().Perm()&0o077 != 0 {
		return errUnsafePathPermissions
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := root.Remove(base); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// openValidatedRegularFile opens path without following symlinks and validates
// the opened inode. When concurrent atomic replacement unlinks the opened inode
// between open and fstat (Nlink == 0), it closes the stale handle and retries
// across retryDelays so live files are never misreported as fs.ErrNotExist.
func openValidatedRegularFile(
	path string,
	ownerOnly bool,
	retryDelays []time.Duration,
	openFile func(string) (*os.File, error),
	validate func(*os.File, string, bool) error,
	sleep func(time.Duration),
) (*os.File, error) {
	maxAttempts := len(retryDelays) + 1
	for attempt := 0; attempt < maxAttempts; attempt++ {
		file, err := openFile(path)
		if err != nil {
			return nil, err
		}
		err = validate(file, "file", ownerOnly)
		if err == nil {
			return file, nil
		}
		_ = file.Close()
		if !errors.Is(err, errUnlinkedRegularFile) {
			return nil, err
		}
		if attempt < len(retryDelays) {
			waitUnlinkedRetry(retryDelays[attempt], sleep)
		}
	}
	if _, lstatErr := os.Lstat(path); errors.Is(lstatErr, fs.ErrNotExist) {
		return nil, lstatErr
	}
	return nil, &os.PathError{Op: "open", Path: path, Err: errPrivateFileReplaced}
}

// CheckPath validates that path refers to a safe directory or single regular
// file owned by the current user without following a symlink.
func CheckPath(path, kind string, ownerOnly bool) error {
	if kind != "directory" {
		file, err := openValidatedRegularFile(path, ownerOnly, unlinkedOpenRetryDelays, openNoFollowReadOnly, safe, time.Sleep)
		if err != nil {
			return err
		}
		return file.Close()
	}
	file, err := openNoFollowReadOnly(path)
	if err != nil {
		return err
	}
	defer file.Close()
	return safe(file, kind, ownerOnly)
}

// CheckFile validates the identity and permissions of an already opened object.
func CheckFile(file *os.File, kind string, ownerOnly bool) error {
	err := safe(file, kind, ownerOnly)
	if errors.Is(err, errUnlinkedRegularFile) {
		return fs.ErrNotExist
	}
	return err
}

// OpenRead opens an existing regular file owned by the current user without
// following a symlink, retrying boundedly across concurrent atomic renames.
func OpenRead(path string, ownerOnly bool) (*os.File, error) {
	return openValidatedRegularFile(path, ownerOnly, unlinkedOpenRetryDelays, openNoFollowReadOnly, safe, time.Sleep)
}

// EnsureDir ensures path exists as an owner-only (0700) directory owned by the
// current user. Pre-existing directories with world-writable permissions,
// special mode bits (setuid, setgid, sticky), non-UPG group-writable modes,
// foreign ownership, or symlink targets fail closed without mutating mode.
func EnsureDir(path string) error {
	file, err := ensureDirHandle(path)
	if err != nil {
		return err
	}
	return file.Close()
}

// ProtectFile tightens an existing regular file owned by the current user to
// owner-only permissions (0o600). Symlinks, directories, hard-linked files,
// and files owned by another user are refused without modification.
func ProtectFile(path string) error {
	maxAttempts := len(unlinkedOpenRetryDelays) + 1
	for attempt := 0; attempt < maxAttempts; attempt++ {
		file, err := openNoFollowReadOnly(path)
		if err != nil {
			return err
		}
		err = protectOpenedFile(file)
		_ = file.Close()
		if err == nil {
			return nil
		}
		if !errors.Is(err, errUnlinkedRegularFile) {
			return err
		}
		if attempt < len(unlinkedOpenRetryDelays) {
			waitUnlinkedRetry(unlinkedOpenRetryDelays[attempt], time.Sleep)
		}
	}
	if _, lstatErr := os.Lstat(path); errors.Is(lstatErr, fs.ErrNotExist) {
		return lstatErr
	}
	return &os.PathError{Op: "protect", Path: path, Err: errPrivateFileReplaced}
}

func protectOpenedFile(file *os.File) error {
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
		return errUnlinkedRegularFile
	}
	if stat.Nlink != 1 {
		return errors.New("path is not a single regular file")
	}
	if info.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) == 0 && info.Mode().Perm()&0o077 == 0 {
		return nil
	}
	if err := file.Chmod(0o600); err != nil {
		return err
	}
	return safe(file, "file", true)
}

func openWrite(path string, exclusive bool) (*os.File, error) {
	flags := os.O_WRONLY | os.O_CREATE | syscall.O_NOFOLLOW | syscall.O_NONBLOCK
	var retryDelays []time.Duration
	if exclusive {
		flags |= os.O_EXCL
	} else {
		flags |= os.O_APPEND
		retryDelays = unlinkedOpenRetryDelays
	}
	maxAttempts := len(retryDelays) + 1
	for attempt := 0; attempt < maxAttempts; attempt++ {
		file, err := os.OpenFile(path, flags, 0o600)
		if err != nil {
			return nil, err
		}
		err = safe(file, "file", true)
		if err == nil {
			return file, nil
		}
		_ = file.Close()
		if !errors.Is(err, errUnlinkedRegularFile) {
			return nil, err
		}
		if attempt < len(retryDelays) {
			waitUnlinkedRetry(retryDelays[attempt], time.Sleep)
		}
	}
	return nil, &os.PathError{Op: "open", Path: path, Err: errPrivateFileReplaced}
}

// OpenLog opens or creates an owner-only append log file without following symlinks.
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
