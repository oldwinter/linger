package workspace

import (
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"testing"
)

func TestDiscoverSkillsRejectsHardlinkedManifestAndAcceptsSingleLink0644(t *testing.T) {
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

	const manifestBody = "---\nname: linked-skill\ndescription: Hard-linked manifest canary\n---\nBody.\n"
	const benignBody = "---\nname: healthy-skill\ndescription: Benign single-link manifest\n---\nBody.\n"

	for _, tc := range harnesses {
		t.Run("hardlink_rejected/"+tc.runtimeType, func(t *testing.T) {
			t.Parallel()
			home := t.TempDir()
			outside := filepath.Join(t.TempDir(), "outside-SKILL.md")
			if err := os.WriteFile(outside, []byte(manifestBody), 0o600); err != nil {
				t.Fatal(err)
			}
			root := filepath.Join(home, tc.rootRel)
			skillDir := filepath.Join(root, "linked-skill")
			if err := os.MkdirAll(skillDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Link(outside, filepath.Join(skillDir, "SKILL.md")); err != nil {
				t.Fatalf("os.Link: %v", err)
			}

			piDir := ""
			if tc.piAgentDir != "" {
				piDir = filepath.Join(home, tc.piAgentDir)
			}
			got, err := DiscoverHarnessSkills(tc.runtimeType, home, piDir)
			if err != nil {
				t.Fatalf("DiscoverHarnessSkills(%s) error: %v", tc.runtimeType, err)
			}
			if len(got) != 0 {
				t.Fatalf("DiscoverHarnessSkills(%s) accepted hard-linked SKILL.md: count=%d got=%+v", tc.runtimeType, len(got), got)
			}
		})

		t.Run("benign_0644_accepted/"+tc.runtimeType, func(t *testing.T) {
			t.Parallel()
			home := t.TempDir()
			root := filepath.Join(home, tc.rootRel)
			skillDir := filepath.Join(root, "healthy-skill")
			if err := os.MkdirAll(skillDir, 0o755); err != nil {
				t.Fatal(err)
			}
			manifestPath := filepath.Join(skillDir, "SKILL.md")
			if err := os.WriteFile(manifestPath, []byte(benignBody), 0o644); err != nil {
				t.Fatal(err)
			}
			if runtime.GOOS != "windows" {
				if err := os.Chmod(manifestPath, 0o644); err != nil {
					t.Fatal(err)
				}
			}

			piDir := ""
			if tc.piAgentDir != "" {
				piDir = filepath.Join(home, tc.piAgentDir)
			}
			got, err := DiscoverHarnessSkills(tc.runtimeType, home, piDir)
			if err != nil {
				t.Fatalf("DiscoverHarnessSkills(%s) error: %v", tc.runtimeType, err)
			}
			if len(got) != 1 || got[0].Name != "healthy-skill" {
				t.Fatalf("DiscoverHarnessSkills(%s) benign 0644 got=%+v, want [healthy-skill]", tc.runtimeType, got)
			}
		})
	}

	t.Run("claude_rejects_hardlink_and_accepts_single_link_0644", func(t *testing.T) {
		t.Parallel()
		configHome := t.TempDir()
		outside := filepath.Join(t.TempDir(), "outside-claude-SKILL.md")
		if err := os.WriteFile(outside, []byte(manifestBody), 0o600); err != nil {
			t.Fatal(err)
		}
		linkedDir := filepath.Join(configHome, "skills", "linked-skill")
		if err := os.MkdirAll(linkedDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Link(outside, filepath.Join(linkedDir, "SKILL.md")); err != nil {
			t.Fatalf("os.Link: %v", err)
		}

		gotOnlyLinked, err := DiscoverClaudeSkills(configHome, "")
		if err != nil {
			t.Fatalf("DiscoverClaudeSkills(hardlink) error: %v", err)
		}
		if len(gotOnlyLinked) != 0 {
			t.Fatalf("DiscoverClaudeSkills accepted hard-linked SKILL.md: count=%d got=%+v", len(gotOnlyLinked), gotOnlyLinked)
		}

		healthyDir := filepath.Join(configHome, "skills", "healthy-skill")
		if err := os.MkdirAll(healthyDir, 0o755); err != nil {
			t.Fatal(err)
		}
		healthyManifest := filepath.Join(healthyDir, "SKILL.md")
		if err := os.WriteFile(healthyManifest, []byte(benignBody), 0o644); err != nil {
			t.Fatal(err)
		}
		if runtime.GOOS != "windows" {
			if err := os.Chmod(healthyManifest, 0o644); err != nil {
				t.Fatal(err)
			}
		}

		gotWithHealthy, err := DiscoverClaudeSkills(configHome, "")
		if err != nil {
			t.Fatalf("DiscoverClaudeSkills(with healthy) error: %v", err)
		}
		if len(gotWithHealthy) != 1 || gotWithHealthy[0].Name != "healthy-skill" {
			t.Fatalf("DiscoverClaudeSkills got=%+v, want only [healthy-skill]", gotWithHealthy)
		}
	})

	t.Run("verifySingleLinkFile_direct_edge_cases", func(t *testing.T) {
		t.Parallel()
		if err := verifySingleLinkFile(nil); err == nil {
			t.Fatal("verifySingleLinkFile(nil) = nil, want error")
		}
		dir := t.TempDir()
		dirHandle, err := os.Open(dir)
		if err != nil {
			t.Fatal(err)
		}
		dirErr := verifySingleLinkFile(dirHandle)
		_ = dirHandle.Close()
		if dirErr == nil {
			t.Fatal("verifySingleLinkFile(directory) = nil, want error")
		}
		regularPath := filepath.Join(dir, "SKILL.md")
		if err := os.WriteFile(regularPath, []byte(benignBody), 0o644); err != nil {
			t.Fatal(err)
		}
		regularFile, err := os.Open(regularPath)
		if err != nil {
			t.Fatal(err)
		}
		if err := verifySingleLinkFile(regularFile); err != nil {
			_ = regularFile.Close()
			t.Fatalf("verifySingleLinkFile(single-link) unexpected err: %v", err)
		}
		if err := regularFile.Close(); err != nil {
			t.Fatal(err)
		}
		if err := verifySingleLinkFile(regularFile); err == nil {
			t.Fatal("verifySingleLinkFile(closed) = nil, want error")
		}
		linkPath := filepath.Join(dir, "SKILL-link.md")
		if err := os.Link(regularPath, linkPath); err != nil {
			t.Fatalf("os.Link: %v", err)
		}
		linkedFile, err := os.Open(linkPath)
		if err != nil {
			t.Fatal(err)
		}
		linkErr := verifySingleLinkFile(linkedFile)
		_ = linkedFile.Close()
		if linkErr == nil {
			t.Fatal("verifySingleLinkFile(hardlink) = nil, want error")
		}
	})
}

func TestUnifiedWindowsReservedDeviceNamesAndLeadingSpaces(t *testing.T) {
	t.Parallel()

	reservedSegments := []string{
		"COM0", "com0", "LPT0", "lpt0",
		"CONIN", "conin", "CONOUT", "conout",
		"CONIN$", "conin$", "CONOUT$", "conout$",
		" COM0", " NUL", " CON", " COM1", " LPT0", " CONIN", " CONOUT",
		"COM0.txt", "com0.txt", "LPT0.txt", "lpt0.",
		"CONIN.md", "conin.md", "CONOUT.txt", "conout .txt",
		"COM\u00b9", "LPT\u00b3",
		"SKILL.md:hidden", "notes.txt ", "notes.txt.",
		"bad\x01file", "bad\x07dir", "bad\tdir", "bad\rfile", "bad\nfile", "bad\x1ffile", "bad\x7fdir",
	}

	for _, seg := range reservedSegments {
		if !IsUnsafeWindowsPathSegment(seg) {
			t.Errorf("IsUnsafeWindowsPathSegment(%q) = false, want true", seg)
		}
		if safeSkillDiscoveryComponent(seg) {
			t.Errorf("safeSkillDiscoveryComponent(%q) = true, want false", seg)
		}
	}

	t.Run("discovery_rejects_unified_dos_names_and_leading_space_aliases", func(t *testing.T) {
		t.Parallel()
		home := t.TempDir()
		cursorRoot := filepath.Join(home, ".cursor", "skills")
		claudeRoot := filepath.Join(home, ".claude", "skills")

		frontmatterPayloads := []string{
			"COM0", "LPT0", "CONIN", "CONOUT",
			"com0", "lpt0", "conin", "conout",
			" CON", " NUL", " COM1",
			"COM0.txt", "CONIN.md", "conout .txt", "lpt0.",
			"SKILL.md:hidden", "notes.txt ", "notes.txt.",
			"bad\x01file", "bad\x7fdir",
		}
		for idx, payload := range frontmatterPayloads {
			dir := "dos-" + strconv.Itoa(idx)
			writeQuotedFrontmatterSkill(t, filepath.Join(cursorRoot, dir), payload, "DOS payload")
			writeQuotedFrontmatterSkill(t, filepath.Join(claudeRoot, dir), payload, "DOS payload")
		}

		if runtime.GOOS != "windows" {
			dirPayloads := []string{
				"COM0", "LPT0", "CONIN", "CONOUT",
				"com0", "lpt0", "conin", "conout",
				" CON", " NUL", " COM1",
				"COM0.txt", "CONIN.md", "conout .txt", "lpt0.",
				"bad\x01dir", "bad\x7fdir",
			}
			for idx, dirName := range dirPayloads {
				goodName := "from-bad-dir-" + strconv.Itoa(idx)
				writeQuotedFrontmatterSkill(t, filepath.Join(cursorRoot, dirName), goodName, "From unsafe dir")
				writeQuotedFrontmatterSkill(t, filepath.Join(claudeRoot, dirName), goodName, "From unsafe dir")
			}
		}

		harnessGot, err := DiscoverHarnessSkills("cursor", home, "")
		if err != nil {
			t.Fatalf("DiscoverHarnessSkills error: %v", err)
		}
		if len(harnessGot) != 0 {
			t.Errorf("DiscoverHarnessSkills accepted %d unsafe DOS/control skills: %+v", len(harnessGot), harnessGot)
		}

		claudeGot, err := DiscoverClaudeSkills(filepath.Join(home, ".claude"), "")
		if err != nil {
			t.Fatalf("DiscoverClaudeSkills error: %v", err)
		}
		if len(claudeGot) != 0 {
			t.Errorf("DiscoverClaudeSkills accepted %d unsafe DOS/control skills: %+v", len(claudeGot), claudeGot)
		}
	})
}
