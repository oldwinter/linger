package workspace

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func resolveDirEntryLinkTarget(entryPath string, entryInfo os.FileInfo) (string, error) {
	return resolveDirEntryLinkTargetPlatform(entryPath, entryInfo)
}

func resolveDirEntryLinkTargetWithIdentity(entryPath string, entryInfo os.FileInfo) (string, dirIdentity, error) {
	return resolveDirEntryLinkTargetWithIdentityPlatform(entryPath, entryInfo)
}

func resolveRealDirPath(path string) (string, error) {
	return resolveRealDirPathPlatform(path)
}

func resolveRealDirPathWithIdentity(path string) (string, dirIdentity, error) {
	return resolveRealDirPathWithIdentityPlatform(path)
}

func statDirWithIdentity(path string) (os.FileInfo, dirIdentity, error) {
	return statDirWithIdentityPlatform(path)
}

func lstatNoFollowDirIdentity(path string) (os.FileInfo, dirIdentity, error) {
	return lstatNoFollowDirIdentityPlatform(path)
}

func resolveRealFilePath(path string) (string, error) {
	return resolveRealFilePathPlatform(path)
}

// codexCLIStatErrBytes returns the exact byte length of Rust std::io::Error's
// "<OS error message> (os error <errno>)" response string (aligned with
// codex-rs/exec-server/src/local_file_system.rs:992-1002, P2-2) without
// including Go's host path prefix from *os.PathError.Error().
func codexCLIStatErrBytes(err error) int {
	if err == nil || errors.Is(err, os.ErrNotExist) {
		return codexCLINOENTErrorBytes
	}
	var errno syscall.Errno
	if errors.As(err, &errno) && errno != 0 {
		return len(errno.Error()) + len(" (os error ") + len(strconv.FormatUint(uint64(errno), 10)) + 1
	}
	return codexCLINOENTErrorBytes
}

