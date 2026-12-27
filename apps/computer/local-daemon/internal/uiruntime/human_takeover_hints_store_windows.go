//go:build windows

package uiruntime

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

func win32HintsExtendedPath(cleanAbs string) (string, error) {
	if strings.HasPrefix(cleanAbs, `\\?\`) {
		if strings.HasPrefix(strings.ToUpper(cleanAbs), `\\?\UNC\`) {
			return "", ErrCUAHintUnsafePath
		}
		return cleanAbs, nil
	}
	if strings.HasPrefix(cleanAbs, `\\`) {
		return "", ErrCUAHintUnsafePath
	}
	if len(cleanAbs) < 248 {
		return cleanAbs, nil
	}
	return `\\?\` + cleanAbs, nil
}

// createPrivateHintsTempFile creates a temporary hints file inside workspaceDir
// with an atomic protected owner-only DACL at birth and verifies via the
// already-pinned os.Root handle that no directory swap redirected the file.
func createPrivateHintsTempFile(root *os.Root, workspaceDir, tmpName string) (*os.File, error) {
	if tmpName == "" || strings.ContainsAny(tmpName, `/\:`) {
		return nil, ErrCUAHintUnsafePath
	}
	absDir, err := filepath.Abs(workspaceDir)
	if err != nil {
		return nil, err
	}
	tmpPath := filepath.Join(filepath.Clean(absDir), tmpName)
	extPath, err := win32HintsExtendedPath(tmpPath)
	if err != nil {
		return nil, err
	}
	sd, err := privatefs.SecurityDescriptor()
	if err != nil {
		return nil, err
	}
	sa := &windows.SecurityAttributes{
		Length:             uint32(unsafe.Sizeof(windows.SecurityAttributes{})),
		SecurityDescriptor: sd,
	}
	namePtr, err := windows.UTF16PtrFromString(extPath)
	if err != nil {
		return nil, err
	}
	handle, err := windows.CreateFile(
		namePtr,
		windows.GENERIC_WRITE|windows.FILE_READ_ATTRIBUTES|windows.READ_CONTROL,
		windows.FILE_SHARE_READ,
		sa,
		windows.CREATE_NEW,
		windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: tmpPath, Err: err}
	}
	tmp := os.NewFile(uintptr(handle), tmpPath)
	if err := privatefs.CheckFile(tmp, "file", true); err != nil {
		_ = tmp.Close()
		_ = os.Remove(extPath)
		return nil, err
	}
	rootTmpInfo, err := root.Lstat(tmpName)
	if err != nil {
		_ = tmp.Close()
		_ = os.Remove(extPath)
		return nil, ErrCUAHintUnsafePath
	}
	openedInfo, err := tmp.Stat()
	if err != nil || !os.SameFile(rootTmpInfo, openedInfo) {
		_ = tmp.Close()
		_ = os.Remove(extPath)
		return nil, ErrCUAHintUnsafePath
	}
	return tmp, nil
}

// isTransientHintsRenameError reports Windows sharing and access errors that
// occur briefly when antivirus or search indexers hold a read handle without
// FILE_SHARE_DELETE on the destination file.
func isTransientHintsRenameError(err error) bool {
	return errors.Is(err, windows.ERROR_SHARING_VIOLATION) ||
		errors.Is(err, windows.ERROR_ACCESS_DENIED) ||
		errors.Is(err, windows.ERROR_LOCK_VIOLATION)
}
