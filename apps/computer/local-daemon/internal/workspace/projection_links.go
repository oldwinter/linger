package workspace

import (
	"errors"
	"os"
	"path/filepath"
)

// ensureSymlink only replaces the destination entry. An absent source removes
// stale credentials or cache links, rather than keeping a previous snapshot.
func ensureSymlink(source, destination string) error {
	info, err := os.Stat(source)
	if errors.Is(err, os.ErrNotExist) {
		err = os.Remove(destination)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if err != nil {
		return err
	}
	absolute, err := filepath.Abs(source)
	if err != nil {
		return err
	}
	if linked, err := os.Readlink(destination); err == nil && linked == absolute {
		return nil
	}
	if err := os.Remove(destination); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if linkErr := os.Symlink(absolute, destination); linkErr != nil {
		return recoverProjectionLink(absolute, destination, info.IsDir(), linkErr)
	}
	return nil
}

// createExclusiveDirectoryLink creates a directory symlink (or Windows
// directory junction when symlink privilege is unavailable) at destination
// without removing any pre-existing entry. If a file, directory, or link
// (including a case-insensitive alias) already exists at destination, it fails
// without modifying or deleting the existing entry.
func createExclusiveDirectoryLink(source, destination string) error {
	info, err := os.Stat(source)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errors.New("Skill projection source is not a directory")
	}
	absolute, err := filepath.Abs(source)
	if err != nil {
		return err
	}
	if linkErr := os.Symlink(absolute, destination); linkErr != nil {
		if errors.Is(linkErr, os.ErrExist) {
			return linkErr
		}
		return recoverProjectionLink(absolute, destination, true, linkErr)
	}
	return nil
}
