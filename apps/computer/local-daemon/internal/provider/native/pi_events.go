package native

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"math"
	"strings"
	"time"
)

// piEventFrame is the union of the fields the adapter reads from a
// non-response stdout frame. Loosely typed fields stay raw so one odd
// field never hides the rest of the frame.
type piEventFrame struct {
	Type                  string             `json:"type"`
	TurnIndex             *int               `json:"turnIndex"`
	Message               json.RawMessage    `json:"message"`
	AssistantMessageEvent *piAssistantUpdate `json:"assistantMessageEvent"`
	ToolName              string             `json:"toolName"`
	ToolCallID            string             `json:"toolCallId"`
	Args                  json.RawMessage    `json:"args"`
	Result                json.RawMessage    `json:"result"`
	IsError               bool               `json:"isError"`
	Success               bool               `json:"success"`
	Diagnostics           []piWireDiagnostic `json:"diagnostics"`
	Error                 json.RawMessage    `json:"error"`
	StatusCode            *int               `json:"statusCode"`
	FinalError            json.RawMessage    `json:"finalError"`
	Aborted               bool               `json:"aborted"`
	Reason                string             `json:"reason"`
	WillRetry             bool               `json:"willRetry"`
	ErrorMessage          string             `json:"errorMessage"`
}

type piToolBlock struct {
	Type string `json:"type"`
	ID   string `json:"id"`
	Name string `json:"name"`
}

type piAssistantUpdate struct {
	Type         string      `json:"type"`
	Delta        string      `json:"delta"`
	Content      string      `json:"content"`
	ID           string      `json:"id"`
	ToolName     string      `json:"toolName"`
	ContentIndex *int        `json:"contentIndex"`
	ToolCall     piToolBlock `json:"toolCall"`
	Partial      struct {
		Content []piToolBlock `json:"content"`
	} `json:"partial"`
}

type piWireDiagnostic struct {
	Type    string                     `json:"type"`
	Error   json.RawMessage            `json:"error"`
	Details map[string]json.RawMessage `json:"details"`
}

type piWireUsage struct {
	Input       float64 `json:"input"`
	Output      float64 `json:"output"`
	CacheRead   float64 `json:"cacheRead"`
	CacheWrite  float64 `json:"cacheWrite"`
	Reasoning   float64 `json:"reasoning"`
	TotalTokens float64 `json:"totalTokens"`
}

func piBoundedTokenCount(v float64) int64 {
	if math.IsNaN(v) || math.IsInf(v, 0) || v <= 0 {
		return 0
	}
	if v >= float64(math.MaxInt64) {
		return math.MaxInt64
	}
	return int64(v)
}

func (u piWireUsage) count() TokenCount {
	output := piBoundedTokenCount(u.Output)
	return TokenCount{
		Input:      piBoundedTokenCount(u.Input),
		Output:     output,
		CacheRead:  piBoundedTokenCount(u.CacheRead),
		CacheWrite: piBoundedTokenCount(u.CacheWrite),
		Reasoning:  min(piBoundedTokenCount(u.Reasoning), output),
	}
}

type piWireMessage struct {
	Role         string             `json:"role"`
	Provider     string             `json:"provider"`
	Model        string             `json:"model"`
	StopReason   string             `json:"stopReason"`
	ErrorMessage string             `json:"errorMessage"`
	Diagnostics  []piWireDiagnostic `json:"diagnostics"`
	Usage        *piWireUsage       `json:"usage"`
	Content      json.RawMessage    `json:"content"`
}

var piDiagnosticCodeKeys = []string{"errorCode", "error_code", "code", "type"}

func piDiagnosticIsRecoveredFallback(entry piWireDiagnostic) bool {
	if entry.Type != "provider_transport_failure" {
		return false
	}
	var fallback string
	raw, ok := entry.Details["fallbackTransport"]
	return ok && json.Unmarshal(raw, &fallback) == nil && strings.TrimSpace(fallback) != ""
}

// collectAllDiagnosticHTTPStatuses scans EVERY non-recovered diagnostic entry
// (not only the last one) and collects EVERY explicit HTTP error status
// (400..599) across all status keys (matched case-insensitively) on
// entry.Details and entry.Error.
func collectAllDiagnosticHTTPStatuses(entries []piWireDiagnostic) []int {
	var statuses []int
	for _, entry := range entries {
		if piDiagnosticIsRecoveredFallback(entry) {
			continue
		}
		statuses = append(statuses, collectAllStructuredHTTPStatusesFromFields(entry.Details, false)...)
		statuses = append(statuses, collectNestedErrorFieldStatuses(entry.Details)...)
		if errPayload, ok := parseAPIErrorPayload(entry.Error); ok {
			statuses = append(statuses, apiErrorPayloadAllHTTPStatuses(errPayload)...)
		}
	}
	return statuses
}

