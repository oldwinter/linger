//go:build !windows

package localskills

import (
	"os"
	"path/filepath"
)

func resolveCanonicalPath(path string) (string, error) {
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", err
	}
	return filepath.Clean(resolved), nil
}

func isDirectoryJunction(_ string, _ os.FileInfo) bool {
	return false
}

func lstatSkillPath(path string) (os.FileInfo, error) {
	return os.Lstat(path)
}

func openSkillRoot(root string) (*os.Root, error) {
	return os.OpenRoot(root)
}
