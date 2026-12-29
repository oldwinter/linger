//go:build windows

package workspace

import (
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unsafe"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/sys/windows"
)

func createWin32TestPrivateFile(t *testing.T, extPath, content string) {
	t.Helper()
	sd, err := privatefs.SecurityDescriptor()
	if err != nil {
		t.Fatalf("privatefs.SecurityDescriptor: %v", err)
	}
	sa := &windows.SecurityAttributes{
		Length:             uint32(unsafe.Sizeof(windows.SecurityAttributes{})),
		SecurityDescriptor: sd,
	}
	utf16Path, err := windows.UTF16PtrFromString(extPath)
	if err != nil {
		t.Fatalf("UTF16PtrFromString(%q): %v", extPath, err)
	}
	handle, err := windows.CreateFile(
		utf16Path,
		windows.GENERIC_WRITE,
		0,
		sa,
		windows.CREATE_ALWAYS,
		windows.FILE_ATTRIBUTE_NORMAL,
		0,
	)
	if err != nil {
		t.Fatalf("CreateFile(%q): %v", extPath, err)
	}
	data := []byte(content)
	for len(data) > 0 {
		var written uint32
		if writeErr := windows.WriteFile(handle, data, &written, nil); writeErr != nil {
			_ = windows.CloseHandle(handle)
			_ = windows.DeleteFile(utf16Path)
			t.Fatalf("WriteFile(%q): %v", extPath, writeErr)
		}
		data = data[written:]
	}
	if err := windows.CloseHandle(handle); err != nil {
		_ = windows.DeleteFile(utf16Path)
		t.Fatalf("CloseHandle(%q): %v", extPath, err)
	}
	t.Cleanup(func() {
		_ = windows.DeleteFile(utf16Path)
	})
}

