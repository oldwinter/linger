//go:build windows

package localmodels

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/sys/windows"
)

const windowsWriteAccessMask = uint32(
	(windows.GENERIC_ALL |
		windows.GENERIC_WRITE |
		windows.FILE_GENERIC_WRITE |
		windows.DELETE |
		windows.WRITE_DAC |
		windows.WRITE_OWNER |
		0x40) &^ (windows.READ_CONTROL | windows.SYNCHRONIZE),
)

// currentWindowsProcessIsAdministrator reports whether this process token or
// its UAC-linked elevated token belongs to BUILTIN\Administrators.
func currentWindowsProcessIsAdministrator() bool {
	administrators, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	if err != nil {
		return false
	}
	if member, err := windows.Token(0).IsMember(administrators); err == nil && member {
		return true
	}
	linked, err := windows.GetCurrentProcessToken().GetLinkedToken()
	if err != nil {
		return false
	}
	defer func() { _ = linked.Close() }()
	member, err := linked.IsMember(administrators)
	return err == nil && member
}

func isTrustedWindowsOwner(owner, user *windows.SID) bool {
	return isTrustedWindowsOwnerWith(owner, user, currentWindowsProcessIsAdministrator)
}

func isTrustedWindowsOwnerWith(owner, user *windows.SID, isAdmin func() bool) bool {
	if owner == nil || user == nil {
		return false
	}
	return windows.EqualSid(owner, user) ||
		(owner.IsWellKnown(windows.WinBuiltinAdministratorsSid) && isAdmin != nil && isAdmin())
}

