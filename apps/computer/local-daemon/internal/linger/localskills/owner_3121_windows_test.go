//go:build windows

package localskills

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Microsoft/go-winio"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"golang.org/x/sys/windows"
)

func createLiteralWin32Dir(t *testing.T, extPath string) {
	t.Helper()
	utf16Path, err := windows.UTF16PtrFromString(extPath)
	if err != nil {
		t.Fatalf("UTF16PtrFromString(%q): %v", extPath, err)
	}
	if err := windows.CreateDirectory(utf16Path, nil); err != nil {
		t.Fatalf("CreateDirectory(%q): %v", extPath, err)
	}
	t.Cleanup(func() {
		_ = windows.RemoveDirectory(utf16Path)
	})
}

func createLiteralWin32Junction(t *testing.T, target, extLink string) {
	t.Helper()
	createLiteralWin32Dir(t, extLink)
	utf16Link, err := windows.UTF16PtrFromString(extLink)
	if err != nil {
		t.Fatalf("UTF16PtrFromString(%q): %v", extLink, err)
	}
	handle, err := windows.CreateFile(
		utf16Link,
		windows.GENERIC_WRITE,
		0,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		t.Fatalf("CreateFile(%q): %v", extLink, err)
	}
	defer func() { _ = windows.CloseHandle(handle) }()

	data := winio.EncodeReparsePoint(&winio.ReparsePoint{Target: target, IsMountPoint: true})
	var returned uint32
	if err := windows.DeviceIoControl(handle, windows.FSCTL_SET_REPARSE_POINT, &data[0], uint32(len(data)), nil, 0, &returned, nil); err != nil {
		t.Fatalf("FSCTL_SET_REPARSE_POINT(%q -> %q): %v", extLink, target, err)
	}
}

func buildCross248PaddingSegments(baseLen, leafSegLen int) ([]string, bool) {
	// Target total length of base + pad + "\" + leafSeg around 240 (< 248) so
	// the trailing-space junction ancestor is strictly below 248 while a child
	// skill directory and manifest beneath it cross >= 248.
	const targetDirLen = 240
	minNeeded := baseLen + 1 + leafSegLen
	if minNeeded >= 248 {
		return nil, false
	}
	if minNeeded >= targetDirLen {
		return nil, true
	}
	remaining := targetDirLen - minNeeded
	var segs []string
	for remaining > 0 {
		// Each segment adds 1 ("\") + segLen bytes.
		if remaining <= 2 {
			break
		}
		segLen := min(remaining-1, 40)
		segs = append(segs, strings.Repeat("p", segLen))
		remaining -= segLen + 1
	}
	return segs, true
}

func canonicalWindowsTempDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if resolved, err := resolveCanonicalPath(dir); err == nil && resolved != "" {
		return filepath.Clean(resolved)
	}
	if resolved, err := filepath.EvalSymlinks(dir); err == nil && resolved != "" {
		return filepath.Clean(resolved)
	}
	return filepath.Clean(dir)
}

