//go:build !windows

package localmodels

import (
	"errors"
	"io"
	"os"
	"syscall"
)

func readBoundedRegularNoFollow(path string, limit int64) ([]byte, error) {
	if limit <= 0 {
		return nil, errors.New("read limit must be positive")
	}
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || !ownedByCurrentUser(info) {
		return nil, errors.New("path is not an owned regular file")
	}
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, errors.New("file exceeds maximum allowed size")
	}
	return data, nil
}

func chmodNoFollowOwned(path string, dirMode, fileMode os.FileMode) error {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return err
	}
	if !ownedByCurrentUser(info) {
		return errors.New("path is not owned by the current user")
	}
	if info.IsDir() {
		return file.Chmod(dirMode)
	}
	if !singleLinkRegularFile(info) {
		return nil
	}
	return file.Chmod(fileMode)
}

func checkKitEntryPermissions(info os.FileInfo, expectDir bool) error {
	return checkKitEntryPermissionsWithPolicy(info, expectDir, defaultWritePermPolicy())
}

func checkKitEntryPermissionsWithPolicy(info os.FileInfo, expectDir bool, policy writePermPolicy) error {
	if info == nil || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("symlinked kit entry is forbidden")
	}
	if !ownedByPolicyUser(info, policy) {
		return errors.New("kit entry is not owned by the current user")
	}
	if !hasSafeWritePermissions(info, policy) {
		return errors.New("kit entry has unsafe group/world write permissions")
	}
	if !expectDir && info.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 {
		return errors.New("kit entry has unsafe special permission bits")
	}
	if !expectDir && !singleLinkRegularFile(info) {
		return errors.New("kit file must be a single-link regular file")
	}
	return nil
}
