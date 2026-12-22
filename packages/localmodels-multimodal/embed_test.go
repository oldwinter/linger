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
	for _, rel := range []string{
		filepath.Join("localmodels_multimodal", "__main__.py"),
		filepath.Join("localmodels_multimodal", "custom_models.py"),
		filepath.Join("localmodels_multimodal", "catalog_audio.py"),
		filepath.Join("localmodels_multimodal", "workers", "__init__.py"),
		filepath.Join("localmodels_multimodal", "workers", "_audio_http.py"),
		filepath.Join("localmodels_multimodal", "workers", "sherpa_audio_server.py"),
		filepath.Join("localmodels_multimodal", "workers", "mlx_audio_server.py"),
	} {
		full := filepath.Join(dir1, rel)
		if info, statErr := os.Stat(full); statErr != nil || info.IsDir() {
			t.Fatalf("expected embedded file at %s, err=%v", full, statErr)
		}
	}
	for _, rel := range []string{
		filepath.Join("localmodels_multimodal", "catalog_onnx.py"),
		filepath.Join("localmodels_multimodal", "workers", "__init__.py"),
		filepath.Join("localmodels_multimodal", "workers", "onnx_server.py"),
	} {
		full := filepath.Join(dir1, rel)
		if info, statErr := os.Stat(full); statErr != nil || info.IsDir() {
			t.Fatalf("expected embedded file at %s, err=%v", full, statErr)
		}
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
