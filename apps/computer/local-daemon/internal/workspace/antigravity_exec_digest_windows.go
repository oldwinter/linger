//go:build windows

package workspace

import (
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

func isWindowsPipeOrDevicePath(path string) bool {
	lower := strings.ToLower(strings.ReplaceAll(path, "/", `\`))
	if strings.HasPrefix(lower, `\\.\`) || strings.HasPrefix(lower, `\\?\pipe\`) || strings.HasPrefix(lower, `\\?\globalroot\`) {
		return true
	}
	if strings.HasPrefix(lower, `\\`) && !strings.HasPrefix(lower, `\\?\`) {
		parts := strings.Split(strings.TrimPrefix(lower, `\\`), `\`)
		if len(parts) >= 2 && parts[1] == "pipe" {
			return true
		}
	}
	return false
}

// openNonBlockingRegularExecutable opens path in a single Win32 CreateFile call
// (eliminating stat-then-open TOCTOU), rejects device/pipe paths before open,
// verifies FILE_TYPE_DISK and non-directory (and non-reparse when noFollow is
// true) on the exact opened handle, and confirms regular-file metadata via
// file.Stat().
func openNonBlockingRegularExecutable(path string, noFollow bool) (*os.File, os.FileInfo, error) {
	if isWindowsPipeOrDevicePath(path) {
		return nil, nil, ErrNotRegularExecutable
	}
	target := path
	if !strings.HasPrefix(target, `\\`) {
		if abs, err := filepath.Abs(target); err == nil && len(abs) >= 248 && !strings.HasPrefix(abs, `\\`) {
			target = `\\?\` + abs
		}
	}
	utf16Path, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return nil, nil, ErrNotRegularExecutable
	}
	flags := uint32(windows.FILE_FLAG_BACKUP_SEMANTICS)
	if noFollow {
		flags |= windows.FILE_FLAG_OPEN_REPARSE_POINT
	}
	handle, err := windows.CreateFile(
		utf16Path,
		windows.GENERIC_READ|windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		flags,
		0,
	)
	if err != nil {
		return nil, nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	fileType, typeErr := windows.GetFileType(handle)
	if typeErr != nil || fileType != windows.FILE_TYPE_DISK {
		_ = windows.CloseHandle(handle)
		return nil, nil, ErrNotRegularExecutable
	}
	var byHandle windows.ByHandleFileInformation
	if infoErr := windows.GetFileInformationByHandle(handle, &byHandle); infoErr != nil {
		_ = windows.CloseHandle(handle)
		return nil, nil, infoErr
	}
	if byHandle.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 {
		_ = windows.CloseHandle(handle)
		return nil, nil, ErrNotRegularExecutable
	}
	if noFollow && byHandle.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		_ = windows.CloseHandle(handle)
		return nil, nil, ErrNotRegularExecutable
	}
	file := os.NewFile(uintptr(handle), path)
	info, statErr := file.Stat()
	if statErr != nil {
		_ = file.Close()
		return nil, nil, statErr
	}
	if !info.Mode().IsRegular() {
		_ = file.Close()
		return nil, nil, ErrNotRegularExecutable
	}
	return file, info, nil
}
