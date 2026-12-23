//go:build windows

package workspace

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"syscall"
	"time"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

// isCandidateDirEntryType includes os.ModeIrregular on Windows because Go 1.26
// reports NTFS directory junctions (IO_REPARSE_TAG_MOUNT_POINT) as
// ModeIrregular rather than ModeSymlink.
func isCandidateDirEntryType(mode os.FileMode) bool {
	return mode.IsDir() || mode&os.ModeSymlink != 0 || mode&os.ModeIrregular != 0
}

func isWindowsReparsePoint(info os.FileInfo) bool {
	if info == nil {
		return false
	}
	attr, ok := info.Sys().(*syscall.Win32FileAttributeData)
	return ok && attr.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0
}

func isLinkFileInfo(info os.FileInfo) bool {
	if info == nil {
		return false
	}
	return info.Mode()&os.ModeSymlink != 0 || info.Mode()&os.ModeIrregular != 0 || isWindowsReparsePoint(info)
}

const (
	codexCLINOENTErrorBytes = len("The system cannot find the file specified. (os error 2)")
)

func windowsIdentityFromHandle(handle windows.Handle) (dirIdentity, uint32, error) {
	var byHandle windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &byHandle); err != nil {
		return dirIdentity{}, 0, err
	}
	fileIndex := (uint64(byHandle.FileIndexHigh) << 32) | uint64(byHandle.FileIndexLow)
	return dirIdentity{
		dev:       uint64(byHandle.VolumeSerialNumber),
		ino:       fileIndex,
		useDevIno: true,
	}, byHandle.FileAttributes, nil
}

func windowsFinalPathFromHandle(handle windows.Handle) (string, error) {
	buf := make([]uint16, 32768)
	n, err := windows.GetFinalPathNameByHandle(handle, &buf[0], uint32(len(buf)), 0)
	if err != nil {
		return "", err
	}
	if n == 0 || n >= uint32(len(buf)) {
		return "", errors.New("final path name exceeds buffer")
	}
	return normalizeWindowsFinalPath(windows.UTF16ToString(buf[:n]))
}

func platformFileIdentityKey(_ os.FileInfo, path string) (uint64, uint64, bool) {
	if path == "" {
		return 0, 0, false
	}
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return 0, 0, false
	}
	handle, err := windows.CreateFile(
		name,
		windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS,
		0,
	)
	if err != nil {
		return 0, 0, false
	}
	defer windows.CloseHandle(handle)
	id, _, err := windowsIdentityFromHandle(handle)
	if err != nil || !id.useDevIno {
		return 0, 0, false
	}
	return id.dev, id.ino, true
}

// windowsFinalPathAndIdentity resolves final canonical path AND synchronously
// captures (VolumeSerialNumber, FileIndex) from the EXACT same opened handle,
// eliminating Go's lazy os.Stat file-ID loading window (P1-9).
func windowsFinalPathAndIdentity(path string, requireDir bool) (string, dirIdentity, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return "", dirIdentity{}, err
	}
	handle, err := windows.CreateFile(
		name,
		windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS,
		0,
	)
	if err != nil {
		return "", dirIdentity{}, err
	}
	defer windows.CloseHandle(handle)
	id, attrs, err := windowsIdentityFromHandle(handle)
	if err != nil {
		return "", dirIdentity{}, err
	}
	if requireDir && attrs&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
		return "", dirIdentity{}, syscall.ENOTDIR
	}
	normalized, err := windowsFinalPathFromHandle(handle)
	if err != nil {
		return "", dirIdentity{}, err
	}
	if info, statErr := os.Stat(normalized); statErr == nil {
		id.info = info
	}
	return normalized, id, nil
}

// resolveDirEntryLinkTargetPlatform strictly requires GetFinalPathNameByHandle
// on Windows and never falls back to filepath.EvalSymlinks (which can retain an
// unresolved ModeIrregular junction path when final-path resolution fails).
func resolveDirEntryLinkTargetPlatform(entryPath string, _ os.FileInfo) (string, error) {
	normalized, _, err := windowsFinalPathAndIdentity(entryPath, false)
	return normalized, err
}

func resolveRealDirPathPlatform(path string) (string, error) {
	normalized, _, err := windowsFinalPathAndIdentity(path, true)
	return normalized, err
}

