//go:build unix

package localmedia

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

var errDescriptorInsecure = errors.New("gateway descriptor has unsafe path, type, permissions, or size")

// readDescriptorFile opens a private loopback gateway descriptor file without
// following symlinks, verifying regular file type, owner-only permissions, and
// the strict byte limit on the open file descriptor.
func readDescriptorFile(descPath string, maxBytes int64) ([]byte, error) {
	if maxBytes <= 0 || !filepath.IsAbs(descPath) || strings.ContainsRune(descPath, '\x00') {
		return nil, errDescriptorInsecure
	}
	for _, seg := range strings.Split(filepath.ToSlash(descPath), "/") {
		if seg == ".." {
			return nil, errDescriptorInsecure
		}
	}
	cleanPath := filepath.Clean(descPath)
	f, err := os.OpenFile(cleanPath, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()

	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0o077 != 0 || info.Size() > maxBytes {
		return nil, errDescriptorInsecure
	}
	if stat, ok := info.Sys().(*syscall.Stat_t); !ok || int(stat.Uid) != os.Geteuid() {
		return nil, errDescriptorInsecure
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, errDescriptorInsecure
	}
	return data, nil
}
