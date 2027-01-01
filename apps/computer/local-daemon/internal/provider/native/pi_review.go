package native

import (
	"bytes"
	"encoding/json"
	"strconv"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// piReviewDialog titles the input dialog the managed extension opens for
// each command or MCP call; its placeholder is the call as JSON.
const piReviewDialog = "linger.permission_review"

// piMCPSyncCommand and piMCPSyncDialog coordinate dynamic MCP attachment on a
// resident Pi process through the managed extension.
const (
	piMCPSyncCommand = "linger-sync-mcp"
	piMCPSyncDialog  = "linger.mcp_sync"
)

// piProviderRequestStatusKey names the fire-and-forget extension status update
// marking a provider wait, with the effective output cap and model bounds when available.
const piProviderRequestStatusKey = "linger.provider_request"

// piCompactionFailureStatusKey names the fire-and-forget extension status update
// emitted when guarded Pi compaction cannot execute or recover within context bounds.
const piCompactionFailureStatusKey = "linger.compaction_failure"

// Pi's terminate flag stops tool execution without changing the assistant's stop reason.
const piRepeatLoopStatusKey = "linger.repeat_loop"

// piPrefillProgressStatusKey names the fire-and-forget extension status update
// carrying per-request queue and context-prefill progress from pi-mcp.mjs.
const piPrefillProgressStatusKey = "linger.prefill_progress"

// piIncompleteResponseRetryBudgetDialog coordinates the operation-wide
// max_output_tokens self-healing retry budget across stop-hook continuations
// on the same bound piTurn.
const piIncompleteResponseRetryBudgetDialog = "linger.incomplete_response_retry_budget"

type piIncompleteResponseRetryMeta struct {
	Attempt       int  `json:"attempt"`
	MaxRetries    int  `json:"maxRetries"`
	MaxRunRetries int  `json:"maxRunRetries"`
	HadToolCalls  bool `json:"hadToolCalls"`
}

type piIncompleteResponseRetryVerdict struct {
	Allow      bool `json:"allow"`
	RunAttempt int  `json:"runAttempt"`
	// Always serialized (never omitted): the extension preserves truncated
	// prose only on explicit exhausted:true and must not infer exhaustion
	// from runAttempt for inactive denials.
	Exhausted bool `json:"exhausted"`
}

type piPrefillProgressMeta struct {
	Stage        string `json:"stage"`
	PrefillDone  int64  `json:"prefillDone"`
	PrefillTotal int64  `json:"prefillTotal"`
	CachedTokens int64  `json:"cachedTokens"`
	Percent      *int   `json:"percent"`
}

type piProviderRequestMeta struct {
	RequestMaxTokens int `json:"requestMaxTokens"`
	ModelMaxTokens   int `json:"modelMaxTokens"`
	ContextWindow    int `json:"contextWindow"`
}

type piCompactionFailureMeta struct {
	Code           string `json:"code"`
	Status         string `json:"status"`
	Reason         string `json:"reason"`
	AbortRequested bool   `json:"abortRequested"`
	Detail         string `json:"detail"`
}

// piVerdict is the answer the managed extension parses.
type piVerdict struct {
	Allow   bool   `json:"allow"`
	Message string `json:"message,omitempty"`
}

// piMCPSyncVerdict is the structured outcome the managed extension reports
// after synchronizing MCP servers for an adopted Run.
type piMCPSyncVerdict struct {
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}

// Allow small clock differences between Pi and the Daemon without
// extending the five-minute ceiling. Only an explicit zero clears a pause.
func (p *piProcess) observeCompactionCooldown(value string, now time.Time) {
	deadline, err := strconv.ParseInt(value, 10, 64)
	limit := now.Add(5 * time.Minute)
	if err != nil || (deadline != 0 && deadline <= now.UnixMilli()) || deadline > limit.Add(5*time.Second).UnixMilli() {
		return
	}
	p.compactionRetryAt.Store(min(deadline, limit.UnixMilli()))
}

// answerDialog answers an extension UI request. The managed extension's
// review goes to the bound turn; its MCP sync result goes to the in-flight
// attachment; any other dialog is cancelled, as no one can answer it, and
// notifications need no answer.
func (p *piProcess) answerDialog(frame []byte) {
	var request struct {
		ID          string `json:"id"`
		Method      string `json:"method"`
		Title       string `json:"title"`
		Placeholder string `json:"placeholder"`
		StatusKey   string `json:"statusKey"`
		StatusText  string `json:"statusText"`
	}
	if json.Unmarshal(frame, &request) != nil || request.ID == "" {
		return
	}
	if request.Method == "setStatus" && request.StatusKey == "linger.network" {
		var sample struct {
			ID, Peer, State string
			Sent, Received  int64
		}
		if turn := p.boundTurn(); turn != nil && len(request.StatusText) <= 256 && json.Unmarshal([]byte(request.StatusText), &sample) == nil {
			networkactivity.ModelChunk(turn.activity, turn.localEngine != "", sample.ID, sample.Peer, sample.State, sample.Sent, sample.Received)
		}
		return
	}
	if request.Method == "setStatus" && request.StatusKey == piProviderRequestStatusKey {
		if turn := p.boundTurn(); turn != nil {
			turn.observeProviderRequest(request.StatusText)
		}
		return
	}
	if request.Method == "setStatus" && request.StatusKey == "linger.compaction_cooldown" {
		p.observeCompactionCooldown(request.StatusText, time.Now())
		return
	}
	if request.Method == "setStatus" && request.StatusKey == piCompactionFailureStatusKey {
		if turn := p.boundTurn(); turn != nil {
			turn.observeCompactionFailure(request.StatusText)
		}
		return
	}
	if request.Method == "setStatus" && request.StatusKey == piRepeatLoopStatusKey && request.StatusText == "blocked" {
		if turn := p.boundTurn(); turn != nil {
			turn.observeRepeatLoop()
		}
		return
	}
	if request.Method == "setStatus" && request.StatusKey == piKVCacheStatusKey {
		if turn := p.boundTurn(); turn != nil {
			turn.observeKVCache(request.StatusText)
		}
		return
	}
	if request.Method == "setStatus" && request.StatusKey == piPrefillProgressStatusKey {
		if turn := p.boundTurn(); turn != nil {
			turn.observePrefillProgress(request.StatusText)
		}
		return
	}
	if request.Method == "setStatus" && request.StatusKey == piOMLXRequestStatusKey {
		if turn := p.boundTurn(); turn != nil {
			turn.observeOMLXRequest(request.StatusText)
		}
		return
	}
	switch request.Method {
	case "select", "confirm", "input", "editor":
	default:
		return
	}
	if request.Method == "input" && request.Title == piMCPSyncDialog {
		p.deliverMCPSync(request.Placeholder)
		go p.writeFrame(map[string]any{"type": "extension_ui_response", "id": request.ID, "value": "ok"})
		return
	}
	if request.Method == "input" && request.Title == piIncompleteResponseRetryBudgetDialog {
		verdict := piIncompleteResponseRetryVerdict{Allow: false}
		if turn := p.boundTurn(); turn != nil {
			verdict = turn.admitIncompleteResponseRetry(request.Placeholder)
		}
		value, _ := json.Marshal(verdict)
		go p.writeFrame(map[string]any{"type": "extension_ui_response", "id": request.ID, "value": string(value)})
		return
	}
	if request.Method != "input" || request.Title != piReviewDialog {
		go p.writeFrame(map[string]any{"type": "extension_ui_response", "id": request.ID, "cancelled": true})
		return
	}
	turn := p.boundTurn()
	go func() {
		verdict := piVerdict{Message: "No Run is waiting for this tool call"}
		if turn != nil {
			verdict = turn.review(request.Placeholder)
		}
		value, _ := json.Marshal(verdict)
		p.writeFrame(map[string]any{"type": "extension_ui_response", "id": request.ID, "value": string(value)})
	}()
}

// Only a pending tool-use turn can be stopped by the managed repeat guard.
func (t *piTurn) observeRepeatLoop() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.settledClosed || t.assistantStopReason != "toolUse" || t.failure != "" || t.aborted || !t.sawAssistant {
		return
	}
	t.output = ""
	t.failure = "[Linger loop guard] Stopped after repeated blocked tool requests. Try a different approach or provide new information."
}

