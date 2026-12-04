package agentregistry

import (
	"io/fs"
	"slices"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	builtinskills "github.com/simplexai-labs/linger/skills"
)

func TestStarterAgentsDecodeAndValidate(t *testing.T) {
	agents, err := starterAgents()
	if err != nil {
		t.Fatal(err)
	}
	if len(agents) != 2 || agents[0].Name != "Research Analyst" || agents[1].Name != "Code Reviewer" {
		t.Fatalf("starter Agents=%+v", agents)
	}
	catalog, err := fs.ReadFile(builtinskills.FS, "builtin/catalog.yaml")
	if err != nil {
		t.Fatal(err)
	}
	for _, agent := range agents {
		for _, skillID := range agent.SkillIDs {
			// A Skill missing from the catalog would be dropped silently at creation.
			if !strings.Contains(string(catalog), "skill_id: "+skillID+"\n") {
				t.Fatalf("%s binds %q, which is not a built-in Skill", agent.Name, skillID)
			}
		}
	}
}

func TestDecodeStarterAgentRejectsWhatAgentCreationRejects(t *testing.T) {
	for name, encoded := range map[string]string{
		"unknown field":      `{"name":"A","instructions":"Work.","skill_bindings":[]}`,
		"empty name":         `{"name":" ","instructions":"Work."}`,
		"empty instructions": `{"name":"A","instructions":""}`,
		"long name":          `{"name":"` + strings.Repeat("x", MaxNameRunes+1) + `","instructions":"Work."}`,
		"bad avatar":         `{"name":"A","instructions":"Work.","avatar_key":"has space"}`,
		"repeated Skill":     `{"name":"A","instructions":"Work.","skill_ids":["simplexai_taste","simplexai_taste"]}`,
		"empty Skill":        `{"name":"A","instructions":"Work.","skill_ids":[""]}`,
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := decodeStarterAgent([]byte(encoded)); err == nil {
				t.Fatal("want the definition rejected")
			}
		})
	}
	agent, err := decodeStarterAgent([]byte(`{"name":" A ","instructions":" Work. ","avatar_key":"orb-teal"}`))
	if err != nil || agent.Name != "A" || agent.Instructions != "Work." {
		t.Fatalf("agent=%+v err=%v", agent, err)
	}
}

func TestTemplateCatalogCoversAllCategoriesAndSafetyRules(t *testing.T) {
	items, err := TemplateCatalog()
	if err != nil {
		t.Fatal(err)
	}
	if len(items) < 16 || len(items) > 24 {
		t.Fatalf("template count = %d, want 16..24", len(items))
	}
	skillCatalog, err := fs.ReadFile(builtinskills.FS, "builtin/catalog.yaml")
	if err != nil {
		t.Fatal(err)
	}
	connectorKeys := externalsource.CatalogAppKeys()

	categoryCounts := map[httpapi.AgentTemplateCategory]int{}
	starterDefaults := []string{}
	for _, tpl := range items {
		categoryCounts[tpl.Category]++
		if tpl.StarterDefault {
			starterDefaults = append(starterDefaults, tpl.Id)
		}
		for _, skillID := range tpl.RecommendedSkills {
			if !strings.Contains(string(skillCatalog), "skill_id: "+skillID+"\n") {
				t.Fatalf("template %s references unknown built-in Skill %q", tpl.Id, skillID)
			}
		}
		for _, connector := range tpl.RequiredConnectors {
			if !slices.Contains(connectorKeys, connector) {
				t.Fatalf("template %s references unknown connector %q", tpl.Id, connector)
			}
		}
		for _, schedule := range tpl.PresetSchedules {
			if schedule.Enabled {
				t.Fatalf("template %s preset schedule %q must default to enabled=false", tpl.Id, schedule.Id)
			}
		}
		if len(tpl.ReportFirstRules) == 0 {
			t.Fatalf("template %s must include at least one report_first_rule", tpl.Id)
		}
	}
	for _, wantCategory := range []httpapi.AgentTemplateCategory{
		httpapi.AgentTemplateCategoryCoding,
		httpapi.AgentTemplateCategoryReleases,
		httpapi.AgentTemplateCategorySupport,
		httpapi.AgentTemplateCategoryPlanning,
		httpapi.AgentTemplateCategoryOps,
		httpapi.AgentTemplateCategoryPersonal,
	} {
		if categoryCounts[wantCategory] == 0 {
			t.Fatalf("category %q has no templates", wantCategory)
		}
	}
	slices.Sort(starterDefaults)
	if !slices.Equal(starterDefaults, []string{"code-reviewer", "research-analyst"}) {
		t.Fatalf("starter defaults = %v, want [code-reviewer research-analyst]", starterDefaults)
	}
}

func TestDecodeTemplatePackageRejectsEnabledPresetSchedule(t *testing.T) {
	raw := `{
		"id": "bad-schedule",
		"category": "coding",
		"name": "Bad",
		"description": "Has enabled schedule",
		"avatar_key": "figure:fox:4167B0",
		"instructions": "Work safely.",
		"skill_ids": [],
		"required_connectors": [],
		"preset_schedules": [
			{"id": "daily", "name": "Daily", "schedule": "0 9 * * *", "prompt": "Run", "enabled": true}
		],
		"report_first_rules": ["Report before acting."]
	}`
	if _, err := decodeTemplatePackage([]byte(raw)); err == nil {
		t.Fatal("expected enabled preset schedule to be rejected")
	}
}

func TestListTemplatesFiltersByCategoryAndQuery(t *testing.T) {
	coding := httpapi.AgentTemplateCategoryCoding
	codingItems, err := ListTemplates(&coding, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(codingItems) < 4 {
		t.Fatalf("coding templates = %d, want >= 4", len(codingItems))
	}
	for _, item := range codingItems {
		if item.Category != coding {
			t.Fatalf("got unexpected category %q", item.Category)
		}
	}

	feishuItems, err := ListTemplates(nil, "feishu")
	if err != nil {
		t.Fatal(err)
	}
	if len(feishuItems) != 1 || feishuItems[0].Id != "feishu-office-assistant" {
		t.Fatalf("feishu search = %+v", feishuItems)
	}

	found, ok, err := LookupTemplate("pr-review")
	if err != nil || !ok || found.Id != "pr-review" {
		t.Fatalf("LookupTemplate(pr-review) = %+v, %v, %v", found, ok, err)
	}
}
