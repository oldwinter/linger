//go:build !windows

package privatefs

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

func cleanValidatedLeafPath(path string) (cleanPath, parent, base string, err error) {
	if strings.TrimSpace(path) == "" || strings.ContainsRune(path, 0) {
		return "", "", "", errors.New("invalid private file path")
	}
	cleanPath = filepath.Clean(path)
	parent = filepath.Dir(cleanPath)
	base = filepath.Base(cleanPath)
	if base == "" || base == "." || base == ".." || base == string(filepath.Separator) {
		return "", "", "", errors.New("invalid private file path")
	}
	return cleanPath, parent, base, nil
}

// AtomicOverwriteFile atomically publishes data to path inside a pinned 0700
// private parent directory. It ensures the parent directory is private and
// non-symlinked, rejects unsafe pre-existing targets (symlinks, directories,
// FIFOs, hard-linked files, foreign-owned files, or group/world-accessible
// modes), writes and fsyncs an exclusive 0600 temporary file inside the pinned
// parent descriptor, atomically renames it into place via renameat, and always
// removes the temporary file if publication fails.
func AtomicOverwriteFile(path string, data []byte) error {
	cleanPath, parent, base, err := cleanValidatedLeafPath(path)
	if err != nil {
		return err
	}

	parentFile, err := ensureDirHandle(parent)
	if err != nil {
		return err
	}
	defer parentFile.Close()
	parentFD := int(parentFile.Fd())

	openExisting := func(string) (*os.File, error) {
		fd, openErr := unix.Openat(
			parentFD,
			base,
			unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC,
			0,
		)
		if openErr != nil {
			return nil, &os.PathError{Op: "open", Path: cleanPath, Err: openErr}
		}
		return os.NewFile(uintptr(fd), cleanPath), nil
	}
	existing, err := openValidatedRegularFile(cleanPath, true, unlinkedOpenRetryDelays, openExisting, safe, time.Sleep)
	if err == nil {
		_ = existing.Close()
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return err
	}
	tmpBase := "." + base + "." + hex.EncodeToString(nonce[:]) + ".tmp"
	tmpPath := filepath.Join(parent, tmpBase)
	tmpFD, err := unix.Openat(
		parentFD,
		tmpBase,
		unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC,
		0o600,
	)
	if err != nil {
		return &os.PathError{Op: "open", Path: tmpPath, Err: err}
	}
	tmpFile := os.NewFile(uintptr(tmpFD), tmpPath)
	published := false
	closed := false
	defer func() {
		if !closed {
			_ = tmpFile.Close()
		}
		if !published {
			_ = unix.Unlinkat(parentFD, tmpBase, 0)
		}
	}()

	tmpInfo, err := safeStat(tmpFile, "file", true)
	if err != nil {
		return err
	}
	if tmpInfo.Mode().Perm() != 0o600 {
		if err := tmpFile.Chmod(0o600); err != nil {
			return err
		}
		if err := safe(tmpFile, "file", true); err != nil {
			return err
		}
	}
	if _, err := tmpFile.Write(data); err != nil {
		return err
	}
	if err := tmpFile.Sync(); err != nil {
		return err
	}
	closed = true
	if err := tmpFile.Close(); err != nil {
		return err
	}
	if err := unix.Renameat(parentFD, tmpBase, parentFD, base); err != nil {
		return &os.LinkError{Op: "rename", Old: tmpPath, New: cleanPath, Err: err}
	}
	published = true
	_ = parentFile.Sync()
	return nil
}

