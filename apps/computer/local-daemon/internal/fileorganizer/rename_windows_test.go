package fileorganizer

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestRenameRejectsHardLinkAddedAfterPreview(t *testing.T) {
	r := fixture(t, "a.txt")
	dir, err := os.Open(r.Root)
	must(t, err)
	defer dir.Close()
	source := filepath.Join(r.Root, "a.txt")
	must(t, os.Link(source, filepath.Join(r.Root, "alias.txt")))
	if err := rename(dir, "a.txt", dir, "b.txt"); !errors.Is(err, errChanged) {
		t.Fatalf("expected changed, got %v", err)
	}
	contents(t, source, "a.txt")
	if _, err := os.Lstat(filepath.Join(r.Root, "b.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected rename destination: %v", err)
	}
}
