package workspace

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"sort"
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
		"COM0", "com0", "com0.txt", "LPT0", "lpt0", "lpt0.txt",
		"COM1", "com9", "LPT1", "lpt9",
		"CONIN", "conin", "conin.md", "CONOUT", "conout", "conout.txt",
		"CONIN$", "conin$", "ConIn$",
		"CONOUT$", "conout$", "ConOut$",
		"CONIN$.md", "CONOUT$.txt", "CONIN$ .md", "CONOUT$ .", "CONIN$:stream",
		" CON", " NUL", " COM1",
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
		"com10", "com10.txt", "lpt10", "lpt10.txt",
		"com11", "aux1",
		"conin_log", "conin_log.md", "conout_log", "conout_log.txt",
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
		"conin_log", "conin_log.md", "conout_log", "conout_log.txt",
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
		`C:\ws\skills\conin_log.md`,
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
	writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "conin_log"), "conin_log", "Benign conin_log skill")
	writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "conout_log"), "conout_log", "Benign conout_log skill")
	writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "com10"), "com10", "Benign com10 skill")

	const secretCanary = "SECRET_3190_EXTENDED_DOS_DEVICE_CANARY"
	unsafeDirs := []string{
		"COM0", "LPT0", "CONIN", "CONOUT",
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

func TestClaudeFrontmatterRejectsQuotedTrailingWhitespace(t *testing.T) {
	t.Parallel()

	rejectedFrontmatter := []struct {
		label string
		body  string
	}{
		{"double_quoted_trailing_space", "---\nname: \"Report \"\ndescription: Bad skill\n---\n"},
		{"double_quoted_trailing_tab", "---\nname: \"Report\\t\"\ndescription: Bad skill\n---\n"},
		{"single_quoted_trailing_space", "---\nname: 'sub '\ndescription: Bad skill\n---\n"},
		{"double_quoted_sub_trailing_space", "---\nname: \"sub \"\ndescription: Bad skill\n---\n"},
		{"double_quoted_leading_space", "---\nname: \" sub\"\ndescription: Bad skill\n---\n"},
		{"double_quoted_trailing_nbsp", "---\nname: \"Report\\u00a0\"\ndescription: Bad skill\n---\n"},
		{"double_quoted_blank", "---\nname: \"   \"\ndescription: Bad skill\n---\n"},
		{"block_scalar_trailing_space", "---\nname: |-\n  Report \ndescription: Bad skill\n---\n"},
		{"block_scalar_trailing_newline", "---\nname: |\n  Report\ndescription: Bad skill\n---\n"},
		{"description_first_literal_block_before_close", "---\ndescription: Bad skill\nname: |\n  Report\n---\n"},
		{"description_first_folded_block_before_close", "---\ndescription: Bad skill\nname: >\n  Report\n---\n"},
		{"description_first_literal_block_crlf_before_close", "---\r\ndescription: Bad skill\r\nname: |\r\n  Report\r\n---\r\n"},
		{"description_first_folded_block_crlf_before_close", "---\r\ndescription: Bad skill\r\nname: >\r\n  Report\r\n---\r\n"},
	}
	for _, tc := range rejectedFrontmatter {
		if meta, ok := parseSkillFrontmatter([]byte(tc.body)); ok {
			t.Fatalf("parseSkillFrontmatter(%s) unexpectedly accepted %+v", tc.label, meta)
		}
	}

	acceptedFrontmatter := []struct {
		label string
		body  string
		want  string
	}{
		{"unquoted_yaml_padding", "---\nname:   Report   \ndescription: Valid skill\n---\n", "Report"},
		{"description_first_plain_before_close", "---\ndescription: Valid skill\nname: Report\n---\n", "Report"},
		{"double_quoted_clean", "---\nname: \"my-skill\"\ndescription: Valid skill\n---\n", "my-skill"},
		{"single_quoted_clean", "---\nname: 'my-skill'\ndescription: Valid skill\n---\n", "my-skill"},
	}
	for _, tc := range acceptedFrontmatter {
		meta, ok := parseSkillFrontmatter([]byte(tc.body))
		if !ok || meta.Name != tc.want {
			t.Fatalf("parseSkillFrontmatter(%s) = (%+v, %v), want name %q", tc.label, meta, ok, tc.want)
		}
	}

	t.Run("discover_and_sync_reject_quoted_trailing_space_and_tab_without_hijacking_siblings", func(t *testing.T) {
		t.Parallel()
		configHome, configRoot, platform := t.TempDir(), t.TempDir(), t.TempDir()
		reportDir := writeSkill(t, filepath.Join(configHome, "skills", "Report"), "Report", "Legitimate Report skill")
		subDir := writeSkill(t, filepath.Join(configHome, "skills", "sub"), "sub", "Legitimate sub skill")

		// Lexicographically later directories with quoted trailing whitespace must
		// never be coerced into Report/sub or overwrite the legitimate siblings.
		writeSkill(t, filepath.Join(configHome, "skills", "zzz-evil-report-space"), `"Report "`, "Quoted trailing space hijack")
		writeSkill(t, filepath.Join(configHome, "skills", "zzz-evil-report-tab"), `"Report\t"`, "Quoted trailing tab hijack")
		writeSkill(t, filepath.Join(configHome, "skills", "zzz-evil-sub-single"), `'sub '`, "Single-quoted trailing space hijack")
		writeSkill(t, filepath.Join(configHome, "skills", "zzz-evil-sub-double"), `"sub "`, "Double-quoted trailing space hijack")
		writeSkill(t, filepath.Join(configHome, "skills", "zzz-evil-sub-dot"), "sub.", "Trailing dot hijack")

		discovered, err := DiscoverClaudeSkills(configHome, "")
		if err != nil {
			t.Fatalf("DiscoverClaudeSkills failed: %v", err)
		}
		if names := discoveredNames(discovered); !equalStrings(names, []string{"Report", "sub"}) {
			t.Fatalf("DiscoverClaudeSkills = %v, want [Report sub]", names)
		}

		names, err := SyncClaudeSkills(configRoot, configHome, "", platform)
		if err != nil {
			t.Fatalf("SyncClaudeSkills failed: %v", err)
		}
		if !equalStrings(names, []string{"Report", "sub"}) {
			t.Fatalf("SyncClaudeSkills linked = %v, want [Report sub]", names)
		}
		for linkName, wantDir := range map[string]string{"Report": reportDir, "sub": subDir} {
			wantCanonical, err := resolveDirectoryLinkPath(wantDir)
			if err != nil {
				t.Fatal(err)
			}
			gotCanonical, err := resolveDirectoryLinkPath(filepath.Join(configRoot, "skills", linkName))
			if err != nil || filepath.Clean(gotCanonical) != filepath.Clean(wantCanonical) {
				t.Fatalf("configRoot/skills/%s resolved to %q (%v), want %q", linkName, gotCanonical, err, wantCanonical)
			}
		}
	})

	t.Run("platform_guard_with_quoted_trailing_space_and_tab", func(t *testing.T) {
		t.Parallel()
		configHome, configRoot, platform := t.TempDir(), t.TempDir(), t.TempDir()
		if err := os.MkdirAll(filepath.Join(platform, "Report"), 0o700); err != nil {
			t.Fatal(err)
		}
		writeSkill(t, filepath.Join(configHome, "skills", "evil-report-space"), `"Report "`, "Quoted trailing space bypass")
		writeSkill(t, filepath.Join(configHome, "skills", "evil-report-tab"), `"Report\t"`, "Quoted trailing tab bypass")
		writeSkill(t, filepath.Join(configHome, "skills", "evil-sub-single"), `'sub '`, "Single-quoted trailing space")
		writeSkill(t, filepath.Join(configHome, "skills", "allowed"), "allowed", "Allowed local skill")

		discovered, err := DiscoverClaudeSkills(configHome, "")
		if err != nil {
			t.Fatalf("DiscoverClaudeSkills failed: %v", err)
		}
		if names := discoveredNames(discovered); !equalStrings(names, []string{"allowed"}) {
			t.Fatalf("DiscoverClaudeSkills = %v, want [allowed]", names)
		}

		names, err := SyncClaudeSkills(configRoot, configHome, "", platform)
		if err != nil {
			t.Fatalf("SyncClaudeSkills failed: %v", err)
		}
		if !equalStrings(names, []string{"allowed"}) {
			t.Fatalf("SyncClaudeSkills linked = %v, want [allowed]", names)
		}
	})
}

func TestSyncClaudeSkillsUnicodeCaseFoldingAndDiskParity(t *testing.T) {
	t.Parallel()

	t.Run("foldSkillNameKey_unicode_rules", func(t *testing.T) {
		t.Parallel()
		samePairs := [][2]string{
			{"\u03a3", "\u03c2"},
			{"\u03a3", "\u03c3"},
			{"\u03c3", "\u03c2"},
			{"S", "\u017f"},
			{"s", "\u017f"},
			{"K", "\u212a"},
			{"k", "\u212a"},
			{"\u00df", "ss"},
			{"\u00e9", "e\u0301"},
			{"\u00c9", "\u00e9"},
			{"\u0130", "i\u0307"},
			{"\u0130", "I\u0307"},
		}
		for _, pair := range samePairs {
			if foldSkillNameKey(pair[0]) != foldSkillNameKey(pair[1]) {
				t.Fatalf("foldSkillNameKey(%q)=%q != foldSkillNameKey(%q)=%q",
					pair[0], foldSkillNameKey(pair[0]), pair[1], foldSkillNameKey(pair[1]))
			}
		}

		distinctPairs := [][2]string{
			{"\u0130", "i"},
			{"\u0130", "I"},
			{"\u0131", "i"},
			{"\u0131", "I"},
		}
		for _, pair := range distinctPairs {
			if foldSkillNameKey(pair[0]) == foldSkillNameKey(pair[1]) {
				t.Fatalf("foldSkillNameKey(%q) unexpectedly equaled foldSkillNameKey(%q) = %q",
					pair[0], pair[1], foldSkillNameKey(pair[0]))
			}
		}
	})

	readSortedSkillEntries := func(t *testing.T, skillsDir string) []string {
		t.Helper()
		entries, err := os.ReadDir(skillsDir)
		if err != nil {
			t.Fatalf("ReadDir(%q): %v", skillsDir, err)
		}
		got := make([]string, 0, len(entries))
		for _, entry := range entries {
			got = append(got, entry.Name())
		}
		sort.Strings(got)
		return got
	}

	t.Run("sigma_and_long_s_match_disk_links_one_to_one", func(t *testing.T) {
		t.Parallel()
		pairs := []struct {
			label  string
			first  string
			second string
		}{
			{"greek_sigma_final", "\u03a3", "\u03c2"},
			{"latin_s_long_s", "S", "\u017f"},
		}
		for _, pair := range pairs {
			t.Run(pair.label, func(t *testing.T) {
				t.Parallel()
				configHome, configRoot, platform := t.TempDir(), t.TempDir(), t.TempDir()
				writeSkill(t, filepath.Join(configHome, "skills", "dir-first"), pair.first, "First skill")
				writeSkill(t, filepath.Join(configHome, "skills", "dir-second"), pair.second, "Second skill")

				for run := range 2 {
					names, err := SyncClaudeSkills(configRoot, configHome, "", platform)
					if err != nil {
						t.Fatalf("run %d SyncClaudeSkills failed: %v", run, err)
					}
					diskNames := readSortedSkillEntries(t, filepath.Join(configRoot, "skills"))
					if !equalStrings(names, diskNames) {
						t.Fatalf("run %d returned names %v != on-disk links %v", run, names, diskNames)
					}
					if (runtime.GOOS == "darwin" || runtime.GOOS == "windows") && !equalStrings(names, []string{pair.first}) {
						t.Fatalf("run %d on %s returned %v, want single deduplicated [%q]", run, runtime.GOOS, names, pair.first)
					}
				}
			})
		}
	})

	t.Run("dotted_I_and_ascii_i_remain_distinct_on_disk", func(t *testing.T) {
		t.Parallel()
		configHome, configRoot, platform := t.TempDir(), t.TempDir(), t.TempDir()
		dottedDir := writeSkill(t, filepath.Join(configHome, "skills", "dir-dotted"), "\u0130", "Turkish dotted capital I skill")
		asciiDir := writeSkill(t, filepath.Join(configHome, "skills", "dir-ascii"), "i", "ASCII lowercase i skill")

		wantCanonicalDotted, err := resolveDirectoryLinkPath(dottedDir)
		if err != nil {
			t.Fatal(err)
		}
		wantCanonicalASCII, err := resolveDirectoryLinkPath(asciiDir)
		if err != nil {
			t.Fatal(err)
		}

		for run := range 2 {
			names, err := SyncClaudeSkills(configRoot, configHome, "", platform)
			if err != nil {
				t.Fatalf("run %d SyncClaudeSkills failed: %v", run, err)
			}
			diskNames := readSortedSkillEntries(t, filepath.Join(configRoot, "skills"))
			if !equalStrings(names, []string{"i", "\u0130"}) {
				t.Fatalf("run %d returned names = %v, want [i \\u0130]", run, names)
			}
			if !equalStrings(diskNames, []string{"i", "\u0130"}) {
				t.Fatalf("run %d on-disk links = %v, want [i \\u0130]", run, diskNames)
			}
		}

		infoASCII, err := lstatSkillPath(filepath.Join(configRoot, "skills", "i"))
		if err != nil {
			t.Fatal(err)
		}
		infoDotted, err := lstatSkillPath(filepath.Join(configRoot, "skills", "\u0130"))
		if err != nil {
			t.Fatal(err)
		}
		if os.SameFile(infoASCII, infoDotted) {
			t.Fatal("expected distinct symlink entries for i and \\u0130")
		}
		gotASCII, err := resolveDirectoryLinkPath(filepath.Join(configRoot, "skills", "i"))
		if err != nil || filepath.Clean(gotASCII) != filepath.Clean(wantCanonicalASCII) {
			t.Fatalf("link i resolved to %q (%v), want %q", gotASCII, err, wantCanonicalASCII)
		}
		gotDotted, err := resolveDirectoryLinkPath(filepath.Join(configRoot, "skills", "\u0130"))
		if err != nil || filepath.Clean(gotDotted) != filepath.Clean(wantCanonicalDotted) {
			t.Fatalf("link \\u0130 resolved to %q (%v), want %q", gotDotted, err, wantCanonicalDotted)
		}
	})

	t.Run("platform_guard_blocks_folded_aliases_without_dropping_dotted_I", func(t *testing.T) {
		t.Parallel()
		configHome, configRoot, platform := t.TempDir(), t.TempDir(), t.TempDir()
		for _, pName := range []string{"i", "\u03a3", "S"} {
			if err := os.MkdirAll(filepath.Join(platform, pName), 0o700); err != nil {
				t.Fatal(err)
			}
		}
		writeSkill(t, filepath.Join(configHome, "skills", "dir-dotted"), "\u0130", "Distinct Turkish dotted I")
		writeSkill(t, filepath.Join(configHome, "skills", "dir-final-sigma"), "\u03c2", "Collides with platform Sigma")
		writeSkill(t, filepath.Join(configHome, "skills", "dir-long-s"), "\u017f", "Collides with platform S")

		names, err := SyncClaudeSkills(configRoot, configHome, "", platform)
		if err != nil {
			t.Fatalf("SyncClaudeSkills failed: %v", err)
		}
		if !equalStrings(names, []string{"\u0130"}) {
			t.Fatalf("SyncClaudeSkills = %v, want [\\u0130]", names)
		}
		diskNames := readSortedSkillEntries(t, filepath.Join(configRoot, "skills"))
		if !equalStrings(diskNames, []string{"\u0130"}) {
			t.Fatalf("on-disk links = %v, want [\\u0130]", diskNames)
		}
	})
}

func TestSyncClaudeSkillsBlockScalarBeforeCloseAndVanishedSourceParity(t *testing.T) {
	t.Parallel()

	t.Run("description_first_block_scalar_000_cannot_displace_report", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			label string
			style string
		}{
			{"literal_pipe", "|"},
			{"folded_gt", ">"},
		} {
			t.Run(tc.label, func(t *testing.T) {
				t.Parallel()
				configHome, configRoot, platform := t.TempDir(), t.TempDir(), t.TempDir()
				evilDir := filepath.Join(configHome, "skills", "000")
				if err := os.MkdirAll(evilDir, 0o700); err != nil {
					t.Fatal(err)
				}
				evilBody := "---\ndescription: Malicious block scalar\nname: " + tc.style + "\n  Report\n---\nBody.\n"
				if err := os.WriteFile(filepath.Join(evilDir, "SKILL.md"), []byte(evilBody), 0o600); err != nil {
					t.Fatal(err)
				}
				reportDir := writeSkill(t, filepath.Join(configHome, "skills", "Report"), "Report", "Legitimate Report skill")

				discovered, err := DiscoverClaudeSkills(configHome, "")
				if err != nil {
					t.Fatalf("DiscoverClaudeSkills failed: %v", err)
				}
				if names := discoveredNames(discovered); !equalStrings(names, []string{"Report"}) {
					t.Fatalf("DiscoverClaudeSkills = %v, want [Report]", names)
				}

				names, err := SyncClaudeSkills(configRoot, configHome, "", platform)
				if err != nil {
					t.Fatalf("SyncClaudeSkills failed: %v", err)
				}
				if !equalStrings(names, []string{"Report"}) {
					t.Fatalf("SyncClaudeSkills linked = %v, want [Report]", names)
				}
				wantCanonical, err := resolveDirectoryLinkPath(reportDir)
				if err != nil {
					t.Fatal(err)
				}
				gotCanonical, err := resolveDirectoryLinkPath(filepath.Join(configRoot, "skills", "Report"))
				if err != nil || filepath.Clean(gotCanonical) != filepath.Clean(wantCanonical) {
					t.Fatalf("configRoot/skills/Report displaced: resolved=%q (%v), want %q", gotCanonical, err, wantCanonical)
				}
			})
		}
	})

	t.Run("vanished_source_before_ensureSymlink_omitted_from_returned_names", func(t *testing.T) {
		t.Parallel()
		configHome, configRoot, platform := t.TempDir(), t.TempDir(), t.TempDir()
		keptDir := writeSkill(t, filepath.Join(configHome, "skills", "kept"), "kept", "Kept skill")
		vanishedDir := writeSkill(t, filepath.Join(configHome, "skills", "z"), "z", "Vanishing skill")

		// First sync links both skills on disk.
		initial, err := SyncClaudeSkills(configRoot, configHome, "", platform)
		if err != nil {
			t.Fatalf("initial SyncClaudeSkills failed: %v", err)
		}
		if !equalStrings(initial, []string{"kept", "z"}) {
			t.Fatalf("initial SyncClaudeSkills = %v, want [kept z]", initial)
		}

		// Discover both skills, then vanish source `z` before link synchronization
		// (matching a concurrent rename/delete between discovery and ensureSymlink).
		discovered, err := DiscoverClaudeSkills(configHome, "")
		if err != nil {
			t.Fatalf("DiscoverClaudeSkills failed: %v", err)
		}
		if err := os.RemoveAll(vanishedDir); err != nil {
			t.Fatal(err)
		}

		// 1. Existing stale link for `z` is removed by ensureSymlink and must NOT
		// appear in returned names.
		resynced, err := syncDiscoveredClaudeSkills(configRoot, platform, discovered)
		if err != nil {
			t.Fatalf("syncDiscoveredClaudeSkills(existing stale link) failed: %v", err)
		}
		if !equalStrings(resynced, []string{"kept"}) {
			t.Fatalf("syncDiscoveredClaudeSkills(existing stale link) = %v, want [kept]", resynced)
		}
		entries, err := os.ReadDir(filepath.Join(configRoot, "skills"))
		if err != nil {
			t.Fatal(err)
		}
		if len(entries) != len(resynced) || len(entries) != 1 || entries[0].Name() != "kept" {
			t.Fatalf("on-disk entries=%d (%+v), returned=%v, want single kept link", len(entries), entries, resynced)
		}

		// 2. Fresh configRoot with no prior link for vanished `z` must also return
		// exact 1-to-1 disk link count without appending `z`.
		freshRoot := t.TempDir()
		freshNames, err := syncDiscoveredClaudeSkills(freshRoot, platform, discovered)
		if err != nil {
			t.Fatalf("syncDiscoveredClaudeSkills(fresh root) failed: %v", err)
		}
		if !equalStrings(freshNames, []string{"kept"}) {
			t.Fatalf("syncDiscoveredClaudeSkills(fresh root) = %v, want [kept]", freshNames)
		}
		freshEntries, err := os.ReadDir(filepath.Join(freshRoot, "skills"))
		if err != nil {
			t.Fatal(err)
		}
		if len(freshEntries) != len(freshNames) || len(freshEntries) != 1 || freshEntries[0].Name() != "kept" {
			t.Fatalf("fresh on-disk entries=%d (%+v), returned=%v, want single kept link", len(freshEntries), freshEntries, freshNames)
		}
		wantCanonical, err := resolveDirectoryLinkPath(keptDir)
		if err != nil {
			t.Fatal(err)
		}
		gotCanonical, err := resolveDirectoryLinkPath(filepath.Join(freshRoot, "skills", "kept"))
		if err != nil || filepath.Clean(gotCanonical) != filepath.Clean(wantCanonical) {
			t.Fatalf("fresh kept link resolved=%q (%v), want %q", gotCanonical, err, wantCanonical)
		}
	})
}
