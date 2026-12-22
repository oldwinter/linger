//go:build !windows

package localmodels

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// trashHomeDir returns the per-user Trash root for this platform:
// ~/.Trash on macOS, $XDG_DATA_HOME/Trash (default ~/.local/share/Trash) on
// other Unix systems per the FreeDesktop Trash specification.
func trashHomeDir() (string, bool) {
	if runtime.GOOS == "darwin" {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return "", false
		}
		return filepath.Join(home, ".Trash"), true
	}
	dataHome := strings.TrimSpace(os.Getenv("XDG_DATA_HOME"))
	if dataHome == "" || !filepath.IsAbs(dataHome) {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return "", false
		}
		dataHome = filepath.Join(home, ".local", "share")
	}
	return filepath.Join(filepath.Clean(dataHome), "Trash"), true
}

func moveToTrashPlatform(ctx context.Context, path string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	trashRoot, ok := trashHomeDir()
	if !ok {
		return "", ErrTrashUnavailable
	}
	filesDir := trashRoot
	infoDir := ""
	if runtime.GOOS != "darwin" {
		filesDir = filepath.Join(trashRoot, "files")
		infoDir = filepath.Join(trashRoot, "info")
	}
	// Trash must live on the same filesystem as the source or the move would
	// silently become a copy-then-delete; fail closed instead.
	if err := sameFilesystem(path, filesDir); err != nil {
		return "", fmt.Errorf("%w: %w", ErrTrashUnavailable, err)
	}
	if err := os.MkdirAll(filesDir, 0o700); err != nil {
		return "", fmt.Errorf("%w: cannot create Trash directory: %w", ErrTrashUnavailable, err)
	}
	dest := uniqueTrashDest(filesDir, filepath.Base(path))
	if err := os.Rename(path, dest); err != nil {
		return "", fmt.Errorf("%w: cannot move into Trash on this volume: %w", ErrTrashUnavailable, err)
	}
	if runtime.GOOS != "darwin" {
		if werr := writeTrashInfo(infoDir, dest, path); werr != nil {
			// Best-effort rollback: an unlisted Trash entry is worse than
			// restoring the source in place.
			_ = os.Rename(dest, path)
			return "", fmt.Errorf("%w: cannot register Trash entry: %w", ErrTrashUnavailable, werr)
		}
	}
	return dest, nil
}

func writeTrashInfo(infoDir, dest, originalPath string) error {
	if err := os.MkdirAll(infoDir, 0o700); err != nil {
		return err
	}
	escaped := (&url.URL{Path: filepath.Clean(originalPath)}).EscapedPath()
	body := "[Trash Info]\nPath=" + escaped + "\nDeletionDate=" +
		time.Now().Format("2006-01-02T15:04:05") + "\n"
	infoPath := filepath.Join(infoDir, filepath.Base(dest)+".trashinfo")
	return os.WriteFile(infoPath, []byte(body), 0o600)
}

func sameFilesystem(a, b string) error {
	da, err := deviceOf(a)
	if err != nil {
		return err
	}
	db, err := deviceOf(b)
	if err != nil {
		return err
	}
	if da != db {
		return errors.New("source and Trash are on different volumes")
	}
	return nil
}
