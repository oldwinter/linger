//go:build !windows

package lingercontext

import (
	"errors"
	"io/fs"
	"os"
	"syscall"
)

// contextFileOpenFlags keeps a Context file that became a FIFO from blocking the open.
const contextFileOpenFlags = os.O_RDONLY | syscall.O_NONBLOCK

func validatePlatformRelativePath(string) error { return nil }
func validatePlatformMappings([]Mapping) error  { return nil }
func platformProjectionReplaceOps(*os.Root) (projectionReplaceOps, bool) {
	return projectionReplaceOps{}, false
}
func removeTemporaryCLIFile(root *os.Root, relative string) error {
	err := root.Remove(relative)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}
func syncDirectory(root *os.Root, relative string) error {
	file, err := root.Open(relative)
	if err != nil {
		return err
	}
	defer file.Close()
	return file.Sync()
}

// singleLink reports whether a file has no other hard link that could name
// content from outside its folder.
func singleLink(info os.FileInfo) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && stat.Nlink == 1
}
