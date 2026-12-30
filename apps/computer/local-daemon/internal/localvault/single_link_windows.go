//go:build windows

package localvault

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"
)

type windowsFileLinkQuery struct {
	getFileType func(windows.Handle) (uint32, error)
	getFileInfo func(windows.Handle, *windows.ByHandleFileInformation) error
}

var defaultWindowsFileLinkQuery = windowsFileLinkQuery{
	getFileType: windows.GetFileType,
	getFileInfo: windows.GetFileInformationByHandle,
}

// singleLinkFile reports whether file refers to a single-link regular disk
// file with no reparse-point, directory, or device attributes. It queries the
// already-open Win32 handle via GetFileType and GetFileInformationByHandle to
// avoid path-based TOCTOU races and fails closed on any error.
func singleLinkFile(file *os.File) bool {
	return checkSingleLinkFile(file, func(f *os.File) (openFileLinkState, error) {
		return inspectWindowsFileLinkState(f, defaultWindowsFileLinkQuery)
	})
}

func inspectWindowsFileLinkState(file *os.File, query windowsFileLinkQuery) (openFileLinkState, error) {
	if file == nil || query.getFileType == nil || query.getFileInfo == nil {
		return openFileLinkState{}, errors.New("windows file link inspection is unavailable")
	}
	rawConn, err := file.SyscallConn()
	if err != nil {
		return openFileLinkState{}, err
	}
	var (
		state    openFileLinkState
		queryErr error
	)
	if err := rawConn.Control(func(fd uintptr) {
		state, queryErr = inspectWindowsHandleLinkState(windows.Handle(fd), query)
	}); err != nil {
		return openFileLinkState{}, err
	}
	return state, queryErr
}

func inspectWindowsHandleLinkState(handle windows.Handle, query windowsFileLinkQuery) (openFileLinkState, error) {
	if handle == 0 || handle == windows.InvalidHandle {
		return openFileLinkState{}, windows.ERROR_INVALID_HANDLE
	}
	if query.getFileType == nil || query.getFileInfo == nil {
		return openFileLinkState{}, errors.New("windows handle link query is unavailable")
	}
	fileType, err := query.getFileType(handle)
	if err != nil {
		return openFileLinkState{}, err
	}
	var bhfi windows.ByHandleFileInformation
	if err := query.getFileInfo(handle, &bhfi); err != nil {
		return openFileLinkState{}, err
	}
	return classifyWindowsHandleLinkState(fileType, bhfi.FileAttributes, bhfi.NumberOfLinks), nil
}

func isSingleLinkCandidateInRoot(root *os.Root, relPath string, info os.FileInfo) bool {
	if info == nil || !info.Mode().IsRegular() || isFileInfoLinkOrReparse(info) {
		return false
	}
	return verifySingleLinkHandleInRoot(root, relPath) == nil
}

