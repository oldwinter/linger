package skill

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Skill review action and allowed-tools classification constants.
const (
	ReviewActionPublish = "publish"
	ReviewActionInstall = "install"

	AllowedToolsStatusDeclared = "declared"
	AllowedToolsStatusEmpty    = "empty"
	AllowedToolsStatusElevated = "elevated"

	maxAllowedToolsCount = 100
	maxAllowedToolRunes  = 120
	maxSkillSourceRunes  = 240
)

var (
	sourceURLCredentialPattern = regexp.MustCompile(`([a-zA-Z][a-zA-Z0-9+.-]*://)([^/\s@]+)@`)
	sourceBearerPattern        = regexp.MustCompile(`(?i)\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}`)
	sourceTokenPattern         = regexp.MustCompile(`\b(?:th_agent_|mcp_ctx_|cli_ctx_|sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{12,}|gho_[A-Za-z0-9]{12,}|glpat-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,})[A-Za-z0-9._-]*`)
	sourceUnixPathPattern      = regexp.MustCompile(`/(?:Users|home|etc|var|private|tmp|root|opt|srv|workspace|mnt)/[^\s'"<>)}\]]+`)
	sourceWindowsPathPattern   = regexp.MustCompile(`[A-Za-z]:\\[^\s'"<>)}\]]+`)
)

// parseRawAllowedTools splits a SKILL.md allowed-tools frontmatter value into
// deduplicated raw tokens BEFORE any display truncation so security
// classification inspects the complete, untruncated grant expression.
func parseRawAllowedTools(raw string) []string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return []string{}
	}
	var tokens []string
	var current strings.Builder
	depth := 0
	flush := func() {
		item := strings.TrimSpace(current.String())
		current.Reset()
		if item == "" {
			return
		}
		tokens = append(tokens, item)
	}
	for _, r := range trimmed {
		switch {
		case r == '(':
			depth++
			current.WriteRune(r)
		case r == ')':
			if depth > 0 {
				depth--
			}
			current.WriteRune(r)
		case depth == 0 && (r == ',' || unicode.IsSpace(r)):
			flush()
		default:
			if r >= 0x20 && r != 0x7f {
				current.WriteRune(r)
			}
		}
	}
	flush()

	seen := make(map[string]struct{}, len(tokens))
	unique := make([]string, 0, len(tokens))
	for _, token := range tokens {
		if _, dup := seen[token]; dup {
			continue
		}
		seen[token] = struct{}{}
		unique = append(unique, token)
		if len(unique) >= maxAllowedToolsCount {
			break
		}
	}
	return unique
}

func truncateAllowedToolDisplay(raw string) string {
	if utf8.RuneCountInString(raw) <= maxAllowedToolRunes {
		return raw
	}
	runes := []rune(raw)
	return string(runes[:maxAllowedToolRunes-3]) + "..."
}

// ParseAllowedTools splits a SKILL.md allowed-tools frontmatter value into a
// bounded, deduplicated list of display tool patterns, preserving parenthesized
// scopes such as "Bash(git status)".
func ParseAllowedTools(raw string) []string {
	rawTokens := parseRawAllowedTools(raw)
	display := make([]string, 0, len(rawTokens))
	seen := make(map[string]struct{}, len(rawTokens))
	for _, token := range rawTokens {
		truncated := truncateAllowedToolDisplay(token)
		if _, dup := seen[truncated]; dup {
			continue
		}
		seen[truncated] = struct{}{}
		display = append(display, truncated)
	}
	return display
}

// ParseAndClassifyAllowedTools parses raw allowed-tools tokens, classifies
// every raw token BEFORE truncation (treating any wildcard/glob or oversized
// raw token fail-closed as elevated), and returns bounded display strings plus
// a canonical digest over the raw token set.
func ParseAndClassifyAllowedTools(raw string) (displayTools []string, status string, elevated []string, canonicalDigest string) {
	rawTokens := parseRawAllowedTools(raw)
	h := sha256.New()
	for _, token := range rawTokens {
		_, _ = h.Write([]byte(token))
		_, _ = h.Write([]byte{0})
	}
	canonicalDigest = hex.EncodeToString(h.Sum(nil))
	if len(rawTokens) == 0 {
		return []string{}, AllowedToolsStatusEmpty, nil, canonicalDigest
	}
	displayTools = make([]string, 0, len(rawTokens))
	seenDisplay := make(map[string]struct{}, len(rawTokens))
	seenElevated := make(map[string]struct{})
	for _, rawToken := range rawTokens {
		truncated := truncateAllowedToolDisplay(rawToken)
		if _, dup := seenDisplay[truncated]; !dup {
			seenDisplay[truncated] = struct{}{}
			displayTools = append(displayTools, truncated)
		}
		if isElevatedAllowedTool(rawToken) {
			if _, dup := seenElevated[truncated]; !dup {
				seenElevated[truncated] = struct{}{}
				elevated = append(elevated, truncated)
			}
		}
	}
	if len(elevated) > 0 {
		return displayTools, AllowedToolsStatusElevated, elevated, canonicalDigest
	}
	return displayTools, AllowedToolsStatusDeclared, nil, canonicalDigest
}

