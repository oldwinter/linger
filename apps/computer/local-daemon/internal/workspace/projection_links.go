package workspace

import (
	"errors"
	"os"
	"path/filepath"
)

// ensureSymlink only replaces the destination entry. An absent source removes
// stale credentials or cache links, rather than keeping a previous snapshot.
func ensureSymlink(source, destination string) error {
	if err := validateProjectionLinkPaths(source, destination); err != nil {
		return err
	}
	info, err := statSkillPath(source)
	if errors.Is(err, os.ErrNotExist) {
		err = removeProjectionLinkPath(destination)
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
	if linked, err := readProjectionLinkTarget(destination); err == nil && linked == absolute {
		return nil
	}
	if err := removeProjectionLinkPath(destination); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if linkErr := createProjectionSymlink(absolute, destination); linkErr != nil {
		return recoverProjectionLink(absolute, destination, info.IsDir(), linkErr)
	}
	return nil
}
