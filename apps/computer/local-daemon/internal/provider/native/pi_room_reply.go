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
	"unicode"
)

// Only the Human's public message crosses the stop-hook bridge. No prior
// assistant text, hidden notifications, tool results or logs enter the draft.
type piRoomQuestion struct {
	MessageID string `json:"messageId"`
	Body      string `json:"body"`
}

// piTruncatedReplyTarget identifies the unanswered Human message (and optional
// Thread) that may receive a single reviewed partial Room reply after an
// output-limit truncation (stopReason=length).
type piTruncatedReplyTarget struct {
	MessageID        string `json:"messageId"`
	ThreadID         string `json:"threadId,omitempty"`
	SkipIfUnanswered bool   `json:"skipIfUnanswered,omitempty"`
}

func (t *piTurn) canCommitTruncatedRoomReply() bool {
	return t.profile != nil &&
		filepath.IsAbs(t.profile.TeamHubCLIBin) &&
		t.profile.Env["TEAMHUB_CONFIG"] != "" &&
		t.profile.ExecutionRunRef != ""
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
	return piExplicitSilence(t.output)
}

func piExplicitSilence(output string) bool {
	var result struct {
		Action  string `json:"action"`
		NoReply bool   `json:"no_reply"`
	}
	return strings.TrimSpace(output) == "NO_REPLY" || (json.Unmarshal([]byte(output), &result) == nil && (result.NoReply || result.Action == "NO_REPLY"))
}

const roomReplySchema = `{"type":"object","properties":{"action":{"type":"string","enum":["send_message","NO_REPLY"]},"content":{"type":"string"}},"required":["action","content"],"additionalProperties":false}`
const roomReplyInstructions = `Write the finished public chat reply in the user's language. For questions and requests to write, organize, transform or reason about the supplied text, give the answer directly. Describing actions in text does not perform them. Use the information given and flag any uncertainty. Only ask for clarification when essential information is missing. You cannot take external actions or verify outside facts. Never claim to have done so.
Return JSON with action "send_message" and the concise Markdown answer in content. Exclude reasoning, logs and tool calls. Use action "NO_REPLY" with empty content only when the user requests silence.`

const (
	piReplySilent           = "explicit_silence"
	piReplyEmpty            = "empty_draft"
	piReplyInvalidStructure = "invalid_structure"
	piReplyInvalidContent   = "invalid_content"
	piReplyReviewDenied     = "review_denied"
)

type piRoomReplyOutcome int

const (
	piRoomReplyFailed piRoomReplyOutcome = iota
	piRoomReplyDelivered
	piRoomReplyExplicitSilence
	piRoomReplyReviewDenied
)

var piReplyID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)
var piReplyControl = regexp.MustCompile(`(?i)</?(think|thinking|scratchpad|thought|analysis|reasoning|tool_call|tool_response|function_call|invoke)\b`)

// piHasVisibleText reports whether s contains at least one rune that is neither
// Unicode whitespace nor an invisible format character (unicode.Cf).
func piHasVisibleText(s string) bool {
	for _, r := range s {
		if !unicode.IsSpace(r) && !unicode.Is(unicode.Cf, r) {
			return true
		}
	}
	return false
}

// Decode exactly two string fields. Unmarshalling to a map would silently
// overwrite duplicate keys, including an earlier NO_REPLY action.
func piPublicReply(output string) (body, reason string) {
	if !piHasVisibleText(output) {
		return "", piReplyEmpty
	}
	if piExplicitSilence(output) {
		return "", piReplySilent
	}
	if !json.Valid([]byte(output)) {
		return "", piReplyInvalidStructure
	}
	decoder := json.NewDecoder(strings.NewReader(output))
	if first, _ := decoder.Token(); first != json.Delim('{') {
		return "", piReplyInvalidStructure
	}
	fields := make(map[string]string, 2)
	for decoder.More() {
		key, _ := decoder.Token()
		value, _ := decoder.Token()
		name, _ := key.(string)
		text, ok := value.(string)
		if _, duplicate := fields[name]; duplicate || !ok || (name != "action" && name != "content") {
			return "", piReplyInvalidStructure
		}
		fields[name] = text
	}
	if len(fields) != 2 || fields["action"] != "send_message" {
		return "", piReplyInvalidStructure
	}
	body = strings.TrimSpace(fields["content"])
	if !piHasVisibleText(body) {
		return "", piReplyEmpty
	}
	if len(body) > 50000 || piFilterMarkup(body) != body || piReplyControl.MatchString(body) {
		return "", piReplyInvalidContent
	}
	return body, ""
}

