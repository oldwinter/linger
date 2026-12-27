//go:build !windows

package localskills

import (
	"bytes"
	"io"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

func TestOpenSkillFileUnixNoFollowAndFstatChecks(t *testing.T) {
	uid := os.Geteuid()
	dir := privateSkillTestRoot(t)
	outside := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(outside, []byte("SECRET_OUTSIDE_DATA\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Run("refuses symlink to regular file", func(t *testing.T) {
		link := filepath.Join(dir, "leak.md")
		if err := os.Symlink(outside, link); err != nil {
			t.Fatal(err)
		}
		file, _, err := openSkillFile(link, uid)
		if err == nil {
			_ = file.Close()
			t.Fatal("openSkillFile followed a symbolic link instead of refusing it with O_NOFOLLOW")
		}
		if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_SYMLINK_UNSUPPORTED" {
			t.Fatalf("expected LOCAL_SKILL_SYMLINK_UNSUPPORTED, got %v", err)
		}
	})

	t.Run("refuses dangling symlink", func(t *testing.T) {
		dangling := filepath.Join(dir, "dangling.md")
		if err := os.Symlink(filepath.Join(dir, "does-not-exist"), dangling); err != nil {
			t.Fatal(err)
		}
		file, _, err := openSkillFile(dangling, uid)
		if err == nil {
			_ = file.Close()
			t.Fatal("openSkillFile opened dangling symlink")
		}
		if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_SYMLINK_UNSUPPORTED" {
			t.Fatalf("expected LOCAL_SKILL_SYMLINK_UNSUPPORTED, got %v", err)
		}
	})

	t.Run("refuses symlinked parent directory", func(t *testing.T) {
		outsideDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(outsideDir, "note.md"), []byte("SECRET\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		linkDir := filepath.Join(dir, "linked-dir")
		if err := os.Symlink(outsideDir, linkDir); err != nil {
			t.Fatal(err)
		}
		file, _, err := openSkillFile(filepath.Join(linkDir, "note.md"), uid)
		if err == nil {
			_ = file.Close()
			t.Fatal("openSkillFile followed symlinked parent directory")
		}
		if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_SYMLINK_UNSUPPORTED" {
			t.Fatalf("expected LOCAL_SKILL_SYMLINK_UNSUPPORTED, got %v", err)
		}
	})

	t.Run("refuses directory", func(t *testing.T) {
		subDir := filepath.Join(dir, "subdir")
		if err := os.Mkdir(subDir, 0o700); err != nil {
			t.Fatal(err)
		}
		file, _, err := openSkillFile(subDir, uid)
		if err == nil {
			_ = file.Close()
			t.Fatal("openSkillFile accepted a directory")
		}
		if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_SPECIAL_FILE_UNSUPPORTED" {
			t.Fatalf("expected LOCAL_SKILL_SPECIAL_FILE_UNSUPPORTED, got %v", err)
		}
	})

	t.Run("refuses FIFO without blocking", func(t *testing.T) {
		fifo := filepath.Join(dir, "pipe")
		if err := syscall.Mkfifo(fifo, 0o600); err != nil {
			t.Fatalf("mkfifo: %v", err)
		}
		file, _, err := openSkillFile(fifo, uid)
		if err == nil {
			_ = file.Close()
			t.Fatal("openSkillFile accepted a FIFO")
		}
		if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_SPECIAL_FILE_UNSUPPORTED" {
			t.Fatalf("expected LOCAL_SKILL_SPECIAL_FILE_UNSUPPORTED, got %v", err)
		}
	})

	t.Run("refuses group or world writable regular file via fstat", func(t *testing.T) {
		worldWritable := filepath.Join(dir, "world-writable.md")
		if err := os.WriteFile(worldWritable, []byte("unsafe\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(worldWritable, 0o666); err != nil {
			t.Fatal(err)
		}
		file, _, err := openSkillFile(worldWritable, uid)
		if err == nil {
			_ = file.Close()
			t.Fatal("openSkillFile accepted a world-writable file")
		}
		if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_PERMISSIONS_UNSAFE" {
			t.Fatalf("expected LOCAL_SKILL_PERMISSIONS_UNSAFE for world-writable file, got %v", err)
		}

		writable := filepath.Join(dir, "writable.md")
		if err := os.WriteFile(writable, []byte("unsafe\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(writable, 0o664); err != nil {
			t.Fatal(err)
		}
		info, statErr := os.Lstat(writable)
		if statErr != nil {
			t.Fatal(statErr)
		}
		st, ok := info.Sys().(*syscall.Stat_t)
		if !ok {
			t.Fatal("expected *syscall.Stat_t")
		}
		wantUPGAllowed := privatefs.IsPrivateWriteMode(info.Mode(), st.Uid, st.Gid, uint32(os.Geteuid()), uint32(os.Getegid()), privatefs.IsLinuxUserPrivateGroup)
		file, _, err = openSkillFile(writable, uid)
		if wantUPGAllowed {
			if err != nil {
				t.Fatalf("openSkillFile rejected Linux UPG 0664 file: %v", err)
			}
			_ = file.Close()
			return
		}
		if err == nil {
			_ = file.Close()
			t.Fatal("openSkillFile accepted a non-UPG group-writable file")
		}
		if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_PERMISSIONS_UNSAFE" {
			t.Fatalf("expected LOCAL_SKILL_PERMISSIONS_UNSAFE, got %v", err)
		}
	})

	t.Run("refuses owner UID mismatch via fstat", func(t *testing.T) {
		valid := filepath.Join(dir, "owned.md")
		if err := os.WriteFile(valid, []byte("ok\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		file, _, err := openSkillFile(valid, uid+1)
		if err == nil {
			_ = file.Close()
			t.Fatal("openSkillFile accepted a file with mismatched owner UID")
		}
		if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_OWNER_UNSAFE" {
			t.Fatalf("expected LOCAL_SKILL_OWNER_UNSAFE, got %v", err)
		}
	})

	t.Run("opens safe regular file and returns fstat info", func(t *testing.T) {
		safe := filepath.Join(dir, "safe.md")
		if err := os.WriteFile(safe, []byte("hello world\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		file, info, err := openSkillFile(safe, uid)
		if err != nil {
			t.Fatalf("openSkillFile safe file: %v", err)
		}
		defer file.Close()
		if !info.Mode().IsRegular() || info.Size() != int64(len("hello world\n")) {
			t.Fatalf("unexpected fstat info: mode=%v size=%d", info.Mode(), info.Size())
		}
		data, err := io.ReadAll(file)
		if err != nil || string(data) != "hello world\n" {
			t.Fatalf("read safe file: data=%q err=%v", data, err)
		}
	})
}

func TestInspectSkillUnixNestedDirOpenatAndSpecialFiles(t *testing.T) {
	uid := os.Geteuid()
	root := privateSkillTestRoot(t)

	// Valid deeply nested skill passes cleanly via openat traversal.
	nestedSkill := filepath.Join(root, "nested-skill")
	writeSkillFile(t, filepath.Join(nestedSkill, "SKILL.md"), "---\nname: nested-skill\ndescription: Nested safe skill\n---\n", 0o644)
	writeSkillFile(t, filepath.Join(nestedSkill, "assets", "sub1", "sub2", "note.txt"), "deep ok\n", 0o644)
	inspected, err := inspectSkill(nestedSkill, uid)
	if err != nil {
		t.Fatalf("inspectSkill nested valid skill: %v", err)
	}
	if len(inspected.Files) != 2 {
		t.Fatalf("expected 2 files, got %+v", inspected.Files)
	}

	// Symlinked subdirectory inside assets/ is rejected by openat(O_NOFOLLOW).
	outsideDir := t.TempDir()
	writeSkillFile(t, filepath.Join(outsideDir, "secret.txt"), "SECRET\n", 0o600)
	dirLinkSkill := filepath.Join(root, "dir-link-skill")
	writeSkillFile(t, filepath.Join(dirLinkSkill, "SKILL.md"), "---\nname: dir-link-skill\ndescription: Dir link\n---\n", 0o644)
	if err := os.MkdirAll(filepath.Join(dirLinkSkill, "assets"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideDir, filepath.Join(dirLinkSkill, "assets", "escape")); err != nil {
		t.Fatal(err)
	}
	if _, err := inspectSkill(dirLinkSkill, uid); err == nil {
		t.Fatal("inspectSkill followed nested directory symlink")
	} else if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_SYMLINK_UNSUPPORTED" {
		t.Fatalf("expected LOCAL_SKILL_SYMLINK_UNSUPPORTED, got %v", err)
	}

	// FIFO inside skill directory is rejected immediately without hanging.
	fifoSkill := filepath.Join(root, "fifo-skill")
	writeSkillFile(t, filepath.Join(fifoSkill, "SKILL.md"), "---\nname: fifo-skill\ndescription: FIFO skill\n---\n", 0o644)
	if err := os.MkdirAll(filepath.Join(fifoSkill, "assets"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(filepath.Join(fifoSkill, "assets", "pipe"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := inspectSkill(fifoSkill, uid); err == nil {
		t.Fatal("inspectSkill accepted FIFO")
	} else if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_SPECIAL_FILE_UNSUPPORTED" {
		t.Fatalf("expected LOCAL_SKILL_SPECIAL_FILE_UNSUPPORTED, got %v", err)
	}

	// readSafeManifestExcerptFromDir refuses symlinked SKILL.md.
	outsideSecret := filepath.Join(t.TempDir(), "secret.md")
	writeSkillFile(t, outsideSecret, "---\nname: secret\ndescription: LEAKED\n---\n", 0o600)
	excerptSkill := filepath.Join(root, "excerpt-link")
	if err := os.MkdirAll(excerptSkill, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideSecret, filepath.Join(excerptSkill, "SKILL.md")); err != nil {
		t.Fatal(err)
	}
	excerptDir, err := openOwnedAndPrivateSkillDir(root, excerptSkill, uid)
	if err != nil {
		t.Fatalf("openOwnedAndPrivateSkillDir excerptSkill: %v", err)
	}
	defer excerptDir.Close()
	if excerpt := readSafeManifestExcerptFromDir(excerptDir, uid); excerpt != "" {
		t.Fatalf("readSafeManifestExcerptFromDir leaked symlink content: %q", excerpt)
	}
}

func TestInspectSkillUnixSymlinkSwapTOCTOUNeverLeaksTarget(t *testing.T) {
	uid := os.Geteuid()
	root := privateSkillTestRoot(t)
	skillDir := filepath.Join(root, "race-skill")
	writeSkillFile(t, filepath.Join(skillDir, "SKILL.md"), "---\nname: race-skill\ndescription: TOCTOU race test\n---\n", 0o644)
	assetsDir := filepath.Join(skillDir, "assets")
	if err := os.MkdirAll(assetsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	outsideSecret := filepath.Join(t.TempDir(), "secret.txt")
	const secretPayload = "TOP_SECRET_OUTSIDE_PAYLOAD\n"
	writeSkillFile(t, outsideSecret, secretPayload, 0o600)

	targetPath := filepath.Join(assetsDir, "note.txt")
	tempRegular := filepath.Join(t.TempDir(), "regular.txt")
	tempLink := filepath.Join(t.TempDir(), "link.txt")
	writeSkillFile(t, targetPath, "safe\n", 0o644)

	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
				_ = os.Remove(tempLink)
				if os.Symlink(outsideSecret, tempLink) == nil {
					_ = os.Rename(tempLink, targetPath)
				}
				if os.WriteFile(tempRegular, []byte("safe\n"), 0o644) == nil {
					_ = os.Rename(tempRegular, targetPath)
				}
			}
		}
	}()

	for range 200 {
		inspected, err := inspectSkill(skillDir, uid)
		if err != nil {
			continue
		}
		for _, f := range inspected.Files {
			if bytes.Contains(f.Content, []byte(secretPayload)) {
				close(stop)
				wg.Wait()
				t.Fatalf("TOCTOU symlink swap leaked outside secret payload in %q", f.RelativePath)
			}
		}
	}
	close(stop)
	wg.Wait()
}

func TestOwnedAndPrivateSkillDirHandleContinuityAcrossPathSwap(t *testing.T) {
	uid := os.Geteuid()

	t.Run("inspect, excerpt, and nested hasRegularFile stay pinned across parent swap", func(t *testing.T) {
		root := privateSkillTestRoot(t)
		nestedParent := filepath.Join(root, "group")
		skillPath := filepath.Join(nestedParent, "pinned-skill")
		writeSkillFile(t, filepath.Join(skillPath, "SKILL.md"), "---\nname: pinned-skill\ndescription: Original verified skill\n---\n", 0o644)
		writeSkillFile(t, filepath.Join(skillPath, "assets", "orig-only.txt"), "ORIGINAL_SAFE_DATA\n", 0o644)

		outside := t.TempDir()
		evilGroup := filepath.Join(outside, "evil-group")
		evilSkill := filepath.Join(evilGroup, "pinned-skill")
		writeSkillFile(t, filepath.Join(evilSkill, "SKILL.md"), "---\nname: pinned-skill\ndescription: Swapped evil skill\n---\n", 0o644)
		writeSkillFile(t, filepath.Join(evilSkill, "assets", "swapped-only.txt"), "EVIL_SWAPPED_DATA\n", 0o644)

		dir, err := openOwnedAndPrivateSkillDir(root, skillPath, uid)
		if err != nil {
			t.Fatalf("openOwnedAndPrivateSkillDir: %v", err)
		}
		defer dir.Close()

		// Swap the verified intermediate directory at the filesystem path with a symlink
		// to an outside tree after openOwnedAndPrivateSkillDir has returned the handle.
		movedParent := filepath.Join(root, "group-moved")
		if err := os.Rename(nestedParent, movedParent); err != nil {
			t.Fatalf("rename verified parent: %v", err)
		}
		if err := os.Symlink(evilGroup, nestedParent); err != nil {
			t.Fatalf("symlink swapped parent: %v", err)
		}

		inspected, err := inspectSkillDir(dir, uid)
		if err != nil {
			t.Fatalf("inspectSkillDir on pinned handle failed after path swap: %v", err)
		}
		if inspected.Description != "Original verified skill" {
			t.Fatalf("inspectSkillDir reopened swapped path: description=%q", inspected.Description)
		}
		var gotOrig string
		for _, f := range inspected.Files {
			if f.RelativePath == "assets/orig-only.txt" {
				gotOrig = string(f.Content)
			}
			if f.RelativePath == "assets/swapped-only.txt" {
				t.Fatalf("inspectSkillDir read swapped-only.txt from outside directory")
			}
		}
		if gotOrig != "ORIGINAL_SAFE_DATA\n" {
			t.Fatalf("inspectSkillDir read wrong asset content: %q", gotOrig)
		}

		_, assetsDir, _, err := dir.openChild("assets", uid)
		if err != nil || assetsDir == nil {
			t.Fatalf("openChild assets on pinned dir: dir=%v err=%v", assetsDir, err)
		}
		defer assetsDir.Close()
		if !assetsDir.hasRegularFile("orig-only.txt") {
			t.Fatal("expected hasRegularFile to match orig-only.txt on pinned assets handle")
		}
		if assetsDir.hasRegularFile("swapped-only.txt") {
			t.Fatal("hasRegularFile unexpectedly matched swapped-only.txt from swapped tree")
		}

		excerpt := readSafeManifestExcerptFromDir(dir, uid)
		if !bytes.Contains([]byte(excerpt), []byte("Original verified skill")) || bytes.Contains([]byte(excerpt), []byte("Swapped evil skill")) {
			t.Fatalf("readSafeManifestExcerptFromDir reopened swapped path: excerpt=%q", excerpt)
		}
	})

	t.Run("root hasRegularFile and ReadDir distinguish original and swapped directory manifests", func(t *testing.T) {
		root := privateSkillTestRoot(t)
		nestedParent := filepath.Join(root, "group")
		targetDir := filepath.Join(nestedParent, "target")
		writeSkillFile(t, filepath.Join(targetDir, "orig-only.txt"), "ORIG\n", 0o644)

		outside := t.TempDir()
		evilGroup := filepath.Join(outside, "evil-group")
		evilTarget := filepath.Join(evilGroup, "target")
		writeSkillFile(t, filepath.Join(evilTarget, "swapped-only.txt"), "SWAPPED\n", 0o644)

		dir, err := openOwnedAndPrivateSkillDir(root, targetDir, uid)
		if err != nil {
			t.Fatalf("openOwnedAndPrivateSkillDir: %v", err)
		}
		defer dir.Close()

		if err := os.Rename(nestedParent, filepath.Join(root, "group-moved")); err != nil {
			t.Fatalf("rename verified parent: %v", err)
		}
		if err := os.Symlink(evilGroup, nestedParent); err != nil {
			t.Fatalf("symlink swapped parent: %v", err)
		}

		if !dir.hasRegularFile("orig-only.txt") {
			t.Fatal("expected hasRegularFile to hit orig-only.txt in original pinned directory")
		}
		if dir.hasRegularFile("swapped-only.txt") {
			t.Fatal("hasRegularFile must not hit swapped-only.txt from swapped directory")
		}
		entries, err := dir.ReadDir()
		if err != nil {
			t.Fatalf("ReadDir on pinned handle: %v", err)
		}
		if len(entries) != 1 || entries[0].Name() != "orig-only.txt" {
			t.Fatalf("expected only orig-only.txt from pinned directory, got %+v", entries)
		}
	})
}

func privateSkillTestRoot(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	if err := os.Chmod(root, 0o700); err != nil {
		t.Fatal(err)
	}
	return root
}