// piStructuredErrorFromDiagnostics extracts only structured HTTP error status
// and error codes from Pi's assistant message diagnostics. It skips recovered
// transport fallbacks and non-error diagnostics, and keeps the last coherent
// failure entry whole so fields from separate events are never mixed.
func piStructuredErrorFromDiagnostics(entries []piWireDiagnostic) (StructuredAPIError, bool) {
	var out StructuredAPIError
	found := false
	for _, entry := range entries {
		if piDiagnosticIsRecoveredFallback(entry) {
			continue
		}
		var candidate StructuredAPIError
		candidate.StatusCode = structuredHTTPErrorStatus(entry.Details)
		if errPayload, ok := parseAPIErrorPayload(entry.Error); ok {
			if candidate.StatusCode == nil {
				candidate.StatusCode = apiErrorPayloadHTTPStatus(errPayload)
			}
			candidate.Code = structuredDiagnosticCode(errPayload.Code)
			candidate.Type = strings.TrimSpace(errPayload.Type)
		}
		if candidate.Code == "" {
			for _, key := range piDiagnosticCodeKeys {
				raw, ok := lookupJSONFieldCI(entry.Details, key)
				if !ok {
					continue
				}
				if code := structuredDiagnosticCode(raw); code != "" {
					candidate.Code = code
					break
				}
			}
		}
		if candidate.Code == "" && entry.Type == "provider_transport_failure" {
			candidate.Code = entry.Type
		}
		if candidate.Code != "" || candidate.Type != "" || candidate.StatusCode != nil {
			out = candidate
			found = true
		}
	}
	return out, found
}

// piDiagnosticsIndicateContextOverflow scans all non-recovered diagnostic
// entries for any structured context-overflow token or HTTP 413 status,
// matching pi-mcp.mjs collectDiagnosticsStructuredFields parity.
func piDiagnosticsIndicateContextOverflow(entries []piWireDiagnostic) bool {
	for _, st := range collectAllDiagnosticHTTPStatuses(entries) {
		if st == 413 {
			return true
		}
	}
	for _, entry := range entries {
		if piDiagnosticIsRecoveredFallback(entry) {
			continue
		}
		if errPayload, ok := parseAPIErrorPayload(entry.Error); ok {
			if code, _ := ClassifyStructuredAPIError(StructuredAPIError{
				Code: structuredDiagnosticCode(errPayload.Code),
				Type: strings.TrimSpace(errPayload.Type),
			}); code == "context_too_long" {
				return true
			}
		}
		for _, key := range piDiagnosticCodeKeys {
			raw, ok := lookupJSONFieldCI(entry.Details, key)
			if !ok {
				continue
			}
			if token := structuredDiagnosticCode(raw); token != "" {
				if code, _ := ClassifyStructuredAPIError(StructuredAPIError{Code: token}); code == "context_too_long" {
					return true
				}
			}
		}
	}
	return false
}

