//go:build !windows

package mcpproxy

import (
	"os"
	"syscall"
)

func openSpillInRootReadOnly(root *os.Root, name string) (*os.File, error) {
	return root.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
}
