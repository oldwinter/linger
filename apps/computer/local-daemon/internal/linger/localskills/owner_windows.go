//go:build windows

package localskills

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

type skillDir struct {
	path string
}

func assertSafePath(path string, info fs.FileInfo, _ int) error {
	kind := "file"
	if info.IsDir() {
		kind = "directory"
	}
	if err := privatefs.CheckPath(path, kind, false); err != nil {
		return &catalogError{Code: "LOCAL_SKILL_PERMISSIONS_UNSAFE", Message: "Local Skill ownership or permissions are unsafe"}
	}
	return nil
}

func openSkillDir(path string, currentUID int) (*skillDir, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, &catalogError{Code: "LOCAL_SKILL_SYMLINK_UNSUPPORTED", Message: "Local Skill contains a symbolic link"}
	}
	if err := assertSafePath(path, info, currentUID); err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, &catalogError{Code: "LOCAL_SKILL_SPECIAL_FILE_UNSUPPORTED", Message: "Local Skill contains an unsupported file type"}
	}
	return &skillDir{path: path}, nil
}

func (d *skillDir) Close() error { return nil }

func (d *skillDir) ReadDir() ([]os.DirEntry, error) { return os.ReadDir(d.path) }

func (d *skillDir) openChild(name string, currentUID int) (*os.File, *skillDir, fs.FileInfo, error) {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `/\`) || strings.ContainsRune(name, 0) {
		return nil, nil, nil, &catalogError{Code: "LOCAL_SKILL_PATH_UNSAFE", Message: "Local Skill contains an unsafe path"}
	}
	childPath := filepath.Join(d.path, name)
	info, err := os.Lstat(childPath)
	if err != nil {
		return nil, nil, nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, nil, nil, &catalogError{Code: "LOCAL_SKILL_SYMLINK_UNSUPPORTED", Message: "Local Skill contains a symbolic link"}
	}
	if err := assertSafePath(childPath, info, currentUID); err != nil {
		return nil, nil, nil, err
	}
	if info.IsDir() {
		return nil, &skillDir{path: childPath}, info, nil
	}
	if !info.Mode().IsRegular() {
		return nil, nil, nil, &catalogError{Code: "LOCAL_SKILL_SPECIAL_FILE_UNSUPPORTED", Message: "Local Skill contains an unsupported file type"}
	}
	file, openedInfo, err := openSkillFile(childPath, currentUID)
	if err != nil {
		return nil, nil, nil, err
	}
	return file, nil, openedInfo, nil
}

func (d *skillDir) openChildFile(name string, currentUID int) (*os.File, fs.FileInfo, error) {
	file, subDir, info, err := d.openChild(name, currentUID)
	if err != nil {
		return nil, nil, err
	}
	if subDir != nil {
		_ = subDir.Close()
		return nil, nil, &catalogError{Code: "LOCAL_SKILL_SPECIAL_FILE_UNSUPPORTED", Message: "Local Skill contains an unsupported file type"}
	}
	return file, info, nil
}

func (d *skillDir) hasRegularFile(name string) bool {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `/\`) || strings.ContainsRune(name, 0) {
		return false
	}
	info, err := os.Lstat(filepath.Join(d.path, name))
	return err == nil && info.Mode().IsRegular()
}

func openSkillFile(path string, _ int) (*os.File, fs.FileInfo, error) {
	file, err := privatefs.OpenRead(path, false)
	if err != nil {
		return nil, nil, err
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, nil, err
	}
	if !info.Mode().IsRegular() {
		_ = file.Close()
		return nil, nil, &catalogError{Code: "LOCAL_SKILL_SPECIAL_FILE_UNSUPPORTED", Message: "Local Skill contains an unsupported file type"}
	}
	return file, info, nil
}

func skillFileExecutable(filePath string, _ fs.FileInfo, content []byte) bool {
	return isScriptOrExecutableFile(filePath, content)
}
