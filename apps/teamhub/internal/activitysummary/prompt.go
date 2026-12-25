// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package activitysummary

import (
	"fmt"
	"net/url"
	"path"
	"regexp"
	"strings"
	"unicode"
)

const (
	// MaxEntriesInPrompt bounds how many activity entries are rendered into one
	// summary prompt.
	MaxEntriesInPrompt = 24
	// MaxKeyArgRunes caps any normalized filename or host target included in a
	// prompt line.
	MaxKeyArgRunes = 90
	// MaxEntrySubjectRunes caps a single entry's subject line.
	MaxEntrySubjectRunes = 220
	// MaxDetailChars caps the aggregate subject text budget across entries.
	MaxDetailChars = 600
	// MaxContextChars caps supplementary metadata text across entries.
	MaxContextChars = 300
	// MaxToolNameRunes caps normalized action/tool labels.
	MaxToolNameRunes = 64
)

// Entry is the minimal-disclosure description of one collapsed activity item.
// Callers never pass full tool stdout, file contents, or raw stack traces.
type Entry struct {
	ID      string
	Kind    string
	Actor   string
	Action  string
	Subject string
	Status  string
	Target  string
}

var (
	reInlineSecret = regexp.MustCompile(`(?i)\b(?:sk-[A-Za-z0-9_-]{8,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|(?:th_run|th_agent|th_sess|lmc)_[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b`)
	reBearerToken  = regexp.MustCompile(`(?i)\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}`)
)

// NormalizeToolName strips runtime-specific namespace prefixes such as
// "default_api:", "functions.", "mcp_tools_", and "mcp__server__tool".
func NormalizeToolName(raw string) string {
	s := sanitizeInline(raw)
	if s == "" {
		return ""
	}
	for _, prefix := range []string{"default_api:", "functions.", "mcp_tools_"} {
		if trimmed, ok := strings.CutPrefix(s, prefix); ok {
			s = trimmed
			break
		}
	}
	if rest, ok := strings.CutPrefix(s, "mcp__"); ok {
		parts := strings.Split(rest, "__")
		if len(parts) >= 2 && strings.TrimSpace(parts[len(parts)-1]) != "" {
			s = strings.TrimSpace(parts[len(parts)-1])
		}
	}
	return truncateRunes(strings.TrimSpace(s), MaxToolNameRunes)
}

// KeyArg extracts only a safe basename or URL hostname from raw, scrubbing
// control characters and secret-like tokens, then truncating to MaxKeyArgRunes.
func KeyArg(raw string) string {
	s := sanitizeInline(raw)
	if s == "" {
		return ""
	}
	lower := strings.ToLower(s)
	if strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") {
		if parsed, err := url.Parse(s); err == nil && parsed.Hostname() != "" {
			return truncateRunes(parsed.Hostname(), MaxKeyArgRunes)
		}
	}
	if strings.ContainsAny(s, "/\\") {
		normalized := strings.ReplaceAll(s, "\\", "/")
		normalized = strings.TrimRight(normalized, "/")
		if base := path.Base(normalized); base != "" && base != "." && base != "/" {
			s = base
		}
	}
	s = scrubInlineSecrets(s)
	return truncateRunes(strings.TrimSpace(s), MaxKeyArgRunes)
}

// SummarySystemInstructions returns the shared system prompt that asks for a
// concise, concrete bilingual one-line JSON summary.
func SummarySystemInstructions() string {
	return strings.Join([]string{
		"You summarize a collapsed group of assistant coordination and tool activity steps into one concise human-readable line.",
		`Return ONLY a JSON object with keys "zh" and "en": {"zh":"...","en":"..."}.`,
		"Rules:",
		"- zh: 8 to 22 Simplified Chinese characters describing the concrete work completed.",
		"- en: 4 to 10 English words describing the concrete work completed.",
		"- Describe WHAT was investigated, changed, verified, or coordinated in plain human language.",
		"- Plain text only: no quotes, no trailing period, no Markdown, no HTML, no leading bullets or numbering.",
		`- Never output generic filler such as "Ran tools", "Tool calls", "Other steps", "Activity updates", or their equivalents in Chinese.`,
		"- Do not repeat secrets, tokens, URLs with query strings, or full file paths.",
	}, "\n")
}

// BuildPrompt renders a strictly budgeted, minimal-disclosure user prompt for
// entries alongside SummarySystemInstructions.
func BuildPrompt(entries []Entry) (instructions string, prompt string) {
	instructions = SummarySystemInstructions()
	if len(entries) == 0 {
		return instructions, ""
	}
	selected := entries
	omitted := 0
	if len(entries) > MaxEntriesInPrompt {
		headCount := 4
		tailCount := MaxEntriesInPrompt - headCount
		omitted = len(entries) - MaxEntriesInPrompt
		selected = make([]Entry, 0, MaxEntriesInPrompt)
		selected = append(selected, entries[:headCount]...)
		selected = append(selected, entries[len(entries)-tailCount:]...)
	}

	var b strings.Builder
	fmt.Fprintf(&b, "Collapsed activity group (%d steps):\n", len(entries))
	detailBudget := MaxDetailChars
	contextBudget := MaxContextChars
	for idx, entry := range selected {
		if omitted > 0 && idx == 4 {
			fmt.Fprintf(&b, "... (%d middle steps omitted)\n", omitted)
		}
		line := formatPromptEntry(entry, &detailBudget, &contextBudget)
		if line == "" {
			continue
		}
		fmt.Fprintf(&b, "- %s\n", line)
	}
	return instructions, strings.TrimSpace(b.String())
}

func formatPromptEntry(entry Entry, detailBudget, contextBudget *int) string {
	kind := truncateRunes(sanitizeInline(entry.Kind), 32)
	if kind == "" {
		kind = "activity"
	}
	var parts []string
	parts = append(parts, "["+kind+"]")

	if actor := consumeBudget(truncateRunes(sanitizeInline(entry.Actor), 48), contextBudget); actor != "" {
		parts = append(parts, actor)
	}
	if action := consumeBudget(NormalizeToolName(entry.Action), contextBudget); action != "" {
		parts = append(parts, action)
	}
	if target := consumeBudget(KeyArg(entry.Target), contextBudget); target != "" {
		parts = append(parts, "target="+target)
	}
	if status := consumeBudget(truncateRunes(sanitizeInline(entry.Status), 32), contextBudget); status != "" {
		parts = append(parts, "status="+status)
	}
	if subject := consumeBudget(truncateRunes(scrubInlineSecrets(sanitizeInline(entry.Subject)), MaxEntrySubjectRunes), detailBudget); subject != "" {
		parts = append(parts, subject)
	}
	return strings.Join(parts, " ")
}

func consumeBudget(text string, budget *int) string {
	if text == "" || budget == nil || *budget <= 0 {
		return ""
	}
	runes := []rune(text)
	if len(runes) <= *budget {
		*budget -= len(runes)
		return text
	}
	clipped := strings.TrimSpace(string(runes[:*budget]))
	*budget = 0
	return clipped
}

func sanitizeInline(raw string) string {
	if raw == "" {
		return ""
	}
	mapped := strings.Map(func(r rune) rune {
		if r == '\n' || r == '\r' || r == '\t' {
			return ' '
		}
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, raw)
	return strings.TrimSpace(reWhitespace.ReplaceAllString(mapped, " "))
}

func scrubInlineSecrets(s string) string {
	if s == "" {
		return ""
	}
	s = reBearerToken.ReplaceAllString(s, "[Redacted]")
	s = reInlineSecret.ReplaceAllString(s, "[Redacted]")
	return s
}
