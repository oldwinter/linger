//go:build windows

package localmodels

import (
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/sys/windows"
)

const (
	windowsLockShareReadWrite = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE
	windowsLockShareAll       = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE | windows.FILE_SHARE_DELETE

	windowsLockDirListAccess     = windows.FILE_LIST_DIRECTORY | windows.FILE_READ_ATTRIBUTES | windows.READ_CONTROL
	windowsLockDirTraverseAccess = windows.FILE_TRAVERSE | windows.FILE_READ_ATTRIBUTES | windows.READ_CONTROL
	windowsLockFilePinAccess     = windows.FILE_READ_DATA | windows.FILE_READ_ATTRIBUTES | windows.READ_CONTROL

	windowsWriteAccessMask = uint32(
		(windows.GENERIC_ALL |
			windows.GENERIC_WRITE |
			windows.FILE_GENERIC_WRITE |
			windows.DELETE |
			windows.WRITE_DAC |
			windows.WRITE_OWNER |
			0x40) &^ (windows.READ_CONTROL | windows.SYNCHRONIZE),
	)
)

// isCurrentUserWindowsOwner requires an exact SID match against the current
// process user. BUILTIN\Administrators and all other principals are rejected.
func isCurrentUserWindowsOwner(owner, user *windows.SID) bool {
	if owner == nil || user == nil {
		return false
	}
	return windows.EqualSid(owner, user)
}

func win32LocalLockPath(path string) (string, error) {
	if strings.TrimSpace(path) == "" || strings.ContainsRune(path, '\x00') {
		return "", errors.New("lock path is empty or contains NUL")
	}
	if strings.HasPrefix(path, `\\`) || strings.HasPrefix(filepath.ToSlash(path), "//") {
		return "", errors.New("lock path must be a local absolute path")
	}
	clean := filepath.Clean(path)
	if !filepath.IsAbs(clean) || strings.HasPrefix(clean, `\\`) {
		return "", errors.New("lock path must be a local absolute path")
	}
	volume := filepath.VolumeName(clean)
	if volume == "" || strings.Contains(strings.TrimPrefix(clean, volume), ":") {
		return "", errors.New("lock path must not reference an alternate data stream")
	}
	return clean, nil
}