func resolveRealDirPathWithIdentityPlatform(path string) (string, dirIdentity, error) {
	return windowsFinalPathAndIdentity(path, true)
}

func resolveRealFilePathPlatform(path string) (string, error) {
	normalized, _, err := windowsFinalPathAndIdentity(path, false)
	return normalized, err
}

func openDirNonBlocking(dir string) (*os.File, error) {
	info, err := os.Stat(dir)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, syscall.ENOTDIR
	}
	f, err := os.Open(dir)
	if err != nil {
		return nil, err
	}
	fdInfo, statErr := f.Stat()
	if statErr != nil || !fdInfo.IsDir() || !os.SameFile(info, fdInfo) {
		_ = f.Close()
		if statErr != nil {
			return nil, statErr
		}
		return nil, syscall.ENOTDIR
	}
	return f, nil
}

func isNotDirError(err error) bool {
	return errors.Is(err, syscall.ENOTDIR) || errors.Is(err, windows.ERROR_DIRECTORY)
}

type pinnedDir struct {
	path       string
	file       *os.File
	root       *os.Root
	lockHandle windows.Handle // held without FILE_SHARE_DELETE when noFollowLock=true (P1-10)
	info       os.FileInfo
	id         dirIdentity
}

func openPinnedDirInternal(dir string, noFollowLock bool) (*pinnedDir, error) {
	var (
		lockHandle windows.Handle
		id         dirIdentity
	)
	if noFollowLock {
		name, err := windows.UTF16PtrFromString(dir)
		if err != nil {
			return nil, err
		}
		// Hold a directory handle WITHOUT FILE_SHARE_DELETE while verifying
		// that dir is a real non-reparse directory, blocking external directory
		// renames or replacements for the entire transaction lifetime (P1-10).
		h, err := windows.CreateFile(
			name,
			windows.FILE_READ_ATTRIBUTES,
			windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE,
			nil,
			windows.OPEN_EXISTING,
			windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS,
			0,
		)
		if err != nil {
			return nil, &os.PathError{Op: "open", Path: dir, Err: err}
		}
		hid, attrs, idErr := windowsIdentityFromHandle(h)
		if idErr != nil {
			_ = windows.CloseHandle(h)
			return nil, idErr
		}
		if attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || attrs&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
			_ = windows.CloseHandle(h)
			return nil, errors.New("Runtime home must remain a real directory")
		}
		if _, fpErr := windowsFinalPathFromHandle(h); fpErr != nil {
			_ = windows.CloseHandle(h)
			return nil, fpErr
		}
		lockHandle = h
		id = hid
	}

	cleanupLock := func() {
		if lockHandle != 0 {
			_ = windows.CloseHandle(lockHandle)
		}
	}

	f, err := openDirNonBlocking(dir)
	if err != nil {
		cleanupLock()
		return nil, err
	}
	fdInfo, statErr := f.Stat()
	if statErr != nil || !fdInfo.IsDir() {
		_ = f.Close()
		cleanupLock()
		if statErr != nil {
			return nil, statErr
		}
		return nil, syscall.ENOTDIR
	}
	fdID, _, fdIDErr := windowsIdentityFromHandle(windows.Handle(f.Fd()))
	if fdIDErr != nil {
		_ = f.Close()
		cleanupLock()
		return nil, fdIDErr
	}
	fdID.info = fdInfo
	if noFollowLock && !id.matches(fdID) {
		_ = f.Close()
		cleanupLock()
		return nil, ErrSkillDirectoryUnreadable
	}
	dirRoot, rootErr := os.OpenRoot(dir)
	if rootErr != nil {
		_ = f.Close()
		cleanupLock()
		return nil, rootErr
	}
	rootInfo, rootStatErr := dirRoot.Stat(".")
	if rootStatErr != nil || !rootInfo.IsDir() || !os.SameFile(fdInfo, rootInfo) {
		_ = dirRoot.Close()
		_ = f.Close()
		cleanupLock()
		if rootStatErr != nil {
			return nil, rootStatErr
		}
		return nil, ErrSkillDirectoryUnreadable
	}
	return &pinnedDir{
		path:       dir,
		file:       f,
		root:       dirRoot,
		lockHandle: lockHandle,
		info:       fdInfo,
		id:         fdID,
	}, nil
}

