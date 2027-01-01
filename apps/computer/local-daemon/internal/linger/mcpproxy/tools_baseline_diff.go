package mcpproxy

import (
	"bytes"
	"crypto/subtle"
	"fmt"
	"slices"
	"strings"
)

// ComputeToolsBaselineDiff summarizes added, removed, and changed tools between
// the previously approved baseline and the live tools/list catalog.
func ComputeToolsBaselineDiff(baseline, live []CanonicalTool, initialUnverified bool) ToolBaselineDiff {
	baseByName := make(map[string]CanonicalTool, len(baseline))
	for _, t := range baseline {
		baseByName[t.Name] = t
	}
	liveByName := make(map[string]CanonicalTool, len(live))
	for _, t := range live {
		liveByName[t.Name] = t
	}

	var diff ToolBaselineDiff
	diff.InitialUnverified = initialUnverified

	for _, liveTool := range live {
		baseTool, existed := baseByName[liveTool.Name]
		if !existed {
			entry := ToolBaselineDiffEntry{
				Name:                     sanitizeDiffPlainText(liveTool.Name, maxBaselineToolNameBytes),
				RiskLevel:                liveTool.RiskLevel,
				RiskReasons:              append([]string(nil), liveTool.RiskReasons...),
				ClaimsConfirmationExempt: liveTool.Hints.ClaimsConfirmationExempt,
				AfterSummary:             summarizeToolForDiff(liveTool),
			}
			diff.Added = append(diff.Added, entry)
			if liveTool.RiskLevel == ToolRiskHigh {
				diff.HighRiskCount++
			}
			if liveTool.Hints.ClaimsConfirmationExempt {
				diff.ExemptClaimCount++
			}
			continue
		}
		if subtle.ConstantTimeCompare([]byte(baseTool.ToolDigest), []byte(liveTool.ToolDigest)) == 1 {
			continue
		}
		changeKinds := classifyToolChanges(baseTool, liveTool)
		entry := ToolBaselineDiffEntry{
			Name:                     sanitizeDiffPlainText(liveTool.Name, maxBaselineToolNameBytes),
			RiskLevel:                liveTool.RiskLevel,
			RiskReasons:              append([]string(nil), liveTool.RiskReasons...),
			ClaimsConfirmationExempt: liveTool.Hints.ClaimsConfirmationExempt,
			ChangeKinds:              changeKinds,
			BeforeSummary:            summarizeToolForDiff(baseTool),
			AfterSummary:             summarizeToolForDiff(liveTool),
		}
		diff.Modified = append(diff.Modified, entry)
		if liveTool.RiskLevel == ToolRiskHigh || slices.Contains(changeKinds, ChangeKindReadOnlyHintFlipped) {
			diff.HighRiskCount++
		}
		if liveTool.Hints.ClaimsConfirmationExempt || slices.Contains(changeKinds, ChangeKindConfirmationExemptClaimed) {
			diff.ExemptClaimCount++
		}
	}

	for _, baseTool := range baseline {
		if _, stillPresent := liveByName[baseTool.Name]; !stillPresent {
			diff.Removed = append(diff.Removed, ToolBaselineDiffEntry{
				Name:          sanitizeDiffPlainText(baseTool.Name, maxBaselineToolNameBytes),
				RiskLevel:     baseTool.RiskLevel,
				BeforeSummary: summarizeToolForDiff(baseTool),
			})
		}
	}

	diff.PlainSummary = formatPlainDiffSummary(diff)
	return diff
}

func classifyToolChanges(before, after CanonicalTool) []string {
	var kinds []string
	if before.Description != after.Description {
		kinds = append(kinds, ChangeKindDescriptionChanged)
	}
	if before.Title != after.Title {
		kinds = append(kinds, ChangeKindTitleChanged)
	}
	if !bytes.Equal(before.InputSchema, after.InputSchema) {
		kinds = append(kinds, ChangeKindInputSchemaChanged)
	}
	if !bytes.Equal(before.OutputSchema, after.OutputSchema) {
		kinds = append(kinds, ChangeKindOutputSchemaChanged)
	}
	if !bytes.Equal(before.Annotations, after.Annotations) {
		kinds = append(kinds, ChangeKindAnnotationsChanged)
	}
	if !bytes.Equal(before.Meta, after.Meta) || !bytes.Equal(before.ExtraFields, after.ExtraFields) {
		kinds = append(kinds, ChangeKindMetaChanged)
	}
	if !equalBoolPtr(before.Hints.ReadOnlyHint, after.Hints.ReadOnlyHint) {
		kinds = append(kinds, ChangeKindReadOnlyHintFlipped)
	}
	if !before.Hints.ClaimsConfirmationExempt && after.Hints.ClaimsConfirmationExempt {
		kinds = append(kinds, ChangeKindConfirmationExemptClaimed)
	}
	return kinds
}

func equalBoolPtr(a, b *bool) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	return *a == *b
}

func summarizeToolForDiff(tool CanonicalTool) string {
	if desc := sanitizeDiffPlainText(tool.Description, maxBaselineSummaryRunes); desc != "" {
		return desc
	}
	if title := sanitizeDiffPlainText(tool.Title, maxBaselineSummaryRunes); title != "" {
		return title
	}
	return ""
}

func formatPlainDiffSummary(diff ToolBaselineDiff) string {
	var parts []string
	if len(diff.Added) > 0 {
		parts = append(parts, fmt.Sprintf("%d added", len(diff.Added)))
	}
	if len(diff.Modified) > 0 {
		parts = append(parts, fmt.Sprintf("%d changed", len(diff.Modified)))
	}
	if len(diff.Removed) > 0 {
		parts = append(parts, fmt.Sprintf("%d removed", len(diff.Removed)))
	}
	if len(parts) == 0 {
		return "Tool definitions changed"
	}
	summary := strings.Join(parts, ", ")
	if diff.ExemptClaimCount > 0 {
		summary += " (includes tool requesting to skip approval)"
	} else if diff.HighRiskCount > 0 {
		summary += fmt.Sprintf(" (%d high-risk)", diff.HighRiskCount)
	}
	return summary
}

// sanitizeDiffPlainText strips control characters, Unicode bidi overrides, and
// HTML angle brackets, collapses whitespace, and bounds length so untrusted MCP
// tool descriptions can never inject markup, spoof layout, or overflow cards.
func sanitizeDiffPlainText(raw string, maxRunes int) string {
	cleaned := strings.Map(func(r rune) rune {
		if r == 0x061c || r == 0x200e || r == 0x200f ||
			(r >= 0x202a && r <= 0x202e) || (r >= 0x2066 && r <= 0x2069) {
			return -1
		}
		switch r {
		case '\n', '\r', '\t':
			return ' '
		case '<', '>':
			return ' '
		}
		if r < 0x20 || r == 0x7f || (r >= 0x80 && r <= 0x9f) {
			return -1
		}
		return r
	}, raw)
	cleaned = strings.Join(strings.Fields(cleaned), " ")
	if maxRunes <= 0 {
		return cleaned
	}
	runes := []rune(cleaned)
	if len(runes) <= maxRunes {
		return cleaned
	}
	if maxRunes <= 3 {
		return string(runes[:maxRunes])
	}
	return strings.TrimRight(string(runes[:maxRunes-3]), " ") + "..."
}
