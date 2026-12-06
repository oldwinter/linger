//go:build unix

package artifact

import (
	"errors"
	"math"
	"math/bits"
	"os"

	"golang.org/x/sys/unix"
)

func availableBytes(root string) (uint64, error) {
	var state unix.Statfs_t
	if err := unix.Statfs(root, &state); err != nil {
		return 0, err
	}
	if state.Bsize <= 0 {
		return 0, nil
	}
	hi, lo := bits.Mul64(state.Bavail, uint64(state.Bsize))
	if hi != 0 {
		return math.MaxUint64, nil
	}
	return lo, nil
}

// openObject opens a regular object file for reading without following symlinks
// or blocking on special files. A unix unlink succeeds while the file is open,
// so a delete during a read needs nothing from the open itself.
func openObject(path string) (*os.File, error) {
	file, err := os.OpenFile(path, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if err != nil {
		if errors.Is(err, unix.ELOOP) {
			return nil, ErrInvalidObjectKey
		}
		return nil, err
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, err
	}
	if !info.Mode().IsRegular() {
		_ = file.Close()
		return nil, ErrInvalidObjectKey
	}
	return file, nil
}
