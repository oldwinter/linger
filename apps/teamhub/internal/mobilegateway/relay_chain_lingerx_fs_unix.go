//go:build !windows

package mobilegateway

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io/fs"
	"os"
	"syscall"
)

func verifyRootMatchesDir(root *os.Root, expectedDirInfo fs.FileInfo) error {
	dirFile, err := root.OpenFile(".", os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer dirFile.Close()
	info, err := dirFile.Stat()
	if err != nil {
		return err
	}
	if !info.IsDir() || !os.SameFile(expectedDirInfo, info) {
		return ErrRelayChainInvalid
	}
	return nil
}

func openRelayChainFileReadOnly(root *os.Root, name string) (*os.File, error) {
	return root.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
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
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat == nil || stat.Nlink != 1 {
		return nil, ErrRelayChainInvalid
	}
	return info, nil
}

func verifyExistingRelayTarget(root *os.Root, name string) error {
	info, err := root.Lstat(name)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return ErrRelayChainInvalid
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat == nil || stat.Nlink != 1 {
		return ErrRelayChainInvalid
	}
	return nil
}

func createRelayChainTempFile(root *os.Root) (*os.File, string, error) {
	var raw [8]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return nil, "", err
	}
	tmpName := ".relay-chain-" + hex.EncodeToString(raw[:]) + ".tmp"
	file, err := root.OpenFile(
		tmpName,
		os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW|syscall.O_NONBLOCK,
		0o600,
	)
	if err != nil {
		return nil, "", err
	}
	return file, tmpName, nil
}

func chmodRelayChainFile0600(file *os.File) error {
	return file.Chmod(0o600)
}
