package daemon

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
)

const (
	actionMCPToolsBaselineList    = "mcp_tools_baseline_list"
	actionMCPToolsBaselineApprove = "mcp_tools_baseline_approve"
	actionMCPToolsBaselineReject  = "mcp_tools_baseline_reject"
)

// MCPToolsBaselineControlError carries a structured error code over
// local_ai_control for MCP tools baseline inspection, approval, and rejection.
type MCPToolsBaselineControlError struct {
	Code    string
	Message string
}

// Error returns the human-readable error message.
func (e *MCPToolsBaselineControlError) Error() string {
	if e == nil {
		return ""
	}
	if e.Message != "" {
		return e.Message
	}
	return e.Code
}

// SetMCPToolsBaselineStore attaches the daemon's persistent MCP tools/list
// baseline store to LocalAiController.
func (c *LocalAiController) SetMCPToolsBaselineStore(store *mcpproxy.ToolBaselineStore) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.ensureP2Locked().mcpToolsBaseline = store
	c.mu.Unlock()
}

// MCPToolsBaselineStore returns the attached MCP tools baseline store, lazily
// initializing one from stateDir when configured.
func (c *LocalAiController) MCPToolsBaselineStore() *mcpproxy.ToolBaselineStore {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	p2 := c.ensureP2Locked()
	if p2.mcpToolsBaseline == nil {
		p2.mcpToolsBaseline = mcpproxy.NewToolBaselineStoreWithClock(c.stateDir, c.now)
	}
	return p2.mcpToolsBaseline
}

func (c *LocalAiController) executeMCPToolsBaselineAction(action string, rawPayload json.RawMessage) (map[string]any, error) {
	store := c.MCPToolsBaselineStore()
	if store == nil {
		return nil, &MCPToolsBaselineControlError{
			Code:    "MCP_BASELINE_UNAVAILABLE",
			Message: "MCP tools baseline store is unavailable.",
		}
	}
	switch action {
	case actionMCPToolsBaselineList:
		return marshalToJSONMap(store.Snapshot())
	case actionMCPToolsBaselineApprove:
		req, err := decodeMCPToolsBaselineActionPayload(rawPayload, true)
		if err != nil {
			return nil, err
		}
		entry, err := store.Approve(req.ServerKey, req.ExpectedDigest)
		if err != nil {
			return nil, mapMCPToolsBaselineStoreErr(err)
		}
		return marshalToJSONMap(map[string]any{
			"approved": mcpproxy.ToolBaselineApprovedSummary{
				ServerKey:           entry.ServerKey,
				ServerID:            entry.ServerID,
				DisplayName:         entry.DisplayName,
				Transport:           entry.Transport,
				EndpointFingerprint: entry.EndpointFingerprint,
				ToolsListDigest:     entry.ToolsListDigest,
				ApprovedAt:          entry.ApprovedAt,
				ToolCount:           entry.ToolCount,
			},
			"snapshot": store.Snapshot(),
		})
	case actionMCPToolsBaselineReject:
		req, err := decodeMCPToolsBaselineActionPayload(rawPayload, false)
		if err != nil {
			return nil, err
		}
		pending, err := store.Reject(req.ServerKey, req.ExpectedDigest)
		if err != nil {
			return nil, mapMCPToolsBaselineStoreErr(err)
		}
		return marshalToJSONMap(map[string]any{
			"pending":  pending,
			"snapshot": store.Snapshot(),
		})
	default:
		return nil, errors.New("unsupported local_ai_control action")
	}
}

type mcpToolsBaselineDecisionPayload struct {
	ServerKey      string `json:"server_key"`
	ExpectedDigest string `json:"expected_digest"`
}

func decodeMCPToolsBaselineActionPayload(raw json.RawMessage, requireDigest bool) (mcpToolsBaselineDecisionPayload, error) {
	if len(bytes.TrimSpace(raw)) == 0 {
		return mcpToolsBaselineDecisionPayload{}, &MCPToolsBaselineControlError{
			Code:    "INVALID_REQUEST",
			Message: "server_key and expected_digest are required.",
		}
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var req mcpToolsBaselineDecisionPayload
	if err := dec.Decode(&req); err != nil {
		return mcpToolsBaselineDecisionPayload{}, &MCPToolsBaselineControlError{
			Code:    "INVALID_REQUEST",
			Message: "Invalid MCP tools baseline request payload.",
		}
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return mcpToolsBaselineDecisionPayload{}, &MCPToolsBaselineControlError{
			Code:    "INVALID_REQUEST",
			Message: "Invalid MCP tools baseline request payload.",
		}
	}
	req.ServerKey = strings.TrimSpace(req.ServerKey)
	req.ExpectedDigest = strings.TrimSpace(req.ExpectedDigest)
	if req.ServerKey == "" || (requireDigest && req.ExpectedDigest == "") {
		return mcpToolsBaselineDecisionPayload{}, &MCPToolsBaselineControlError{
			Code:    "INVALID_REQUEST",
			Message: "server_key and expected_digest are required.",
		}
	}
	return req, nil
}

func mapMCPToolsBaselineStoreErr(err error) error {
	switch {
	case errors.Is(err, mcpproxy.ErrBaselineDigestMismatch):
		return &MCPToolsBaselineControlError{
			Code:    "MCP_BASELINE_DIGEST_MISMATCH",
			Message: "Tool definitions changed again before approval; review the latest changes and retry.",
		}
	case errors.Is(err, mcpproxy.ErrBaselineStoreCorrupted):
		return &MCPToolsBaselineControlError{
			Code:    "MCP_BASELINE_STORE_CORRUPTED",
			Message: "Local MCP tool baseline store is unreadable or unsafe; failing closed.",
		}
	case errors.Is(err, mcpproxy.ErrBaselineInvalidRequest):
		return &MCPToolsBaselineControlError{
			Code:    "INVALID_REQUEST",
			Message: "Valid server_key and expected_digest are required.",
		}
	default:
		return &MCPToolsBaselineControlError{
			Code:    "BASELINE_PERSIST_FAILED",
			Message: "Failed to persist local MCP tool baseline.",
		}
	}
}

func classifyMCPToolsBaselineError(err error) (code, message string, ok bool) {
	var baselineErr *MCPToolsBaselineControlError
	if errors.As(err, &baselineErr) {
		return baselineErr.Code, baselineErr.Message, true
	}
	return "", "", false
}

func resolveMCPToolsBaselineStore(explicit *mcpproxy.ToolBaselineStore, stateDir string) *mcpproxy.ToolBaselineStore {
	if explicit != nil {
		return explicit
	}
	trimmed := strings.TrimSpace(stateDir)
	if trimmed == "" {
		return nil
	}
	return mcpproxy.NewToolBaselineStore(trimmed)
}

// MCPToolsBaselineHTTPHandler returns the owner-only control HTTP handler
// serving /v1/mcp-baselines on the local control socket, or nil when disabled.
func (d *Daemon) MCPToolsBaselineHTTPHandler() http.Handler {
	if d == nil || d.mcpToolsBaseline == nil {
		return nil
	}
	return d.mcpToolsBaseline.HTTPHandler()
}
