//go:build windows

package privatefs

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	shareReadWrite = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE

	// shareAccessRights is the set of Win32 access bits that cause
	// ntoskrnl!IoCheckShareAccess to enforce dwShareMode on an open handle.
	// Handles opened with only metadata/security rights (FILE_READ_ATTRIBUTES,
	// READ_CONTROL, WRITE_DAC, SYNCHRONIZE) bypass IoCheckShareAccess, so
	// omitting FILE_SHARE_DELETE alone does not block rename or delete.
	shareAccessRights = windows.FILE_READ_DATA |
		windows.FILE_WRITE_DATA |
		windows.FILE_APPEND_DATA |
		windows.FILE_EXECUTE |
		windows.DELETE |
		windows.GENERIC_READ |
		windows.GENERIC_WRITE |
		windows.GENERIC_EXECUTE |
		windows.GENERIC_ALL
)

// createPinnedHandle opens name with shareMode (omitting FILE_SHARE_DELETE)
// while ensuring dwDesiredAccess engages NTFS IoCheckShareAccess. When access
// only asks for metadata/security rights, it first tries
// FILE_LIST_DIRECTORY/FILE_READ_DATA (0x0001), falls back to
// FILE_TRAVERSE/FILE_EXECUTE (0x0020) on ERROR_ACCESS_DENIED (still enforced by
// IoCheckShareAccess on traverse-only ancestors), and falls back to access
// alone only if both are denied (e.g. locked-down ancestors or repairing a
// DACL that stripped owner read access).
func createPinnedHandle(name *uint16, access, shareMode, disposition uint32, sa *windows.SecurityAttributes, flags uint32) (windows.Handle, error) {
	if access&shareAccessRights != 0 {
		return createPinnedFileFn(name, access, shareMode, sa, disposition, flags, 0)
	}
	handle, err := createPinnedFileFn(name, access|windows.FILE_LIST_DIRECTORY, shareMode, sa, disposition, flags, 0)
	if err == nil || !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		return handle, err
	}
	handle, err = createPinnedFileFn(name, access|windows.FILE_TRAVERSE, shareMode, sa, disposition, flags, 0)
	if err == nil || !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		return handle, err
	}
	return createPinnedFileFn(name, access, shareMode, sa, disposition, flags, 0)
}

var (
	createPinnedFileFn = windows.CreateFile
	openReadHandle     = openReadFileHandle
	openProtectHandle  = openHandle
	validateFileHandle = validateHandle
	openReadRetryDelay = []time.Duration{
		5 * time.Millisecond,
		10 * time.Millisecond,
		20 * time.Millisecond,
		40 * time.Millisecond,
		80 * time.Millisecond,
	}
)

func CurrentSID() (*windows.SID, error) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return nil, err
	}
	return user.User.Sid.Copy()
}

func SecurityDescriptor() (*windows.SECURITY_DESCRIPTOR, error) {
	sid, err := CurrentSID()
	if err != nil {
		return nil, err
	}
	return windows.SecurityDescriptorFromString("O:" + sid.String() + "D:P(A;OICI;FA;;;" + sid.String() + ")(A;OICI;FA;;;SY)")
}

// PipeSecurityDescriptor deliberately grants only this user access. SYSTEM is
// not needed to serve an interactive user's local HTTP control endpoint.
func PipeSecurityDescriptor() (string, error) {
	sid, err := CurrentSID()
	if err != nil {
		return "", err
	}
	return "O:" + sid.String() + "D:P(A;;GA;;;" + sid.String() + ")", nil
}

func attributes() (*windows.SecurityAttributes, error) {
	sd, err := SecurityDescriptor()
	if err != nil {
		return nil, err
	}
	return &windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), SecurityDescriptor: sd}, nil
}

