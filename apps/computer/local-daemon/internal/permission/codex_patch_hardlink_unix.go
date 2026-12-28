//go:build unix

package permission

import (
	"os"
	"syscall"
)

func codexPatchTargetSafeLinkCount(_ string, info os.FileInfo) bool {
	if info == nil {
		return false
	}
	if info.IsDir() {
		return true
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st == nil {
		return false
	}
	return st.Nlink == 1
}
