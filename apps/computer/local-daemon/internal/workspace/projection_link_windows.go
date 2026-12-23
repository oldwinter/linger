//go:build windows

package workspace

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"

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
	nonBlockOpenFlag        = 0
	codexCLINOENTErrorBytes = len("The system cannot find the file specified. (os error 2)")
)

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
		0,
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
	var byHandle windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &byHandle); err != nil {
		return 0, 0, false
	}
	fileIndex := (uint64(byHandle.FileIndexHigh) << 32) | uint64(byHandle.FileIndexLow)
	return uint64(byHandle.VolumeSerialNumber), fileIndex, true
}

func windowsFinalPath(path string) (string, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return "", err
	}
	handle, err := windows.CreateFile(
		name,
		0,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS,
		0,
	)
	if err != nil {
		return "", err
	}
	defer windows.CloseHandle(handle)
	buf := make([]uint16, 32768)
	n, err := windows.GetFinalPathNameByHandle(handle, &buf[0], uint32(len(buf)), 0)
	if err != nil {
		return "", err
	}
	if n == 0 || n >= uint32(len(buf)) {
		return "", errors.New("final path name exceeds buffer")
	}
	resolved := windows.UTF16ToString(buf[:n])
	return normalizeWindowsFinalPath(resolved)
}

// resolveDirEntryLinkTargetPlatform strictly requires GetFinalPathNameByHandle
// on Windows and never falls back to filepath.EvalSymlinks (which can retain an
// unresolved ModeIrregular junction path when final-path resolution fails).
func resolveDirEntryLinkTargetPlatform(entryPath string, _ os.FileInfo) (string, error) {
	return windowsFinalPath(entryPath)
}

func resolveRealDirPathPlatform(path string) (string, error) {
	return windowsFinalPath(path)
}

func resolveRealFilePathPlatform(path string) (string, error) {
	return windowsFinalPath(path)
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

// createExclusiveDirectoryLinkInRoot preserves Windows directory symlink and
// junction fallback semantics without ever removing a pre-existing entry.
// os.Root.Symlink on Windows creates file symlinks for targets outside the
// root, so Windows uses exclusive os.Symlink + junction creation instead.
func createExclusiveDirectoryLinkInRoot(_ *os.Root, linkName, source, skillsDirPath string) error {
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
	destination := filepath.Join(skillsDirPath, linkName)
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
	root, err := os.OpenRoot(filepath.Dir(destination))
	if err != nil {
		return err
	}
	defer root.Close()
	return replaceProjectionFile(root, filepath.Base(destination), data)
}
