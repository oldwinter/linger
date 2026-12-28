//go:build !windows

package permission

import "os"

func isSweepPlatformReparsePoint(_ string, _ os.FileInfo) bool {
	return false
}
