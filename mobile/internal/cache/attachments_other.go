//go:build !unix

package cache

import "os"

const attachmentOpenFlags = 0

func isSafeAttachmentFileInfo(info os.FileInfo) bool {
	return info.Mode().IsRegular()
}
