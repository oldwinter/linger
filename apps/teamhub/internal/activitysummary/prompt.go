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
	// MaxActorRunes caps sanitized actor display names.
	MaxActorRunes = 48
	// MaxToolNameRunes caps normalized action/tool labels.
	MaxToolNameRunes = 64
	// MaxEntryIDRunes caps sanitized entry IDs retained on queued entries.
	MaxEntryIDRunes = 128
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
	reInlineSecret     = regexp.MustCompile(`(?i)\b(?:sk-[A-Za-z0-9_-]{8,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|(?:th_run|th_agent|th_sess|lmc)_[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b`)
	reBearerToken      = regexp.MustCompile(`(?i)\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}`)
	reKeyValueSecret   = regexp.MustCompile(`(?i)\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|pwd|token|secret)\s*[:=]\s*[^\s,;]{4,}`)
	rePEMHeader        = regexp.MustCompile(`(?i)-{3,}\s*BEGIN [A-Z0-9 ]{1,40}KEY\s*-{3,}`)
	reModelDelimiter   = regexp.MustCompile(`<\|[^|>]{0,64}\|>`)
	reAngleDelimiter   = regexp.MustCompile(`<{1,2}/?[A-Za-z][^>]{0,64}>{1,2}`)
	reFenceOrRule      = regexp.MustCompile("```+|~~~+|#{2,}|-{3,}|={3,}")
	reBracketDirective = regexp.MustCompile(`(?i)\[\s*/?\s*(?:inst|sys|system|assistant|user|prompt|instruction|ignore|override)[^\]]{0,64}\]`)
)

var allowedEntryKinds = map[string]string{
	"agent_comm":      "agent_comm",
	"agent_dispatch":  "agent_dispatch",
	"agent_progress":  "agent_progress",
	"room_notice":     "room_notice",
	"settled_card":    "settled_card",
	"background_task": "background_task",
	"work_item":       "work_item",
	"memory_update":   "memory_update",
}

var allowedEntryStatuses = map[string]string{
	"planned":              "planned",
	"queued":               "queued",
	"pending":              "pending",
	"running":              "running",
	"in_progress":          "in_progress",
	"waiting":              "waiting",
	"waiting_for_approval": "waiting_for_approval",
	"open":                 "open",
	"completed":            "completed",
	"done":                 "done",
	"resolved":             "resolved",
	"failed":               "failed",
	"error":                "error",
	"canceled":             "canceled",
	"cancelled":            "cancelled",
	"timed_out":            "timed_out",
	"timeout":              "timeout",
	"blocked":              "blocked",
	"skipped":              "skipped",
	"stopped":              "stopped",
	"idle":                 "idle",
	"approved":             "approved",
	"rejected":             "rejected",
	"denied":               "denied",
	"answered":             "answered",
	"submitted":            "submitted",
	"dismissed":            "dismissed",
	"expired":              "expired",
	"confirmed":            "confirmed",
	"declined":             "declined",
	"closed":               "closed",
	"accepted":             "accepted",
	"executing":            "executing",
	"authorizing":          "authorizing",
}

// NormalizeEntryKind returns the canonical whitelisted activity kind, or ""
// if raw is not in the supported OpenAPI enum set.
func NormalizeEntryKind(raw string) string {
	key := strings.ToLower(trimSegmentWhitespace(stripControlAndFormat(raw)))
	return allowedEntryKinds[key]
}

// NormalizeEntryStatus returns a canonical whitelisted status token, or "" if
// raw is unrecognized or contains attacker-controlled prose/injection payloads.
func NormalizeEntryStatus(raw string) string {
	cleaned := strings.ToLower(sanitizePromptText(raw))
	if cleaned == "" {
		return ""
	}
	cleaned = strings.ReplaceAll(cleaned, "-", "_")
	cleaned = strings.ReplaceAll(cleaned, " ", "_")
	return allowedEntryStatuses[cleaned]
}

// SanitizeActor applies minimal-disclosure cleaning, secret scrubbing,
// delimiter stripping, and rune truncation to an activity actor display name.
func SanitizeActor(raw string) string {
	s := stripControlAndFormat(raw)
	if s == "" {
		return ""
	}
	lower := strings.ToLower(s)
	if strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") || strings.ContainsAny(s, "/\\") {
		s = KeyArg(s)
	}
	s = scrubInlineSecrets(sanitizePromptText(s))
	return truncateRunes(strings.TrimSpace(s), MaxActorRunes)
}

// SanitizeSubject strips control/format characters and prompt-injection
// delimiters, scrubs inline secrets, and caps length at MaxEntrySubjectRunes.
func SanitizeSubject(raw string) string {
	s := scrubInlineSecrets(sanitizePromptText(raw))
	return truncateRunes(strings.TrimSpace(s), MaxEntrySubjectRunes)
}

