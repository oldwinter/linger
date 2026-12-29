//go:build windows

package localskills

import (
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/sys/windows"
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

func TestWindowsPinWindowsAncestorsBlocksRenameAndRemoveUntilRelease(t *testing.T) {
	t.Run("empty_ancestor_blocks_rename_and_remove", func(t *testing.T) {
		base := t.TempDir()
		outerDir := filepath.Join(base, "outer")
		ancDir := filepath.Join(outerDir, "anc")
		if err := privatefs.EnsureDir(ancDir); err != nil {
			t.Fatalf("EnsureDir(%s): %v", ancDir, err)
		}
		leafPath := filepath.Join(ancDir, "leaf")
		movedAnc := filepath.Join(outerDir, "anc-moved")
		movedOuter := filepath.Join(base, "outer-moved")

		closeParents, err := pinWindowsAncestors(leafPath)
		if err != nil {
			t.Fatalf("pinWindowsAncestors(%s): %v", leafPath, err)
		}
		defer closeParents()

		if err := os.Rename(ancDir, movedAnc); err == nil {
			t.Fatal("expected os.Rename of pinned ancestor directory to fail")
		} else if !errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
			t.Fatalf("os.Rename(%s) err = %v, want ERROR_SHARING_VIOLATION", ancDir, err)
		}
		if err := os.Rename(outerDir, movedOuter); err == nil {
			t.Fatal("expected os.Rename of pinned grandparent directory to fail")
		} else if !errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
			t.Fatalf("os.Rename(%s) err = %v, want ERROR_SHARING_VIOLATION", outerDir, err)
		}
		if err := os.Remove(ancDir); err == nil {
			t.Fatal("expected os.Remove of pinned empty ancestor directory to fail")
		} else if !errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
			t.Fatalf("os.Remove(%s) err = %v, want ERROR_SHARING_VIOLATION", ancDir, err)
		}

		closeParents()
		closeParents()

		if err := os.Rename(ancDir, movedAnc); err != nil {
			t.Fatalf("os.Rename(%s -> %s) after closeParents failed (leaked handle): %v", ancDir, movedAnc, err)
		}
		if err := os.Remove(movedAnc); err != nil {
			t.Fatalf("os.Remove(%s) after closeParents failed: %v", movedAnc, err)
		}
		if err := os.Rename(outerDir, movedOuter); err != nil {
			t.Fatalf("os.Rename(%s -> %s) after closeParents failed (leaked grandparent handle): %v", outerDir, movedOuter, err)
		}
	})

	t.Run("populated_ancestor_blocks_rename_until_release", func(t *testing.T) {
		base := t.TempDir()
		ancDir := filepath.Join(base, "anc")
		leafDir := filepath.Join(ancDir, "leaf")
		writePrivateWindowsFile(t, filepath.Join(leafDir, "SKILL.md"), "---\nname: leaf\ndescription: Pinned leaf\n---\n")
		movedAnc := filepath.Join(base, "anc-moved")

		closeParents, err := pinWindowsAncestors(leafDir)
		if err != nil {
			t.Fatalf("pinWindowsAncestors(%s): %v", leafDir, err)
		}
		defer closeParents()

		if err := os.Rename(ancDir, movedAnc); err == nil {
			t.Fatal("expected os.Rename of pinned populated ancestor directory to fail")
		} else if !errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
			t.Fatalf("os.Rename(%s) err = %v, want ERROR_SHARING_VIOLATION", ancDir, err)
		}

		closeParents()

		if err := os.Rename(ancDir, movedAnc); err != nil {
			t.Fatalf("os.Rename(%s -> %s) after closeParents failed (leaked handle): %v", ancDir, movedAnc, err)
		}
	})
}

