//go:build !darwin

package osprobe

import (
	"context"
	"errors"
	"os"
	"path/filepath"
)

const maxDirEntries = 16384

// ReadDirStats enumerates directory entries and metadata without following
// symlinks or spawning external processes.
func ReadDirStats(ctx context.Context, dir string) ([]DirEntry, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("directory is not a real directory")
	}
	rawEntries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	limit := min(len(rawEntries), maxDirEntries)
	out := make([]DirEntry, 0, limit)
	for i := range limit {
		if err := ctx.Err(); err != nil {
			return out, err
		}
		de := rawEntries[i]
		linfo, err := os.Lstat(filepath.Join(dir, de.Name()))
		if err != nil {
			continue
		}
		mode := linfo.Mode()
		out = append(out, DirEntry{
			Name:    de.Name(),
			IsDir:   mode.IsDir(),
			IsReg:   mode.IsRegular(),
			IsLink:  mode&os.ModeSymlink != 0,
			Size:    linfo.Size(),
			ModTime: linfo.ModTime(),
		})
	}
	return out, nil
}
