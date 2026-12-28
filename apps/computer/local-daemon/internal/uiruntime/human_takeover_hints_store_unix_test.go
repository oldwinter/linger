//go:build !windows

package uiruntime

import (
	"os"
	"testing"
)

func assertCUAHintsFilePrivatePermissions(t *testing.T, path string) {
	t.Helper()
	fi, err := os.Stat(path)
	if err != nil {
		t.Fatalf("expected hints file on disk after explicit confirm: %v", err)
	}
	if !fi.Mode().IsRegular() {
		t.Fatalf("expected regular hints file, got mode %v", fi.Mode())
	}
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 permissions, got %o", fi.Mode().Perm())
	}
}