func TestWindowsPinWindowsAncestorsRejectsReparsePointAncestor(t *testing.T) {
	base := t.TempDir()
	realTarget := filepath.Join(base, "real-target")
	if err := privatefs.EnsureDir(realTarget); err != nil {
		t.Fatalf("EnsureDir(%s): %v", realTarget, err)
	}
	holderDir := filepath.Join(base, "holder")
	if err := privatefs.EnsureDir(holderDir); err != nil {
		t.Fatalf("EnsureDir(%s): %v", holderDir, err)
	}
	junctionAnc := filepath.Join(holderDir, "junction-anc")
	if err := createTestDirectoryLink(realTarget, junctionAnc); err != nil {
		t.Fatalf("createTestDirectoryLink(%s -> %s): %v", junctionAnc, realTarget, err)
	}

	for _, target := range []string{
		filepath.Join(junctionAnc, "leaf"),
		filepath.Join(junctionAnc, "nested", "leaf"),
	} {
		closeParents, err := pinWindowsAncestors(target)
		if err == nil {
			closeParents()
			t.Fatalf("pinWindowsAncestors(%s) accepted junction ancestor", target)
		}
		if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_SYMLINK_UNSUPPORTED" {
			t.Fatalf("pinWindowsAncestors(%s) err = %v, want LOCAL_SKILL_SYMLINK_UNSUPPORTED", target, err)
		}
	}

	if err := os.Remove(junctionAnc); err != nil {
		t.Fatalf("remove junction after rejection (leaked handle): %v", err)
	}
	movedHolder := filepath.Join(base, "holder-moved")
	if err := os.Rename(holderDir, movedHolder); err != nil {
		t.Fatalf("rename holderDir after rejection (leaked ancestor handle): %v", err)
	}
}

