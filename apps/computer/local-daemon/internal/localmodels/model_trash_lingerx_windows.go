//go:build windows

package localmodels

import (
	"context"
	"fmt"
	"os"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	shell32                          = windows.NewLazySystemDLL("shell32.dll")
	procSHFileOperationW             = shell32.NewProc("SHFileOperationW")
	errTrashRecycleBinUnavailableWin = fmt.Errorf("%w: Recycle Bin is unavailable", ErrTrashUnavailable)
)

const (
	foDelete          = 0x0003
	fofSilent         = 0x0004
	fofNoConfirmation = 0x0010
	fofAllowUndo      = 0x0040
	fofNoErrorUI      = 0x0400
)

type shFileOpStructW struct {
	HWND                  windows.Handle
	WFunc                 uint32
	PFrom                 *uint16
	PTo                   *uint16
	FFlags                uint16
	FAnyOperationsAborted int32
	HNameMappings         unsafe.Pointer
	LpszProgressTitle     *uint16
}

func (s *shFileOpStructW) aborted() bool { return s.FAnyOperationsAborted != 0 }

// moveToTrashPlatform sends path to the Windows Recycle Bin via SHFileOperationW
// with FOF_ALLOWUNDO. Recycling is all-or-nothing: when the Recycle Bin cannot
// accept the path (for example in a non-interactive session) the call fails
// with ErrTrashUnavailable and nothing is deleted. It never falls back to a
// permanent delete.
func moveToTrashPlatform(ctx context.Context, path string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	from, err := windows.UTF16FromString(path)
	if err != nil {
		return "", fmt.Errorf("%w: %w", errTrashRecycleBinUnavailableWin, err)
	}
	// SHFileOperationW expects a double-null-terminated list of paths.
	from = append(from, 0)
	op := shFileOpStructW{
		WFunc:  foDelete,
		PFrom:  &from[0],
		FFlags: fofSilent | fofNoConfirmation | fofAllowUndo | fofNoErrorUI,
	}
	ret, _, callErr := procSHFileOperationW.Call(uintptr(unsafe.Pointer(&op)))
	if ret != 0 || op.aborted() {
		if errno, ok := callErr.(syscall.Errno); ok && errno != 0 {
			return "", fmt.Errorf("%w: Recycle Bin move failed: %w", errTrashRecycleBinUnavailableWin, callErr)
		}
		return "", errTrashRecycleBinUnavailableWin
	}
	if _, serr := os.Stat(path); serr == nil {
		return "", fmt.Errorf("%w: Recycle Bin move left the source in place", errTrashRecycleBinUnavailableWin)
	}
	return "", nil
}

func diskFreeBytesForDir(dir string) (uint64, error) {
	return diskFreeSpaceEx(dir)
}
