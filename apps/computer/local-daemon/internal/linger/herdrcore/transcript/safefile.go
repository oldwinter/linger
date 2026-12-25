package transcript

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// ErrUnsafeFile indicates that a path is a symlink, FIFO, non-regular file,
// or attempts to escape its trusted root directory.
var ErrUnsafeFile = errors.New("unsafe or non-regular file")

// ResolveStateDir returns LingerX's private herdr-core state directory under
// $XDG_STATE_HOME/linger/herdr-core (or platform fallback beneath home).
func ResolveStateDir(overrideDir, homeDir, xdgStateHome string) string {
	if trimmed := strings.TrimSpace(overrideDir); trimmed != "" && filepath.IsAbs(trimmed) {
		return filepath.Clean(trimmed)
	}
	if xdg := strings.TrimSpace(xdgStateHome); xdg != "" && filepath.IsAbs(xdg) {
		return filepath.Join(filepath.Clean(xdg), "linger", "herdr-core")
	}
	if home := strings.TrimSpace(homeDir); home != "" && filepath.IsAbs(home) {
		if runtime.GOOS == "windows" {
			return filepath.Join(filepath.Clean(home), "AppData", "Local", "linger", "herdr-core")
		}
		return filepath.Join(filepath.Clean(home), ".local", "state", "linger", "herdr-core")
	}
	return filepath.Join(os.TempDir(), "linger-herdr-core")
}

// OpenRootDir opens containerDir beneath trustedBaseDir without following
// symlinks and verifies SameFile identity on the opened root.
func OpenRootDir(trustedBaseDir, relDir string) (*os.Root, error) {
	base, err := os.OpenRoot(trustedBaseDir)
	if err != nil {
		return nil, err
	}
	defer base.Close()

	cleanRel := filepath.Clean(relDir)
	if cleanRel == "." || cleanRel == "" {
		return os.OpenRoot(trustedBaseDir)
	}
	if !filepath.IsLocal(cleanRel) {
		return nil, ErrUnsafeFile
	}
	// Verify every intermediate path component is a real directory, not a symlink.
	parts := strings.Split(filepath.ToSlash(cleanRel), "/")
	acc := ""
	for _, part := range parts {
		if acc == "" {
			acc = part
		} else {
			acc = filepath.Join(acc, part)
		}
		info, err := base.Lstat(acc)
		if err != nil {
			return nil, err
		}
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return nil, ErrUnsafeFile
		}
	}
	leafInfo, err := base.Lstat(cleanRel)
	if err != nil {
		return nil, err
	}
	root, err := base.OpenRoot(cleanRel)
	if err != nil {
		return nil, err
	}
	actual, err := root.Stat(".")
	if err != nil || !os.SameFile(leafInfo, actual) {
		_ = root.Close()
		return nil, ErrUnsafeFile
	}
	return root, nil
}

// OpenRegularUnderRoot opens relPath inside rootDir with rooted Lstat,
// O_NOFOLLOW (non-blocking on Unix so FIFOs can never stall), regular-file
// verification, and os.SameFile identity validation.
func OpenRegularUnderRoot(rootDir, relPath string) (*os.File, os.FileInfo, error) {
	if strings.TrimSpace(rootDir) == "" || !filepath.IsAbs(rootDir) {
		return nil, nil, ErrUnsafeFile
	}
	cleanRel := filepath.Clean(relPath)
	if !filepath.IsLocal(cleanRel) || cleanRel == "." {
		return nil, nil, ErrUnsafeFile
	}
	root, err := os.OpenRoot(rootDir)
	if err != nil {
		return nil, nil, err
	}
	defer root.Close()

	// Verify no intermediate directory component is a symlink.
	parts := strings.Split(filepath.ToSlash(cleanRel), "/")
	if len(parts) > 1 {
		acc := ""
		for _, part := range parts[:len(parts)-1] {
			if acc == "" {
				acc = part
			} else {
				acc = filepath.Join(acc, part)
			}
			info, err := root.Lstat(acc)
			if err != nil {
				return nil, nil, err
			}
			if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
				return nil, nil, ErrUnsafeFile
			}
		}
	}

	linfo, err := root.Lstat(cleanRel)
	if err != nil {
		return nil, nil, err
	}
	if !linfo.Mode().IsRegular() || linfo.Mode()&os.ModeSymlink != 0 {
		return nil, nil, ErrUnsafeFile
	}
	fullPath := filepath.Join(rootDir, cleanRel)
	f, err := openNoFollowNonBlock(fullPath)
	if err != nil {
		return nil, nil, err
	}
	finfo, err := f.Stat()
	if err != nil || !finfo.Mode().IsRegular() || !os.SameFile(linfo, finfo) {
		_ = f.Close()
		return nil, nil, ErrUnsafeFile
	}
	return f, finfo, nil
}

// ReadRegularBounded reads at most maxBytes from relPath beneath rootDir using
// OpenRegularUnderRoot so symlinks and FIFOs are always rejected cleanly.
func ReadRegularBounded(rootDir, relPath string, maxBytes int64) ([]byte, os.FileInfo, error) {
	f, info, err := OpenRegularUnderRoot(rootDir, relPath)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()
	if maxBytes > 0 && info.Size() > maxBytes {
		return nil, nil, fmt.Errorf("file exceeds max size %d", maxBytes)
	}
	limit := maxBytes
	if limit <= 0 {
		limit = info.Size() + 1
	}
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil {
		return nil, nil, err
	}
	if maxBytes > 0 && int64(len(data)) > maxBytes {
		return nil, nil, fmt.Errorf("file exceeds max size %d", maxBytes)
	}
	return data, info, nil
}

// WriteFileAtomic persists data atomically via CreateTemp + 0600 + os.Rename.
func WriteFileAtomic(targetPath string, data []byte) error {
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(0600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, targetPath); err != nil {
		return err
	}
	cleanup = false
	return nil
}
