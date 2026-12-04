//go:build !darwin && !linux && !windows

package serviceinstall

import (
	"os"
	"os/user"
	"runtime"
	"strconv"
)

func defaultPlatform() string {
	return runtime.GOOS
}

func currentUID() string {
	return strconv.Itoa(os.Getuid())
}

func currentUsername() string {
	if u, err := user.Current(); err == nil && u.Username != "" {
		return u.Username
	}
	return ""
}

func isExecutableFile(info os.FileInfo) bool {
	return info.Mode().Perm()&0o111 != 0
}