func TestWindowsSkillScanTrailingSpaceJunction(t *testing.T) {
	base := canonicalWindowsTempDir(t)
	outside := filepath.Join(base, "outside-secret")
	outsideLeaf := filepath.Join(outside, "escaped-skill")
	writePrivateWindowsFile(t, filepath.Join(outsideLeaf, "SKILL.md"),
		"---\nname: escaped-skill\ndescription: OUTSIDE_3121_SECRET\n---\n")

	longSkillName := "escaped-" + strings.Repeat("a", 48)
	outsideLongLeaf := filepath.Join(outside, longSkillName)
	writePrivateWindowsFile(t, filepath.Join(outsideLongLeaf, "SKILL.md"),
		"---\nname: "+longSkillName+"\ndescription: OUTSIDE_3121_CROSS248_SECRET\n---\n")

	t.Run("under_248_sibling_sub_and_literal_trailing_space_junction", func(t *testing.T) {
		ws := filepath.Join(base, "ws-short")
		harmlessSub := filepath.Join(ws, "sub")
		if err := privatefs.EnsureDir(harmlessSub); err != nil {
			t.Fatalf("EnsureDir(%s): %v", harmlessSub, err)
		}
		extWS, err := formatWin32ExtendedPath(ws)
		if err != nil {
			t.Fatalf("formatWin32ExtendedPath(%q): %v", ws, err)
		}
		extSubSpace := extWS + `\sub `
		extSubDot := extWS + `\sub.`
		createLiteralWin32Junction(t, outside, extSubSpace)
		createLiteralWin32Junction(t, outside, extSubDot)

		subSpace := filepath.Join(ws, "sub ")
		subDot := filepath.Join(ws, "sub.")
		if len(subSpace) >= 248 || len(subDot) >= 248 {
			t.Skipf("temp root too long for <248 probe: subSpaceLen=%d subDotLen=%d", len(subSpace), len(subDot))
		}

		// Kernel-level verification: win32ExtendedPath + openPinnedWindowsAncestor
		// opens the literal `sub ` junction as FILE_ATTRIBUTE_REPARSE_POINT (NOT
		// harmless sibling `sub`).
		extOpened, err := win32ExtendedPath(subSpace)
		if err != nil || extOpened != extSubSpace {
			t.Fatalf("win32ExtendedPath(%q) = (%q, %v), want (%q, nil)", subSpace, extOpened, err, extSubSpace)
		}
		u16SubSpace, err := windows.UTF16PtrFromString(extOpened)
		if err != nil {
			t.Fatal(err)
		}
		h, err := openPinnedWindowsAncestor(u16SubSpace)
		if err != nil {
			t.Fatalf("openPinnedWindowsAncestor(%q): %v", extOpened, err)
		}
		var info windows.ByHandleFileInformation
		infoErr := windows.GetFileInformationByHandle(h, &info)
		_ = windows.CloseHandle(h)
		if infoErr != nil {
			t.Fatalf("GetFileInformationByHandle(%q): %v", extOpened, infoErr)
		}
		if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT == 0 {
			t.Fatalf("expected literal %q to be FILE_ATTRIBUTE_REPARSE_POINT, got attrs=%#x", extOpened, info.FileAttributes)
		}

		// Direct realpath & junction detection must target literal `sub `, not `sub`.
		resolvedSubSpace, err := resolveCanonicalPath(subSpace)
		if err != nil {
			t.Fatalf("resolveCanonicalPath(%q): %v", subSpace, err)
		}
		resolvedOutside, err := resolveCanonicalPath(outside)
		if err != nil {
			t.Fatalf("resolveCanonicalPath(%q): %v", outside, err)
		}
		if !strings.EqualFold(filepath.Clean(resolvedSubSpace), filepath.Clean(resolvedOutside)) {
			t.Fatalf("resolveCanonicalPath(%q) = %q, want %q (must not alias sibling sub)", subSpace, resolvedSubSpace, resolvedOutside)
		}
		linfo, err := lstatSkillPath(subSpace)
		if err != nil {
			t.Fatalf("lstatSkillPath(%q): %v", subSpace, err)
		}
		if !isDirectoryJunction(subSpace, linfo) {
			t.Fatalf("isDirectoryJunction(%q) = false, want true", subSpace)
		}

		for _, dirCandidate := range []string{subSpace, subDot} {
			leafDir := filepath.Join(dirCandidate, "escaped-skill")
			leafManifest := filepath.Join(leafDir, "SKILL.md")

			if release, err := pinWindowsAncestors(leafDir); err == nil {
				release()
				t.Fatalf("pinWindowsAncestors(%q) unexpectedly succeeded through trailing-space/dot junction", leafDir)
			} else if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_SYMLINK_UNSUPPORTED" {
				t.Fatalf("pinWindowsAncestors(%q) err = %v, want LOCAL_SKILL_SYMLINK_UNSUPPORTED", leafDir, err)
			}

			if d, err := openSkillDir(dirCandidate, -1); err == nil {
				_ = d.Close()
				t.Fatalf("openSkillDir(%q) unexpectedly succeeded", dirCandidate)
			} else if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_SYMLINK_UNSUPPORTED" {
				t.Fatalf("openSkillDir(%q) err = %v, want LOCAL_SKILL_SYMLINK_UNSUPPORTED", dirCandidate, err)
			}

			if d, err := openSkillDir(leafDir, -1); err == nil {
				_ = d.Close()
				t.Fatalf("openSkillDir(%q) unexpectedly traversed trailing-space/dot junction", leafDir)
			} else if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_SYMLINK_UNSUPPORTED" {
				t.Fatalf("openSkillDir(%q) err = %v, want LOCAL_SKILL_SYMLINK_UNSUPPORTED", leafDir, err)
			}

			if f, _, err := openSkillFile(leafManifest, -1); err == nil {
				_ = f.Close()
				t.Fatalf("openSkillFile(%q) unexpectedly traversed trailing-space/dot junction", leafManifest)
			} else if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_SYMLINK_UNSUPPORTED" {
				t.Fatalf("openSkillFile(%q) err = %v, want LOCAL_SKILL_SYMLINK_UNSUPPORTED", leafManifest, err)
			}

			if inspected, err := inspectSkill(leafDir, -1); err == nil {
				t.Fatalf("inspectSkill(%q) unexpectedly succeeded: %+v", leafDir, inspected)
			}

			if d, err := openOwnedAndPrivateSkillDir(ws, leafDir, -1); err == nil {
				_ = d.Close()
				t.Fatalf("openOwnedAndPrivateSkillDir(%q, %q) unexpectedly succeeded", ws, leafDir)
			} else if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_PATH_UNSAFE" {
				t.Fatalf("openOwnedAndPrivateSkillDir(%q, %q) err = %v, want LOCAL_SKILL_PATH_UNSAFE", ws, leafDir, err)
			}
		}

		// Verify zero handle leaks: literal `sub ` junction can be renamed/removed
		// immediately via MoveFileExW on its extended path after rejections.
		extMoved := extWS + `\sub-moved `
		u16From, err := windows.UTF16PtrFromString(extSubSpace)
		if err != nil {
			t.Fatal(err)
		}
		u16To, err := windows.UTF16PtrFromString(extMoved)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = windows.RemoveDirectory(u16To)
		})
		if err := windows.MoveFileEx(u16From, u16To, 0); err != nil {
			t.Fatalf("MoveFileEx(%q -> %q) failed after rejection (leaked handle): %v", extSubSpace, extMoved, err)
		}
		if err := windows.MoveFileEx(u16To, u16From, 0); err != nil {
			t.Fatalf("MoveFileEx restore(%q -> %q) failed: %v", extMoved, extSubSpace, err)
		}
	})

	t.Run("under_248_real_literal_trailing_space_dir_pinned_and_rejected", func(t *testing.T) {
		ws := filepath.Join(base, "ws-realdir")
		harmlessSub := filepath.Join(ws, "sub")
		if err := privatefs.EnsureDir(harmlessSub); err != nil {
			t.Fatalf("EnsureDir(%s): %v", harmlessSub, err)
		}
		extWS, err := formatWin32ExtendedPath(ws)
		if err != nil {
			t.Fatal(err)
		}
		extRealSpace := extWS + `\sub `
		createLiteralWin32Dir(t, extRealSpace)

		// Proves openPinnedWindowsAncestor on \\?\...\sub  actually pins `sub `
		// (blocking MoveFileExW on `sub ` with ERROR_SHARING_VIOLATION) while
		// harmless sibling `sub` remains unaffected.
		u16RealSpace, err := windows.UTF16PtrFromString(extRealSpace)
		if err != nil {
			t.Fatal(err)
		}
		pinnedHandle, err := openPinnedWindowsAncestor(u16RealSpace)
		if err != nil {
			t.Fatalf("openPinnedWindowsAncestor(%q): %v", extRealSpace, err)
		}
		u16RealMoved, err := windows.UTF16PtrFromString(extWS + `\sub-real-moved `)
		if err != nil {
			_ = windows.CloseHandle(pinnedHandle)
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = windows.RemoveDirectory(u16RealMoved)
		})
		if err := windows.MoveFileEx(u16RealSpace, u16RealMoved, 0); err == nil {
			_ = windows.CloseHandle(pinnedHandle)
			t.Fatal("MoveFileEx on pinned literal `sub ` unexpectedly succeeded")
		} else if !errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
			_ = windows.CloseHandle(pinnedHandle)
			t.Fatalf("MoveFileEx on pinned literal `sub ` err = %v, want ERROR_SHARING_VIOLATION", err)
		}
		_ = windows.CloseHandle(pinnedHandle)

		// Defense-in-depth: even a non-reparse literal `sub ` ancestor/dir fails closed.
		realSpace := filepath.Join(ws, "sub ")
		if release, err := pinWindowsAncestors(filepath.Join(realSpace, "leaf")); err == nil {
			release()
			t.Fatal("pinWindowsAncestors unexpectedly accepted literal trailing-space directory")
		} else if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_PATH_UNSAFE" {
			t.Fatalf("pinWindowsAncestors(real sub ) err = %v, want LOCAL_SKILL_PATH_UNSAFE", err)
		}
		if d, err := openSkillDir(realSpace, -1); err == nil {
			_ = d.Close()
			t.Fatal("openSkillDir unexpectedly accepted literal trailing-space directory")
		} else if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_PATH_UNSAFE" {
			t.Fatalf("openSkillDir(real sub ) err = %v, want LOCAL_SKILL_PATH_UNSAFE", err)
		}
	})

	t.Run("cross_248_ancestor_under_248_child_ge_248", func(t *testing.T) {
		ws := filepath.Join(base, "ws-x248")
		if err := privatefs.EnsureDir(ws); err != nil {
			t.Fatalf("EnsureDir(%s): %v", ws, err)
		}
		padSegs, ok := buildCross248PaddingSegments(len(ws), len("sub "))
		if !ok {
			t.Skipf("cross-248 probe unavailable: ws len=%d leaves no room below 248", len(ws))
		}
		padDir := ws
		for _, seg := range padSegs {
			padDir = filepath.Join(padDir, seg)
			if err := privatefs.EnsureDir(padDir); err != nil {
				t.Fatalf("EnsureDir(%s): %v", padDir, err)
			}
		}
		if err := privatefs.EnsureDir(filepath.Join(padDir, "sub")); err != nil {
			t.Fatalf("EnsureDir sibling sub: %v", err)
		}
		extPadDir, err := formatWin32ExtendedPath(padDir)
		if err != nil {
			t.Fatalf("formatWin32ExtendedPath(%q): %v", padDir, err)
		}
		extSubSpace := extPadDir + `\sub `
		createLiteralWin32Junction(t, outside, extSubSpace)

		crossSubDir := filepath.Join(padDir, "sub ")
		crossFullDir := filepath.Join(crossSubDir, longSkillName)
		crossFullManifest := filepath.Join(crossFullDir, "SKILL.md")
		if len(crossSubDir) >= 248 || len(crossFullDir) < 248 || len(crossFullManifest) < 248 {
			t.Fatalf("cross-248 length invariant failed: dirLen=%d fullDirLen=%d manifestLen=%d", len(crossSubDir), len(crossFullDir), len(crossFullManifest))
		}

		if release, err := pinWindowsAncestors(crossFullDir); err == nil {
			release()
			t.Fatalf("pinWindowsAncestors(%q) unexpectedly succeeded across 248 boundary", crossFullDir)
		} else if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_SYMLINK_UNSUPPORTED" {
			t.Fatalf("pinWindowsAncestors(%q) err = %v, want LOCAL_SKILL_SYMLINK_UNSUPPORTED", crossFullDir, err)
		}

		if d, err := openSkillDir(crossFullDir, -1); err == nil {
			_ = d.Close()
			t.Fatalf("openSkillDir(%q) unexpectedly succeeded across 248 boundary", crossFullDir)
		} else if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_SYMLINK_UNSUPPORTED" {
			t.Fatalf("openSkillDir(%q) err = %v, want LOCAL_SKILL_SYMLINK_UNSUPPORTED", crossFullDir, err)
		}

		if f, _, err := openSkillFile(crossFullManifest, -1); err == nil {
			_ = f.Close()
			t.Fatalf("openSkillFile(%q) unexpectedly succeeded across 248 boundary", crossFullManifest)
		} else if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_SYMLINK_UNSUPPORTED" {
			t.Fatalf("openSkillFile(%q) err = %v, want LOCAL_SKILL_SYMLINK_UNSUPPORTED", crossFullManifest, err)
		}

		if inspected, err := inspectSkill(crossFullDir, -1); err == nil {
			t.Fatalf("inspectSkill(%q) unexpectedly succeeded: %+v", crossFullDir, inspected)
		}

		if d, err := openOwnedAndPrivateSkillDir(ws, crossFullDir, -1); err == nil {
			_ = d.Close()
			t.Fatalf("openOwnedAndPrivateSkillDir(%q, %q) unexpectedly succeeded", ws, crossFullDir)
		} else if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_PATH_UNSAFE" {
			t.Fatalf("openOwnedAndPrivateSkillDir(%q, %q) err = %v, want LOCAL_SKILL_PATH_UNSAFE", ws, crossFullDir, err)
		}
	})

	t.Run("catalog_scan_sibling_sub_and_literal_trailing_space_junction_zero_leak", func(t *testing.T) {
		const outsideScanSecret = "WIN_3121_SCAN_JUNCTION_SECRET"
		now := time.Date(2026, 12, 29, 0, 0, 0, 0, time.UTC)
		home := canonicalWindowsTempDir(t)
		root := filepath.Join(home, ".agents", "skills")
		writePrivateWindowsFile(t, filepath.Join(root, "sub", "SKILL.md"),
			"---\nname: sub\ndescription: Harmless sibling sub skill\n---\n")

		escapedOutside := filepath.Join(canonicalWindowsTempDir(t), "escaped-target")
		writePrivateWindowsFile(t, filepath.Join(escapedOutside, "SKILL.md"),
			"---\nname: escaped-target\ndescription: "+outsideScanSecret+"\n---\n")

		extRoot, err := formatWin32ExtendedPath(root)
		if err != nil {
			t.Fatal(err)
		}
		createLiteralWin32Junction(t, escapedOutside, extRoot+`\sub `)

		catalog := openTestCatalog(t, home, now)
		scan := testCommand(now)
		scan.RuntimeType = "codex"
		encoded, err := json.Marshal(scan)
		if err != nil {
			t.Fatal(err)
		}
		rawOutcome, err := catalog.Handle(context.Background(), encoded)
		if err != nil {
			t.Fatal(err)
		}
		rawJSON := string(rawOutcome)
		if strings.Contains(rawJSON, outsideScanSecret) {
			t.Fatalf("scan JSON leaked secret from trailing-space junction target: %s", rawJSON)
		}
		var scanned scannedOutcome
		if err := json.Unmarshal(rawOutcome, &scanned); err != nil {
			t.Fatal(err)
		}
		if scanned.Outcome != wire.OutcomeSucceeded || len(scanned.Items) != 2 {
			t.Fatalf("scan outcome = %+v, want succeeded with 2 items (zero duplicates)", scanned)
		}
		byName := make(map[string]Candidate, len(scanned.Items))
		for _, item := range scanned.Items {
			byName[item.Name] = item
		}
		if safeSub, ok := byName["sub"]; !ok || safeSub.Importability != "ready" || safeSub.NativeSource != "user" || safeSub.NativeEnabled == nil || !*safeSub.NativeEnabled {
			t.Fatalf("expected harmless sibling sub ready with intact native metadata, got %+v", byName)
		}
		if badSub, ok := byName["sub "]; !ok || badSub.Importability != "unsupported" || badSub.ErrorCode != "LOCAL_SKILL_UNSAFE_PATH" ||
			badSub.Description != unsafeCandidateDescription || badSub.ManifestExcerpt != "" ||
			badSub.NativeSource != "" || badSub.NativeEnabled != nil {
			t.Fatalf("expected literal trailing-space junction rejected safely, got %+v", byName)
		}
	})
}

