//go:build windows

package localtools

import (
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	procGetWindowTextLengthW = user32.NewProc("GetWindowTextLengthW")
	procGetWindowTextW       = user32.NewProc("GetWindowTextW")
)

func windowsWindowTitleOS(hwnd int64) string {
	if hwnd <= 0 {
		return ""
	}
	length, _, _ := procGetWindowTextLengthW.Call(uintptr(hwnd))
	if length == 0 {
		return ""
	}
	const maxTitleRunes = 512
	bufLen := min(int(length)+1, maxTitleRunes+1)
	buf := make([]uint16, bufLen)
	n, _, _ := procGetWindowTextW.Call(
		uintptr(hwnd),
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(len(buf)),
	)
	if n == 0 {
		return ""
	}
	clamped := min(int(n), len(buf))
	return strings.TrimSpace(windows.UTF16ToString(buf[:clamped]))
}