// ClassifyAllowedTools distinguishes empty, scoped/declared, and elevated or
// unbounded tool grants for explicit owner security review.
func ClassifyAllowedTools(tools []string) (string, []string) {
	if len(tools) == 0 {
		return AllowedToolsStatusEmpty, nil
	}
	var elevated []string
	for _, tool := range tools {
		if isElevatedAllowedTool(tool) {
			elevated = append(elevated, truncateAllowedToolDisplay(tool))
		}
	}
	if len(elevated) > 0 {
		return AllowedToolsStatusElevated, elevated
	}
	return AllowedToolsStatusDeclared, nil
}

func isElevatedAllowedTool(tool string) bool {
	trimmed := strings.TrimSpace(tool)
	if trimmed == "" {
		return false
	}
	// Fail closed on oversized tokens so truncation can never downgrade an
	// expression whose trailing wildcard or scope was cut off.
	if utf8.RuneCountInString(trimmed) > maxAllowedToolRunes {
		return true
	}
	// Any wildcard or glob pattern anywhere in the grant is unbounded/elevated.
	if strings.ContainsAny(trimmed, "*?[]") {
		return true
	}
	normalized := strings.ToLower(trimmed)
	base := normalized
	if idx := strings.IndexByte(base, '('); idx >= 0 {
		base = strings.TrimSpace(base[:idx])
	}
	switch base {
	case "bash", "shell", "sh", "zsh", "cmd", "powershell", "terminal",
		"computer", "browser", "ui_exec", "run_command",
		"write", "edit", "multiedit", "notebookedit", "apply_patch",
		"webfetch", "websearch", "agent", "task":
		return true
	}
	if strings.HasPrefix(base, "mcp__computer") || strings.HasPrefix(base, "mcp__browser") {
		return true
	}
	return false
}

// ExtractFrontmatterSource inspects optional SKILL.md metadata/extra fields for
// a declared origin or repository reference.
func ExtractFrontmatterSource(matter PackageFrontmatter) string {
	for _, key := range []string{"source", "repository", "repo", "origin", "url"} {
		if matter.Metadata != nil {
			if value, ok := matter.Metadata[key].(string); ok && strings.TrimSpace(value) != "" {
				return value
			}
		}
	}
	if len(matter.FrontmatterExtra) > 0 {
		var extra map[string]any
		if json.Unmarshal(matter.FrontmatterExtra, &extra) == nil {
			for _, key := range []string{"source", "repository", "repo", "origin", "url"} {
				if value, ok := extra[key].(string); ok && strings.TrimSpace(value) != "" {
					return value
				}
			}
		}
	}
	return ""
}

// SanitizeSkillSource strips credentials, query tokens, and sensitive local
// paths from a Skill source label so confirmation cards remain safe to display.
func SanitizeSkillSource(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "local-folder"
	}
	// Drop query string and fragment when the source looks like a URL.
	if idx := strings.IndexAny(trimmed, "?#"); idx >= 0 && (strings.Contains(trimmed[:idx], "://") || strings.Contains(trimmed[:idx], "/")) {
		trimmed = trimmed[:idx]
	}
	text := sourceURLCredentialPattern.ReplaceAllString(trimmed, "$1")
	text = sourceBearerPattern.ReplaceAllString(text, "[redacted]")
	text = sourceTokenPattern.ReplaceAllString(text, "[redacted]")
	text = sourceUnixPathPattern.ReplaceAllString(text, "[local-path]")
	text = sourceWindowsPathPattern.ReplaceAllString(text, "[local-path]")

	var b strings.Builder
	b.Grow(len(text))
	pendingSpace := false
	for _, r := range text {
		if unicode.IsSpace(r) {
			if b.Len() > 0 {
				pendingSpace = true
			}
			continue
		}
		if r < 0x20 || r == 0x7f {
			continue
		}
		if pendingSpace {
			b.WriteByte(' ')
			pendingSpace = false
		}
		b.WriteRune(r)
	}
	cleaned := strings.TrimSpace(b.String())
	if cleaned == "" {
		return "local-folder"
	}
	if utf8.RuneCountInString(cleaned) > maxSkillSourceRunes {
		runes := []rune(cleaned)
		cleaned = string(runes[:maxSkillSourceRunes-3]) + "..."
	}
	return cleaned
}

// ResolveSkillReviewAction determines whether a Skill confirmation represents
// an install from an external source or a publish of a local Skill.
func ResolveSkillReviewAction(headerAction, sanitizedSource string) string {
	switch strings.ToLower(strings.TrimSpace(headerAction)) {
	case ReviewActionInstall:
		return ReviewActionInstall
	case ReviewActionPublish:
		return ReviewActionPublish
	}
	lower := strings.ToLower(strings.TrimSpace(sanitizedSource))
	if strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") ||
		strings.HasPrefix(lower, "github.com/") || strings.HasPrefix(lower, "gitlab.com/") ||
		strings.HasPrefix(lower, "git@") {
		return ReviewActionInstall
	}
	return ReviewActionPublish
}