func (p *piProcess) deliverMCPSync(payload string) {
	var verdict piMCPSyncVerdict
	if json.Unmarshal([]byte(payload), &verdict) != nil {
		verdict = piMCPSyncVerdict{Error: "Pi MCP sync verdict could not be decoded"}
	}
	p.syncMu.Lock()
	ch := p.syncCh
	p.syncMu.Unlock()
	if ch != nil {
		select {
		case ch <- verdict:
		default:
		}
	}
}

// writeFrame writes one frame to Pi's stdin. A failed write leaves the
// dialog open until the turn ends and Pi is stopped or aborted.
func (p *piProcess) writeFrame(frame map[string]any) {
	var encoded bytes.Buffer
	encoder := json.NewEncoder(&encoded)
	encoder.SetEscapeHTML(false)
	if encoder.Encode(frame) != nil {
		return
	}
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	_, _ = p.stdin.Write(encoded.Bytes())
}

// review judges one call the managed extension asked about. A turn without
// a reviewer allows every call, as Pi then runs with the Agent's full local
// authority. Native write/edit calls stay inside ordinary workspace files (or
// the verified shared Task link) without prompting under default policy mode;
// any out-of-workspace, protected-path, symlink, or read-only-sweep mutation,
// as well as shell commands and MCP tools/resources, goes through Reviewer.
func (t *piTurn) review(payload string) piVerdict {
	if t.reviewer == nil {
		return piVerdict{Allow: true}
	}
	var call struct {
		ToolCallID string          `json:"toolCallId"`
		ToolName   string          `json:"toolName"`
		Input      json.RawMessage `json:"input"`
	}
	if json.Unmarshal([]byte(payload), &call) != nil || call.ToolName == "" {
		return piVerdict{Message: "The tool call could not be read for permission review"}
	}
	var input map[string]any
	if len(bytes.TrimSpace(call.Input)) > 0 {
		if json.Unmarshal(call.Input, &input) != nil {
			return piVerdict{Message: "The tool call could not be read for permission review"}
		}
	}
	if shouldAutoAllowActiveRunCommunicationToolCall(t.runCommunicationBridgeActive, t.reviewer, call.ToolName, call.Input) {
		// The bridge performs the only permission review for its exact MCP
		// names, preserving its denied latch and typed receipt.
		return piVerdict{Allow: true}
	}
	if call.ToolName == "write" || call.ToolName == "edit" {
		if t.reviewer.PolicyMode() != permission.PolicyModeReadOnlySweep &&
			piWorkspaceFileMutationAllowed(input, t.dir, t.sharedTaskLink) {
			return piVerdict{Allow: true}
		}
		reviewToolName := "Write"
		if call.ToolName == "edit" {
			reviewToolName = "Edit"
		}
		prepared := prepareToolReview("pi", acpUpdate{}, reviewToolName, false, input, t.dir, t.reviewer, nil)
		verdict := t.reviewer.Review(t.runCtx, prepared.request)
		if verdict.Decision != permission.Allow {
			t.recordDeniedCall(call.ToolCallID, call.ToolName)
		}
		return piVerdict{Allow: verdict.Decision == permission.Allow, Message: verdict.Message}
	}
	isCommand := call.ToolName == "bash" || call.ToolName == "powershell"
	prepared := prepareToolReview("pi", acpUpdate{}, call.ToolName, isCommand, input, t.dir, t.reviewer, nil)
	if prepared.localDeny {
		t.recordDeniedCall(call.ToolCallID, call.ToolName)
		return piVerdict{Allow: false, Message: prepared.denyMsg}
	}
	verdict := t.reviewer.Review(t.runCtx, prepared.request)
	if verdict.Decision != permission.Allow {
		t.recordDeniedCall(call.ToolCallID, call.ToolName)
	}
	return piVerdict{Allow: verdict.Decision == permission.Allow, Message: verdict.Message}
}
