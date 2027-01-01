//go:build windows

package workspace

import (
	"os"
	"path/filepath"
)

func win32ExtendedPath(raw string) (string, error) {
	return resolveWin32ExtendedPathWithWD(raw, os.Getwd, filepath.Abs)
}

func lstatSkillPath(path string) (os.FileInfo, error) {
	if path == "" {
		return os.Lstat("")
	}
	extPath, err := win32ExtendedPath(path)
	if err != nil {
		return nil, err
	}
	return os.Lstat(extPath)
}

func statSkillPath(path string) (os.FileInfo, error) {
	if path == "" {
		return os.Stat("")
	}
	extPath, err := win32ExtendedPath(path)
	if err != nil {
		return nil, err
	}
	return os.Stat(extPath)
}

func openSkillRoot(dir string) (*os.Root, error) {
	if dir == "" {
		return os.OpenRoot("")
	}
	extDir, err := win32ExtendedPath(dir)
	if err != nil {
		return nil, err
	}
	return os.OpenRoot(extDir)
}

func removeAllSkillPath(path string) error {
	if path == "" {
		return nil
	}
	extPath, err := win32ExtendedPath(path)
	if err != nil {
		return err
	}
	return os.RemoveAll(extPath)
}
