package workspace

import (
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"testing"
)

func writeQuotedFrontmatterSkill(t *testing.T, directory, name, description string) string {
	t.Helper()
	if err := os.MkdirAll(directory, 0o700); err != nil {
		t.Fatal(err)
	}
	body := "---\nname: " + strconv.QuoteToASCII(name) + "\ndescription: " + strconv.QuoteToASCII(description) + "\n---\nFixture body.\n"
	if err := os.WriteFile(filepath.Join(directory, "SKILL.md"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return directory
}

func TestDiscoverHarnessSkillsRejectsUnsafeFrontmatterNamesAndMatchesClaudeParity(t *testing.T) {
	t.Parallel()

	issue3272Payloads := []string{
		"../escape",
		"CONIN$",
		"COM\u00b9",
		"sub.",
		"sub:ads",
	}

	additionalAdversarial := []string{
		"sub ",
		"a/b",
		`a\b`,
		"NUL.txt",
		"LPT\u00b2",
		"foo<bar",
		"foo>bar",
		`foo"bar`,
		"foo|bar",
		"foo?bar",
		"foo*bar",
		".hidden",
		"..",
	}

	allAdversarial := append(append([]string(nil), issue3272Payloads...), additionalAdversarial...)
	benignNames := []string{
		"my-skill",
		"code_review.v2",
		"skill-123",
	}

	t.Run("exact_issue_3272_payloads_rejected_on_cursor_and_claude", func(t *testing.T) {
		t.Parallel()
		home := t.TempDir()
		cursorRoot := filepath.Join(home, ".cursor", "skills")
		claudeRoot := filepath.Join(home, ".claude", "skills")
		for idx, payload := range issue3272Payloads {
			dir := "evil-" + strconv.Itoa(idx)
			writeQuotedFrontmatterSkill(t, filepath.Join(cursorRoot, dir), payload, "Adversarial payload "+strconv.Itoa(idx))
			writeQuotedFrontmatterSkill(t, filepath.Join(claudeRoot, dir), payload, "Adversarial payload "+strconv.Itoa(idx))
		}

		harnessSkills, err := DiscoverHarnessSkills("cursor", home, "")
		if err != nil {
			t.Fatalf("DiscoverHarnessSkills(cursor) error: %v", err)
		}
		claudeSkills, err := DiscoverClaudeSkills(filepath.Join(home, ".claude"), "")
		if err != nil {
			t.Fatalf("DiscoverClaudeSkills error: %v", err)
		}
		if len(claudeSkills) != 0 {
			t.Fatalf("DiscoverClaudeSkills count = %d (%+v), want 0", len(claudeSkills), claudeSkills)
		}
		if len(harnessSkills) != 0 {
			t.Fatalf("DiscoverHarnessSkills(cursor) count = %d (%+v), want 0", len(harnessSkills), harnessSkills)
		}
	})

	t.Run("all_adversarial_payloads_rejected_across_supported_harnesses", func(t *testing.T) {
		t.Parallel()
		harnesses := []struct {
			runtimeType string
			rootRel     string
			piAgentDir  string
		}{
			{"cursor", filepath.Join(".cursor", "skills"), ""},
			{"antigravity", filepath.Join(".gemini", "config", "skills"), ""},
			{"gemini", filepath.Join(".gemini", "skills"), ""},
			{"opencode", filepath.Join(".config", "opencode", "skills"), ""},
			{"hermes", filepath.Join(".hermes", "skills"), ""},
			{"dsh", filepath.Join(".dsh", "skills"), ""},
			{"pi", filepath.Join("custom-pi", "skills"), "custom-pi"},
		}

		for _, tc := range harnesses {
			t.Run(tc.runtimeType, func(t *testing.T) {
				t.Parallel()
				home := t.TempDir()
				root := filepath.Join(home, tc.rootRel)
				piDir := ""
				if tc.piAgentDir != "" {
					piDir = filepath.Join(home, tc.piAgentDir)
				}
				for idx, payload := range allAdversarial {
					dir := "adv-" + strconv.Itoa(idx)
					writeQuotedFrontmatterSkill(t, filepath.Join(root, dir), payload, "Adversarial "+strconv.Itoa(idx))
				}

				got, err := DiscoverHarnessSkills(tc.runtimeType, home, piDir)
				if err != nil {
					t.Fatalf("DiscoverHarnessSkills(%s) error: %v", tc.runtimeType, err)
				}
				if len(got) != 0 {
					t.Fatalf("DiscoverHarnessSkills(%s) count = %d (%+v), want 0", tc.runtimeType, len(got), got)
				}
			})
		}
	})

	t.Run("parity_with_claude_on_adversarial_and_benign_names", func(t *testing.T) {
		t.Parallel()
		home := t.TempDir()
		cursorRoot := filepath.Join(home, ".cursor", "skills")
		claudeRoot := filepath.Join(home, ".claude", "skills")

		for idx, payload := range allAdversarial {
			dir := "bad-" + strconv.Itoa(idx)
			writeQuotedFrontmatterSkill(t, filepath.Join(cursorRoot, dir), payload, "Bad skill "+strconv.Itoa(idx))
			writeQuotedFrontmatterSkill(t, filepath.Join(claudeRoot, dir), payload, "Bad skill "+strconv.Itoa(idx))
		}
		for idx, good := range benignNames {
			dir := "good-" + strconv.Itoa(idx)
			writeQuotedFrontmatterSkill(t, filepath.Join(cursorRoot, dir), good, "Benign skill "+good)
			writeQuotedFrontmatterSkill(t, filepath.Join(claudeRoot, dir), good, "Benign skill "+good)
		}

		harnessSkills, err := DiscoverHarnessSkills("cursor", home, "")
		if err != nil {
			t.Fatalf("DiscoverHarnessSkills(cursor) error: %v", err)
		}
		claudeSkills, err := DiscoverClaudeSkills(filepath.Join(home, ".claude"), "")
		if err != nil {
			t.Fatalf("DiscoverClaudeSkills error: %v", err)
		}

		gotHarness := make([]string, 0, len(harnessSkills))
		for _, s := range harnessSkills {
			gotHarness = append(gotHarness, s.Name)
		}
		gotClaude := discoveredNames(claudeSkills)

		want := slices.Clone(benignNames)
		slices.Sort(want)

		if !slices.Equal(gotHarness, want) {
			t.Fatalf("DiscoverHarnessSkills names = %v, want %v", gotHarness, want)
		}
		if !slices.Equal(gotClaude, want) {
			t.Fatalf("DiscoverClaudeSkills names = %v, want %v", gotClaude, want)
		}
		if !slices.Equal(gotHarness, gotClaude) {
			t.Fatalf("parity mismatch: harness=%v claude=%v", gotHarness, gotClaude)
		}
	})

	t.Run("unsafe_directory_entry_names_rejected_cross_platform_on_unix", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("Unix test creating directories with Windows-unsafe entry names")
		}
		home := t.TempDir()
		cursorRoot := filepath.Join(home, ".cursor", "skills")
		claudeRoot := filepath.Join(home, ".claude", "skills")

		unsafeDirs := []string{
			"CONIN$",
			"COM\u00b9",
			"sub.",
			"sub ",
			"sub:ads",
			`a\b`,
			"foo<bar",
			"foo>bar",
			`foo"bar`,
			"foo|bar",
			"foo?bar",
			"foo*bar",
			".hidden",
		}
		for idx, dir := range unsafeDirs {
			benignName := "benign-from-bad-dir-" + strconv.Itoa(idx)
			writeQuotedFrontmatterSkill(t, filepath.Join(cursorRoot, dir), benignName, "Should be skipped by directory name")
			writeQuotedFrontmatterSkill(t, filepath.Join(claudeRoot, dir), benignName, "Should be skipped by directory name")
		}
		writeQuotedFrontmatterSkill(t, filepath.Join(cursorRoot, "healthy"), "my-skill", "Healthy cursor skill")
		writeQuotedFrontmatterSkill(t, filepath.Join(claudeRoot, "healthy"), "my-skill", "Healthy claude skill")

		// A safe-named symlink targeting an unsafe canonical directory inside an
		// allowed root must also be rejected.
		if err := createTestDirectoryLink(filepath.Join(cursorRoot, "CONIN$"), filepath.Join(cursorRoot, "safe-alias-to-conin")); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(filepath.Join(claudeRoot, "CONIN$"), filepath.Join(claudeRoot, "safe-alias-to-conin")); err != nil {
			t.Fatal(err)
		}

		harnessSkills, err := DiscoverHarnessSkills("cursor", home, "")
		if err != nil {
			t.Fatalf("DiscoverHarnessSkills(cursor) error: %v", err)
		}
		claudeSkills, err := DiscoverClaudeSkills(filepath.Join(home, ".claude"), "")
		if err != nil {
			t.Fatalf("DiscoverClaudeSkills error: %v", err)
		}
		if len(harnessSkills) != 1 || harnessSkills[0].Name != "my-skill" {
			t.Fatalf("DiscoverHarnessSkills(cursor) = %+v, want only [my-skill]", harnessSkills)
		}
		if len(claudeSkills) != 1 || claudeSkills[0].Name != "my-skill" {
			t.Fatalf("DiscoverClaudeSkills = %+v, want only [my-skill]", claudeSkills)
		}
	})

	t.Run("helper_matrix_for_safeSkillDiscoveryComponent_and_IsUnsafeWindowsPathSegment", func(t *testing.T) {
		t.Parallel()
		for _, bad := range allAdversarial {
			if safeSkillDiscoveryComponent(bad) {
				t.Fatalf("safeSkillDiscoveryComponent(%q) = true, want false", bad)
			}
			if bad != ".hidden" && !IsUnsafeWindowsPathSegment(bad) {
				t.Fatalf("IsUnsafeWindowsPathSegment(%q) = false, want true", bad)
			}
		}
		for _, good := range benignNames {
			if !safeSkillDiscoveryComponent(good) {
				t.Fatalf("safeSkillDiscoveryComponent(%q) = false, want true", good)
			}
			if IsUnsafeWindowsPathSegment(good) {
				t.Fatalf("IsUnsafeWindowsPathSegment(%q) = true, want false", good)
			}
		}
		// Dot-prefixed metadata files like ._SKILL.md remain allowed in ZIP
		// extraction (IsUnsafeWindowsPathSegment == false) while hidden names
		// stay rejected in Skill discovery (safeSkillDiscoveryComponent == false).
		if IsUnsafeWindowsPathSegment("._SKILL.md") {
			t.Fatal("IsUnsafeWindowsPathSegment(\"._SKILL.md\") = true, want false")
		}
		if safeSkillDiscoveryComponent("._SKILL.md") {
			t.Fatal("safeSkillDiscoveryComponent(\"._SKILL.md\") = true, want false")
		}
	})
}
