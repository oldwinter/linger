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

// openDirRootNonBlocking verifies dir is a real directory via a non-blocking
// directory open (O_DIRECTORY|O_NONBLOCK on Unix) before opening an os.Root
// handle and confirms the opened root matches both the opened fd and any
// expected FileInfo. This guarantees write-less FIFOs never block os.OpenRoot
// and detects concurrent directory swaps.
func openDirRootNonBlocking(dir string, expectedInfo os.FileInfo) (*os.Root, os.FileInfo, error) {
	f, err := openDirNonBlocking(dir)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()
	fdInfo, err := f.Stat()
	if err != nil {
		return nil, nil, err
	}
	if !fdInfo.IsDir() {
		return nil, nil, ErrSkillDirectoryUnreadable
	}
	if expectedInfo != nil && !os.SameFile(expectedInfo, fdInfo) {
		return nil, nil, ErrSkillDirectoryUnreadable
	}
	dirRoot, err := os.OpenRoot(dir)
	if err != nil {
		return nil, nil, err
	}
	rootInfo, err := dirRoot.Stat(".")
	if err != nil {
		_ = dirRoot.Close()
		return nil, nil, err
	}
	if !rootInfo.IsDir() || !os.SameFile(fdInfo, rootInfo) {
		_ = dirRoot.Close()
		return nil, nil, ErrSkillDirectoryUnreadable
	}
	return dirRoot, rootInfo, nil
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
