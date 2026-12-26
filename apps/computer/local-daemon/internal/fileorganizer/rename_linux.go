package fileorganizer

import (
	"os"
	"runtime"

	"golang.org/x/sys/unix"
)

func rename(from *os.File, source string, to *os.File, target string) error {
	err := unix.Renameat2(int(from.Fd()), source, int(to.Fd()), target, unix.RENAME_NOREPLACE)
	runtime.KeepAlive(from)
	runtime.KeepAlive(to)
	return classifyRenameErr(err)
}