func openPinnedDir(dir string, expected dirIdentity) (*pinnedDir, error) {
	if !expected.valid() {
		return nil, ErrSkillDirectoryUnreadable
	}
	pdir, err := openPinnedDirInternal(dir, false)
	if err != nil {
		return nil, err
	}
	if !expected.matches(pdir.id) {
		_ = pdir.Close()
		return nil, ErrSkillDirectoryUnreadable
	}
	return pdir, nil
}

func openPinnedDirFresh(dir string) (*pinnedDir, error) {
	return openPinnedDirInternal(dir, false)
}

func openPinnedDirNoFollow(dir string) (*pinnedDir, error) {
	return openPinnedDirInternal(dir, true)
}

func (d *pinnedDir) Close() error {
	if d == nil {
		return nil
	}
	var errs []error
	if d.root != nil {
		if err := d.root.Close(); err != nil {
			errs = append(errs, err)
		}
	}
	if d.file != nil {
		if err := d.file.Close(); err != nil {
			errs = append(errs, err)
		}
	}
	if d.lockHandle != 0 {
		if err := windows.CloseHandle(d.lockHandle); err != nil {
			errs = append(errs, err)
		}
		d.lockHandle = 0
	}
	return errors.Join(errs...)
}

func (d *pinnedDir) Info() os.FileInfo     { return d.info }
func (d *pinnedDir) Identity() dirIdentity { return d.id }
func (d *pinnedDir) Path() string          { return d.path }

func (d *pinnedDir) ReadDir(n int) ([]os.DirEntry, error) { return d.file.ReadDir(n) }

func (d *pinnedDir) forEachEntryBatched(batchSize int, visit func(os.DirEntry) error) error {
	if d == nil || d.root == nil {
		return ErrSkillDirectoryUnreadable
	}
	if batchSize <= 0 {
		batchSize = skillDirReadBatchSize
	}
	cursor, err := d.root.Open(".")
	if err != nil {
		return err
	}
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
	return d.root.Lstat(name)
}

func (d *pinnedDir) lstatChildIdentity(name string) (childEntryIdentity, bool, error) {
	info, err := d.lstatChild(name)
	if errors.Is(err, os.ErrNotExist) {
		return childEntryIdentity{}, false, nil
	}
	if err != nil {
		return childEntryIdentity{}, false, err
	}
	return childEntryIdentity{
		key:  fileIdentityKeyOf(info, filepath.Join(d.path, name)),
		info: info,
	}, true, nil
}

func (d *pinnedDir) openChildRegularNoFollow(name string) (file *os.File, info os.FileInfo, isSymlink bool, err error) {
	if !isValidSinglePathComponent(name) {
		return nil, nil, false, ErrSkillDirectoryUnreadable
	}
	linfo, lerr := d.root.Lstat(name)
	if lerr != nil {
		return nil, nil, false, lerr
	}
	if isLinkFileInfo(linfo) {
		return nil, linfo, true, nil
	}
	if !linfo.Mode().IsRegular() {
		return nil, linfo, false, nil
	}
	f, openErr := d.root.OpenFile(name, antigravitySeedReadFlags, 0)
	if openErr != nil {
		return nil, nil, false, openErr
	}
	st, statErr := f.Stat()
	if statErr != nil || !st.Mode().IsRegular() || !os.SameFile(linfo, st) {
		_ = f.Close()
		if statErr != nil {
			return nil, nil, false, statErr
		}
		return nil, nil, false, ErrSkillDirectoryUnreadable
	}
	return f, st, false, nil
}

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
	linfo, err := d.root.Lstat(name)
	if err != nil {
		return nil, err
	}
	if isLinkFileInfo(linfo) || !linfo.IsDir() {
		return nil, fmt.Errorf("Runtime home %s must be a real directory", name)
	}
	return openPinnedDirNoFollow(filepath.Join(d.path, name))
}

func (d *pinnedDir) ensureChildDirNoFollow(name string, perm os.FileMode) (*pinnedDir, error) {
	if !isValidSinglePathComponent(name) {
		return nil, ErrSkillDirectoryUnreadable
	}
	if err := d.root.MkdirAll(name, perm); err != nil {
		return nil, err
	}
	return d.openChildDirNoFollow(name)
}

