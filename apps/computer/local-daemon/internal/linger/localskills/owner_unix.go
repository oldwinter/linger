//go:build !windows

package localskills

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/unix"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

type skillDir struct {
	path string
	file *os.File
}

func assertSafeStat(info fs.FileInfo, currentUID int) error {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return &catalogError{Code: "LOCAL_SKILL_OWNER_UNSAFE", Message: "Local Skill is not owned by the current user"}
	}
	if currentUID >= 0 && int(stat.Uid) != currentUID {
		return &catalogError{Code: "LOCAL_SKILL_OWNER_UNSAFE", Message: "Local Skill is not owned by the current user"}
	}
	if info.Mode().IsRegular() && stat.Nlink != 1 {
		return &catalogError{Code: "LOCAL_SKILL_PERMISSIONS_UNSAFE", Message: "Local Skill ownership or permissions are unsafe"}
	}
	if !privatefs.IsPrivateWriteMode(info.Mode(), stat.Uid, stat.Gid, uint32(os.Geteuid()), uint32(os.Getegid()), privatefs.IsLinuxUserPrivateGroup) {
		return &catalogError{Code: "LOCAL_SKILL_PERMISSIONS_UNSAFE", Message: "Local Skill is writable by another user"}
	}
	return nil
}

func classifyUnixOpenError(err error) error {
	if errors.Is(err, syscall.ELOOP) || errors.Is(err, syscall.EMLINK) {
		return &catalogError{Code: "LOCAL_SKILL_SYMLINK_UNSUPPORTED", Message: "Local Skill contains a symbolic link"}
	}
	if errors.Is(err, syscall.ENXIO) || errors.Is(err, syscall.EOPNOTSUPP) {
		return &catalogError{Code: "LOCAL_SKILL_SPECIAL_FILE_UNSUPPORTED", Message: "Local Skill contains an unsupported file type"}
	}
	return err
}

func openSkillDir(path string, currentUID int) (*skillDir, error) {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, classifyUnixOpenError(err)
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, err
	}
	if err := assertSafeStat(info, currentUID); err != nil {
		_ = file.Close()
		return nil, err
	}
	if !info.IsDir() {
		_ = file.Close()
		return nil, &catalogError{Code: "LOCAL_SKILL_SPECIAL_FILE_UNSUPPORTED", Message: "Local Skill contains an unsupported file type"}
	}
	return &skillDir{path: path, file: file}, nil
}

func (d *skillDir) Close() error { return d.file.Close() }

func (d *skillDir) ReadDir() ([]os.DirEntry, error) {
	return d.readDirBounded(maxLocalSkillScanEntries)
}

func (d *skillDir) readDirBounded(maxEntries int) ([]os.DirEntry, error) {
	return readSkillDirEntriesBounded(d.file, maxEntries)
}

func (d *skillDir) openChild(name string, currentUID int) (*os.File, *skillDir, fs.FileInfo, error) {
	if isUnsafeSkillPathSegment(name) {
		return nil, nil, nil, &catalogError{Code: "LOCAL_SKILL_PATH_UNSAFE", Message: "Local Skill contains an unsafe path"}
	}
	rawConn, err := d.file.SyscallConn()
	if err != nil {
		return nil, nil, nil, err
	}
	var (
		fd      int
		openErr error
	)
	controlErr := rawConn.Control(func(dirFD uintptr) {
		for {
			fd, openErr = unix.Openat(int(dirFD), name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
			if !errors.Is(openErr, unix.EINTR) {
				break
			}
		}
	})
	if controlErr != nil {
		return nil, nil, nil, controlErr
	}
	if openErr != nil {
		return nil, nil, nil, classifyUnixOpenError(openErr)
	}
	childPath := filepath.Join(d.path, name)
	file := os.NewFile(uintptr(fd), childPath)
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, nil, nil, err
	}
	if err := assertSafeStat(info, currentUID); err != nil {
		_ = file.Close()
		return nil, nil, nil, err
	}
	if info.IsDir() {
		return nil, &skillDir{path: childPath, file: file}, info, nil
	}
	if !info.Mode().IsRegular() {
		_ = file.Close()
		return nil, nil, nil, &catalogError{Code: "LOCAL_SKILL_SPECIAL_FILE_UNSUPPORTED", Message: "Local Skill contains an unsupported file type"}
	}
	return file, nil, info, nil
}

func (d *skillDir) openChildFile(name string, currentUID int) (*os.File, fs.FileInfo, error) {
	file, subDir, info, err := d.openChild(name, currentUID)
	if err != nil {
		return nil, nil, err
	}
	if subDir != nil {
		_ = subDir.Close()
		return nil, nil, &catalogError{Code: "LOCAL_SKILL_SPECIAL_FILE_UNSUPPORTED", Message: "Local Skill contains an unsupported file type"}
	}
	return file, info, nil
}

func (d *skillDir) statChild(name string) (unix.Stat_t, bool, error) {
	if isUnsafeSkillPathSegment(name) {
		return unix.Stat_t{}, false, nil
	}
	rawConn, err := d.file.SyscallConn()
	if err != nil {
		return unix.Stat_t{}, false, err
	}
	var (
		stat    unix.Stat_t
		statErr error
	)
	if controlErr := rawConn.Control(func(dirFD uintptr) {
		for {
			statErr = unix.Fstatat(int(dirFD), name, &stat, unix.AT_SYMLINK_NOFOLLOW)
			if !errors.Is(statErr, unix.EINTR) {
				break
			}
		}
	}); controlErr != nil {
		return unix.Stat_t{}, false, controlErr
	}
	if statErr != nil {
		if errors.Is(statErr, unix.ENOENT) || errors.Is(statErr, unix.ENOTDIR) {
			return unix.Stat_t{}, false, nil
		}
		return unix.Stat_t{}, false, &os.PathError{Op: "fstatat", Path: filepath.Join(d.path, name), Err: statErr}
	}
	return stat, true, nil
}

func (d *skillDir) hasRegularFile(name string) bool {
	stat, ok, err := d.statChild(name)
	return err == nil && ok && (stat.Mode&unix.S_IFMT) == unix.S_IFREG
}

func (d *skillDir) hasLinkEntry(name string) bool {
	stat, ok, err := d.statChild(name)
	return err == nil && ok && (stat.Mode&unix.S_IFMT) == unix.S_IFLNK
}

func (d *skillDir) hasLinkEntryErr(name string) (bool, error) {
	stat, ok, err := d.statChild(name)
	if err != nil || !ok {
		return false, err
	}
	return (stat.Mode & unix.S_IFMT) == unix.S_IFLNK, nil
}

func (d *skillDir) hasRegularOrLinkEntry(name string) (bool, error) {
	stat, ok, err := d.statChild(name)
	if err != nil || !ok {
		return false, err
	}
	kind := stat.Mode & unix.S_IFMT
	return kind == unix.S_IFREG || kind == unix.S_IFLNK, nil
}

func openSkillFile(path string, currentUID int) (*os.File, fs.FileInfo, error) {
	dir, err := openSkillDir(filepath.Dir(path), currentUID)
	if err != nil {
		return nil, nil, err
	}
	defer dir.Close()
	return dir.openChildFile(filepath.Base(path), currentUID)
}

func skillFileExecutable(filePath string, info fs.FileInfo, content []byte) bool {
	return info.Mode().Perm()&0o111 != 0 || isScriptOrExecutableFile(filePath, content)
}
