package native

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runcommunication"
)

const (
	maxRunCommRawInputBytes   = 32768
	maxRunCommTextBytes       = 16384
	maxRunCommDecisionOptions = 6
)

// runCommunicationBareToolName extracts the exact unqualified teamhub_run_*
// tool name from a canonical qualified MCP name mounted by the run
// communication bridge. Any whitespace, case mismatch, or non-allowlisted name
// fails closed.
func runCommunicationBareToolName(qualifiedTool string) (string, bool) {
	const prefix = "mcp__" + RunCommunicationMCPServerName + "__"
	if !strings.HasPrefix(qualifiedTool, prefix) {
		return "", false
	}
	bare := strings.TrimPrefix(qualifiedTool, prefix)
	if runcommunication.ToolAction(bare) == "" {
		return "", false
	}
	return bare, true
}

// isSafeRunCommunicationACPKind enforces an explicit safe-kind allowlist for
// ACP session/request_permission calls targeting the run communication bridge.
// Dangerous or unexpected ACP kinds (execute, edit, delete, write, move,
// fetch, switch_mode, read, search, think, or unknown custom kinds) always
// fail closed to PermissionReviewer.
func isSafeRunCommunicationACPKind(kind string) bool {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "", "other", "mcp":
		return true
	default:
		return false
	}
}

// decodeStrictJSONObject parses a single JSON object without duplicate keys or
// trailing tokens, rejecting null, arrays, primitives, and malformed payloads.
func decodeStrictJSONObject(raw []byte) (map[string]any, bool) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	tok, err := dec.Token()
	if err != nil {
		return nil, false
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '{' {
		return nil, false
	}
	out := make(map[string]any)
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return nil, false
		}
		key, ok := keyTok.(string)
		if !ok {
			return nil, false
		}
		if _, dup := out[key]; dup {
			return nil, false
		}
		var val any
		if err := dec.Decode(&val); err != nil {
			return nil, false
		}
		out[key] = val
	}
	endTok, err := dec.Token()
	if err != nil {
		return nil, false
	}
	if endDelim, ok := endTok.(json.Delim); !ok || endDelim != '}' {
		return nil, false
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, false
	}
	return out, true
}

// isSafeRunCommunicationInputObject checks that every key and value type in
// obj matches the exact parameter allowlist of bareTool from
// internal/runcommunication/bridge.go. Any shell/command/file/path/URL/hijack
// key or mismatched value shape fails closed.
func isSafeRunCommunicationInputObject(bareTool string, obj map[string]any) bool {
	if len(obj) == 0 {
		return true
	}
	switch bareTool {
	case "teamhub_run_reply", "teamhub_run_progress":
		for key, val := range obj {
			if key != "text" {
				return false
			}
			text, ok := val.(string)
			if !ok || len(text) > maxRunCommTextBytes {
				return false
			}
		}
		return true
	case "teamhub_run_decision":
		for key, val := range obj {
			switch key {
			case "text":
				text, ok := val.(string)
				if !ok || len(text) > maxRunCommTextBytes {
					return false
				}
			case "options":
				items, ok := val.([]any)
				if !ok || len(items) > maxRunCommDecisionOptions {
					return false
				}
				for _, item := range items {
					if _, isStr := item.(string); !isStr {
						return false
					}
				}
			default:
				return false
			}
		}
		return true
	case "teamhub_run_status":
		for key, val := range obj {
			if key != "receipt" {
				return false
			}
			receipt, ok := val.(string)
			if !ok {
				return false
			}
			switch receipt {
			case "reply", "progress", "decision":
			default:
				return false
			}
		}
		return true
	default:
		return false
	}
}

// isSafeRunCommunicationRawInput verifies that rawInput for qualifiedTool is
// either empty or a strictly decoded JSON object containing only that tool's
// allowlisted run-communication parameters.
func isSafeRunCommunicationRawInput(qualifiedTool string, raw json.RawMessage) bool {
	bare, ok := runCommunicationBareToolName(qualifiedTool)
	if !ok {
		return false
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return true
	}
	if len(trimmed) > maxRunCommRawInputBytes {
		return false
	}
	obj, ok := decodeStrictJSONObject(trimmed)
	if !ok {
		return false
	}
	return isSafeRunCommunicationInputObject(bare, obj)
}

// shouldAutoAllowActiveRunCommunicationToolCall is the fail-closed guard used
// by non-ACP bridge adapters (Claude and Pi) before skipping their outer
// PermissionReviewer in favor of the loopback bridge's single-review path.
func shouldAutoAllowActiveRunCommunicationToolCall(
	bridgeActive bool,
	reviewer *permission.Reviewer,
	canonicalName string,
	rawInput json.RawMessage,
) bool {
	if !bridgeActive {
		return false
	}
	if reviewer != nil && reviewer.PolicyMode() == permission.PolicyModeReadOnlySweep {
		return false
	}
	if !isQualifiedRunCommunicationTool(canonicalName) {
		return false
	}
	return isSafeRunCommunicationRawInput(canonicalName, rawInput)
}

// shouldAutoAllowActiveRunCommunicationACPCall is the fail-closed guard used
// by ACP adapters (byor_acp and antigravity_runtime) before short-circuiting
// PermissionReviewer for an active run-communication bridge call.
//
// It strictly inspects only the authoritative call.Name field (never untrusted
// call.Title), enforces the explicit safe-kind allowlist, requires empty
// Locations, verifies !isACPCommandCall and !isFileMutationTool, and validates
// rawInput against the exact teamhub_run_* MCP parameter schema.
func shouldAutoAllowActiveRunCommunicationACPCall(spec RunSpec, call acpUpdate) bool {
	if !isActiveRunCommunicationTool(spec, call.Name) {
		return false
	}
	if !shouldAutoAllowActiveRunCommunicationToolCall(spec.RunCommunicationBridgeActive, spec.PermissionReviewer, call.Name, call.RawInput) {
		return false
	}
	if !isSafeRunCommunicationACPKind(call.Kind) {
		return false
	}
	if len(call.Locations) > 0 {
		return false
	}
	if isFileMutationTool(call, call.Name) {
		return false
	}
	input := normalizeToolInput(antigravityInput(call.RawInput))
	return !isACPCommandCall(call, call.Name, input)
}

// acpPriorDisqualifiesRunCommAutoAllow reports whether an earlier ACP
// tool_call frame for the same toolCallId carried conflicting identity or
// dangerous attributes that must prevent run-communication auto-allow even if
// a later session/request_permission frame omits or overwrites them.
func acpPriorDisqualifiesRunCommAutoAllow(prior, call acpUpdate, enrichedName string) bool {
	if prior.Name != "" && call.Name != "" && prior.Name != call.Name {
		return true
	}
	if !isSafeRunCommunicationACPKind(prior.Kind) {
		return true
	}
	if len(prior.Locations) > 0 {
		return true
	}
	if isShellToolName(prior.Title) || fileMutationToolNames[strings.ToLower(strings.TrimSpace(prior.Title))] {
		return true
	}
	if isQualifiedRunCommunicationTool(enrichedName) && isNonNullJSON(prior.RawInput) &&
		!isSafeRunCommunicationRawInput(enrichedName, prior.RawInput) {
		return true
	}
	return false
}
