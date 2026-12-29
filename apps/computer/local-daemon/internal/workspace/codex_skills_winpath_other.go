//go:build !windows

package workspace

import "os"

func lstatSkillPath(path string) (os.FileInfo, error) {
	return os.Lstat(path)
}

func statSkillPath(path string) (os.FileInfo, error) {
	return os.Stat(path)
}

func openSkillRoot(dir string) (*os.Root, error) {
	return os.OpenRoot(dir)
}

func removeAllSkillPath(path string) error {
	return os.RemoveAll(path)
}
