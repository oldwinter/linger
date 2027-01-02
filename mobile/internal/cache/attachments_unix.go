//go:build unix

package cache

import (
	"os"
	"syscall"
)

const attachmentOpenFlags = syscall.O_NOFOLLOW | syscall.O_NONBLOCK

func isSafeAttachmentFileInfo(info os.FileInfo) bool {
	if !info.Mode().IsRegular() || info.Mode().Perm() != 0o600 {
		return false
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	return ok && st.Nlink == 1
}
