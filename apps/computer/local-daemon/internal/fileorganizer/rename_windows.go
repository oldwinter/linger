package fileorganizer

import (
	"errors"
	"fmt"
	"os"
	"runtime"
	"unsafe"

	"golang.org/x/sys/windows"
)

const readFlags = os.O_RDONLY

// Apply the same link checks to the preview handle and the handle opened
// for rename. The directory entry may have changed between these opens.
func checkedHandleInfo(h windows.Handle) (windows.ByHandleFileInformation, error) {
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &info); err != nil {
		return info, err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || (info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 && info.NumberOfLinks != 1) {
		return info, errInvalid
	}
	return info, nil
}

func identity(file *os.File) (string, error) {
	info, err := checkedHandleInfo(windows.Handle(file.Fd()))
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%d:%d:%d", info.VolumeSerialNumber, info.FileIndexHigh, info.FileIndexLow), nil
}

// Open the leaf relative to its pinned parent. FileRenameInformation with
// ReplaceIfExists zero fails atomically if the destination already exists.
func rename(from *os.File, source string, to *os.File, target string) error {
	name, err := windows.NewNTUnicodeString(source)
	if err != nil {
		return err
	}
	oa := windows.OBJECT_ATTRIBUTES{ObjectName: name, RootDirectory: windows.Handle(from.Fd())}
	oa.Length = uint32(unsafe.Sizeof(oa))
	var h windows.Handle
	var status windows.IO_STATUS_BLOCK
	err = windows.NtCreateFile(&h, windows.DELETE|windows.FILE_READ_ATTRIBUTES, &oa, &status, nil, 0,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, windows.FILE_OPEN,
		windows.FILE_NON_DIRECTORY_FILE|windows.FILE_OPEN_REPARSE_POINT, 0, 0)
	runtime.KeepAlive(from)
	if err != nil {
		return classifyWindowsRenameErr(err)
	}
	defer windows.CloseHandle(h)
	if _, err := checkedHandleInfo(h); err == errInvalid {
		return errChanged
	} else if err != nil {
		return err
	}
	var data struct {
		ReplaceIfExists uint32
		RootDirectory   windows.Handle
		FileNameLength  uint32
		FileName        [256]uint16
	}
	encoded, err := windows.UTF16FromString(target)
	if err != nil || len(encoded) > len(data.FileName) {
		return errInvalid
	}
	data.RootDirectory = windows.Handle(to.Fd())
	data.FileNameLength = uint32(copy(data.FileName[:], encoded[:len(encoded)-1]) * 2)
	err = windows.NtSetInformationFile(h, &status, (*byte)(unsafe.Pointer(&data)), uint32(unsafe.Offsetof(data.FileName))+data.FileNameLength, windows.FileRenameInformation)
	runtime.KeepAlive(to)
	return classifyWindowsRenameErr(err)
}

func classifyWindowsRenameErr(err error) error {
	if err == nil {
		return nil
	}
	var status windows.NTStatus
	if errors.As(err, &status) {
		switch status {
		case windows.STATUS_OBJECT_NAME_COLLISION:
			return fmt.Errorf("%w: %w", errOccupied, err)
		case windows.STATUS_OBJECT_NAME_NOT_FOUND, windows.STATUS_OBJECT_PATH_NOT_FOUND, windows.STATUS_FILE_IS_A_DIRECTORY:
			return fmt.Errorf("%w: %w", errChanged, err)
		}
	}
	return classifyRenameErr(err)
}
