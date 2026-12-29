package native

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runcommunication"
)

func (op *codexOperation) supportsRunTools() bool {
	return op != nil && codexRunToolsEnabled(op.spec)
}

func codexRunToolsEnabled(spec RunSpec) bool {
	if spec.Communication == nil || spec.PrepareOnly || spec.CodexPermissionHook == nil ||
		spec.CodexPermissionHook.ReadOnlySweep {
		return false
	}
	r := spec.PermissionReviewer
	if !spec.CodexPermissionHook.ReviewPermissions {
		return spec.CodexPermissionHook.StopHook && r == nil && spec.Communication.Standard() &&
			strings.TrimPrefix(strings.TrimSpace(spec.CodexVersion), "codex-cli ") == "0.179.0"
	}
	if r == nil || r.Requester == nil || r.PolicyMode() != permission.PolicyModeDefault {
		return false
	}
	version := strings.TrimPrefix(strings.TrimSpace(r.Environment.RuntimeVersion), "codex-cli ")
	return version == "0.179.0"
}

const runToolInstructions = `For the current conversation, use the following tools when offered in this turn in place of the corresponding TeamHub shell commands. All existing rules about whether to reply, recipients, privacy and approvals still apply.
Use teamhub_run_reply for one explicit final public answer, teamhub_run_progress for a progress update, teamhub_run_decision to request a choice and teamhub_run_status to check a receipt. Progress updates and decision requests do not complete a reply.
Only a confirmed receipt establishes delivery. If a write is uncertain, check its receipt once. Never repeat a refused or uncertain write through any tool or command. Keep private output, drafts and NO_REPLY private.`

func runToolSpecs() []map[string]any {
	var tools []map[string]any
	for _, t := range []struct{ action, description string }{
		{"reply", "Send a final public answer once to the current conversation. Never send private reasoning, drafts or silent outcomes."},
		{"progress", "Publish one explicit progress update to this conversation. This does not finish the reply."},
		{"decision", "Ask the Sponsor to choose from the supplied options in the current conversation."},
		{"status", "Check a native action receipt without sending. An unknown receipt must not trigger a resend."},
	} {
		fields := map[string]any{"text": map[string]any{"type": "string"}}
		required := []string{"text"}
		switch t.action {
		case "decision":
			fields["options"] = map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "minItems": 2, "maxItems": 6}
			required = append(required, "options")
		case "status":
			fields = map[string]any{"receipt": map[string]any{"type": "string", "enum": []string{"reply", "progress", "decision"}}}
			required = []string{"receipt"}
		}
		tools = append(tools, map[string]any{"type": "function", "name": "teamhub_run_" + t.action,
			"description": t.description, "inputSchema": map[string]any{
				"type": "object", "properties": fields, "required": required, "additionalProperties": false,
			}})
	}
	return tools
}

func runAction(name string) string {
	switch name {
	case "teamhub_run_reply", "teamhub_run_status", "teamhub_run_progress", "teamhub_run_decision":
		return strings.TrimPrefix(name, "teamhub_run_")
	}
	return ""
}

type codexRunCall struct {
	CallID    string          `json:"callId"`
	ThreadID  string          `json:"threadId"`
	TurnID    string          `json:"turnId"`
	Namespace string          `json:"namespace"`
	Tool      string          `json:"tool"`
	Arguments json.RawMessage `json:"arguments"`
}

type runToolResult struct {
	state         runcommunication.State
	message       string
	needsApproval bool
}

