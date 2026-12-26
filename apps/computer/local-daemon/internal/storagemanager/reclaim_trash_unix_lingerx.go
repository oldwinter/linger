//go:build !windows

package storagemanager

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
)

func resolveUnixTrashRoot(homeOverride string) (string, bool) {
	home := strings.TrimSpace(homeOverride)
	if home == "" {
		resolved, err := os.UserHomeDir()
		if err != nil || strings.TrimSpace(resolved) == "" {
			return "", false
		}
		home = resolved
	}
	if runtime.GOOS == "darwin" {
		return filepath.Join(filepath.Clean(home), ".Trash"), true
	}
	if xdg := strings.TrimSpace(os.Getenv("XDG_DATA_HOME")); xdg != "" && filepath.IsAbs(xdg) {
		return filepath.Join(filepath.Clean(xdg), "Trash"), true
	}
	return filepath.Join(filepath.Clean(home), ".local", "share", "Trash"), true
}

func moveToOSTrashPlatform(ctx context.Context, targetPath string, homeOverride string, now time.Time) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	trashRoot, ok := resolveUnixTrashRoot(homeOverride)
	if !ok {
		return "", errHistoryTrashUnavailable
	}
	filesDir := trashRoot
	infoDir := ""
	if runtime.GOOS != "darwin" {
		filesDir = filepath.Join(trashRoot, "files")
		infoDir = filepath.Join(trashRoot, "info")
	}
	if err := ensureSameUnixDevice(targetPath, filesDir); err != nil {
		return "", fmt.Errorf("%w: %w", errHistoryTrashUnavailable, err)
	}
	if err := os.MkdirAll(filesDir, 0o700); err != nil {
		return "", fmt.Errorf("%w: cannot create Trash directory: %w", errHistoryTrashUnavailable, err)
	}
	// Verify filesDir itself is not a symlink before renaming into it.
	if fInfo, err := os.Lstat(filesDir); err != nil || isSymlinkOrReparse(fInfo) || !fInfo.IsDir() {
		return "", fmt.Errorf("%w: Trash directory is invalid", errHistoryTrashUnavailable)
	}

	dest, err := uniqueTrashNameCandidate(filesDir, filepath.Base(targetPath), now)
	if err != nil {
		return "", err
	}
	if err := os.Rename(targetPath, dest); err != nil {
		if errors.Is(err, syscall.EXDEV) {
			return "", fmt.Errorf("%w: cross-device move to Trash", errHistoryTrashUnavailable)
		}
		return "", fmt.Errorf("%w: rename to Trash failed: %w", errHistoryTrashUnavailable, err)
	}
	if runtime.GOOS != "darwin" {
		if err := writeXDGTrashInfo(infoDir, dest, targetPath, now); err != nil {
			_ = os.Rename(dest, targetPath)
			return "", fmt.Errorf("%w: failed to write .trashinfo: %w", errHistoryTrashUnavailable, err)
		}
	}
	return dest, nil
}

func writeXDGTrashInfo(infoDir, dest, originalPath string, now time.Time) error {
	if err := os.MkdirAll(infoDir, 0o700); err != nil {
		return err
	}
	escaped := (&url.URL{Path: filepath.Clean(originalPath)}).EscapedPath()
	body := "[Trash Info]\nPath=" + escaped + "\nDeletionDate=" + now.Format("2006-01-02T15:04:05") + "\n"
	infoPath := filepath.Join(infoDir, filepath.Base(dest)+".trashinfo")
	return os.WriteFile(infoPath, []byte(body), 0o600)
}

func ensureSameUnixDevice(a, b string) error {
	statA, err := unixStatOf(a)
	if err != nil {
		return err
	}
	statB, err := unixStatOf(b)
	if err != nil {
		return err
	}
	if statA.Dev != statB.Dev {
		return errors.New("source and Trash reside on different volumes")
	}
	return nil
}

func unixStatOf(path string) (*syscall.Stat_t, error) {
	current := filepath.Clean(path)
	for {
		info, err := os.Lstat(current)
		if err == nil {
			stat, ok := info.Sys().(*syscall.Stat_t)
			if !ok {
				return nil, os.ErrInvalid
			}
			return stat, nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		parent := filepath.Dir(current)
		if parent == current {
			return nil, err
		}
		current = parent
	}
}
