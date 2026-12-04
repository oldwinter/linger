//go:build windows

package serviceinstall

import (
	"os"
	"os/user"
)

func defaultPlatform() string {
	return PlatformWindows
}

func currentUID() string {
	return ""
}

func currentUsername() string {
	if u, err := user.Current(); err == nil && u.Username != "" {
		return u.Username
	}
	return ""
}

func isExecutableFile(info os.FileInfo) bool {
	return info.Mode().IsRegular()
}
