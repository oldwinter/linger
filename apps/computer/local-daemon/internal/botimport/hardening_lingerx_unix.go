//go:build unix

package botimport

import (
	"errors"
	"os"
	"syscall"
)

func openRootFileNonBlocking(root *os.Root, relSlash string) (*os.File, error) {
	return root.OpenFile(relSlash, os.O_RDONLY|syscall.O_NONBLOCK, 0)
}

func isSymlinkLoopErr(err error) bool {
	return errors.Is(err, syscall.ELOOP)
}