func (call codexRunCall) request() (runcommunication.Request, bool) {
	action := runAction(call.Tool)
	var args struct {
		Text    string   `json:"text"`
		Options []string `json:"options"`
		Receipt string   `json:"receipt"`
	}
	dec := json.NewDecoder(bytes.NewReader(call.Arguments))
	dec.DisallowUnknownFields()
	if action == "" || call.Namespace != "" || call.CallID == "" || call.ThreadID == "" || call.TurnID == "" ||
		len(call.Arguments) > 32768 || dec.Decode(&args) != nil || dec.Decode(new(any)) != io.EOF {
		return runcommunication.Request{}, false
	}
	r := runcommunication.Request{Action: action, Text: args.Text, Receipt: args.Receipt, Options: args.Options}
	if action == "status" {
		return r, r.Text == "" && r.Options == nil && (r.Receipt == "reply" || r.Receipt == "progress" || r.Receipt == "decision")
	}
	text := strings.TrimSpace(r.Text)
	if text == "" || text == "NO_REPLY" || len(r.Text) > 16384 || r.Receipt != "" {
		return runcommunication.Request{}, false
	}
	if action == "decision" {
		return r, len(r.Options) >= 2 && len(r.Options) <= 6
	}
	return r, r.Options == nil
}

func (op *codexOperation) transportDead() bool {
	if op.proc == nil || op.proc.transport == nil || op.proc.transport.dead == nil {
		return false
	}
	select {
	case <-op.proc.transport.dead:
		return true
	default:
		return false
	}
}

func (op *codexOperation) liveRunCallLocked(c codexRunCall) bool {
	return op.gateArmed && !op.gateClosed && !op.runToolClosed && !op.transportDead() &&
		op.gateTurn == c.TurnID && op.turnID == c.TurnID && op.steerable && !op.terminalSeen
}

func (op *codexOperation) liveRunCall(c codexRunCall) bool {
	if op.streamCtx == nil || op.streamCtx.Err() != nil || op.proc == nil || op.proc.currentOp() != op || op.proc.boundThread() != c.ThreadID {
		return false
	}
	op.mu.Lock()
	defer op.mu.Unlock()
	return op.liveRunCallLocked(c)
}

func (op *codexOperation) cancelActiveRunToolsLocked() {
	for id, cancel := range op.runToolCancels {
		cancel()
		delete(op.runToolCancels, id)
	}
}

func (op *codexOperation) closeRunToolsLocked() {
	op.cancelActiveRunToolsLocked()
	op.runToolClosed = true
}

func (op *codexOperation) closeRunTools() {
	op.mu.Lock()
	op.closeRunToolsLocked()
	op.mu.Unlock()
}

func (op *codexOperation) latchRunToolDenied() {
	op.mu.Lock()
	op.cancelActiveRunToolsLocked()
	op.runToolDenied.Store(true)
	op.mu.Unlock()
}

func (op *codexOperation) canDispatchRunTool(c codexRunCall) bool {
	if op.streamCtx == nil || op.streamCtx.Err() != nil || op.proc == nil || op.proc.currentOp() != op || op.proc.boundThread() != c.ThreadID {
		return false
	}
	op.mu.Lock()
	defer op.mu.Unlock()
	return op.streamCtx.Err() == nil && op.liveRunCallLocked(c) && !op.runToolDenied.Load()
}

// beginRunToolCall atomically rechecks the live turn gate and denied latch under
// op.mu and derives a per-call context from op.streamCtx that cancels immediately
// if the turn gate closes or a declined TeamHub CLI write latches runToolDenied.
func (op *codexOperation) beginRunToolCall(c codexRunCall) (context.Context, func(), bool) {
	if op.streamCtx == nil || op.streamCtx.Err() != nil || op.proc == nil || op.proc.currentOp() != op || op.proc.boundThread() != c.ThreadID {
		return nil, nil, false
	}
	op.mu.Lock()
	if op.streamCtx.Err() != nil || !op.liveRunCallLocked(c) || op.runToolDenied.Load() {
		op.mu.Unlock()
		return nil, nil, false
	}
	ctx, cancel := context.WithCancel(op.streamCtx)
	op.runToolSeq++
	id := op.runToolSeq
	if op.runToolCancels == nil {
		op.runToolCancels = make(map[uint64]context.CancelFunc, 1)
	}
	op.runToolCancels[id] = cancel
	op.mu.Unlock()
	return ctx, func() {
		op.mu.Lock()
		delete(op.runToolCancels, id)
		op.mu.Unlock()
		cancel()
	}, true
}

