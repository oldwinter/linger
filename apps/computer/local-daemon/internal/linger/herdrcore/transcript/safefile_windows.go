//go:build windows

package transcript

import "os"

func openNoFollowNonBlock(path string) (*os.File, error) {
	return os.Open(path)
}

func fileInode(_ os.FileInfo) uint64 {
	return 0
}
