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

// singleLinkFile reports whether file refers to a single-link regular file
// using its already-open descriptor. It fails closed on any stat or metadata
// error.
func singleLinkFile(file *os.File) bool {
	return checkSingleLinkFile(file, inspectUnixFileLinkState)
}

func inspectUnixFileLinkState(file *os.File) (openFileLinkState, error) {
	info, err := file.Stat()
	if err != nil {
		return openFileLinkState{}, err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat == nil {
		return openFileLinkState{}, errors.New("unix file link count is unavailable")
	}
	return openFileLinkState{
		regular:      info.Mode().IsRegular(),
		reparsePoint: info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0,
		linkCount:    toLinkCount(stat.Nlink),
	}, nil
}