// OverwriteExistingFile performs a non-atomic, in-place overwrite of an
// existing regular file inside a validated pinned parent directory. It opens
// the parent via O_NOFOLLOW, opens the leaf relative to that pinned directory
// descriptor with O_WRONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC (so symlinks fail
// closed and FIFOs never block), verifies ownership (matching both effective
// and real UID), single-link regular-file identity, absence of special bits,
// and HasTrustedUnixWritePermissions (strictly rejecting 0666 and untrusted
// 0660 while allowing self-owned 0644 to be tightened), calls
// protectOpenedFile to fchmod the opened handle to 0600, then re-fstats the
// opened handle with strict ownerOnly (0o077) safeStat validation before
// truncating, writing, and fsyncing on that exact handle.
func OverwriteExistingFile(path string, data []byte) error {
	cleanPath, parent, base, err := cleanValidatedLeafPath(path)
	if err != nil {
		return err
	}

	parentFile, err := openValidatedParentDir(parent, false)
	if err != nil {
		return err
	}
	defer parentFile.Close()

	fd, err := unix.Openat(
		int(parentFile.Fd()),
		base,
		unix.O_WRONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC,
		0,
	)
	if err != nil {
		return &os.PathError{Op: "open", Path: cleanPath, Err: err}
	}
	file := os.NewFile(uintptr(fd), cleanPath)
	closed := false
	defer func() {
		if !closed {
			_ = file.Close()
		}
	}()

	info, err := file.Stat()
	if err != nil {
		return err
	}
	uid, euid := os.Getuid(), os.Geteuid()
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || uid < 0 || euid < 0 || uint64(stat.Uid) != uint64(euid) || uint64(stat.Uid) != uint64(uid) {
		return errors.New("path is not owned by the current user")
	}
	if !info.Mode().IsRegular() {
		return errors.New("path is not a single regular file")
	}
	if stat.Nlink == 0 {
		return fs.ErrNotExist
	}
	if stat.Nlink != 1 {
		return errors.New("path is not a single regular file")
	}
	absPath := cleanPath
	if resolved, absErr := filepath.Abs(cleanPath); absErr == nil {
		absPath = resolved
	}
	if info.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 || !HasTrustedUnixWritePermissions(absPath, info) {
		return errUnsafePathPermissions
	}
	if err := protectOpenedFile(file); err != nil {
		if errors.Is(err, errUnlinkedRegularFile) {
			return fs.ErrNotExist
		}
		return err
	}
	postInfo, err := safeStat(file, "file", true)
	if err != nil {
		if errors.Is(err, errUnlinkedRegularFile) {
			return fs.ErrNotExist
		}
		return err
	}
	if !os.SameFile(info, postInfo) || postInfo.Mode().Perm()&0o077 != 0 {
		return errUnsafePathPermissions
	}
	if err := file.Truncate(0); err != nil {
		return err
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return err
	}
	if _, err := file.Write(data); err != nil {
		return err
	}
	if err := file.Sync(); err != nil {
		return err
	}
	closed = true
	return file.Close()
}

// ReadFileInValidatedParent opens path relative to an O_NOFOLLOW-validated
// pinned parent directory (symmetric with AtomicOverwriteFile, RemoveFile, and
// OverwriteExistingFile), validates the opened regular file as owner-only, and
// reads at most maximum bytes. Negative limits fail closed; zero defaults to
// 1 MiB. Symlinked or unsafe immediate parent directories, symlinked leaves,
// FIFOs, hard-linked files, and oversized files fail closed.
func ReadFileInValidatedParent(path string, maximum int64) ([]byte, error) {
	if maximum < 0 {
		return nil, errors.New("invalid private file size limit")
	}
	if maximum == 0 {
		maximum = 1024 * 1024
	}
	cleanPath, parent, base, err := cleanValidatedLeafPath(path)
	if err != nil {
		return nil, err
	}

	parentFile, err := openValidatedParentDir(parent, false)
	if err != nil {
		return nil, err
	}
	defer parentFile.Close()

	openAt := func(string) (*os.File, error) {
		fd, openErr := unix.Openat(
			int(parentFile.Fd()),
			base,
			unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC,
			0,
		)
		if openErr != nil {
			return nil, &os.PathError{Op: "open", Path: cleanPath, Err: openErr}
		}
		return os.NewFile(uintptr(fd), cleanPath), nil
	}
	file, err := openValidatedRegularFile(cleanPath, true, unlinkedOpenRetryDelays, openAt, safe, time.Sleep)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	var reader io.Reader = file
	if maximum < math.MaxInt64 {
		reader = io.LimitReader(file, maximum+1)
	}
	data, err := io.ReadAll(reader)
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maximum {
		return nil, errors.New("private file exceeds size limit")
	}
	return data, nil
}