// win32ExtendedPath prefixes cleaned local absolute paths at or above 248
// bytes with \\?\ so Win32 file and security APIs succeed past MAX_PATH.
// Callers must validate that cleanPath is a cleaned local absolute path
// without a UNC prefix or alternate data stream separator before calling.
func win32ExtendedPath(cleanPath string) string {
	if len(cleanPath) < 248 || strings.HasPrefix(cleanPath, `\\?\`) {
		return cleanPath
	}
	return `\\?\` + cleanPath
}

func win32LocalExtendedPath(path string) (string, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	if strings.HasPrefix(absolute, `\\`) || hasUnsafeStreamSeparator(absolute) {
		return "", errors.New("private state requires a local filesystem path")
	}
	return win32ExtendedPath(absolute), nil
}

// pinParents rejects every reparse point and keeps each ancestor open without
// FILE_SHARE_DELETE until the target has been opened. A junction or parent
// rename therefore cannot redirect the path between validation and opening it.
func pinParents(path string) (func(), error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	if strings.HasPrefix(absolute, `\\`) || hasUnsafeStreamSeparator(absolute) {
		return nil, errors.New("private state requires a local filesystem path")
	}
	parent := filepath.Dir(absolute)
	var paths []string
	for {
		paths = append(paths, parent)
		next := filepath.Dir(parent)
		if next == parent {
			break
		}
		parent = next
	}
	handles := []windows.Handle{}
	closeAll := func() {
		for i := len(handles) - 1; i >= 0; i-- {
			_ = windows.CloseHandle(handles[i])
		}
	}
	for i := len(paths) - 1; i >= 0; i-- {
		name, err := windows.UTF16PtrFromString(win32ExtendedPath(paths[i]))
		if err != nil {
			closeAll()
			return nil, err
		}
		handle, err := createPinnedHandle(name, windows.FILE_READ_ATTRIBUTES, shareReadWrite, windows.OPEN_EXISTING, nil, windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT)
		if err != nil {
			closeAll()
			return nil, &os.PathError{Op: "open private ancestor", Path: paths[i], Err: err}
		}
		handles = append(handles, handle)
		var info windows.ByHandleFileInformation
		if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
			closeAll()
			return nil, err
		}
		if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
			closeAll()
			return nil, fmt.Errorf("private path has an unsafe ancestor (%s)", paths[i])
		}
	}
	return closeAll, nil
}

func openHandleWithShare(path string, access, shareMode, disposition uint32, sa *windows.SecurityAttributes) (*os.File, error) {
	closeParents, err := pinParents(path)
	if err != nil {
		return nil, err
	}
	defer closeParents()
	absolute, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	name, err := windows.UTF16PtrFromString(win32ExtendedPath(absolute))
	if err != nil {
		return nil, err
	}
	const openFlags = windows.FILE_FLAG_OPEN_REPARSE_POINT | windows.FILE_FLAG_BACKUP_SEMANTICS
	var handle windows.Handle
	if shareMode&windows.FILE_SHARE_DELETE == 0 {
		handle, err = createPinnedHandle(name, access|windows.READ_CONTROL, shareMode, disposition, sa, openFlags)
	} else {
		handle, err = windows.CreateFile(name, access|windows.READ_CONTROL, shareMode, sa, disposition, openFlags, 0)
	}
	if err != nil {
		return nil, &os.PathError{Op: "open private path", Path: path, Err: err}
	}
	return os.NewFile(uintptr(handle), path), nil
}

// openHandle opens a private directory, DACL-mutation target, or write/staging
// file without FILE_SHARE_DELETE so it remains pinned against concurrent rename
// or unlink while open.
func openHandle(path string, access, disposition uint32, sa *windows.SecurityAttributes) (*os.File, error) {
	return openHandleWithShare(path, access, shareReadWrite, disposition, sa)
}

// openReadFileHandle opens an existing regular file for read-only inspection or
// reading with FILE_SHARE_DELETE under pinned non-delete-shared ancestor
// directories so concurrent POSIX atomic replacements (FileRenameInfoEx) can
// unlink and replace the directory entry without failing with
// ERROR_ACCESS_DENIED while readers hold open handles. Write and DACL-mutation
// callers must use openHandle (without FILE_SHARE_DELETE).
func openReadFileHandle(path string, access, disposition uint32, sa *windows.SecurityAttributes) (*os.File, error) {
	return openHandleWithShare(path, access, shareAll, disposition, sa)
}

func validateHandle(file *os.File, kind string, ownerOnly bool) error {
	handle := windows.Handle(file.Fd())
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		return err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return errors.New("private path is a reparse point")
	}
	directory := info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0
	if (kind == "directory") != directory {
		return errors.New("private path type or link count is unsafe")
	}
	if !directory {
		if info.NumberOfLinks == 0 {
			return errUnlinkedRegularFile
		}
		if info.NumberOfLinks != 1 {
			return errors.New("private path type or link count is unsafe")
		}
	}
	sd, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return err
	}
	return validateDescriptor(sd, ownerOnly)
}

// privateOwner reports whether owner may own the current user's private path:
// the user, or BUILTIN\Administrators when the user is an administrator. That
// group owns what an elevated process creates (Run as administrator, the
// built-in Administrator), and an administrator can take ownership of any
// file, so accepting it trusts no other account. Git for Windows decides
// ownership the same way.
func privateOwner(owner, user *windows.SID) bool {
	return owner != nil && (windows.EqualSid(owner, user) ||
		owner.IsWellKnown(windows.WinBuiltinAdministratorsSid) && currentUserIsAdministrator())
}

// currentUserIsAdministrator reports whether this process's token, or the
// elevated token UAC links to it, has Administrators enabled.
var currentUserIsAdministrator = func() bool {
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
	defer linked.Close()
	member, err := linked.IsMember(administrators)
	return err == nil && member
}

func validateDescriptor(sd *windows.SECURITY_DESCRIPTOR, ownerOnly bool) error {
	user, err := CurrentSID()
	if err != nil {
		return err
	}
	owner, _, err := sd.Owner()
	if err != nil || !privateOwner(owner, user) {
		return errors.New("private path is not owned by the current user")
	}
	dacl, _, err := sd.DACL()
	if err != nil || dacl == nil {
		return errors.New("private path has no access restriction")
	}
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			return err
		}
		if ace.Header.AceFlags&windows.INHERIT_ONLY_ACE != 0 {
			continue
		}
		if ace.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE {
			continue
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			return errors.New("private path contains an unsupported permission entry")
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		if windows.EqualSid(sid, user) || sid.IsWellKnown(windows.WinLocalSystemSid) || sid.IsWellKnown(windows.WinBuiltinAdministratorsSid) {
			continue
		}
		mask := uint32(windows.GENERIC_ALL | windows.GENERIC_WRITE | windows.FILE_GENERIC_WRITE | windows.DELETE | windows.WRITE_DAC | windows.WRITE_OWNER | 0x40)
		// FILE_GENERIC_WRITE also contains READ_CONTROL and SYNCHRONIZE; those
		// alone do not grant write access and must remain valid for public Skills.
		mask &^= windows.READ_CONTROL | windows.SYNCHRONIZE
		if ownerOnly {
			mask = ^uint32(0)
		}
		if uint32(ace.Mask)&mask != 0 {
			// The SID names the account to remove; it is not secret.
			return fmt.Errorf("private path grants access to another user (%s)", sid.String())
		}
	}
	return nil
}

func openValidatedFileHandle(path string, access uint32, ownerOnly bool) (*os.File, error) {
	sharingAttempts := 0
	unlinkedAttempts := 0
	for {
		file, err := openReadHandle(path, access, windows.OPEN_EXISTING, nil)
		if err != nil {
			if !errors.Is(err, windows.ERROR_SHARING_VIOLATION) && !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
				return nil, err
			}
			if sharingAttempts >= len(openReadRetryDelay) {
				return nil, err
			}
			time.Sleep(openReadRetryDelay[sharingAttempts])
			sharingAttempts++
			continue
		}
		err = validateFileHandle(file, "file", ownerOnly)
		if err == nil {
			return file, nil
		}
		_ = file.Close()
		if !errors.Is(err, errUnlinkedRegularFile) {
			return nil, err
		}
		if unlinkedAttempts >= len(unlinkedOpenRetryDelays) {
			if _, lstatErr := os.Lstat(path); errors.Is(lstatErr, fs.ErrNotExist) {
				return nil, lstatErr
			}
			return nil, &os.PathError{Op: "open private path", Path: path, Err: errPrivateFileReplaced}
		}
		waitUnlinkedRetry(unlinkedOpenRetryDelays[unlinkedAttempts], time.Sleep)
		unlinkedAttempts++
	}
}

// CheckPath validates that path refers to a safe directory or single regular
// file owned by the current user without following a reparse point.
func CheckPath(path, kind string, ownerOnly bool) error {
	if kind != "file" && kind != "directory" {
		return errors.New("invalid private path kind")
	}
	if kind == "file" {
		file, err := openValidatedFileHandle(path, windows.FILE_READ_ATTRIBUTES, ownerOnly)
		if err != nil {
			return err
		}
		return file.Close()
	}
	file, err := openHandle(path, windows.FILE_READ_ATTRIBUTES, windows.OPEN_EXISTING, nil)
	if err != nil {
		return err
	}
	defer file.Close()
	return validateHandle(file, kind, ownerOnly)
}

// CheckFile validates the identity and ACL of an already opened object.
func CheckFile(file *os.File, kind string, ownerOnly bool) error {
	err := validateHandle(file, kind, ownerOnly)
	if errors.Is(err, errUnlinkedRegularFile) {
		return fs.ErrNotExist
	}
	return err
}

// OpenRead opens an existing regular file owned by the current user without
// following a reparse point, retrying briefly when concurrent atomic
// replacements or antivirus scans hold a transient lock or unlink the old
// directory entry during validation.
func OpenRead(path string, ownerOnly bool) (*os.File, error) {
	return openValidatedFileHandle(path, windows.GENERIC_READ, ownerOnly)
}

// hasProtectedOwnerOnlyDACL reports whether the object already carries a
// protected (non-inheriting) DACL granting access only to the current user,
// SYSTEM, or Administrators, without inherited ACEs from parent directories.
func hasProtectedOwnerOnlyDACL(handle windows.Handle) bool {
	user, err := CurrentSID()
	if err != nil {
		return false
	}
	sd, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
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
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			return false
		}
		if ace.Header.AceFlags&windows.INHERITED_ACE != 0 {
			return false
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			return false
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		if !windows.EqualSid(sid, user) &&
			!sid.IsWellKnown(windows.WinLocalSystemSid) &&
			!sid.IsWellKnown(windows.WinBuiltinAdministratorsSid) {
			return false
		}
	}
	return true
}

func EnsureDir(path string) error {
	if !filepath.IsAbs(path) {
		return errors.New("private directory must be absolute")
	}
	cleanPath := filepath.Clean(path)
	if strings.HasPrefix(cleanPath, `\\`) || hasUnsafeStreamSeparator(cleanPath) {
		return errors.New("private state requires a local filesystem path")
	}
	if _, err := os.Lstat(cleanPath); errors.Is(err, os.ErrNotExist) {
		parent := filepath.Dir(cleanPath)
		if parent == cleanPath {
			return err
		}
		if _, err := os.Lstat(parent); errors.Is(err, os.ErrNotExist) {
			if err := EnsureDir(parent); err != nil {
				return err
			}
		} else if err != nil {
			return err
		}
		release, err := pinParents(cleanPath)
		if err != nil {
			return err
		}
		defer release()
		sa, err := attributes()
		if err != nil {
			return err
		}
		name, err := windows.UTF16PtrFromString(win32ExtendedPath(cleanPath))
		if err != nil {
			return err
		}
		if err := windows.CreateDirectory(name, sa); err != nil && !errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
			return err
		}
	} else if err != nil {
		return err
	}
	file, err := openHandle(cleanPath, windows.FILE_READ_ATTRIBUTES|windows.WRITE_DAC, windows.OPEN_EXISTING, nil)
	if err != nil {
		return err
	}
	defer file.Close()
	if validateHandle(file, "directory", true) == nil && hasProtectedOwnerOnlyDACL(windows.Handle(file.Fd())) {
		return nil
	}
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(windows.Handle(file.Fd()), &info); err != nil {
		return err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 || info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return errors.New("private directory is unsafe")
	}
	sd, err := windows.GetSecurityInfo(windows.Handle(file.Fd()), windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION)
	if err != nil {
		return err
	}
	owner, _, err := sd.Owner()
	current, currentErr := CurrentSID()
	if err != nil || currentErr != nil || !privateOwner(owner, current) {
		return errors.New("private directory belongs to another user")
	}
	desired, err := SecurityDescriptor()
	if err != nil {
		return err
	}
	dacl, _, err := desired.DACL()
	if err != nil {
		return err
	}
	if err := windows.SetSecurityInfo(windows.Handle(file.Fd()), windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, dacl, nil); err != nil {
		return fmt.Errorf("protect private directory: %w", err)
	}
	return validateHandle(file, "directory", true)
}

func ensureParentDir(parent string) error {
	if err := CheckPath(parent, "directory", false); errors.Is(err, os.ErrNotExist) {
		return EnsureDir(parent)
	} else if err != nil {
		return err
	}
	return nil
}

// RemoveFileContext validates the parent directory and target file under pinned
// ancestor handles and unlinks the target strictly relative to a pinned os.Root.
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
	if err := CheckPath(parent, "directory", false); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	releaseParents, err := pinParents(cleanPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	defer releaseParents()

	parentInfo, err := os.Stat(parent)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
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
	if err := CheckPath(cleanPath, "file", true); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := root.Remove(base); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// ProtectDirectory applies EnsureDir to path and then gives each regular file
// directly inside it that this user owns the same protected owner-only DACL.
// Files that an earlier version wrote without one (Node's mode bits do nothing
// on Windows) would otherwise keep ACEs inherited from the user profile, and
// the daemon refuses to read them. Subdirectories are left to their owners.
func ProtectDirectory(path string) error {
	if err := EnsureDir(path); err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	entries, err := os.ReadDir(path)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if !entry.Type().IsRegular() {
			continue
		}
		file := filepath.Join(path, entry.Name())
		if err := ProtectFile(file); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("%s: %w", file, err)
		}
	}
	return nil
}

// ProtectFile tightens an existing regular file owned by the current user to a
// protected owner-only DACL. Reparse points, directories, hard-linked files,
// and files owned by another user are refused without modification.
func ProtectFile(path string) error {
	for attempt := 0; ; attempt++ {
		file, err := openProtectHandle(path, windows.FILE_READ_ATTRIBUTES|windows.WRITE_DAC, windows.OPEN_EXISTING, nil)
		if err != nil {
			return err
		}
		err = protectOpenedWindowsFile(file)
		_ = file.Close()
		if err == nil {
			return nil
		}
		if !errors.Is(err, errUnlinkedRegularFile) {
			return err
		}
		if attempt >= len(unlinkedOpenRetryDelays) {
			if _, lstatErr := os.Lstat(path); errors.Is(lstatErr, fs.ErrNotExist) {
				return lstatErr
			}
			return &os.PathError{Op: "protect private file", Path: path, Err: errPrivateFileReplaced}
		}
		waitUnlinkedRetry(unlinkedOpenRetryDelays[attempt], time.Sleep)
	}
}

func protectOpenedWindowsFile(file *os.File) error {
	handle := windows.Handle(file.Fd())
	if err := validateHandle(file, "file", true); err == nil {
		if hasProtectedOwnerOnlyDACL(handle) {
			return nil
		}
	} else if errors.Is(err, errUnlinkedRegularFile) {
		return errUnlinkedRegularFile
	}
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		return err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return errors.New("private path is a reparse point")
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 {
		return errors.New("private path type or link count is unsafe")
	}
	if info.NumberOfLinks == 0 {
		return errUnlinkedRegularFile
	}
	if info.NumberOfLinks != 1 {
		return errors.New("private path type or link count is unsafe")
	}
	sd, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION)
	if err != nil {
		return err
	}
	owner, _, err := sd.Owner()
	current, currentErr := CurrentSID()
	if err != nil || currentErr != nil || !privateOwner(owner, current) {
		return errors.New("private file belongs to another user")
	}
	desired, err := SecurityDescriptor()
	if err != nil {
		return err
	}
	dacl, _, err := desired.DACL()
	if err != nil {
		return err
	}
	if err := windows.SetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, dacl, nil); err != nil {
		return fmt.Errorf("protect private file: %w", err)
	}
	return validateHandle(file, "file", true)
}

func openWrite(path string, exclusive bool) (*os.File, error) {
	sa, err := attributes()
	if err != nil {
		return nil, err
	}
	disposition := uint32(windows.OPEN_ALWAYS)
	if exclusive {
		disposition = windows.CREATE_NEW
	}
	file, err := openHandle(path, windows.GENERIC_WRITE|windows.FILE_READ_ATTRIBUTES, disposition, sa)
	if err != nil {
		return nil, err
	}
	if err := validateHandle(file, "file", true); err != nil {
		file.Close()
		return nil, err
	}
	if !exclusive {
		if _, err := file.Seek(0, 2); err != nil {
			file.Close()
			return nil, err
		}
	}
	return file, nil
}
func OpenLog(path string) (*os.File, error) { return openWrite(path, false) }