// The RPC reader must keep consuming permission responses while this waits.
// Emit only the tool name and outcome. Public text is exclusively the
// explicit action's authorized argument, never any accumulated assistant output.
func (op *codexOperation) runTool(call codexRunCall) runcommunication.State {
	result := op.runToolResult(call)
	return result.state
}

func (op *codexOperation) runToolResult(call codexRunCall) runToolResult {
	action := runAction(call.Tool)
	if call.Namespace != "" || action == "" || call.CallID == "" || call.ThreadID == "" || call.TurnID == "" {
		return runToolResult{state: runcommunication.Denied}
	}
	op.runToolMu.Lock()
	defer op.runToolMu.Unlock()
	if !op.liveRunCall(call) {
		return runToolResult{state: runcommunication.Denied}
	}
	kind := ActivityMessage
	if action == "status" {
		kind = ActivityMessageRead
	}
	// A persisted registration may outlive its grant. Report the attempted
	// action even then, so the Agent Service does not prompt another write.
	op.emit(Event{Kind: EventToolCall, ToolName: call.Tool, InvocationID: call.CallID, ActivityKind: kind,
		Input: map[string]any{"run_communication_action": action}})
	result := op.executeRunTool(call)
	state := result.state
	status := "failed"
	switch state {
	case runcommunication.Confirmed:
		status = "completed"
	case runcommunication.Denied:
		if result.needsApproval {
			status = "needs_approval"
		} else {
			op.latchRunToolDenied()
			status = "declined"
		}
	default:
		if action != "status" {
			op.runWriteUncertain = true
		}
	}
	output := result.message
	if output == "" {
		output = string(state)
	}
	op.emit(Event{Kind: EventToolOutput, ToolName: call.Tool, InvocationID: call.CallID, ActivityKind: kind, Status: status, IsError: state != runcommunication.Confirmed, Output: output})
	return result
}

func (op *codexOperation) executeRunTool(call codexRunCall) runToolResult {
	r, ok := call.request()
	if !ok || !op.supportsRunTools() || op.runToolDenied.Load() {
		return runToolResult{state: runcommunication.Denied}
	}
	// A receipt lookup is the only safe operation after an ambiguous write.
	if op.runWriteUncertain && r.Action != "status" {
		return runToolResult{state: runcommunication.Unknown}
	}
	if reviewer := op.spec.PermissionReviewer; reviewer != nil {
		input, err := json.Marshal(r)
		if err != nil {
			return runToolResult{state: runcommunication.Denied}
		}
		verdict := reviewer.Review(op.streamCtx, permission.Request{Action: permission.Action{
			Runtime: "codex", Surface: "connected_app", Tool: call.Tool, Input: string(input),
		}})
		switch verdict.Decision {
		case permission.Allow:
		case permission.Deny:
			return runToolResult{state: runcommunication.Denied, message: verdict.Message}
		case permission.NeedsApproval:
			return runToolResult{state: runcommunication.Denied, message: verdict.Message, needsApproval: true}
		default:
			return runToolResult{state: runcommunication.Unknown, message: verdict.Message}
		}
	}
	callCtx, releaseCall, ok := op.beginRunToolCall(call)
	if !ok {
		return runToolResult{state: runcommunication.Denied}
	}
	defer releaseCall()
	return runToolResult{state: op.spec.Communication.ExecuteGuarded(callCtx, r, func() bool {
		return op.canDispatchRunTool(call)
	})}
}

func (p *codexProcess) answerRunCall(op *codexOperation, id json.RawMessage, params json.RawMessage) {
	var call codexRunCall
	state := runcommunication.Denied
	message := ""
	if json.Unmarshal(params, &call) == nil && op != nil {
		result := op.runToolResult(call)
		state, message = result.state, result.message
	}
	if message == "" {
		message = string(state)
	}
	p.transport.reply(id, map[string]any{
		"success":      state == runcommunication.Confirmed,
		"contentItems": []any{map[string]any{"type": "inputText", "text": message}},
	}, nil)
}