func (d *pinnedDir) readlinkChild(name string) (string, error) {
	if !isValidSinglePathComponent(name) {
		return "", ErrSkillDirectoryUnreadable
	}
	return d.root.Readlink(name)
}

func (d *pinnedDir) removeChild(name string) error {
	if !isValidSinglePathComponent(name) {
		return ErrSkillDirectoryUnreadable
	}
	return d.root.Remove(name)
}

func (d *pinnedDir) removeChildTree(name string) error {
	if !isValidSinglePathComponent(name) {
		return ErrSkillDirectoryUnreadable
	}
	info, err := d.root.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if isLinkFileInfo(info) || !info.IsDir() {
		err := d.root.Remove(name)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	return d.root.RemoveAll(name)
}

func (d *pinnedDir) symlinkChild(target, name string) error {
	if !isValidSinglePathComponent(name) {
		return ErrSkillDirectoryUnreadable
	}
	return d.root.Symlink(target, name)
}

func (d *pinnedDir) Open(name string) (*os.File, error) {
	return d.root.Open(name)
}

func (d *pinnedDir) OpenFile(name string, flag int, perm os.FileMode) (*os.File, error) {
	return d.root.OpenFile(name, flag, perm)
}

func (d *pinnedDir) Remove(name string) error {
	return d.root.Remove(name)
}

func (d *pinnedDir) Rename(oldname, newname string) error {
	return d.root.Rename(oldname, newname)
}

func (d *pinnedDir) Chtimes(name string, atime, mtime time.Time) error {
	return d.root.Chtimes(name, atime, mtime)
}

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
	return os.OpenFile(path, antigravitySeedReadFlags, 0)
}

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

// createExclusiveDirectoryLinkInDir creates a directory symlink or NTFS
// junction inside the no-FILE_SHARE_DELETE-locked skillsDir without removing
// any pre-existing entry (P1-10).
func createExclusiveDirectoryLinkInDir(skillsDir *pinnedDir, linkName, source string) error {
	if skillsDir == nil || skillsDir.lockHandle == 0 {
		return ErrSkillDirectoryUnreadable
	}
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
	// Verify lockHandle still maps to skillsDir.path before creating the child link.
	lockedPath, err := windowsFinalPathFromHandle(skillsDir.lockHandle)
	if err != nil {
		return err
	}
	destination := filepath.Join(lockedPath, linkName)
	if linkErr := os.Symlink(absolute, destination); linkErr != nil {
		if errors.Is(linkErr, os.ErrExist) {
			return linkErr
		}
		return recoverProjectionLink(absolute, destination, true, linkErr)
	}
	return nil
}

// Native junction APIs preserve paths containing shell metacharacters.
// Credentials use an atomic private copy when symlink privilege is absent.
func recoverProjectionLink(src, dst string, directory bool, _ error) error {
	if !directory {
		return copyFile(src, dst)
	}
	return CreateDirectoryLink(src, dst)
}

// CreateDirectoryLink creates link as a directory junction to target. A
// junction needs no symlink privilege; removing it never touches the target.
func CreateDirectoryLink(target, dst string) error {
	absolute, err := filepath.Abs(target)
	if err != nil {
		return err
	}
	if err := os.Mkdir(dst, 0o700); err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed {
			_ = os.Remove(dst)
		}
	}()
	name, err := windows.UTF16PtrFromString(dst)
	if err != nil {
		return err
	}
	handle, err := windows.CreateFile(name, windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(handle)
	data := winio.EncodeReparsePoint(&winio.ReparsePoint{Target: absolute, IsMountPoint: true})
	var returned uint32
	if err := windows.DeviceIoControl(handle, windows.FSCTL_SET_REPARSE_POINT, &data[0], uint32(len(data)), nil, 0, &returned, nil); err != nil {
		return fmt.Errorf("create runtime directory junction: %w", err)
	}
	committed = true
	return nil
}

func copyFile(source, destination string) error {
	data, err := readProjectionSource(source)
	if err != nil {
		return err
	}
	if data == nil {
		return os.ErrNotExist
	}
	root, err := openPinnedDirNoFollow(filepath.Dir(destination))
	if err != nil {
		return err
	}
	defer root.Close()
	return replaceProjectionFile(root, filepath.Base(destination), data)
}