// normalizeWindowsFinalPath validates and converts a Win32
// GetFinalPathNameByHandleW (VOLUME_NAME_DOS) result into a canonical DOS drive
// or UNC path. Any unknown or non-DOS/non-UNC extended device prefix (such as
// \\?\Volume{...}\, \\?\GLOBALROOT\, \\?\Device\, \\.\, or \??\) is rejected
// fail-closed.
func normalizeWindowsFinalPath(raw string) (string, error) {
	if raw == "" {
		return "", errors.New("empty Windows final path")
	}
	if strings.HasPrefix(raw, `\\?\UNC\`) {
		rest := strings.TrimPrefix(raw, `\\?\UNC\`)
		parts := strings.Split(rest, `\`)
		if len(parts) < 2 || parts[0] == "" || parts[1] == "" || parts[0] == "." || parts[0] == ".." || parts[1] == "." || parts[1] == ".." {
			return "", fmt.Errorf("unsupported Windows UNC final path")
		}
		if strings.ContainsRune(rest, 0) {
			return "", errors.New("invalid Windows UNC final path")
		}
		normalized := `\\` + rest
		if runtime.GOOS == "windows" {
			normalized = filepath.Clean(normalized)
		}
		return normalized, nil
	}
	if strings.HasPrefix(raw, `\\?\`) {
		rest := strings.TrimPrefix(raw, `\\?\`)
		if len(rest) < 3 || !isASCIILetter(rest[0]) || rest[1] != ':' || rest[2] != '\\' {
			return "", errors.New("unsupported Windows final path prefix")
		}
		if strings.ContainsRune(rest, 0) {
			return "", errors.New("invalid Windows final path")
		}
		if runtime.GOOS == "windows" {
			rest = filepath.Clean(rest)
		}
		return rest, nil
	}
	return "", errors.New("unsupported Windows final path format")
}

func isASCIILetter(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

// fileIdentityKey provides an O(1) lookup bucket for physical filesystem
// objects. On Unix (macOS APFS NFC/NFD, Linux), it uses (dev, ino); on Windows
// it uses (VolumeSerialNumber, FileIndex) captured synchronously from an open
// handle without ever re-opening paths. Callers always confirm exact identity
// via dirIdentity.matches or samePhysicalFile.
type fileIdentityKey struct {
	dev       uint64
	ino       uint64
	pathFold  string
	useDevIno bool
}

func fileIdentityKeyOf(info os.FileInfo, fallbackPath string) fileIdentityKey {
	if dev, ino, ok := platformFileIdentityKey(info, ""); ok {
		return fileIdentityKey{dev: dev, ino: ino, useDevIno: true}
	}
	return fileIdentityKey{pathFold: strings.ToLower(filepath.Clean(fallbackPath))}
}

// samePhysicalFile reports whether two FileInfos refer to the same physical
// filesystem object, preferring synchronously captured handle IDs (dev+ino on
// Unix, VolumeSerialNumber+FileIndex on Windows) and failing closed if one
// side carries a handle-verified ID while the other does not (P1-8).
func samePhysicalFile(a, b os.FileInfo) bool {
	if a == nil || b == nil {
		return false
	}
	devA, inoA, okA := platformFileIdentityKey(a, "")
	devB, inoB, okB := platformFileIdentityKey(b, "")
	if okA && okB {
		return devA == devB && inoA == inoB
	}
	if okA || okB {
		return false
	}
	return os.SameFile(a, b)
}

// dirIdentity captures a directory's physical identity eagerly at open/resolve
// time (on Windows via GetFileInformationByHandle on the same handle used by
// GetFinalPathNameByHandle, avoiding Go's lazy os.Stat file-ID loading, P1-8/P1-9).
type dirIdentity struct {
	info      os.FileInfo
	dev       uint64
	ino       uint64
	useDevIno bool
}

func (d dirIdentity) valid() bool {
	return d.useDevIno || d.info != nil
}

func (d dirIdentity) matches(other dirIdentity) bool {
	if !d.valid() || !other.valid() {
		return false
	}
	if d.useDevIno && other.useDevIno {
		return d.dev == other.dev && d.ino == other.ino
	}
	if d.useDevIno || other.useDevIno {
		return false
	}
	return samePhysicalFile(d.info, other.info)
}

func dirIdentityOf(info os.FileInfo, _ string) dirIdentity {
	if dev, ino, ok := platformFileIdentityKey(info, ""); ok {
		return dirIdentity{info: info, dev: dev, ino: ino, useDevIno: true}
	}
	return dirIdentity{info: info}
}

// PinnedDir is an open, non-blocking directory handle that executes all child
// inspection, reading, link, and atomic-replace operations relative to the
// pinned handle without path re-open TOCTOU or FIFO blocking.
type PinnedDir = pinnedDir

// OpenPinnedDirNoFollow opens dir strictly as an existing real (non-symlink,
// non-junction) directory without blocking on write-less FIFOs.
func OpenPinnedDirNoFollow(dir string) (*PinnedDir, error) {
	return openPinnedDirNoFollow(dir)
}

// OpenDirNonBlocking opens dir strictly as a directory without blocking on
// write-less FIFOs (O_DIRECTORY|O_NONBLOCK on Unix).
func OpenDirNonBlocking(dir string) (*os.File, error) {
	return openDirNonBlocking(dir)
}

// IsNotDirError reports whether err indicates a path is not a directory
// (e.g. a regular file or write-less FIFO rejected by O_DIRECTORY).
func IsNotDirError(err error) bool {
	return isNotDirError(err)
}

// projectionDirHandle is satisfied by both *os.Root (used in legacy cache
// tests) and *pinnedDir (used in production projection code without os.OpenRoot).
type projectionDirHandle interface {
	Open(name string) (*os.File, error)
	OpenFile(name string, flag int, perm os.FileMode) (*os.File, error)
	Remove(name string) error
	Rename(oldname, newname string) error
	Chtimes(name string, atime, mtime time.Time) error
}

// childEntryIdentity holds the physical identity of a child entry obtained
// directly from an opened pinnedDir handle (unix.Fstatat on Unix, handle
// GetFileInformationByHandle on Windows) without re-opening parent paths.
type childEntryIdentity struct {
	key  fileIdentityKey
	info os.FileInfo
}

func (c childEntryIdentity) valid() bool {
	return c.key.useDevIno || c.info != nil
}

func (c childEntryIdentity) same(other childEntryIdentity) bool {
	if !c.valid() || !other.valid() {
		return false
	}
	if c.key.useDevIno && other.key.useDevIno {
		return c.key.dev == other.key.dev && c.key.ino == other.key.ino
	}
	if c.key.useDevIno || other.key.useDevIno {
		return false
	}
	return samePhysicalFile(c.info, other.info)
}

func (c childEntryIdentity) matches(targetInfo os.FileInfo, _ string) bool {
	if targetInfo == nil {
		return false
	}
	if c.key.useDevIno {
		if dev, ino, ok := platformFileIdentityKey(targetInfo, ""); ok {
			return c.key.dev == dev && c.key.ino == ino
		}
		return false
	}
	if c.info != nil {
		return samePhysicalFile(c.info, targetInfo)
	}
	return false
}

func sameDirCacheState(a, b os.FileInfo) bool {
	if a == nil || b == nil {
		return false
	}
	return samePhysicalFile(a, b) && a.ModTime().Equal(b.ModTime()) && a.Size() == b.Size()
}

func sameFileCacheState(a, b os.FileInfo) bool {
	if a == nil || b == nil {
		return false
	}
	return samePhysicalFile(a, b) && a.ModTime().Equal(b.ModTime()) && a.Size() == b.Size() && a.Mode() == b.Mode()
}

func isValidSinglePathComponent(name string) bool {
	return name != "" && name != "." && name != ".." &&
		!strings.ContainsRune(name, '/') && !strings.ContainsRune(name, '\\') && !strings.ContainsRune(name, 0)
}
