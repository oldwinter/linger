//go:build !windows

package localmodels

import (
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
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

// pinTrustedInstallerLock validates lockDir and dbPath without following
// symlinks and keeps lockDir pinned open across the SQLite probe. It
// deliberately avoids opening and closing dbPath itself because closing any
// file descriptor on a POSIX inode releases all in-process fcntl advisory
// locks held by SQLite on that inode.
func pinTrustedInstallerLock(lockDir, dbPath string) (func(), bool) {
	parentFile, err := os.OpenFile(lockDir, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, false
		}
		if errors.Is(err, syscall.ELOOP) || errors.Is(err, syscall.ENOTDIR) {
			slog.Warn("local_models.installer_lock", "phase", "skipped", "reason", "untrusted_parent")
			return nil, false
		}
		slog.Warn("local_models.installer_lock", "phase", "skipped", "reason", "parent_stat", "error", err)
		return nil, false
	}
	parentInfo, err := parentFile.Stat()
	if err != nil {
		_ = parentFile.Close()
		slog.Warn("local_models.installer_lock", "phase", "skipped", "reason", "parent_stat", "error", err)
		return nil, false
	}
	if !parentInfo.IsDir() || !ownedByCurrentUser(parentInfo) || !hasTrustedWritePermissions(lockDir, parentInfo) {
		_ = parentFile.Close()
		slog.Warn("local_models.installer_lock", "phase", "skipped", "reason", "untrusted_parent")
		return nil, false
	}

	root, err := os.OpenRoot(lockDir)
	if err != nil {
		_ = parentFile.Close()
		if !errors.Is(err, fs.ErrNotExist) {
			slog.Warn("local_models.installer_lock", "phase", "skipped", "reason", "parent_stat", "error", err)
		}
		return nil, false
	}
	rootInfo, err := root.Stat(".")
	if err != nil || !os.SameFile(parentInfo, rootInfo) {
		_ = root.Close()
		_ = parentFile.Close()
		slog.Warn("local_models.installer_lock", "phase", "skipped", "reason", "untrusted_parent")
		return nil, false
	}

	base := filepath.Base(dbPath)
	if base == "" || base == "." || base == ".." || base == string(filepath.Separator) {
		_ = root.Close()
		_ = parentFile.Close()
		slog.Warn("local_models.installer_lock", "phase", "skipped", "reason", "untrusted_file")
		return nil, false
	}
	info, err := root.Lstat(base)
	if err != nil {
		_ = root.Close()
		_ = parentFile.Close()
		if !errors.Is(err, fs.ErrNotExist) {
			slog.Warn("local_models.installer_lock", "phase", "skipped", "reason", "stat", "error", err)
		}
		return nil, false
	}
	if !singleLinkRegularFile(info) || !ownedByCurrentUser(info) || !hasTrustedLockFilePermissions(lockDir, parentInfo, dbPath, info) {
		_ = root.Close()
		_ = parentFile.Close()
		slog.Warn("local_models.installer_lock", "phase", "skipped", "reason", "untrusted_file")
		return nil, false
	}

	released := false
	release := func() {
		if released {
			return
		}
		released = true
		_ = root.Close()
		_ = parentFile.Close()
	}
	return release, true
}
