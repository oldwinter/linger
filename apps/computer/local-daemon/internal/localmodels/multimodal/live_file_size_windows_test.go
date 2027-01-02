//go:build windows

package multimodal

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

const liveFileSizeWindowsShareMode = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE | windows.FILE_SHARE_DELETE

func openLiveFileHandleWindows(path string) (windows.Handle, error) {
	ptr, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return windows.InvalidHandle, err
	}
	return windows.CreateFile(
		ptr,
		windows.FILE_READ_ATTRIBUTES,
		liveFileSizeWindowsShareMode,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_ATTRIBUTE_NORMAL,
		0,
	)
}

// liveFileSize opens path with FILE_READ_ATTRIBUTES and full sharing
// (FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE), then queries
// GetFileInformationByHandle so active .part files report live EndOfFile on
// Windows NTFS without blocking concurrent os.replace or os.RemoveAll.
func liveFileSize(path string) (int64, error) {
	h, err := openLiveFileHandleWindows(path)
	if err != nil {
		return 0, err
	}
	defer func() { _ = windows.CloseHandle(h) }()

	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &info); err != nil {
		return 0, err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 {
		return 0, fmt.Errorf("liveFileSize: %q is a directory", path)
	}
	return (int64(info.FileSizeHigh) << 32) | int64(info.FileSizeLow), nil
}

func TestLiveFileSizeWindowsShareModeAllowsConcurrentDeleteAndRename(t *testing.T) {
	t.Parallel()

	const wantMask = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE | windows.FILE_SHARE_DELETE
	if liveFileSizeWindowsShareMode&wantMask != wantMask {
		t.Fatalf("liveFileSizeWindowsShareMode = 0x%x, want all of READ|WRITE|DELETE (0x%x)", liveFileSizeWindowsShareMode, wantMask)
	}

	tmpDir := t.TempDir()
	if _, err := liveFileSize(tmpDir); err == nil {
		t.Fatal("expected liveFileSize to reject directory path")
	}

	partPath := filepath.Join(tmpDir, "weights.safetensors.part")
	writer, err := os.Create(partPath)
	if err != nil {
		t.Fatalf("create part file: %v", err)
	}
	const wantSize = 64 * 1024
	if _, err := writer.Write(bytes.Repeat([]byte("W"), wantSize)); err != nil {
		_ = writer.Close()
		t.Fatalf("write part file: %v", err)
	}
	if gotSize, err := liveFileSize(partPath); err != nil || gotSize != wantSize {
		_ = writer.Close()
		t.Fatalf("liveFileSize while writer open = (%d, %v), want (%d, nil)", gotSize, err, wantSize)
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("close writer: %v", err)
	}

	// Hold an open FILE_SHARE_DELETE handle and prove concurrent rename and
	// remove still succeed while the polling handle is open.
	h, err := openLiveFileHandleWindows(partPath)
	if err != nil {
		t.Fatalf("openLiveFileHandleWindows: %v", err)
	}
	defer func() { _ = windows.CloseHandle(h) }()

	renamedPath := filepath.Join(tmpDir, "weights.safetensors")
	if err := os.Rename(partPath, renamedPath); err != nil {
		t.Fatalf("rename while FILE_SHARE_DELETE handle open: %v", err)
	}
	if err := os.Remove(renamedPath); err != nil {
		t.Fatalf("remove while FILE_SHARE_DELETE handle open: %v", err)
	}
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &info); err != nil {
		t.Fatalf("GetFileInformationByHandle on open handle: %v", err)
	}
	gotSize := (int64(info.FileSizeHigh) << 32) | int64(info.FileSizeLow)
	if gotSize != wantSize {
		t.Fatalf("open handle size = %d, want %d", gotSize, wantSize)
	}
}