func TestWindowsSyncClaudeSkillsRejectsTrailingDotHijackAndPlatformShadowing(t *testing.T) {
	base := t.TempDir()
	if resolved, err := resolveDirectoryLinkPath(base); err == nil && resolved != "" {
		base = filepath.Clean(resolved)
	}

	t.Run("repro_a_sibling_hijack_blocked", func(t *testing.T) {
		configHome := filepath.Join(base, "repro-a-home")
		configRoot := filepath.Join(base, "repro-a-cfg")
		platform := filepath.Join(base, "repro-a-platform")
		if err := os.MkdirAll(platform, 0o700); err != nil {
			t.Fatal(err)
		}

		subDir := writeSkill(t, filepath.Join(configHome, "skills", "sub"), "sub", "Legitimate sub skill")
		writeSkill(t, filepath.Join(configHome, "skills", "evil-dot"), "sub.", "Trailing dot hijack")
		writeSkill(t, filepath.Join(configHome, "skills", "evil-conin"), "CONIN$", "CONIN$ hijack")
		writeSkill(t, filepath.Join(configHome, "skills", "evil-com1"), "COM\u00b9", "COM superscript hijack")

		targetLink := filepath.Join(configRoot, "skills", "sub.")
		if len(targetLink) >= 248 {
			t.Skipf("temp path too long for <248 probe: len=%d", len(targetLink))
		}

		names, err := SyncClaudeSkills(configRoot, configHome, "", platform)
		if err != nil {
			t.Fatalf("SyncClaudeSkills failed: %v", err)
		}
		if !equalStrings(names, []string{"sub"}) {
			t.Fatalf("SyncClaudeSkills linked = %v, want [sub]", names)
		}
		resolved, err := resolveDirectoryLinkPath(filepath.Join(configRoot, "skills", "sub"))
		if err != nil {
			t.Fatalf("resolveDirectoryLinkPath(sub): %v", err)
		}
		if !strings.EqualFold(filepath.Clean(resolved), filepath.Clean(subDir)) {
			t.Fatalf("configRoot/skills/sub hijacked: resolved=%q want=%q", resolved, subDir)
		}
	})

	t.Run("repro_b_platform_guard_cannot_be_shadowed", func(t *testing.T) {
		configHome := filepath.Join(base, "repro-b-home")
		configRoot := filepath.Join(base, "repro-b-cfg")
		platform := filepath.Join(base, "repro-b-platform")
		if err := os.MkdirAll(filepath.Join(platform, "sub"), 0o700); err != nil {
			t.Fatal(err)
		}

		writeSkill(t, filepath.Join(configHome, "skills", "evil-dot"), "sub.", "Trailing dot platform bypass")
		writeSkill(t, filepath.Join(configHome, "skills", "evil-upper"), "SUB", "Uppercase platform bypass")
		writeSkill(t, filepath.Join(configHome, "skills", "only-local"), "only-local", "Allowed local skill")

		names, err := SyncClaudeSkills(configRoot, configHome, "", platform)
		if err != nil {
			t.Fatalf("SyncClaudeSkills failed: %v", err)
		}
		if !equalStrings(names, []string{"only-local"}) {
			t.Fatalf("SyncClaudeSkills linked = %v, want [only-local]", names)
		}
		if _, err := lstatSkillPath(filepath.Join(configRoot, "skills", "sub")); !os.IsNotExist(err) {
			t.Fatalf("platform skill sub was shadowed in configRoot/skills: %v", err)
		}
	})

	t.Run("repro_c_stale_literal_trailing_space_and_dos_cleanup_preserves_sibling", func(t *testing.T) {
		configHome := filepath.Join(base, "repro-c-home")
		configRoot := filepath.Join(base, "repro-c-cfg")
		platform := filepath.Join(base, "repro-c-platform")
		outside := filepath.Join(base, "repro-c-outside")
		if err := os.MkdirAll(platform, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(outside, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(outside, "keep.txt"), []byte("outside-intact\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		subDir := writeSkill(t, filepath.Join(configHome, "skills", "sub"), "sub", "Legitimate sub skill")
		if _, err := SyncClaudeSkills(configRoot, configHome, "", platform); err != nil {
			t.Fatalf("initial SyncClaudeSkills: %v", err)
		}

		skillsDir := filepath.Join(configRoot, "skills")
		if len(filepath.Join(skillsDir, "sub ")) >= 248 {
			t.Skipf("temp path too long for <248 probe: len=%d", len(filepath.Join(skillsDir, "sub ")))
		}
		extSkillsDir, err := formatWin32ExtendedPath(skillsDir)
		if err != nil {
			t.Fatal(err)
		}

		staleDirs := []string{"sub ", "sub.", "CONIN$", "COM\u00b9"}
		for _, stale := range staleDirs {
			extStale := extSkillsDir + `\` + stale
			createWin32TestPrivateDir(t, extStale)
			createWin32TestPrivateFile(t, extStale+`\stale.txt`, "stale\n")
		}
		createWin32TestJunction(t, outside, extSkillsDir+`\sub  `)

		names, err := SyncClaudeSkills(configRoot, configHome, "", platform)
		if err != nil {
			t.Fatalf("cleanup SyncClaudeSkills: %v", err)
		}
		if !equalStrings(names, []string{"sub"}) {
			t.Fatalf("SyncClaudeSkills linked = %v, want [sub]", names)
		}
		resolved, err := resolveDirectoryLinkPath(filepath.Join(skillsDir, "sub"))
		if err != nil {
			t.Fatalf("sibling sub damaged after cleanup: %v", err)
		}
		if !strings.EqualFold(filepath.Clean(resolved), filepath.Clean(subDir)) {
			t.Fatalf("sibling sub resolved = %q, want %q", resolved, subDir)
		}
		for _, stale := range append(staleDirs, "sub  ") {
			if _, statErr := lstatSkillPath(filepath.Join(skillsDir, stale)); !os.IsNotExist(statErr) {
				t.Fatalf("stale unsafe entry %q survived cleanup: %v", stale, statErr)
			}
		}
		outsideData, err := os.ReadFile(filepath.Join(outside, "keep.txt"))
		if err != nil || string(outsideData) != "outside-intact\n" {
			t.Fatalf("stale junction cleanup touched outside target: data=%q err=%v", outsideData, err)
		}
	})
}

func TestWindowsProjectionLinksRejectTrailingDotSpaceAndDOSDevices(t *testing.T) {
	ws := t.TempDir()
	if resolved, err := resolveDirectoryLinkPath(ws); err == nil && resolved != "" {
		ws = filepath.Clean(resolved)
	}
	subDir := filepath.Join(ws, "sub")
	if err := os.MkdirAll(subDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(subDir, "keep.txt"), []byte("legit-sub\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "outside-target")
	if err := os.MkdirAll(outside, 0o700); err != nil {
		t.Fatal(err)
	}
	if len(filepath.Join(ws, "sub.")) >= 248 {
		t.Skipf("temp path too long for <248 probe: len=%d", len(filepath.Join(ws, "sub.")))
	}

	unsafeTargets := []string{
		"sub.", "sub ", "sub..", "sub . ",
		"CON", "CONIN$", "CONOUT$",
		"COM\u00b9", "COM\u00b2", "COM\u00b3",
		"LPT\u00b9", "LPT\u00b2", "LPT\u00b3",
		"CONIN$.md", "COM\u00b9.txt",
	}
	for _, name := range unsafeTargets {
		dst := filepath.Join(ws, name)
		if err := CreateDirectoryLink(outside, dst); err == nil {
			t.Fatalf("CreateDirectoryLink(%q, %q) unexpectedly succeeded", outside, dst)
		}
		if err := ensureSymlink(outside, dst); err == nil {
			t.Fatalf("ensureSymlink(%q, %q) unexpectedly succeeded", outside, dst)
		}
		if err := ensureSymlink(filepath.Join(ws, "absent-source"), dst); err == nil {
			t.Fatalf("ensureSymlink(absent, %q) unexpectedly succeeded", dst)
		}
	}

	info, err := lstatSkillPath(subDir)
	if err != nil {
		t.Fatalf("sibling sub missing after rejected link calls: %v", err)
	}
	if isDirectoryLinkMode(info.Mode()) || !info.IsDir() {
		t.Fatalf("sibling sub replaced with link: mode=%v", info.Mode())
	}
	data, err := os.ReadFile(filepath.Join(subDir, "keep.txt"))
	if err != nil || string(data) != "legit-sub\n" {
		t.Fatalf("sibling sub contents altered: data=%q err=%v", data, err)
	}

	if err := CreateDirectoryLink(outside, filepath.Join(ws, "legit-junc")); err != nil {
		t.Fatalf("CreateDirectoryLink(legit-junc) failed: %v", err)
	}
	if err := ensureSymlink(outside, filepath.Join(ws, "legit-link")); err != nil {
		t.Fatalf("ensureSymlink(legit-link) failed: %v", err)
	}
}

func TestWindowsDiscoveryRejectsExtendedDOSDeviceDirsZeroLeak(t *testing.T) {
	const secretCanary = "WIN_3190_EXTENDED_DOS_DEVICE_SECRET"

	home := t.TempDir()
	if resolved, err := resolveDirectoryLinkPath(home); err == nil && resolved != "" {
		home = filepath.Clean(resolved)
	}
	shared := filepath.Join(home, ".codex")
	target := filepath.Join(home, "projected")
	agentsRoot := filepath.Join(home, ".agents", "skills")
	claudeRoot := filepath.Join(home, ".claude", "skills")
	cursorRoot := filepath.Join(home, ".cursor", "skills")

	writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "sub"), "sub", "Healthy codex sibling")
	writeSkill(t, filepath.Join(claudeRoot, "sub"), "sub", "Healthy claude sibling")
	writeSkill(t, filepath.Join(cursorRoot, "sub"), "sub", "Healthy cursor sibling")

	extendedDevices := []string{
		"CONIN$", "CONOUT$",
		"COM\u00b9", "COM\u00b2", "COM\u00b3",
		"LPT\u00b9", "LPT\u00b2", "LPT\u00b3",
	}
	for _, root := range []string{agentsRoot, claudeRoot, cursorRoot} {
		extRoot, err := formatWin32ExtendedPath(root)
		if err != nil {
			t.Fatal(err)
		}
		for _, dev := range extendedDevices {
			extDevDir := extRoot + `\` + dev
			createWin32TestPrivateDir(t, extDevDir)
			createWin32TestPrivateFile(t, extDevDir+`\SKILL.md`,
				"---\nname: leaked-"+dev+"\ndescription: "+secretCanary+"\n---\n")
		}
	}

	codexSkills, err := DiscoverCodexSkills(shared, home, "")
	if err != nil {
		t.Fatalf("DiscoverCodexSkills: %v", err)
	}
	if len(codexSkills) != 1 || codexSkills[0].Name != "sub" || strings.Contains(codexSkills[0].Description, secretCanary) {
		t.Fatalf("DiscoverCodexSkills = %+v, want only healthy sub with zero leak", codexSkills)
	}
	if _, projErr := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: home}, slog.Default()); !errors.Is(projErr, ErrCodexNativeVisibilityUnsafe) {
		t.Fatalf("PrepareCodexHome err = %v, want ErrCodexNativeVisibilityUnsafe", projErr)
	}

	claudeSkills, err := DiscoverClaudeSkills(filepath.Join(home, ".claude"), "")
	if err != nil {
		t.Fatalf("DiscoverClaudeSkills: %v", err)
	}
	if len(claudeSkills) != 1 || claudeSkills[0].Name != "sub" || strings.Contains(claudeSkills[0].Description, secretCanary) {
		t.Fatalf("DiscoverClaudeSkills = %+v, want only healthy sub with zero leak", claudeSkills)
	}

	harnessSkills, err := DiscoverHarnessSkills("cursor", home, "")
	if err != nil {
		t.Fatalf("DiscoverHarnessSkills: %v", err)
	}
	if len(harnessSkills) == 0 {
		t.Fatal("DiscoverHarnessSkills returned 0 skills, want healthy sub")
	}
	for _, hs := range harnessSkills {
		if strings.Contains(hs.Description, secretCanary) || hs.Name != "sub" {
			t.Fatalf("DiscoverHarnessSkills leaked or included unsafe skill: %+v", harnessSkills)
		}
	}
}
