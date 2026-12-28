//go:build unix

package permission

import (
	"errors"
	"os"
	"syscall"
)

func fileLinkCountOS(_ string, info os.FileInfo) (int64, error) {
	if info == nil {
		return 0, errors.New("missing file info")
	}
	if info.IsDir() {
		return 1, nil
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st == nil {
		return 0, errors.New("missing unix stat metadata")
	}
	return int64(st.Nlink), nil
}

func codexPatchTargetSafeLinkCount(target string, info os.FileInfo) bool {
	links, err := fileLinkCountOS(target, info)
	return err == nil && links == 1
}