func win32LocalLockPath(path string) (string, error) {
	if strings.TrimSpace(path) == "" || strings.ContainsRune(path, '\x00') {
		return "", errors.New("lock path is empty or contains NUL")
	}
	clean := filepath.Clean(path)
	if !filepath.IsAbs(clean) || strings.HasPrefix(clean, `\\`) {
		return "", errors.New("lock path must be a local absolute path")
	}
	volume := filepath.VolumeName(clean)
	if strings.Contains(strings.TrimPrefix(clean, volume), ":") {
		return "", errors.New("lock path must not reference an alternate data stream")
	}
	if len(clean) >= 248 && !strings.HasPrefix(clean, `\\?\`) {
		return `\\?\` + clean, nil
	}
	return clean, nil
}

// openWindowsLockInspectHandle opens an existing local file or directory
// without following reparse points and using metadata/security rights only, so
// SQLite byte-range locks never block security inspection.
func openWindowsLockInspectHandle(path string) (windows.Handle, windows.ByHandleFileInformation, error) {
	var zero windows.ByHandleFileInformation
	extended, err := win32LocalLockPath(path)
	if err != nil {
		return 0, zero, err
	}
	name, err := windows.UTF16PtrFromString(extended)
	if err != nil {
		return 0, zero, err
	}
	handle, err := windows.CreateFile(
		name,
		windows.FILE_READ_ATTRIBUTES|windows.READ_CONTROL,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS,
		0,
	)
	if err != nil {
		return 0, zero, err
	}
	fileType, err := windows.GetFileType(handle)
	if err != nil || fileType != windows.FILE_TYPE_DISK {
		_ = windows.CloseHandle(handle)
		return 0, zero, errors.New("lock path is not a disk file or directory")
	}
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		_ = windows.CloseHandle(handle)
		return 0, zero, err
	}
	return handle, info, nil
}

// ownedByCurrentUser rejects symlinks, reparse points, and device nodes for
// metadata-only callers that only have os.FileInfo; callers that have the path
// must use ownedByCurrentUserAtPath for handle-verified SID ownership checks.
func ownedByCurrentUser(info os.FileInfo) bool {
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

func ownedByCurrentUserAtPath(path string, info os.FileInfo) bool {
	if !ownedByCurrentUser(info) {
		return false
	}
	handle, fileInfo, err := openWindowsLockInspectHandle(path)
	if err != nil {
		return false
	}
	defer func() { _ = windows.CloseHandle(handle) }()
	if fileInfo.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 ||
		fileInfo.FileAttributes&windows.FILE_ATTRIBUTE_DEVICE != 0 {
		return false
	}
	if (fileInfo.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0) != info.IsDir() {
		return false
	}
	sd, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION)
	if err != nil || sd == nil {
		return false
	}
	owner, _, err := sd.Owner()
	if err != nil || owner == nil {
		return false
	}
	user, err := privatefs.CurrentSID()
	if err != nil || user == nil {
		return false
	}
	return isTrustedWindowsOwner(owner, user)
}

func singleLinkRegularFileAtPath(path string, info os.FileInfo) bool {
	if !ownedByCurrentUser(info) || !info.Mode().IsRegular() {
		return false
	}
	handle, fileInfo, err := openWindowsLockInspectHandle(path)
	if err != nil {
		return false
	}
	defer func() { _ = windows.CloseHandle(handle) }()
	if fileInfo.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 ||
		fileInfo.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 ||
		fileInfo.FileAttributes&windows.FILE_ATTRIBUTE_DEVICE != 0 {
		return false
	}
	return fileInfo.NumberOfLinks == 1
}

// hasNoUntrustedInheritOnlyWriteACE rejects inherit-only Allow ACEs on a lock
// directory that would grant write or ACL-mutation access on newly created
// SQLite companion files to any principal outside the current user, SYSTEM,
// Administrators, or CREATOR OWNER.
func hasNoUntrustedInheritOnlyWriteACE(sd *windows.SECURITY_DESCRIPTOR, user *windows.SID) bool {
	if sd == nil || user == nil {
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
		if ace.Header.AceFlags&windows.INHERIT_ONLY_ACE == 0 {
			continue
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
			sid.IsWellKnown(windows.WinBuiltinAdministratorsSid) ||
			sid.IsWellKnown(windows.WinCreatorOwnerSid) {
			continue
		}
		if uint32(ace.Mask)&windowsWriteAccessMask != 0 {
			return false
		}
	}
	return true
}

func hasTrustedWindowsLockParent(path string) bool {
	if err := privatefs.CheckPath(path, "directory", false); err != nil {
		return false
	}
	handle, fileInfo, err := openWindowsLockInspectHandle(path)
	if err != nil {
		return false
	}
	defer func() { _ = windows.CloseHandle(handle) }()
	if fileInfo.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 ||
		fileInfo.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 ||
		fileInfo.FileAttributes&windows.FILE_ATTRIBUTE_DEVICE != 0 {
		return false
	}
	sd, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil || sd == nil {
		return false
	}
	user, err := privatefs.CurrentSID()
	if err != nil || user == nil {
		return false
	}
	owner, _, err := sd.Owner()
	if err != nil || !isTrustedWindowsOwner(owner, user) {
		return false
	}
	return hasNoUntrustedInheritOnlyWriteACE(sd, user)
}

func hasTrustedWritePermissions(path string, info os.FileInfo) bool {
	if info == nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return false
	}
	return hasTrustedWindowsLockParent(path)
}

func hasTrustedLockFilePermissions(parentPath string, parentInfo os.FileInfo, filePath string, fileInfo os.FileInfo) bool {
	if fileInfo == nil || !fileInfo.Mode().IsRegular() || fileInfo.Mode()&os.ModeSymlink != 0 {
		return false
	}
	if parentInfo != nil && (!parentInfo.IsDir() || parentInfo.Mode()&os.ModeSymlink != 0) {
		return false
	}
	actualParent := filepath.Dir(filePath)
	if !hasTrustedWindowsLockParent(actualParent) {
		return false
	}
	if strings.TrimSpace(parentPath) != "" && filepath.Clean(parentPath) != filepath.Clean(actualParent) {
		if !hasTrustedWindowsLockParent(parentPath) {
			return false
		}
	}
	if err := privatefs.CheckPath(filePath, "file", true); err != nil {
		return false
	}
	for _, suffix := range []string{"-journal", "-wal", "-shm"} {
		companion := filePath + suffix
		if _, err := os.Lstat(companion); errors.Is(err, fs.ErrNotExist) {
			continue
		} else if err != nil {
			return false
		}
		if err := privatefs.CheckPath(companion, "file", true); err != nil &&
			!errors.Is(err, fs.ErrNotExist) &&
			!errors.Is(err, windows.ERROR_FILE_NOT_FOUND) {
			return false
		}
	}
	return true
}
