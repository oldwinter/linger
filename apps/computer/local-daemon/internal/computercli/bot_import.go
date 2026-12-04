package computercli

import (
	"errors"
	"fmt"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/botimport"
)

func (c *cli) executeBotImport(parsed command) (int, error) {
	sources, err := botimport.ParseSourceFilter(parsed.importSource)
	if err != nil {
		return 0, newError(categoryUsage, err.Error())
	}
	homeDir := strings.TrimSpace(parsed.importHomeDir)
	if homeDir == "" {
		homeDir = c.deps.homeDirectory
	}
	preview, err := botimport.DiscoverAndPreview(botimport.PreviewOptions{
		HomeDir: homeDir,
		Sources: sources,
	})
	if err != nil {
		return 0, newError(categoryInternal, err.Error())
	}
	if parsed.name == "bot-import-preview" {
		if parsed.json {
			c.out(marshalReport(preview))
		} else {
			c.out(formatBotImportPreview(preview))
		}
		return 0, nil
	}
	result, err := botimport.ApplyImport(botimport.ApplyOptions{
		Preview:     preview,
		CandidateID: parsed.importCandidateID,
		Confirm:     parsed.importConfirm,
	})
	if err != nil {
		switch {
		case errors.Is(err, botimport.ErrConfirmationRequired):
			return 0, newError(categoryUsage, "Refusing to import without --confirm. Run bot-import preview first, then pass --confirm.")
		case errors.Is(err, botimport.ErrCandidateNotFound):
			return 0, newError(categoryUsage, err.Error())
		default:
			return 0, newError(categoryInternal, err.Error())
		}
	}
	if parsed.json {
		c.out(marshalReport(result))
	} else {
		c.out(formatBotImportApplyResult(result))
	}
	return 0, nil
}

func formatBotImportPreview(preview botimport.ImportPreview) string {
	var b strings.Builder
	if len(preview.Candidates) == 0 {
		b.WriteString("No importable OpenClaw, Hermes, or Orca bots were found.\n")
		return b.String()
	}
	fmt.Fprintf(&b, "Found %d importable bot(s):\n", len(preview.Candidates))
	for _, candidate := range preview.Candidates {
		fmt.Fprintf(&b, "\n- %s [%s] (%s)\n", candidate.Name, candidate.Source, candidate.ID)
		fmt.Fprintf(&b, "  Files: %d (%d chars), Redactions: %d, Blocked sensitive entries: %d\n",
			len(candidate.Files), candidate.TotalChars, candidate.TotalRedactions, len(candidate.SkippedSensitiveFiles))
		for _, warning := range candidate.Warnings {
			fmt.Fprintf(&b, "  Warning: %s\n", warning)
		}
	}
	return b.String()
}

func formatBotImportApplyResult(result botimport.ApplyResult) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Prepared %s payload for %s (%s from %s)\n", result.Action, result.Name, result.CandidateID, result.Source)
	fmt.Fprintf(&b, "Redactions applied: %d\n", result.TotalRedactions)
	return b.String()
}
