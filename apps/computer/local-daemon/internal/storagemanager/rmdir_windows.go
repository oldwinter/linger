//go:build windows

package storagemanager

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"

	"golang.org/x/sys/windows"
)

func isDirNotEmptyErr(err error) bool {
	if err == nil {
		return false
	}
	return errors.Is(err, windows.ERROR_DIR_NOT_EMPTY)
}

func isNotDirErr(err error) bool {
	if err == nil {
		return false
	}
	return errors.Is(err, windows.ERROR_DIRECTORY)
}

// rmdirInRoot removes an empty direct child directory of parentRoot using
// RemoveDirectoryW after verifying the target within parentRoot is a real
// non-reparse directory. RemoveDirectoryW never deletes regular files and
// fails with ERROR_DIR_NOT_EMPTY if a file appears concurrently.
func rmdirInRoot(parentRoot *os.Root, name string) error {
	if !isSinglePathSegment(name) {
		return fs.ErrInvalid
	}
	info, err := parentRoot.Lstat(name)
	if err != nil {
		return err
	}
	if isSymlinkOrReparse(info) || !info.IsDir() {
		return windows.ERROR_DIRECTORY
	}
	fullPath := filepath.Join(parentRoot.Name(), name)
	utf16Path, err := windows.UTF16PtrFromString(fullPath)
	if err != nil {
		return err
	}
	rmErr := windows.RemoveDirectory(utf16Path)
	if errors.Is(rmErr, windows.ERROR_FILE_NOT_FOUND) || errors.Is(rmErr, windows.ERROR_PATH_NOT_FOUND) {
		return fs.ErrNotExist
	}
	return rmErr
}
