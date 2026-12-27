//go:build !windows

package fileorganizer

import (
	"os"

	statefs "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

func tightenPinnedDirOS(dirRoot *os.Root) error {
	dirFile, err := dirRoot.Open(".")
	if err != nil {
		return err
	}
	defer dirFile.Close()
	if err := statefs.CheckFile(dirFile, "directory", true); err == nil {
		return nil
	}
	if err := statefs.CheckFile(dirFile, "directory", false); err != nil {
		return err
	}
	if err := dirFile.Chmod(0o700); err != nil {
		return err
	}
	return statefs.CheckFile(dirFile, "directory", true)
}
