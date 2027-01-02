//go:build windows

package reminder

import (
	"errors"
	"io"
	"os"

	"golang.org/x/sys/windows"
)

var precheckGetFileInfoByHandle = windows.GetFileInformationByHandle

func precheckFileLinkCount(target string, info os.FileInfo) (uint64, error) {
	if info == nil {
		return 0, errors.New("missing file info")
	}
	if info.IsDir() {
		return 1, nil
	}
	utf16Path, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return 0, err
	}
	handle, err := windows.CreateFile(
		utf16Path,
		0,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) ||
			errors.Is(err, windows.ERROR_FILE_NOT_FOUND) ||
			errors.Is(err, windows.ERROR_PATH_NOT_FOUND) {
			return 0, os.ErrNotExist
		}
		return 0, err
	}
	defer func() { _ = windows.CloseHandle(handle) }()

	var byHandle windows.ByHandleFileInformation
	if err := precheckGetFileInfoByHandle(handle, &byHandle); err != nil {
		return 0, err
	}
	if byHandle.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return 0, errors.New("reparse point is forbidden in confined workspace")
	}
	if byHandle.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 {
		return 0, errors.New("unexpected directory handle")
	}
	return uint64(byHandle.NumberOfLinks), nil
}

func isPrecheckReparsePoint(target string, info os.FileInfo) bool {
	if info == nil || info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
		return true
	}
	utf16Path, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return true
	}
	handle, err := windows.CreateFile(
		utf16Path,
		0,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) ||
			errors.Is(err, windows.ERROR_FILE_NOT_FOUND) ||
			errors.Is(err, windows.ERROR_PATH_NOT_FOUND) {
			return false
		}
		return true
	}
	defer func() { _ = windows.CloseHandle(handle) }()

	var byHandle windows.ByHandleFileInformation
	if err := precheckGetFileInfoByHandle(handle, &byHandle); err != nil {
		return true
	}
	return byHandle.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0
}

func precheckVerifyRegularSingleLinkControlFile(target string, info os.FileInfo) bool {
	if info == nil || info.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(target, info) || !info.Mode().IsRegular() {
		return false
	}
	links, err := precheckFileLinkCount(target, info)
	if errors.Is(err, os.ErrNotExist) {
		return true
	}
	return err == nil && links == 1
}

func verifyExistingRegularSingleLinkFile(target string) error {
	info, err := os.Lstat(target)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(target, info) || !info.Mode().IsRegular() {
		return errors.New("not a regular file")
	}
	links, err := precheckFileLinkCount(target, info)
	if err != nil {
		return err
	}
	if links != 1 {
		return errors.New("hard-link file is forbidden")
	}
	return nil
}

func readBoundedRegularSingleLinkFile(target string, maxBytes int64) ([]byte, error) {
	utf16Path, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return nil, err
	}
	handle, err := windows.CreateFile(
		utf16Path,
		windows.GENERIC_READ,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		return nil, err
	}
	fileType, typeErr := windows.GetFileType(handle)
	if typeErr != nil || fileType != windows.FILE_TYPE_DISK {
		_ = windows.CloseHandle(handle)
		return nil, errors.New("not a regular file")
	}
	var byHandle windows.ByHandleFileInformation
	if err := precheckGetFileInfoByHandle(handle, &byHandle); err != nil {
		_ = windows.CloseHandle(handle)
		return nil, err
	}
	if byHandle.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 ||
		byHandle.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 {
		_ = windows.CloseHandle(handle)
		return nil, errors.New("not a regular file")
	}
	if byHandle.NumberOfLinks != 1 {
		_ = windows.CloseHandle(handle)
		return nil, errors.New("hard-link file is forbidden")
	}
	fileSize := (int64(byHandle.FileSizeHigh) << 32) | int64(byHandle.FileSizeLow)
	if fileSize < 0 || fileSize > maxBytes {
		_ = windows.CloseHandle(handle)
		return nil, errors.New("metadata file exceeds size limit")
	}
	f := os.NewFile(uintptr(handle), target)
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, errors.New("metadata file exceeds size limit")
	}
	return data, nil
}
