//go:build windows

package localtools

import (
	"errors"
	"io/fs"
	"os"

	"golang.org/x/sys/windows"
)

func openConfinedRegularReadOnly(root *os.Root, name string) (*os.File, error) {
	return root.OpenFile(name, os.O_RDONLY, 0)
}

func validateSingleLinkRegularFile(file *os.File) (fs.FileInfo, error) {
	if file == nil {
		return nil, errors.New("confined file handle is nil")
	}
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errConfinedNotRegular
	}
	rawConn, err := file.SyscallConn()
	if err != nil {
		return nil, err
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
		return nil, err
	}
	if queryErr != nil {
		return nil, queryErr
	}
	if fileType != windows.FILE_TYPE_DISK {
		return nil, errConfinedNotRegular
	}
	if bhfi.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_DEVICE) != 0 {
		return nil, errConfinedNotRegular
	}
	if bhfi.NumberOfLinks != 1 {
		return nil, errConfinedHardLink
	}
	return info, nil
}

func tightenConfinedDirPerm(dirRoot *os.Root, expectedInfo fs.FileInfo, _ fs.FileMode, _ bool) error {
	dirFile, err := dirRoot.Open(".")
	if err != nil {
		return err
	}
	defer dirFile.Close()

	info, err := dirFile.Stat()
	if err != nil {
		return err
	}
	if !info.IsDir() || !os.SameFile(expectedInfo, info) {
		return errConfinedIdentityChanged
	}
	rawConn, err := dirFile.SyscallConn()
	if err != nil {
		return err
	}
	var (
		bhfi     windows.ByHandleFileInformation
		queryErr error
	)
	if err := rawConn.Control(func(fd uintptr) {
		handle := windows.Handle(fd)
		if handle == 0 || handle == windows.InvalidHandle {
			queryErr = windows.ERROR_INVALID_HANDLE
			return
		}
		queryErr = windows.GetFileInformationByHandle(handle, &bhfi)
	}); err != nil {
		return err
	}
	if queryErr != nil {
		return queryErr
	}
	if bhfi.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 || bhfi.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return errConfinedSymlink
	}
	return nil
}
