//go:build windows

package botimport

import (
	"errors"
	"os"
	"syscall"

	"golang.org/x/sys/windows"
)

var getFileInfoByHandle = windows.GetFileInformationByHandle

func openRootFileNonBlocking(root *os.Root, relSlash string) (*os.File, error) {
	return root.Open(relSlash)
}

func isSymlinkLoopErr(err error) bool {
	return errors.Is(err, syscall.ELOOP) || errors.Is(err, windows.ERROR_CANT_RESOLVE_FILENAME)
}

func isReparsePoint(target string, info os.FileInfo) bool {
	if info != nil {
		if attr, ok := info.Sys().(*syscall.Win32FileAttributeData); ok && attr != nil {
			if attr.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
				return true
			}
		}
	}
	if target == "" {
		return false
	}
	utf16Path, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return false
	}
	attrs, err := windows.GetFileAttributes(utf16Path)
	if err != nil {
		return false
	}
	return attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0
}

// hasMultipleHardLinks fails closed on Windows when only an os.FileInfo is
// available because Go's Win32FileAttributeData does not carry NumberOfLinks.
// Callers on Windows must inspect the opened *os.File via verifyOpenedFileHandle.
func hasMultipleHardLinks(info os.FileInfo) bool {
	if info == nil {
		return true
	}
	if byHandle, ok := info.Sys().(*windows.ByHandleFileInformation); ok {
		return byHandle == nil || byHandle.NumberOfLinks != 1
	}
	return true
}

// hasMultipleHardLinksPreOpen defers link-count verification on Windows to
// verifyOpenedFileHandle so GetFileInformationByHandle inspects the already
// opened handle directly without TOCTOU.
func hasMultipleHardLinksPreOpen(os.FileInfo) bool {
	return false
}

func queryOpenedFileInfo(file *os.File) (windows.ByHandleFileInformation, error) {
	var info windows.ByHandleFileInformation
	if file == nil {
		return info, errors.New("nil file handle")
	}
	rawConn, err := file.SyscallConn()
	if err != nil {
		return info, err
	}
	var queryErr error
	if ctrlErr := rawConn.Control(func(fd uintptr) {
		queryErr = getFileInfoByHandle(windows.Handle(fd), &info)
	}); ctrlErr != nil {
		return info, ctrlErr
	}
	if queryErr != nil {
		return info, queryErr
	}
	return info, nil
}

func verifyOpenedFileHandle(file *os.File, _ os.FileInfo) error {
	info, err := queryOpenedFileInfo(file)
	if err != nil {
		return ErrHardlinkBlocked
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return ErrSymlinkEscapeBlocked
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 {
		return ErrSensitivePathBlocked
	}
	if info.NumberOfLinks != 1 {
		return ErrHardlinkBlocked
	}
	return nil
}
