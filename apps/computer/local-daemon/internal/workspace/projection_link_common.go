package workspace

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

func resolveDirEntryLinkTarget(entryPath string, entryInfo os.FileInfo) (string, error) {
	return resolveDirEntryLinkTargetPlatform(entryPath, entryInfo)
}

func resolveRealDirPath(path string) (string, error) {
	return resolveRealDirPathPlatform(path)
}

func resolveRealFilePath(path string) (string, error) {
	return resolveRealFilePathPlatform(path)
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
// objects. On Unix (macOS APFS NFC/NFD, Linux), it uses (dev, ino) so
// Unicode normalization and case variants always land in the exact same bucket.
// Callers always confirm exact identity via os.SameFile.
type fileIdentityKey struct {
	dev       uint64
	ino       uint64
	pathFold  string
	useDevIno bool
}

func fileIdentityKeyOf(info os.FileInfo, fallbackPath string) fileIdentityKey {
	if dev, ino, ok := platformFileIdentityKey(info, fallbackPath); ok {
		return fileIdentityKey{dev: dev, ino: ino, useDevIno: true}
	}
	return fileIdentityKey{pathFold: strings.ToLower(filepath.Clean(fallbackPath))}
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

// childEntryIdentity holds the physical identity of a child entry obtained
// directly from an opened pinnedDir handle (unix.Fstatat on Unix, os.Root.Lstat
// on Windows) without re-opening parent paths.
type childEntryIdentity struct {
	key  fileIdentityKey
	info os.FileInfo // populated on Windows; Unix compares (dev, ino) directly
}

func (c childEntryIdentity) matches(targetInfo os.FileInfo, targetPath string) bool {
	if targetInfo == nil {
		return false
	}
	if c.info != nil {
		return os.SameFile(c.info, targetInfo)
	}
	if c.key.useDevIno {
		if dev, ino, ok := platformFileIdentityKey(targetInfo, targetPath); ok {
			return c.key.dev == dev && c.key.ino == ino
		}
	}
	return false
}

func sameDirCacheState(a, b os.FileInfo) bool {
	if a == nil || b == nil {
		return false
	}
	return os.SameFile(a, b) && a.ModTime().Equal(b.ModTime()) && a.Size() == b.Size()
}

func sameFileCacheState(a, b os.FileInfo) bool {
	if a == nil || b == nil {
		return false
	}
	return os.SameFile(a, b) && a.ModTime().Equal(b.ModTime()) && a.Size() == b.Size() && a.Mode() == b.Mode()
}