// Spend the guard's single continuation on a fresh, tool-free structured
// action. It runs serially under this turn's model lease and cancellation,
// distinguishing delivered replies, explicit NO_REPLY silence, permission
// denials, and retriable draft/delivery failures.
func (t *piTurn) replyToRoom(source piRoomQuestion) piRoomReplyOutcome {
	if !piReplyID.MatchString(source.MessageID) || !piHasVisibleText(source.Body) || t.runCtx.Err() != nil || !t.canDraftRoomReply() {
		return piRoomReplyFailed
	}
	ctx, cancel := context.WithTimeout(t.runCtx, 60*time.Second)
	defer cancel()
	model := t.proc.modelID()
	provider, _ := piSplitProviderModel("", model, "")
	endpoint := t.proc.providerEndpoints[provider]
	body, explicitSilence := t.draftRoomReply(ctx, source.Body, func(scratch, extension string) (Outcome, error) {
		// Without the extension, the unmodified request asks for silence.
		outcome, _, err := invokePiModelStreaming(ctx, *t.profile, scratch, scratch, "Return only NO_REPLY.", extension, model, "NO_REPLY", "off", nil, &endpoint)
		return outcome, err
	})
	if explicitSilence {
		return piRoomReplyExplicitSilence
	}
	if body == "" {
		return piRoomReplyFailed
	}
	return t.sendRoomReply(ctx, source.MessageID, body)
}

// Only an empty generation can be retried, once within the same deadline.
// Neither attempt receives earlier output. Only the final action can write.
func (t *piTurn) draftRoomReply(ctx context.Context, question string, invoke func(scratch, extension string) (Outcome, error)) (string, bool) {
	instructions := roomReplyInstructions
	for attempt := 1; attempt <= 2; attempt++ {
		t.mu.Lock()
		interrupted := t.aborted || t.steering != nil
		t.mu.Unlock()
		if interrupted || ctx.Err() != nil || !t.proc.alive() {
			return "", false
		}
		// The extension publishes its files exclusively, once per attempt.
		scratch, err := os.MkdirTemp(t.profile.TempBase, "pi-room-reply-")
		if err != nil {
			return "", false
		}
		defer os.RemoveAll(scratch)
		extension, err := writePiStructuredOutputExtension(scratch, json.RawMessage(roomReplySchema), []map[string]string{
			{"role": "system", "content": instructions},
			{"role": "user", "content": question},
		}, 0)
		if err != nil || ctx.Err() != nil {
			return "", false
		}
		t.timing("pi.room_reply_draft", "attempt", attempt)
		outcome, err := invoke(scratch, extension)
		if err != nil || outcome.Status != statusCompleted || !outcome.ExitConfirmed || ctx.Err() != nil {
			t.timing("pi.room_reply_draft_failed", "status", outcome.Status, "attempt", attempt)
			return "", false
		}
		body, reason := piPublicReply(outcome.Output)
		if reason == piReplyEmpty && attempt == 1 {
			t.timing("pi.room_reply_retry", "reason", reason)
			instructions += "\nFor send_message, put the full answer in content. It must not be blank."
			continue
		}
		if reason != "" {
			t.timing("pi.room_reply_skipped", "reason", reason, "attempt", attempt)
		}
		return body, reason == piReplySilent
	}
	return "", false
}