func (t *piTurn) apply(event piEventFrame, observed time.Time) {
	switch event.Type {
	case "agent_start":
		t.mu.Lock()
		wasActive := t.active
		t.active = true
		t.loopEnded = false
		first := !t.running
		t.running = true
		t.turnIndex = 0
		t.sawTurnStart = false
		t.pendingKVCache = nil
		if first {
			t.deferredToolsLoaded = false
			t.kvHistory = piTurnKVCacheHistory{}
		} else if wasActive {
			// A subsequent agent_start while the same prompt pass is still active
			// begins an intra-prompt retry (auto-retry, overflow compaction retry,
			// steer continuation, or incomplete-response self-healing retry); clear
			// prior failed-attempt state so an abort or compaction error before
			// the next message_end is not masked by the superseded failure.
			// Stop-hook continuations already reset state in resetForContinuation()
			// after markSettled() set t.active = false, so pre-run compaction
			// failure before agent_start survives into agent_settled.
			t.failure = ""
			t.failureCode = ""
			t.diagnostics = RuntimeFailureDiagnostics{}
			t.assistantStopReason = ""
			t.lengthTruncated = false
			t.truncatedReason = ""
			t.invalidToolCall = false
			t.rawToolCallLeak = false
			t.aborted = false
			t.compactionAbortRequested = false
		}
		t.mu.Unlock()
		if first {
			now := time.Now()
			t.requests.begin("", now)
			reused := t.reused
			t.timing("pi.agent_start", "process_reused", reused)
			t.emit(Event{Kind: EventStatus, Status: "running", TurnID: t.id, SessionID: t.proc.sessionID, ProcessReused: &reused, SentAt: now})
		}
	case "turn_start":
		t.abandonCompositions("canceled")
		if event.TurnIndex != nil && *event.TurnIndex >= 0 {
			t.mu.Lock()
			t.sawTurnStart = true
			t.turnIndex = *event.TurnIndex
			t.mu.Unlock()
		}
	case "agent_end":
		t.clearActiveOMLXRequest()
		t.mu.Lock()
		t.loopEnded = true
		t.prefillPending = false
		t.prefillActive = false
		t.mu.Unlock()
	case "agent_settled":
		t.clearActiveOMLXRequest()
		t.mu.Lock()
		clear(t.openExecutions)
		t.prefillPending = false
		t.prefillActive = false
		t.mu.Unlock()
		t.abandonCompositions("canceled")
		t.markSettled(event.Aborted)
	case "message_start":
		// A steered user message is an input of the next request.
		message := piMessageOf(event)
		if message.Role == "user" {
			t.requests.ready("", observed)
			t.consumeSteer(piUserText(message.Content))
			t.recordTurnLink(true)
		}
		if message.Role == "assistant" {
			t.abandonCompositions("canceled")
			t.messageGen++
			t.recordTurnLink(false)
			t.mu.Lock()
			t.textID = "pi-text-" + piRandomHex(12)
			t.filter = piMarkupFilter{leadPassthrough: t.oneShot}
			t.thinkingOpen = false
			t.sawThinkingDelta = false
			t.thinkingClosed = false
			t.mu.Unlock()
		}
	case "message_update":
		var emitResponding bool
		if event.AssistantMessageEvent != nil && event.AssistantMessageEvent.Type != "start" {
			t.stopOMLXPrefillPoll()
			t.mu.Lock()
			wasPrefilling := t.prefillActive
			t.prefillPending = false
			t.prefillActive = false
			t.mu.Unlock()
			switch event.AssistantMessageEvent.Type {
			case "text_start", "text_delta":
				emitResponding = wasPrefilling
			}
		}
		if event.AssistantMessageEvent != nil {
			switch event.AssistantMessageEvent.Type {
			case "start", "done", "error":
			default:
				t.requests.item("", observed)
			}
		}
		if emitResponding {
			t.emit(Event{Kind: EventResponding, ObservedAt: observed})
		}
		t.applyDelta(event, observed)
	case "message_end":
		t.clearActiveOMLXRequest()
		t.mu.Lock()
		t.prefillPending = false
		t.prefillActive = false
		t.mu.Unlock()
		t.applyMessageEnd(piMessageOf(event), observed)
	case "tool_execution_start":
		if event.ToolCallID == "" {
			return
		}
		t.stopOMLXPrefillPoll()
		var input map[string]any
		if json.Unmarshal(event.Args, &input) != nil {
			input = nil
		}
		kind := activityForNamedTool(event.ToolName, piToolActivities)
		key := t.takeComposition(event.ToolCallID)
		t.mu.Lock()
		t.modelPending = false
		t.prefillPending = false
		t.prefillActive = false
		if t.openExecutions == nil {
			t.openExecutions = map[string]piExecution{}
		}
		t.openExecutions[event.ToolCallID] = piExecution{name: event.ToolName}
		t.mu.Unlock()
		t.emit(Event{Kind: EventToolCall, ObservedAt: observed, ToolName: event.ToolName, InvocationID: piInvocationID(event.ToolCallID), CompositionKey: key, Input: input, ActivityKind: kind})
	case "tool_execution_update":
		t.toolProgress(event.ToolCallID, observed)
	case "tool_execution_end":
		if event.ToolCallID == "" {
			return
		}
		denied := t.finishExecution(event.ToolCallID)
		t.requests.ready("", observed)
		output := piText(event.Result)
		status := "completed"
		if event.IsError {
			if denied {
				status = "declined"
			} else {
				status = "failed"
			}
		} else if event.ToolName == "tool_search" && piToolSearchLoadedAny(event.Result) {
			t.mu.Lock()
			t.deferredToolsLoaded = true
			t.mu.Unlock()
		}
		t.emit(Event{Kind: EventToolOutput, ObservedAt: observed, Status: status, IsError: event.IsError, ToolName: event.ToolName, InvocationID: piInvocationID(event.ToolCallID), Output: output})
	case "auto_retry_start":
		t.clearActiveOMLXRequest()
		t.mu.Lock()
		t.prefillPending = false
		t.prefillActive = false
		t.mu.Unlock()
		t.abandonCompositions("canceled")
		diagnostic := resolveAutoRetryDiagnostic(event)
		t.emit(Event{Kind: EventRetry, Diagnostics: retryDiagnostics(diagnostic), ObservedAt: observed})
	case "auto_retry_end":
		outcome := "succeeded"
		if !event.Success {
			outcome = "failed"
			t.noteFailure(piText(event.FinalError))
		}
		t.emit(Event{Kind: EventRetry, Status: outcome, ObservedAt: observed})
	case "compaction_start", "auto_compaction_start":
		t.clearActiveOMLXRequest()
		t.mu.Lock()
		t.modelPending = false
		t.prefillPending = false
		t.prefillActive = false
		t.mu.Unlock()
		t.promptCompaction(true, observed)
		t.emit(Event{Kind: EventCompaction, ObservedAt: observed})
	case "compaction_end", "auto_compaction_end":
		t.promptCompaction(false, observed)
		result := strings.TrimSpace(string(event.Result))
		outcome := "succeeded"
		switch {
		case event.Aborted:
			outcome = "canceled"
		case event.ErrorMessage != "" || result == "" || result == "null":
			outcome = "failed"
		}
		var parsed struct {
			TokensBefore *int64 `json:"tokensBefore"`
			TokensAfter  *int64 `json:"tokensAfter"`
			PostTokens   *int64 `json:"postTokens"`
			Details      struct {
				FallbackModel string `json:"fallbackModel"`
			} `json:"details"`
			FallbackModel string `json:"fallbackModel"`
		}
		fallbackModel := ""
		if !event.Aborted && result != "" && result != "null" {
			_ = json.Unmarshal([]byte(result), &parsed)
			fallbackModel = strings.TrimSpace(parsed.Details.FallbackModel)
			if fallbackModel == "" {
				fallbackModel = strings.TrimSpace(parsed.FallbackModel)
			}
			t.mu.Lock()
			if fallbackModel != "" {
				t.compactionFallbackModel = fallbackModel
			}
			t.compactions++
			switch {
			case parsed.TokensBefore != nil && *parsed.TokensBefore > 0:
				pre := *parsed.TokensBefore
				t.compactionPreTokens = &pre
			case t.lastAssistantTokens != nil && *t.lastAssistantTokens > 0:
				pre := *t.lastAssistantTokens
				t.compactionPreTokens = &pre
			}
			t.compactionPostTokens = nil
			if parsed.TokensAfter != nil && *parsed.TokensAfter > 0 {
				post := *parsed.TokensAfter
				t.compactionPostTokens = &post
			} else if parsed.PostTokens != nil && *parsed.PostTokens > 0 {
				post := *parsed.PostTokens
				t.compactionPostTokens = &post
			}
			t.mu.Unlock()
		}
		t.emit(Event{Kind: EventCompaction, Status: outcome, ObservedAt: observed, CompactionFallbackModel: fallbackModel})
		if !event.Aborted && (result == "" || result == "null") && event.Reason == "overflow" && !event.WillRetry {
			// Pi emits message_end before _checkCompaction emits compaction_end,
			// so an unretried overflow failure upgrades a preceding turn error (or a
			// turn with no assistant reply) while leaving completed replies and
			// ambiguous length-truncation recovery intact unless compaction itself
			// reports a structured overflow error.
			structuredOverflow := false
			if apiErr, ok := ParseStructuredAPIError(event.ErrorMessage); ok {
				code, _ := ClassifyStructuredAPIError(apiErr)
				structuredOverflow = code == "context_too_long"
			}
			t.mu.Lock()
			if !t.aborted && (!t.sawAssistant || (t.failure != "" && (!t.lengthTruncated || t.failureCode == "context_too_long" || structuredOverflow))) {
				t.failureCode = "context_too_long"
				t.diagnostics.Code = "contextWindowExceeded"
				if t.failure == "" {
					t.failure = strings.TrimSpace(event.ErrorMessage)
					if t.failure == "" {
						t.failure = "Pi context overflow compaction failed"
					}
				}
			}
			t.mu.Unlock()
		}
	case "summarization_retry_scheduled", "summarization_retry_attempt_start", "summarization_retry_finished":
		// These attempts belong to the enclosing compaction until compaction_end.
		return
	case "error":
		t.abandonCompositions("failed")
		t.noteFailure(piText(event.Message))
	}
}

