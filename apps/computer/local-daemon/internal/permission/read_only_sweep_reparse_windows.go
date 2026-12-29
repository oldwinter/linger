//go:build windows

package permission

import (
	"os"
	"syscall"

	"golang.org/x/sys/windows"
)

// isSweepPlatformReparsePoint reports whether target or its Win32 attribute
// metadata carries FILE_ATTRIBUTE_REPARSE_POINT (covering NTFS directory
// junctions, volume mount points, and symbolic links).
func isSweepPlatformReparsePoint(target string, info os.FileInfo) bool {
	if info != nil {
		if attr, ok := info.Sys().(*syscall.Win32FileAttributeData); ok && attr != nil {
			if attr.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
				return true
			}
		}
	}
	if target == "" {
		return false
	}
	utf16Path, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return false
	}
	attrs, err := windows.GetFileAttributes(utf16Path)
	if err != nil {
		return false
	}
	return attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0
}
