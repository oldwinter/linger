//go:build !windows

package localmodels

import (
	"os"
	"syscall"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

func ownedByCurrentUser(info os.FileInfo) bool {
	if info == nil {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && uint64(stat.Uid) == uint64(os.Getuid())
}

func ownedByCurrentUserAtPath(_ string, info os.FileInfo) bool {
	return ownedByCurrentUser(info)
}

func singleLinkRegularFile(info os.FileInfo) bool {
	if info == nil {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && info.Mode().IsRegular() && stat.Nlink == 1
}

func singleLinkRegularFileAtPath(_ string, info os.FileInfo) bool {
	return singleLinkRegularFile(info)
}

func hasTrustedWritePermissions(path string, info os.FileInfo) bool {
	return privatefs.HasTrustedUnixWritePermissions(path, info)
}

func hasTrustedLockFilePermissions(_ string, parentInfo os.FileInfo, filePath string, fileInfo os.FileInfo) bool {
	if fileInfo == nil ||
		fileInfo.Mode().Perm()&0o002 != 0 ||
		fileInfo.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 {
		return false
	}
	if parentInfo != nil &&
		parentInfo.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) == 0 &&
		parentInfo.Mode().Perm()&0o077 == 0 {
		return true
	}
	return privatefs.HasTrustedUnixWritePermissions(filePath, fileInfo)
}