// resolveAutoRetryDiagnostic gathers ALL structured error/status sources on an
// auto_retry_start frame (event.statusCode, event.error, event.errorMessage,
// and event.diagnostics) upfront without short-circuiting, then resolves HTTP
// status precedence and metal_oom consistency once before classification.
func resolveAutoRetryDiagnostic(event piEventFrame) StructuredAPIError {
	diagErr, hasDiag := piStructuredErrorFromDiagnostics(event.Diagnostics)

	errObj, hasErrObj := decodeAPIErrorData(event.Error)
	if !hasErrObj {
		var rawErrStr string
		if len(event.Error) > 0 && json.Unmarshal(event.Error, &rawErrStr) == nil && strings.TrimSpace(rawErrStr) != "" {
			if parsed, ok := ParseStructuredAPIError(rawErrStr); ok {
				errObj = parsed
				hasErrObj = true
			}
		}
	}
	if errObj.Code == "" {
		if code := structuredDiagnosticCode(event.Error); code != "" {
			errObj.Code = code
			hasErrObj = true
		}
	}

	var (
		msgErr    StructuredAPIError
		hasMsgErr bool
	)
	if strings.TrimSpace(event.ErrorMessage) != "" {
		if nested, ok := decodeAPIErrorData(json.RawMessage(event.ErrorMessage)); ok {
			msgErr = nested
			hasMsgErr = true
		} else if nested, ok := ParseStructuredAPIError(event.ErrorMessage); ok {
			msgErr = nested
			hasMsgErr = true
		}
	}

	validStatus := func(p *int) *int {
		if p != nil && isHTTPErrorStatus(int64(*p)) {
			return intPointer(*p)
		}
		return nil
	}
	eventStatus := validStatus(event.StatusCode)
	errStatus := validStatus(errObj.StatusCode)
	msgStatus := validStatus(msgErr.StatusCode)
	diagStatus := validStatus(diagErr.StatusCode)

	// Start from highest-precedence error identity (diagnostics -> error -> errorMessage)
	// while still inspecting every source for status evidence.
	var merged StructuredAPIError
	switch {
	case hasDiag:
		merged = diagErr
	case hasErrObj:
		merged = errObj
	case hasMsgErr:
		merged = msgErr
	}
	if merged.Code == "" {
		if errObj.Code != "" {
			merged.Code = errObj.Code
		} else if msgErr.Code != "" {
			merged.Code = msgErr.Code
		}
	}
	if merged.Type == "" {
		if errObj.Type != "" {
			merged.Type = errObj.Type
		} else if msgErr.Type != "" {
			merged.Type = msgErr.Type
		}
	}

	// Collect ALL explicit HTTP error statuses across EVERY source (event.statusCode,
	// all keys of event.error, all prefix/outer/nested keys of event.errorMessage,
	// and all status keys of ALL unrecovered diagnostic entries) before applying
	// ONE unified precedence rule (413 -> non-503 veto -> consistent 503).
	var allStatuses []int
	if eventStatus != nil {
		allStatuses = append(allStatuses, *eventStatus)
	}
	if errStatuses := extractAllAPIErrorDataStatuses(event.Error); len(errStatuses) > 0 {
		allStatuses = append(allStatuses, errStatuses...)
	} else if len(event.Error) > 0 {
		var rawErrStr string
		if json.Unmarshal(event.Error, &rawErrStr) == nil && strings.TrimSpace(rawErrStr) != "" {
			allStatuses = append(allStatuses, extractAllStructuredHTTPStatuses(rawErrStr)...)
		} else if errStatus != nil {
			allStatuses = append(allStatuses, *errStatus)
		}
	}
	allStatuses = append(allStatuses, extractAllStructuredHTTPStatuses(event.ErrorMessage)...)
	allStatuses = append(allStatuses, collectAllDiagnosticHTTPStatuses(event.Diagnostics)...)

	if resolved, decided := resolveContradictoryOr413HTTPStatus(allStatuses); decided {
		merged.StatusCode = resolved
		if *resolved == 503 && allowlistedOMLXMetalOOMCode(merged.Code, merged.Type) == "" {
			for _, src := range []StructuredAPIError{diagErr, errObj, msgErr} {
				if oomCode := allowlistedOMLXMetalOOMCode(src.Code, src.Type); oomCode != "" {
					merged.Code = oomCode
					break
				}
			}
		}
	} else {
		// Consistent non-503/non-413 status resolution preserving diagnostics -> error -> errorMessage -> event.statusCode.
		for _, st := range []*int{diagStatus, errStatus, msgStatus, eventStatus} {
			if st != nil {
				merged.StatusCode = intPointer(*st)
				break
			}
		}
	}
	return merged
}

