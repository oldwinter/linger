//go:build !unix && !windows

package precheck

import (
	"errors"
	"os"
	"path/filepath"
)

func defaultConfineFS() confineFS {
	return confineFS{
		rejectSymlinks:       true,
		checkWindowsDotSpace: false,
		evalSymlinks:         filepath.EvalSymlinks,
		stat:                 os.Stat,
		inspectNoFollow:      inspectPathNoFollowOther,
	}
}

func inspectPathNoFollowOther(target string) (confinePathEntry, error) {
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
	if info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
		return confinePathEntry{
			exists:    true,
			isReparse: true,
			isSymlink: info.Mode()&os.ModeSymlink != 0,
			isDir:     info.IsDir(),
		}, nil
	}
	if info.IsDir() {
		return confinePathEntry{exists: true, isDir: true, linkCount: 1}, nil
	}
	return confinePathEntry{}, errors.New("file link count inspection unavailable on this platform")
}
