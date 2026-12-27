package localmodels

import "os"

// The installer's home is under the user's profile; ownership is not
// checked on Windows.
func ownedByCurrentUser(os.FileInfo) bool { return true }

func singleLinkRegularFile(info os.FileInfo) bool { return info.Mode().IsRegular() }

func hasTrustedWritePermissions(string, os.FileInfo) bool { return true }

func hasTrustedLockFilePermissions(string, os.FileInfo, string, os.FileInfo) bool { return true }