// SanitizeEntry normalizes and scrubs every field of an Entry before it enters
// the background queue or prompt builder.
func SanitizeEntry(entry Entry) Entry {
	return Entry{
		ID:      truncateRunes(trimSegmentWhitespace(stripControlAndFormat(entry.ID)), MaxEntryIDRunes),
		Kind:    NormalizeEntryKind(entry.Kind),
		Actor:   SanitizeActor(entry.Actor),
		Action:  NormalizeToolName(entry.Action),
		Subject: SanitizeSubject(entry.Subject),
		Status:  NormalizeEntryStatus(entry.Status),
		Target:  KeyArg(entry.Target),
	}
}

// NormalizeToolName strips runtime-specific namespace prefixes such as
// "default_api:", "functions.", "mcp_tools_", and "mcp__server__tool",
// removes control characters and prompt-injection delimiters, reduces any
// embedded URLs or paths to minimal-disclosure form, and scrubs inline secrets.
func NormalizeToolName(raw string) string {
	s := stripControlAndFormat(raw)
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
		if len(parts) >= 2 && trimSegmentWhitespace(parts[len(parts)-1]) != "" {
			s = trimSegmentWhitespace(parts[len(parts)-1])
		}
	}
	lower := strings.ToLower(s)
	if strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") || strings.ContainsAny(s, "/\\") {
		s = KeyArg(s)
	}
	s = scrubInlineSecrets(sanitizePromptText(s))
	return truncateRunes(strings.TrimSpace(s), MaxToolNameRunes)
}

// KeyArg extracts only a safe basename or URL hostname from raw, stripping
// control/format characters and prompt-injection delimiters, scrubbing
// secret-like tokens, then truncating to MaxKeyArgRunes.
func KeyArg(raw string) string {
	s := stripControlAndFormat(raw)
	if s == "" {
		return ""
	}
	lower := strings.ToLower(s)
	if strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") {
		if parsed, err := url.Parse(s); err == nil && parsed.Hostname() != "" {
			host := scrubInlineSecrets(sanitizePromptText(parsed.Hostname()))
			return truncateRunes(strings.TrimSpace(host), MaxKeyArgRunes)
		}
	}
	if strings.ContainsAny(s, "/\\") {
		normalized := strings.ReplaceAll(s, "\\", "/")
		normalized = strings.TrimRight(normalized, "/")
		if base := path.Base(normalized); base != "" && base != "." && base != "/" {
			s = base
		}
	}
	s = scrubInlineSecrets(sanitizePromptText(s))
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
	clean := SanitizeEntry(entry)
	kind := clean.Kind
	if kind == "" {
		kind = "activity"
	}
	var parts []string
	parts = append(parts, "["+kind+"]")

	if actor := consumeBudget(clean.Actor, contextBudget); actor != "" {
		parts = append(parts, actor)
	}
	if action := consumeBudget(clean.Action, contextBudget); action != "" {
		parts = append(parts, action)
	}
	if target := consumeBudget(clean.Target, contextBudget); target != "" {
		parts = append(parts, "target="+target)
	}
	if status := consumeBudget(clean.Status, contextBudget); status != "" {
		parts = append(parts, "status="+status)
	}
	if subject := consumeBudget(clean.Subject, detailBudget); subject != "" {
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

func stripControlAndFormat(raw string) string {
	if raw == "" {
		return ""
	}
	mapped := strings.Map(func(r rune) rune {
		switch r {
		case '\n', '\r', '\t', '\v', '\f', '\u0085', '\u2028', '\u2029':
			return ' '
		}
		if unicode.IsControl(r) || unicode.In(r, unicode.Cf) {
			return -1
		}
		return r
	}, raw)
	return trimSegmentWhitespace(reWhitespace.ReplaceAllString(mapped, " "))
}

func sanitizePromptText(raw string) string {
	s := stripControlAndFormat(raw)
	if s == "" {
		return ""
	}
	s = rePEMHeader.ReplaceAllString(s, " ")
	s = reModelDelimiter.ReplaceAllString(s, " ")
	s = reAngleDelimiter.ReplaceAllString(s, " ")
	s = reBracketDirective.ReplaceAllString(s, " ")
	s = reFenceOrRule.ReplaceAllString(s, " ")
	s = strings.Map(func(r rune) rune {
		switch r {
		case '<', '>', '`', '[', ']':
			return ' '
		default:
			return r
		}
	}, s)
	return trimSegmentWhitespace(reWhitespace.ReplaceAllString(s, " "))
}

func scrubInlineSecrets(s string) string {
	if s == "" {
		return ""
	}
	s = rePEMHeader.ReplaceAllString(s, "[Redacted]")
	s = reBearerToken.ReplaceAllString(s, "[Redacted]")
	s = reKeyValueSecret.ReplaceAllString(s, "[Redacted]")
	s = reInlineSecret.ReplaceAllString(s, "[Redacted]")
	return s
}
