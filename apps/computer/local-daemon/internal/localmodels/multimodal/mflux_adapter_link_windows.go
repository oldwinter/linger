//go:build windows

package multimodal

import (
	"os"

	"golang.org/x/sys/windows"
)

const multimodalOutputOpenFlags = os.O_RDONLY

// isSingleLinkRegularFile verifies on the open Win32 handle via GetFileType and
// GetFileInformationByHandle that file is a single-link regular disk file with
// no reparse-point, directory, or device attributes. Fails closed on error.
func isSingleLinkRegularFile(file *os.File) bool {
	if file == nil {
		return false
	}
	rawConn, err := file.SyscallConn()
	if err != nil {
		return false
	}
	ok := false
	if err := rawConn.Control(func(fd uintptr) {
		handle := windows.Handle(fd)
		if handle == 0 || handle == windows.InvalidHandle {
			return
		}
		fileType, typeErr := windows.GetFileType(handle)
		if typeErr != nil || fileType != windows.FILE_TYPE_DISK {
			return
		}
		var bhfi windows.ByHandleFileInformation
		if infoErr := windows.GetFileInformationByHandle(handle, &bhfi); infoErr != nil {
			return
		}
		if bhfi.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_DEVICE) != 0 {
			return
		}
		ok = bhfi.NumberOfLinks == 1
	}); err != nil {
		return false
	}
	return ok
}
