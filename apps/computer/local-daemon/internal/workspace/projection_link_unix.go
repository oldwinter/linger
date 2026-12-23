//go:build !windows

package workspace

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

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
	if uinfo, ok := info.(unixStatFileInfo); ok {
		return uinfo.dev, uinfo.ino, true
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

func resolveDirEntryLinkTargetWithIdentityPlatform(entryPath string, _ os.FileInfo) (string, dirIdentity, error) {
	resolved, err := filepath.EvalSymlinks(entryPath)
	if err != nil {
		return "", dirIdentity{}, err
	}
	resolved = filepath.Clean(resolved)
	f, openErr := openDirNonBlocking(resolved)
	if openErr == nil {
		defer f.Close()
		info, statErr := f.Stat()
		if statErr != nil {
			return "", dirIdentity{}, statErr
		}
		return resolved, dirIdentityOf(info, resolved), nil
	}
	if isNotDirError(openErr) {
		info, statErr := os.Stat(resolved)
		if statErr != nil {
			return "", dirIdentity{}, statErr
		}
		return resolved, dirIdentityOf(info, resolved), nil
	}
	return "", dirIdentity{}, openErr
}

func resolveRealDirPathPlatform(path string) (string, error) {
	return filepath.EvalSymlinks(path)
}

func statDirWithIdentityPlatform(path string) (os.FileInfo, dirIdentity, error) {
	f, err := openDirNonBlocking(path)
	if err != nil {
		return nil, dirIdentity{}, err
	}
	defer f.Close()
	info, statErr := f.Stat()
	if statErr != nil {
		return nil, dirIdentity{}, statErr
	}
	if !info.IsDir() {
		return nil, dirIdentity{}, syscall.ENOTDIR
	}
	return info, dirIdentityOf(info, path), nil
}

func lstatNoFollowDirIdentityPlatform(path string) (os.FileInfo, dirIdentity, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, dirIdentity{}, err
	}
	return info, dirIdentityOf(info, path), nil
}

func resolveRealDirPathWithIdentityPlatform(path string) (string, dirIdentity, error) {
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", dirIdentity{}, err
	}
	resolved = filepath.Clean(resolved)
	_, id, err := statDirWithIdentityPlatform(resolved)
	if err != nil {
		return "", dirIdentity{}, err
	}
	return resolved, id, nil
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

