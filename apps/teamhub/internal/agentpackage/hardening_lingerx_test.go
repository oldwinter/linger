package agentpackage

import (
	"bytes"
	"encoding/json"
	"testing"
	"time"
)

func TestBundleRoundTripPreservesNumberedAgentNames(t *testing.T) {
	t.Parallel()

	editor := ExportSource{Name: "Copy Editor", SoulMarkdown: "Edit articles."}
	reviewer := ExportSource{Name: "Copy-Editor", SoulMarkdown: "Review captions."}
	numbered := ExportSource{Name: "Copy Editor 2", SoulMarkdown: "Check headlines."}
	for _, tc := range []struct {
		name   string
		agents []ExportSource
	}{
		{"numbered_last", []ExportSource{editor, reviewer, numbered}},
		{"numbered_first", []ExportSource{numbered, editor, reviewer}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			src := BundleExportSource{ExportedAt: time.Unix(1700000000, 0), Agents: tc.agents}
			result, err := BuildBundleArchive(src)
			if err != nil || result.Blocked {
				t.Fatalf("export failed: err=%v blocked=%v", err, result.Blocked)
			}
			upload, err := ParseAndValidateUpload(result.Archive, "", DefaultBundleLimits())
			if err != nil || upload.Blocked || upload.Bundle == nil {
				t.Fatalf("import failed: err=%v blocked=%v", err, upload.Blocked)
			}
			got := upload.Bundle.Agents
			if len(got) != len(tc.agents) {
				t.Fatalf("exported %d agents, recovered %d", len(tc.agents), len(got))
			}
			for i, want := range tc.agents {
				if got[i].Manifest.Agent.Name != want.Name || got[i].SoulMarkdown != want.SoulMarkdown {
					t.Errorf("agent %d did not retain its name and instructions", i)
				}
			}
			again, err := BuildBundleArchive(src)
			if err != nil || !bytes.Equal(result.Archive, again.Archive) {
				t.Fatalf("repeat export changed the archive: %v", err)
			}
		})
	}
}

func TestArchiveRepeatableWithOmittedSkillAssets(t *testing.T) {
	t.Parallel()

	source := ExportSource{
		Name:          "Sound Editor",
		SoulMarkdown:  "Check audio levels.",
		ExportedAt:    time.Unix(1700000000, 0),
		IncludeSkills: true,
		Skills: []SkillEntry{{
			Name: "mix",
			Files: map[string][]byte{
				"SKILL.md":   []byte("Adjust the mix."),
				"vocals.wav": {0, 1},
				"drums.wav":  {0, 2},
				"bass.wav":   {0, 3},
				"keys.wav":   {0, 4},
			},
		}},
	}
	var first ExportResult
	for i := range 12 {
		result, err := BuildArchive(source)
		if err != nil || result.Blocked || len(result.Stripped) != 4 {
			t.Fatalf("expected an archive with four omissions: err=%v blocked=%v omitted=%d", err, result.Blocked, len(result.Stripped))
		}
		if i == 0 {
			first = result
			continue
		}
		if result.SHA256 != first.SHA256 || !bytes.Equal(result.Archive, first.Archive) {
			t.Fatal("identical skill input produced different archive bytes or digest")
		}
	}
}

func TestArchiveSkillMetadataSnapshots(t *testing.T) {
	t.Parallel()

	meta := &ManifestSkillMeta{
		BindingConfig:    map[string]any{"steps": []any{map[string]any{"format": "short"}}},
		ConfigSchema:     json.RawMessage(`{"type":"object"}`),
		FrontmatterExtra: json.RawMessage(`{"label":"draft"}`),
	}
	result, err := BuildArchive(ExportSource{
		Name:          "Editor",
		SoulMarkdown:  "Review the outline.",
		IncludeSkills: true,
		Skills: []SkillEntry{{
			Name:  "outline",
			Files: map[string][]byte{"SKILL.md": []byte("Review sections.")},
			Meta:  meta,
		}},
	})
	if err != nil || result.Blocked || len(result.Manifest.Agent.SkillsMeta) != 1 {
		t.Fatalf("export failed: err=%v blocked=%v", err, result.Blocked)
	}
	parsed, err := ParseAndValidateArchive(result.Archive, DefaultLimits())
	if err != nil || parsed.Blocked || len(parsed.Skills) != 1 || parsed.Skills[0].Meta == nil || len(parsed.Manifest.Agent.SkillsMeta) != 1 {
		t.Fatalf("import failed: err=%v blocked=%v", err, parsed.Blocked)
	}
	for _, tc := range []struct {
		name     string
		editable *ManifestSkillMeta
		manifest Manifest
	}{
		{"export_source", meta, result.Manifest},
		{"imported_skill", parsed.Skills[0].Meta, parsed.Manifest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			before, err := json.Marshal(tc.manifest)
			if err != nil {
				t.Fatal(err)
			}
			steps, _ := tc.editable.BindingConfig["steps"].([]any)
			if len(steps) != 1 || len(tc.editable.ConfigSchema) == 0 || len(tc.editable.FrontmatterExtra) == 0 {
				t.Fatal("missing skill metadata")
			}
			step, ok := steps[0].(map[string]any)
			if !ok || step["format"] != "short" {
				t.Fatal("missing step configuration")
			}
			step["format"] = "long"
			copy(tc.editable.ConfigSchema, `{"type":"string"}`)
			copy(tc.editable.FrontmatterExtra, `{"label":"final"}`)
			after, err := json.Marshal(tc.manifest)
			if err != nil || !bytes.Equal(before, after) {
				t.Error("editing skill metadata changed the manifest snapshot")
			}
		})
	}
}

func TestArchiveSnapshotsTypedSkillConfig(t *testing.T) {
	t.Parallel()

	sections := []string{"headlines", "captions"}
	source := sampleCleanExportSource()
	source.Skills[0].Meta = &ManifestSkillMeta{
		BindingConfig: map[string]any{"sections": sections},
	}
	result, err := BuildArchive(source)
	if err != nil || result.Blocked || len(result.Manifest.Agent.SkillsMeta) != 1 {
		t.Fatalf("export failed: err=%v blocked=%v", err, result.Blocked)
	}
	sections[0] = "summary"
	got, err := json.Marshal(result.Manifest.Agent.SkillsMeta[0].BindingConfig)
	if err != nil || string(got) != `{"sections":["headlines","captions"]}` {
		t.Error("manifest did not retain the exported section list")
	}
}
