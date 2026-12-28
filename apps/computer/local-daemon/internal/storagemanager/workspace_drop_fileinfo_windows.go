//go:build windows

package storagemanager

import (
	"io/fs"
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

type dropFileChangeTag struct {
	valid      bool
	changeTime int64
	volSerial  uint32
	indexHigh  uint32
	indexLow   uint32
}

type winFileBasicInfo struct {
	CreationTime   int64
	LastAccessTime int64
	LastWriteTime  int64
	ChangeTime     int64
	FileAttributes uint32
	_              uint32
}

const (
	winFileBasicInfoClass uint32 = 0
	dropNlinkSupported           = true
)

func openRootRegularNoBlock(root *os.Root, name string) (*os.File, error) {
	return root.Open(name)
}

func samePlatformDropFile(_, _ fs.FileInfo) bool {
	return true
}

func dropFileNlink(inboxRoot *os.Root, name string, info fs.FileInfo) (uint64, bool) {
	if inboxRoot == nil || name == "" || info == nil || !info.Mode().IsRegular() {
		return 0, false
	}
	f, err := inboxRoot.Open(name)
	if err != nil {
		return 0, false
	}
	defer f.Close()
	return dropOpenedFileNlink(f, info)
}

func dropOpenedFileNlink(f *os.File, _ fs.FileInfo) (uint64, bool) {
	if f == nil {
		return 0, false
	}
	var bhfi windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(windows.Handle(f.Fd()), &bhfi); err != nil {
		return 0, false
	}
	return uint64(bhfi.NumberOfLinks), true
}

func readDropFileChangeTag(inboxRoot *os.Root, name string, info fs.FileInfo) dropFileChangeTag {
	if inboxRoot == nil || name == "" || info == nil || !info.Mode().IsRegular() {
		return dropFileChangeTag{}
	}
	f, err := inboxRoot.Open(name)
	if err != nil {
		return dropFileChangeTag{}
	}
	defer f.Close()
	handle := windows.Handle(f.Fd())
	var basic winFileBasicInfo
	if err := windows.GetFileInformationByHandleEx(
		handle,
		winFileBasicInfoClass,
		(*byte)(unsafe.Pointer(&basic)),
		uint32(unsafe.Sizeof(basic)),
	); err != nil {
		return dropFileChangeTag{}
	}
	var bhfi windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &bhfi); err != nil {
		return dropFileChangeTag{}
	}
	return dropFileChangeTag{
		valid:      basic.ChangeTime != 0,
		changeTime: basic.ChangeTime,
		volSerial:  bhfi.VolumeSerialNumber,
		indexHigh:  bhfi.FileIndexHigh,
		indexLow:   bhfi.FileIndexLow,
	}
}

func canTrustDropStatCache(_, _ fs.FileInfo, prevTag, currTag dropFileChangeTag) bool {
	return prevTag.valid && currTag.valid && prevTag == currTag
}