func (t *piTurn) noteFailure(message string) {
	if message == "" {
		message = "Pi reported an error"
	}
	var failureCode string
	var diagnostics RuntimeFailureDiagnostics
	if apiErr, ok := ParseStructuredAPIError(message); ok {
		failureCode, diagnostics = ClassifyStructuredAPIError(apiErr)
	}
	t.mu.Lock()
	t.failure = message
	t.aborted = false
	t.compactionAbortRequested = false
	t.assistantStopReason = ""
	t.lengthTruncated = false
	t.truncatedReason = ""
	t.invalidToolCall = false
	t.rawToolCallLeak = false
	t.failureCode = failureCode
	t.diagnostics = diagnostics
	t.mu.Unlock()
}

func (t *piTurn) finishThinking(content string, observed time.Time) {
	t.mu.Lock()
	if t.thinkingClosed {
		t.mu.Unlock()
		return
	}
	open, sawDelta := t.thinkingOpen, t.sawThinkingDelta
	if !open && content == "" {
		t.mu.Unlock()
		return
	}
	t.thinkingOpen = false
	t.sawThinkingDelta = false
	t.thinkingClosed = true
	t.mu.Unlock()
	body := ""
	if !sawDelta {
		body = content
	}
	t.emit(Event{Kind: EventReasoning, ObservedAt: observed, Body: body, Complete: true})
}

func (t *piTurn) applyDelta(event piEventFrame, observed time.Time) {
	update := event.AssistantMessageEvent
	if update == nil {
		return
	}
	switch update.Type {
	case "text_delta":
		t.mu.Lock()
		if t.textID == "" {
			t.textID = "pi-text-" + piRandomHex(12)
		}
		visible, id := t.filter.push(update.Delta), t.textID
		t.mu.Unlock()
		if visible != "" {
			t.emit(Event{Kind: EventText, ObservedAt: observed, ID: id, Body: visible, StreamingText: true})
		}
	case "thinking_start":
		t.mu.Lock()
		t.thinkingOpen = true
		t.sawThinkingDelta = false
		t.thinkingClosed = false
		t.mu.Unlock()
		t.emit(Event{Kind: EventReasoning, ObservedAt: observed})
	case "thinking_delta":
		t.mu.Lock()
		t.thinkingOpen = true
		t.sawThinkingDelta = true
		t.thinkingClosed = false
		t.mu.Unlock()
		t.emit(Event{Kind: EventReasoning, ObservedAt: observed, Body: update.Delta})
	case "thinking_end":
		t.finishThinking(update.Content, observed)
	case "text_start":
		t.finishThinking("", observed)
	case "toolcall_start":
		t.finishThinking("", observed)
		t.updateComposition(update, observed)
	case "toolcall_delta", "toolcall_end":
		t.updateComposition(update, observed)
	}
}

