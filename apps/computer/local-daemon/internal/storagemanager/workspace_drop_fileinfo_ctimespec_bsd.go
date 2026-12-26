//go:build darwin || freebsd || netbsd

package storagemanager

import (
	"io/fs"
	"os"
	"syscall"
	"time"
)

type dropFileChangeTag struct {
	valid bool
	sec   int64
	nsec  int64
}

func samePlatformDropFile(a, b fs.FileInfo) bool {
	sa, okA := a.Sys().(*syscall.Stat_t)
	sb, okB := b.Sys().(*syscall.Stat_t)
	if !okA || !okB || sa == nil || sb == nil {
		return false
	}
	return sa.Dev == sb.Dev &&
		sa.Ino == sb.Ino &&
		sa.Uid == sb.Uid &&
		sa.Gid == sb.Gid &&
		sa.Nlink == sb.Nlink &&
		sa.Ctimespec == sb.Ctimespec
}

func readDropFileChangeTag(_ *os.Root, _ string, info fs.FileInfo) dropFileChangeTag {
	if info == nil {
		return dropFileChangeTag{}
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st == nil {
		return dropFileChangeTag{}
	}
	sec, nsec := st.Ctimespec.Unix()
	return dropFileChangeTag{
		valid: true,
		sec:   sec,
		nsec:  nsec,
	}
}

func canTrustDropStatCache(prev, curr fs.FileInfo, _, _ dropFileChangeTag) bool {
	if !samePlatformDropFile(prev, curr) {
		return false
	}
	st, ok := curr.Sys().(*syscall.Stat_t)
	if !ok || st == nil {
		return false
	}
	// On coarse 1-second filesystems (nsec == 0), re-hash until the file's
	// change-time window has aged past the resolution boundary.
	sec, nsec := st.Ctimespec.Unix()
	if nsec == 0 && sec > 0 && time.Since(time.Unix(sec, 0)) < 2*time.Second {
		return false
	}
	return true
}
