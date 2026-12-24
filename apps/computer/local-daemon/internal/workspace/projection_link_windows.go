//go:build windows

package workspace

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

func isSymlinkLoopError(err error) bool {
	return errors.Is(err, windows.ERROR_CANT_RESOLVE_FILENAME)
}

func isDirectoryLinkMode(mode os.FileMode) bool { return mode&(os.ModeSymlink|os.ModeIrregular) != 0 }

// resolveDirectoryLinkPath resolves directory symlinks and NTFS junctions via
// GetFinalPathNameByHandle without falling back to EvalSymlinks.
func resolveDirectoryLinkPath(path string) (string, error) {
	utf16Path, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return "", err
	}
	handle, err := windows.CreateFile(utf16Path, 0, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return "", err
	}
	defer windows.CloseHandle(handle)
	buf := make([]uint16, 32768)
	n, err := windows.GetFinalPathNameByHandle(handle, &buf[0], uint32(len(buf)), 0) // FILE_NAME_NORMALIZED | VOLUME_NAME_DOS
	if err != nil {
		return "", err
	}
	if n == 0 || n >= uint32(len(buf)) {
		return "", errors.New("resolved Windows final path is empty or too long")
	}
	normalized, err := normalizeWindowsFinalPath(windows.UTF16ToString(buf[:n]))
	if err != nil {
		return "", err
	}
	return filepath.Clean(normalized), nil
}

// OpenSkillDirectoryNonBlocking opens dir and verifies it is a directory.
func OpenSkillDirectoryNonBlocking(dir string) (*os.File, error) {
	f, err := os.Open(dir)
	if err != nil {
		return nil, err
	}
	if info, statErr := f.Stat(); statErr != nil || !info.IsDir() {
		_ = f.Close()
		if statErr == nil {
			statErr = ErrSkillDirectoryUnreadable
		}
		return nil, statErr
	}
	return f, nil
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
