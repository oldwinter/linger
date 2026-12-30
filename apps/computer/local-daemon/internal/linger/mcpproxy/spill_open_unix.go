//go:build !windows

package mcpproxy

import (
	"os"
	"syscall"
)

func openSpillNoFollow(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
}
