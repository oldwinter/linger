//go:build windows

package permission

import (
	"errors"
	"os"

	"golang.org/x/sys/windows"
)

var codexPatchGetFileInfoByHandle = windows.GetFileInformationByHandle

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
	utf16Path, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return false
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
		return errors.Is(err, os.ErrNotExist) ||
			errors.Is(err, windows.ERROR_FILE_NOT_FOUND) ||
			errors.Is(err, windows.ERROR_PATH_NOT_FOUND)
	}
	defer func() { _ = windows.CloseHandle(handle) }()

	var byHandle windows.ByHandleFileInformation
	if err := codexPatchGetFileInfoByHandle(handle, &byHandle); err != nil {
		return false
	}
	if byHandle.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return false
	}
	if byHandle.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 {
		return false
	}
	return byHandle.NumberOfLinks == 1
}
