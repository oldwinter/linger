package native

import (
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode/utf8"

	"gopkg.in/yaml.v3"
)

// piCompactSkillsByDefault enables the compact single-line <skills> index
// (and universal external MCP deferral) across all context windows — both local
// and cloud models — so 25+ skills do not dump full frontmatter into every cold
// turn. Agents load .agents/skills/<name>/SKILL.md on demand when a task
// matches. Must stay equal to DEFER_EXTERNAL_MCP_BY_DEFAULT in
// apps/computer/tools/pi-mcp.mjs.
const piCompactSkillsByDefault = true

// piMinimalSkillsMaxContextWindow matches MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW
// in apps/node-services/src/agent/prompt/instruction-tier.ts (the 64K minimal
// prompt tier threshold). Keep both constants equal.
// Note: disabling micro_prefix on the Local Computer Daemon reverts only the
// local compact skill-index / MCP deferral cutoff to 16K.
const piMinimalSkillsMaxContextWindow = 64 * 1024
const piLegacyMinimalSkillsMaxContextWindow = 16 * 1024

const (
	piSkillFrontmatterReadLimit = 16 * 1024
	piSkillHintMaxWords         = 7
	piSkillHintMaxRunes         = 56
)

func usesMinimalSkillIndex(spec RunSpec) bool {
	if spec.DisableMicroPrefix {
		return spec.ContextWindow > 0 && spec.ContextWindow <= piLegacyMinimalSkillsMaxContextWindow
	}
	return piCompactSkillsByDefault || (spec.ContextWindow > 0 && spec.ContextWindow <= piMinimalSkillsMaxContextWindow)
}

func (s RunSpec) effectiveSkillsDir() string {
	if s.SkillsDir != "" {
		return s.SkillsDir
	}
	return s.Dir
}

// piEffectiveSystemPrompt returns spec.SystemPrompt with the compact skill
// index appended at the end (after StaticPrefixEndMarker) so warmup and real
// runs share an identical static KV prefix.
func piEffectiveSystemPrompt(spec RunSpec) string {
	if !usesMinimalSkillIndex(spec) {
		return spec.SystemPrompt
	}
	skillsDir := spec.effectiveSkillsDir()
	index, _ := compactSkillIndexForAllowedWithBase(skillsDir, spec.Dir, nil)
	if index == "" {
		return spec.SystemPrompt
	}
	if strings.TrimSpace(spec.SystemPrompt) == "" {
		return index
	}
	return strings.TrimRight(spec.SystemPrompt, "\n") + "\n\n" + index
}

func piMinimalSkillIndex(dir string) string {
	index, _ := compactSkillIndexForAllowed(dir, nil)
	return index
}

// compactSkillIndexForAllowed builds the single-line <skills> index from
// <dir>/.agents/skills. When allowed is non-nil, only skills present in
// allowed are included, and the returned map records which skill names were
// materialized into the index.
func compactSkillIndexForAllowed(dir string, allowed []string) (string, map[string]bool) {
	return compactSkillIndexForAllowedWithBase(dir, dir, allowed)
}

func compactSkillIndexForAllowedWithBase(dir, workDir string, allowed []string) (string, map[string]bool) {
	if strings.TrimSpace(dir) == "" {
		return "", nil
	}
	var allowedSet map[string]bool
	if allowed != nil {
		allowedSet = make(map[string]bool, len(allowed))
		for _, name := range allowed {
			if name != "" {
				allowedSet[name] = true
			}
		}
		if len(allowedSet) == 0 {
			return "", nil
		}
	}
	skillsDir := filepath.Join(dir, ".agents", "skills")
	entries, err := os.ReadDir(skillsDir)
	if err != nil {
		return "", nil
	}
	var lines []string
	indexed := map[string]bool{}
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, ".") {
			continue
		}
		if allowedSet != nil && !allowedSet[name] {
			continue
		}
		skillFile := filepath.Join(skillsDir, name, "SKILL.md")
		info, statErr := os.Stat(skillFile)
		if statErr != nil || info.IsDir() {
			continue
		}
		indexed[name] = true
		hint := piSkillHintFromMarkdown(skillFile)
		if hint != "" {
			lines = append(lines, name+": "+hint)
		} else {
			lines = append(lines, name)
		}
	}
	if len(lines) == 0 {
		return "", nil
	}
	slices.Sort(lines)
	skillPathPattern := ".agents/skills/<name>/SKILL.md"
	if workDir != "" && dir != workDir {
		skillPathPattern = filepath.ToSlash(filepath.Join(dir, ".agents", "skills")) + "/<name>/SKILL.md"
	}
	return "<skills>\nRead " + skillPathPattern + " when a task matches:\n" + strings.Join(lines, "\n") + "\n</skills>", indexed
}

func piSkillHintFromMarkdown(skillFile string) string {
	file, err := os.Open(skillFile)
	if err != nil {
		return ""
	}
	defer file.Close()
	buf, err := io.ReadAll(io.LimitReader(file, piSkillFrontmatterReadLimit))
	if err != nil {
		return ""
	}
	text := strings.ReplaceAll(string(buf), "\r\n", "\n")
	if !strings.HasPrefix(text, "---\n") {
		return ""
	}
	end := strings.Index(text[4:], "\n---\n")
	if end < 0 && strings.HasSuffix(text, "\n---") {
		end = len(text) - 4 - len("\n---")
	}
	if end <= 0 {
		return ""
	}
	frontmatter := text[4 : 4+end]
	if !utf8.ValidString(frontmatter) {
		return ""
	}
	var fm struct {
		Description string `yaml:"description"`
	}
	if err := yaml.Unmarshal([]byte(frontmatter), &fm); err != nil {
		return ""
	}
	words := strings.Fields(fm.Description)
	if len(words) == 0 {
		return ""
	}
	if len(words) > piSkillHintMaxWords {
		words = words[:piSkillHintMaxWords]
	}
	hint := strings.Join(words, " ")
	runes := []rune(hint)
	if len(runes) > piSkillHintMaxRunes {
		hint = string(runes[:piSkillHintMaxRunes])
	}
	return strings.TrimRight(hint, " \t\r\n.,;:-–—")
}