func win32LocalExtendedPath(raw string) (string, error) {
	cleaned := filepath.Clean(raw)
	if cleaned == "" || strings.IndexByte(cleaned, 0) >= 0 {
		return "", errors.New("invalid Windows local path")
	}
	if strings.HasPrefix(cleaned, `\\`) {
		return "", errors.New("network UNC paths are not allowed")
	}
	if len(cleaned) < 3 || !hasASCIIDrivePrefix(cleaned) || cleaned[2] != '\\' {
		return "", errors.New("windows local path must include drive prefix")
	}
	if strings.Contains(cleaned[2:], ":") {
		return "", errors.New("colon outside drive prefix is not allowed")
	}
	return `\\?\` + cleaned, nil
}

func isFileInfoReparsePoint(info os.FileInfo) bool {
	if info == nil {
		return true
	}
	if isModeLinkOrIrregular(info.Mode()) {
		return true
	}
	if attr, ok := info.Sys().(*syscall.Win32FileAttributeData); ok && attr != nil {
		return attr.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0
	}
	if byHandle, ok := info.Sys().(*windows.ByHandleFileInformation); ok && byHandle != nil {
		return byHandle.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0
	}
	return false
}

func isPathReparsePoint(target string, info os.FileInfo) bool {
	if info != nil && isFileInfoReparsePoint(info) {
		return true
	}
	if target == "" {
		return false
	}
	queryPath := target
	if extPath, err := win32LocalExtendedPath(target); err == nil {
		queryPath = extPath
	}
	utf16Path, err := windows.UTF16PtrFromString(queryPath)
	if err != nil {
		return true
	}
	attrs, err := windows.GetFileAttributes(utf16Path)
	if err != nil {
		return true
	}
	var mode os.FileMode
	if info != nil {
		mode = info.Mode()
	}
	reparse, _ := classifyWindowsMountAttributes(mode, attrs, nil)
	return reparse
}

func isRootDirEntryReparse(root *os.Root, relPath string, d fs.DirEntry) bool {
	if d == nil || isModeLinkOrIrregular(d.Type()) {
		return true
	}
	info, err := d.Info()
	if err != nil || isFileInfoReparsePoint(info) {
		return true
	}
	if root != nil && relPath != "" && relPath != "." {
		if linfo, lerr := root.Lstat(relPath); lerr != nil || isFileInfoReparsePoint(linfo) {
			return true
		}
	}
	return false
}

func finalPathFromWindowsHandle(handle windows.Handle) (string, error) {
	if handle == 0 || handle == windows.InvalidHandle {
		return "", windows.ERROR_INVALID_HANDLE
	}
	fileType, err := windows.GetFileType(handle)
	if err != nil {
		return "", err
	}
	if fileType != windows.FILE_TYPE_DISK {
		return "", errors.New("resolved windows handle is not a disk file or directory")
	}

	const maxPathUTF16 = 32768
	buf := make([]uint16, 1024)
	for range 3 {
		// 0 = FILE_NAME_NORMALIZED | VOLUME_NAME_DOS.
		n, err := windows.GetFinalPathNameByHandle(handle, &buf[0], uint32(len(buf)), 0)
		if err != nil {
			return "", err
		}
		if n == 0 {
			return "", errors.New("resolved windows final path is empty")
		}
		if n < uint32(len(buf)) {
			normalized, normErr := normalizeWindowsFinalPath(windows.UTF16ToString(buf[:n]))
			if normErr != nil {
				return "", normErr
			}
			return filepath.Clean(normalized), nil
		}
		if n > maxPathUTF16 {
			return "", errors.New("resolved windows final path is too long")
		}
		nextSize := int(n)
		if nextSize <= len(buf) {
			nextSize = min(len(buf)*2, maxPathUTF16)
		}
		buf = make([]uint16, nextSize)
	}
	return "", errors.New("resolved windows final path exceeded retry limit")
}

func resolveFinalMountRootPath(target string) (string, error) {
	if target == "" {
		return "", os.ErrNotExist
	}
	extPath, err := win32LocalExtendedPath(target)
	if err != nil {
		return "", err
	}
	utf16Path, err := windows.UTF16PtrFromString(extPath)
	if err != nil {
		return "", err
	}
	handle, err := windows.CreateFile(
		utf16Path,
		0,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS,
		0,
	)
	if err != nil {
		return "", err
	}
	defer windows.CloseHandle(handle)
	return finalPathFromWindowsHandle(handle)
}

func isNonSymlinkReparsePoint(target string, info os.FileInfo) bool {
	return isPathReparsePoint(target, info)
}

func dirIdentityFromFileInfo(info os.FileInfo) (rootDirIdentity, bool) {
	if info == nil || !info.IsDir() || isFileInfoLinkOrReparse(info) {
		return rootDirIdentity{}, false
	}
	if byHandle, ok := info.Sys().(*windows.ByHandleFileInformation); ok && byHandle != nil {
		id, err := classifyWindowsOpenedRootHandle(
			windows.FILE_TYPE_DISK,
			byHandle.FileAttributes,
			byHandle.VolumeSerialNumber,
			byHandle.FileIndexHigh,
			byHandle.FileIndexLow,
		)
		if err == nil {
			return id, true
		}
	}
	return rootDirIdentity{}, false
}

func inspectOpenedRootDirHandle(dirFile *os.File) (rootDirIdentity, string, os.FileInfo, error) {
	if dirFile == nil {
		return rootDirIdentity{}, "", nil, errors.New("nil directory handle")
	}
	info, err := dirFile.Stat()
	if err != nil {
		return rootDirIdentity{}, "", nil, err
	}
	rawConn, err := dirFile.SyscallConn()
	if err != nil {
		return rootDirIdentity{}, "", nil, err
	}
	var (
		id        rootDirIdentity
		finalPath string
		queryErr  error
	)
	if ctrlErr := rawConn.Control(func(fd uintptr) {
		handle := windows.Handle(fd)
		if handle == 0 || handle == windows.InvalidHandle {
			queryErr = windows.ERROR_INVALID_HANDLE
			return
		}
		fileType, typeErr := windows.GetFileType(handle)
		if typeErr != nil {
			queryErr = typeErr
			return
		}
		var bhfi windows.ByHandleFileInformation
		if infoErr := windows.GetFileInformationByHandle(handle, &bhfi); infoErr != nil {
			queryErr = infoErr
			return
		}
		id, queryErr = classifyWindowsOpenedRootHandle(
			fileType,
			bhfi.FileAttributes,
			bhfi.VolumeSerialNumber,
			bhfi.FileIndexHigh,
			bhfi.FileIndexLow,
		)
		if queryErr != nil {
			return
		}
		finalPath, queryErr = finalPathFromWindowsHandle(handle)
	}); ctrlErr != nil {
		return rootDirIdentity{}, "", nil, ctrlErr
	}
	if queryErr != nil {
		return rootDirIdentity{}, "", nil, queryErr
	}
	return id, finalPath, info, nil
}

func verifyOpenedFileFinalPath(file *os.File, canonicalRoot string) error {
	if file == nil {
		return errors.New("nil file handle")
	}
	rawConn, err := file.SyscallConn()
	if err != nil {
		return err
	}
	var (
		finalPath string
		queryErr  error
	)
	if ctrlErr := rawConn.Control(func(fd uintptr) {
		finalPath, queryErr = finalPathFromWindowsHandle(windows.Handle(fd))
	}); ctrlErr != nil {
		return ctrlErr
	}
	if queryErr != nil {
		return queryErr
	}
	if _, ok := relativePathWithinRootFold(canonicalRoot, finalPath, true); !ok {
		return errors.New("opened file final path escapes vault root")
	}
	return nil
}

func isAllowedMountAncestorSymlink(_ string) bool {
	return false
}
