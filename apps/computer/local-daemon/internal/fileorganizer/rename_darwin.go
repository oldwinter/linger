package fileorganizer

import (
	"os"

	"golang.org/x/sys/unix"
)

func rename(from *os.File, source string, to *os.File, target string) error {
	return unix.RenameatxNp(int(from.Fd()), source, int(to.Fd()), target, unix.RENAME_EXCL)
}
