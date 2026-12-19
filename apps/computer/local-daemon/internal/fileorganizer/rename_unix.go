//go:build darwin || linux

package fileorganizer

import (
	"fmt"
	"os"
	"syscall"

	"golang.org/x/sys/unix"
)

const readFlags = os.O_RDONLY | unix.O_NONBLOCK | unix.O_NOFOLLOW

func identity(file *os.File) (string, error) {
	info, err := file.Stat()
	if err != nil {
		return "", err
	}
	st := info.Sys().(*syscall.Stat_t)
	if !info.IsDir() && st.Nlink != 1 {
		return "", errInvalid
	}
	return fmt.Sprintf("%d:%d", st.Dev, st.Ino), nil
}
