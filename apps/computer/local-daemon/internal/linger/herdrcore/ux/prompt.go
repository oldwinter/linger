package ux

import (
	"crypto/sha256"
	"encoding/hex"
	"regexp"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

// PromptOption represents one selectable option parsed from a terminal prompt.
type PromptOption struct {
	Index    int    `json:"index"`
	Label    string `json:"label"`
	Key      string `json:"key,omitempty"`
	Selected bool   `json:"selected,omitempty"`
}

// StructuredPrompt captures a parsed approval or question prompt extracted
// server-side from terminal output so mobile, push, and server reply paths can
// verify prompt identity before answering.
type StructuredPrompt struct {
	Kind        string         `json:"kind"` // "permission" | "approval" | "question"
	Source      string         `json:"source,omitempty"`
	Title       string         `json:"title,omitempty"`
	Question    string         `json:"question"`
	ToolSummary string         `json:"tool_summary,omitempty"`
	Options     []PromptOption `json:"options,omitempty"`
	Fingerprint string         `json:"fingerprint"`
}

var (
	numberedOptionRe = regexp.MustCompile(`^\s*(?:[\x{276f}\x{203a}>*]\s*)?(\d+)\.\s+(.+?)\s*$`)
	ompApprovalRe    = regexp.MustCompile(`(?i)\b(?:omp\s+approval|approve\s+tool|allow\s+once|allow\s+always|do\s+you\s+want\s+to\s+(?:run|proceed|allow|edit|execute)|confirm\s+action)\b`)
	ynPromptRe       = regexp.MustCompile(`(?i)\[(y/n|yes/no|y/n/a)\]|\(y/n\)`)
)

// ParsePrompt inspects a redacted terminal screen tail and extracts a
// StructuredPrompt when an approval, permission, omp confirmation, or
// multi-option question dialog is active.
func ParsePrompt(rawScreen string) *StructuredPrompt {
	clean := redact.Text(rawScreen)
	lines := strings.Split(strings.ReplaceAll(clean, "\r\n", "\n"), "\n")
	// Focus on the bottom 40 non-empty lines where interactive prompts render.
	var tail []string
	for _, line := range lines {
		if strings.TrimSpace(line) != "" {
			tail = append(tail, line)
		}
	}
	if len(tail) > 40 {
		tail = tail[len(tail)-40:]
	}
	if len(tail) == 0 {
		return nil
	}

	var options []PromptOption
	firstOptionIdx := -1
	for i, line := range tail {
		m := numberedOptionRe.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		if firstOptionIdx < 0 {
			firstOptionIdx = i
		}
		trimmed := strings.TrimSpace(line)
		selected := strings.HasPrefix(trimmed, "\u276f") || strings.HasPrefix(trimmed, "\u203a") || strings.HasPrefix(trimmed, ">")
		options = append(options, PromptOption{
			Index:    len(options) + 1,
			Label:    strings.TrimSpace(m[2]),
			Key:      m[1],
			Selected: selected,
		})
	}

	joined := strings.Join(tail, "\n")
	isOMP := strings.Contains(strings.ToLower(joined), "omp") && ompApprovalRe.MatchString(joined)
	isApproval := isOMP || ompApprovalRe.MatchString(joined)
	hasYN := ynPromptRe.MatchString(joined)

	if len(options) == 0 && !isApproval && !hasYN {
		return nil
	}

	questionLine := ""
	toolSummary := ""
	searchEnd := len(tail)
	if firstOptionIdx > 0 {
		searchEnd = firstOptionIdx
	}
	for i := searchEnd - 1; i >= 0; i-- {
		line := strings.TrimSpace(tail[i])
		if line == "" {
			continue
		}
		if questionLine == "" && (strings.HasSuffix(line, "?") || ompApprovalRe.MatchString(line) || ynPromptRe.MatchString(line)) {
			questionLine = line
			continue
		}
		if toolSummary == "" && (strings.Contains(line, "(") || strings.HasPrefix(strings.ToLower(line), "tool:") || strings.HasPrefix(strings.ToLower(line), "command:") || strings.HasPrefix(strings.ToLower(line), "bash")) {
			toolSummary = line
		}
	}
	if questionLine == "" {
		questionLine = strings.TrimSpace(tail[max(0, searchEnd-1)])
	}

	kind := "question"
	source := "generic"
	if isOMP {
		kind = "approval"
		source = "omp"
	} else if isApproval || hasYN {
		kind = "permission"
		source = "agent"
	}

	if len(options) == 0 && hasYN {
		options = []PromptOption{
			{Index: 1, Label: "Yes", Key: "y"},
			{Index: 2, Label: "No", Key: "n"},
		}
	}

	prompt := &StructuredPrompt{
		Kind:        kind,
		Source:      source,
		Question:    clipRunes(questionLine, 400),
		ToolSummary: clipRunes(toolSummary, 300),
		Options:     options,
	}
	prompt.Fingerprint = computePromptFingerprint(prompt)
	return prompt
}

// IsSameAsk performs double-check verification confirming that the currently
// rendered prompt still matches the prompt the user approved before sending
// any answer keystrokes.
func IsSameAsk(expected, current *StructuredPrompt) bool {
	if expected == nil || current == nil {
		return false
	}
	if expected.Kind != current.Kind {
		return false
	}
	if normalizePromptField(expected.Question) != normalizePromptField(current.Question) {
		return false
	}
	if normalizePromptField(expected.ToolSummary) != normalizePromptField(current.ToolSummary) {
		return false
	}
	if len(expected.Options) != len(current.Options) {
		return false
	}
	for i := range expected.Options {
		if normalizePromptField(expected.Options[i].Label) != normalizePromptField(current.Options[i].Label) {
			return false
		}
	}
	return true
}

func normalizePromptField(s string) string {
	return strings.ToLower(strings.Join(strings.Fields(strings.TrimSpace(s)), " "))
}

func computePromptFingerprint(p *StructuredPrompt) string {
	var b strings.Builder
	b.WriteString(p.Kind)
	b.WriteByte('|')
	b.WriteString(normalizePromptField(p.Question))
	b.WriteByte('|')
	b.WriteString(normalizePromptField(p.ToolSummary))
	for _, opt := range p.Options {
		b.WriteByte('|')
		b.WriteString(normalizePromptField(opt.Label))
	}
	sum := sha256.Sum256([]byte(b.String()))
	return hex.EncodeToString(sum[:12])
}
