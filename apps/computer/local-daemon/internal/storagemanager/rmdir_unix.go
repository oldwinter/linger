//go:build unix

package storagemanager

import (
	"errors"
	"io/fs"
	"os"

	"golang.org/x/sys/unix"
)

func isDirNotEmptyErr(err error) bool {
	if err == nil {
		return false
	}
	return errors.Is(err, unix.ENOTEMPTY) || errors.Is(err, unix.EEXIST)
}

func isNotDirErr(err error) bool {
	if err == nil {
		return false
	}
	return errors.Is(err, unix.ENOTDIR)
}

// rmdirInRoot removes an empty direct child directory of parentRoot using
// unlinkat(..., AT_REMOVEDIR) on the pinned directory descriptor. Unlike
// os.Remove, AT_REMOVEDIR never unlinks a regular file or symlink (the kernel
// atomically rejects non-directories with ENOTDIR and non-empty directories
// with ENOTEMPTY) and stays strictly confined to parentRoot.
func rmdirInRoot(parentRoot *os.Root, name string) error {
	if !isSinglePathSegment(name) {
		return fs.ErrInvalid
	}
	dirFile, err := parentRoot.Open(".")
	if err != nil {
		return err
	}
	defer func() { _ = dirFile.Close() }()

	rawConn, err := dirFile.SyscallConn()
	if err != nil {
		return err
	}
	var opErr error
	ctrlErr := rawConn.Control(func(fd uintptr) {
		opErr = unix.Unlinkat(int(fd), name, unix.AT_REMOVEDIR)
	})
	if ctrlErr != nil {
		return ctrlErr
	}
	if errors.Is(opErr, unix.ENOENT) {
		return fs.ErrNotExist
	}
	return opErr
}