func win32ExtendedLockPath(clean string) string {
	if len(clean) >= 248 && !strings.HasPrefix(clean, `\\?\`) {
		return `\\?\` + clean
	}
	return clean
}

// openPinnedWindowsDirHandle opens an existing ancestor or lock directory
// without FILE_SHARE_DELETE using FILE_LIST_DIRECTORY (falling back only on
// ERROR_ACCESS_DENIED to FILE_TRAVERSE) so ntoskrnl!IoCheckShareAccess
// enforces rename/delete exclusion while the handle stays open.
func openPinnedWindowsDirHandle(cleanPath string) (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString(win32ExtendedLockPath(cleanPath))
	if err != nil {
		return 0, err
	}
	const flags = windows.FILE_FLAG_BACKUP_SEMANTICS | windows.FILE_FLAG_OPEN_REPARSE_POINT
	handle, err := windows.CreateFile(
		name,
		windowsLockDirListAccess,
		windowsLockShareReadWrite,
		nil,
		windows.OPEN_EXISTING,
		flags,
		0,
	)
	if err == nil || !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		return handle, err
	}
	return windows.CreateFile(
		name,
		windowsLockDirTraverseAccess,
		windowsLockShareReadWrite,
		nil,
		windows.OPEN_EXISTING,
		flags,
		0,
	)
}

// openPinnedWindowsFileHandle opens an existing lock file without
// FILE_SHARE_DELETE using FILE_READ_DATA | FILE_READ_ATTRIBUTES | READ_CONTROL
// and FILE_FLAG_OPEN_REPARSE_POINT. FILE_READ_DATA participates in
// ntoskrnl!IoCheckShareAccess to block concurrent rename/delete swaps while
// staying compatible with concurrent SQLite mode=rw opens and BEGIN EXCLUSIVE
// byte-range locks.
func openPinnedWindowsFileHandle(cleanPath string) (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString(win32ExtendedLockPath(cleanPath))
	if err != nil {
		return 0, err
	}
	return windows.CreateFile(
		name,
		windowsLockFilePinAccess,
		windowsLockShareReadWrite,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
}

// openWindowsInspectHandle opens an existing local file or directory without
// following reparse points using metadata/security rights for non-pinning
// checks (companion files and path-aware ownership checks).
func openWindowsInspectHandle(path string) (windows.Handle, error) {
	clean, err := win32LocalLockPath(path)
	if err != nil {
		return 0, err
	}
	name, err := windows.UTF16PtrFromString(win32ExtendedLockPath(clean))
	if err != nil {
		return 0, err
	}
	return windows.CreateFile(
		name,
		windows.FILE_READ_ATTRIBUTES|windows.READ_CONTROL,
		windowsLockShareAll,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS,
		0,
	)
}

// isNonReparseWindowsFileInfo performs metadata-only filtering of symlinks,
// reparse points, and device nodes from os.FileInfo. It never checks
// ownership; callers must verify owner SIDs on an opened handle.
func isNonReparseWindowsFileInfo(info os.FileInfo) bool {
	if info == nil || info.Mode()&os.ModeSymlink != 0 {
		return false
	}
	data, ok := info.Sys().(*syscall.Win32FileAttributeData)
	if !ok || data == nil {
		return false
	}
	return data.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT == 0 &&
		data.FileAttributes&windows.FILE_ATTRIBUTE_DEVICE == 0
}

// validateWindowsDiskHandleType verifies on an opened handle that the object
// is a disk file or directory of the expected kind, not a reparse point or
// device, and (for regular files) has exactly one hard link.
func validateWindowsDiskHandleType(handle windows.Handle, expectDir bool) (windows.ByHandleFileInformation, bool) {
	var info windows.ByHandleFileInformation
	fileType, err := windows.GetFileType(handle)
	if err != nil || fileType != windows.FILE_TYPE_DISK {
		return info, false
	}
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		return info, false
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 ||
		info.FileAttributes&windows.FILE_ATTRIBUTE_DEVICE != 0 {
		return info, false
	}
	isDir := info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0
	if isDir != expectDir {
		return info, false
	}
	if !expectDir && info.NumberOfLinks != 1 {
		return info, false
	}
	return info, true
}

func isWindowsHandleOwnedByCurrentUser(handle windows.Handle, user *windows.SID) bool {
	if user == nil {
		return false
	}
	sd, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION)
	if err != nil || sd == nil {
		return false
	}
	owner, _, err := sd.Owner()
	if err != nil {
		return false
	}
	return isCurrentUserWindowsOwner(owner, user)
}

// ownedByCurrentUserAtPath opens path without following reparse points and
// verifies disk object identity and exact current-user SID ownership on the
// opened handle.
func ownedByCurrentUserAtPath(path string, info os.FileInfo) bool {
	if !isNonReparseWindowsFileInfo(info) {
		return false
	}
	handle, err := openWindowsInspectHandle(path)
	if err != nil {
		return false
	}
	defer func() { _ = windows.CloseHandle(handle) }()
	if _, ok := validateWindowsDiskHandleType(handle, info.IsDir()); !ok {
		return false
	}
	user, err := privatefs.CurrentSID()
	if err != nil || user == nil {
		return false
	}
	return isWindowsHandleOwnedByCurrentUser(handle, user)
}

// singleLinkRegularFileAtPath verifies on an opened non-reparse handle that
// path is a regular disk file with NumberOfLinks == 1. Ownership and ACL
// checks are performed separately.
func singleLinkRegularFileAtPath(path string, info os.FileInfo) bool {
	if !isNonReparseWindowsFileInfo(info) || !info.Mode().IsRegular() {
		return false
	}
	handle, err := openWindowsInspectHandle(path)
	if err != nil {
		return false
	}
	defer func() { _ = windows.CloseHandle(handle) }()
	_, ok := validateWindowsDiskHandleType(handle, false)
	return ok
}

// validateWindowsLockParentDescriptor enforces strict current-user ownership
// and ensures neither effective nor inherit-only Allow ACEs grant write,
// delete, or ACL-mutation access to untrusted principals. Legitimate
// inherited ACEs for the current user, SYSTEM, and Administrators remain
// allowed (for example, default %LOCALAPPDATA% parent directories).
func validateWindowsLockParentDescriptor(sd *windows.SECURITY_DESCRIPTOR, user *windows.SID) bool {
	if sd == nil || user == nil {
		return false
	}
	owner, _, err := sd.Owner()
	if err != nil || !isCurrentUserWindowsOwner(owner, user) {
		return false
	}
	dacl, _, err := sd.DACL()
	if err != nil || dacl == nil {
		return false
	}
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			return false
		}
		if ace.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE {
			continue
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			return false
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart)) //nolint:gosec // G103: Win32 ACCESS_ALLOWED_ACE stores the SID inline starting at SidStart.
		if windows.EqualSid(sid, user) ||
			sid.IsWellKnown(windows.WinLocalSystemSid) ||
			sid.IsWellKnown(windows.WinBuiltinAdministratorsSid) {
			continue
		}
		if ace.Header.AceFlags&windows.INHERIT_ONLY_ACE != 0 &&
			sid.IsWellKnown(windows.WinCreatorOwnerSid) {
			continue
		}
		if uint32(ace.Mask)&windowsWriteAccessMask != 0 {
			return false
		}
	}
	return true
}

// validateWindowsLockFileDescriptor enforces strict current-user ownership,
// an explicit SE_DACL_PROTECTED DACL with no inherited ACEs (matching
// packages/local-installation/src/instance.ts:400-402), and owner-only ACE
// principals (current user, SYSTEM, or Administrators) with effective current
// user access on operation.sqlite.
func validateWindowsLockFileDescriptor(sd *windows.SECURITY_DESCRIPTOR, user *windows.SID) bool {
	if sd == nil || user == nil {
		return false
	}
	owner, _, err := sd.Owner()
	if err != nil || !isCurrentUserWindowsOwner(owner, user) {
		return false
	}
	control, _, err := sd.Control()
	if err != nil || control&windows.SE_DACL_PROTECTED == 0 {
		return false
	}
	dacl, _, err := sd.DACL()
	if err != nil || dacl == nil {
		return false
	}
	userAllowed := false
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			return false
		}
		if ace.Header.AceFlags&windows.INHERITED_ACE != 0 {
			return false
		}
		if ace.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE {
			continue
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			return false
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart)) //nolint:gosec // G103: Win32 ACCESS_ALLOWED_ACE stores the SID inline starting at SidStart.
		if !windows.EqualSid(sid, user) &&
			!sid.IsWellKnown(windows.WinLocalSystemSid) &&
			!sid.IsWellKnown(windows.WinBuiltinAdministratorsSid) {
			return false
		}
		if windows.EqualSid(sid, user) &&
			ace.Header.AceFlags&windows.INHERIT_ONLY_ACE == 0 &&
			ace.Mask != 0 {
			userAllowed = true
		}
	}
	return userAllowed
}

// validateWindowsLockCompanionDescriptor validates SQLite companion files
// (-journal, -wal, -shm) created alongside operation.sqlite. It requires exact
// current-user SID ownership, a non-null DACL, standard Allow/Deny ACE types
// only, effective current-user access, and zero untrusted write, delete, or
// ACL-mutation ACEs (effective or inherit-only), while allowing benign
// inherited read-only ACEs propagated from a trusted parent directory.
func validateWindowsLockCompanionDescriptor(sd *windows.SECURITY_DESCRIPTOR, user *windows.SID) bool {
	if sd == nil || user == nil {
		return false
	}
	owner, _, err := sd.Owner()
	if err != nil || !isCurrentUserWindowsOwner(owner, user) {
		return false
	}
	dacl, _, err := sd.DACL()
	if err != nil || dacl == nil {
		return false
	}
	userAllowed := false
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			return false
		}
		if ace.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE {
			continue
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			return false
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart)) //nolint:gosec // G103: Win32 ACCESS_ALLOWED_ACE stores the SID inline starting at SidStart.
		if windows.EqualSid(sid, user) {
			if ace.Header.AceFlags&windows.INHERIT_ONLY_ACE == 0 && ace.Mask != 0 {
				userAllowed = true
			}
			continue
		}
		if sid.IsWellKnown(windows.WinLocalSystemSid) ||
			sid.IsWellKnown(windows.WinBuiltinAdministratorsSid) {
			continue
		}
		if ace.Header.AceFlags&windows.INHERITED_ACE == 0 {
			return false
		}
		if uint32(ace.Mask)&windowsWriteAccessMask != 0 {
			return false
		}
	}
	return userAllowed
}

func closeWindowsHandlesReverse(handles []windows.Handle) {
	for i := len(handles) - 1; i >= 0; i-- {
		_ = windows.CloseHandle(handles[i])
	}
}

func pinWindowsLockDirHandles(cleanParent string, user *windows.SID) ([]windows.Handle, bool) {
	var ancestors []string
	for cur := cleanParent; ; {
		ancestors = append(ancestors, cur)
		next := filepath.Dir(cur)
		if next == cur {
			break
		}
		cur = next
	}

	handles := make([]windows.Handle, 0, len(ancestors)+1)
	for i := len(ancestors) - 1; i >= 0; i-- {
		handle, err := openPinnedWindowsDirHandle(ancestors[i])
		if err != nil {
			closeWindowsHandlesReverse(handles)
			if !errors.Is(err, windows.ERROR_FILE_NOT_FOUND) && !errors.Is(err, windows.ERROR_PATH_NOT_FOUND) {
				slog.Warn("local_models.installer_lock", "phase", "skipped", "reason", "parent_open", "error", err)
			}
			return nil, false
		}
		handles = append(handles, handle)
		if _, ok := validateWindowsDiskHandleType(handle, true); !ok {
			closeWindowsHandlesReverse(handles)
			slog.Warn("local_models.installer_lock", "phase", "skipped", "reason", "untrusted_parent")
			return nil, false
		}
		if i == 0 {
			sd, secErr := windows.GetSecurityInfo(
				handle,
				windows.SE_FILE_OBJECT,
				windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION,
			)
			if secErr != nil || !validateWindowsLockParentDescriptor(sd, user) {
				closeWindowsHandlesReverse(handles)
				slog.Warn("local_models.installer_lock", "phase", "skipped", "reason", "untrusted_parent")
				return nil, false
			}
		}
	}
	return handles, true
}

func validateOptionalWindowsCompanionFile(companionPath string, user *windows.SID) bool {
	handle, err := openWindowsInspectHandle(companionPath)
	if err != nil {
		return errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || errors.Is(err, windows.ERROR_PATH_NOT_FOUND)
	}
	defer func() { _ = windows.CloseHandle(handle) }()
	if _, ok := validateWindowsDiskHandleType(handle, false); !ok {
		return false
	}
	sd, err := windows.GetSecurityInfo(
		handle,
		windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION,
	)
	if err != nil {
		return false
	}
	return validateWindowsLockCompanionDescriptor(sd, user)
}

// pinTrustedInstallerLock pins every ancestor directory from the volume root
// down to lockDir plus dbPath itself with rename-blocking handles (omitting
// FILE_SHARE_DELETE and requesting list/traverse/read-data access so
// ntoskrnl!IoCheckShareAccess enforces share exclusion), validates all
// security invariants directly on those held handles, and returns an
// idempotent release callback that closes every handle in reverse order after
// SQLite closes.
func pinTrustedInstallerLock(lockDir, dbPath string) (func(), bool) {
	cleanDB, err := win32LocalLockPath(dbPath)
	if err != nil {
		slog.Warn("local_models.installer_lock", "phase", "skipped", "reason", "path")
		return nil, false
	}
	cleanParent := filepath.Dir(cleanDB)
	if cleanParent == cleanDB {
		slog.Warn("local_models.installer_lock", "phase", "skipped", "reason", "path")
		return nil, false
	}
	if strings.TrimSpace(lockDir) != "" {
		cleanLockDir, lockDirErr := win32LocalLockPath(lockDir)
		if lockDirErr != nil || !strings.EqualFold(cleanLockDir, cleanParent) {
			slog.Warn("local_models.installer_lock", "phase", "skipped", "reason", "untrusted_parent")
			return nil, false
		}
	}

	user, err := privatefs.CurrentSID()
	if err != nil || user == nil {
		slog.Warn("local_models.installer_lock", "phase", "skipped", "reason", "owner", "error", err)
		return nil, false
	}

	handles, ok := pinWindowsLockDirHandles(cleanParent, user)
	if !ok {
		return nil, false
	}

	fileHandle, err := openPinnedWindowsFileHandle(cleanDB)
	if err != nil {
		closeWindowsHandlesReverse(handles)
		if !errors.Is(err, windows.ERROR_FILE_NOT_FOUND) && !errors.Is(err, windows.ERROR_PATH_NOT_FOUND) {
			slog.Warn("local_models.installer_lock", "phase", "skipped", "reason", "untrusted_file", "error", err)
		}
		return nil, false
	}
	handles = append(handles, fileHandle)
	if _, ok := validateWindowsDiskHandleType(fileHandle, false); !ok {
		closeWindowsHandlesReverse(handles)
		slog.Warn("local_models.installer_lock", "phase", "skipped", "reason", "untrusted_file")
		return nil, false
	}
	fileSD, err := windows.GetSecurityInfo(
		fileHandle,
		windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION,
	)
	if err != nil || !validateWindowsLockFileDescriptor(fileSD, user) {
		closeWindowsHandlesReverse(handles)
		slog.Warn("local_models.installer_lock", "phase", "skipped", "reason", "untrusted_file")
		return nil, false
	}

	for _, suffix := range []string{"-journal", "-wal", "-shm"} {
		if !validateOptionalWindowsCompanionFile(cleanDB+suffix, user) {
			closeWindowsHandlesReverse(handles)
			slog.Warn("local_models.installer_lock", "phase", "skipped", "reason", "untrusted_file")
			return nil, false
		}
	}

	released := false
	release := func() {
		if released {
			return
		}
		released = true
		closeWindowsHandlesReverse(handles)
	}
	return release, true
}

func hasTrustedWritePermissions(path string, info os.FileInfo) bool {
	if !isNonReparseWindowsFileInfo(info) || !info.IsDir() {
		return false
	}
	cleanDir, err := win32LocalLockPath(path)
	if err != nil {
		return false
	}
	user, err := privatefs.CurrentSID()
	if err != nil || user == nil {
		return false
	}
	handles, ok := pinWindowsLockDirHandles(cleanDir, user)
	if !ok {
		return false
	}
	closeWindowsHandlesReverse(handles)
	return true
}

func hasTrustedLockFilePermissions(parentPath string, parentInfo os.FileInfo, filePath string, fileInfo os.FileInfo) bool {
	if !isNonReparseWindowsFileInfo(fileInfo) || !fileInfo.Mode().IsRegular() {
		return false
	}
	if parentInfo != nil && (!isNonReparseWindowsFileInfo(parentInfo) || !parentInfo.IsDir()) {
		return false
	}
	release, ok := pinTrustedInstallerLock(parentPath, filePath)
	if !ok {
		return false
	}
	release()
	return true
}