func (t *piTurn) sendRoomReply(ctx context.Context, messageID, body string) piRoomReplyOutcome {
	// The trusted CLI profile fixes the Room. TeamHub also validates the
	// source in that Room and deduplicates the operation across retries.
	invocationID := "room-reply-" + messageID
	args := []string{"message", "send", "--if-unanswered", "--reply-to", messageID, "--operation-id", invocationID, "--message-file", "-"}
	input := map[string]any{"command": "teamhub " + strings.Join(args, " ")}
	review, _ := json.Marshal(map[string]any{"toolCallId": invocationID, "toolName": "bash", "input": input})
	if ctx.Err() != nil {
		return piRoomReplyFailed
	}
	if !t.review(string(review)).Allow {
		if ctx.Err() != nil {
			return piRoomReplyFailed
		}
		t.timing("pi.room_reply_skipped", "reason", piReplyReviewDenied)
		return piRoomReplyReviewDenied
	}
	t.mu.Lock()
	interrupted := t.aborted || t.steering != nil
	t.mu.Unlock()
	if interrupted || ctx.Err() != nil || !t.proc.alive() {
		return piRoomReplyFailed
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
	if err != nil {
		return piRoomReplyFailed
	}
	return piRoomReplyDelivered
}

// piSafeTruncatedPublicBody validates that a max_tokens-truncated assistant
// output is safe visible prose rather than private scratchpad, control/thinking
// markup, NO_REPLY silence, or an internal JSON tool/action envelope. Closed
// private blocks are stripped by the markup filter and the remaining public
// prose is delivered cleanly; unclosed private/control state or any
// control/tool envelope (complete or truncated, keys compared after JSON
// escape decoding) fails closed.
func piSafeTruncatedPublicBody(raw string) (body, reason string) {
	trimmed := strings.TrimSpace(raw)
	if !piHasVisibleText(trimmed) {
		return "", piReplyEmpty
	}
	if piExplicitSilence(trimmed) {
		return "", piReplySilent
	}
	if piHasControlEnvelope(raw) {
		return "", piReplyInvalidContent
	}
	if piTextHasUnclosedTruncatedControl(raw) {
		return "", piReplyInvalidContent
	}
	body = strings.TrimSpace(piFilterMarkup(raw))
	if !piHasVisibleText(body) {
		return "", piReplyEmpty
	}
	if piExplicitSilence(body) {
		return "", piReplySilent
	}
	if len(body) > 50000 ||
		piHasControlEnvelope(body) ||
		piReplyControl.MatchString(body) {
		return "", piReplyInvalidContent
	}
	return body, ""
}

func (t *piTurn) safeTruncatedPublicBody() (string, string) {
	t.mu.Lock()
	raw := t.output
	t.mu.Unlock()
	return piSafeTruncatedPublicBody(raw)
}

func piExtractDeliveredMessageID(stdout []byte) string {
	trimmed := strings.TrimSpace(string(stdout))
	if trimmed == "" {
		return ""
	}
	var payload struct {
		MessageID      string `json:"message_id"`
		CamelMessageID string `json:"messageId"`
		Data           *struct {
			MessageID      string `json:"message_id"`
			CamelMessageID string `json:"messageId"`
		} `json:"data"`
	}
	if json.Unmarshal([]byte(trimmed), &payload) != nil {
		return ""
	}
	for _, candidate := range []string{
		payload.MessageID,
		payload.CamelMessageID,
	} {
		id := strings.TrimSpace(candidate)
		if id != "" && len(id) <= 128 {
			return id
		}
	}
	if payload.Data != nil {
		for _, candidate := range []string{
			payload.Data.MessageID,
			payload.Data.CamelMessageID,
		} {
			id := strings.TrimSpace(candidate)
			if id != "" && len(id) <= 128 {
				return id
			}
		}
	}
	return ""
}

// deliverTruncatedRoomReply commits a single reviewed, idempotent partial Room
// (or Thread) reply for safe visible prose after stopReason=length, emitting a
// structured truncated_message_id receipt on tool.returned so telemetry binds
// strictly to the delivered message ID.
func (t *piTurn) deliverTruncatedRoomReply(ctx context.Context, target piTruncatedReplyTarget, body string) piRoomReplyOutcome {
	if !piReplyID.MatchString(target.MessageID) ||
		(target.ThreadID != "" && !piReplyID.MatchString(target.ThreadID)) ||
		!piHasVisibleText(body) ||
		ctx.Err() != nil ||
		!t.canCommitTruncatedRoomReply() {
		return piRoomReplyFailed
	}
	invocationID := "truncated-reply-" + target.MessageID
	var args []string
	if target.ThreadID != "" {
		args = []string{"message", "send", "--thread", target.ThreadID, "--reply-to", target.MessageID, "--operation-id", invocationID, "--message-file", "-", "--json"}
	} else if target.SkipIfUnanswered {
		args = []string{"message", "send", "--reply-to", target.MessageID, "--operation-id", invocationID, "--message-file", "-", "--json"}
	} else {
		args = []string{"message", "send", "--if-unanswered", "--reply-to", target.MessageID, "--operation-id", invocationID, "--message-file", "-", "--json"}
	}
	input := map[string]any{"command": "teamhub " + strings.Join(args, " ")}
	review, _ := json.Marshal(map[string]any{"toolCallId": invocationID, "toolName": "bash", "input": input})
	if ctx.Err() != nil {
		return piRoomReplyFailed
	}
	if !t.review(string(review)).Allow {
		if ctx.Err() != nil {
			return piRoomReplyFailed
		}
		t.timing("pi.truncated_room_reply_skipped", "reason", piReplyReviewDenied)
		return piRoomReplyReviewDenied
	}
	t.mu.Lock()
	interrupted := t.aborted || t.steering != nil
	t.mu.Unlock()
	if interrupted || ctx.Err() != nil || !t.proc.alive() {
		return piRoomReplyFailed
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
	out, err := runOutput(ctx, command)
	status := "completed"
	receiptJSON := ""
	if err != nil {
		status = "failed"
	} else if deliveredID := piExtractDeliveredMessageID(out); deliveredID != "" {
		if encoded, mErr := json.Marshal(map[string]string{"truncated_message_id": deliveredID}); mErr == nil {
			receiptJSON = string(encoded)
		}
	}
	t.timing("pi.truncated_room_reply_commit", "status", status)
	t.emit(Event{
		Kind:         EventToolOutput,
		ObservedAt:   time.Now(),
		ToolName:     "send_message",
		InvocationID: invocationID,
		Status:       status,
		IsError:      err != nil,
		Output:       receiptJSON,
	})
	if err != nil {
		return piRoomReplyFailed
	}
	return piRoomReplyDelivered
}
