//go:build windows

package localmodels

import "os"

type writePermPolicy struct{}

func defaultWritePermPolicy() writePermPolicy { return writePermPolicy{} }

func ownedByPolicyUser(os.FileInfo, writePermPolicy) bool { return true }

// Windows uses ACLs rather than POSIX group/other mode bits; only reject
// symlinks here.
func hasSafeWritePermissions(info os.FileInfo, _ writePermPolicy) bool {
	return info != nil && info.Mode()&os.ModeSymlink == 0
}
