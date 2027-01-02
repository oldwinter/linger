//go:build windows

package mobilegateway

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io/fs"
	"os"
	"runtime"

	"golang.org/x/sys/windows"
)

func verifyRootMatchesDir(root *os.Root, expectedDirInfo fs.FileInfo) error {
	info, err := root.Stat(".")
	if err != nil {
		return err
	}
	if !info.IsDir() || !os.SameFile(expectedDirInfo, info) {
		return ErrRelayChainInvalid
	}
	return nil
}

func openRelayChainFileReadOnly(root *os.Root, name string) (*os.File, error) {
	linfo, err := root.Lstat(name)
	if err != nil {
		return nil, err
	}
	if linfo.Mode()&os.ModeSymlink != 0 || !linfo.Mode().IsRegular() {
		return nil, ErrRelayChainInvalid
	}
	return root.OpenFile(name, os.O_RDONLY, 0)
}

func validateSingleLinkRegularRelayFile(file *os.File) (fs.FileInfo, error) {
	if file == nil {
		return nil, ErrRelayChainInvalid
	}
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, ErrRelayChainInvalid
	}
	var handleInfo windows.ByHandleFileInformation
	err = windows.GetFileInformationByHandle(windows.Handle(file.Fd()), &handleInfo)
	runtime.KeepAlive(file)
	if err != nil {
		return nil, err
	}
	if handleInfo.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || handleInfo.NumberOfLinks != 1 {
		return nil, ErrRelayChainInvalid
	}
	return info, nil
}

func verifyExistingRelayTarget(root *os.Root, name string) error {
	linfo, err := root.Lstat(name)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if linfo.Mode()&os.ModeSymlink != 0 || !linfo.Mode().IsRegular() {
		return ErrRelayChainInvalid
	}
	file, err := root.OpenFile(name, os.O_RDONLY, 0)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	defer file.Close()
	_, err = validateSingleLinkRegularRelayFile(file)
	return err
}

func createRelayChainTempFile(root *os.Root) (*os.File, string, error) {
	var raw [8]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return nil, "", err
	}
	tmpName := ".relay-chain-" + hex.EncodeToString(raw[:]) + ".tmp"
	file, err := root.OpenFile(tmpName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, "", err
	}
	return file, tmpName, nil
}

func chmodRelayChainFile0600(_ *os.File) error {
	return nil
}
