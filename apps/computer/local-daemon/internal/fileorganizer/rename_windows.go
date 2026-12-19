package fileorganizer

import (
	"fmt"
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

const readFlags = os.O_RDONLY

func identity(file *os.File) (string, error) {
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(windows.Handle(file.Fd()), &info); err != nil {
		return "", err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || (info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 && info.NumberOfLinks != 1) {
		return "", errInvalid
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
	if err != nil {
		return err
	}
	defer windows.CloseHandle(h)
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &info); err != nil {
		return err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return errChanged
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
	return windows.NtSetInformationFile(h, &status, (*byte)(unsafe.Pointer(&data)), uint32(unsafe.Offsetof(data.FileName))+data.FileNameLength, windows.FileRenameInformation)
}
