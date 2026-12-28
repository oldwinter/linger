//go:build !unix && !windows

package permission

import (
	"errors"
	"os"
)

func fileLinkCountOS(_ string, info os.FileInfo) (int64, error) {
	if info != nil && info.IsDir() {
		return 1, nil
	}
	return 0, errors.New("link count inspection unavailable on this platform")
}

func codexPatchTargetSafeLinkCount(target string, info os.FileInfo) bool {
	links, err := fileLinkCountOS(target, info)
	return err == nil && links == 1
}
