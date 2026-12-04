package agentregistry

import (
	"bytes"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"path"
	"regexp"
	"slices"
	"strings"
	"sync"
	"unicode/utf8"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// ErrAgentTemplateNotFound reports a template_id that does not match any
// built-in Agent template package.
var ErrAgentTemplateNotFound = errors.New("Agent template was not found")

var templateIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,79}$`)

//go:embed starter/*.json
var embeddedTemplateFS embed.FS

// templatePresetScheduleDefinition mirrors one disabled-by-default schedule in
// an embedded template JSON file.
type templatePresetScheduleDefinition struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Schedule string `json:"schedule"`
	Prompt   string `json:"prompt"`
	Enabled  bool   `json:"enabled"`
}

// templateDefinition is the embedded JSON format shared by starter Agents and
// all built-in scenario Agent template packages.
type templateDefinition struct {
	ID                 string                             `json:"id"`
	Category           string                             `json:"category"`
	StarterDefault     bool                               `json:"starter_default"`
	Name               string                             `json:"name"`
	Description        string                             `json:"description"`
	AvatarKey          string                             `json:"avatar_key"`
	Instructions       string                             `json:"instructions"`
	SkillIDs           []string                           `json:"skill_ids"`
	RequiredConnectors []string                           `json:"required_connectors"`
	PresetSchedules    []templatePresetScheduleDefinition `json:"preset_schedules"`
	ReportFirstRules   []string                           `json:"report_first_rules"`
}

// templateDisplayOrder defines the stable gallery ordering across all 6
// categories, keeping starter defaults prominent inside their categories.
var templateDisplayOrder = []string{
	// Coding
	"code-reviewer",
	"pr-review",
	"bug-reproducer",
	"dependency-watch",
	"upstream-fork-sync",
	// Releases
	"ci-triage",
	"release-notes",
	"release-readiness",
	// Support
	"support-triage",
	"issue-triage",
	"customer-feedback",
	// Planning
	"research-analyst",
	"linear-planner",
	"doc-gardener",
	"weekly-exec-brief",
	// Ops
	"incident-responder",
	"oncall-handoff",
	// Personal
	"daily-standup",
	"email-digest",
	"meeting-prep",
	"feishu-office-assistant",
}

// ValidTemplateCategory reports whether category is a supported built-in
// template category.
func ValidTemplateCategory(category httpapi.AgentTemplateCategory) bool {
	switch category {
	case httpapi.AgentTemplateCategoryCoding,
		httpapi.AgentTemplateCategoryReleases,
		httpapi.AgentTemplateCategorySupport,
		httpapi.AgentTemplateCategoryPlanning,
		httpapi.AgentTemplateCategoryOps,
		httpapi.AgentTemplateCategoryPersonal:
		return true
	default:
		return false
	}
}

var loadedTemplateCatalog = sync.OnceValues(func() ([]httpapi.AgentTemplatePackage, error) {
	entries, err := fs.ReadDir(embeddedTemplateFS, "starter")
	if err != nil {
		return nil, fmt.Errorf("read embedded templates: %w", err)
	}
	byID := make(map[string]httpapi.AgentTemplatePackage, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		encoded, err := fs.ReadFile(embeddedTemplateFS, path.Join("starter", entry.Name()))
		if err != nil {
			return nil, fmt.Errorf("read template %s: %w", entry.Name(), err)
		}
		pkg, err := decodeTemplatePackage(encoded)
		if err != nil {
			return nil, fmt.Errorf("template %s: %w", entry.Name(), err)
		}
		expectedID := strings.TrimSuffix(entry.Name(), ".json")
		if pkg.Id != expectedID {
			return nil, fmt.Errorf("template %s: id %q does not match filename %q", entry.Name(), pkg.Id, expectedID)
		}
		if _, dup := byID[pkg.Id]; dup {
			return nil, fmt.Errorf("duplicate template id %q", pkg.Id)
		}
		byID[pkg.Id] = pkg
	}
	ordered := make([]httpapi.AgentTemplatePackage, 0, len(byID))
	seen := make(map[string]struct{}, len(byID))
	for _, id := range templateDisplayOrder {
		pkg, ok := byID[id]
		if !ok {
			return nil, fmt.Errorf("templateDisplayOrder references missing template %q", id)
		}
		ordered = append(ordered, pkg)
		seen[id] = struct{}{}
	}
	remaining := make([]string, 0)
	for id := range byID {
		if _, ok := seen[id]; !ok {
			remaining = append(remaining, id)
		}
	}
	slices.Sort(remaining)
	for _, id := range remaining {
		ordered = append(ordered, byID[id])
	}
	return ordered, nil
})

// decodeTemplatePackage validates one embedded Agent template package. Every
// preset schedule must default to disabled so newly deployed Agents never run
// unexpected background jobs without explicit Human opt-in.
func decodeTemplatePackage(encoded []byte) (httpapi.AgentTemplatePackage, error) {
	decoder := json.NewDecoder(bytes.NewReader(encoded))
	decoder.DisallowUnknownFields()
	var def templateDefinition
	if err := decoder.Decode(&def); err != nil {
		return httpapi.AgentTemplatePackage{}, fmt.Errorf("decode template: %w", err)
	}
	def.ID = strings.TrimSpace(def.ID)
	def.Category = strings.TrimSpace(def.Category)
	def.Name = strings.TrimSpace(def.Name)
	def.Description = strings.TrimSpace(def.Description)
	def.AvatarKey = strings.TrimSpace(def.AvatarKey)
	def.Instructions = strings.TrimSpace(def.Instructions)
	category := httpapi.AgentTemplateCategory(def.Category)
	switch {
	case !templateIDPattern.MatchString(def.ID):
		return httpapi.AgentTemplatePackage{}, fmt.Errorf("invalid template id %q", def.ID)
	case !ValidTemplateCategory(category):
		return httpapi.AgentTemplatePackage{}, fmt.Errorf("invalid template category %q", def.Category)
	case def.Name == "" || !utf8.ValidString(def.Name) || utf8.RuneCountInString(def.Name) > MaxNameRunes:
		return httpapi.AgentTemplatePackage{}, errors.New("name must be 1 to 120 characters")
	case !utf8.ValidString(def.Description) || utf8.RuneCountInString(def.Description) > MaxDescriptionRunes:
		return httpapi.AgentTemplatePackage{}, errors.New("description exceeds 1000 characters")
	case def.Instructions == "" || !utf8.ValidString(def.Instructions) || utf8.RuneCountInString(def.Instructions) > MaxInstructionsRunes:
		return httpapi.AgentTemplatePackage{}, errors.New("instructions must be 1 to 50000 characters")
	case def.AvatarKey == "" || !ValidAgentAvatarKey(def.AvatarKey):
		return httpapi.AgentTemplatePackage{}, errors.New("avatar_key must be a valid avatar selection")
	case len(def.ReportFirstRules) == 0:
		return httpapi.AgentTemplatePackage{}, errors.New("report_first_rules must contain at least one rule")
	}
	skills, err := validateUniqueTokens(def.SkillIDs, "skill_ids")
	if err != nil {
		return httpapi.AgentTemplatePackage{}, err
	}
	connectors, err := validateUniqueTokens(def.RequiredConnectors, "required_connectors")
	if err != nil {
		return httpapi.AgentTemplatePackage{}, err
	}
	rules := make([]string, 0, len(def.ReportFirstRules))
	for _, rule := range def.ReportFirstRules {
		trimmed := strings.TrimSpace(rule)
		if trimmed == "" || !utf8.ValidString(trimmed) || utf8.RuneCountInString(trimmed) > 500 {
			return httpapi.AgentTemplatePackage{}, errors.New("report_first_rules holds an invalid rule")
		}
		rules = append(rules, trimmed)
	}
	schedules := make([]httpapi.AgentTemplatePresetSchedule, 0, len(def.PresetSchedules))
	scheduleIDs := make(map[string]struct{}, len(def.PresetSchedules))
	for _, schedule := range def.PresetSchedules {
		if schedule.Enabled {
			return httpapi.AgentTemplatePackage{}, fmt.Errorf("preset schedule %q must default to enabled=false", schedule.ID)
		}
		id := strings.TrimSpace(schedule.ID)
		name := strings.TrimSpace(schedule.Name)
		expr := strings.TrimSpace(schedule.Schedule)
		prompt := strings.TrimSpace(schedule.Prompt)
		if id == "" || name == "" || expr == "" || prompt == "" {
			return httpapi.AgentTemplatePackage{}, errors.New("preset schedule requires id, name, schedule, and prompt")
		}
		if _, dup := scheduleIDs[id]; dup {
			return httpapi.AgentTemplatePackage{}, fmt.Errorf("preset_schedules repeats %q", id)
		}
		scheduleIDs[id] = struct{}{}
		schedules = append(schedules, httpapi.AgentTemplatePresetSchedule{
			Id:       id,
			Name:     name,
			Schedule: expr,
			Prompt:   prompt,
			Enabled:  false,
		})
	}
	return httpapi.AgentTemplatePackage{
		Id:                 def.ID,
		Name:               def.Name,
		Category:           category,
		Description:        def.Description,
		AvatarKey:          def.AvatarKey,
		Prompt:             def.Instructions,
		RecommendedSkills:  skills,
		RequiredConnectors: connectors,
		PresetSchedules:    schedules,
		ReportFirstRules:   rules,
		StarterDefault:     def.StarterDefault,
	}, nil
}

func validateUniqueTokens(values []string, field string) ([]string, error) {
	out := make([]string, 0, len(values))
	seen := make(map[string]struct{}, len(values))
	for _, value := range values {
		if strings.TrimSpace(value) != value || value == "" {
			return nil, fmt.Errorf("%s holds an empty or padded value", field)
		}
		if _, dup := seen[value]; dup {
			return nil, fmt.Errorf("%s repeats %q", field, value)
		}
		seen[value] = struct{}{}
		out = append(out, value)
	}
	return out, nil
}

// TemplateCatalog returns a cloned copy of all built-in Agent template packages
// in gallery order.
func TemplateCatalog() ([]httpapi.AgentTemplatePackage, error) {
	items, err := loadedTemplateCatalog()
	if err != nil {
		return nil, err
	}
	out := make([]httpapi.AgentTemplatePackage, len(items))
	for i, item := range items {
		out[i] = cloneTemplatePackage(item)
	}
	return out, nil
}

// LookupTemplate finds one built-in Agent template package by ID.
func LookupTemplate(id string) (httpapi.AgentTemplatePackage, bool, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return httpapi.AgentTemplatePackage{}, false, nil
	}
	items, err := loadedTemplateCatalog()
	if err != nil {
		return httpapi.AgentTemplatePackage{}, false, err
	}
	for _, item := range items {
		if item.Id == id {
			return cloneTemplatePackage(item), true, nil
		}
	}
	return httpapi.AgentTemplatePackage{}, false, nil
}

// ListTemplates filters built-in Agent template packages by optional category
// and case-insensitive substring query across id, name, description,
// connectors, and skills.
func ListTemplates(category *httpapi.AgentTemplateCategory, query string) ([]httpapi.AgentTemplatePackage, error) {
	items, err := loadedTemplateCatalog()
	if err != nil {
		return nil, err
	}
	q := strings.ToLower(strings.TrimSpace(query))
	out := make([]httpapi.AgentTemplatePackage, 0, len(items))
	for _, item := range items {
		if category != nil && *category != "" && item.Category != *category {
			continue
		}
		if q != "" && !templateMatchesQuery(item, q) {
			continue
		}
		out = append(out, cloneTemplatePackage(item))
	}
	return out, nil
}

func templateMatchesQuery(item httpapi.AgentTemplatePackage, q string) bool {
	if strings.Contains(strings.ToLower(item.Id), q) ||
		strings.Contains(strings.ToLower(item.Name), q) ||
		strings.Contains(strings.ToLower(item.Description), q) ||
		strings.Contains(strings.ToLower(string(item.Category)), q) {
		return true
	}
	for _, connector := range item.RequiredConnectors {
		if strings.Contains(strings.ToLower(connector), q) {
			return true
		}
	}
	for _, skillID := range item.RecommendedSkills {
		if strings.Contains(strings.ToLower(skillID), q) {
			return true
		}
	}
	return false
}

func cloneTemplatePackage(item httpapi.AgentTemplatePackage) httpapi.AgentTemplatePackage {
	item.RecommendedSkills = slices.Clone(item.RecommendedSkills)
	item.RequiredConnectors = slices.Clone(item.RequiredConnectors)
	item.PresetSchedules = slices.Clone(item.PresetSchedules)
	item.ReportFirstRules = slices.Clone(item.ReportFirstRules)
	return item
}
