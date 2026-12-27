//go:build windows

package botimport

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

type stubWindowsFileInfo struct {
	sys any
}

func (s stubWindowsFileInfo) Name() string       { return "SOUL.md" }
func (s stubWindowsFileInfo) Size() int64        { return 16 }
func (s stubWindowsFileInfo) Mode() fs.FileMode  { return 0o600 }
func (s stubWindowsFileInfo) ModTime() time.Time { return time.Time{} }
func (s stubWindowsFileInfo) IsDir() bool        { return false }
func (s stubWindowsFileInfo) Sys() any           { return s.sys }

func createWindowsTestJunction(t *testing.T, target, link string) {
	t.Helper()
	if err := os.Mkdir(link, 0o700); err != nil {
		t.Fatalf("mkdir junction %s: %v", link, err)
	}
	name, err := windows.UTF16PtrFromString(link)
	if err != nil {
		t.Fatalf("utf16 junction %s: %v", link, err)
	}
	handle, err := windows.CreateFile(
		name,
		windows.GENERIC_WRITE,
		0,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		t.Fatalf("open junction %s: %v", link, err)
	}
	defer func() { _ = windows.CloseHandle(handle) }()

	data := winio.EncodeReparsePoint(&winio.ReparsePoint{Target: target, IsMountPoint: true})
	var returned uint32
	if err := windows.DeviceIoControl(handle, windows.FSCTL_SET_REPARSE_POINT, &data[0], uint32(len(data)), nil, 0, &returned, nil); err != nil {
		t.Fatalf("set reparse point %s -> %s: %v", link, target, err)
	}
}

