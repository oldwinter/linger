//go:build windows

package localskills

import (
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

func writePrivateWindowsFile(t *testing.T, target, content string) {
	t.Helper()
	if err := privatefs.WriteFile(target, []byte(content), true); err != nil {
		t.Fatalf("write private file %s: %v", target, err)
	}
}

func TestWindowsSkillDirPinsHandleAndBlocksRenameWhileOpen(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "skills")
	groupDir := filepath.Join(root, "group")
	skillPath := filepath.Join(groupDir, "pinned-skill")

	writePrivateWindowsFile(t, filepath.Join(skillPath, "SKILL.md"), "---\nname: pinned-skill\ndescription: Original Windows skill\n---\n")
	writePrivateWindowsFile(t, filepath.Join(skillPath, "orig-only.txt"), "ORIG_ROOT_CONTENT\n")
	writePrivateWindowsFile(t, filepath.Join(skillPath, "assets", "orig-asset.txt"), "ORIG_ASSET_CONTENT\n")

	otherPath := filepath.Join(base, "other-skill")
	writePrivateWindowsFile(t, filepath.Join(otherPath, "SKILL.md"), "---\nname: pinned-skill\ndescription: Swapped Windows skill\n---\n")
	writePrivateWindowsFile(t, filepath.Join(otherPath, "swapped-only.txt"), "SWAPPED_ROOT_CONTENT\n")

	dir, err := openOwnedAndPrivateSkillDir(root, skillPath, -1)
	if err != nil {
		t.Fatalf("openOwnedAndPrivateSkillDir: %v", err)
	}

	// While dir holds its handle without FILE_SHARE_DELETE, neither the verified
	// directory nor its parent may be renamed/replaced in place.
	if err := os.Rename(skillPath, filepath.Join(groupDir, "pinned-skill-moved")); err == nil {
		_ = dir.Close()
		t.Fatal("expected Windows directory handle without FILE_SHARE_DELETE to block renaming skill directory")
	}
	if err := os.Rename(groupDir, filepath.Join(root, "group-moved")); err == nil {
		_ = dir.Close()
		t.Fatal("expected Windows directory handle without FILE_SHARE_DELETE to block renaming ancestor directory")
	}

	if !dir.hasRegularFile("orig-only.txt") {
		_ = dir.Close()
		t.Fatal("expected hasRegularFile to match orig-only.txt on pinned handle")
	}
	if dir.hasRegularFile("swapped-only.txt") {
		_ = dir.Close()
		t.Fatal("hasRegularFile unexpectedly matched swapped-only.txt")
	}
	if dir.hasRegularFile("assets") {
		_ = dir.Close()
		t.Fatal("hasRegularFile must return false for a subdirectory")
	}

	entries, err := dir.ReadDir()
	if err != nil {
		_ = dir.Close()
		t.Fatalf("ReadDir: %v", err)
	}
	foundOrig := false
	for _, entry := range entries {
		if entry.Name() == "orig-only.txt" {
			foundOrig = true
		}
		if entry.Name() == "swapped-only.txt" {
			_ = dir.Close()
			t.Fatal("ReadDir returned entry from swapped directory")
		}
	}
	if !foundOrig {
		_ = dir.Close()
		t.Fatalf("ReadDir missed orig-only.txt: %+v", entries)
	}

	f, info, err := dir.openChildFile("orig-only.txt", -1)
	if err != nil {
		_ = dir.Close()
		t.Fatalf("openChildFile orig-only.txt: %v", err)
	}
	data, readErr := io.ReadAll(f)
	closeErr := f.Close()
	if readErr != nil || closeErr != nil || !info.Mode().IsRegular() || string(data) != "ORIG_ROOT_CONTENT\n" {
		_ = dir.Close()
		t.Fatalf("unexpected orig-only.txt read: data=%q mode=%v readErr=%v closeErr=%v", data, info.Mode(), readErr, closeErr)
	}
	if missing, _, err := dir.openChildFile("swapped-only.txt", -1); err == nil {
		_ = missing.Close()
		_ = dir.Close()
		t.Fatal("openChildFile unexpectedly opened swapped-only.txt")
	} else if !errors.Is(err, os.ErrNotExist) {
		_ = dir.Close()
		t.Fatalf("expected os.ErrNotExist for swapped-only.txt, got %v", err)
	}

	// Nested subdirectory handle is also pinned relative to dir and blocks rename while open.
	_, assetsDir, _, err := dir.openChild("assets", -1)
	if err != nil || assetsDir == nil {
		_ = dir.Close()
		t.Fatalf("openChild assets: dir=%v err=%v", assetsDir, err)
	}
	if err := os.Rename(filepath.Join(skillPath, "assets"), filepath.Join(skillPath, "assets-moved")); err == nil {
		_ = assetsDir.Close()
		_ = dir.Close()
		t.Fatal("expected nested Windows directory handle to block renaming assets/")
	}
	assetFile, _, err := assetsDir.openChildFile("orig-asset.txt", -1)
	if err != nil {
		_ = assetsDir.Close()
		_ = dir.Close()
		t.Fatalf("openChildFile orig-asset.txt: %v", err)
	}
	assetData, assetReadErr := io.ReadAll(assetFile)
	assetCloseErr := assetFile.Close()
	if err := assetsDir.Close(); err != nil {
		_ = dir.Close()
		t.Fatalf("close assetsDir: %v", err)
	}
	if assetReadErr != nil || assetCloseErr != nil || string(assetData) != "ORIG_ASSET_CONTENT\n" {
		_ = dir.Close()
		t.Fatalf("unexpected orig-asset.txt read: data=%q readErr=%v closeErr=%v", assetData, assetReadErr, assetCloseErr)
	}

	excerpt := readSafeManifestExcerptFromDir(dir, -1)
	if !bytes.Contains([]byte(excerpt), []byte("Original Windows skill")) || bytes.Contains([]byte(excerpt), []byte("Swapped Windows skill")) {
		_ = dir.Close()
		t.Fatalf("unexpected manifest excerpt: %q", excerpt)
	}

	if err := dir.Close(); err != nil {
		t.Fatalf("close dir: %v", err)
	}

	// Closing dir must release every handle so temp directory removal succeeds cleanly.
	if err := os.RemoveAll(root); err != nil {
		t.Fatalf("RemoveAll after Close failed (leaked Windows handle): %v", err)
	}
}