func openDirNonBlockingNoFollow(dir string) (*os.File, error) {
	var (
		fd  int
		err error
	)
	for {
		fd, err = unix.Open(dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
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

func isSymlinkLoopError(err error) bool {
	return errors.Is(err, unix.ELOOP) || errors.Is(err, unix.EMLINK)
}

type unixStatFileInfo struct {
	name string
	size int64
	mode os.FileMode
	dev  uint64
	ino  uint64
}

func (u unixStatFileInfo) Name() string       { return u.name }
func (u unixStatFileInfo) Size() int64        { return u.size }
func (u unixStatFileInfo) Mode() os.FileMode  { return u.mode }
func (u unixStatFileInfo) ModTime() time.Time { return time.Time{} }
func (u unixStatFileInfo) IsDir() bool        { return u.mode.IsDir() }
func (u unixStatFileInfo) Sys() any           { return nil }

func unixModeToFileMode[T ~uint16 | ~uint32](rawMode T) os.FileMode {
	raw := uint32(rawMode)
	fm := os.FileMode(raw & 0o777)
	switch raw & unix.S_IFMT {
	case unix.S_IFDIR:
		fm |= os.ModeDir
	case unix.S_IFLNK:
		fm |= os.ModeSymlink
	case unix.S_IFIFO:
		fm |= os.ModeNamedPipe
	case unix.S_IFSOCK:
		fm |= os.ModeSocket
	case unix.S_IFCHR:
		fm |= os.ModeDevice | os.ModeCharDevice
	case unix.S_IFBLK:
		fm |= os.ModeDevice
	}
	return fm
}

// pinnedDir keeps a single O_DIRECTORY|O_NONBLOCK directory fd open on Unix
// and performs all child ReadDir, Fstatat, Openat, Readlinkat, Unlinkat,
// Symlinkat, Renameat, Mkdirat, and UtimesNanoAt operations directly against
// that fd, eliminating path re-open TOCTOU and FIFO blocking.
type pinnedDir struct {
	path string
	file *os.File
	info os.FileInfo
	id   dirIdentity
}

func newPinnedDirFromFile(dir string, f *os.File) (*pinnedDir, error) {
	info, statErr := f.Stat()
	if statErr != nil || !info.IsDir() {
		_ = f.Close()
		if statErr != nil {
			return nil, statErr
		}
		return nil, syscall.ENOTDIR
	}
	return &pinnedDir{
		path: dir,
		file: f,
		info: info,
		id:   dirIdentityOf(info, dir),
	}, nil
}

// openPinnedDir opens dir and strictly requires expected to be valid and match
// the opened directory's physical identity (P1-8).
func openPinnedDir(dir string, expected dirIdentity) (*pinnedDir, error) {
	if !expected.valid() {
		return nil, ErrSkillDirectoryUnreadable
	}
	f, err := openDirNonBlocking(dir)
	if err != nil {
		return nil, err
	}
	pdir, err := newPinnedDirFromFile(dir, f)
	if err != nil {
		return nil, err
	}
	if !expected.matches(pdir.id) {
		_ = pdir.Close()
		return nil, ErrSkillDirectoryUnreadable
	}
	return pdir, nil
}

// openPinnedDirFresh opens dir non-blockingly when no prior identity was
// validated; callers immediately read Identity()/Info() from the handle itself.
func openPinnedDirFresh(dir string) (*pinnedDir, error) {
	f, err := openDirNonBlocking(dir)
	if err != nil {
		return nil, err
	}
	return newPinnedDirFromFile(dir, f)
}

// openPinnedDirNoFollow opens dir strictly as a non-symlink real directory
// without blocking on write-less FIFOs (single O_DIRECTORY|O_NOFOLLOW|O_NONBLOCK syscall).
func openPinnedDirNoFollow(dir string) (*pinnedDir, error) {
	f, err := openDirNonBlockingNoFollow(dir)
	if err != nil {
		return nil, err
	}
	return newPinnedDirFromFile(dir, f)
}

func (d *pinnedDir) Close() error {
	if d == nil || d.file == nil {
		return nil
	}
	return d.file.Close()
}

func (d *pinnedDir) Info() os.FileInfo     { return d.info }
func (d *pinnedDir) Identity() dirIdentity { return d.id }
func (d *pinnedDir) Path() string          { return d.path }

func (d *pinnedDir) ReadDir(n int) ([]os.DirEntry, error) { return d.file.ReadDir(n) }

// forEachEntryBatched opens a fresh open-file-description for the exact same
// pinned inode via openat(dirFD, ".", O_DIRECTORY|O_NONBLOCK) so repeated
// passes always start at offset 0 without ever re-resolving a filesystem path.
func (d *pinnedDir) forEachEntryBatched(batchSize int, visit func(os.DirEntry) error) error {
	if d == nil || d.file == nil {
		return ErrSkillDirectoryUnreadable
	}
	if batchSize <= 0 {
		batchSize = skillDirReadBatchSize
	}
	rawConn, err := d.file.SyscallConn()
	if err != nil {
		return err
	}
	var (
		fd      int
		openErr error
	)
	if ctrlErr := rawConn.Control(func(dirFD uintptr) {
		for {
			fd, openErr = unix.Openat(int(dirFD), ".", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
			if !errors.Is(openErr, unix.EINTR) {
				break
			}
		}
	}); ctrlErr != nil {
		return ctrlErr
	}
	if openErr != nil {
		return &os.PathError{Op: "openat", Path: d.path, Err: openErr}
	}
	cursor := os.NewFile(uintptr(fd), d.path)
	defer cursor.Close()
	for {
		chunk, readErr := cursor.ReadDir(batchSize)
		for _, entry := range chunk {
			if err := visit(entry); err != nil {
				return err
			}
		}
		if errors.Is(readErr, io.EOF) {
			return nil
		}
		if readErr != nil {
			return readErr
		}
		if len(chunk) == 0 {
			return nil
		}
	}
}

func (d *pinnedDir) lstatChild(name string) (os.FileInfo, error) {
	if !isValidSinglePathComponent(name) {
		return nil, ErrSkillDirectoryUnreadable
	}
	rawConn, err := d.file.SyscallConn()
	if err != nil {
		return nil, err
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
		return nil, ctrlErr
	}
	if statErr != nil {
		return nil, &os.PathError{Op: "lstat", Path: filepath.Join(d.path, name), Err: statErr}
	}
	return unixStatFileInfo{
		name: name,
		size: st.Size,
		mode: unixModeToFileMode(st.Mode),
		dev:  statFieldToUint64(st.Dev),
		ino:  statFieldToUint64(st.Ino),
	}, nil
}

func (d *pinnedDir) lstatChildIdentity(name string) (childEntryIdentity, bool, error) {
	info, err := d.lstatChild(name)
	if errors.Is(err, os.ErrNotExist) {
		return childEntryIdentity{}, false, nil
	}
	if err != nil {
		return childEntryIdentity{}, false, err
	}
	uinfo := info.(unixStatFileInfo)
	return childEntryIdentity{
		key: fileIdentityKey{
			dev:       uinfo.dev,
			ino:       uinfo.ino,
			useDevIno: true,
		},
	}, true, nil
}

// openChildRegularNoFollow opens name relative to d's pinned directory fd
// using O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC so symlinks, FIFOs, and directories
// never block or escape.
func (d *pinnedDir) openChildRegularNoFollow(name string) (file *os.File, info os.FileInfo, isSymlink bool, err error) {
	if !isValidSinglePathComponent(name) {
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
		if isSymlinkLoopError(openErr) {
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

// ReadChildRegularNoFollow reads child name relative to d using a single
// O_RDONLY|O_NOFOLLOW|O_NONBLOCK openat + fstat verification, returning
// (data, true, nil) for a bounded regular file, (nil, false, nil) for a
// non-regular/oversized/symlink file, or an error (including os.ErrNotExist).
func (d *pinnedDir) ReadChildRegularNoFollow(name string, maxBytes int64) ([]byte, bool, error) {
	f, st, isSym, err := d.openChildRegularNoFollow(name)
	if err != nil {
		return nil, false, err
	}
	if isSym || f == nil {
		return nil, false, nil
	}
	defer f.Close()
	if st.Size() > maxBytes {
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

func (d *pinnedDir) openChildDirNoFollow(name string) (*pinnedDir, error) {
	if !isValidSinglePathComponent(name) {
		return nil, ErrSkillDirectoryUnreadable
	}
	rawConn, err := d.file.SyscallConn()
	if err != nil {
		return nil, err
	}
	var (
		fd      int
		openErr error
	)
	if ctrlErr := rawConn.Control(func(dirFD uintptr) {
		for {
			fd, openErr = unix.Openat(int(dirFD), name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
			if !errors.Is(openErr, unix.EINTR) {
				break
			}
		}
	}); ctrlErr != nil {
		return nil, ctrlErr
	}
	if openErr != nil {
		return nil, &os.PathError{Op: "openat", Path: filepath.Join(d.path, name), Err: openErr}
	}
	return newPinnedDirFromFile(filepath.Join(d.path, name), os.NewFile(uintptr(fd), filepath.Join(d.path, name)))
}

func (d *pinnedDir) ensureChildDirNoFollow(name string, perm os.FileMode) (*pinnedDir, error) {
	if !isValidSinglePathComponent(name) {
		return nil, ErrSkillDirectoryUnreadable
	}
	rawConn, err := d.file.SyscallConn()
	if err != nil {
		return nil, err
	}
	var mkErr error
	if ctrlErr := rawConn.Control(func(dirFD uintptr) {
		for {
			mkErr = unix.Mkdirat(int(dirFD), name, uint32(perm&0o777))
			if !errors.Is(mkErr, unix.EINTR) {
				break
			}
		}
	}); ctrlErr != nil {
		return nil, ctrlErr
	}
	if mkErr != nil && !errors.Is(mkErr, unix.EEXIST) {
		return nil, &os.PathError{Op: "mkdirat", Path: filepath.Join(d.path, name), Err: mkErr}
	}
	return d.openChildDirNoFollow(name)
}

func (d *pinnedDir) readlinkChild(name string) (string, error) {
	if !isValidSinglePathComponent(name) {
		return "", ErrSkillDirectoryUnreadable
	}
	rawConn, err := d.file.SyscallConn()
	if err != nil {
		return "", err
	}
	for size := 256; size <= 65536; size *= 2 {
		buf := make([]byte, size)
		var (
			n       int
			readErr error
		)
		if ctrlErr := rawConn.Control(func(dirFD uintptr) {
			for {
				n, readErr = unix.Readlinkat(int(dirFD), name, buf)
				if !errors.Is(readErr, unix.EINTR) {
					break
				}
			}
		}); ctrlErr != nil {
			return "", ctrlErr
		}
		if readErr != nil {
			return "", &os.PathError{Op: "readlinkat", Path: filepath.Join(d.path, name), Err: readErr}
		}
		if n < size {
			return string(buf[:n]), nil
		}
	}
	return "", ErrSkillDirectoryUnreadable
}

func (d *pinnedDir) removeChild(name string) error {
	if !isValidSinglePathComponent(name) {
		return ErrSkillDirectoryUnreadable
	}
	rawConn, err := d.file.SyscallConn()
	if err != nil {
		return err
	}
	var unlinkErr error
	if ctrlErr := rawConn.Control(func(dirFD uintptr) {
		for {
			unlinkErr = unix.Unlinkat(int(dirFD), name, 0)
			if !errors.Is(unlinkErr, unix.EINTR) {
				break
			}
		}
		if errors.Is(unlinkErr, unix.EISDIR) || errors.Is(unlinkErr, unix.EPERM) {
			for {
				rmdirErr := unix.Unlinkat(int(dirFD), name, unix.AT_REMOVEDIR)
				if !errors.Is(rmdirErr, unix.EINTR) {
					if rmdirErr == nil {
						unlinkErr = nil
					}
					break
				}
			}
		}
	}); ctrlErr != nil {
		return ctrlErr
	}
	if unlinkErr != nil {
		return &os.PathError{Op: "remove", Path: filepath.Join(d.path, name), Err: unlinkErr}
	}
	return nil
}

// removeChildTree recursively deletes child name strictly inside d without
// ever following symlinks (P1-7).
func (d *pinnedDir) removeChildTree(name string) error {
	return d.removeChildTreeBounded(name, 0)
}

func (d *pinnedDir) removeChildTreeBounded(name string, depth int) error {
	if depth > 64 {
		return ErrSkillDirectoryUnreadable
	}
	info, err := d.lstatChild(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.IsDir() || isLinkFileInfo(info) {
		err := d.removeChild(name)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	child, err := d.openChildDirNoFollow(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var childNames []string
	walkErr := child.forEachEntryBatched(skillDirReadBatchSize, func(entry os.DirEntry) error {
		childNames = append(childNames, entry.Name())
		return nil
	})
	if walkErr == nil {
		for _, cn := range childNames {
			if err := child.removeChildTreeBounded(cn, depth+1); err != nil {
				walkErr = err
				break
			}
		}
	}
	_ = child.Close()
	if walkErr != nil {
		return walkErr
	}
	err = d.removeChild(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func (d *pinnedDir) symlinkChild(target, name string) error {
	if !isValidSinglePathComponent(name) {
		return ErrSkillDirectoryUnreadable
	}
	rawConn, err := d.file.SyscallConn()
	if err != nil {
		return err
	}
	var linkErr error
	if ctrlErr := rawConn.Control(func(dirFD uintptr) {
		for {
			linkErr = unix.Symlinkat(target, int(dirFD), name)
			if !errors.Is(linkErr, unix.EINTR) {
				break
			}
		}
	}); ctrlErr != nil {
		return ctrlErr
	}
	if linkErr != nil {
		return &os.LinkError{Op: "symlink", Old: target, New: filepath.Join(d.path, name), Err: linkErr}
	}
	return nil
}

func (d *pinnedDir) resolveParentAndBase(name string) (*pinnedDir, string, bool, error) {
	cleaned := filepath.Clean(name)
	if !filepath.IsLocal(cleaned) || cleaned == "." {
		return nil, "", false, errors.New("invalid local path")
	}
	dirPart := filepath.Dir(cleaned)
	base := filepath.Base(cleaned)
	if !isValidSinglePathComponent(base) {
		return nil, "", false, errors.New("invalid local path")
	}
	if dirPart == "." {
		return d, base, false, nil
	}
	parts := strings.Split(filepath.ToSlash(dirPart), "/")
	cur := d
	owned := false
	for _, part := range parts {
		next, err := cur.openChildDirNoFollow(part)
		if owned {
			_ = cur.Close()
		}
		if err != nil {
			return nil, "", false, err
		}
		cur = next
		owned = true
	}
	return cur, base, owned, nil
}

func (d *pinnedDir) openChildReadFollowNonBlocking(name string) (*os.File, error) {
	if !isValidSinglePathComponent(name) {
		return nil, ErrSkillDirectoryUnreadable
	}
	rawConn, err := d.file.SyscallConn()
	if err != nil {
		return nil, err
	}
	var (
		fd      int
		openErr error
	)
	if ctrlErr := rawConn.Control(func(dirFD uintptr) {
		for {
			fd, openErr = unix.Openat(int(dirFD), name, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
			if !errors.Is(openErr, unix.EINTR) {
				break
			}
		}
	}); ctrlErr != nil {
		return nil, ctrlErr
	}
	if openErr != nil {
		return nil, &os.PathError{Op: "openat", Path: filepath.Join(d.path, name), Err: openErr}
	}
	return os.NewFile(uintptr(fd), filepath.Join(d.path, name)), nil
}

func (d *pinnedDir) ReadLocalRegularNoFollow(name string, maxBytes int64) ([]byte, bool, error) {
	parent, base, owned, err := d.resolveParentAndBase(name)
	if err != nil {
		return nil, false, err
	}
	if owned {
		defer parent.Close()
	}
	return parent.ReadChildRegularNoFollow(base, maxBytes)
}

func (d *pinnedDir) Open(name string) (*os.File, error) {
	parent, base, owned, err := d.resolveParentAndBase(name)
	if err != nil {
		return nil, err
	}
	if owned {
		defer parent.Close()
	}
	f, _, isSym, openErr := parent.openChildRegularNoFollow(base)
	if openErr != nil {
		return nil, openErr
	}
	if isSym {
		return nil, &os.PathError{Op: "open", Path: filepath.Join(d.path, name), Err: unix.ELOOP}
	}
	if f == nil {
		return nil, &os.PathError{Op: "open", Path: filepath.Join(d.path, name), Err: syscall.EINVAL}
	}
	return f, nil
}

func (d *pinnedDir) OpenFile(name string, flag int, perm os.FileMode) (*os.File, error) {
	parent, base, owned, err := d.resolveParentAndBase(name)
	if err != nil {
		return nil, err
	}
	if owned {
		defer parent.Close()
	}
	rawConn, err := parent.file.SyscallConn()
	if err != nil {
		return nil, err
	}
	openFlags := flag | unix.O_NOFOLLOW | unix.O_NONBLOCK | unix.O_CLOEXEC
	var (
		fd      int
		openErr error
	)
	if ctrlErr := rawConn.Control(func(dirFD uintptr) {
		for {
			fd, openErr = unix.Openat(int(dirFD), base, openFlags, uint32(perm&0o777))
			if !errors.Is(openErr, unix.EINTR) {
				break
			}
		}
	}); ctrlErr != nil {
		return nil, ctrlErr
	}
	if openErr != nil {
		return nil, &os.PathError{Op: "openat", Path: filepath.Join(d.path, name), Err: openErr}
	}
	return os.NewFile(uintptr(fd), filepath.Join(d.path, name)), nil
}

func (d *pinnedDir) Remove(name string) error {
	parent, base, owned, err := d.resolveParentAndBase(name)
	if err != nil {
		return err
	}
	if owned {
		defer parent.Close()
	}
	return parent.removeChild(base)
}

func (d *pinnedDir) Rename(oldname, newname string) error {
	oldParent, oldBase, oldOwned, err := d.resolveParentAndBase(oldname)
	if err != nil {
		return err
	}
	if oldOwned {
		defer oldParent.Close()
	}
	newParent, newBase, newOwned, err := d.resolveParentAndBase(newname)
	if err != nil {
		return err
	}
	if newOwned {
		defer newParent.Close()
	}
	oldConn, err := oldParent.file.SyscallConn()
	if err != nil {
		return err
	}
	newConn, err := newParent.file.SyscallConn()
	if err != nil {
		return err
	}
	var renameErr error
	var innerCtrlErr error
	if ctrlErr := oldConn.Control(func(oldFD uintptr) {
		innerCtrlErr = newConn.Control(func(newFD uintptr) {
			for {
				renameErr = unix.Renameat(int(oldFD), oldBase, int(newFD), newBase)
				if !errors.Is(renameErr, unix.EINTR) {
					break
				}
			}
		})
	}); ctrlErr != nil {
		return ctrlErr
	}
	if innerCtrlErr != nil {
		return innerCtrlErr
	}
	if renameErr != nil {
		return &os.LinkError{Op: "rename", Old: filepath.Join(d.path, oldname), New: filepath.Join(d.path, newname), Err: renameErr}
	}
	return nil
}

func (d *pinnedDir) Chtimes(name string, atime, mtime time.Time) error {
	parent, base, owned, err := d.resolveParentAndBase(name)
	if err != nil {
		return err
	}
	if owned {
		defer parent.Close()
	}
	rawConn, err := parent.file.SyscallConn()
	if err != nil {
		return err
	}
	ts := []unix.Timespec{
		unix.NsecToTimespec(atime.UnixNano()),
		unix.NsecToTimespec(mtime.UnixNano()),
	}
	var utimesErr error
	if ctrlErr := rawConn.Control(func(dirFD uintptr) {
		for {
			utimesErr = unix.UtimesNanoAt(int(dirFD), base, ts, unix.AT_SYMLINK_NOFOLLOW)
			if !errors.Is(utimesErr, unix.EINTR) {
				break
			}
		}
	}); ctrlErr != nil {
		return ctrlErr
	}
	if utimesErr != nil {
		return &os.PathError{Op: "chtimes", Path: filepath.Join(d.path, name), Err: utimesErr}
	}
	return nil
}

// ReplaceFile atomically writes data to child name via an exclusive temporary
// file and renameat inside d, syncing to disk when syncFile is true.
func (d *pinnedDir) ReplaceFile(name, tempName string, data []byte, syncFile bool) (retErr error) {
	if err := d.Remove(tempName); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	out, err := d.OpenFile(tempName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer func() {
		if retErr != nil {
			_ = d.Remove(tempName)
		}
	}()
	_, writeErr := out.Write(data)
	var syncErr error
	if writeErr == nil && syncFile {
		syncErr = out.Sync()
	}
	closeErr := out.Close()
	if err := errors.Join(writeErr, syncErr, closeErr); err != nil {
		return err
	}
	return d.Rename(tempName, name)
}

func openFileReadNonBlocking(path string) (*os.File, error) {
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
		return nil, &os.PathError{Op: "open", Path: path, Err: openErr}
	}
	return os.NewFile(uintptr(fd), path), nil
}

// readRegularFileNonBlocking opens path with O_NONBLOCK so a write-less FIFO
// swap never blocks, verifies via fstat that it is a regular file within
// maxBytes, and reads at most maxBytes+1 bytes.
func readRegularFileNonBlocking(path string, maxBytes int64) (raw []byte, regularAndBounded bool, err error) {
	f, openErr := openFileReadNonBlocking(path)
	if openErr != nil {
		return nil, false, openErr
	}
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

// createExclusiveDirectoryLinkInDir creates linkName inside the pinned
// skillsDir handle without removing any pre-existing entry, eliminating
// directory-rename TOCTOU between validation and symlink creation.
func createExclusiveDirectoryLinkInDir(skillsDir *pinnedDir, linkName, source string) error {
	info, err := os.Stat(source)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errors.New("Skill projection source is not a directory")
	}
	return skillsDir.symlinkChild(source, linkName)
}
