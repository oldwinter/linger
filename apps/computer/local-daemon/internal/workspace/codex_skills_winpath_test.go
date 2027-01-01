package workspace

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestCodexWin32ExtendedPathFormattingAndRoundTrip(t *testing.T) {
	t.Parallel()

	exact248 := `C:\` + strings.Repeat("a", 245)
	if len(exact248) != 248 {
		t.Fatalf("exact248 len = %d, want 248", len(exact248))
	}
	over248 := `C:\` + strings.Repeat("b", 260)

	cases := []struct {
		name      string
		in        string
		wantExt   string
		wantStrip string
	}{
		{"short_drive_root", `C:\`, `\\?\C:\`, `C:\`},
		{"short_under_248", `C:\ws\sub`, `\\?\C:\ws\sub`, `C:\ws\sub`},
		{"short_trailing_space", `C:\ws\sub `, `\\?\C:\ws\sub `, `C:\ws\sub `},
		{"short_trailing_dot", `C:\ws\sub.`, `\\?\C:\ws\sub.`, `C:\ws\sub.`},
		{"short_trailing_double_dot", `C:\ws\sub..`, `\\?\C:\ws\sub..`, `C:\ws\sub..`},
		{"short_trailing_space_dot_space", `C:\ws\sub . `, `\\?\C:\ws\sub . `, `C:\ws\sub . `},
		{"short_trailing_dot_space", `C:\ws\sub. `, `\\?\C:\ws\sub. `, `C:\ws\sub. `},
		{"exact_248", exact248, `\\?\` + exact248, exact248},
		{"over_248", over248, `\\?\` + over248, over248},
		{"unc_share_dir", `\\server\share\skills\sub `, `\\?\UNC\server\share\skills\sub `, `\\server\share\skills\sub `},
		{"unc_forward_slashes", `//server/share/skills`, `\\?\UNC\server\share\skills`, `\\server\share\skills`},
		{"already_extended_drive", `\\?\C:\ws\sub `, `\\?\C:\ws\sub `, `C:\ws\sub `},
		{"already_extended_unc", `\\?\UNC\server\share\skills`, `\\?\UNC\server\share\skills`, `\\server\share\skills`},
		{"already_extended_unc_lowercase", `\\?\unc\server\share\skills`, `\\?\UNC\server\share\skills`, `\\server\share\skills`},
		{"already_extended_forward_slashes", `//?/C:/ws/sub.`, `\\?\C:\ws\sub.`, `C:\ws\sub.`},
	}

	for _, tc := range cases {
		t.Run("valid/"+tc.name, func(t *testing.T) {
			t.Parallel()
			gotExt, err := formatWin32ExtendedPath(tc.in)
			if err != nil {
				t.Fatalf("formatWin32ExtendedPath(%q) unexpected err: %v", tc.in, err)
			}
			if gotExt != tc.wantExt {
				t.Fatalf("formatWin32ExtendedPath(%q) = %q, want %q", tc.in, gotExt, tc.wantExt)
			}
			if strings.HasPrefix(gotExt, `\\?\`+`\\?\`) {
				t.Fatalf("formatWin32ExtendedPath(%q) double-prefixed: %q", tc.in, gotExt)
			}
			gotStrip, err := normalizeWindowsFinalPath(gotExt)
			if err != nil {
				t.Fatalf("normalizeWindowsFinalPath(%q) unexpected err: %v", gotExt, err)
			}
			if gotStrip != tc.wantStrip {
				t.Fatalf("normalizeWindowsFinalPath(%q) = %q, want %q", gotExt, gotStrip, tc.wantStrip)
			}
		})
	}

	invalid := []string{
		"",
		"C:\\ws\\bad\x00path",
		`\\.\pipe\test`,
		`\\.\C:\ws`,
		`\\?\`,
		`\\?\GLOBALROOT\Device\HarddiskVolume1\ws`,
		`\\?\Volume{12345678-1234-1234-1234-1234567890ab}\ws`,
		`C:\ws\skill:ads`,
		`\\?\C:\ws\skill:ads`,
		`\\server\share\skill:ads`,
		`\\?\UNC\server`,
		`\\?\UNC\..\share\dir`,
		`\\server`,
		`\\\server\share`,
		`relative\sub `,
		`\rooted\sub `,
		`C:drive-relative`,
	}
	for _, bad := range invalid {
		if got, err := formatWin32ExtendedPath(bad); err == nil {
			t.Fatalf("formatWin32ExtendedPath(%q) unexpectedly accepted %q", bad, got)
		}
	}

	mockWD := func() (string, error) { return `C:\work\repo`, nil }
	mockDriveWD := func(spec string) (string, error) {
		if spec == `D:.` {
			return `D:\skills`, nil
		}
		return "", errors.New("unexpected drive spec: " + spec)
	}
	failWD := func() (string, error) { return "", errors.New("getwd must not run for absolute path") }

	relCases := []struct {
		raw     string
		getwd   func() (string, error)
		driveWD func(string) (string, error)
		want    string
	}{
		{`C:\ws\sub . `, failWD, nil, `\\?\C:\ws\sub . `},
		{`sub `, mockWD, nil, `\\?\C:\work\repo\sub `},
		{`.\sub..`, mockWD, nil, `\\?\C:\work\repo\sub..`},
		{`\dir\sub. `, mockWD, nil, `\\?\C:\dir\sub. `},
		{`D:sub.`, nil, mockDriveWD, `\\?\D:\skills\sub.`},
		{`D:`, nil, mockDriveWD, `\\?\D:\skills`},
	}
	for _, tc := range relCases {
		got, err := resolveWin32ExtendedPathWithWD(tc.raw, tc.getwd, tc.driveWD)
		if err != nil || got != tc.want {
			t.Fatalf("resolveWin32ExtendedPathWithWD(%q) = (%q, %v), want (%q, nil)", tc.raw, got, err, tc.want)
		}
	}
}

func TestCodexWin32UnsafeEntryNameValidation(t *testing.T) {
	t.Parallel()

	trailingVariants := []string{"sub ", "sub.", "sub..", "sub . ", "sub. ", "...", ". ", ".. ", " ", "a ."}
	for _, seg := range trailingVariants {
		if !hasWin32TrailingSpaceOrDotSegment(seg) {
			t.Fatalf("hasWin32TrailingSpaceOrDotSegment(%q) = false, want true", seg)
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
	}

	reservedDevices := []string{
		"CON", "con", "Con", "PRN", "prn", "AUX", "aux", "NUL", "nul",
		"CONIN", "conin", "CONOUT", "conout", "CONIN$", "conin$", "CONOUT$", "conout$",
		"COM0", "com0", "COM1", "com1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "com9",
		"LPT0", "lpt0", "LPT1", "lpt1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9", "lpt9",
		"CON.txt", "con.md", "nul.md", "NUL.a.b", "CON .txt", "PRN  .json", "AUX:stream",
		"com0.txt", "lpt0.txt", "conin.md", "conout.txt", " CON", " NUL", " COM1",
	}
	for _, seg := range reservedDevices {
		if !isWindowsReservedDeviceName(seg) {
			t.Fatalf("isWindowsReservedDeviceName(%q) = false, want true", seg)
		}
		if !isUnsafeWindowsSkillEntryName(seg) {
			t.Fatalf("isUnsafeWindowsSkillEntryName(%q) = false, want true", seg)
		}
		if !isUnsafeSkillEntryNameForOS("windows", seg) {
			t.Fatalf("isUnsafeSkillEntryNameForOS(windows, %q) = false, want true", seg)
		}
	}

	benignNames := []string{
		"sub", "review-helper", "console", "console.md", "connect", "connect.txt",
		"null", "null.json", "com10", "com10.txt",
		"lpt10", "lpt10.txt", "aux_helper", "aux_helper.md",
		"conin_log", "conout_log", "normal skill", "a.b.txt", ".agents",
	}
	for _, seg := range benignNames {
		if hasWin32TrailingSpaceOrDotSegment(seg) {
			t.Fatalf("hasWin32TrailingSpaceOrDotSegment(%q) = true, want false", seg)
		}
		if isWindowsReservedDeviceName(seg) {
			t.Fatalf("isWindowsReservedDeviceName(%q) = true, want false", seg)
		}
		if isUnsafeWindowsSkillEntryName(seg) {
			t.Fatalf("isUnsafeWindowsSkillEntryName(%q) = true, want false", seg)
		}
	}

	if !hasWin32TrailingSpaceOrDotInPath(`C:\ws\sub \leaf`) || !hasWin32TrailingSpaceOrDotInPath(`\\?\C:\ws\sub..`) {
		t.Fatal("hasWin32TrailingSpaceOrDotInPath missed trailing-space/dot path")
	}
	if hasWin32TrailingSpaceOrDotInPath(`C:\Users\Alice Smith\.agents\skills\sub`) {
		t.Fatal("hasWin32TrailingSpaceOrDotInPath falsely flagged benign path")
	}
}

func TestCodexDiscoveryWindowsLexicalGuardPreservesHealthySibling(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("Unix filesystem test creating literal trailing-space/dot and DOS-device directory fixtures")
	}

	t.Run("native_root_records_unsafe_and_keeps_only_healthy_sibling", func(t *testing.T) {
		t.Parallel()
		home := t.TempDir()
		shared := filepath.Join(home, ".codex")
		agentsRoot := filepath.Join(home, ".agents", "skills")

		healthyDir := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "sub"), "sub", "Harmless sibling sub skill")
		unsafeEntries := []string{"sub ", "sub.", "sub..", "sub . ", "sub. ", "con", "CON", "NUL", "COM1", "LPT9", "con.txt", "CON .txt"}
		for _, badName := range unsafeEntries {
			// Mirror the real Windows aliasing failure: identical skill name
			// and description under a lexicographically earlier path ("sub " < "sub\\").
			writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, badName), "sub", "Harmless sibling sub skill")
		}

		catalog, err := discoverCodexSkillCatalogFromConfigForOS(shared, home, "", "", nil, "windows")
		if err != nil {
			t.Fatalf("discoverCodexSkillCatalogFromConfigForOS err: %v", err)
		}
		if !errors.Is(catalog.NativeVisibilityErr, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("NativeVisibilityErr = %v, want ErrCodexNativeVisibilityUnsafe", catalog.NativeVisibilityErr)
		}
		if len(catalog.ProjectedEnabled) != 1 || len(catalog.Disabled) != 0 || len(catalog.SuppressedDuplicates) != 0 {
			t.Fatalf("unexpected catalog inventory: projected=%+v disabled=%+v dups=%+v",
				catalog.ProjectedEnabled, catalog.Disabled, catalog.SuppressedDuplicates)
		}
		canonicalHealthy, err := filepath.EvalSymlinks(healthyDir)
		if err != nil {
			t.Fatal(err)
		}
		got := catalog.ProjectedEnabled[0]
		wantPath := filepath.Join(filepath.Clean(canonicalHealthy), "SKILL.md")
		if got.Name != "sub" || got.Source != "user" || !got.Enabled || filepath.Clean(got.Path) != wantPath {
			t.Fatalf("healthy sibling skill corrupted: got=%+v wantPath=%q", got, wantPath)
		}
	})

	t.Run("non_native_root_keeps_sibling_and_blocks_nested_unsafe_subtree", func(t *testing.T) {
		t.Parallel()
		home := t.TempDir()
		shared := filepath.Join(home, ".codex")
		codexRoot := filepath.Join(shared, "skills")

		writeSyntheticCodexSkill(t, filepath.Join(codexRoot, "sub"), "sub", "Healthy codex skill")
		writeSyntheticCodexSkill(t, filepath.Join(codexRoot, "sub "), "sub", "Unsafe sibling trailing space")

		catalog, err := discoverCodexSkillCatalogFromConfigForOS(shared, home, "", "", nil, "windows")
		if err != nil {
			t.Fatalf("discoverCodexSkillCatalogFromConfigForOS err: %v", err)
		}
		if catalog.NativeVisibilityErr != nil {
			t.Fatalf("non-native sibling unsafe entry unexpectedly failed visibility: %v", catalog.NativeVisibilityErr)
		}
		if len(catalog.ProjectedEnabled) != 1 || filepath.Base(filepath.Dir(catalog.ProjectedEnabled[0].Path)) != "sub" {
			t.Fatalf("unexpected projected enabled: %+v", catalog.ProjectedEnabled)
		}

		// Placing an unsafe entry INSIDE the projected skill's own subtree
		// must fail visibility when projecting.
		if err := os.MkdirAll(filepath.Join(codexRoot, "sub", "nested "), 0o700); err != nil {
			t.Fatal(err)
		}
		catalogNested, err := discoverCodexSkillCatalogFromConfigForOS(shared, home, "", "", nil, "windows")
		if err != nil {
			t.Fatalf("discoverCodexSkillCatalogFromConfigForOS(nested) err: %v", err)
		}
		if !errors.Is(catalogNested.NativeVisibilityErr, ErrCodexNativeVisibilityUnsafe) {
			t.Fatalf("nested unsafe subtree NativeVisibilityErr = %v, want ErrCodexNativeVisibilityUnsafe", catalogNested.NativeVisibilityErr)
		}
	})
}