func TestHardeningLingerX_WindowsNTFSHardlinkBlocked(t *testing.T) {
	t.Run("SafeReadWithinRoot_rejects_hardlink_to_outside_file", func(t *testing.T) {
		outer := t.TempDir()
		botDir := filepath.Join(outer, "bot")
		outsideDir := filepath.Join(outer, "outside")
		if err := os.MkdirAll(botDir, 0o755); err != nil {
			t.Fatal(err)
		}
		outsideSecret := filepath.Join(outsideDir, "secret_notes.txt")
		writeFixtureFile(t, outsideSecret, "OUTSIDE_WINDOWS_HARDLINK_SECRET")

		linkedSoul := filepath.Join(botDir, "SOUL.md")
		if err := os.Link(outsideSecret, linkedSoul); err != nil {
			t.Fatalf("os.Link: %v", err)
		}

		got, err := SafeReadWithinRoot(botDir, linkedSoul, MaxImportedFileBytes)
		if !errors.Is(err, ErrHardlinkBlocked) {
			t.Fatalf("SafeReadWithinRoot(hardlink outside) err = %v, got = %q, want ErrHardlinkBlocked", err, string(got))
		}
		if strings.Contains(err.Error(), outer) {
			t.Errorf("hardlink error leaked host path %q: %q", outer, err.Error())
		}
	})

	t.Run("SafeReadWithinRoot_rejects_hardlink_to_in_root_sensitive_file", func(t *testing.T) {
		botDir := filepath.Join(t.TempDir(), "bot")
		envFile := filepath.Join(botDir, ".env")
		writeFixtureFile(t, envFile, "IN_ROOT_WINDOWS_ENV_SECRET")

		linkedMemory := filepath.Join(botDir, "MEMORY.md")
		if err := os.Link(envFile, linkedMemory); err != nil {
			t.Fatalf("os.Link: %v", err)
		}

		got, err := SafeReadWithinRoot(botDir, linkedMemory, MaxImportedFileBytes)
		if !errors.Is(err, ErrHardlinkBlocked) {
			t.Fatalf("SafeReadWithinRoot(hardlink to .env) err = %v, got = %q, want ErrHardlinkBlocked", err, string(got))
		}
	})

	t.Run("SafeReadWithinRoot_allows_legitimate_single_link_file", func(t *testing.T) {
		botDir := filepath.Join(t.TempDir(), "bot")
		soulPath := filepath.Join(botDir, "SOUL.md")
		const body = "Legitimate single-link Windows soul.\n"
		writeFixtureFile(t, soulPath, body)

		got, err := SafeReadWithinRoot(botDir, soulPath, MaxImportedFileBytes)
		if err != nil {
			t.Fatalf("SafeReadWithinRoot(single-link) err = %v", err)
		}
		if string(got) != body {
			t.Fatalf("SafeReadWithinRoot(single-link) = %q, want %q", string(got), body)
		}
	})

	t.Run("DiscoverAndPreview_blocks_hard_linked_file_and_preserves_legitimate_file", func(t *testing.T) {
		outer := t.TempDir()
		home := filepath.Join(outer, "home")
		outsideSecret := filepath.Join(outer, "outside", "secret_notes.txt")
		writeFixtureFile(t, outsideSecret, "OUTSIDE_DISCOVER_WINDOWS_HARDLINK_SECRET")

		botDir := filepath.Join(home, ".orca", "bots", "win-hardlink-bot")
		writeFixtureFile(t, filepath.Join(botDir, "SOUL.md"), "Legitimate single-link soul.\n")
		if err := os.Link(outsideSecret, filepath.Join(botDir, "MEMORY.md")); err != nil {
			t.Fatalf("os.Link: %v", err)
		}

		preview, err := DiscoverAndPreview(PreviewOptions{
			HomeDir: home,
			Sources: []SourceKind{SourceOrca},
		})
		if err != nil {
			t.Fatalf("DiscoverAndPreview = %v", err)
		}
		if len(preview.Candidates) != 1 {
			t.Fatalf("Candidates = %d, want 1", len(preview.Candidates))
		}
		cand := preview.Candidates[0]
		if len(cand.Files) != 1 || cand.Files[0].RelativePath != "SOUL.md" {
			t.Fatalf("expected only SOUL.md, got %+v", cand.Files)
		}
		if strings.Contains(cand.MemorySeed, "OUTSIDE_DISCOVER_WINDOWS_HARDLINK_SECRET") ||
			strings.Contains(cand.CompiledInstructions, "OUTSIDE_DISCOVER_WINDOWS_HARDLINK_SECRET") {
			t.Fatalf("hard-linked outside secret leaked into candidate: %+v", cand)
		}
		foundSkipped := false
		for _, s := range cand.SkippedSensitiveFiles {
			if s == "MEMORY.md" {
				foundSkipped = true
				break
			}
		}
		if !foundSkipped {
			t.Errorf("expected MEMORY.md in SkippedSensitiveFiles, got %v", cand.SkippedSensitiveFiles)
		}
	})

	t.Run("SafeReadWithinRoot_fails_closed_when_GetFileInformationByHandle_errors", func(t *testing.T) {
		botDir := filepath.Join(t.TempDir(), "bot")
		soulPath := filepath.Join(botDir, "SOUL.md")
		writeFixtureFile(t, soulPath, "Safe content.\n")

		orig := getFileInfoByHandle
		t.Cleanup(func() { getFileInfoByHandle = orig })
		getFileInfoByHandle = func(windows.Handle, *windows.ByHandleFileInformation) error {
			return windows.ERROR_ACCESS_DENIED
		}

		if _, err := SafeReadWithinRoot(botDir, soulPath, MaxImportedFileBytes); !errors.Is(err, ErrHardlinkBlocked) {
			t.Fatalf("SafeReadWithinRoot on GetFileInformationByHandle error = %v, want ErrHardlinkBlocked", err)
		}
	})

	t.Run("hasMultipleHardLinks_fails_closed_on_missing_or_multi_link_metadata", func(t *testing.T) {
		if !hasMultipleHardLinks(nil) {
			t.Error("hasMultipleHardLinks(nil) = false, want true")
		}
		if !hasMultipleHardLinks(stubWindowsFileInfo{sys: nil}) {
			t.Error("hasMultipleHardLinks(nil sys) = false, want true")
		}
		if !hasMultipleHardLinks(stubWindowsFileInfo{sys: &windows.ByHandleFileInformation{NumberOfLinks: 0}}) {
			t.Error("hasMultipleHardLinks(0 links) = false, want true")
		}
		if hasMultipleHardLinks(stubWindowsFileInfo{sys: &windows.ByHandleFileInformation{NumberOfLinks: 1}}) {
			t.Error("hasMultipleHardLinks(1 link) = true, want false")
		}
		if !hasMultipleHardLinks(stubWindowsFileInfo{sys: &windows.ByHandleFileInformation{NumberOfLinks: 2}}) {
			t.Error("hasMultipleHardLinks(2 links) = false, want true")
		}

		botDir := filepath.Join(t.TempDir(), "bot")
		soulPath := filepath.Join(botDir, "SOUL.md")
		writeFixtureFile(t, soulPath, "Body.\n")
		fi, err := os.Lstat(soulPath)
		if err != nil {
			t.Fatal(err)
		}
		if !hasMultipleHardLinks(fi) {
			t.Error("hasMultipleHardLinks(os.Lstat Win32FileAttributeData) = false, want true (fail-closed)")
		}
	})

	t.Run("SafeReadWithinRoot_blocks_directory_junction_escape_and_ADS", func(t *testing.T) {
		outer := t.TempDir()
		botDir := filepath.Join(outer, "bot")
		outsideDir := filepath.Join(outer, "outside")
		if err := os.MkdirAll(botDir, 0o755); err != nil {
			t.Fatal(err)
		}
		writeFixtureFile(t, filepath.Join(outsideDir, "SOUL.md"), "OUTSIDE_JUNCTION_SECRET")
		junctionDir := filepath.Join(botDir, "skills")
		createWindowsTestJunction(t, outsideDir, junctionDir)

		if _, err := SafeReadWithinRoot(botDir, filepath.Join(junctionDir, "SOUL.md"), MaxImportedFileBytes); !errors.Is(err, ErrSymlinkEscapeBlocked) {
			t.Fatalf("SafeReadWithinRoot(junction escape) err = %v, want ErrSymlinkEscapeBlocked", err)
		}

		normalSoul := filepath.Join(botDir, "SOUL.md")
		writeFixtureFile(t, normalSoul, "Safe body.\n")
		if _, err := SafeReadWithinRoot(botDir, normalSoul+":hidden", MaxImportedFileBytes); !errors.Is(err, ErrSensitivePathBlocked) {
			t.Fatalf("SafeReadWithinRoot(ADS) err = %v, want ErrSensitivePathBlocked", err)
		}
	})
}
