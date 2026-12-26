package runcommunication

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// BridgeMCPServerName is the canonical managed MCP server name mounted for
	// non-Codex runtimes (Claude, Antigravity, Pi, DeepSeek Harness) so all 5
	// runtimes share the exact same th_run_* communication contract.
	BridgeMCPServerName = "linger_run_comm"

	bridgeProtocolVersion   = "2025-03-26"
	bridgeMaxRequestBytes   = 64 * 1024
	bridgeReadHeaderTimeout = 5 * time.Second
	bridgeTokenPrefix       = "lx_rcomm_" //nolint:gosec // Non-secret token prefix for ephemeral loopback run-communication bridge paths.
)

// ToolNames enumerates the exact four fixed native run communication tools.
var ToolNames = []string{
	"teamhub_run_reply",
	"teamhub_run_progress",
	"teamhub_run_decision",
	"teamhub_run_status",
}

// ToolAction maps a fixed tool name to its runcommunication action verb,
// returning "" for any unknown tool name.
func ToolAction(name string) string {
	switch name {
	case "teamhub_run_reply", "teamhub_run_progress", "teamhub_run_decision", "teamhub_run_status":
		return strings.TrimPrefix(name, "teamhub_run_")
	default:
		return ""
	}
}

// ToolSpecs returns the canonical MCP tool definitions for the four fixed
// run communication tools, each enforcing additionalProperties: false.
func ToolSpecs() []map[string]any {
	tools := make([]map[string]any, 0, 4)
	for _, spec := range []struct {
		action      string
		description string
	}{
		{"reply", "Send a final public answer once to the current conversation. Never send private reasoning, drafts or silent outcomes."},
		{"progress", "Publish one explicit progress update to this conversation. This does not finish the reply."},
		{"decision", "Ask the Sponsor to choose from the supplied options in the current conversation."},
		{"status", "Check a native action receipt without sending. An unknown receipt must not trigger a resend."},
	} {
		fields := map[string]any{"text": map[string]any{"type": "string"}}
		required := []string{"text"}
		switch spec.action {
		case "decision":
			fields["options"] = map[string]any{
				"type":     "array",
				"items":    map[string]any{"type": "string"},
				"minItems": 2,
				"maxItems": 6,
			}
			required = append(required, "options")
		case "status":
			fields = map[string]any{
				"receipt": map[string]any{
					"type": "string",
					"enum": []string{"reply", "progress", "decision"},
				},
			}
			required = []string{"receipt"}
		}
		tools = append(tools, map[string]any{
			"name":        "teamhub_run_" + spec.action,
			"description": spec.description,
			"inputSchema": map[string]any{
				"type":                 "object",
				"properties":           fields,
				"required":             required,
				"additionalProperties": false,
			},
		})
	}
	return tools
}

// ParseToolCall strictly validates one tool call fail-closed using
// DisallowUnknownFields so caller-supplied room_id, inbox, target, url,
// tenant_id, or any extra field is rejected unconditionally.
func ParseToolCall(toolName string, rawArgs json.RawMessage) (Request, bool) {
	action := ToolAction(toolName)
	if action == "" || len(rawArgs) == 0 || len(rawArgs) > 32768 {
		return Request{}, false
	}
	var args struct {
		Text    string   `json:"text"`
		Options []string `json:"options"`
		Receipt string   `json:"receipt"`
	}
	dec := json.NewDecoder(bytes.NewReader(rawArgs))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&args); err != nil {
		return Request{}, false
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return Request{}, false
	}
	req := Request{
		Action:  action,
		Text:    args.Text,
		Receipt: args.Receipt,
		Options: args.Options,
	}
	if action == "status" {
		return req, req.Text == "" && req.Options == nil &&
			(req.Receipt == "reply" || req.Receipt == "progress" || req.Receipt == "decision")
	}
	trimmed := strings.TrimSpace(req.Text)
	if trimmed == "" || trimmed == "NO_REPLY" || len(req.Text) > 16384 || req.Receipt != "" {
		return Request{}, false
	}
	if action == "decision" {
		if len(req.Options) < 2 || len(req.Options) > 6 {
			return Request{}, false
		}
		for _, opt := range req.Options {
			if strings.TrimSpace(opt) == "" {
				return Request{}, false
			}
		}
		return req, true
	}
	return req, req.Options == nil
}

// ReviewDecision enumerates verdicts returned by ReviewerFunc.
type ReviewDecision string

// ReviewDecision verdicts enforced before any run-communication bridge action.
const (
	ReviewAllow         ReviewDecision = "allow"
	ReviewDeny          ReviewDecision = "deny"
	ReviewNeedsApproval ReviewDecision = "needs_approval"
	ReviewUnknown       ReviewDecision = "unknown"
)

// ReviewerFunc evaluates an authorized run communication tool call against the
// active Operation's permission reviewer before any TeamHub network call.
type ReviewerFunc func(ctx context.Context, toolName string, req Request) (decision ReviewDecision, message string)

