//go:build !windows

package workspace

import (
	"errors"
	"os"
	"syscall"
)

// verifySingleLinkFile verifies that an already-open regular file descriptor
// has a single hard link (nlink == 1) and is not a symlink or special file.
func verifySingleLinkFile(file *os.File) error {
	if file == nil {
		return errors.New("skill manifest file handle is nil")
	}
	info, err := file.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("skill manifest is not a regular file")
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat == nil {
		return errors.New("skill manifest link metadata is unavailable")
	}
	if stat.Nlink != 1 {
		return errors.New("skill manifest must not be hard-linked")
	}
	return nil
}