func (t *piTurn) applyMessageEnd(message piWireMessage, observed time.Time) {
	if message.Role != "assistant" {
		return
	}
	t.mu.Lock()
	wasThinkingOpen := t.thinkingOpen
	t.mu.Unlock()
	t.finishThinking("", observed)
	hadOpenCompositions := t.hasOpenCompositions()
	switch message.StopReason {
	case "error", "length":
		t.abandonCompositions("failed")
	case "aborted":
		t.abandonCompositions("canceled")
	default:
		var blocks []piToolBlock
		_ = json.Unmarshal(message.Content, &blocks)
		t.reconcileCompositions(blocks, observed)
	}
	var errorFailureCode string
	var errorDiagnostics RuntimeFailureDiagnostics
	invalidToolCall := false
	if message.StopReason == "error" {
		apiErr, hasAPIErr := ParseStructuredAPIError(message.ErrorMessage)
		diagErr, hasDiagErr := piStructuredErrorFromDiagnostics(message.Diagnostics)
		allStatuses := append(
			extractAllStructuredHTTPStatuses(message.ErrorMessage),
			collectAllDiagnosticHTTPStatuses(message.Diagnostics)...,
		)
		unifiedStatus, unifiedDecided := resolveContradictoryOr413HTTPStatus(allStatuses)
		if unifiedDecided {
			if hasAPIErr {
				apiErr.StatusCode = intPointer(*unifiedStatus)
			}
			if hasDiagErr {
				diagErr.StatusCode = intPointer(*unifiedStatus)
			}
		}
		if hasAPIErr {
			errorFailureCode, errorDiagnostics = ClassifyStructuredAPIError(apiErr)
			if piIsInvalidToolCallToken(apiErr.Code) || piIsInvalidToolCallToken(apiErr.Type) {
				invalidToolCall = true
			}
		}
		if hasDiagErr {
			if piIsInvalidToolCallToken(diagErr.Code) || piIsInvalidToolCallToken(diagErr.Type) {
				invalidToolCall = true
			}
			if errorFailureCode != "" {
				_, diagDiag := ClassifyStructuredAPIError(diagErr)
				if errorDiagnostics.StatusCode == nil && diagDiag.StatusCode != nil {
					errorDiagnostics.StatusCode = intPointer(*diagDiag.StatusCode)
				}
				if unifiedDecided && *unifiedStatus == 413 {
					errorFailureCode = "context_too_long"
					errorDiagnostics = RuntimeFailureDiagnostics{Code: "contextWindowExceeded", StatusCode: intPointer(413)}
				} else if errorFailureCode == "model_service_error" &&
					errorDiagnostics.StatusCode != nil && *errorDiagnostics.StatusCode == 503 &&
					canonicalAllowlistedOMLXMetalOOMCode(errorDiagnostics.Code) == "" &&
					(!unifiedDecided || *unifiedStatus == 503) {
					if oomCode := allowlistedOMLXMetalOOMCode(diagErr.Code, diagErr.Type); oomCode != "" {
						errorDiagnostics.Code = oomCode
					}
				}
			} else {
				if errorDiagnostics.StatusCode != nil && diagErr.StatusCode == nil {
					diagErr.StatusCode = intPointer(*errorDiagnostics.StatusCode)
				}
				errorFailureCode, errorDiagnostics = ClassifyStructuredAPIError(diagErr)
			}
		} else if unifiedDecided && *unifiedStatus == 413 && errorFailureCode == "" {
			errorFailureCode = "context_too_long"
			errorDiagnostics = RuntimeFailureDiagnostics{Code: "contextWindowExceeded", StatusCode: intPointer(413)}
		}
		if !invalidToolCall && piMessageIndicatesInvalidToolCall(message.ErrorMessage) {
			invalidToolCall = true
		}
		if invalidToolCall && errorDiagnostics.Code == "" {
			errorDiagnostics.Code = "invalid_tool_call"
		}
	}
	var fallbackModel string
	var endpoints map[string]piProviderEndpointMeta
	if t.proc != nil {
		fallbackModel = t.proc.modelID()
		endpoints = t.proc.providerEndpoints
	}
	pinnedModel := t.pinnedModel()
	t.mu.Lock()
	requestMaxTokens := t.requestMaxTokens
	t.requestMaxTokens = 0
	hadUnclosedFilterControl := t.filter.hasUnclosedControl()
	rest, id := t.filter.flush(), t.textID
	if id == "" && rest != "" {
		id = "pi-text-" + piRandomHex(12)
	}
	t.textID = ""
	t.sawAssistant = true
	// Provider strings can contain request data. Only log known protocol values.
	switch sr := strings.TrimSpace(message.StopReason); sr {
	case "stop", "length", "toolUse", "error", "aborted":
		t.assistantStopReason = sr
	default:
		t.assistantStopReason = "unknown"
	}
	t.modelPending = t.modelPending && message.StopReason == "aborted"
	rawText := piMessageText(message.Content)
	t.output = rawText
	if !t.oneShot {
		t.output = piFilterMarkup(rawText)
	}
	if t.compactionAbortRequested && message.StopReason == "aborted" {
		t.aborted = true
		t.lengthTruncated = false
		t.truncatedReason = ""
	} else {
		t.failure = ""
		t.failureCode = ""
		t.diagnostics = RuntimeFailureDiagnostics{}
		t.compactionAbortRequested = false
		t.lengthTruncated = false
		t.truncatedReason = ""
		t.invalidToolCall = false
		t.rawToolCallLeak = false
		t.aborted = message.StopReason == "aborted"
		switch {
		case message.StopReason == "error":
			t.failure = message.ErrorMessage
			if t.failure == "" {
				t.failure = "Pi assistant message stopped: " + message.StopReason
			}
			t.failureCode = errorFailureCode
			t.diagnostics = errorDiagnostics
			t.invalidToolCall = invalidToolCall
		case t.aborted:
			t.failure = message.ErrorMessage
			if t.failure == "" {
				t.failure = "Pi assistant message stopped: " + message.StopReason
			}
		case message.StopReason == "stop" &&
			!t.oneShot &&
			!hadOpenCompositions &&
			!piMessageHasToolCall(message.Content) &&
			piIsLocalRawToolCallModel(t.localEngine, pinnedModel, message.Provider, message.Model) &&
			piHasUnrecoveredRawToolCall(rawText):
			t.rawToolCallLeak = true
			t.failure = piRawToolCallFailureText
			t.diagnostics.Code = "invalid_tool_call"
		case message.StopReason == "length" && !t.prefillOnly:
			t.lengthTruncated = true
			isOverflow := piLengthIndicatesContextOverflow(message, t.contextWindow, t.maxTokens, requestMaxTokens)
			hasToolCalls := hadOpenCompositions || piMessageHasToolCall(message.Content)
			hasUnsafeControl := hadUnclosedFilterControl ||
				wasThinkingOpen ||
				piMessageEndsInThinking(message.Content) ||
				piTextHasUnclosedTruncatedControl(rawText)
			hasVisibleOutput := piHasVisibleText(t.output)
			if !t.oneShot && !isOverflow && !hasToolCalls && !hasUnsafeControl && hasVisibleOutput {
				// Preserve visible prose generated before the single-response
				// output limit was reached so the user keeps the partial reply
				// and can trigger one-click continuation. Context overflows,
				// truncated tool calls, unclosed control/thinking markup,
				// empty/thinking-only turns, and one-shot background calls
				// still fail closed.
				t.truncatedReason = TruncatedReasonMaxTokens
			} else {
				t.failure = "Pi assistant response truncated by token limit (stopReason=length)"
				if detail := strings.TrimSpace(message.ErrorMessage); detail != "" {
					t.failure += ": " + detail
				}
				if isOverflow {
					t.failureCode = "context_too_long"
					t.diagnostics.Code = "contextWindowExceeded"
				}
			}
		}
	}
	var status string
	switch {
	case t.aborted:
		status = "canceled"
	case t.failure != "":
		status = "failed"
	}
	failed := status != ""
	if failed {
		t.output = ""
	}
	model := piQualifiedModel(message.Provider, message.Model)
	response := ModelResponse{Model: model, TruncatedReason: t.truncatedReason}
	kvObs, hasKVObs := t.buildTurnKVCacheObservationLocked(message, fallbackModel, endpoints)
	hasReconciledUsage := hasKVObs && (kvObs.resolvedUsage.Input > 0 || kvObs.resolvedUsage.Output > 0 || kvObs.resolvedUsage.CacheRead > 0 || kvObs.resolvedUsage.CacheWrite > 0 || kvObs.resolvedUsage.Reasoning > 0)
	if message.Usage != nil || hasReconciledUsage {
		var count TokenCount
		if hasKVObs {
			count = kvObs.resolvedUsage
		} else {
			count = message.Usage.count()
		}
		response.Usage = count
		t.lastUsage = map[string]TokenCount{model: count}
		if stepTotal := count.Input + count.CacheRead + count.CacheWrite + count.Output; stepTotal > 0 {
			stepCopy := stepTotal
			t.lastAssistantTokens = &stepCopy
			if t.compactions > 0 && t.compactionPostTokens == nil {
				postCopy := stepTotal
				t.compactionPostTokens = &postCopy
			}
		}
		total := t.usage[model]
		total.Input += count.Input
		total.Output += count.Output
		total.CacheRead += count.CacheRead
		total.CacheWrite += count.CacheWrite
		total.Reasoning += count.Reasoning
		t.usage[model] = total
	}
	fallbackEngine := normalizePiLocalEngine(t.localEngine)
	t.mu.Unlock()
	if hasKVObs {
		kvObs.attachToModelResponse(&response)
		t.logTurnKVCache(kvObs)
	} else if response.Engine == "" && fallbackEngine != "" {
		response.Engine = fallbackEngine
	}
	if rest != "" && !failed {
		t.emit(Event{Kind: EventText, ObservedAt: observed, ID: id, Body: rest})
	}
	response = t.requests.respond(response, observed)
	t.emit(Event{Kind: EventModelResponse, ObservedAt: observed, Status: status, IsError: failed, Response: &response})
}

