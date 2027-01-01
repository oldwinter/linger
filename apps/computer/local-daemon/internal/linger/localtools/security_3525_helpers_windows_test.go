//go:build windows

package localtools

import (
	"errors"
	"io/fs"
	"os"
	"testing"
)

func createTestFIFO3525(t *testing.T, _ string) bool {
	t.Helper()
	return false
}

func makeRawFIFO3525(_ string) error {
	return errors.New("fifos are unsupported on windows")
}

func openFDCount3525(t *testing.T) (int, bool) {
	t.Helper()
	return 0, false
}

func assertDirPerm3525(t *testing.T, path string, _ fs.FileMode) {
	t.Helper()
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatalf("os.Lstat(%q): %v", path, err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		t.Fatalf("%q is not a real directory: mode=%v", path, info.Mode())
	}
}

func assertNlinkAtLeast3525(t *testing.T, path string, _ uint64) {
	t.Helper()
	if _, err := os.Lstat(path); err != nil {
		t.Fatalf("os.Lstat(%q): %v", path, err)
	}
}
