//go:build !windows

package workspace

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
)

func recoverProjectionLink(_, _ string, _ bool, linkError error) error { return linkError }

func isCandidateDirEntryType(mode os.FileMode) bool {
	return mode.IsDir() || mode&os.ModeSymlink != 0
}

func isLinkFileInfo(info os.FileInfo) bool {
	return info != nil && info.Mode()&os.ModeSymlink != 0
}

const (
	nonBlockOpenFlag        = syscall.O_NONBLOCK
	codexCLINOENTErrorBytes = len("No such file or directory (os error 2)")
)

func statFieldToUint64[T ~int32 | ~uint32 | ~int64 | ~uint64](v T) uint64 {
	return uint64(v)
}

func platformFileIdentityKey(info os.FileInfo, _ string) (uint64, uint64, bool) {
	if info == nil {
		return 0, 0, false
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st == nil {
		return 0, 0, false
	}
	return statFieldToUint64(st.Dev), statFieldToUint64(st.Ino), true
}

func resolveDirEntryLinkTargetPlatform(entryPath string, _ os.FileInfo) (string, error) {
	return filepath.EvalSymlinks(entryPath)
}

func resolveRealDirPathPlatform(path string) (string, error) {
	return filepath.EvalSymlinks(path)
}

func resolveRealFilePathPlatform(path string) (string, error) {
	return filepath.EvalSymlinks(path)
}

// openDirNonBlocking opens dir strictly as a directory without blocking on
// FIFOs even if a symlink is swapped concurrently before open.
func openDirNonBlocking(dir string) (*os.File, error) {
	return os.OpenFile(dir, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NONBLOCK, 0)
}

func isNotDirError(err error) bool {
	return errors.Is(err, syscall.ENOTDIR)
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
