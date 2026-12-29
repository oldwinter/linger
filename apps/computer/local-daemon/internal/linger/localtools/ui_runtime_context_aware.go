package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

const (
	// computerMCPDeferMaxContextWindow matches DEFER_COMPUTER_MCP_MAX_CONTEXT_WINDOW
	// in apps/computer/tools/pi-mcp.mjs so non-UI constrained local Pi turns
	// defer computer GUI tool schemas behind tool_search.
	computerMCPDeferMaxContextWindow  = 64 * 1024
	deferredComputerServerDescription = "Live browser and desktop GUI automation (ui_exec, ui_reset). Load via tool_search when GUI or browser interaction is needed."
)

var structuredUIPromptMarkers = []string{
	"mcp__computer__",
	"ui_exec",
	"ui_reset",
	"humanlike-browse",
	"ui.page(",
	"ui.humanpage(",
	"ui.app(",
	"ui.window(",
	"ui.computer.",
	"http://",
	"https://",
	"file:///",
}

func isLocalComputerModel(spec provider.OperationSpec) bool {
	if !strings.EqualFold(strings.TrimSpace(spec.Provider), "pi") {
		return false
	}
	if spec.ExternalGateway != nil {
		return false
	}
	effective := strings.TrimSpace(spec.Model)
	if effective == "" || strings.EqualFold(effective, "pi-default") || strings.EqualFold(effective, "default") {
		effective = strings.TrimSpace(spec.DefaultModel)
	}
	return native.IsLocalRawToolCallModel(spec.LocalEngine, effective, "", "")
}

func hasStructuredUIIntent(prompt string) bool {
	if prompt == "" {
		return false
	}
	lower := strings.ToLower(prompt)
	for _, marker := range structuredUIPromptMarkers {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

// computerMCPExposureForSpec selects initial exposure for the local computer
// MCP server. Fresh non-UI turns on constrained (<= 64K) local Pi models emit
// context-aware automatic deferral ("auto", contextAware=true) so Turn 0 defers
// computer tools behind tool_search while follow-up UI-active turns, larger
// windows, BYOK, and cloud models automatically promote to direct exposure.
func computerMCPExposureForSpec(spec provider.OperationSpec) (exposure string, contextAware bool, description string) {
	if !isLocalComputerModel(spec) {
		return "", false, ""
	}
	if raw, ok := spec.Environment["LINGER_PI_DEFER_EXTERNAL_MCP"]; ok {
		trimmed := strings.TrimSpace(strings.ToLower(raw))
		if trimmed == "0" || trimmed == "false" {
			return "", false, ""
		}
	}
	if strings.TrimSpace(spec.ResumeSessionID) != "" || spec.PreviousSession != nil || spec.ResumeAfterYield {
		return "", false, ""
	}
	if spec.ContextWindow <= 0 || spec.ContextWindow > computerMCPDeferMaxContextWindow {
		return "", false, ""
	}
	if hasStructuredUIIntent(spec.Prompt) {
		return "", false, ""
	}
	return "auto", true, deferredComputerServerDescription
}
