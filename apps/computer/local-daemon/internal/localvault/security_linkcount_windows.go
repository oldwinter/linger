//go:build windows

package localvault

import (
	"os"

	"golang.org/x/sys/windows"
)

// openedFileSingleLink reports whether an opened regular file has exactly one
// hard link (NumberOfLinks == 1), failing closed on handle errors.
func openedFileSingleLink(f *os.File, _ os.FileInfo) bool {
	if f == nil {
		return false
	}
	var bhfi windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(windows.Handle(f.Fd()), &bhfi); err != nil {
		return false
	}
	return bhfi.NumberOfLinks == 1
}
