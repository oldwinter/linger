//go:build windows

package precheck

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"
)

var precheckGetFileInfoByHandle = windows.GetFileInformationByHandle

func defaultConfineFS() confineFS {
	return confineFS{
		rejectSymlinks:       true,
		checkWindowsDotSpace: true,
		evalSymlinks:         filepath.EvalSymlinks,
		stat:                 os.Stat,
		inspectNoFollow:      inspectPathNoFollowWindows,
	}
}

func windowsConfineOpenPath(target string) (string, error) {
	if target == "" || strings.ContainsRune(target, '\x00') {
		return "", errors.New("invalid Windows confinement path")
	}
	if !strings.HasPrefix(target, `\\?\`) && !strings.HasPrefix(target, `//?/`) {
		if !filepath.IsAbs(target) {
			abs, err := filepath.Abs(target)
			if err != nil {
				return "", err
			}
			target = abs
		}
	}
	return formatWindowsExtendedPath(target)
}

// inspectPathNoFollowWindows inspects target without traversing reparse points
// using CreateFileW(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
// on an unconditional extended-length NT path (`\\?\...`) plus
// GetFileInformationByHandle and os.Lstat.
//
// Only a genuine ERROR_FILE_NOT_FOUND (confirmed by GetFileAttributesW) is
// reported as exists=false. ERROR_PATH_NOT_FOUND and all other errors fail
// closed by returning a non-nil error.
func inspectPathNoFollowWindows(target string) (confinePathEntry, error) {
	openPath, err := windowsConfineOpenPath(target)
	if err != nil {
		return confinePathEntry{}, err
	}
	utf16Path, err := windows.UTF16PtrFromString(openPath)
	if err != nil {
		return confinePathEntry{}, err
	}
	handle, err := windows.CreateFile(
		utf16Path,
		0,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS,
		0,
	)
	if err != nil {
		if errors.Is(err, windows.ERROR_FILE_NOT_FOUND) {
			if _, attrErr := windows.GetFileAttributes(utf16Path); attrErr != nil && errors.Is(attrErr, windows.ERROR_FILE_NOT_FOUND) {
				return confinePathEntry{exists: false}, nil
			}
			return confinePathEntry{}, errors.New("path existence could not be verified safely")
		}
		return confinePathEntry{}, err
	}
	defer func() { _ = windows.CloseHandle(handle) }()

	var byHandle windows.ByHandleFileInformation
	if err := precheckGetFileInfoByHandle(handle, &byHandle); err != nil {
		return confinePathEntry{}, err
	}
	isDir := byHandle.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0
	if byHandle.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return confinePathEntry{
			exists:    true,
			isReparse: true,
			isDir:     isDir,
			linkCount: int64(byHandle.NumberOfLinks),
		}, nil
	}

	fileType, err := windows.GetFileType(handle)
	if err != nil || fileType != windows.FILE_TYPE_DISK {
		return confinePathEntry{}, errors.New("non-disk Windows path is forbidden inside workspace grant")
	}

	// Defense-in-depth cross-check via os.Lstat for ModeSymlink / ModeIrregular
	// and Win32 FILE_ATTRIBUTE_REPARSE_POINT.
	linfo, lerr := os.Lstat(openPath)
	if lerr != nil || linfo == nil {
		return confinePathEntry{}, errors.New("path metadata could not be verified safely")
	}
	isReparse := linfo.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0
	if attr, ok := linfo.Sys().(*syscall.Win32FileAttributeData); ok && attr != nil {
		if attr.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			isReparse = true
		}
	}

	return confinePathEntry{
		exists:    true,
		isReparse: isReparse,
		isSymlink: linfo.Mode()&os.ModeSymlink != 0,
		isDir:     isDir,
		linkCount: int64(byHandle.NumberOfLinks),
	}, nil
}
