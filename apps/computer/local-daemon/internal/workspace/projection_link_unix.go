//go:build !windows

package workspace

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

func recoverProjectionLink(_, _ string, _ bool, linkError error) error { return linkError }

func isCandidateDirEntryType(mode os.FileMode) bool {
	return mode.IsDir() || mode&os.ModeSymlink != 0
}

func isLinkFileInfo(info os.FileInfo) bool {
	return info != nil && info.Mode()&os.ModeSymlink != 0
}

const (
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
	var (
		fd  int
		err error
	)
	for {
		fd, err = unix.Open(dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
		if !errors.Is(err, unix.EINTR) {
			break
		}
	}
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: dir, Err: err}
	}
	return os.NewFile(uintptr(fd), dir), nil
}

func isNotDirError(err error) bool {
	return errors.Is(err, syscall.ENOTDIR)
}

// pinnedDir keeps a single O_DIRECTORY|O_NONBLOCK directory fd open on Unix
// and performs all child ReadDir, Fstatat, and Openat operations directly
// against that fd, eliminating path re-open TOCTOU and FIFO blocking.
type pinnedDir struct {
	path string
	file *os.File
	info os.FileInfo
}

func openPinnedDir(dir string, expectedInfo os.FileInfo) (*pinnedDir, error) {
	f, err := openDirNonBlocking(dir)
	if err != nil {
		return nil, err
	}
	info, statErr := f.Stat()
	if statErr != nil || !info.IsDir() {
		_ = f.Close()
		if statErr != nil {
			return nil, statErr
		}
		return nil, syscall.ENOTDIR
	}
	if expectedInfo != nil && !os.SameFile(expectedInfo, info) {
		_ = f.Close()
		return nil, ErrSkillDirectoryUnreadable
	}
	return &pinnedDir{path: dir, file: f, info: info}, nil
}

func (d *pinnedDir) Close() error {
	if d == nil || d.file == nil {
		return nil
	}
	return d.file.Close()
}

func (d *pinnedDir) Info() os.FileInfo { return d.info }

func (d *pinnedDir) ReadDir(n int) ([]os.DirEntry, error) { return d.file.ReadDir(n) }

func (d *pinnedDir) lstatChildIdentity(name string) (childEntryIdentity, bool, error) {
	if name == "" || name == "." || name == ".." || strings.ContainsRune(name, '/') || strings.ContainsRune(name, 0) {
		return childEntryIdentity{}, false, ErrSkillDirectoryUnreadable
	}
	rawConn, err := d.file.SyscallConn()
	if err != nil {
		return childEntryIdentity{}, false, err
	}
	var (
		st      unix.Stat_t
		statErr error
	)
	if ctrlErr := rawConn.Control(func(dirFD uintptr) {
		for {
			statErr = unix.Fstatat(int(dirFD), name, &st, unix.AT_SYMLINK_NOFOLLOW)
			if !errors.Is(statErr, unix.EINTR) {
				break
			}
		}
	}); ctrlErr != nil {
		return childEntryIdentity{}, false, ctrlErr
	}
	if errors.Is(statErr, unix.ENOENT) {
		return childEntryIdentity{}, false, nil
	}
	if statErr != nil {
		return childEntryIdentity{}, false, statErr
	}
	return childEntryIdentity{
		key: fileIdentityKey{
			dev:       statFieldToUint64(st.Dev),
			ino:       statFieldToUint64(st.Ino),
			useDevIno: true,
		},
	}, true, nil
}

// openChildRegularNoFollow opens name relative to d's pinned directory fd
// using O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC so symlinks, FIFOs, and directories
// never block or escape.
func (d *pinnedDir) openChildRegularNoFollow(name string) (file *os.File, info os.FileInfo, isSymlink bool, err error) {
	if name == "" || name == "." || name == ".." || strings.ContainsRune(name, '/') || strings.ContainsRune(name, 0) {
		return nil, nil, false, ErrSkillDirectoryUnreadable
	}
	rawConn, err := d.file.SyscallConn()
	if err != nil {
		return nil, nil, false, err
	}
	var (
		fd      int
		openErr error
	)
	if ctrlErr := rawConn.Control(func(dirFD uintptr) {
		for {
			fd, openErr = unix.Openat(int(dirFD), name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
			if !errors.Is(openErr, unix.EINTR) {
				break
			}
		}
	}); ctrlErr != nil {
		return nil, nil, false, ctrlErr
	}
	if openErr != nil {
		if errors.Is(openErr, unix.ELOOP) || errors.Is(openErr, unix.EMLINK) {
			return nil, nil, true, nil
		}
		return nil, nil, false, &os.PathError{Op: "openat", Path: filepath.Join(d.path, name), Err: openErr}
	}
	f := os.NewFile(uintptr(fd), filepath.Join(d.path, name))
	st, statErr := f.Stat()
	if statErr != nil {
		_ = f.Close()
		return nil, nil, false, statErr
	}
	if !st.Mode().IsRegular() {
		_ = f.Close()
		return nil, st, false, nil
	}
	return f, st, false, nil
}

// readRegularFileNonBlocking opens path with O_NONBLOCK so a write-less FIFO
// swap never blocks, verifies via fstat that it is a regular file within
// maxBytes, and reads at most maxBytes+1 bytes.
func readRegularFileNonBlocking(path string, maxBytes int64) (raw []byte, regularAndBounded bool, err error) {
	var (
		fd      int
		openErr error
	)
	for {
		fd, openErr = unix.Open(path, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
		if !errors.Is(openErr, unix.EINTR) {
			break
		}
	}
	if openErr != nil {
		return nil, false, &os.PathError{Op: "open", Path: path, Err: openErr}
	}
	f := os.NewFile(uintptr(fd), path)
	defer f.Close()
	info, statErr := f.Stat()
	if statErr != nil {
		return nil, false, statErr
	}
	if !info.Mode().IsRegular() || info.Size() > maxBytes {
		return nil, false, nil
	}
	data, readErr := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if readErr != nil {
		return nil, false, readErr
	}
	if int64(len(data)) > maxBytes {
		return nil, false, nil
	}
	return data, true, nil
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
