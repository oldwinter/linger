//go:build !windows

package workspace

import (
	"errors"
	"os"
	"path/filepath"
)

func recoverProjectionLink(_, _ string, _ bool, linkError error) error { return linkError }

func isCandidateDirEntryType(mode os.FileMode) bool {
	return mode.IsDir() || mode&os.ModeSymlink != 0
}

func isLinkFileInfo(info os.FileInfo) bool {
	return info != nil && info.Mode()&os.ModeSymlink != 0
}

func resolveDirEntryLinkTarget(entryPath string, _ os.FileInfo) (string, error) {
	return filepath.EvalSymlinks(entryPath)
}

func resolveRealDirPath(path string) (string, error) {
	return filepath.EvalSymlinks(path)
}

// CreateDirectoryLink creates link as a symbolic link to the target directory.
func CreateDirectoryLink(target, link string) error { return os.Symlink(target, link) }

// createExclusiveDirectoryLinkInRoot creates linkName inside the pinned
// skillsRoot directory handle without removing any pre-existing entry,
// eliminating directory-rename TOCTOU between validation and symlink creation.
func createExclusiveDirectoryLinkInRoot(skillsRoot *os.Root, linkName, source, _ string) error {
	info, err := os.Stat(source)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errors.New("Skill projection source is not a directory")
	}
	absolute, err := filepath.Abs(source)
	if err != nil {
		return err
	}
	return skillsRoot.Symlink(absolute, linkName)
}
