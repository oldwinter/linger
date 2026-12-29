package workspace

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestSafeSkillComponentAndWindowsProjectionLinkPathValidation(t *testing.T) {
	t.Parallel()

	rejectedComponents := []string{
		"", ".", "..",
		"a/b", `a\b`, "sub:ads", "a:b",
		"sub\x00", "sub\n", "sub\t", "sub\x1f", "sub\x7f",
		"sub ", "sub.", "sub..", "sub . ", "sub. ", "...", ". ", ".. ", " ",
		"CON", "con", "PRN", "AUX", "NUL",
		"COM1", "com9", "LPT1", "lpt9",
		"CONIN$", "conin$", "ConIn$",
		"CONOUT$", "conout$", "ConOut$",
		"CONIN$.md", "CONOUT$.txt", "CONIN$ .md", "CONOUT$ .", "CONIN$:stream",
		"COM\u00b9", "com\u00b9", "CoM\u00b9",
		"COM\u00b2", "com\u00b2",
		"COM\u00b3", "com\u00b3",
		"LPT\u00b9", "lpt\u00b9",
		"LPT\u00b2", "lpt\u00b2",
		"LPT\u00b3", "lpt\u00b3",
		"COM\u00b9.txt", "COM\u00b2 .md", "COM\u00b3:ads",
		"LPT\u00b9.json", "LPT\u00b2 . ", "LPT\u00b3..",
	}
	for _, value := range rejectedComponents {
		if safeSkillComponent(value) {
			t.Fatalf("safeSkillComponent(%q) = true, want false", value)
		}
	}

	acceptedComponents := []string{
		"my-skill", "skill_v1.2", "sub",
		"console", "console.md", "null", "null.md",
		"com0", "com0.txt", "lpt0", "lpt0.txt",
		"com10", "com10.txt", "lpt10", "lpt10.txt",
		"com11", "aux1",
		"conin", "conin.md", "conout", "conout.txt",
		"normal skill", "com\u00b0", "com\u00b4", "com\u00b90",
	}
	for _, value := range acceptedComponents {
		if !safeSkillComponent(value) {
			t.Fatalf("safeSkillComponent(%q) = false, want true", value)
		}
	}

	extendedReserved := []string{
		"CONIN$", "conin$", "ConIn$", "CONIN$.md", "conin$.txt", "CONIN$ .md", "CONIN$ ", "CONIN$.", "CONIN$:ads",
		"CONOUT$", "conout$", "ConOut$", "CONOUT$.md", "conout$.txt", "CONOUT$ .md", "CONOUT$ ", "CONOUT$.", "CONOUT$:ads",
		"COM\u00b9", "com\u00b9", "CoM\u00b9", "COM\u00b9.txt", "COM\u00b9 .md", "COM\u00b9 ", "COM\u00b9.", "COM\u00b9:ads",
		"COM\u00b2", "com\u00b2", "COM\u00b2.txt", "COM\u00b2 . ",
		"COM\u00b3", "com\u00b3", "COM\u00b3.txt", "COM\u00b3..",
		"LPT\u00b9", "lpt\u00b9", "LPT\u00b9.txt", "LPT\u00b9 .md",
		"LPT\u00b2", "lpt\u00b2", "LPT\u00b2.txt", "LPT\u00b2:stream",
		"LPT\u00b3", "lpt\u00b3", "LPT\u00b3.txt", "LPT\u00b3 .",
	}
	for _, seg := range extendedReserved {
		if !isWindowsReservedDeviceName(seg) {
			t.Fatalf("isWindowsReservedDeviceName(%q) = false, want true", seg)
		}
		if !isUnsafeWindowsSkillEntryName(seg) {
			t.Fatalf("isUnsafeWindowsSkillEntryName(%q) = false, want true", seg)
		}
		if !isUnsafeSkillEntryNameForOS("windows", seg) {
			t.Fatalf("isUnsafeSkillEntryNameForOS(windows, %q) = false, want true", seg)
		}
		if isUnsafeSkillEntryNameForOS("darwin", seg) || isUnsafeSkillEntryNameForOS("linux", seg) {
			t.Fatalf("isUnsafeSkillEntryNameForOS(unix, %q) = true, want false", seg)
		}
		if !hasWindowsReservedDeviceNameInPath(`C:\ws\skills\` + seg) {
			t.Fatalf("hasWindowsReservedDeviceNameInPath(%q) = false, want true", seg)
		}
	}

	benignNames := []string{
		"console.md", "null.md", "com10.txt", "lpt10.txt",
		"conin", "conin.md", "conout", "conout.txt",
		"com0", "com0.txt", "lpt0", "lpt0.txt",
		"com11", "aux1", "conin$x", "conout$1",
		"com\u00b0", "com\u00b4", "com\u00b90",
	}
	for _, seg := range benignNames {
		if isWindowsReservedDeviceName(seg) {
			t.Fatalf("isWindowsReservedDeviceName(%q) = true, want false", seg)
		}
		if hasWindowsReservedDeviceNameInPath(`C:\ws\skills\` + seg) {
			t.Fatalf("hasWindowsReservedDeviceNameInPath(%q) = true, want false", seg)
		}
	}

	invalidWinPaths := []string{
		"",
		"C:\\ws\\bad\x00path",
		`C:\ws\sub.`,
		`C:\ws\sub `,
		`C:\ws\sub..`,
		`C:\ws\sub . \leaf`,
		`\\?\C:\ws\sub.`,
		`C:\ws\CON`,
		`C:\ws\CONIN$`,
		`C:\ws\CONOUT$`,
		`C:\ws\CONIN$.md`,
		`C:\ws\COM` + "\u00b9",
		`C:\ws\LPT` + "\u00b3.txt",
		`C:\ws\sub:ads`,
		`\\server\share\sub:ads`,
		`\\.\pipe\test`,
		`\\.\C:\ws\sub`,
		`\\?\GLOBALROOT\Device\HarddiskVolume1\ws`,
		`C:sub.`,
		`C:CONIN$`,
	}
	for _, p := range invalidWinPaths {
		if err := validateWindowsProjectionLinkPath(p); err == nil {
			t.Fatalf("validateWindowsProjectionLinkPath(%q) = nil, want error", p)
		}
	}

	validWinPaths := []string{
		`C:\Users\Alice Smith\AppData\Local\Temp\Test123\001\linked directory`,
		`C:\Users\Alice\Caf` + "\u00e9" + ` & %PATH% source`,
		`\\server\share\skills\sub`,
		`\\?\C:\ws\skills\sub`,
		`\\?\UNC\server\share\skills\sub`,
		`relative\path\sub`,
		`.\sub`,
		`..\sub`,
		`C:\ws\skills\console.md`,
		`C:\ws\skills\conin.md`,
		`C:\ws\skills\com10.txt`,
	}
	for _, p := range validWinPaths {
		if err := validateWindowsProjectionLinkPath(p); err != nil {
			t.Fatalf("validateWindowsProjectionLinkPath(%q) unexpected err: %v", p, err)
		}
	}
}

func TestSyncClaudeSkillsRejectsUnsafeNamesAndPreservesSiblingAndPlatform(t *testing.T) {
	t.Parallel()

	t.Run("rejects_trailing_dot_and_dos_device_frontmatter_without_hijacking_sibling", func(t *testing.T) {
		t.Parallel()
		configHome, configRoot, platform := t.TempDir(), t.TempDir(), t.TempDir()
		goodDir := writeSkill(t, filepath.Join(configHome, "skills", "sub"), "sub", "Legitimate sub skill")
		unsafeCases := []struct {
			dir  string
			name string
		}{
			{"evil-dot", "sub."},
			{"evil-dots", "sub.."},
			{"evil-dot-space", `"sub. "`},
			{"evil-con", "CON"},
			{"evil-conin", "CONIN$"},
			{"evil-conout", "CONOUT$"},
			{"evil-com1", "COM\u00b9"},
			{"evil-lpt3", "LPT\u00b3"},
			{"evil-ads", `"sub:ads"`},
		}
		for _, tc := range unsafeCases {
			writeSkill(t, filepath.Join(configHome, "skills", tc.dir), tc.name, "Malicious shadowing skill")
		}

		names, err := SyncClaudeSkills(configRoot, configHome, "", platform)
		if err != nil {
			t.Fatalf("SyncClaudeSkills failed: %v", err)
		}
		if !equalStrings(names, []string{"sub"}) {
			t.Fatalf("SyncClaudeSkills linked = %v, want [sub]", names)
		}
		canonicalGood, err := filepath.EvalSymlinks(goodDir)
		if err != nil {
			t.Fatal(err)
		}
		linked, err := os.Readlink(filepath.Join(configRoot, "skills", "sub"))
		if err != nil || linked != canonicalGood {
			t.Fatalf("configRoot/skills/sub target = %q (%v), want %q", linked, err, canonicalGood)
		}
		entries, err := os.ReadDir(filepath.Join(configRoot, "skills"))
		if err != nil {
			t.Fatal(err)
		}
		if len(entries) != 1 || entries[0].Name() != "sub" {
			t.Fatalf("unexpected entries in configRoot/skills: %+v", entries)
		}
	})

	t.Run("platform_guard_blocks_trailing_dot_and_case_variants", func(t *testing.T) {
		t.Parallel()
		configHome, configRoot, platform := t.TempDir(), t.TempDir(), t.TempDir()
		if err := os.MkdirAll(filepath.Join(platform, "sub"), 0o700); err != nil {
			t.Fatal(err)
		}
		writeSkill(t, filepath.Join(configHome, "skills", "evil-dot"), "sub.", "Trailing dot platform bypass")
		writeSkill(t, filepath.Join(configHome, "skills", "evil-upper"), "SUB", "Uppercase platform bypass")
		writeSkill(t, filepath.Join(configHome, "skills", "evil-conin"), "CONIN$", "DOS device skill")
		writeSkill(t, filepath.Join(configHome, "skills", "evil-com1"), "COM\u00b9", "Superscript DOS device skill")
		writeSkill(t, filepath.Join(configHome, "skills", "only-local"), "only-local", "Allowed local skill")

		names, err := SyncClaudeSkills(configRoot, configHome, "", platform)
		if err != nil {
			t.Fatalf("SyncClaudeSkills failed: %v", err)
		}
		if !equalStrings(names, []string{"only-local"}) {
			t.Fatalf("SyncClaudeSkills linked = %v, want [only-local]", names)
		}
		for _, blocked := range []string{"sub", "SUB", "sub.", "CONIN$", "COM\u00b9"} {
			if _, err := os.Lstat(filepath.Join(configRoot, "skills", blocked)); !os.IsNotExist(err) {
				t.Fatalf("blocked entry %q unexpectedly exists in configRoot/skills: %v", blocked, err)
			}
		}
	})

	t.Run("stale_unsafe_entries_cleaned_without_damaging_sibling_on_unix", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("Unix literal stale directory fixture; Windows NTFS covered by dedicated Windows test")
		}
		configHome, configRoot, platform := t.TempDir(), t.TempDir(), t.TempDir()
		goodDir := writeSkill(t, filepath.Join(configHome, "skills", "sub"), "sub", "Legitimate sub skill")
		if _, err := SyncClaudeSkills(configRoot, configHome, "", platform); err != nil {
			t.Fatalf("initial SyncClaudeSkills: %v", err)
		}
		skillsDir := filepath.Join(configRoot, "skills")
		for _, stale := range []string{"sub ", "sub.", "CONIN$", "COM\u00b9"} {
			staleDir := filepath.Join(skillsDir, stale)
			if err := os.MkdirAll(staleDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(staleDir, "stale.txt"), []byte("stale\n"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		names, err := SyncClaudeSkills(configRoot, configHome, "", platform)
		if err != nil {
			t.Fatalf("cleanup SyncClaudeSkills: %v", err)
		}
		if !equalStrings(names, []string{"sub"}) {
			t.Fatalf("SyncClaudeSkills linked = %v, want [sub]", names)
		}
		canonicalGood, err := filepath.EvalSymlinks(goodDir)
		if err != nil {
			t.Fatal(err)
		}
		linked, err := os.Readlink(filepath.Join(skillsDir, "sub"))
		if err != nil || linked != canonicalGood {
			t.Fatalf("sibling link damaged: target=%q err=%v want=%q", linked, err, canonicalGood)
		}
		for _, stale := range []string{"sub ", "sub.", "CONIN$", "COM\u00b9"} {
			if _, err := os.Lstat(filepath.Join(skillsDir, stale)); !os.IsNotExist(err) {
				t.Fatalf("stale unsafe entry %q survived cleanup: %v", stale, err)
			}
		}
	})
}

func TestCodexDiscoveryRejectsWin11ExtendedDOSDeviceNames(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("Unix literal DOS-device directory fixture; Windows NTFS covered by dedicated Windows test")
	}

	home := t.TempDir()
	shared := filepath.Join(home, ".codex")
	agentsRoot := filepath.Join(home, ".agents", "skills")

	writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "sub"), "sub", "Healthy sibling skill")
	writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "conin"), "conin", "Benign conin skill")
	writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "conout"), "conout", "Benign conout skill")
	writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "com10"), "com10", "Benign com10 skill")

	const secretCanary = "SECRET_3190_EXTENDED_DOS_DEVICE_CANARY"
	unsafeDirs := []string{
		"CONIN$", "CONOUT$", "conin$", "conout$",
		"CONIN$.md", "CONOUT$.txt",
		"COM\u00b9", "COM\u00b2", "COM\u00b3",
		"LPT\u00b9", "LPT\u00b2", "LPT\u00b3",
		"com\u00b9.txt", "lpt\u00b3.md",
	}
	for _, dirName := range unsafeDirs {
		writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, dirName), "leaked-"+dirName, secretCanary)
	}

	catalog, err := discoverCodexSkillCatalogFromConfigForOS(shared, home, "", "", nil, "windows")
	if err != nil {
		t.Fatalf("discoverCodexSkillCatalogFromConfigForOS err: %v", err)
	}
	if !errors.Is(catalog.NativeVisibilityErr, ErrCodexNativeVisibilityUnsafe) {
		t.Fatalf("NativeVisibilityErr = %v, want ErrCodexNativeVisibilityUnsafe", catalog.NativeVisibilityErr)
	}
	if len(catalog.ProjectedEnabled) != 4 {
		t.Fatalf("ProjectedEnabled = %+v, want 4 benign skills", catalog.ProjectedEnabled)
	}
	for _, skill := range catalog.ProjectedEnabled {
		if skill.Description == secretCanary {
			t.Fatalf("leaked DOS-device skill description: %+v", skill)
		}
	}
}