func TestWindowsOpenPinnedAncestorAccessMaskFallback(t *testing.T) {
	origCreate := createPinnedAncestorFile
	t.Cleanup(func() { createPinnedAncestorFile = origCreate })

	namePtr, err := windows.UTF16PtrFromString(`C:\linger-localskills-pin-test`)
	if err != nil {
		t.Fatal(err)
	}

	type createCall struct {
		access      uint32
		shareMode   uint32
		disposition uint32
		flags       uint32
	}
	type stepResult struct {
		handle windows.Handle
		err    error
	}

	cases := []struct {
		name         string
		results      []stepResult
		wantAccesses []uint32
		wantHandle   windows.Handle
		wantErr      error
	}{
		{
			name:         "primary_list_directory_succeeds",
			results:      []stepResult{{windows.Handle(0x101), nil}},
			wantAccesses: []uint32{windows.FILE_LIST_DIRECTORY | windows.FILE_READ_ATTRIBUTES},
			wantHandle:   windows.Handle(0x101),
		},
		{
			name: "fallback_to_traverse_on_access_denied",
			results: []stepResult{
				{windows.InvalidHandle, windows.ERROR_ACCESS_DENIED},
				{windows.Handle(0x202), nil},
			},
			wantAccesses: []uint32{
				windows.FILE_LIST_DIRECTORY | windows.FILE_READ_ATTRIBUTES,
				windows.FILE_TRAVERSE | windows.FILE_READ_ATTRIBUTES,
			},
			wantHandle: windows.Handle(0x202),
		},
		{
			name: "fail_closed_never_falls_back_to_read_attributes_only",
			results: []stepResult{
				{windows.InvalidHandle, windows.ERROR_ACCESS_DENIED},
				{windows.InvalidHandle, windows.ERROR_ACCESS_DENIED},
			},
			wantAccesses: []uint32{
				windows.FILE_LIST_DIRECTORY | windows.FILE_READ_ATTRIBUTES,
				windows.FILE_TRAVERSE | windows.FILE_READ_ATTRIBUTES,
			},
			wantHandle: windows.InvalidHandle,
			wantErr:    windows.ERROR_ACCESS_DENIED,
		},
		{
			name:         "no_fallback_on_sharing_violation",
			results:      []stepResult{{windows.InvalidHandle, windows.ERROR_SHARING_VIOLATION}},
			wantAccesses: []uint32{windows.FILE_LIST_DIRECTORY | windows.FILE_READ_ATTRIBUTES},
			wantHandle:   windows.InvalidHandle,
			wantErr:      windows.ERROR_SHARING_VIOLATION,
		},
		{
			name:         "no_fallback_on_file_not_found",
			results:      []stepResult{{windows.InvalidHandle, windows.ERROR_FILE_NOT_FOUND}},
			wantAccesses: []uint32{windows.FILE_LIST_DIRECTORY | windows.FILE_READ_ATTRIBUTES},
			wantHandle:   windows.InvalidHandle,
			wantErr:      windows.ERROR_FILE_NOT_FOUND,
		},
		{
			name:         "no_fallback_on_path_not_found",
			results:      []stepResult{{windows.InvalidHandle, windows.ERROR_PATH_NOT_FOUND}},
			wantAccesses: []uint32{windows.FILE_LIST_DIRECTORY | windows.FILE_READ_ATTRIBUTES},
			wantHandle:   windows.InvalidHandle,
			wantErr:      windows.ERROR_PATH_NOT_FOUND,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var calls []createCall
			createPinnedAncestorFile = func(_ *uint16, access, shareMode uint32, _ *windows.SecurityAttributes, disposition, flags uint32, _ windows.Handle) (windows.Handle, error) {
				idx := len(calls)
				calls = append(calls, createCall{
					access:      access,
					shareMode:   shareMode,
					disposition: disposition,
					flags:       flags,
				})
				if idx >= len(tc.results) {
					t.Fatalf("unexpected extra CreateFile call #%d with access=%#x", idx+1, access)
				}
				return tc.results[idx].handle, tc.results[idx].err
			}

			gotHandle, gotErr := openPinnedWindowsAncestor(namePtr)
			if !errors.Is(gotErr, tc.wantErr) {
				t.Fatalf("err = %v, want %v", gotErr, tc.wantErr)
			}
			if gotHandle != tc.wantHandle {
				t.Fatalf("handle = %#x, want %#x", gotHandle, tc.wantHandle)
			}
			if len(calls) != len(tc.wantAccesses) {
				t.Fatalf("calls = %d, want %d (%+v)", len(calls), len(tc.wantAccesses), calls)
			}
			for i, wantAccess := range tc.wantAccesses {
				if calls[i].access != wantAccess {
					t.Fatalf("call[%d].access = %#x, want %#x", i, calls[i].access, wantAccess)
				}
				if calls[i].access == windows.FILE_READ_ATTRIBUTES {
					t.Fatalf("call[%d] must never request metadata-only FILE_READ_ATTRIBUTES", i)
				}
				if calls[i].shareMode != pinnedAncestorShareMode || calls[i].shareMode&windows.FILE_SHARE_DELETE != 0 {
					t.Fatalf("call[%d].shareMode = %#x, want %#x without FILE_SHARE_DELETE", i, calls[i].shareMode, pinnedAncestorShareMode)
				}
				if calls[i].disposition != windows.OPEN_EXISTING {
					t.Fatalf("call[%d].disposition = %#x, want OPEN_EXISTING", i, calls[i].disposition)
				}
				if calls[i].flags != pinnedAncestorOpenFlags {
					t.Fatalf("call[%d].flags = %#x, want %#x", i, calls[i].flags, pinnedAncestorOpenFlags)
				}
			}
		})
	}
}

