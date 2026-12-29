package localskills

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestFormatWin32ExtendedPathMatrix(t *testing.T) {
	t.Parallel()

	exact248 := `C:\` + strings.Repeat("a", 245)
	if len(exact248) != 248 {
		t.Fatalf("exact248 len = %d, want 248", len(exact248))
	}
	over248 := `C:\` + strings.Repeat("b", 260)

	valid := []struct {
		name string
		in   string
		want string
	}{
		{"drive_root_backslash", `C:\`, `\\?\C:\`},
		{"drive_root_slash", `C:/`, `\\?\C:\`},
		{"short_drive_path", `C:\ws\skill`, `\\?\C:\ws\skill`},
		{"short_trailing_space", `C:\ws\sub `, `\\?\C:\ws\sub `},
		{"short_trailing_dot", `C:\ws\sub.`, `\\?\C:\ws\sub.`},
		{"short_trailing_space_with_slash", `C:\ws\sub \`, `\\?\C:\ws\sub `},
		{"short_trailing_dot_with_slash", `C:\ws\sub./`, `\\?\C:\ws\sub.`},
		{"short_intermediate_trailing_space", `C:\ws\sub \leaf`, `\\?\C:\ws\sub \leaf`},
		{"lowercase_drive_letter", `d:\Users\alice\skills`, `\\?\d:\Users\alice\skills`},
		{"mixed_slashes_and_dots", `C:/ws/a/../b/./sub `, `\\?\C:\ws\b\sub `},
		{"exact_248_length", exact248, `\\?\` + exact248},
		{"over_248_length", over248, `\\?\` + over248},
		{"unc_share_root", `\\server\share`, `\\?\UNC\server\share`},
		{"unc_share_root_slash", `\\server\share\`, `\\?\UNC\server\share`},
		{"unc_subdir", `\\server\share\dir\skill`, `\\?\UNC\server\share\dir\skill`},
		{"unc_trailing_space", `\\server\share\sub `, `\\?\UNC\server\share\sub `},
		{"unc_forward_slashes", `//server/share/dir`, `\\?\UNC\server\share\dir`},
		{"already_extended_drive_root", `\\?\C:\`, `\\?\C:\`},
		{"already_extended_drive_trailing_space", `\\?\C:\ws\sub `, `\\?\C:\ws\sub `},
		{"already_extended_forward_slashes", `//?/C:/ws/sub `, `\\?\C:\ws\sub `},
		{"already_extended_unc", `\\?\UNC\server\share\dir`, `\\?\UNC\server\share\dir`},
		{"already_extended_unc_lowercase", `\\?\unc\server\share\dir`, `\\?\UNC\server\share\dir`},
		{"already_extended_unc_root", `\\?\UNC\server\share\`, `\\?\UNC\server\share`},
	}

	for _, tc := range valid {
		t.Run("valid/"+tc.name, func(t *testing.T) {
			t.Parallel()
			got, err := formatWin32ExtendedPath(tc.in)
			if err != nil {
				t.Fatalf("formatWin32ExtendedPath(%q) unexpected err: %v", tc.in, err)
			}
			if got != tc.want {
				t.Fatalf("formatWin32ExtendedPath(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}

	invalid := []struct {
		name string
		in   string
	}{
		{"empty", ""},
		{"nul_byte", "C:\\ws\\bad\x00path"},
		{"device_pipe", `\\.\pipe\test`},
		{"device_drive", `\\.\C:\ws`},
		{"device_root", `\\.`},
		{"bare_question", `\\?`},
		{"bare_extended_prefix", `\\?\`},
		{"globalroot", `\\?\GLOBALROOT\Device\HarddiskVolume1\ws`},
		{"volume_guid", `\\?\Volume{12345678-1234-1234-1234-1234567890ab}\ws`},
		{"extended_drive_relative", `\\?\C:rel`},
		{"extended_unc_missing_share", `\\?\UNC\server`},
		{"extended_unc_empty_share", `\\?\UNC\server\`},
		{"extended_unc_dotdot_server", `\\?\UNC\..\share\dir`},
		{"extended_unc_dotdot_share", `\\?\UNC\server\..\dir`},
		{"unc_missing_share", `\\server`},
		{"triple_backslash", `\\\server\share`},
		{"ads_drive", `C:\temp\skill:ads`},
		{"ads_extended_drive", `\\?\C:\temp\skill:ads`},
		{"ads_unc", `\\server\share\skill:ads`},
		{"ads_extended_unc", `\\?\UNC\server\share\skill:ads`},
		{"drive_only", `C:`},
		{"drive_relative", `C:rel\path`},
		{"rooted_no_drive", `\ws\sub `},
		{"relative_path", `ws\sub `},
		{"non_letter_drive", `1:\ws`},
		{"unc_wildcard_server", `\\srv*\share\dir`},
		{"unc_question_share", `\\srv\sh?\dir`},
	}

	for _, tc := range invalid {
		t.Run("invalid/"+tc.name, func(t *testing.T) {
			t.Parallel()
			if got, err := formatWin32ExtendedPath(tc.in); err == nil {
				t.Fatalf("formatWin32ExtendedPath(%q) unexpectedly accepted %q", tc.in, got)
			}
		})
	}
}

func TestResolveWin32ExtendedPathPreservesTrailingSpaceAndDotOnRelativeInputs(t *testing.T) {
	t.Parallel()

	mockWD := func() (string, error) { return `C:\work\repo`, nil }
	mockDriveWD := func(spec string) (string, error) {
		if spec == `D:.` {
			return `D:\data`, nil
		}
		return "", errors.New("unexpected drive spec: " + spec)
	}
	failWD := func() (string, error) { return "", errors.New("getwd must not be called for absolute path") }

	cases := []struct {
		name    string
		raw     string
		getwd   func() (string, error)
		driveWD func(string) (string, error)
		want    string
	}{
		{"abs_trailing_space_skips_getwd", `C:\ws\sub `, failWD, nil, `\\?\C:\ws\sub `},
		{"relative_trailing_space", `sub `, mockWD, nil, `\\?\C:\work\repo\sub `},
		{"relative_trailing_dot", `.\sub.\SKILL.md`, mockWD, nil, `\\?\C:\work\repo\sub.\SKILL.md`},
		{"rooted_without_drive_trailing_space", `\dir\sub `, mockWD, nil, `\\?\C:\dir\sub `},
		{"drive_relative_trailing_space", `D:sub `, nil, mockDriveWD, `\\?\D:\data\sub `},
		{"drive_relative_bare", `D:`, nil, mockDriveWD, `\\?\D:\data`},
		{"relative_from_drive_root", `sub `, func() (string, error) { return `C:\`, nil }, nil, `\\?\C:\sub `},
		{"rooted_from_unc_wd", `\sub `, func() (string, error) { return `\\srv\share\dir`, nil }, nil, `\\?\UNC\srv\share\sub `},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got, err := resolveWin32ExtendedPathWithWD(tc.raw, tc.getwd, tc.driveWD)
			if err != nil {
				t.Fatalf("resolveWin32ExtendedPathWithWD(%q) err: %v", tc.raw, err)
			}
			if got != tc.want {
				t.Fatalf("resolveWin32ExtendedPathWithWD(%q) = %q, want %q", tc.raw, got, tc.want)
			}
		})
	}

	for _, bad := range []string{"", "sub\x00name", "sub:ads", `D:sub:ads`, `\\.\pipe\x`} {
		if got, err := resolveWin32ExtendedPathWithWD(bad, mockWD, mockDriveWD); err == nil {
			t.Fatalf("resolveWin32ExtendedPathWithWD(%q) unexpectedly accepted %q", bad, got)
		}
	}
}

func TestWin32TrailingSpaceOrDotSegmentValidation(t *testing.T) {
	t.Parallel()

	rejectedSegments := []string{"sub ", "sub.", "...", ". ", ".. ", " .", " ", "a. ", "a .", ".agents."}
	for _, seg := range rejectedSegments {
		if !hasWin32TrailingSpaceOrDotSegment(seg) {
			t.Fatalf("hasWin32TrailingSpaceOrDotSegment(%q) = false, want true", seg)
		}
	}

	allowedSegments := []string{"", ".", "..", "my dir", "a.b.txt", ".agents", ".codex", ".system", "review-helper"}
	for _, seg := range allowedSegments {
		if hasWin32TrailingSpaceOrDotSegment(seg) {
			t.Fatalf("hasWin32TrailingSpaceOrDotSegment(%q) = true, want false", seg)
		}
	}

	rejectedPaths := []string{
		`C:\ws\sub `,
		`C:\ws\sub.`,
		`C:\ws\sub \leaf`,
		`C:\ws\sub \..\safe`,
		`\\?\C:\ws\sub \leaf`,
		`C:/ws/.../leaf`,
		`sub /../safe`,
		`\\server\share\sub `,
	}
	for _, p := range rejectedPaths {
		if !hasWin32TrailingSpaceOrDotInPath(p) {
			t.Fatalf("hasWin32TrailingSpaceOrDotInPath(%q) = false, want true", p)
		}
	}

	allowedPaths := []string{
		`C:\`,
		`C:\Users\alice\.agents\skills\my dir\a.b.txt`,
		`\\?\C:\Users\alice\.codex\skills\review-helper`,
		`..\skills\my dir`,
		`./a.b.txt`,
	}
	for _, p := range allowedPaths {
		if hasWin32TrailingSpaceOrDotInPath(p) {
			t.Fatalf("hasWin32TrailingSpaceOrDotInPath(%q) = true, want false", p)
		}
	}
}

func TestWin32LocalAncestorsAndHandleConsistency(t *testing.T) {
	t.Parallel()

	ancestors, local, err := win32LocalAncestorsFromExtended(`\\?\C:\base\sub \leaf`)
	if err != nil {
		t.Fatalf("win32LocalAncestorsFromExtended err: %v", err)
	}
	if local != `C:\base\sub \leaf` {
		t.Fatalf("local = %q, want C:\\base\\sub \\leaf", local)
	}
	wantAncestors := []string{`C:\`, `C:\base`, `C:\base\sub `}
	if !slices.Equal(ancestors, wantAncestors) {
		t.Fatalf("ancestors = %v, want %v", ancestors, wantAncestors)
	}

	rootAnc, rootLocal, err := win32LocalAncestorsFromExtended(`\\?\C:\`)
	if err != nil || len(rootAnc) != 0 || rootLocal != `C:\` {
		t.Fatalf("root ancestors = (%v, %q, %v), want ([], C:\\, nil)", rootAnc, rootLocal, err)
	}

	if _, _, err := win32LocalAncestorsFromExtended(`\\?\UNC\server\share\leaf`); err == nil {
		t.Fatal("win32LocalAncestorsFromExtended unexpectedly accepted UNC path")
	}

	if !isConsistentWin32FinalPath(`C:\Users\RUNNER~1\Temp\skills`, `C:\Users\runneradmin\Temp\skills`) {
		t.Fatal("expected 8.3 ancestor with matching leaf to be consistent")
	}
	if !isConsistentWin32FinalPath(`C:\Users\RUNNER~1`, `C:\Users\runneradmin`) {
		t.Fatal("expected 8.3 leaf to be accepted when finalPath is valid local path")
	}
	if isConsistentWin32FinalPath(`C:\ws\sub `, `C:\ws\sub`) {
		t.Fatal("trailing-space expected leaf aliased to sibling sub must fail consistency")
	}
	if isConsistentWin32FinalPath(`C:\ws\sub`, `C:\ws\sub `) {
		t.Fatal("trailing-space finalPath must fail consistency")
	}
	if isConsistentWin32FinalPath(`C:\ws\skill`, `\\server\share\skill`) {
		t.Fatal("UNC finalPath must fail consistency")
	}

	if !isConsistentWin32ChildFinalPath(`C:\ws\skills`, "SKILL.md", `C:\ws\skills\SKILL.md`) {
		t.Fatal("expected direct child finalPath to be consistent")
	}
	if !isConsistentWin32ChildFinalPath(`C:\`, "skills", `C:\skills`) {
		t.Fatal("expected volume-root direct child finalPath to be consistent")
	}
	if isConsistentWin32ChildFinalPath(`C:\ws\skills`, "SKILL.md", `C:\outside\SKILL.md`) {
		t.Fatal("child resolving under outside parent must fail consistency")
	}
	if isConsistentWin32ChildFinalPath(`C:\ws\skills`, "SKILL~1.MD", `C:\ws\skills\SKILL.md`) {
		t.Fatal("8.3 child alias mismatch must fail consistency")
	}
	if isConsistentWin32ChildFinalPath(`C:\ws\skills`, "sub ", `C:\ws\skills\sub`) {
		t.Fatal("trailing-space child aliased to sibling must fail consistency")
	}
}

func TestValidateRelativePathRejectsTrailingSpaceAndDotSegments(t *testing.T) {
	t.Parallel()

	for _, bad := range []string{"assets/file ", "assets/file.", "scripts/sub /run.sh", "assets/.../a.txt", "assets/. /a.txt", "assets/.. /a.txt"} {
		err := validateRelativePath(bad)
		typed := asCatalogError(err)
		if typed == nil || typed.Code != "LOCAL_SKILL_PATH_UNSAFE" {
			t.Fatalf("validateRelativePath(%q) = %v, want LOCAL_SKILL_PATH_UNSAFE", bad, err)
		}
	}
	for _, good := range []string{"SKILL.md", "assets/my dir/a.b.txt", "scripts/check.sh"} {
		if err := validateRelativePath(good); err != nil {
			t.Fatalf("validateRelativePath(%q) unexpected err: %v", good, err)
		}
	}
}

func TestNormalizeWin32FinalPathCrossPlatform(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		in   string
		want string
	}{
		{`\\?\C:\Users\alice\.agents\skills`, `C:\Users\alice\.agents\skills`},
		{`\\?\C:\`, `C:\`},
		{`\\?\UNC\fileserver\share\skills`, `\\fileserver\share\skills`},
	} {
		got, err := normalizeWin32FinalPath(tc.in)
		if err != nil || got != tc.want {
			t.Fatalf("normalizeWin32FinalPath(%q) = (%q, %v), want (%q, nil)", tc.in, got, err, tc.want)
		}
	}

	for _, bad := range []string{
		"",
		`C:\Users\alice\skills`,
		`\\?\GLOBALROOT\Device\HarddiskVolume1\skills`,
		`\\?\C:\skills:ads`,
		`\\?\UNC\server\share\skills:ads`,
		`\\?\UNC\server`,
		`\\?\UNC\..\share`,
		"\\\\?\\C:\\bad\x00path",
	} {
		if got, err := normalizeWin32FinalPath(bad); err == nil {
			t.Fatalf("normalizeWin32FinalPath(%q) unexpectedly accepted %q", bad, got)
		}
	}
}

func TestCatalogZeroLeakOnHardlinkAndUnsafeSkillManifest(t *testing.T) {
	const (
		secretDesc          = "SECRET_OUTSIDE_DESC_3121_CANARY"
		secretFrontmatterID = "leaked-frontmatter-name-3121"
	)
	now := time.Date(2026, 12, 29, 0, 0, 0, 0, time.UTC)

	assertZeroLeakScan := func(t *testing.T, catalog *Catalog, runtimeType, wantDirName string) Candidate {
		t.Helper()
		scan := testCommand(now)
		scan.RuntimeType = runtimeType
		encoded, err := json.Marshal(scan)
		if err != nil {
			t.Fatal(err)
		}
		rawOutcome, err := catalog.Handle(context.Background(), encoded)
		if err != nil {
			t.Fatal(err)
		}
		rawJSON := string(rawOutcome)
		if strings.Contains(rawJSON, secretDesc) {
			t.Fatalf("scan JSON leaked secret description %q: %s", secretDesc, rawJSON)
		}
		if strings.Contains(rawJSON, secretFrontmatterID) {
			t.Fatalf("scan JSON leaked secret frontmatter name %q: %s", secretFrontmatterID, rawJSON)
		}
		var scanned scannedOutcome
		if err := json.Unmarshal(rawOutcome, &scanned); err != nil {
			t.Fatalf("unmarshal scannedOutcome: %v (%s)", err, rawJSON)
		}
		if scanned.Outcome != wire.OutcomeSucceeded {
			t.Fatalf("scan outcome = %+v, want succeeded", scanned)
		}
		for _, item := range scanned.Items {
			if item.Name == wantDirName {
				if item.Importability != "unsupported" {
					t.Fatalf("candidate %q importability = %q, want unsupported (%+v)", wantDirName, item.Importability, item)
				}
				if item.ErrorCode != "LOCAL_SKILL_PERMISSIONS_UNSAFE" {
					t.Fatalf("candidate %q error_code = %q, want LOCAL_SKILL_PERMISSIONS_UNSAFE (%+v)", wantDirName, item.ErrorCode, item)
				}
				if item.Description != unsafeCandidateDescription {
					t.Fatalf("candidate %q description = %q, want static placeholder %q", wantDirName, item.Description, unsafeCandidateDescription)
				}
				if item.ManifestExcerpt != "" {
					t.Fatalf("candidate %q manifest_excerpt = %q, want empty", wantDirName, item.ManifestExcerpt)
				}
				return item
			}
		}
		t.Fatalf("missing rejected candidate %q in %+v", wantDirName, scanned.Items)
		return Candidate{}
	}

	secretContent := "---\nname: " + secretFrontmatterID + "\ndescription: " + secretDesc + "\n---\n# Secret body\n"

	for _, tc := range []struct {
		runtime string
		relRoot string
	}{
		{"codex", filepath.Join(".agents", "skills")},
		{"claude", filepath.Join(".claude", "skills")},
		{"cursor", filepath.Join(".cursor", "skills")},
	} {
		t.Run("hardlink_skill_md/"+tc.runtime, func(t *testing.T) {
			home := t.TempDir()
			outside := filepath.Join(t.TempDir(), "outside-secret.md")
			writeSkillFile(t, outside, secretContent, 0o600)

			root := filepath.Join(home, tc.relRoot)
			evilDir := filepath.Join(root, "evil-hardlink")
			if err := os.MkdirAll(evilDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Link(outside, filepath.Join(evilDir, "SKILL.md")); err != nil {
				t.Skipf("os.Link unavailable on this filesystem: %v", err)
			}

			// Sibling valid skill verifies scan continues working for healthy skills.
			writeSkillFile(t, filepath.Join(root, "safe-skill", "SKILL.md"),
				"---\nname: safe-skill\ndescription: Benign safe skill\n---\n", 0o600)

			catalog := openTestCatalog(t, home, now)
			assertZeroLeakScan(t, catalog, tc.runtime, "evil-hardlink")

			failedPkg := handleOutcome[failedOutcome](t, catalog, testPackageCommand(now, tc.runtime, "evil-hardlink"))
			if failedPkg.Outcome != wire.OutcomeFailed || failedPkg.Error.Code != "LOCAL_SKILL_PERMISSIONS_UNSAFE" {
				t.Fatalf("package evil-hardlink = %+v, want LOCAL_SKILL_PERMISSIONS_UNSAFE", failedPkg)
			}
		})
	}

	t.Run("hardlink_skill_md_masked_by_earlier_unsupported_file", func(t *testing.T) {
		home := t.TempDir()
		outside := filepath.Join(t.TempDir(), "outside-secret.md")
		writeSkillFile(t, outside, secretContent, 0o600)

		root := filepath.Join(home, ".agents", "skills")
		evilDir := filepath.Join(root, "masked-hardlink")
		// LICENSE.txt sorts alphabetically before SKILL.md and triggers
		// LOCAL_SKILL_FILE_UNSUPPORTED first in inspectSkillDir.
		writeSkillFile(t, filepath.Join(evilDir, "LICENSE.txt"), "MIT\n", 0o600)
		if err := os.Link(outside, filepath.Join(evilDir, "SKILL.md")); err != nil {
			t.Skipf("os.Link unavailable on this filesystem: %v", err)
		}

		catalog := openTestCatalog(t, home, now)
		assertZeroLeakScan(t, catalog, "codex", "masked-hardlink")
	})

	t.Run("nested_hardlink_skill_md_in_remaining_native_zero_leak", func(t *testing.T) {
		home := t.TempDir()
		outside := filepath.Join(t.TempDir(), "outside-secret.md")
		writeSkillFile(t, outside, secretContent, 0o600)

		// Depth-2 Codex skill is discovered by workspace.DiscoverCodexSkills
		// and reaches Catalog.scan's remainingNative loop.
		nestedDir := filepath.Join(home, ".agents", "skills", "nested", "deep-hardlink")
		writeSkillFile(t, filepath.Join(nestedDir, "LICENSE.txt"), "MIT\n", 0o600)
		if err := os.Link(outside, filepath.Join(nestedDir, "SKILL.md")); err != nil {
			t.Skipf("os.Link unavailable on this filesystem: %v", err)
		}

		catalog := openTestCatalog(t, home, now)
		assertZeroLeakScan(t, catalog, "codex", "deep-hardlink")
	})

	t.Run("posix_world_writable_0666_skill_md_zero_leak", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("POSIX 0666 mode test")
		}
		home := t.TempDir()
		root := filepath.Join(home, ".agents", "skills")
		evilDir := filepath.Join(root, "world-writable-skill")
		manifest := filepath.Join(evilDir, "SKILL.md")
		writeSkillFile(t, manifest, secretContent, 0o600)
		if err := os.Chmod(manifest, 0o666); err != nil {
			t.Fatal(err)
		}

		catalog := openTestCatalog(t, home, now)
		assertZeroLeakScan(t, catalog, "codex", "world-writable-skill")
	})
}

func TestCatalogReadyCodexDescriptionNormalizesWhitespace(t *testing.T) {
	now := time.Date(2026, 12, 29, 0, 0, 0, 0, time.UTC)
	home := t.TempDir()

	codexRoot := filepath.Join(home, ".agents", "skills")
	writeSkillFile(t, filepath.Join(codexRoot, "multiline-desc", "SKILL.md"),
		"---\nname: multiline-desc\ndescription: |\n  First   line\twith   tabs\n  Second\n\n  line\n---\n", 0o600)
	writeSkillFile(t, filepath.Join(codexRoot, "quoted-desc", "SKILL.md"),
		"---\nname: quoted-desc\ndescription: \"  Alpha   \\t  beta\\n  gamma  \"\n---\n", 0o600)

	// Verify rejected hard-linked Codex skill with multi-whitespace secret
	// description keeps the static placeholder and leaks zero secret bytes.
	const multiSecret = "SECRET   MULTI\nLINE   CANARY_3121"
	outside := filepath.Join(t.TempDir(), "outside-multi-secret.md")
	writeSkillFile(t, outside,
		"---\nname: evil-multi\ndescription: |\n  SECRET   MULTI\n  LINE   CANARY_3121\n---\n", 0o600)
	evilDir := filepath.Join(codexRoot, "evil-multi")
	if err := os.MkdirAll(evilDir, 0o700); err != nil {
		t.Fatal(err)
	}
	linkedEvil := os.Link(outside, filepath.Join(evilDir, "SKILL.md")) == nil

	// Claude ready skill keeps strings.TrimSpace behavior (does not collapse
	// interior whitespace/newlines), matching BASE workspace.DiscoverClaudeSkills.
	claudeRoot := filepath.Join(home, ".claude", "skills")
	writeSkillFile(t, filepath.Join(claudeRoot, "claude-multi", "SKILL.md"),
		"---\nname: claude-multi\ndescription: |\n  First   line\n  Second line\n---\n", 0o600)

	catalog := openTestCatalog(t, home, now)

	codexScan := testCommand(now)
	codexScan.RuntimeType = "codex"
	codexEncoded, err := json.Marshal(codexScan)
	if err != nil {
		t.Fatal(err)
	}
	codexRaw, err := catalog.Handle(context.Background(), codexEncoded)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(codexRaw), "CANARY_3121") || strings.Contains(string(codexRaw), multiSecret) {
		t.Fatalf("codex scan leaked multi-whitespace secret description: %s", string(codexRaw))
	}
	var codexOut scannedOutcome
	if err := json.Unmarshal(codexRaw, &codexOut); err != nil {
		t.Fatal(err)
	}
	if codexOut.Outcome != wire.OutcomeSucceeded {
		t.Fatalf("codex scan outcome = %+v, want succeeded", codexOut)
	}
	byName := make(map[string]Candidate, len(codexOut.Items))
	for _, item := range codexOut.Items {
		byName[item.Name] = item
	}
	if got := byName["multiline-desc"]; got.Importability != "ready" || got.Description != "First line with tabs Second line" {
		t.Fatalf("multiline-desc = %+v, want ready with normalized description %q", got, "First line with tabs Second line")
	}
	if got := byName["quoted-desc"]; got.Importability != "ready" || got.Description != "Alpha beta gamma" {
		t.Fatalf("quoted-desc = %+v, want ready with normalized description %q", got, "Alpha beta gamma")
	}
	if linkedEvil {
		got := byName["evil-multi"]
		if got.Importability != "unsupported" || got.ErrorCode != "LOCAL_SKILL_PERMISSIONS_UNSAFE" ||
			got.Description != unsafeCandidateDescription || got.ManifestExcerpt != "" {
			t.Fatalf("evil-multi = %+v, want unsupported/LOCAL_SKILL_PERMISSIONS_UNSAFE with static placeholder", got)
		}
	}

	claudeScan := testCommand(now)
	claudeScan.RuntimeType = "claude"
	claudeOut := handleOutcome[scannedOutcome](t, catalog, claudeScan)
	if claudeOut.Outcome != wire.OutcomeSucceeded || len(claudeOut.Items) != 1 {
		t.Fatalf("claude scan = %+v, want succeeded with 1 item", claudeOut)
	}
	if got := claudeOut.Items[0]; got.Importability != "ready" || got.Description != "First   line\nSecond line" {
		t.Fatalf("claude-multi = %+v, want ready with preserved multi-whitespace description", got)
	}
}
