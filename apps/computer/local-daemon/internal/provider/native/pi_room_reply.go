package native

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
)

// Only the Human's public message crosses the stop-hook bridge. No prior
// assistant text, hidden notifications, tool results or logs enter the draft.
type piRoomQuestion struct {
	MessageID string `json:"messageId"`
	Body      string `json:"body"`
}

func (t *piTurn) canDraftRoomReply() bool {
	if t.profile == nil || !filepath.IsAbs(t.profile.TeamHubCLIBin) || t.profile.Env["TEAMHUB_CONFIG"] == "" || t.profile.ExecutionRunRef == "" {
		return false
	}
	provider, _ := piSplitProviderModel("", t.proc.modelID(), "")
	endpoint := t.proc.providerEndpoints[provider]
	if (!piIsLocalModelsProvider(provider) && !piIsByokProvider(provider)) ||
		endpoint.API != "openai-completions" || !piIsLoopbackBaseURL(endpoint.BaseURL) || piIsMagpieDefaultLoopbackBaseURL(endpoint.BaseURL) {
		return false
	}
	return !piIsManagedLoopbackProxyBaseURL(endpoint.BaseURL) ||
		(t.profile.IsLocalPiProxy != nil && t.profile.IsLocalPiProxy(endpoint.BaseURL))
}

func (t *piTurn) intentionallySilent() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	var result struct {
		Action  string `json:"action"`
		NoReply bool   `json:"no_reply"`
	}
	return strings.TrimSpace(t.output) == "NO_REPLY" || (json.Unmarshal([]byte(t.output), &result) == nil && (result.NoReply || result.Action == "NO_REPLY"))
}

const roomReplySchema = `{"type":"object","properties":{"action":{"type":"string","enum":["send_message","NO_REPLY"]},"content":{"type":"string"}},"required":["action","content"],"additionalProperties":false}`
const roomReplyInstructions = `Compose a public chat reply to this Human. Answer the request concisely in their language using only the facts in their message. The opening @mention addresses you. Omit it from your answer. You have no tools or private context. Never claim you performed an action. Ask for clarification if needed. Output JSON with action "send_message" and content containing only the finished public Markdown reply, without internal reasoning, logs or tool calls. If no reply is wanted, use action "NO_REPLY" and empty content.`

var piReplyID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)
var piReplyControl = regexp.MustCompile(`(?i)</?(think|thinking|analysis|reasoning|tool_call|tool_response)\b`)

func piPublicReply(output string) string {
	var result map[string]string
	if json.Unmarshal([]byte(output), &result) != nil || len(result) != 2 || result["action"] != "send_message" {
		return ""
	}
	body := strings.TrimSpace(result["content"])
	if len(body) > 50000 || piFilterMarkup(body) != body || piReplyControl.MatchString(body) {
		return ""
	}
	return body
}

// Spend the guard's single continuation on a fresh, tool-free structured
// action. It runs serially under this turn's model lease and cancellation.
func (t *piTurn) replyToRoom(source piRoomQuestion) {
	if !piReplyID.MatchString(source.MessageID) || strings.TrimSpace(source.Body) == "" || t.runCtx.Err() != nil || !t.canDraftRoomReply() {
		return
	}
	ctx, cancel := context.WithTimeout(t.runCtx, 60*time.Second)
	defer cancel()
	scratch, err := os.MkdirTemp(t.profile.TempBase, "pi-room-reply-")
	if err != nil {
		return
	}
	defer os.RemoveAll(scratch)
	extension, err := writePiStructuredOutputExtension(scratch, json.RawMessage(roomReplySchema), []map[string]string{
		{"role": "system", "content": roomReplyInstructions},
		{"role": "user", "content": source.Body},
	})
	if err != nil {
		return
	}
	model := t.proc.modelID()
	provider, _ := piSplitProviderModel("", model, "")
	endpoint := t.proc.providerEndpoints[provider]
	t.timing("pi.room_reply_draft")
	// Only the extension supplies the public request. If it cannot be
	// loaded, the unmodified Pi request does not ask for a send action.
	outcome, _, err := invokePiModelStreaming(ctx, *t.profile, scratch, scratch, "Return only NO_REPLY.", extension, model, "NO_REPLY", "off", nil, &endpoint)
	if err != nil || outcome.Status != statusCompleted || !outcome.ExitConfirmed || ctx.Err() != nil {
		t.timing("pi.room_reply_draft_failed", "status", outcome.Status)
		return
	}
	body := piPublicReply(outcome.Output)
	if body == "" {
		t.timing("pi.room_reply_skipped")
		return
	}
	t.sendRoomReply(ctx, source.MessageID, body)
}

func (t *piTurn) sendRoomReply(ctx context.Context, messageID, body string) {
	// The trusted CLI profile fixes the Room. TeamHub also validates the
	// source in that Room and deduplicates the operation across retries.
	invocationID := "room-reply-" + messageID
	args := []string{"message", "send", "--if-unanswered", "--reply-to", messageID, "--operation-id", invocationID, "--message-file", "-"}
	input := map[string]any{"command": "teamhub " + strings.Join(args, " ")}
	review, _ := json.Marshal(map[string]any{"toolCallId": invocationID, "toolName": "bash", "input": input})
	if ctx.Err() != nil || !t.review(string(review)).Allow {
		return
	}
	t.mu.Lock()
	interrupted := t.aborted || t.steering != nil
	t.mu.Unlock()
	if interrupted || ctx.Err() != nil || !t.proc.alive() {
		return
	}
	name := "teamhub"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	profile := t.profile
	invocation := profileInvocation(filepath.Join(profile.TeamHubCLIBin, name), nil, profile.Env).WithSandbox(profile.SandboxPolicy, profile.SandboxApplyOptions, profile.OnSandboxCleanup)
	command := ownedCommand(ctx, invocation, args...)
	payload, _ := json.Marshal(map[string]any{"segments": []map[string]string{{"type": "text", "content": body}}})
	command.Dir = t.dir
	command.Stdin = bytes.NewReader(payload)
	t.emit(Event{Kind: EventToolCall, ObservedAt: time.Now(), ToolName: "send_message", InvocationID: invocationID, Input: input, ActivityKind: ActivityMessage})
	_, err := runOutput(ctx, command)
	status := "completed"
	if err != nil {
		status = "failed"
	}
	t.timing("pi.room_reply_commit", "status", status)
	t.emit(Event{Kind: EventToolOutput, ObservedAt: time.Now(), ToolName: "send_message", InvocationID: invocationID, Status: status, IsError: err != nil})
}
