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
	if winfo, ok := info.(windowsHandleFileInfo); ok {
		return winfo.attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0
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

// windowsHandleFileInfo captures FileInfo and physical volume/file-index
// identity synchronously from a single opened Win32 handle via
// GetFileInformationByHandle, eliminating Go's lazy os.Stat file-ID loading
// and avoiding any path re-open in platformFileIdentityKey (P1-8, P1-9).
type windowsHandleFileInfo struct {
	name    string
	size    int64
	mode    os.FileMode
	modTime time.Time
	attrs   uint32
	vol     uint32
	idxHi   uint32
	idxLo   uint32
	hasID   bool
}

func (w windowsHandleFileInfo) Name() string       { return w.name }
func (w windowsHandleFileInfo) Size() int64        { return w.size }
func (w windowsHandleFileInfo) Mode() os.FileMode  { return w.mode }
func (w windowsHandleFileInfo) ModTime() time.Time { return w.modTime }
func (w windowsHandleFileInfo) IsDir() bool        { return w.mode.IsDir() }
func (w windowsHandleFileInfo) Sys() any           { return nil }

func windowsFileInfoFromByHandle(name string, bh *windows.ByHandleFileInformation) windowsHandleFileInfo {
	var mode os.FileMode = 0o666
	if bh.FileAttributes&windows.FILE_ATTRIBUTE_READONLY != 0 {
		mode = 0o444
	}
	if bh.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 {
		mode |= os.ModeDir | 0o111
	}
	if bh.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		mode |= os.ModeIrregular
	}
	return windowsHandleFileInfo{
		name:    name,
		size:    (int64(bh.FileSizeHigh) << 32) | int64(bh.FileSizeLow),
		mode:    mode,
		modTime: time.Unix(0, bh.LastWriteTime.Nanoseconds()),
		attrs:   bh.FileAttributes,
		vol:     bh.VolumeSerialNumber,
		idxHi:   bh.FileIndexHigh,
		idxLo:   bh.FileIndexLow,
		hasID:   true,
	}
}

func windowsIdentityFromHandle(handle windows.Handle, baseName string) (windowsHandleFileInfo, dirIdentity, uint32, error) {
	var byHandle windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &byHandle); err != nil {
		return windowsHandleFileInfo{}, dirIdentity{}, 0, err
	}
	winfo := windowsFileInfoFromByHandle(baseName, &byHandle)
	fileIndex := (uint64(byHandle.FileIndexHigh) << 32) | uint64(byHandle.FileIndexLow)
	return winfo, dirIdentity{
		info:      winfo,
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

// platformFileIdentityKey reads synchronously captured (VolumeSerialNumber,
// FileIndex) directly from a handle-backed windowsHandleFileInfo and NEVER
// re-opens a path from disk (P1-8).
func platformFileIdentityKey(info os.FileInfo, _ string) (uint64, uint64, bool) {
	if info == nil {
		return 0, 0, false
	}
	if winfo, ok := info.(windowsHandleFileInfo); ok && winfo.hasID {
		return uint64(winfo.vol), (uint64(winfo.idxHi) << 32) | uint64(winfo.idxLo), true
	}
	return 0, 0, false
}

// windowsFinalPathAndIdentity resolves the final canonical path AND
// synchronously captures (VolumeSerialNumber, FileIndex, FileInfo) from the
// EXACT same opened handle without any secondary os.Stat re-open (P1-8, P1-9).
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
		return "", dirIdentity{}, &os.PathError{Op: "open", Path: path, Err: err}
	}
	defer windows.CloseHandle(handle)
	normalized, err := windowsFinalPathFromHandle(handle)
	if err != nil {
		return "", dirIdentity{}, err
	}
	_, id, attrs, err := windowsIdentityFromHandle(handle, filepath.Base(normalized))
	if err != nil {
		return "", dirIdentity{}, err
	}
	if requireDir && attrs&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
		return "", dirIdentity{}, syscall.ENOTDIR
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

func resolveDirEntryLinkTargetWithIdentityPlatform(entryPath string, _ os.FileInfo) (string, dirIdentity, error) {
	return windowsFinalPathAndIdentity(entryPath, false)
}

func resolveRealDirPathPlatform(path string) (string, error) {
	normalized, _, err := windowsFinalPathAndIdentity(path, true)
	return normalized, err
}

func resolveRealDirPathWithIdentityPlatform(path string) (string, dirIdentity, error) {
	return windowsFinalPathAndIdentity(path, true)
}

func statDirWithIdentityPlatform(path string) (os.FileInfo, dirIdentity, error) {
	_, id, err := windowsFinalPathAndIdentity(path, true)
	if err != nil {
		return nil, dirIdentity{}, err
	}
	return id.info, id, nil
}

func lstatNoFollowDirIdentityPlatform(path string) (os.FileInfo, dirIdentity, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, dirIdentity{}, err
	}
	handle, err := windows.CreateFile(
		name,
		windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS,
		0,
	)
	if err != nil {
		return nil, dirIdentity{}, &os.PathError{Op: "lstat", Path: path, Err: err}
	}
	defer windows.CloseHandle(handle)
	winfo, id, _, err := windowsIdentityFromHandle(handle, filepath.Base(path))
	if err != nil {
		return nil, dirIdentity{}, err
	}
	return winfo, id, nil
}

