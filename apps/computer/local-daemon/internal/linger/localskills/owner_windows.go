//go:build windows

package localskills

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"unsafe"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/sys/windows"
)

const (
	pinnedAncestorShareMode      = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE
	pinnedAncestorOpenFlags      = windows.FILE_FLAG_BACKUP_SEMANTICS | windows.FILE_FLAG_OPEN_REPARSE_POINT
	pinnedAncestorListAccess     = windows.FILE_LIST_DIRECTORY | windows.FILE_READ_ATTRIBUTES
	pinnedAncestorTraverseAccess = windows.FILE_TRAVERSE | windows.FILE_READ_ATTRIBUTES
)

var (
	createPinnedAncestorFile  = windows.CreateFile
	getPinnedAncestorInfo     = windows.GetFileInformationByHandle
	closePinnedAncestorHandle = windows.CloseHandle
)

type skillDir struct {
	path string
	file *os.File
}

func win32ExtendedPath(cleanPath string) string {
	if len(cleanPath) < 248 || strings.HasPrefix(cleanPath, `\\?\`) {
		return cleanPath
	}
	return `\\?\` + cleanPath
}

func hasUnsafeWindowsStreamSeparator(cleanPath string) bool {
	volume := filepath.VolumeName(cleanPath)
	return strings.Contains(strings.TrimPrefix(cleanPath, volume), ":")
}

func ntErrorToErrno(err error) error {
	var status windows.NTStatus
	if errors.As(err, &status) {
		return status.Errno()
	}
	return err
}

// openPinnedWindowsAncestor opens an ancestor directory without
// FILE_SHARE_DELETE using a directory right that engages
// ntoskrnl!IoCheckShareAccess. It requests FILE_LIST_DIRECTORY first and falls
// back to FILE_TRAVERSE only on ERROR_ACCESS_DENIED. It never falls back to
// FILE_READ_ATTRIBUTES alone because metadata-only handles bypass share-mode
// enforcement.
func openPinnedWindowsAncestor(name *uint16) (windows.Handle, error) {
	handle, err := createPinnedAncestorFile(
		name,
		pinnedAncestorListAccess,
		pinnedAncestorShareMode,
		nil,
		windows.OPEN_EXISTING,
		pinnedAncestorOpenFlags,
		0,
	)
	if err == nil || !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		return handle, err
	}
	return createPinnedAncestorFile(
		name,
		pinnedAncestorTraverseAccess,
		pinnedAncestorShareMode,
		nil,
		windows.OPEN_EXISTING,
		pinnedAncestorOpenFlags,
		0,
	)
}

// pinWindowsAncestors opens each ancestor directory of absolute without
// FILE_SHARE_DELETE and verifies it is a non-reparse directory so an ancestor
// cannot be replaced with a junction or symlink while opening the target.
func pinWindowsAncestors(absolute string) (func(), error) {
	clean := filepath.Clean(absolute)
	var ancestors []string
	for parent := filepath.Dir(clean); parent != clean; {
		ancestors = append(ancestors, parent)
		next := filepath.Dir(parent)
		if next == parent {
			break
		}
		parent = next
	}
	handles := make([]windows.Handle, 0, len(ancestors))
	var closeOnce sync.Once
	closeAll := func() {
		closeOnce.Do(func() {
			for i := len(handles) - 1; i >= 0; i-- {
				_ = closePinnedAncestorHandle(handles[i])
			}
			handles = nil
		})
	}
	for i := len(ancestors) - 1; i >= 0; i-- {
		name, err := windows.UTF16PtrFromString(win32ExtendedPath(ancestors[i]))
		if err != nil {
			closeAll()
			return nil, err
		}
		handle, err := openPinnedWindowsAncestor(name)
		if err != nil {
			closeAll()
			return nil, &os.PathError{Op: "open", Path: ancestors[i], Err: err}
		}
		handles = append(handles, handle)
		var info windows.ByHandleFileInformation
		if err := getPinnedAncestorInfo(handle, &info); err != nil {
			closeAll()
			return nil, err
		}
		if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			closeAll()
			return nil, &catalogError{Code: "LOCAL_SKILL_SYMLINK_UNSUPPORTED", Message: "Local Skill contains a symbolic link"}
		}
		if info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
			closeAll()
			return nil, &catalogError{Code: "LOCAL_SKILL_UNSAFE_PATH", Message: "Skill source resolves outside an allowed Skill root"}
		}
	}
	return closeAll, nil
}

func openSkillDir(path string, _ int) (*skillDir, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	if strings.HasPrefix(absolute, `\\`) || hasUnsafeWindowsStreamSeparator(absolute) {
		return nil, &catalogError{Code: "LOCAL_SKILL_UNSAFE_PATH", Message: "Skill source resolves outside an allowed Skill root"}
	}
	closeParents, err := pinWindowsAncestors(absolute)
	if err != nil {
		return nil, err
	}
	defer closeParents()

	name, err := windows.UTF16PtrFromString(win32ExtendedPath(absolute))
	if err != nil {
		return nil, err
	}
	handle, err := windows.CreateFile(
		name,
		windows.FILE_GENERIC_READ,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	var byHandle windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &byHandle); err != nil {
		_ = windows.CloseHandle(handle)
		return nil, err
	}
	if byHandle.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		_ = windows.CloseHandle(handle)
		return nil, &catalogError{Code: "LOCAL_SKILL_SYMLINK_UNSUPPORTED", Message: "Local Skill contains a symbolic link"}
	}
	if byHandle.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
		_ = windows.CloseHandle(handle)
		return nil, &catalogError{Code: "LOCAL_SKILL_SPECIAL_FILE_UNSUPPORTED", Message: "Local Skill contains an unsupported file type"}
	}
	file := os.NewFile(uintptr(handle), path)
	if err := privatefs.CheckFile(file, "directory", false); err != nil {
		_ = file.Close()
		return nil, &catalogError{Code: "LOCAL_SKILL_PERMISSIONS_UNSAFE", Message: "Local Skill ownership or permissions are unsafe"}
	}
	return &skillDir{path: path, file: file}, nil
}

func (d *skillDir) Close() error { return d.file.Close() }

func (d *skillDir) ReadDir() ([]os.DirEntry, error) {
	return d.readDirBounded(maxLocalSkillScanEntries)
}

func (d *skillDir) readDirBounded(maxEntries int) ([]os.DirEntry, error) {
	return readSkillDirEntriesBounded(d.file, maxEntries)
}

func (d *skillDir) openChild(name string, _ int) (*os.File, *skillDir, fs.FileInfo, error) {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `/\:`) || strings.ContainsRune(name, 0) {
		return nil, nil, nil, &catalogError{Code: "LOCAL_SKILL_PATH_UNSAFE", Message: "Local Skill contains an unsafe path"}
	}
	ntName, err := windows.NewNTUnicodeString(name)
	if err != nil {
		return nil, nil, nil, err
	}
	rawConn, err := d.file.SyscallConn()
	if err != nil {
		return nil, nil, nil, err
	}
	var (
		handle  windows.Handle
		openErr error
	)
	controlErr := rawConn.Control(func(dirFD uintptr) {
		oa := &windows.OBJECT_ATTRIBUTES{
			RootDirectory: windows.Handle(dirFD),
			ObjectName:    ntName,
			Attributes:    windows.OBJ_CASE_INSENSITIVE,
		}
		oa.Length = uint32(unsafe.Sizeof(*oa))
		var iosb windows.IO_STATUS_BLOCK
		openErr = windows.NtCreateFile(
			&handle,
			windows.FILE_GENERIC_READ,
			oa,
			&iosb,
			nil,
			windows.FILE_ATTRIBUTE_NORMAL,
			windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE,
			windows.FILE_OPEN,
			windows.FILE_SYNCHRONOUS_IO_NONALERT|windows.FILE_OPEN_FOR_BACKUP_INTENT|windows.FILE_OPEN_REPARSE_POINT,
			0,
			0,
		)
		runtime.KeepAlive(ntName)
	})
	if controlErr != nil {
		return nil, nil, nil, controlErr
	}
	childPath := filepath.Join(d.path, name)
	if openErr != nil {
		return nil, nil, nil, &os.PathError{Op: "openat", Path: childPath, Err: ntErrorToErrno(openErr)}
	}
	var byHandle windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &byHandle); err != nil {
		_ = windows.CloseHandle(handle)
		return nil, nil, nil, err
	}
	if byHandle.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		_ = windows.CloseHandle(handle)
		return nil, nil, nil, &catalogError{Code: "LOCAL_SKILL_SYMLINK_UNSUPPORTED", Message: "Local Skill contains a symbolic link"}
	}
	file := os.NewFile(uintptr(handle), childPath)
	isDir := byHandle.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0
	kind := "file"
	if isDir {
		kind = "directory"
	}
	if err := privatefs.CheckFile(file, kind, false); err != nil {
		_ = file.Close()
		return nil, nil, nil, &catalogError{Code: "LOCAL_SKILL_PERMISSIONS_UNSAFE", Message: "Local Skill ownership or permissions are unsafe"}
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, nil, nil, err
	}
	if isDir {
		return nil, &skillDir{path: childPath, file: file}, info, nil
	}
	if !info.Mode().IsRegular() {
		_ = file.Close()
		return nil, nil, nil, &catalogError{Code: "LOCAL_SKILL_SPECIAL_FILE_UNSUPPORTED", Message: "Local Skill contains an unsupported file type"}
	}
	return file, nil, info, nil
}

func (d *skillDir) openChildFile(name string, currentUID int) (*os.File, fs.FileInfo, error) {
	file, subDir, info, err := d.openChild(name, currentUID)
	if err != nil {
		return nil, nil, err
	}
	if subDir != nil {
		_ = subDir.Close()
		return nil, nil, &catalogError{Code: "LOCAL_SKILL_SPECIAL_FILE_UNSUPPORTED", Message: "Local Skill contains an unsupported file type"}
	}
	return file, info, nil
}

func (d *skillDir) statChildAttributes(name string) (uint32, bool) {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `/\:`) || strings.ContainsRune(name, 0) {
		return 0, false
	}
	ntName, err := windows.NewNTUnicodeString(name)
	if err != nil {
		return 0, false
	}
	rawConn, err := d.file.SyscallConn()
	if err != nil {
		return 0, false
	}
	var (
		handle  windows.Handle
		openErr error
	)
	if controlErr := rawConn.Control(func(dirFD uintptr) {
		oa := &windows.OBJECT_ATTRIBUTES{
			RootDirectory: windows.Handle(dirFD),
			ObjectName:    ntName,
			Attributes:    windows.OBJ_CASE_INSENSITIVE,
		}
		oa.Length = uint32(unsafe.Sizeof(*oa))
		var iosb windows.IO_STATUS_BLOCK
		openErr = windows.NtCreateFile(
			&handle,
			windows.FILE_READ_ATTRIBUTES|windows.SYNCHRONIZE,
			oa,
			&iosb,
			nil,
			windows.FILE_ATTRIBUTE_NORMAL,
			windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
			windows.FILE_OPEN,
			windows.FILE_SYNCHRONOUS_IO_NONALERT|windows.FILE_OPEN_FOR_BACKUP_INTENT|windows.FILE_OPEN_REPARSE_POINT,
			0,
			0,
		)
		runtime.KeepAlive(ntName)
	}); controlErr != nil || openErr != nil {
		return 0, false
	}
	defer windows.CloseHandle(handle)
	var byHandle windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &byHandle); err != nil {
		return 0, false
	}
	return byHandle.FileAttributes, true
}

func (d *skillDir) hasRegularFile(name string) bool {
	attrs, ok := d.statChildAttributes(name)
	return ok && attrs&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DIRECTORY) == 0
}

func (d *skillDir) hasLinkEntry(name string) bool {
	attrs, ok := d.statChildAttributes(name)
	return ok && attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0
}

func openSkillFile(path string, currentUID int) (*os.File, fs.FileInfo, error) {
	dir, err := openSkillDir(filepath.Dir(path), currentUID)
	if err != nil {
		return nil, nil, err
	}
	defer dir.Close()
	return dir.openChildFile(filepath.Base(path), currentUID)
}

func skillFileExecutable(filePath string, _ fs.FileInfo, content []byte) bool {
	return isScriptOrExecutableFile(filePath, content)
}
