//go:build !windows

package localtools

import (
	"errors"
	"io/fs"
	"os"
	"syscall"
)

func openConfinedRegularReadOnly(root *os.Root, name string) (*os.File, error) {
	return root.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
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
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat == nil {
		return nil, errors.New("confined file stat metadata is unavailable")
	}
	if stat.Nlink != 1 {
		return nil, errConfinedHardLink
	}
	return info, nil
}

func tightenConfinedDirPerm(dirRoot *os.Root, expectedInfo fs.FileInfo, perm fs.FileMode, created bool) error {
	dirFile, err := dirRoot.OpenFile(".", os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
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
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat == nil || uint64(stat.Uid) != uint64(os.Getuid()) {
		return errors.New("confined directory is not owned by the current user")
	}
	if info.Mode().Perm()&0o002 != 0 {
		return errors.New("confined directory has unsafe permissions")
	}
	if !created && info.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 {
		return errors.New("confined directory has unsafe permissions")
	}
	targetPerm := perm.Perm()
	if info.Mode().Perm() == targetPerm && info.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) == 0 {
		return nil
	}
	if err := dirFile.Chmod(targetPerm); err != nil {
		return err
	}
	afterInfo, err := dirFile.Stat()
	if err != nil {
		return err
	}
	if !afterInfo.IsDir() || afterInfo.Mode().Perm() != targetPerm || afterInfo.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 {
		return errors.New("confined directory permissions failed verification")
	}
	return nil
}
