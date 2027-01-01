//go:build !unix && !windows

package botimport

import "os"

func openRootFileNonBlocking(root *os.Root, relSlash string) (*os.File, error) {
	return root.Open(relSlash)
}

func isSymlinkLoopErr(error) bool {
	return false
}

func isReparsePoint(string, os.FileInfo) bool {
	return false
}

func hasMultipleHardLinks(os.FileInfo) bool {
	return false
}

func hasMultipleHardLinksPreOpen(info os.FileInfo) bool {
	return hasMultipleHardLinks(info)
}

func verifyOpenedFileHandle(_ *os.File, info os.FileInfo) error {
	if hasMultipleHardLinks(info) {
		return ErrHardlinkBlocked
	}
	return nil
}