func TestWindowsPinWindowsAncestorsCleanupAndRootBoundary(t *testing.T) {
	origCreate := createPinnedAncestorFile
	origInfo := getPinnedAncestorInfo
	origVerify := verifyPinnedAncestorHandle
	origClose := closePinnedAncestorHandle
	t.Cleanup(func() {
		createPinnedAncestorFile = origCreate
		getPinnedAncestorInfo = origInfo
		verifyPinnedAncestorHandle = origVerify
		closePinnedAncestorHandle = origClose
	})

	t.Run("closes_earlier_handles_when_third_ancestor_create_fails", func(t *testing.T) {
		var openedPaths []string
		var closed []windows.Handle
		nextHandle := windows.Handle(0x100)

		createPinnedAncestorFile = func(name *uint16, access, _ uint32, _ *windows.SecurityAttributes, _, _ uint32, _ windows.Handle) (windows.Handle, error) {
			p := windows.UTF16PtrToString(name)
			openedPaths = append(openedPaths, p)
			if access == windows.FILE_READ_ATTRIBUTES {
				t.Fatalf("unexpected metadata-only FILE_READ_ATTRIBUTES call for %s", p)
			}
			if p == `\\?\C:\base\anc` {
				return windows.InvalidHandle, windows.ERROR_ACCESS_DENIED
			}
			nextHandle++
			return nextHandle, nil
		}
		getPinnedAncestorInfo = func(_ windows.Handle, info *windows.ByHandleFileInformation) error {
			info.FileAttributes = windows.FILE_ATTRIBUTE_DIRECTORY
			return nil
		}
		verifyPinnedAncestorHandle = func(_ windows.Handle, expected string) (string, error) {
			return expected, nil
		}
		closePinnedAncestorHandle = func(h windows.Handle) error {
			closed = append(closed, h)
			return nil
		}

		release, err := pinWindowsAncestors(`C:\base\anc\leaf`)
		if err == nil || release != nil {
			t.Fatalf("expected error and nil release, got releaseNonNil=%v err=%v", release != nil, err)
		}
		var pathErr *os.PathError
		if !errors.As(err, &pathErr) || pathErr.Path != `C:\base\anc` || !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			t.Fatalf("err = %v, want *os.PathError on C:\\base\\anc with ERROR_ACCESS_DENIED", err)
		}
		wantOpened := []string{`\\?\C:\`, `\\?\C:\base`, `\\?\C:\base\anc`, `\\?\C:\base\anc`}
		if !slices.Equal(openedPaths, wantOpened) {
			t.Fatalf("openedPaths = %v, want %v", openedPaths, wantOpened)
		}
		wantClosed := []windows.Handle{0x102, 0x101}
		if !slices.Equal(closed, wantClosed) {
			t.Fatalf("closed = %v, want %v", closed, wantClosed)
		}
	})

	t.Run("closes_all_handles_on_info_error_reparse_or_non_directory", func(t *testing.T) {
		subcases := []struct {
			name      string
			infoErr   error
			verifyErr error
			attrs     uint32
			wantCode  string
		}{
			{
				name:    "get_info_error",
				infoErr: windows.ERROR_ACCESS_DENIED,
			},
			{
				name:     "reparse_point_ancestor",
				attrs:    windows.FILE_ATTRIBUTE_DIRECTORY | windows.FILE_ATTRIBUTE_REPARSE_POINT,
				wantCode: "LOCAL_SKILL_SYMLINK_UNSUPPORTED",
			},
			{
				name:     "non_directory_ancestor",
				attrs:    windows.FILE_ATTRIBUTE_NORMAL,
				wantCode: "LOCAL_SKILL_UNSAFE_PATH",
			},
			{
				name:      "handle_path_mismatch",
				attrs:     windows.FILE_ATTRIBUTE_DIRECTORY,
				verifyErr: &catalogError{Code: "LOCAL_SKILL_UNSAFE_PATH", Message: "Skill source resolves outside an allowed Skill root"},
				wantCode:  "LOCAL_SKILL_UNSAFE_PATH",
			},
		}

		for _, tc := range subcases {
			t.Run(tc.name, func(t *testing.T) {
				var closed []windows.Handle
				nextHandle := windows.Handle(0x200)

				createPinnedAncestorFile = func(_ *uint16, _, _ uint32, _ *windows.SecurityAttributes, _, _ uint32, _ windows.Handle) (windows.Handle, error) {
					nextHandle++
					return nextHandle, nil
				}
				getPinnedAncestorInfo = func(h windows.Handle, info *windows.ByHandleFileInformation) error {
					if h == 0x203 {
						if tc.infoErr != nil {
							return tc.infoErr
						}
						info.FileAttributes = tc.attrs
						return nil
					}
					info.FileAttributes = windows.FILE_ATTRIBUTE_DIRECTORY
					return nil
				}
				verifyPinnedAncestorHandle = func(h windows.Handle, expected string) (string, error) {
					if h == 0x203 && tc.verifyErr != nil {
						return "", tc.verifyErr
					}
					return expected, nil
				}
				closePinnedAncestorHandle = func(h windows.Handle) error {
					closed = append(closed, h)
					return nil
				}

				release, err := pinWindowsAncestors(`C:\base\anc\leaf`)
				if err == nil || release != nil {
					t.Fatalf("expected error and nil release, got releaseNonNil=%v err=%v", release != nil, err)
				}
				if tc.wantCode != "" {
					if typed := asCatalogError(err); typed == nil || typed.Code != tc.wantCode {
						t.Fatalf("err = %v, want catalog code %s", err, tc.wantCode)
					}
				} else if !errors.Is(err, tc.infoErr) {
					t.Fatalf("err = %v, want %v", err, tc.infoErr)
				}
				wantClosed := []windows.Handle{0x203, 0x202, 0x201}
				if !slices.Equal(closed, wantClosed) {
					t.Fatalf("closed = %v, want %v", closed, wantClosed)
				}
			})
		}
	})

	t.Run("volume_root_boundary_and_traverse_fallback_cleanup", func(t *testing.T) {
		var opened []string
		var closed []windows.Handle
		nextHandle := windows.Handle(0x300)

		createPinnedAncestorFile = func(name *uint16, access, _ uint32, _ *windows.SecurityAttributes, _, _ uint32, _ windows.Handle) (windows.Handle, error) {
			p := windows.UTF16PtrToString(name)
			opened = append(opened, p)
			if p == `\\?\C:\base` && access == pinnedAncestorListAccess {
				return windows.InvalidHandle, windows.ERROR_ACCESS_DENIED
			}
			nextHandle++
			return nextHandle, nil
		}
		getPinnedAncestorInfo = func(_ windows.Handle, info *windows.ByHandleFileInformation) error {
			info.FileAttributes = windows.FILE_ATTRIBUTE_DIRECTORY
			return nil
		}
		verifyPinnedAncestorHandle = func(_ windows.Handle, expected string) (string, error) {
			return expected, nil
		}
		closePinnedAncestorHandle = func(h windows.Handle) error {
			closed = append(closed, h)
			return nil
		}

		// Volume root itself has no ancestors to pin.
		releaseRoot, err := pinWindowsAncestors(`C:\`)
		if err != nil {
			t.Fatalf("pinWindowsAncestors(C:\\): %v", err)
		}
		releaseRoot()
		if len(opened) != 0 || len(closed) != 0 {
			t.Fatalf("volume root opened=%v closed=%v, want empty", opened, closed)
		}

		// Direct child of volume root pins only \\?\C:\ and stops at the root.
		releaseChild, err := pinWindowsAncestors(`C:\leaf`)
		if err != nil {
			t.Fatalf("pinWindowsAncestors(C:\\leaf): %v", err)
		}
		releaseChild()
		releaseChild()
		if !slices.Equal(opened, []string{`\\?\C:\`}) {
			t.Fatalf("C:\\leaf opened = %v, want [\\\\?\\C:\\]", opened)
		}
		if !slices.Equal(closed, []windows.Handle{0x301}) {
			t.Fatalf("C:\\leaf closed = %v, want [0x301]", closed)
		}

		// Deeper path falls back to FILE_TRAVERSE on \\?\C:\base, closes in
		// reverse order, and ignores duplicate release calls.
		opened = nil
		closed = nil
		releaseDeep, err := pinWindowsAncestors(`C:\base\anc\leaf`)
		if err != nil {
			t.Fatalf("pinWindowsAncestors(C:\\base\\anc\\leaf): %v", err)
		}
		releaseDeep()
		releaseDeep()
		wantOpened := []string{`\\?\C:\`, `\\?\C:\base`, `\\?\C:\base`, `\\?\C:\base\anc`}
		if !slices.Equal(opened, wantOpened) {
			t.Fatalf("deep opened = %v, want %v", opened, wantOpened)
		}
		wantClosed := []windows.Handle{0x304, 0x303, 0x302}
		if !slices.Equal(closed, wantClosed) {
			t.Fatalf("deep closed = %v, want %v", closed, wantClosed)
		}
	})
}
