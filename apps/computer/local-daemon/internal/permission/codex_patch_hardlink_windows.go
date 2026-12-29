//go:build windows

package permission

import (
	"errors"
	"os"

	"golang.org/x/sys/windows"
)

var codexPatchGetFileInfoByHandle = windows.GetFileInformationByHandle

// fileLinkCountOS returns the NTFS link count (NumberOfLinks) for an existing
// non-directory target using GetFileInformationByHandle without following
// reparse points. Directories return (1, nil) because link-count guards apply
// strictly to non-directory files; missing files return (0, os.ErrNotExist);
// reparse points or unexpected inspection failures return a non-nil error.
func fileLinkCountOS(target string, info os.FileInfo) (int64, error) {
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
	if err := codexPatchGetFileInfoByHandle(handle, &byHandle); err != nil {
		return 0, err
	}
	if byHandle.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return 0, errors.New("reparse point")
	}
	if byHandle.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 {
		return 0, errors.New("unexpected directory handle")
	}
	return int64(byHandle.NumberOfLinks), nil
}

// codexPatchTargetSafeLinkCount verifies that an existing non-directory patch
// target on Windows is neither a reparse point nor a multi-link NTFS hardlink
// (NumberOfLinks == 1). Missing files return true so patch creation works;
// any unexpected inspection failure fails closed.
func codexPatchTargetSafeLinkCount(target string, info os.FileInfo) bool {
	if info == nil {
		return false
	}
	if info.IsDir() {
		return true
	}
	links, err := fileLinkCountOS(target, info)
	if err != nil {
		return errors.Is(err, os.ErrNotExist)
	}
	return links == 1
}
