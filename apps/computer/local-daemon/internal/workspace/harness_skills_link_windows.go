//go:build windows

package workspace

import (
	"errors"
	"os"

	"golang.org/x/sys/windows"
)

// verifySingleLinkFile verifies that an already-open regular file descriptor
// refers to a single-link disk file rather than a hard link, reparse point,
// directory, or device.
func verifySingleLinkFile(file *os.File) error {
	if file == nil {
		return errors.New("skill manifest file handle is nil")
	}
	rawConn, err := file.SyscallConn()
	if err != nil {
		return err
	}
	var (
		fileType uint32
		bhfi     windows.ByHandleFileInformation
		queryErr error
	)
	if err := rawConn.Control(func(fd uintptr) {
		handle := windows.Handle(fd)
		if handle == 0 || handle == windows.InvalidHandle {
			queryErr = windows.ERROR_INVALID_HANDLE
			return
		}
		fileType, queryErr = windows.GetFileType(handle)
		if queryErr != nil {
			return
		}
		queryErr = windows.GetFileInformationByHandle(handle, &bhfi)
	}); err != nil {
		return err
	}
	if queryErr != nil {
		return queryErr
	}
	if fileType != windows.FILE_TYPE_DISK {
		return errors.New("skill manifest is not a regular disk file")
	}
	if bhfi.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_DEVICE) != 0 {
		return errors.New("skill manifest is not a regular file")
	}
	if bhfi.NumberOfLinks != 1 {
		return errors.New("skill manifest must not be hard-linked")
	}
	return nil
}
