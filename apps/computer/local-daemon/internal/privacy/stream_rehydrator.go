package privacy

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"sort"
	"strconv"
	"strings"
)

// StreamRehydrator restores session-scoped placeholders (such as {{COMPANY_1}})
// across arbitrary chunk boundaries without losing bytes or corrupting partial
// tokens split across consecutive writes.
type StreamRehydrator struct {
	vault            *Vault
	sessionID        string
	pending          string
	rehydratedCount  int
	jsonStringEscape bool
}

// NewStreamRehydrator creates a stateful chunk-boundary-safe text re-hydrator.
func NewStreamRehydrator(vault *Vault, sessionID string) *StreamRehydrator {
	return &StreamRehydrator{
		vault:     vault,
		sessionID: sessionID,
	}
}

func newJSONStringStreamRehydrator(vault *Vault, sessionID string) *StreamRehydrator {
	return &StreamRehydrator{
		vault:            vault,
		sessionID:        sessionID,
		jsonStringEscape: true,
	}
}

// escapeJSONStringFragment encodes raw as a JSON string literal without its
// surrounding double quotes so restored Vault plaintext can be spliced safely
// into JSON-encoded tool-call arguments or partial_json delta streams.
func escapeJSONStringFragment(raw string) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(raw); err != nil {
		return raw
	}
	b := bytes.TrimSuffix(buf.Bytes(), []byte{'\n'})
	if len(b) >= 2 && b[0] == '"' && b[len(b)-1] == '"' {
		return string(b[1 : len(b)-1])
	}
	return string(b)
}

// RehydratedCount returns the total number of placeholder occurrences restored so far.
func (r *StreamRehydrator) RehydratedCount() int {
	return r.rehydratedCount
}

// HasPending reports whether the re-hydrator is currently holding an incomplete
// potential placeholder prefix waiting for subsequent chunks.
func (r *StreamRehydrator) HasPending() bool {
	return len(r.pending) > 0
}

// Process feeds the next chunk of text and returns the safe re-hydrated prefix
// ready for immediate emission. Any trailing bytes that could still complete a
// placeholder are retained internally until the next Process or Flush call.
func (r *StreamRehydrator) Process(chunk string) string {
	if chunk == "" {
		return ""
	}
	if r.vault == nil || !r.vault.HasSession(r.sessionID) {
		if r.pending == "" {
			return chunk
		}
		out := r.pending + chunk
		r.pending = ""
		return out
	}

	buf := r.pending + chunk
	r.pending = ""

	var out strings.Builder
	out.Grow(len(buf))

	pos := 0
	for pos < len(buf) {
		rel := strings.IndexByte(buf[pos:], '{')
		if rel < 0 {
			out.WriteString(buf[pos:])
			return out.String()
		}
		idx := pos + rel
		out.WriteString(buf[pos:idx])

		// Trailing single '{' may be the first byte of "{{".
		if idx == len(buf)-1 {
			r.pending = buf[idx:]
			return out.String()
		}
		if buf[idx+1] != '{' {
			out.WriteByte('{')
			pos = idx + 1
			continue
		}

		// We have "{{" at idx. Inspect forward using strict placeholder grammar:
		//   {{[A-Z][A-Z0-9_]*_[0-9]+}}
		// bounded by maxPlaceholderLen.
		matchEnd, state := scanPlaceholderCandidate(buf, idx)
		switch state {
		case scanMatch:
			placeholder := buf[idx:matchEnd]
			if raw, ok := r.vault.Lookup(r.sessionID, placeholder); ok {
				if r.jsonStringEscape {
					out.WriteString(escapeJSONStringFragment(raw))
				} else {
					out.WriteString(raw)
				}
				r.rehydratedCount++
			} else {
				out.WriteString(placeholder)
			}
			pos = matchEnd
		case scanIncomplete:
			r.pending = buf[idx:]
			return out.String()
		case scanInvalid:
			// Emit only the first '{' so inputs like "{{{PERSON_1}}" re-examine idx+1.
			out.WriteByte('{')
			pos = idx + 1
		}
	}
	return out.String()
}

// Flush emits any remaining buffered partial bytes verbatim at end of stream.
func (r *StreamRehydrator) Flush() string {
	if r.pending == "" {
		return ""
	}
	out := r.pending
	r.pending = ""
	return out
}

