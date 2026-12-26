//go:build linux

package osprobe

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const maxLinuxFDsToInspect = 4096

// OpenFilePaths reads /proc/<pid>/fd directly on Linux without forking lsof.
func OpenFilePaths(ctx context.Context, pid int32) ([]string, error) {
	if pid <= 0 {
		return nil, errors.New("pid must be positive")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	fdDir := filepath.Join("/proc", strconv.Itoa(int(pid)), "fd")
	entries, err := os.ReadDir(fdDir)
	if err != nil {
		return nil, err
	}
	limit := min(len(entries), maxLinuxFDsToInspect)
	paths := make([]string, 0, min(limit, 64))
	seen := make(map[string]struct{}, min(limit, 64))
	for i := range limit {
		if ctx.Err() != nil {
			return paths, ctx.Err()
		}
		target, err := os.Readlink(filepath.Join(fdDir, entries[i].Name()))
		if err != nil {
			continue
		}
		target = strings.TrimSuffix(target, " (deleted)")
		if !filepath.IsAbs(target) {
			continue
		}
		if _, dup := seen[target]; dup {
			continue
		}
		seen[target] = struct{}{}
		paths = append(paths, target)
	}
	return paths, nil
}
