//go:build !windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
)

func isDirectoryNoSymlink(target string) bool {
	info, err := os.Lstat(target)
	return err == nil && info.IsDir() && info.Mode()&os.ModeSymlink == 0
}

func isRegularFileNoSymlink(target string) bool {
	info, err := os.Lstat(target)
	return err == nil && info.Mode().IsRegular() && info.Mode()&os.ModeSymlink == 0
}

func readPointerNoSymlink(pointerPath string) ([]byte, error) {
	info, err := os.Lstat(pointerPath)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("reparse or non-regular pointer rejected: %s", pointerPath)
	}
	return os.ReadFile(pointerPath)
}

func defaultCliValidationDeps() cliValidationDeps {
	return cliValidationDeps{
		isDirNoReparse: isDirectoryNoSymlink,
		readPointer:    readPointerNoSymlink,
		validateVersionTarget: func(versionDir, daemonExe string) bool {
			return isDirectoryNoSymlink(versionDir) &&
				isRegularFileNoSymlink(filepath.Join(versionDir, "LingerX.exe")) &&
				isDirectoryNoSymlink(filepath.Join(versionDir, "resources")) &&
				isDirectoryNoSymlink(filepath.Join(versionDir, "resources", "computer")) &&
				isRegularFileNoSymlink(daemonExe)
		},
		validateFlatTarget: func(installDir, daemonExe string) bool {
			return isDirectoryNoSymlink(installDir) &&
				isDirectoryNoSymlink(filepath.Join(installDir, "resources")) &&
				isDirectoryNoSymlink(filepath.Join(installDir, "resources", "computer")) &&
				isRegularFileNoSymlink(daemonExe)
		},
	}
}