type placeholderScanState int

const (
	scanInvalid placeholderScanState = iota
	scanIncomplete
	scanMatch
)

// scanPlaceholderCandidate checks buf starting at idx (where buf[idx:idx+2] == "{{").
// Grammar: {{[A-Z][A-Z0-9_]{0,31}_[0-9]{1,8}}}
func scanPlaceholderCandidate(buf string, idx int) (int, placeholderScanState) {
	j := idx + 2
	if j >= len(buf) {
		return 0, scanIncomplete
	}
	if buf[j] < 'A' || buf[j] > 'Z' {
		return 0, scanInvalid
	}
	j++

	// Track whether we have seen at least one '_' followed by at least one digit.
	// Note that category prefixes themselves may contain '_' (e.g. INTERNAL_IP_1).
	for j < len(buf) {
		if j-idx >= maxPlaceholderLen {
			return 0, scanInvalid
		}
		c := buf[j]
		if c == '}' {
			// Candidate body is buf[idx+2 : j]; validate suffix "_[0-9]+" before closing.
			if !hasValidPlaceholderBody(buf[idx+2 : j]) {
				return 0, scanInvalid
			}
			if j+1 >= len(buf) {
				// Saw first '}' at end of chunk; wait for second '}'.
				return 0, scanIncomplete
			}
			if buf[j+1] == '}' {
				return j + 2, scanMatch
			}
			return 0, scanInvalid
		}
		if (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' {
			j++
			continue
		}
		return 0, scanInvalid
	}
	return 0, scanIncomplete
}

