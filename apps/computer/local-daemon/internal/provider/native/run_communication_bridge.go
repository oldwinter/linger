package native

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runcommunication"
)

// RunCommunicationMCPServerName is the managed loopback MCP server name
// mounted across Claude, Antigravity, Pi, and DeepSeek Harness (dsh).
const RunCommunicationMCPServerName = runcommunication.BridgeMCPServerName

// CommunicationEvents pairs a bridge receipt with its action, without
// publishing arguments or duplicating the runtime's own MCP activity.
func CommunicationEvents(id string, a runcommunication.BridgeAuditEvent) []Event {
	return []Event{
		{Kind: EventToolCall, InvocationID: id, ToolName: a.ToolName, ActivityKind: ActivityNone,
			Input: map[string]any{"run_communication_action": a.Action}},
		{Kind: EventToolOutput, InvocationID: id, ToolName: a.ToolName,
			IsError: a.State != runcommunication.Confirmed, Output: string(a.State)},
	}
}

// RuntimeSupportsRunCommunication reports whether runtime kind participates in
// the unified 5-runtime isolated run communication contract (Codex native tool
// RPC + loopback MCP bridge for Claude, Antigravity, Pi, and DeepSeek dsh).
func RuntimeSupportsRunCommunication(kind string) bool {
	switch strings.TrimSpace(kind) {
	case "codex", "claude", "antigravity", "pi", "dsh":
		return true
	default:
		return false
	}
}

// runCommunicationShapeEnabled reports whether a non-Codex runtime Operation
// carries the managed run-communication MCP shape. It never starts a listener.
// PrepareOnly uses the explicit prepare-shape signal and does not require a
// Client. runCommunicationEnabled adds the active-run and reviewer requester
// checks for real runs. Both fail closed on ReadOnlySweep or a missing Pi
// extension.
func runCommunicationShapeEnabled(kind string, profile Profile, spec RunSpec) bool {
	switch strings.TrimSpace(kind) {
	case "claude", "antigravity", "pi", "dsh":
	default:
		return false
	}
	if spec.PrepareOnly {
		if !spec.PrepareRunCommunicationShape {
			return false
		}
	} else if spec.Communication == nil {
		return false
	}
	if kind == "claude" && spec.ClaudePolicy != nil && spec.ClaudePolicy.ReadOnlySweep {
		return false
	}
	if kind == "pi" && strings.TrimSpace(profile.ManagedMCPExtension) == "" {
		return false
	}
	return spec.PermissionReviewer == nil || spec.PermissionReviewer.PolicyMode() == permission.PolicyModeDefault
}

func runCommunicationEnabled(kind string, profile Profile, spec RunSpec) bool {
	if spec.PrepareOnly || !runCommunicationShapeEnabled(kind, profile, spec) {
		return false
	}
	r := spec.PermissionReviewer
	if r == nil {
		return spec.Communication.Standard()
	}
	return r.Requester != nil && r.PolicyMode() == permission.PolicyModeDefault
}

const runCommunicationPlaceholderURL = "http://127.0.0.1:0"

// isActiveRunCommunicationTool recognizes only the four qualified MCP names
// mounted by a live bridge. The runtime hook must continue reviewing every
// other MCP tool, including near-miss names and other servers.
func isQualifiedRunCommunicationTool(tool string) bool {
	for _, name := range runcommunication.ToolNames {
		if tool == "mcp__"+RunCommunicationMCPServerName+"__"+name {
			return true
		}
	}
	return false
}

func isActiveRunCommunicationTool(spec RunSpec, tool string) bool {
	return spec.RunCommunicationBridgeActive && isQualifiedRunCommunicationTool(tool)
}

// StartRunCommunicationBridgeForSpec launches an ephemeral per-Operation
// loopback MCP bridge for Claude, Antigravity, Pi, or DeepSeek dsh and returns
// the cloned RunSpec augmented with the bridge MCP entry, Claude MCP tool
// allowlist (when applicable), and run communication instructions.
//
// When run communication is ineligible (for example during ReadOnlySweep,
// PrepareOnly, or missing grant), it returns (nil, spec, false, nil) without
// mutating spec or opening any listener.
func StartRunCommunicationBridgeForSpec(kind string, profile Profile, spec RunSpec) (*runcommunication.Bridge, RunSpec, bool, error) {
	if !runCommunicationEnabled(kind, profile, spec) {
		return nil, spec, false, nil
	}
	var reviewerFn runcommunication.ReviewerFunc
	if reviewer := spec.PermissionReviewer; reviewer != nil {
		reviewerFn = func(ctx context.Context, toolName string, req runcommunication.Request) (runcommunication.ReviewDecision, string) {
			encoded, err := json.Marshal(req)
			if err != nil {
				return runcommunication.ReviewDeny, ""
			}
			verdict := reviewer.Review(ctx, permission.Request{
				Action: permission.Action{
					Runtime: kind,
					Surface: "connected_app",
					Tool:    toolName,
					Input:   string(encoded),
				},
			})
			switch verdict.Decision {
			case permission.Allow:
				return runcommunication.ReviewAllow, verdict.Message
			case permission.Deny:
				return runcommunication.ReviewDeny, verdict.Message
			case permission.NeedsApproval:
				return runcommunication.ReviewNeedsApproval, verdict.Message
			default:
				return runcommunication.ReviewUnknown, verdict.Message
			}
		}
	}

	bridge, err := runcommunication.StartBridge(runcommunication.BridgeOptions{
		Runtime:  kind,
		Client:   spec.Communication,
		Reviewer: reviewerFn,
		OnAudit:  spec.ObserveCommunication,
	})
	if err != nil {
		return nil, spec, false, err
	}

	augmented, err := augmentSpecWithRunCommunicationBridge(kind, spec, bridge.URL())
	if err != nil {
		bridge.Close()
		return nil, spec, false, err
	}
	augmented.RunCommunicationBridgeActive = true
	return bridge, augmented, true, nil
}

