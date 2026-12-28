//go:build !unix && !windows

package storagemanager

import (
	"io/fs"
	"os"
)

const dropNlinkSupported = false

func openRootRegularNoBlock(root *os.Root, name string) (*os.File, error) {
	return root.Open(name)
}

func dropFileNlink(_ *os.Root, _ string, _ fs.FileInfo) (uint64, bool) {
	return 0, false
}

func dropOpenedFileNlink(_ *os.File, _ fs.FileInfo) (uint64, bool) {
	return 0, false
}
