package localmodels

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// ErrTrashUnavailable reports that the OS Trash/Recycle Bin cannot accept a
// path (different volume, missing Trash directory, or no platform helper).
// Callers must fail closed: never fall back to permanent deletion.
var ErrTrashUnavailable = errors.New("OS Trash is unavailable for this location")

// ErrTrashInvalidPath reports a path that must never be trashed through this
// helper (relative, root, or a symlink itself).
var ErrTrashInvalidPath = errors.New("path is not eligible for OS Trash")

// MoveToOSTrash moves path into the user's OS Trash/Recycle Bin and returns
// the destination path inside Trash (empty when the platform helper does not
// report one). When Trash cannot accept the path on this volume it returns
// ErrTrashUnavailable and leaves path untouched.
func MoveToOSTrash(ctx context.Context, path string) (string, error) {
	cleaned := filepath.Clean(strings.TrimSpace(path))
	if cleaned == "" || !filepath.IsAbs(cleaned) || cleaned == filepath.Dir(cleaned) {
		return "", fmt.Errorf("%w: %q", ErrTrashInvalidPath, path)
	}
	info, err := os.Lstat(cleaned)
	if err != nil {
		return "", err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("%w: refusing to trash a symlink itself: %q", ErrTrashInvalidPath, path)
	}
	return moveToTrashPlatform(ctx, cleaned)
}

// uniqueTrashDest returns an unused destination name inside dir for name.
func uniqueTrashDest(dir, name string) string {
	candidate := filepath.Join(dir, name)
	if _, err := os.Lstat(candidate); os.IsNotExist(err) {
		return candidate
	}
	stem := name
	ext := filepath.Ext(name)
	if ext != "" {
		stem = strings.TrimSuffix(name, ext)
	}
	for i := 1; i < 10000; i++ {
		suffix := fmt.Sprintf(" %d%s", i, ext)
		candidate = filepath.Join(dir, stem+suffix)
		if _, err := os.Lstat(candidate); os.IsNotExist(err) {
			return candidate
		}
	}
	return filepath.Join(dir, fmt.Sprintf("%s.%d", name, time.Now().UnixNano()))
}

// RestoreFromTrashBestEffort moves a previously trashed path back when a
// multi-path Trash operation fails partway. Failures are returned to the
// caller for reporting but never mask the original error.
func RestoreFromTrashBestEffort(trashedDest, originalPath string) error {
	if trashedDest == "" || trashedDest == originalPath {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(originalPath), 0o700); err != nil {
		return err
	}
	if _, err := os.Lstat(originalPath); err == nil {
		return fmt.Errorf("restore target already exists: %s", originalPath)
	}
	return os.Rename(trashedDest, originalPath)
}
