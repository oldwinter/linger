//go:build !linux && !openbsd && !darwin && !freebsd && !netbsd && !windows

package storagemanager

import (
	"io/fs"
	"os"
)

type dropFileChangeTag struct{}

func samePlatformDropFile(_, _ fs.FileInfo) bool {
	return true
}

func readDropFileChangeTag(_ *os.Root, _ string, _ fs.FileInfo) dropFileChangeTag {
	return dropFileChangeTag{}
}

func canTrustDropStatCache(_, _ fs.FileInfo, _, _ dropFileChangeTag) bool {
	return false
}
