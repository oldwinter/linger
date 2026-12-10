package localmodelsmultimodal

import (
	"os"
	"path/filepath"
	"testing"
)

func TestEnsureExtractedIsDeterministicAndIdempotent(t *testing.T) {
	stateDir := t.TempDir()

	dir1, err := EnsureExtracted(stateDir)
	if err != nil {
		t.Fatalf("EnsureExtracted first call: %v", err)
	}
	mainPy := filepath.Join(dir1, "localmodels_multimodal", "__main__.py")
	if info, statErr := os.Stat(mainPy); statErr != nil || info.IsDir() {
		t.Fatalf("expected __main__.py at %s, err=%v", mainPy, statErr)
	}

	dir2, err := EnsureExtracted(stateDir)
	if err != nil {
		t.Fatalf("EnsureExtracted second call: %v", err)
	}
	if dir1 != dir2 {
		t.Fatalf("dir mismatch: %q vs %q", dir1, dir2)
	}
}

func TestEnsureExtractedRejectsSymlinkTarget(t *testing.T) {
	stateDir := t.TempDir()
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(stateDir, extractedSubdir)); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	if _, err := EnsureExtracted(stateDir); err == nil {
		t.Fatal("expected symlink target to be rejected")
	}
}