func TestWindowsSkillScanHardlinkManifestZeroLeak(t *testing.T) {
	const (
		secretDesc          = "WIN_3121_HARDLINK_SECRET_DESCRIPTION"
		secretFrontmatterID = "win-3121-secret-name"
	)
	now := time.Date(2026, 12, 29, 0, 0, 0, 0, time.UTC)
	secretContent := "---\nname: " + secretFrontmatterID + "\ndescription: " + secretDesc + "\n---\n# Secret\n"

	t.Run("hardlink_skill_md_codex_and_claude", func(t *testing.T) {
		for _, tc := range []struct {
			runtime string
			relRoot string
		}{
			{"codex", filepath.Join(".agents", "skills")},
			{"claude", filepath.Join(".claude", "skills")},
		} {
			t.Run(tc.runtime, func(t *testing.T) {
				home := canonicalWindowsTempDir(t)
				outside := filepath.Join(canonicalWindowsTempDir(t), "outside-secret.md")
				writePrivateWindowsFile(t, outside, secretContent)

				root := filepath.Join(home, tc.relRoot)
				evilDir := filepath.Join(root, "win-hardlink-skill")
				if err := privatefs.EnsureDir(evilDir); err != nil {
					t.Fatal(err)
				}
				if err := os.Link(outside, filepath.Join(evilDir, "SKILL.md")); err != nil {
					t.Fatalf("os.Link: %v", err)
				}

				catalog := openTestCatalog(t, home, now)
				scan := testCommand(now)
				scan.RuntimeType = tc.runtime
				encoded, err := json.Marshal(scan)
				if err != nil {
					t.Fatal(err)
				}
				rawOutcome, err := catalog.Handle(context.Background(), encoded)
				if err != nil {
					t.Fatal(err)
				}
				rawJSON := string(rawOutcome)
				if strings.Contains(rawJSON, secretDesc) || strings.Contains(rawJSON, secretFrontmatterID) {
					t.Fatalf("Windows scan JSON leaked hard-linked SKILL.md frontmatter: %s", rawJSON)
				}
				var scanned scannedOutcome
				if err := json.Unmarshal(rawOutcome, &scanned); err != nil {
					t.Fatal(err)
				}
				if scanned.Outcome != wire.OutcomeSucceeded || len(scanned.Items) != 1 {
					t.Fatalf("scanned = %+v, want succeeded with 1 item", scanned)
				}
				got := scanned.Items[0]
				if got.Importability != "unsupported" || got.ErrorCode != "LOCAL_SKILL_PERMISSIONS_UNSAFE" ||
					got.Name != "win-hardlink-skill" || got.Description != unsafeCandidateDescription || got.ManifestExcerpt != "" {
					t.Fatalf("unexpected rejected candidate: %+v", got)
				}
			})
		}
	})

	t.Run("everyone_writable_acl_skill_md_zero_leak", func(t *testing.T) {
		home := canonicalWindowsTempDir(t)
		root := filepath.Join(home, ".agents", "skills")
		evilDir := filepath.Join(root, "win-acl-skill")
		manifest := filepath.Join(evilDir, "SKILL.md")
		writePrivateWindowsFile(t, manifest, secretContent)

		sid, err := privatefs.CurrentSID()
		if err != nil {
			t.Fatal(err)
		}
		sd, err := windows.SecurityDescriptorFromString("O:" + sid.String() + "D:P(A;;FA;;;" + sid.String() + ")(A;;FW;;;WD)")
		if err != nil {
			t.Fatal(err)
		}
		acl, _, _ := sd.DACL()
		if err := windows.SetNamedSecurityInfo(manifest, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, acl, nil); err != nil {
			t.Fatal(err)
		}

		catalog := openTestCatalog(t, home, now)
		scan := testCommand(now)
		scan.RuntimeType = "codex"
		encoded, err := json.Marshal(scan)
		if err != nil {
			t.Fatal(err)
		}
		rawOutcome, err := catalog.Handle(context.Background(), encoded)
		if err != nil {
			t.Fatal(err)
		}
		rawJSON := string(rawOutcome)
		if strings.Contains(rawJSON, secretDesc) || strings.Contains(rawJSON, secretFrontmatterID) {
			t.Fatalf("Windows scan JSON leaked writable-ACL SKILL.md frontmatter: %s", rawJSON)
		}
		var scanned scannedOutcome
		if err := json.Unmarshal(rawOutcome, &scanned); err != nil {
			t.Fatal(err)
		}
		if scanned.Outcome != wire.OutcomeSucceeded || len(scanned.Items) != 1 {
			t.Fatalf("scanned = %+v, want succeeded with 1 item", scanned)
		}
		got := scanned.Items[0]
		if got.Importability != "unsupported" || got.ErrorCode != "LOCAL_SKILL_PERMISSIONS_UNSAFE" ||
			got.Name != "win-acl-skill" || got.Description != unsafeCandidateDescription || got.ManifestExcerpt != "" {
			t.Fatalf("unexpected rejected ACL candidate: %+v", got)
		}
	})
}