func hasValidPlaceholderBody(body string) bool {
	if len(body) < 3 {
		return false
	}
	sep := strings.LastIndexByte(body, '_')
	if sep <= 0 || sep == len(body)-1 {
		return false
	}
	prefix := body[:sep]
	num := body[sep+1:]
	if len(prefix) > 32 || len(num) > 8 {
		return false
	}
	if prefix[0] < 'A' || prefix[0] > 'Z' {
		return false
	}
	for i := 0; i < len(prefix); i++ {
		c := prefix[i]
		if !((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_') {
			return false
		}
	}
	for i := 0; i < len(num); i++ {
		if num[i] < '0' || num[i] > '9' {
			return false
		}
	}
	return true
}

// RehydratingReader wraps a plain-text io.ReadCloser and restores placeholders
// seamlessly across arbitrarily split Read chunks.
type RehydratingReader struct {
	src        io.ReadCloser
	rehydrator *StreamRehydrator
	buf        bytes.Buffer
	eof        bool
	onClose    func(rehydratedCount int)
	closed     bool
}

// NewRehydratingReader wraps src in a chunk-boundary-safe plain-text re-hydrator.
func NewRehydratingReader(src io.ReadCloser, vault *Vault, sessionID string, onClose func(rehydratedCount int)) *RehydratingReader {
	return &RehydratingReader{
		src:        src,
		rehydrator: NewStreamRehydrator(vault, sessionID),
		onClose:    onClose,
	}
}

// Read implements io.Reader.
func (r *RehydratingReader) Read(p []byte) (int, error) {
	if r.buf.Len() > 0 {
		return r.buf.Read(p)
	}
	if r.eof {
		return 0, io.EOF
	}
	tmp := make([]byte, max(len(p), 1024))
	for r.buf.Len() == 0 {
		n, err := r.src.Read(tmp)
		if n > 0 {
			out := r.rehydrator.Process(string(tmp[:n]))
			if out != "" {
				r.buf.WriteString(out)
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				r.eof = true
				if tail := r.rehydrator.Flush(); tail != "" {
					r.buf.WriteString(tail)
				}
				if r.buf.Len() > 0 {
					return r.buf.Read(p)
				}
				return 0, io.EOF
			}
			if r.buf.Len() > 0 {
				return r.buf.Read(p)
			}
			return 0, err
		}
	}
	return r.buf.Read(p)
}

// Close closes the underlying reader and fires the optional completion callback once.
func (r *RehydratingReader) Close() error {
	if !r.closed {
		r.closed = true
		if r.onClose != nil {
			r.onClose(r.rehydrator.RehydratedCount())
		}
	}
	if r.src != nil {
		return r.src.Close()
	}
	return nil
}

const (
	defaultMaxSSELineBytes         = 256 * 1024
	defaultMaxSSEPendingEventBytes = 64 * 1024
)

// SSERehydrator transforms Server-Sent Event lines for OpenAI Chat Completions,
// OpenAI Responses, and Anthropic Messages streams so placeholders split across
// consecutive SSE JSON delta frames (e.g. "{{COMP" then "ANY_1}}") are cleanly
// restored while preserving valid JSON escaping on every emitted frame.
type SSERehydrator struct {
	vault             *Vault
	sessionID         string
	protocol          WireProtocol
	streams           map[string]*StreamRehydrator
	lineBuf           string
	maxLineBytes      int
	oversizedLine     bool
	pendingEventLines string
	// Track Anthropic content block delta types so flush emits a matching delta type.
	anthropicDeltaKind map[string]string
}

// NewSSERehydrator constructs an incremental SSE frame processor.
func NewSSERehydrator(vault *Vault, sessionID string, protocol WireProtocol) *SSERehydrator {
	return &SSERehydrator{
		vault:              vault,
		sessionID:          sessionID,
		protocol:           protocol,
		streams:            make(map[string]*StreamRehydrator),
		maxLineBytes:       defaultMaxSSELineBytes,
		anthropicDeltaKind: make(map[string]string),
	}
}

// RehydratedCount returns the total number of restored placeholder occurrences
// across every text/tool-argument delta stream in the SSE response.
func (s *SSERehydrator) RehydratedCount() int {
	total := 0
	for _, r := range s.streams {
		total += r.RehydratedCount()
	}
	return total
}

func (s *SSERehydrator) lineLimit() int {
	if s.maxLineBytes > 0 {
		return s.maxLineBytes
	}
	return defaultMaxSSELineBytes
}

// ProcessChunk ingests an arbitrary raw TCP/HTTP body chunk of an SSE stream
// and returns the transformed SSE bytes ready to send downstream.
func (s *SSERehydrator) ProcessChunk(chunk string) string {
	if chunk == "" {
		return ""
	}
	limit := s.lineLimit()
	var out strings.Builder
	remaining := chunk
	for len(remaining) > 0 {
		if s.oversizedLine {
			nl := strings.IndexByte(remaining, '\n')
			if nl < 0 {
				out.WriteString(s.streamFor("raw").Process(remaining))
				return out.String()
			}
			r := s.streamFor("raw")
			out.WriteString(r.Process(remaining[:nl+1]))
			out.WriteString(r.Flush())
			s.oversizedLine = false
			remaining = remaining[nl+1:]
			continue
		}

		nl := strings.IndexByte(remaining, '\n')
		if nl < 0 {
			if len(s.lineBuf)+len(remaining) > limit {
				if s.pendingEventLines != "" {
					out.WriteString(s.pendingEventLines)
					s.pendingEventLines = ""
				}
				r := s.streamFor("raw")
				if s.lineBuf != "" {
					out.WriteString(r.Process(s.lineBuf))
					s.lineBuf = ""
				}
				out.WriteString(r.Process(remaining))
				s.oversizedLine = true
				return out.String()
			}
			s.lineBuf += remaining
			break
		}

		if len(s.lineBuf)+nl+1 > limit {
			if s.pendingEventLines != "" {
				out.WriteString(s.pendingEventLines)
				s.pendingEventLines = ""
			}
			r := s.streamFor("raw")
			if s.lineBuf != "" {
				out.WriteString(r.Process(s.lineBuf))
				s.lineBuf = ""
			}
			out.WriteString(r.Process(remaining[:nl+1]))
			out.WriteString(r.Flush())
			remaining = remaining[nl+1:]
			continue
		}

		rawLine := s.lineBuf + remaining[:nl+1]
		s.lineBuf = ""
		out.WriteString(s.processLine(rawLine))
		remaining = remaining[nl+1:]
	}
	return out.String()
}

// Flush processes any trailing unterminated line and flushes any buffered partial
// placeholder tokens at stream EOF.
func (s *SSERehydrator) Flush() string {
	var out strings.Builder
	if s.oversizedLine {
		if r, ok := s.streams["raw"]; ok && r.HasPending() {
			out.WriteString(r.Flush())
		}
		s.oversizedLine = false
	}
	if s.lineBuf != "" {
		line := s.lineBuf
		s.lineBuf = ""
		out.WriteString(s.processLine(line))
	}
	out.WriteString(s.flushRemainingFrames())
	if s.pendingEventLines != "" {
		out.WriteString(s.pendingEventLines)
		s.pendingEventLines = ""
	}
	return out.String()
}

func (s *SSERehydrator) streamFor(key string) *StreamRehydrator {
	r, ok := s.streams[key]
	if !ok {
		r = NewStreamRehydrator(s.vault, s.sessionID)
		s.streams[key] = r
	}
	return r
}

func (s *SSERehydrator) jsonStreamFor(key string) *StreamRehydrator {
	r, ok := s.streams[key]
	if !ok {
		r = newJSONStringStreamRehydrator(s.vault, s.sessionID)
		s.streams[key] = r
	}
	return r
}

func (s *SSERehydrator) rehydrateText(text string, jsonEscape bool) (string, int) {
	if s.vault == nil || text == "" {
		return text, 0
	}
	if jsonEscape {
		return s.vault.RehydrateJSONStringText(s.sessionID, text)
	}
	return s.vault.RehydrateText(s.sessionID, text)
}

func (s *SSERehydrator) processLine(rawLine string) string {
	ending := "\n"
	line := rawLine
	if strings.HasSuffix(line, "\r\n") {
		ending = "\r\n"
		line = strings.TrimSuffix(line, "\r\n")
	} else if strings.HasSuffix(line, "\n") {
		line = strings.TrimSuffix(line, "\n")
	} else {
		ending = ""
	}

	if strings.HasPrefix(line, "event:") {
		// Hold event: lines until the paired data: line arrives so synthetic
		// preFrames (e.g. content_block_delta) are emitted before this event.
		if len(s.pendingEventLines)+len(rawLine) > defaultMaxSSEPendingEventBytes {
			held := s.pendingEventLines
			s.pendingEventLines = rawLine
			return held
		}
		s.pendingEventLines += rawLine
		return ""
	}
	if !strings.HasPrefix(line, "data:") {
		if s.pendingEventLines != "" {
			held := s.pendingEventLines
			s.pendingEventLines = ""
			return held + rawLine
		}
		return rawLine
	}
	heldEvent := s.pendingEventLines
	s.pendingEventLines = ""
	prefix := "data:"
	payload := strings.TrimPrefix(line, "data:")
	if strings.HasPrefix(payload, " ") {
		prefix = "data: "
		payload = payload[1:]
	}
	trimmed := strings.TrimSpace(payload)
	if trimmed == "" {
		return heldEvent + rawLine
	}
	if trimmed == "[DONE]" {
		flushed := s.flushRemainingFrames()
		return flushed + heldEvent + prefix + "[DONE]" + ending
	}

	var obj map[string]any
	if err := json.Unmarshal([]byte(trimmed), &obj); err != nil {
		// Non-JSON data line: run plain stream rehydrator so nothing breaks.
		rehydrated := s.streamFor("raw").Process(payload)
		return heldEvent + prefix + rehydrated + ending
	}

	var preFrames string
	switch s.detectFrameProtocol(obj) {
	case ProtocolOpenAIChat:
		s.transformOpenAIChatFrame(obj)
	case ProtocolOpenAIResponses:
		preFrames = s.transformOpenAIResponsesFrame(obj)
	case ProtocolAnthropicMessages:
		preFrames = s.transformAnthropicFrame(obj)
	default:
		s.rehydrateValueStateless(obj)
	}

	encoded, err := json.Marshal(obj)
	if err != nil {
		return heldEvent + rawLine
	}
	return preFrames + heldEvent + prefix + string(encoded) + ending
}

func (s *SSERehydrator) detectFrameProtocol(obj map[string]any) WireProtocol {
	if s.protocol != ProtocolUnknown && s.protocol != "" {
		return s.protocol
	}
	if _, ok := obj["choices"]; ok {
		return ProtocolOpenAIChat
	}
	if t, ok := obj["type"].(string); ok {
		if strings.HasPrefix(t, "response.") {
			return ProtocolOpenAIResponses
		}
		if t == "content_block_delta" || t == "content_block_stop" || t == "message_stop" || t == "message_start" {
			return ProtocolAnthropicMessages
		}
	}
	return ProtocolUnknown
}

func (s *SSERehydrator) transformOpenAIChatFrame(obj map[string]any) {
	choices, ok := obj["choices"].([]any)
	if !ok {
		return
	}
	for i, chAny := range choices {
		ch, ok := chAny.(map[string]any)
		if !ok {
			continue
		}
		choiceIdx := i
		if num, ok := ch["index"].(float64); ok {
			choiceIdx = int(num)
		}
		idxKey := strconv.Itoa(choiceIdx)
		finished := ch["finish_reason"] != nil

		delta, ok := ch["delta"].(map[string]any)
		if ok {
			for _, field := range []string{"content", "reasoning_content", "reasoning", "refusal"} {
				if text, ok := delta[field].(string); ok {
					r := s.streamFor("chat:" + idxKey + ":" + field)
					processed := r.Process(text)
					if finished {
						processed += r.Flush()
					}
					delta[field] = processed
				} else if finished {
					if r, exists := s.streams["chat:"+idxKey+":"+field]; exists && r.HasPending() {
						delta[field] = r.Flush()
					}
				}
			}
			if fc, ok := delta["function_call"].(map[string]any); ok {
				if args, ok := fc["arguments"].(string); ok {
					r := s.jsonStreamFor("chat:" + idxKey + ":fc")
					processed := r.Process(args)
					if finished {
						processed += r.Flush()
					}
					fc["arguments"] = processed
				}
			}
			if toolCalls, ok := delta["tool_calls"].([]any); ok {
				for ti, tcAny := range toolCalls {
					tc, ok := tcAny.(map[string]any)
					if !ok {
						continue
					}
					tcIdx := ti
					if num, ok := tc["index"].(float64); ok {
						tcIdx = int(num)
					}
					if fn, ok := tc["function"].(map[string]any); ok {
						if args, ok := fn["arguments"].(string); ok {
							r := s.jsonStreamFor("chat:" + idxKey + ":tc:" + strconv.Itoa(tcIdx))
							processed := r.Process(args)
							if finished {
								processed += r.Flush()
							}
							fn["arguments"] = processed
						}
					}
				}
			}
			if finished {
				s.flushPendingOpenAIToolCalls(idxKey, delta)
			}
		} else if finished {
			// If finish frame carries empty/missing delta, flush pending content and tool calls into delta.
			flushedDelta := map[string]any{}
			for _, field := range []string{"content", "reasoning_content", "reasoning", "refusal"} {
				if r, exists := s.streams["chat:"+idxKey+":"+field]; exists && r.HasPending() {
					flushedDelta[field] = r.Flush()
				}
			}
			s.flushPendingOpenAIToolCalls(idxKey, flushedDelta)
			if len(flushedDelta) > 0 {
				ch["delta"] = flushedDelta
			}
		}

		// Non-delta message (if present in final chunk).
		if msg, ok := ch["message"].(map[string]any); ok {
			s.rehydrateValueStateless(msg)
		}
	}
}

func (s *SSERehydrator) flushPendingOpenAIToolCalls(idxKey string, delta map[string]any) {
	if fcStream, exists := s.streams["chat:"+idxKey+":fc"]; exists && fcStream.HasPending() {
		if tail := fcStream.Flush(); tail != "" {
			fc, ok := delta["function_call"].(map[string]any)
			if !ok {
				fc = map[string]any{}
				delta["function_call"] = fc
			}
			prev, _ := fc["arguments"].(string)
			fc["arguments"] = prev + tail
		}
	}
	prefix := "chat:" + idxKey + ":tc:"
	var tcKeys []string
	for k, r := range s.streams {
		if strings.HasPrefix(k, prefix) && r.HasPending() {
			tcKeys = append(tcKeys, k)
		}
	}
	if len(tcKeys) == 0 {
		return
	}
	sort.Strings(tcKeys)
	existing, _ := delta["tool_calls"].([]any)
	for _, k := range tcKeys {
		tail := s.streams[k].Flush()
		if tail == "" {
			continue
		}
		tcIdx, _ := strconv.Atoi(strings.TrimPrefix(k, prefix))
		merged := false
		for _, tcAny := range existing {
			tc, ok := tcAny.(map[string]any)
			if !ok {
				continue
			}
			idxVal := -1
			if num, ok := tc["index"].(float64); ok {
				idxVal = int(num)
			} else if num, ok := tc["index"].(int); ok {
				idxVal = num
			}
			if idxVal != tcIdx {
				continue
			}
			fn, ok := tc["function"].(map[string]any)
			if !ok {
				fn = map[string]any{}
				tc["function"] = fn
			}
			prev, _ := fn["arguments"].(string)
			fn["arguments"] = prev + tail
			merged = true
			break
		}
		if !merged {
			existing = append(existing, map[string]any{
				"index": tcIdx,
				"function": map[string]any{
					"arguments": tail,
				},
			})
		}
	}
	if len(existing) > 0 {
		delta["tool_calls"] = existing
	}
}

func (s *SSERehydrator) transformOpenAIResponsesFrame(obj map[string]any) string {
	eventType, _ := obj["type"].(string)
	itemKey := responsesStreamKey(obj)

	switch eventType {
	case "response.output_text.delta", "response.refusal.delta", "response.reasoning_summary_text.delta":
		if delta, ok := obj["delta"].(string); ok {
			r := s.streamFor("resp:" + eventType + ":" + itemKey)
			obj["delta"] = r.Process(delta)
		}
	case "response.function_call_arguments.delta":
		if delta, ok := obj["delta"].(string); ok {
			r := s.jsonStreamFor("resp:" + eventType + ":" + itemKey)
			obj["delta"] = r.Process(delta)
		}
	case "response.output_text.done":
		pre := s.flushResponsesKey("resp:response.output_text.delta:"+itemKey, "response.output_text.delta", obj)
		if text, ok := obj["text"].(string); ok {
			restored, _ := s.rehydrateText(text, false)
			obj["text"] = restored
		}
		return pre
	case "response.refusal.done":
		pre := s.flushResponsesKey("resp:response.refusal.delta:"+itemKey, "response.refusal.delta", obj)
		if refusal, ok := obj["refusal"].(string); ok {
			restored, _ := s.rehydrateText(refusal, false)
			obj["refusal"] = restored
		}
		return pre
	case "response.reasoning_summary_text.done":
		pre := s.flushResponsesKey("resp:response.reasoning_summary_text.delta:"+itemKey, "response.reasoning_summary_text.delta", obj)
		if text, ok := obj["text"].(string); ok {
			restored, _ := s.rehydrateText(text, false)
			obj["text"] = restored
		}
		return pre
	case "response.function_call_arguments.done":
		pre := s.flushResponsesKey("resp:response.function_call_arguments.delta:"+itemKey, "response.function_call_arguments.delta", obj)
		if args, ok := obj["arguments"].(string); ok {
			restored, _ := s.rehydrateText(args, true)
			obj["arguments"] = restored
		}
		return pre
	case "response.completed":
		pre := s.flushRemainingFrames()
		if respObj, ok := obj["response"].(map[string]any); ok {
			s.rehydrateValueStateless(respObj)
		}
		return pre
	}
	return ""
}

func responsesStreamKey(obj map[string]any) string {
	if itemID, ok := obj["item_id"].(string); ok && itemID != "" {
		return itemID
	}
	if idx, ok := obj["output_index"].(float64); ok {
		return strconv.Itoa(int(idx))
	}
	return "0"
}

func (s *SSERehydrator) flushResponsesKey(streamKey, deltaEventType string, refObj map[string]any) string {
	r, ok := s.streams[streamKey]
	if !ok || !r.HasPending() {
		return ""
	}
	tail := r.Flush()
	if tail == "" {
		return ""
	}
	frame := map[string]any{
		"type":  deltaEventType,
		"delta": tail,
	}
	if itemID, ok := refObj["item_id"]; ok {
		frame["item_id"] = itemID
	}
	if outputIdx, ok := refObj["output_index"]; ok {
		frame["output_index"] = outputIdx
	}
	encoded, err := json.Marshal(frame)
	if err != nil {
		return ""
	}
	return "event: " + deltaEventType + "\ndata: " + string(encoded) + "\n\n"
}

func (s *SSERehydrator) transformAnthropicFrame(obj map[string]any) string {
	eventType, _ := obj["type"].(string)
	idx := 0
	if num, ok := obj["index"].(float64); ok {
		idx = int(num)
	}
	idxKey := strconv.Itoa(idx)

	switch eventType {
	case "content_block_delta":
		delta, ok := obj["delta"].(map[string]any)
		if !ok {
			return ""
		}
		deltaType, _ := delta["type"].(string)
		s.anthropicDeltaKind[idxKey] = deltaType
		switch deltaType {
		case "text_delta":
			if text, ok := delta["text"].(string); ok {
				delta["text"] = s.streamFor("anth:" + idxKey + ":text_delta").Process(text)
			}
		case "input_json_delta":
			if partial, ok := delta["partial_json"].(string); ok {
				delta["partial_json"] = s.jsonStreamFor("anth:" + idxKey + ":input_json_delta").Process(partial)
			}
		case "thinking_delta":
			if thinking, ok := delta["thinking"].(string); ok {
				delta["thinking"] = s.streamFor("anth:" + idxKey + ":thinking_delta").Process(thinking)
			}
		}
	case "content_block_stop":
		deltaType := s.anthropicDeltaKind[idxKey]
		if deltaType == "" {
			deltaType = "text_delta"
		}
		return s.flushAnthropicBlock(idx, idxKey, deltaType)
	case "message_stop":
		return s.flushRemainingFrames()
	}
	return ""
}

func (s *SSERehydrator) flushAnthropicBlock(idx int, idxKey, deltaType string) string {
	r, ok := s.streams["anth:"+idxKey+":"+deltaType]
	if !ok || !r.HasPending() {
		return ""
	}
	tail := r.Flush()
	if tail == "" {
		return ""
	}
	field := "text"
	switch deltaType {
	case "input_json_delta":
		field = "partial_json"
	case "thinking_delta":
		field = "thinking"
	}
	frame := map[string]any{
		"type":  "content_block_delta",
		"index": idx,
		"delta": map[string]any{
			"type": deltaType,
			field:  tail,
		},
	}
	encoded, err := json.Marshal(frame)
	if err != nil {
		return ""
	}
	return "event: content_block_delta\ndata: " + string(encoded) + "\n\n"
}

func (s *SSERehydrator) flushRemainingFrames() string {
	keys := make([]string, 0, len(s.streams))
	for k := range s.streams {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	var out strings.Builder
	for _, key := range keys {
		r := s.streams[key]
		if !r.HasPending() {
			continue
		}
		tail := r.Flush()
		if tail == "" {
			continue
		}
		switch {
		case strings.HasPrefix(key, "chat:"):
			parts := strings.Split(key, ":")
			choiceIdx := 0
			if len(parts) >= 2 {
				choiceIdx, _ = strconv.Atoi(parts[1])
			}
			var delta map[string]any
			if len(parts) >= 4 && parts[2] == "tc" {
				tcIdx, _ := strconv.Atoi(parts[3])
				delta = map[string]any{
					"tool_calls": []map[string]any{
						{
							"index": tcIdx,
							"function": map[string]any{
								"arguments": tail,
							},
						},
					},
				}
			} else if len(parts) >= 3 && parts[2] == "fc" {
				delta = map[string]any{
					"function_call": map[string]any{
						"arguments": tail,
					},
				}
			} else {
				field := "content"
				if len(parts) >= 3 && parts[2] != "" {
					field = parts[2]
				}
				delta = map[string]any{field: tail}
			}
			frame := map[string]any{
				"choices": []map[string]any{
					{
						"index": choiceIdx,
						"delta": delta,
					},
				},
			}
			if encoded, err := json.Marshal(frame); err == nil {
				out.WriteString("data: ")
				out.Write(encoded)
				out.WriteString("\n\n")
			}
		case strings.HasPrefix(key, "anth:"):
			parts := strings.Split(key, ":")
			idx := 0
			deltaType := "text_delta"
			if len(parts) >= 2 {
				idx, _ = strconv.Atoi(parts[1])
			}
			if len(parts) >= 3 {
				deltaType = parts[2]
			}
			field := "text"
			if deltaType == "input_json_delta" {
				field = "partial_json"
			} else if deltaType == "thinking_delta" {
				field = "thinking"
			}
			frame := map[string]any{
				"type":  "content_block_delta",
				"index": idx,
				"delta": map[string]any{"type": deltaType, field: tail},
			}
			if encoded, err := json.Marshal(frame); err == nil {
				out.WriteString("event: content_block_delta\ndata: ")
				out.Write(encoded)
				out.WriteString("\n\n")
			}
		case strings.HasPrefix(key, "resp:"):
			parts := strings.Split(key, ":")
			eventType := "response.output_text.delta"
			if len(parts) >= 2 {
				eventType = parts[1]
			}
			frame := map[string]any{
				"type":  eventType,
				"delta": tail,
			}
			if encoded, err := json.Marshal(frame); err == nil {
				out.WriteString("event: ")
				out.WriteString(eventType)
				out.WriteString("\ndata: ")
				out.Write(encoded)
				out.WriteString("\n\n")
			}
		default:
			out.WriteString("data: ")
			out.WriteString(tail)
			out.WriteString("\n\n")
		}
	}
	return out.String()
}

func (s *SSERehydrator) rehydrateValueStateless(v any) {
	if s.vault == nil || !s.vault.HasSession(s.sessionID) {
		return
	}
	switch typed := v.(type) {
	case map[string]any:
		for k, val := range typed {
			if str, ok := val.(string); ok {
				jsonEscape := k == "arguments" || k == "partial_json"
				restored, count := s.rehydrateText(str, jsonEscape)
				if count > 0 {
					typed[k] = restored
					s.streamFor("stateless").rehydratedCount += count
				}
			} else {
				s.rehydrateValueStateless(val)
			}
		}
	case []any:
		for i, item := range typed {
			if str, ok := item.(string); ok {
				restored, count := s.rehydrateText(str, false)
				if count > 0 {
					typed[i] = restored
					s.streamFor("stateless").rehydratedCount += count
				}
			} else {
				s.rehydrateValueStateless(item)
			}
		}
	}
}

// RehydratingSSEReader wraps an upstream HTTP SSE io.ReadCloser and restores
// placeholders frame-by-frame across arbitrary chunk boundaries.
type RehydratingSSEReader struct {
	src        io.ReadCloser
	rehydrator *SSERehydrator
	buf        bytes.Buffer
	eof        bool
	closed     bool
	onClose    func(rehydratedCount int)
}

// NewRehydratingSSEReader creates an io.ReadCloser that re-hydrates an SSE stream.
func NewRehydratingSSEReader(
	src io.ReadCloser,
	vault *Vault,
	sessionID string,
	protocol WireProtocol,
	onClose func(rehydratedCount int),
) *RehydratingSSEReader {
	return &RehydratingSSEReader{
		src:        src,
		rehydrator: NewSSERehydrator(vault, sessionID, protocol),
		onClose:    onClose,
	}
}

// Read implements io.Reader.
func (r *RehydratingSSEReader) Read(p []byte) (int, error) {
	if r.buf.Len() > 0 {
		return r.buf.Read(p)
	}
	if r.eof {
		return 0, io.EOF
	}
	tmp := make([]byte, max(len(p), 2048))
	for r.buf.Len() == 0 {
		n, err := r.src.Read(tmp)
		if n > 0 {
			out := r.rehydrator.ProcessChunk(string(tmp[:n]))
			if out != "" {
				r.buf.WriteString(out)
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				r.eof = true
				if tail := r.rehydrator.Flush(); tail != "" {
					r.buf.WriteString(tail)
				}
				if r.buf.Len() > 0 {
					return r.buf.Read(p)
				}
				return 0, io.EOF
			}
			if r.buf.Len() > 0 {
				return r.buf.Read(p)
			}
			return 0, err
		}
	}
	return r.buf.Read(p)
}

// Close closes the underlying SSE body and invokes onClose once with total restored count.
func (r *RehydratingSSEReader) Close() error {
	if !r.closed {
		r.closed = true
		if r.onClose != nil {
			r.onClose(r.rehydrator.RehydratedCount())
		}
	}
	if r.src != nil {
		return r.src.Close()
	}
	return nil
}
