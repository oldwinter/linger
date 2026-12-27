//go:build windows

package localmodels

import (
	"errors"
	"io"
	"os"
)

func readBoundedRegularNoFollow(path string, limit int64) ([]byte, error) {
	if limit <= 0 {
		return nil, errors.New("read limit must be positive")
	}
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return nil, errors.New("path is not a regular non-symlink file")
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, errors.New("file exceeds maximum allowed size")
	}
	return data, nil
}

func chmodNoFollowOwned(path string, _ os.FileMode, fileMode os.FileMode) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil
	}
	return os.Chmod(path, fileMode)
}

func checkKitEntryPermissions(info os.FileInfo, expectDir bool) error {
	if info.Mode()&os.ModeSymlink != 0 {
		return errors.New("symlinked kit entry is forbidden")
	}
	if !expectDir && !info.Mode().IsRegular() {
		return errors.New("expected regular file")
	}
	return nil
}

func checkKitEntryPermissionsAtPath(_ string, info os.FileInfo, expectDir bool) error {
	return checkKitEntryPermissions(info, expectDir)
}
