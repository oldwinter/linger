//go:build !unix

package botimport

import "os"

func openRootFileNonBlocking(root *os.Root, relSlash string) (*os.File, error) {
	return root.Open(relSlash)
}

func isSymlinkLoopErr(error) bool {
	return false
}

func hasMultipleHardLinks(os.FileInfo) bool {
	return false
}
