//go:build !unix && !windows

package permission

import "os"

func codexPatchTargetSafeLinkCount(_ string, info os.FileInfo) bool {
	return info != nil && info.IsDir()
}
