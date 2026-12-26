package workspace

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDiscoverHarnessSkillsReadsAntigravityAndSharedTrees(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	writeSkill(t, filepath.Join(home, ".gemini", "config", "skills", "architect"), "architect", "Sketch types before code")
	writeSkill(t, filepath.Join(home, ".gemini", "antigravity", "skills", "custom-agy"), "custom-agy", "Antigravity custom workflow")
	writeSkill(t, filepath.Join(home, ".agents", "skills", "shared-skill"), "shared-skill", "Shared agent skill")
	writeSkill(t, filepath.Join(home, ".gemini", "config", "skills", ".hidden"), "hidden", "Should be skipped")

	skills, err := DiscoverHarnessSkills("antigravity", home, "")
	if err != nil {
		t.Fatalf("DiscoverHarnessSkills(antigravity) failed: %v", err)
	}
	byName := map[string]HarnessSkill{}
	for _, s := range skills {
		byName[s.Name] = s
	}
	if len(byName) != 3 {
		t.Fatalf("expected 3 skills, got %+v", skills)
	}
	if byName["architect"].Source != "antigravity" || !byName["architect"].Enabled {
		t.Fatalf("unexpected architect skill: %+v", byName["architect"])
	}
	if byName["custom-agy"].Source != "antigravity" {
		t.Fatalf("unexpected custom-agy skill: %+v", byName["custom-agy"])
	}
	if byName["shared-skill"].Source != "user" {
		t.Fatalf("unexpected shared-skill: %+v", byName["shared-skill"])
	}
}

func TestDiscoverHarnessSkillsReadsPiAndOtherHarnesses(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	customPiDir := filepath.Join(home, "managed-pi")
	writeSkill(t, filepath.Join(customPiDir, "skills", "pi-helper"), "pi-helper", "Pi native helper")
	writeSkill(t, filepath.Join(home, ".agents", "skills", "common-agent"), "common-agent", "Shared across harnesses")

	piSkills, err := DiscoverHarnessSkills("pi", home, customPiDir)
	if err != nil {
		t.Fatalf("DiscoverHarnessSkills(pi) failed: %v", err)
	}
	if len(piSkills) != 2 {
		t.Fatalf("expected 2 pi skills, got %+v", piSkills)
	}

	writeSkill(t, filepath.Join(home, ".cursor", "skills", "cursor-rule"), "cursor-rule", "Cursor skill")
	cursorSkills, err := DiscoverHarnessSkills("cursor", home, "")
	if err != nil {
		t.Fatalf("DiscoverHarnessSkills(cursor) failed: %v", err)
	}
	if len(cursorSkills) != 2 {
		t.Fatalf("expected 2 cursor skills (cursor + shared), got %+v", cursorSkills)
	}

	// Deduplicates symlinks pointing to the same skill across roots.
	if err := os.MkdirAll(filepath.Join(home, ".gemini", "skills"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := createTestDirectoryLink(
		filepath.Join(home, ".agents", "skills", "common-agent"),
		filepath.Join(home, ".gemini", "skills", "common-agent"),
	); err != nil {
		t.Fatal(err)
	}
	geminiSkills, err := DiscoverHarnessSkills("gemini", home, "")
	if err != nil {
		t.Fatalf("DiscoverHarnessSkills(gemini) failed: %v", err)
	}
	if len(geminiSkills) != 1 || geminiSkills[0].Name != "common-agent" {
		t.Fatalf("expected deduplicated common-agent skill, got %+v", geminiSkills)
	}
}
