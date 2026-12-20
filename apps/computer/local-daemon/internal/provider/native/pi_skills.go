package native

import (
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"unicode"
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
	piSkillHintMaxRunes         = 160
	piSkillIndexMaxBytes        = 1500
	piSkillIndexMaxTokens       = 375 // Cost of a full ASCII index.
)

// UsesMinimalSkillIndex reports whether spec uses the compact inline skill
// index instead of passing --skill to Pi.
func UsesMinimalSkillIndex(spec RunSpec) bool {
	return usesMinimalSkillIndex(spec)
}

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

// EffectivePiSystemPrompt returns spec.SystemPrompt with the compact inline
// skill index appended when spec uses minimal skill indexing.
func EffectivePiSystemPrompt(spec RunSpec) string {
	return piEffectiveSystemPrompt(spec)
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
	skillPathPattern := ".agents/skills/<name>/SKILL.md"
	if workDir != "" && dir != workDir {
		skillPathPattern = filepath.ToSlash(filepath.Join(dir, ".agents", "skills")) + "/<name>/SKILL.md"
	}
	header := "<skills>\nRead " + skillPathPattern + " when a task matches:\n"
	const footer = "</skills>"
	type skill struct{ name, hint string }
	var skills []skill
	indexed := map[string]bool{}
	var used piTextSize
	used.add(header + footer)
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
		skills = append(skills, skill{name, piSkillHintFromMarkdown(skillFile)})
		used.add(name + "\n")
	}
	if len(skills) == 0 {
		return "", nil
	}

	// Short hints leave their unused share for longer ones, independent of name order.
	slices.SortStableFunc(skills, func(a, b skill) int { return len(a.hint) - len(b.hint) })
	lines := make([]string, len(skills))
	for i, s := range skills {
		lines[i] = s.name
		if hint := piFitSkillHint(s.hint, used, len(skills)-i); hint != "" {
			lines[i] += ": " + hint
			used.add(": " + hint)
		}
	}
	slices.Sort(lines)
	return header + strings.Join(lines, "\n") + "\n" + footer, indexed
}

// Measure against a copy so only the trimmed hint counts toward the next share.
func piFitSkillHint(hint string, used piTextSize, left int) string {
	tokens := used.tokens()
	if used.bytes >= piSkillIndexMaxBytes || tokens >= piSkillIndexMaxTokens {
		return ""
	}
	byteLimit := used.bytes + (piSkillIndexMaxBytes-used.bytes)/left
	tokenLimit := tokens + (piSkillIndexMaxTokens-tokens)/left
	used.add(": ")
	for i, r := range hint {
		used.addRune(r)
		if used.bytes > byteLimit || used.tokens() > tokenLimit {
			return piTrimSkillHint(hint, hint[:i])
		}
	}
	return hint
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
	description := strings.Join(strings.Fields(fm.Description), " ")
	hint := piFirstSentence(description)
	prefix := hint
	if runes := []rune(hint); len(runes) > piSkillHintMaxRunes {
		prefix = string(runes[:piSkillHintMaxRunes])
	}
	return piTrimSkillHint(hint, prefix)
}

func piTrimSkillHint(hint, prefix string) string {
	if len(prefix) < len(hint) && hint[len(prefix)] != ' ' {
		// Avoid discarding most of a short hint or a long stretch of unspaced text.
		if i := strings.LastIndexByte(prefix, ' '); i >= len(prefix)/2 && utf8.RuneCountInString(prefix[i+1:]) <= 32 {
			prefix = prefix[:i]
		}
	}
	return strings.TrimRight(prefix, " \t\r\n.,;:-–—。！？，；：、")
}

var piDottedInitials = regexp.MustCompile(`(?:^|[^\pL\pN])(?:\pL\.){2,}$`)

// piFirstSentence includes the terminator. CJK marks need no following space.
// Dotted initials can precede an uppercase routing term such as a file format.
func piFirstSentence(text string) string {
	for i, r := range text {
		switch r {
		case '。', '！', '？':
			return text[:i+utf8.RuneLen(r)]
		case '.', '!', '?':
			rest := text[i+1:]
			trimmed := strings.TrimLeftFunc(rest, unicode.IsSpace)
			if len(trimmed) == len(rest) || trimmed == "" {
				continue
			}
			next, _ := utf8.DecodeRuneInString(trimmed)
			if !unicode.IsUpper(next) && !unicode.IsDigit(next) {
				continue
			}
			word := text[strings.LastIndexByte(text[:i], ' ')+1 : i+1]
			if r == '.' && piDottedInitials.MatchString(word) {
				continue
			}
			return text[:i+1]
		}
	}
	return text
}
