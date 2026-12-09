//go:build !windows

package privatefs

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"testing"
)

func TestPrivateWritePreservesExistingParentPermissions(t *testing.T) {
	parent := t.TempDir()
	if err := os.Chmod(parent, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(parent, "credential")
	if err := WriteFile(path, []byte("private"), true); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(parent)
	if err != nil || info.Mode().Perm() != 0o755 {
		t.Fatalf("parent permissions changed: %v %v", info, err)
	}
	if err := CheckPath(path, "file", true); err != nil {
		t.Fatal(err)
	}
}

func TestCheckFileReturnsNotExistForUnlinkedRegularFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "lock")
	file, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := CheckFile(file, "file", false); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("CheckFile(unlinked) = %v, want fs.ErrNotExist", err)
	}
}