func TestWindowsSkillDirInspectScriptsAndRejectsJunctionWithCleanCleanup(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "skills")

	// 1. Valid skill with top-level mixed-case Scripts/ and nested assets/ inspects cleanly and releases all handles.
	validSkill := filepath.Join(root, "valid-win-skill")
	writePrivateWindowsFile(t, filepath.Join(validSkill, "SKILL.md"), "---\nname: valid-win-skill\ndescription: Valid Windows skill\n---\n")
	writePrivateWindowsFile(t, filepath.Join(validSkill, "Scripts", "helper.txt"), "echo ok\n")
	writePrivateWindowsFile(t, filepath.Join(validSkill, "assets", "sub", "note.txt"), "deep note\n")

	dir, err := openOwnedAndPrivateSkillDir(root, validSkill, -1)
	if err != nil {
		t.Fatalf("openOwnedAndPrivateSkillDir validSkill: %v", err)
	}
	inspected, inspectErr := inspectSkillDir(dir, -1)
	closeErr := dir.Close()
	if inspectErr != nil || closeErr != nil {
		t.Fatalf("inspectSkillDir validSkill: inspectErr=%v closeErr=%v", inspectErr, closeErr)
	}
	if len(inspected.Files) != 3 || len(inspected.RiskFlags) != 1 || inspected.RiskFlags[0] != "contains_scripts" {
		t.Fatalf("unexpected inspected validSkill: files=%d flags=%v", len(inspected.Files), inspected.RiskFlags)
	}

	// 2. Directory junction inside a skill directory is rejected as LOCAL_SKILL_SYMLINK_UNSUPPORTED
	// and all handles are released so RemoveAll succeeds cleanly.
	outsideDir := filepath.Join(base, "outside-secret")
	writePrivateWindowsFile(t, filepath.Join(outsideDir, "secret.txt"), "SECRET\n")
	junctionSkill := filepath.Join(root, "junction-skill")
	writePrivateWindowsFile(t, filepath.Join(junctionSkill, "SKILL.md"), "---\nname: junction-skill\ndescription: Junction skill\n---\n")
	if err := privatefs.EnsureDir(filepath.Join(junctionSkill, "assets")); err != nil {
		t.Fatal(err)
	}
	junctionPath := filepath.Join(junctionSkill, "assets", "escape")
	if err := createTestDirectoryLink(outsideDir, junctionPath); err != nil {
		t.Fatalf("create directory junction: %v", err)
	}

	jDir, err := openOwnedAndPrivateSkillDir(root, junctionSkill, -1)
	if err != nil {
		t.Fatalf("openOwnedAndPrivateSkillDir junctionSkill: %v", err)
	}
	_, jErr := inspectSkillDir(jDir, -1)
	jCloseErr := jDir.Close()
	if jCloseErr != nil {
		t.Fatalf("close jDir: %v", jCloseErr)
	}
	if typed := asCatalogError(jErr); typed == nil || typed.Code != "LOCAL_SKILL_SYMLINK_UNSUPPORTED" {
		t.Fatalf("expected LOCAL_SKILL_SYMLINK_UNSUPPORTED for inner junction, got %v", jErr)
	}

	// Also verify openSkillFile rejects a junctioned parent directory and opens a safe file cleanly.
	if f, _, err := openSkillFile(filepath.Join(junctionPath, "secret.txt"), -1); err == nil {
		_ = f.Close()
		t.Fatal("openSkillFile followed a directory junction")
	} else if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_SYMLINK_UNSUPPORTED" {
		t.Fatalf("expected LOCAL_SKILL_SYMLINK_UNSUPPORTED from openSkillFile on junction, got %v", err)
	}
	safeFile, safeInfo, err := openSkillFile(filepath.Join(validSkill, "assets", "sub", "note.txt"), -1)
	if err != nil {
		t.Fatalf("openSkillFile safe file: %v", err)
	}
	safeBytes, err := io.ReadAll(safeFile)
	if closeErr := safeFile.Close(); err != nil || closeErr != nil || !safeInfo.Mode().IsRegular() || string(safeBytes) != "deep note\n" {
		t.Fatalf("openSkillFile safe read: data=%q err=%v closeErr=%v", safeBytes, err, closeErr)
	}

	if err := os.Remove(junctionPath); err != nil {
		t.Fatalf("remove junction: %v", err)
	}
	if err := os.RemoveAll(root); err != nil {
		t.Fatalf("RemoveAll after inspection failed (leaked Windows handle): %v", err)
	}
}
