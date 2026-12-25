//go:build !windows

package herdrcore

import (
	"os"
	"syscall"
)

func openConfigFileNonBlocking(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
}
