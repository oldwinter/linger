//go:build !windows

package multimodal

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

// liveFileSize opens path read-only, queries File.Stat, and closes immediately.
func liveFileSize(path string) (int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	defer func() { _ = f.Close() }()

	info, err := f.Stat()
	if err != nil {
		return 0, err
	}
	if info.IsDir() {
		return 0, fmt.Errorf("liveFileSize: %q is a directory", path)
	}
	return info.Size(), nil
}

func TestLiveFileSizeUnixConcurrentRenameAndRemoveWhileOpen(t *testing.T) {
	t.Parallel()

	tmpDir := t.TempDir()
	if _, err := liveFileSize(tmpDir); err == nil {
		t.Fatal("expected liveFileSize to reject directory path")
	}

	partPath := filepath.Join(tmpDir, "weights.safetensors.part")
	const wantSize = 64 * 1024
	if err := os.WriteFile(partPath, bytes.Repeat([]byte("U"), wantSize), 0o600); err != nil {
		t.Fatalf("write part file: %v", err)
	}

	reader, err := os.Open(partPath)
	if err != nil {
		t.Fatalf("open reader: %v", err)
	}
	defer func() { _ = reader.Close() }()

	renamedPath := filepath.Join(tmpDir, "weights.safetensors")
	if err := os.Rename(partPath, renamedPath); err != nil {
		t.Fatalf("rename while reader open: %v", err)
	}
	gotSize, err := liveFileSize(renamedPath)
	if err != nil || gotSize != wantSize {
		t.Fatalf("liveFileSize after rename = (%d, %v), want (%d, nil)", gotSize, err, wantSize)
	}
	if err := os.Remove(renamedPath); err != nil {
		t.Fatalf("remove while reader open: %v", err)
	}
}
