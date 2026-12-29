//go:build unix

package precheck

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
)

func defaultConfineFS() confineFS {
	return confineFS{
		rejectSymlinks:       false,
		checkWindowsDotSpace: false,
		evalSymlinks:         filepath.EvalSymlinks,
		stat:                 os.Stat,
		inspectNoFollow:      inspectPathNoFollowUnix,
	}
}

func inspectPathNoFollowUnix(target string) (confinePathEntry, error) {
	info, err := os.Lstat(target)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return confinePathEntry{exists: false}, nil
		}
		return confinePathEntry{}, err
	}
	if info == nil {
		return confinePathEntry{}, errors.New("missing file info")
	}
	mode := info.Mode()
	isSymlink := mode&os.ModeSymlink != 0
	isReparse := mode&os.ModeIrregular != 0
	isDir := info.IsDir()

	var linkCount int64 = 1
	if !isDir && !isSymlink && !isReparse {
		st, ok := info.Sys().(*syscall.Stat_t)
		if !ok || st == nil {
			return confinePathEntry{}, errors.New("missing unix stat metadata")
		}
		linkCount = int64(st.Nlink)
	}
	return confinePathEntry{
		exists:    true,
		isReparse: isReparse,
		isSymlink: isSymlink,
		isDir:     isDir,
		linkCount: linkCount,
	}, nil
}
