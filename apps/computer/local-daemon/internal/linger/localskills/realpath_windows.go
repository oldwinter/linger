//go:build windows

package localskills

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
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
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	if strings.HasPrefix(abs, `\\.\`) || hasUnsafeWindowsStreamSeparator(abs) {
		return "", errors.New("unsafe Windows path")
	}
	if strings.HasPrefix(abs, `\\?\`) || len(abs) < 248 {
		return abs, nil
	}
	if strings.HasPrefix(abs, `\\`) {
		return `\\?\UNC\` + strings.TrimPrefix(abs, `\\`), nil
	}
	return `\\?\` + abs, nil
}

// normalizeWindowsFinalPath accepts only canonical DOS (`\\?\C:\...`) or UNC
// (`\\?\UNC\server\share...`) prefixes from GetFinalPathNameByHandle.
func normalizeWindowsFinalPath(raw string) (string, error) {
	if raw == "" || strings.IndexByte(raw, 0) >= 0 {
		return "", errors.New("invalid Windows final path")
	}
	if rest, ok := strings.CutPrefix(raw, `\\?\UNC\`); ok {
		server, after, hasSlash := strings.Cut(rest, `\`)
		share, _, _ := strings.Cut(after, `\`)
		if hasSlash && server != "" && server != "." && server != ".." && !strings.ContainsAny(server, `/?*`) && share != "" && share != "." && share != ".." {
			return `\\` + rest, nil
		}
	} else if rest, ok := strings.CutPrefix(raw, `\\?\`); ok && len(rest) >= 3 && ((rest[0] >= 'A' && rest[0] <= 'Z') || (rest[0] >= 'a' && rest[0] <= 'z')) && rest[1] == ':' && rest[2] == '\\' {
		return rest, nil
	}
	return "", errors.New("unsupported Windows final path prefix")
}
