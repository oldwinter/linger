package fileorganizer

import (
	"os"
	"runtime"

	"golang.org/x/sys/unix"
)

func rename(from *os.File, source string, to *os.File, target string) error {
	err := unix.RenameatxNp(int(from.Fd()), source, int(to.Fd()), target, unix.RENAME_EXCL)
	runtime.KeepAlive(from)
	runtime.KeepAlive(to)
	return classifyRenameErr(err)
}
