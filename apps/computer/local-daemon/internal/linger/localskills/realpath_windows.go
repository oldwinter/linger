//go:build windows

package localskills

import (
	"errors"
	"os"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"
)

type fileAttributeTagInfo struct {
	FileAttributes uint32
	ReparseTag     uint32
}

// resolveCanonicalPath resolves symlinks, NTFS directory junctions, 8.3 short
// names, and case variations to a canonical on-disk path via
// GetFinalPathNameByHandle so localskills matches workspace native discovery.
func resolveCanonicalPath(path string) (string, error) {
	openPath, err := windowsOpenPath(path)
	if err != nil {
		return "", err
	}
	utf16Path, err := windows.UTF16PtrFromString(openPath)
	if err != nil {
		return "", err
	}
	handle, err := windows.CreateFile(
		utf16Path,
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
	return finalPathFromWindowsHandle(handle)
}

func finalPathFromWindowsHandle(handle windows.Handle) (string, error) {
	fileType, err := windows.GetFileType(handle)
	if err != nil {
		return "", err
	}
	if fileType != windows.FILE_TYPE_DISK {
		return "", errors.New("resolved Windows handle is not a disk file or directory")
	}

	const maxPathUTF16 = 32768
	buf := make([]uint16, 1024)
	for range 3 {
		// 0 = FILE_NAME_NORMALIZED | VOLUME_NAME_DOS.
		n, err := windows.GetFinalPathNameByHandle(handle, &buf[0], uint32(len(buf)), 0)
		if err != nil {
			return "", err
		}
		if n == 0 {
			return "", errors.New("resolved Windows final path is empty")
		}
		if n < uint32(len(buf)) {
			normalized, err := normalizeWindowsFinalPath(windows.UTF16ToString(buf[:n]))
			if err != nil {
				return "", err
			}
			return filepath.Clean(normalized), nil
		}
		if n > maxPathUTF16 {
			return "", errors.New("resolved Windows final path is too long")
		}
		nextSize := int(n)
		if nextSize <= len(buf) {
			nextSize = min(len(buf)*2, maxPathUTF16)
		}
		buf = make([]uint16, nextSize)
	}
	return "", errors.New("resolved Windows final path exceeded retry limit")
}

func lstatSkillPath(path string) (os.FileInfo, error) {
	openPath, err := windowsOpenPath(path)
	if err != nil {
		return nil, err
	}
	return os.Lstat(openPath)
}

func openSkillRoot(root string) (*os.Root, error) {
	if root == "" {
		return os.OpenRoot("")
	}
	openPath, err := windowsOpenPath(root)
	if err != nil {
		return nil, err
	}
	return os.OpenRoot(openPath)
}

// isDirectoryJunction reports whether info represents an NTFS directory mount
// point (junction) that Go reports as os.ModeIrregular rather than
// os.ModeSymlink. Non-junction irregular reparse points return false so they
// remain rejected fail-closed.
func isDirectoryJunction(path string, info os.FileInfo) bool {
	if info == nil || info.Mode()&os.ModeIrregular == 0 {
		return false
	}
	openPath, err := windowsOpenPath(path)
	if err != nil {
		return false
	}
	utf16Path, err := windows.UTF16PtrFromString(openPath)
	if err != nil {
		return false
	}
	handle, err := windows.CreateFile(
		utf16Path,
		windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		return false
	}
	defer windows.CloseHandle(handle)

	var tagInfo fileAttributeTagInfo
	if err := windows.GetFileInformationByHandleEx(
		handle,
		windows.FileAttributeTagInfo,
		(*byte)(unsafe.Pointer(&tagInfo)),
		uint32(unsafe.Sizeof(tagInfo)),
	); err != nil {
		return false
	}
	return tagInfo.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 &&
		tagInfo.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 &&
		tagInfo.ReparseTag == windows.IO_REPARSE_TAG_MOUNT_POINT
}

func windowsOpenPath(path string) (string, error) {
	if path == "" {
		return "", os.ErrInvalid
	}
	return win32ExtendedPath(path)
}

// normalizeWindowsFinalPath accepts only canonical DOS (`\\?\C:\...`) or UNC
// (`\\?\UNC\server\share...`) prefixes from GetFinalPathNameByHandle.
func normalizeWindowsFinalPath(raw string) (string, error) {
	return normalizeWin32FinalPath(raw)
}