func piIsInvalidToolCallToken(token string) bool {
	switch strings.ToLower(strings.TrimSpace(token)) {
	case "invalid_tool_call", "tool_call_parse_error", "malformed_tool_call":
		return true
	default:
		return false
	}
}

func piMessageIndicatesInvalidToolCall(message string) bool {
	lower := strings.ToLower(strings.TrimSpace(message))
	return strings.Contains(lower, "invalid_tool_call") ||
		strings.Contains(lower, "tool_call_parse_error") ||
		strings.Contains(lower, "malformed_tool_call")
}

const piMinUsableRequestMaxTokens = 2048

func piLengthIndicatesContextOverflow(message piWireMessage, contextWindow, maxTokens, requestMaxTokens int) bool {
	if structuredErrorMessageIndicatesHTTP413(message.ErrorMessage) {
		return true
	}
	if apiErr, ok := ParseStructuredAPIError(message.ErrorMessage); ok {
		if code, _ := ClassifyStructuredAPIError(apiErr); code == "context_too_long" {
			return true
		}
	}
	if piDiagnosticsIndicateContextOverflow(message.Diagnostics) {
		return true
	}
	var input, output, cacheRead, cacheWrite, total int64
	if message.Usage != nil {
		input = piBoundedTokenCount(message.Usage.Input)
		output = piBoundedTokenCount(message.Usage.Output)
		cacheRead = piBoundedTokenCount(message.Usage.CacheRead)
		cacheWrite = piBoundedTokenCount(message.Usage.CacheWrite)
		if maxTokens > 0 && output >= int64(maxTokens) {
			return false
		}
		total = piBoundedTokenCount(message.Usage.TotalTokens)
		if total == 0 {
			total = input + output + cacheRead + cacheWrite
		}
	}
	if requestMaxTokens > 0 && maxTokens > 0 && requestMaxTokens < maxTokens {
		// Mirror pi-mcp.mjs lengthIndicatesContextOverflow: Pi's client-side
		// context safety margin can clamp requestMaxTokens below maxTokens even
		// when promptTokens + maxTokens still fits inside contextWindow.
		safetyMarginClamp := false
		if message.Usage != nil && contextWindow > 0 {
			promptTokens := input + cacheRead + cacheWrite
			if promptTokens == 0 && total > output {
				promptTokens = total - output
			}
			minUsableRequestMaxTokens := min(maxTokens, piMinUsableRequestMaxTokens)
			if promptTokens > 0 &&
				int64(maxTokens) <= int64(contextWindow) &&
				promptTokens <= int64(contextWindow)-int64(maxTokens) &&
				total < int64(contextWindow) &&
				requestMaxTokens >= minUsableRequestMaxTokens {
				safetyMarginClamp = true
			}
		}
		if !safetyMarginClamp {
			return true
		}
	}
	if contextWindow <= 0 || message.Usage == nil {
		return false
	}
	if total >= int64(contextWindow) {
		return true
	}
	return output == 0 && (input+cacheRead+cacheWrite) >= int64(contextWindow)*99/100
}

