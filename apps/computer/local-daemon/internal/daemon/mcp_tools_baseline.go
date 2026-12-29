package daemon

import (
	"bytes"
	"encoding/json"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
)

const serviceFeatureMcpToolsBaseline = "mcp_tools_baseline"

// negotiatedMcpDiagnosis strips optional mcp_diagnosis payloads when the Agent
// Service does not advertise serviceFeatureMcpDiagnosis, and projects
// tools_changed entries to legacy-safe policy_blocked when the Agent Service
// advertises serviceFeatureMcpDiagnosis without serviceFeatureMcpToolsBaseline.
func (d *Daemon) negotiatedMcpDiagnosis(event protocol.Event) protocol.Event {
	if event.Type != protocol.EventOperationEvent || !bytes.Contains(event.Payload, []byte(`"mcp_diagnosis"`)) {
		return event
	}
	allowDiagnosis := d.mcpDiagnosis.Load()
	allowBaseline := d.mcpToolsBaselineFeature.Load()
	if allowDiagnosis && allowBaseline {
		return event
	}
	var body map[string]any
	if json.Unmarshal(event.Payload, &body) != nil {
		return event
	}
	kind, _ := body["type"].(string)
	if kind != "status.changed" || body["mcp_diagnosis"] == nil {
		return event
	}
	if !allowDiagnosis {
		delete(body, "mcp_diagnosis")
		if rewritten, err := json.Marshal(body); err == nil {
			event.Payload = rewritten
		}
		return event
	}
	diag, ok := body["mcp_diagnosis"].(map[string]any)
	if !ok {
		return event
	}
	if !projectMcpDiagnosisForLegacyGateway(diag) {
		return event
	}
	if rewritten, err := json.Marshal(body); err == nil {
		event.Payload = rewritten
	}
	return event
}

func projectMcpDiagnosisForLegacyGateway(diag map[string]any) bool {
	changed := false
	if servers, ok := diag["servers"].([]any); ok {
		for _, item := range servers {
			server, ok := item.(map[string]any)
			if !ok {
				continue
			}
			if reason, _ := server["reason"].(string); reason == string(mcpproxy.ReasonToolsChanged) {
				server["reason"] = string(mcpproxy.ReasonPolicyBlocked)
				server["detail"] = "MCP server is blocked by policy"
				server["retryable"] = false
				changed = true
			}
		}
	}
	if route, _ := diag["settings_route"].(string); route == mcpproxy.ToolsBaselineSettingsRoute {
		diag["settings_route"] = mcpproxy.DefaultSettingsRoute
		changed = true
	}
	return changed
}
