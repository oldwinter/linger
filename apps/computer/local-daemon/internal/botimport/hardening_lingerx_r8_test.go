package botimport

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type stubBotImportFileInfo struct {
	name string
	mode fs.FileMode
}

func (s stubBotImportFileInfo) Name() string       { return s.name }
func (s stubBotImportFileInfo) Size() int64        { return 16 }
func (s stubBotImportFileInfo) Mode() fs.FileMode  { return s.mode }
func (s stubBotImportFileInfo) ModTime() time.Time { return time.Time{} }
func (s stubBotImportFileInfo) IsDir() bool        { return s.mode.IsDir() }
func (s stubBotImportFileInfo) Sys() any           { return nil }

func TestHardeningLingerX_R8ClassifyFailedSymlinkReadAncestorJunction(t *testing.T) {
	t.Parallel()

	outer := t.TempDir()
	botDir := filepath.Join(outer, "bot")
	junctionDir := filepath.Join(botDir, "skills")
	nestedDir := filepath.Join(botDir, "a", "b")
	targetSoul := filepath.Join(junctionDir, "SOUL.md")
	nestedSoul := filepath.Join(nestedDir, "c", "SOUL.md")
	cause := &os.PathError{Op: "CreateFile", Path: targetSoul, Err: os.ErrNotExist}

	t.Run("direct_ancestor_irregular_while_leaf_lstat_succeeds_regular", func(t *testing.T) {
		simLstat := func(p string) (os.FileInfo, error) {
			switch filepath.Clean(p) {
			case filepath.Clean(targetSoul):
				return stubBotImportFileInfo{name: "SOUL.md", mode: 0o600}, nil
			case filepath.Clean(junctionDir):
				return stubBotImportFileInfo{name: "skills", mode: os.ModeDir | os.ModeIrregular | 0o755}, nil
			default:
				return nil, os.ErrNotExist
			}
		}

		err := classifyFailedSymlinkReadUsing(botDir, botDir, targetSoul, cause, simLstat)
		if !errors.Is(err, ErrSymlinkEscapeBlocked) {
			t.Fatalf("classifyFailedSymlinkReadUsing(ancestor junction) = %v, want ErrSymlinkEscapeBlocked", err)
		}
	})

	t.Run("deep_nested_ancestor_irregular_while_leaf_lstat_succeeds_regular", func(t *testing.T) {
		simLstat := func(p string) (os.FileInfo, error) {
			switch filepath.Clean(p) {
			case filepath.Clean(nestedSoul):
				return stubBotImportFileInfo{name: "SOUL.md", mode: 0o600}, nil
			case filepath.Clean(filepath.Join(botDir, "a")):
				return stubBotImportFileInfo{name: "a", mode: os.ModeDir | 0o755}, nil
			case filepath.Clean(nestedDir):
				return stubBotImportFileInfo{name: "b", mode: os.ModeDir | os.ModeIrregular | 0o755}, nil
			default:
				return nil, os.ErrNotExist
			}
		}

		err := classifyFailedSymlinkReadUsing(botDir, botDir, nestedSoul, cause, simLstat)
		if !errors.Is(err, ErrSymlinkEscapeBlocked) {
			t.Fatalf("classifyFailedSymlinkReadUsing(nested ancestor junction) = %v, want ErrSymlinkEscapeBlocked", err)
		}
	})

	t.Run("plain_ancestor_dir_and_regular_leaf_returns_sanitized_cause", func(t *testing.T) {
		simLstat := func(p string) (os.FileInfo, error) {
			switch filepath.Clean(p) {
			case filepath.Clean(targetSoul):
				return stubBotImportFileInfo{name: "SOUL.md", mode: 0o600}, nil
			case filepath.Clean(junctionDir):
				return stubBotImportFileInfo{name: "skills", mode: os.ModeDir | 0o755}, nil
			default:
				return nil, os.ErrNotExist
			}
		}

		err := classifyFailedSymlinkReadUsing(botDir, botDir, targetSoul, cause, simLstat)
		if errors.Is(err, ErrSymlinkEscapeBlocked) {
			t.Fatalf("classifyFailedSymlinkReadUsing(plain dir) = %v, should not falsely classify as ErrSymlinkEscapeBlocked", err)
		}
		if !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("classifyFailedSymlinkReadUsing(plain dir) = %v, want wrapped os.ErrNotExist", err)
		}
	})
}

func TestHardeningLingerX_R8WindowsReservedDeviceNamesComplete(t *testing.T) {
	t.Parallel()

	mustBlock := []string{
		"conin$",
		"CONIN$",
		"conin$.txt",
		"CONIN$.md",
		"conin$ .md",
		"conin$.",
		"conout$",
		"CONOUT$",
		"conout$.txt",
		"CONOUT$ .log",
		"conout$..",
		"com0",
		"COM0",
		"com0.txt",
		"COM0 .md",
		"com0.",
		"lpt0",
		"LPT0",
		"lpt0.bin",
		"LPT0 .txt",
		"lpt0..",
		"skills/conin$.md",
		"memory/CONOUT$.txt",
		"skills/com0.md",
		"memory/lpt0 .md",
		"conin$/SOUL.md",
		"lpt0./SOUL.md",
		"com\u00b9.md",
		"lpt\u00b3.txt",
	}

	for _, name := range mustBlock {
		t.Run("block/"+name, func(t *testing.T) {
			if !IsSensitivePath(name) {
				t.Errorf("IsSensitivePath(%q) = false, want true", name)
			}
		})
	}

	mustBlockSingle := []string{"conin$", "CONIN$.txt", "conout$", "conout$ .md", "com0", "COM0.log", "lpt0", "LPT0."}
	for _, seg := range mustBlockSingle {
		if !isWindowsReservedDeviceName(seg) {
			t.Errorf("isWindowsReservedDeviceName(%q) = false, want true", seg)
		}
	}

	mustAllow := []string{
		"conin.md",
		"conout.md",
		"com10.md",
		"lpt10.md",
		"skills/SOUL.md",
	}
	for _, name := range mustAllow {
		if isWindowsReservedDeviceName(name) {
			t.Errorf("isWindowsReservedDeviceName(%q) = true, want false", name)
		}
		if IsSensitivePath(name) {
			t.Errorf("IsSensitivePath(%q) = true, want false", name)
		}
	}
}