func piMessageOf(event piEventFrame) piWireMessage {
	var message piWireMessage
	_ = json.Unmarshal(event.Message, &message)
	return message
}

func piMessageHasToolCall(content json.RawMessage) bool {
	var blocks []piToolBlock
	if json.Unmarshal(content, &blocks) != nil {
		return false
	}
	for _, block := range blocks {
		switch block.Type {
		case "toolCall", "tool_use", "server_tool_use":
			return true
		}
	}
	return false
}

func piMessageEndsInThinking(content json.RawMessage) bool {
	var parts []json.RawMessage
	if json.Unmarshal(content, &parts) != nil {
		return false
	}
	lastType := ""
	for _, raw := range parts {
		var part struct {
			Type     string `json:"type"`
			Text     string `json:"text"`
			Thinking string `json:"thinking"`
		}
		if json.Unmarshal(raw, &part) != nil || part.Type == "" {
			continue
		}
		if part.Type == "text" && part.Text == "" {
			continue
		}
		lastType = part.Type
	}
	return lastType == "thinking"
}

func piMessageText(content json.RawMessage) string {
	var parts []json.RawMessage
	if json.Unmarshal(content, &parts) != nil {
		return ""
	}
	var text strings.Builder
	for _, raw := range parts {
		var part struct {
			Type string `json:"type"`
			Text string `json:"text"`
		}
		if json.Unmarshal(raw, &part) == nil && part.Type == "text" {
			text.WriteString(part.Text)
		}
	}
	return text.String()
}

// piToolActivities classifies Pi's built-in tools; MCP tools follow their
// server and anything else is a generic tool.
var piToolActivities = map[string]string{
	"read":        ActivityRead,
	"edit":        ActivityFileChange,
	"write":       ActivityFileChange,
	"grep":        ActivitySearch,
	"find":        ActivitySearch,
	"ls":          ActivitySearch,
	"bash":        ActivityCommand,
	"powershell":  ActivityCommand,
	"tool_search": ActivityNone,
}

// piInvocationID hashes the whole native call id, so composite ids that
// share a prefix stay distinct and the result fits the Gateway format.
func piInvocationID(native string) string {
	sum := sha256.Sum256([]byte(native))
	return "pi-call-" + hex.EncodeToString(sum[:])
}

// piQualifiedModel formats Pi's provider and model identifiers into the
// canonical provider/id key without double-prefixing or emitting a bare slash.
func piQualifiedModel(provider, model string) string {
	provider = strings.TrimSpace(provider)
	model = strings.TrimSpace(model)
	if model == "" {
		return ""
	}
	if provider == "" || strings.HasPrefix(model, provider+"/") {
		return model
	}
	return provider + "/" + model
}

// piToolSearchLoadedAny reports whether a tool_search execution result loaded
// at least one deferred tool. Legacy/test results without details.loaded are
// treated as having loaded tools; an explicit empty details.loaded slice is not.
func piToolSearchLoadedAny(result json.RawMessage) bool {
	var parsed struct {
		Details *struct {
			Loaded *[]string `json:"loaded"`
		} `json:"details"`
	}
	if json.Unmarshal(result, &parsed) != nil || parsed.Details == nil || parsed.Details.Loaded == nil {
		return true
	}
	return len(*parsed.Details.Loaded) > 0
}

// piUserText reads a user message supplied as a string or as text parts.
func piUserText(content json.RawMessage) string {
	var text string
	if json.Unmarshal(content, &text) == nil {
		return text
	}
	return piMessageText(content)
}