// BridgeCallResult captures the sanitized outcome of one tool invocation.
type BridgeCallResult struct {
	State         State
	Message       string
	NeedsApproval bool
}

// BridgeAuditEvent emits non-secret lifecycle telemetry for one tool call.
type BridgeAuditEvent struct {
	Runtime       string
	ToolName      string
	Action        string
	State         State
	NeedsApproval bool
}

// BridgeOptions configures a loopback per-Operation MCP run communication bridge.
type BridgeOptions struct {
	Runtime  string
	Client   *Client
	Reviewer ReviewerFunc
	OnAudit  func(BridgeAuditEvent)
}

// Bridge exposes the four fixed th_run_* communication actions as a strict,
// ephemeral loopback Streamable-HTTP MCP server bound to one Operation.
// Closing the Bridge immediately revokes the capability path and stops the
// listener so parked resident runtimes can never reach a finished Operation.
type Bridge struct {
	runtime  string
	client   *Client
	reviewer ReviewerFunc
	onAudit  func(BridgeAuditEvent)

	path   string
	server *http.Server
	addr   string

	execMu         sync.Mutex
	deniedLatch    atomic.Bool
	writeUncertain atomic.Bool
	closed         atomic.Bool
	closeOnce      sync.Once
}

// StartBridge launches an ephemeral 127.0.0.1 Streamable-HTTP MCP bridge for
// one Operation's runcommunication.Client.
func StartBridge(opts BridgeOptions) (*Bridge, error) {
	if opts.Client == nil {
		return nil, errors.New("runcommunication bridge requires a non-nil Client")
	}
	token, err := freshBridgeToken()
	if err != nil {
		return nil, fmt.Errorf("generate runcommunication bridge token: %w", err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("listen runcommunication loopback bridge: %w", err)
	}
	b := &Bridge{
		runtime:  strings.TrimSpace(opts.Runtime),
		client:   opts.Client,
		reviewer: opts.Reviewer,
		onAudit:  opts.OnAudit,
		path:     "/mcp/" + bridgeTokenPrefix + token,
		addr:     listener.Addr().String(),
	}
	b.server = &http.Server{
		Handler:           b,
		ReadHeaderTimeout: bridgeReadHeaderTimeout,
		IdleTimeout:       30 * time.Second,
	}
	go func() {
		_ = b.server.Serve(listener)
	}()
	return b, nil
}

func freshBridgeToken() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

// URL returns the ephemeral loopback Streamable-HTTP MCP endpoint URL for this
// Operation. Never log this URL with its embedded capability token.
func (b *Bridge) URL() string {
	if b == nil {
		return ""
	}
	return "http://" + b.addr + b.path
}

// Closed reports whether the bridge has been revoked and stopped.
func (b *Bridge) Closed() bool {
	return b == nil || b.closed.Load()
}

// Close immediately revokes the bridge and shuts down its loopback listener.
func (b *Bridge) Close() {
	if b == nil {
		return
	}
	b.closeOnce.Do(func() {
		b.closed.Store(true)
		if b.server != nil {
			_ = b.server.Close()
		}
	})
}

// ExecuteToolCall runs one tool call through the exact same fail-closed parser,
// denied-write latch (#1941), uncertain-write receipt-only guard, permission
// reviewer, and pinned th_run_* client used by Codex.
func (b *Bridge) ExecuteToolCall(ctx context.Context, toolName string, rawArgs json.RawMessage) BridgeCallResult {
	if b == nil || b.closed.Load() {
		return BridgeCallResult{State: Denied, Message: string(Denied)}
	}
	action := ToolAction(toolName)
	if action == "" {
		return BridgeCallResult{State: Denied, Message: string(Denied)}
	}

	b.execMu.Lock()
	defer b.execMu.Unlock()

	if b.closed.Load() || ctx.Err() != nil {
		return BridgeCallResult{State: Denied, Message: string(Denied)}
	}
	result := b.executeLocked(ctx, toolName, rawArgs)
	if result.Message == "" {
		result.Message = string(result.State)
	}
	if b.onAudit != nil {
		b.onAudit(BridgeAuditEvent{
			Runtime:       b.runtime,
			ToolName:      toolName,
			Action:        action,
			State:         result.State,
			NeedsApproval: result.NeedsApproval,
		})
	}
	return result
}

func (b *Bridge) executeLocked(ctx context.Context, toolName string, rawArgs json.RawMessage) BridgeCallResult {
	req, ok := ParseToolCall(toolName, rawArgs)
	if !ok || b.client == nil || b.closed.Load() || b.deniedLatch.Load() {
		return BridgeCallResult{State: Denied}
	}
	// A receipt lookup is the only safe action after an ambiguous write.
	if b.writeUncertain.Load() && req.Action != "status" {
		return BridgeCallResult{State: Unknown}
	}
	if b.reviewer != nil {
		decision, msg := b.reviewer(ctx, toolName, req)
		switch decision {
		case ReviewAllow:
		case ReviewDeny:
			b.deniedLatch.Store(true)
			return BridgeCallResult{State: Denied, Message: msg}
		case ReviewNeedsApproval:
			// A review that cannot authorize this call must permanently stop
			// subsequent writes in this Operation. The audit event below remains
			// the typed receipt for the refusal.
			b.deniedLatch.Store(true)
			return BridgeCallResult{State: Denied, Message: msg, NeedsApproval: true}
		default:
			// Unavailable and timed-out permission reviews are refusals before any
			// TeamHub write, so apply the same #1941 denied latch.
			b.deniedLatch.Store(true)
			return BridgeCallResult{State: Denied, Message: msg}
		}
	}
	if b.closed.Load() || b.deniedLatch.Load() || ctx.Err() != nil {
		return BridgeCallResult{State: Denied}
	}

	state := b.client.Execute(ctx, req)
	switch state {
	case Denied:
		b.deniedLatch.Store(true)
	case Unknown, Conflict:
		if req.Action != "status" {
			b.writeUncertain.Store(true)
		}
	}
	return BridgeCallResult{State: state}
}

type jsonRPCRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

func (b *Bridge) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if b.closed.Load() {
		http.Error(w, "run communication bridge closed", http.StatusServiceUnavailable)
		return
	}
	if subtle.ConstantTimeCompare([]byte(r.URL.Path), []byte(b.path)) != 1 {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, bridgeMaxRequestBytes))
	if err != nil {
		http.Error(w, "request body too large or unreadable", http.StatusRequestEntityTooLarge)
		return
	}
	var rpc jsonRPCRequest
	if err := json.Unmarshal(body, &rpc); err != nil || rpc.JSONRPC != "2.0" || strings.TrimSpace(rpc.Method) == "" {
		writeJSONRPCError(w, nil, -32600, "invalid JSON-RPC 2.0 request")
		return
	}
	// JSON-RPC notifications have no id and must never execute a write-capable
	// tools/call. Unknown notifications are accepted with an empty 202 response.
	if len(bytes.TrimSpace(rpc.ID)) == 0 || bytes.Equal(bytes.TrimSpace(rpc.ID), []byte("null")) {
		w.WriteHeader(http.StatusAccepted)
		return
	}

	switch rpc.Method {
	case "initialize":
		writeJSONRPCResult(w, rpc.ID, map[string]any{
			"protocolVersion": bridgeProtocolVersion,
			"capabilities": map[string]any{
				"tools": map[string]any{"listChanged": false},
			},
			"serverInfo": map[string]any{
				"name":    BridgeMCPServerName,
				"version": "1.0.0",
			},
		})
	case "notifications/initialized":
		w.WriteHeader(http.StatusAccepted)
	case "ping":
		writeJSONRPCResult(w, rpc.ID, map[string]any{})
	case "tools/list":
		if b.closed.Load() {
			writeJSONRPCResult(w, rpc.ID, map[string]any{"tools": []any{}})
			return
		}
		writeJSONRPCResult(w, rpc.ID, map[string]any{"tools": ToolSpecs()})
	case "tools/call":
		var params struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
			Meta      map[string]any  `json:"_meta,omitempty"`
		}
		dec := json.NewDecoder(bytes.NewReader(rpc.Params))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&params); err != nil || strings.TrimSpace(params.Name) == "" {
			writeJSONRPCError(w, rpc.ID, -32602, "invalid tools/call params")
			return
		}
		var trailing any
		if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
			writeJSONRPCError(w, rpc.ID, -32602, "unexpected trailing params")
			return
		}
		result := b.ExecuteToolCall(r.Context(), params.Name, params.Arguments)
		writeJSONRPCResult(w, rpc.ID, map[string]any{
			"content": []any{
				map[string]any{
					"type": "text",
					"text": result.Message,
				},
			},
			"isError": result.State != Confirmed,
			"structuredContent": map[string]any{
				"state":          string(result.State),
				"needs_approval": result.NeedsApproval,
			},
		})
	default:
		writeJSONRPCError(w, rpc.ID, -32601, "method not found")
	}
}

func writeJSONRPCResult(w http.ResponseWriter, id json.RawMessage, result any) {
	if len(id) == 0 {
		w.WriteHeader(http.StatusAccepted)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"result":  result,
	})
}

func writeJSONRPCError(w http.ResponseWriter, id json.RawMessage, code int, message string) {
	w.Header().Set("Content-Type", "application/json")
	respID := any(nil)
	if len(id) > 0 {
		respID = id
	}
	_ = json.NewEncoder(w).Encode(map[string]any{
		"jsonrpc": "2.0",
		"id":      respID,
		"error": map[string]any{
			"code":    code,
			"message": message,
		},
	})
}
