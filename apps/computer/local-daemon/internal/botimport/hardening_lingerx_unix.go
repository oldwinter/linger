//go:build unix

package botimport

import (
	"errors"
	"os"
	"syscall"
)

func openRootFileNonBlocking(root *os.Root, relSlash string) (*os.File, error) {
	return root.OpenFile(relSlash, os.O_RDONLY|syscall.O_NONBLOCK, 0)
}

func isSymlinkLoopErr(err error) bool {
	return errors.Is(err, syscall.ELOOP)
}

func isReparsePoint(string, os.FileInfo) bool {
	return false
}

func hasMultipleHardLinks(info os.FileInfo) bool {
	if info == nil {
		return true
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st == nil {
		return true
	}
	return st.Nlink > 1
}

func hasMultipleHardLinksPreOpen(info os.FileInfo) bool {
	return hasMultipleHardLinks(info)
}

func verifyOpenedFileHandle(_ *os.File, info os.FileInfo) error {
	if hasMultipleHardLinks(info) {
		return ErrHardlinkBlocked
	}
	return nil
}
