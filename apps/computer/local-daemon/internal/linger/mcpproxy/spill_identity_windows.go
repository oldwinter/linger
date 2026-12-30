//go:build windows

package mcpproxy

import (
	"errors"
	"io/fs"
	"os"

	"golang.org/x/sys/windows"
)

type spillFileIdentity struct {
	volumeSerialNumber uint32
	fileIndexHigh      uint32
	fileIndexLow       uint32
}

func captureSpillFileIdentity(file *os.File) (spillFileIdentity, fs.FileInfo, error) {
	if file == nil {
		return spillFileIdentity{}, nil, errors.New("spill file handle is nil")
	}
	info, err := file.Stat()
	if err != nil {
		return spillFileIdentity{}, nil, err
	}
	if !info.Mode().IsRegular() {
		return spillFileIdentity{}, nil, errors.New("spill artifact is not a regular file")
	}
	rawConn, err := file.SyscallConn()
	if err != nil {
		return spillFileIdentity{}, nil, err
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
		return spillFileIdentity{}, nil, err
	}
	if queryErr != nil {
		return spillFileIdentity{}, nil, queryErr
	}
	if fileType != windows.FILE_TYPE_DISK {
		return spillFileIdentity{}, nil, errors.New("spill artifact is not a regular disk file")
	}
	if bhfi.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_DEVICE) != 0 {
		return spillFileIdentity{}, nil, errors.New("spill artifact is not a regular file")
	}
	if bhfi.NumberOfLinks != 1 {
		return spillFileIdentity{}, nil, errors.New("spill artifact must have a single link")
	}
	return spillFileIdentity{
		volumeSerialNumber: bhfi.VolumeSerialNumber,
		fileIndexHigh:      bhfi.FileIndexHigh,
		fileIndexLow:       bhfi.FileIndexLow,
	}, info, nil
}