func augmentSpecWithRunCommunicationBridge(kind string, spec RunSpec, bridgeURL string) (RunSpec, error) {
	mergedMCP, err := mergeRunCommunicationMCPServer(spec.MCPServers, bridgeURL, kind == "pi")
	if err != nil {
		return spec, err
	}
	spec.MCPServers = mergedMCP

	if kind == "claude" && spec.ClaudePolicy != nil {
		clonedPolicy := *spec.ClaudePolicy
		clonedPolicy.MCPToolNames = slices.Clone(spec.ClaudePolicy.MCPToolNames)
		for _, toolName := range runcommunication.ToolNames {
			qualified := "mcp__" + RunCommunicationMCPServerName + "__" + toolName
			if !slices.Contains(clonedPolicy.MCPToolNames, qualified) {
				clonedPolicy.MCPToolNames = append(clonedPolicy.MCPToolNames, qualified)
			}
		}
		spec.ClaudePolicy = &clonedPolicy
	}

	// Only DSH composes the base and developer fields separately. The
	// other adapters consume the resolver's already assembled system prompt.
	if kind == "dsh" && (spec.DeveloperInstructions != nil || spec.BaseInstructions != nil) {
		var current string
		if spec.DeveloperInstructions != nil {
			current = *spec.DeveloperInstructions
		}
		joined := appendRunToolInstructions(current)
		spec.DeveloperInstructions = &joined
	} else {
		spec.SystemPrompt = appendRunToolInstructions(spec.SystemPrompt)
	}
	return spec, nil
}

func appendRunToolInstructions(base string) string {
	trimmed := strings.TrimSpace(base)
	if trimmed == "" {
		return runToolInstructions
	}
	return trimmed + "\n\n" + runToolInstructions
}

func mergeRunCommunicationMCPServer(raw json.RawMessage, bridgeURL string, direct bool) (json.RawMessage, error) {
	normalized := mcpNamespace(raw)
	doc, servers, ok := decodeMCPDocument(normalized)
	if !ok {
		return nil, fmt.Errorf("invalid MCPServers JSON while mounting %s", RunCommunicationMCPServerName)
	}
	clonedServers := make(map[string]any, len(servers)+1)
	for name, cfg := range servers {
		clonedServers[name] = cfg
	}
	server := map[string]any{
		"type": "http",
		"url":  bridgeURL,
	}
	if direct {
		server["exposure"] = "direct"
	}
	clonedServers[RunCommunicationMCPServerName] = server
	doc["mcpServers"] = clonedServers
	encoded, err := json.Marshal(doc)
	if err != nil {
		return nil, err
	}
	return encoded, nil
}

type runCommunicationRuntime struct {
	kind    string
	profile Profile
	inner   Runtime
}

func wrapRunCommunicationRuntime(kind string, profile Profile, inner Runtime) Runtime {
	if inner == nil {
		return nil
	}
	return &runCommunicationRuntime{
		kind:    kind,
		profile: profile,
		inner:   inner,
	}
}

func (r *runCommunicationRuntime) Start(ctx context.Context, prompt string, spec RunSpec) (*Run, error) {
	if spec.PrepareOnly && runCommunicationShapeEnabled(r.kind, r.profile, spec) {
		// Shape augmentation is deliberately listener-free. The real Run replaces
		// this placeholder with the bridge URL when it adopts the resident.
		shaped, err := augmentSpecWithRunCommunicationBridge(r.kind, spec, runCommunicationPlaceholderURL)
		if err != nil {
			return nil, err
		}
		return r.inner.Start(ctx, prompt, shaped)
	}
	bridge, augmented, enabled, err := StartRunCommunicationBridgeForSpec(r.kind, r.profile, spec)
	if err != nil {
		return nil, err
	}
	if !enabled || bridge == nil {
		return r.inner.Start(ctx, prompt, spec)
	}

	stop := context.AfterFunc(ctx, bridge.Close)
	run, err := r.inner.Start(ctx, prompt, augmented)
	if err != nil {
		stop()
		bridge.Close()
		return nil, err
	}

	// Revoke the ephemeral loopback bridge the moment the Operation's outcome
	// settles or the parent context cancels.
	wrappedOutcome := make(chan Outcome, 1)
	go func() {
		defer close(wrappedOutcome)
		defer stop()
		var out Outcome
		var ok bool
		if run.Outcome != nil {
			out, ok = <-run.Outcome
		}
		bridge.Close()
		if ok {
			wrappedOutcome <- out
		}
	}()

	return &Run{
		Events:  run.Events,
		Outcome: wrappedOutcome,
		Steer:   run.Steer,
	}, nil
}