func resolveRealFilePathPlatform(path string) (string, error) {
	normalized, _, err := windowsFinalPathAndIdentity(path, false)
	return normalized, err
}

func openDirNonBlocking(dir string) (*os.File, error) {
	_, expectedID, err := windowsFinalPathAndIdentity(dir, true)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(dir)
	if err != nil {
		return nil, err
	}
	_, fdID, attrs, idErr := windowsIdentityFromHandle(windows.Handle(f.Fd()), filepath.Base(dir))
	if idErr != nil || attrs&windows.FILE_ATTRIBUTE_DIRECTORY == 0 || !expectedID.matches(fdID) {
		_ = f.Close()
		if idErr != nil {
			return nil, idErr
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
		_, hid, attrs, idErr := windowsIdentityFromHandle(h, filepath.Base(dir))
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
	fdWinfo, fdID, fdAttrs, fdIDErr := windowsIdentityFromHandle(windows.Handle(f.Fd()), filepath.Base(dir))
	if fdIDErr != nil || fdAttrs&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
		_ = f.Close()
		cleanupLock()
		if fdIDErr != nil {
			return nil, fdIDErr
		}
		return nil, syscall.ENOTDIR
	}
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
	rootDot, rootOpenErr := dirRoot.Open(".")
	if rootOpenErr != nil {
		_ = dirRoot.Close()
		_ = f.Close()
		cleanupLock()
		return nil, rootOpenErr
	}
	_, rootID, rootAttrs, rootIDErr := windowsIdentityFromHandle(windows.Handle(rootDot.Fd()), filepath.Base(dir))
	_ = rootDot.Close()
	if rootIDErr != nil || rootAttrs&windows.FILE_ATTRIBUTE_DIRECTORY == 0 || !fdID.matches(rootID) {
		_ = dirRoot.Close()
		_ = f.Close()
		cleanupLock()
		if rootIDErr != nil {
			return nil, rootIDErr
		}
		return nil, ErrSkillDirectoryUnreadable
	}
	return &pinnedDir{
		path:       dir,
		file:       f,
		root:       dirRoot,
		lockHandle: lockHandle,
		info:       fdWinfo,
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
	if !isValidSinglePathComponent(name) {
		return childEntryIdentity{}, false, ErrSkillDirectoryUnreadable
	}
	baseDir := d.path
	if d.lockHandle != 0 {
		if lockedPath, err := windowsFinalPathFromHandle(d.lockHandle); err == nil {
			baseDir = lockedPath
		}
	}
	winfo, id, err := lstatNoFollowDirIdentityPlatform(filepath.Join(baseDir, name))
	if errors.Is(err, os.ErrNotExist) {
		return childEntryIdentity{}, false, nil
	}
	if err != nil {
		return childEntryIdentity{}, false, err
	}
	return childEntryIdentity{
		key: fileIdentityKey{
			dev:       id.dev,
			ino:       id.ino,
			useDevIno: id.useDevIno,
		},
		info: winfo,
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
	winfo, fdID, attrs, idErr := windowsIdentityFromHandle(windows.Handle(f.Fd()), name)
	if idErr != nil || attrs&windows.FILE_ATTRIBUTE_DIRECTORY != 0 || attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		_ = f.Close()
		if idErr != nil {
			return nil, nil, false, idErr
		}
		return nil, nil, false, ErrSkillDirectoryUnreadable
	}
	// Verify opened handle identity matches no-follow child identity to defeat swap races.
	cid, exists, cidErr := d.lstatChildIdentity(name)
	if cidErr != nil || !exists || !cid.matches(winfo, "") {
		_ = f.Close()
		if cidErr != nil {
			return nil, nil, false, cidErr
		}
		return nil, nil, false, ErrSkillDirectoryUnreadable
	}
	_ = fdID
	return f, winfo, false, nil
}

func (d *pinnedDir) openChildReadFollowNonBlocking(name string) (*os.File, error) {
	if !isValidSinglePathComponent(name) {
		return nil, ErrSkillDirectoryUnreadable
	}
	return d.root.OpenFile(name, antigravitySeedReadFlags, 0)
}

func (d *pinnedDir) ReadLocalRegularNoFollow(name string, maxBytes int64) ([]byte, bool, error) {
	cleaned := filepath.Clean(name)
	if !filepath.IsLocal(cleaned) || cleaned == "." {
		return nil, false, errors.New("invalid local path")
	}
	linfo, err := d.root.Lstat(cleaned)
	if err != nil {
		return nil, false, err
	}
	if isLinkFileInfo(linfo) || !linfo.Mode().IsRegular() {
		return nil, false, nil
	}
	f, openErr := d.root.OpenFile(cleaned, antigravitySeedReadFlags, 0)
	if openErr != nil {
		return nil, false, openErr
	}
	defer f.Close()
	winfo, _, attrs, idErr := windowsIdentityFromHandle(windows.Handle(f.Fd()), filepath.Base(cleaned))
	if idErr != nil || attrs&windows.FILE_ATTRIBUTE_DIRECTORY != 0 || attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		if idErr != nil {
			return nil, false, idErr
		}
		return nil, false, nil
	}
	if winfo.Size() > maxBytes {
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
