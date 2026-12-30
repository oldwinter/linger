//go:build !windows

package localvault

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
)

// singleLinkFile reports whether file refers to a single-link regular file
// using its already-open descriptor. It fails closed on any stat or metadata
// error.
func singleLinkFile(file *os.File) bool {
	return checkSingleLinkFile(file, inspectUnixFileLinkState)
}

func inspectUnixFileLinkState(file *os.File) (openFileLinkState, error) {
	info, err := file.Stat()
	if err != nil {
		return openFileLinkState{}, err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat == nil {
		return openFileLinkState{}, errors.New("unix file link count is unavailable")
	}
	return openFileLinkState{
		regular:      info.Mode().IsRegular(),
		reparsePoint: isModeLinkOrIrregular(info.Mode()),
		linkCount:    toLinkCount(stat.Nlink),
	}, nil
}

func isSingleLinkCandidateInRoot(root *os.Root, relPath string, info os.FileInfo) bool {
	if info == nil || !info.Mode().IsRegular() || isModeLinkOrIrregular(info.Mode()) {
		return false
	}
	if stat, ok := info.Sys().(*syscall.Stat_t); ok && stat != nil {
		return toLinkCount(stat.Nlink) == 1
	}
	return verifySingleLinkHandleInRoot(root, relPath) == nil
}

func isPathReparsePoint(_ string, info os.FileInfo) bool {
	return info != nil && isModeLinkOrIrregular(info.Mode())
}

func isFileInfoReparsePoint(info os.FileInfo) bool {
	return info != nil && isModeLinkOrIrregular(info.Mode())
}

func isRootDirEntryReparse(_ *os.Root, _ string, d fs.DirEntry) bool {
	return d == nil || isModeLinkOrIrregular(d.Type())
}

func resolveFinalMountRootPath(_ string) (string, error) {
	return "", nil
}

func isNonSymlinkReparsePoint(_ string, info os.FileInfo) bool {
	return info != nil && info.Mode()&os.ModeIrregular != 0
}

func dirIdentityFromFileInfo(info os.FileInfo) (rootDirIdentity, bool) {
	if info == nil || !info.IsDir() || isModeLinkOrIrregular(info.Mode()) {
		return rootDirIdentity{}, false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat == nil {
		return rootDirIdentity{}, false
	}
	return rootDirIdentity{
		valid:       true,
		volumeOrDev: toUint64ID(stat.Dev),
		indexLow:    toUint64ID(stat.Ino),
	}, true
}

func inspectOpenedRootDirHandle(dirFile *os.File) (rootDirIdentity, string, os.FileInfo, error) {
	if dirFile == nil {
		return rootDirIdentity{}, "", nil, errors.New("nil directory handle")
	}
	info, err := dirFile.Stat()
	if err != nil {
		return rootDirIdentity{}, "", nil, err
	}
	id, ok := dirIdentityFromFileInfo(info)
	if !ok {
		return rootDirIdentity{}, "", nil, errors.New("unix root directory identity unavailable")
	}
	return id, "", info, nil
}

func verifyOpenedFileFinalPath(_ *os.File, _ string) error {
	return nil
}

// isAllowedMountAncestorSymlink permits only top-level OS-managed root symlinks
// (such as macOS /var -> /private/var and /tmp -> /private/tmp, or a top-level
// root symlink prefixing os.TempDir / os.UserHomeDir) so legitimate user vaults
// and Go temp directories keep mounting while user-created symlink ancestors
// are rejected.
func isAllowedMountAncestorSymlink(ancestor string) bool {
	cleanAnc := filepath.Clean(ancestor)
	if filepath.Dir(cleanAnc) != "/" || cleanAnc == "/" {
		return false
	}
	if runtime.GOOS == "darwin" && (cleanAnc == "/var" || cleanAnc == "/tmp") {
		return true
	}
	if tmpDir := filepath.Clean(os.TempDir()); tmpDir != "" && filepath.IsAbs(tmpDir) &&
		cleanAnc != tmpDir && isPathWithinRootFold(cleanAnc, tmpDir, isCaseInsensitiveHostOS()) {
		return true
	}
	if homeDir, err := os.UserHomeDir(); err == nil && homeDir != "" && filepath.IsAbs(homeDir) {
		cleanHome := filepath.Clean(homeDir)
		if cleanAnc != cleanHome && isPathWithinRootFold(cleanAnc, cleanHome, isCaseInsensitiveHostOS()) {
			return true
		}
	}
	return false
}
