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
	if r.pending == "" && (r.vault == nil || !r.vault.HasSession(r.sessionID) || strings.IndexByte(chunk, '{') < 0) {
		return chunk
	}
	var out strings.Builder
	r.processInto(chunk, &out)
	return out.String()
}

func (r *StreamRehydrator) processInto(chunk string, out *strings.Builder) {
	if r.vault == nil || !r.vault.HasSession(r.sessionID) {
		if r.pending != "" {
			out.WriteString(r.pending)
			r.pending = ""
		}
		out.WriteString(chunk)
		return
	}
	if r.pending == "" && strings.IndexByte(chunk, '{') < 0 {
		out.WriteString(chunk)
		return
	}

	buf := r.pending + chunk
	r.pending = ""
	out.Grow(len(buf) + 64)

	pos := 0
	for pos < len(buf) {
		rel := strings.IndexByte(buf[pos:], '{')
		if rel < 0 {
			out.WriteString(buf[pos:])
			return
		}
		idx := pos + rel
		out.WriteString(buf[pos:idx])

		// Trailing single '{' may be the first byte of "{{".
		if idx == len(buf)-1 {
			r.pending = strings.Clone(buf[idx:])
			return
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
			r.pending = strings.Clone(buf[idx:])
			return
		case scanInvalid:
			// Emit only the first '{' so inputs like "{{{PERSON_1}}" re-examine idx+1.
			out.WriteByte('{')
			pos = idx + 1
		}
	}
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

type rehydratingReadState struct {
	pending   string
	readBuf   []byte
	eof       bool
	stickyErr error
	closed    bool
}

func (st *rehydratingReadState) drain(p []byte) int {
	n := copy(p, st.pending)
	st.pending = st.pending[n:]
	if len(st.pending) == 0 {
		st.pending = ""
	}
	return n
}

func (st *rehydratingReadState) read(src io.Reader, p []byte, minSize int, process func([]byte) string, flush func() string) (int, error) {
	if len(st.pending) > 0 {
		return st.drain(p), nil
	}
	if st.stickyErr != nil {
		return 0, st.stickyErr
	}
	if st.eof {
		return 0, io.EOF
	}
	size := min(max(len(p), minSize), maxRetainedReaderBufCap)
	if cap(st.readBuf) < size {
		st.readBuf = make([]byte, size)
	}
	tmp := st.readBuf[:size]
	for len(st.pending) == 0 {
		n, err := src.Read(tmp)
		if n > 0 {
			st.pending = process(tmp[:n])
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				st.eof = true
				if tail := flush(); tail != "" {
					st.pending += tail
				}
				if len(st.pending) > 0 {
					return st.drain(p), nil
				}
				return 0, io.EOF
			}
			st.stickyErr = err
			if len(st.pending) > 0 {
				return st.drain(p), nil
			}
			return 0, err
		}
	}
	return st.drain(p), nil
}

func (st *rehydratingReadState) close(src io.Closer, onClose func(int), count int) error {
	if !st.closed {
		st.closed = true
		if onClose != nil {
			onClose(count)
		}
	}
	if src != nil {
		return src.Close()
	}
	return nil
}

// RehydratingReader wraps a plain-text io.ReadCloser and restores placeholders
// seamlessly across arbitrarily split Read chunks.
type RehydratingReader struct {
	src        io.ReadCloser
	rehydrator *StreamRehydrator
	state      rehydratingReadState
	onClose    func(rehydratedCount int)
}

// NewRehydratingReader wraps src in a chunk-boundary-safe plain-text re-hydrator.
func NewRehydratingReader(src io.ReadCloser, vault *Vault, sessionID string, onClose func(rehydratedCount int)) *RehydratingReader {
	return &RehydratingReader{src: src, rehydrator: NewStreamRehydrator(vault, sessionID), onClose: onClose}
}

// Read implements io.Reader.
func (r *RehydratingReader) Read(p []byte) (int, error) {
	return r.state.read(r.src, p, 1024, func(b []byte) string { return r.rehydrator.Process(string(b)) }, r.rehydrator.Flush)
}

// Close closes the underlying reader and fires the optional completion callback once.
func (r *RehydratingReader) Close() error {
	return r.state.close(r.src, r.onClose, r.rehydrator.RehydratedCount())
}

const (
	defaultMaxSSELineBytes          = 256 * 1024
	defaultMaxSSEPendingEventBytes  = 64 * 1024
	maxRetainedSSEScratchCap        = 8 * 1024
	maxRetainedReaderBufCap         = 32 * 1024
	defaultMaxSSETrackedStreams     = 256
	sseTrackedStreamsEvictThreshold = defaultMaxSSETrackedStreams - 32
)

func resetSSEScratch(buf []byte) []byte {
	if cap(buf) > maxRetainedSSEScratchCap {
		return nil
	}
	return buf[:0]
}

// growSSEScratch doubles capacity (2x geometric growth) rather than relying on
// Go append's ~1.25x growth above 256 B, keeping multi-chunk line and event
// buffering near 2x total allocation instead of ~5x.
func growSSEScratch(dst []byte, extra int) []byte {
	need := len(dst) + extra
	if need <= cap(dst) {
		return dst
	}
	grown := make([]byte, len(dst), max(cap(dst)*2, need, 256))
	copy(grown, dst)
	return grown
}

// SSERehydrator transforms Server-Sent Event lines for OpenAI Chat Completions,
// OpenAI Responses, and Anthropic Messages streams so placeholders split across
// consecutive SSE JSON delta frames (e.g. "{{COMP" then "ANY_1}}") are cleanly
// restored while preserving valid JSON escaping on every emitted frame.
type SSERehydrator struct {
	vault                *Vault
	sessionID            string
	protocol             WireProtocol
	streams              map[string]*StreamRehydrator
	rehydratedCount      int
	streamsIdleExhausted bool
	lineBuf              []byte
	maxLineBytes         int
	oversizedLine        bool
	pendingEventLines    []byte
	// Track Anthropic content block delta types so flush emits a matching delta type.
	anthropicDeltaKind map[string]string
}

// NewSSERehydrator constructs an incremental SSE frame processor.
func NewSSERehydrator(vault *Vault, sessionID string, protocol WireProtocol) *SSERehydrator {
	return &SSERehydrator{
		vault: vault, sessionID: sessionID, protocol: protocol,
		streams: make(map[string]*StreamRehydrator), maxLineBytes: defaultMaxSSELineBytes, anthropicDeltaKind: make(map[string]string),
	}
}

// RehydratedCount returns the total number of restored placeholder occurrences
// across every text/tool-argument delta stream in the SSE response.
func (s *SSERehydrator) RehydratedCount() int {
	total := s.rehydratedCount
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

func (s *SSERehydrator) flushPendingEventLines(out *strings.Builder) {
	if len(s.pendingEventLines) > 0 {
		out.Write(s.pendingEventLines)
		s.pendingEventLines = resetSSEScratch(s.pendingEventLines)
	}
}

func (s *SSERehydrator) flushOversizedPrefix(out *strings.Builder) *StreamRehydrator {
	s.flushPendingEventLines(out)
	r := s.rawStream()
	if len(s.lineBuf) > 0 {
		r.processInto(string(s.lineBuf), out)
		s.lineBuf = resetSSEScratch(s.lineBuf)
	}
	return r
}

// processChunkBytes avoids allocating a temporary string when a raw reader
// chunk contains no newline and fits within the line buffer.
func (s *SSERehydrator) processChunkBytes(chunk []byte) string {
	if len(chunk) == 0 {
		return ""
	}
	if !s.oversizedLine && bytes.IndexByte(chunk, '\n') < 0 && len(s.lineBuf)+len(chunk) <= s.lineLimit() {
		s.lineBuf = append(growSSEScratch(s.lineBuf, len(chunk)), chunk...)
		return ""
	}
	return s.ProcessChunk(string(chunk))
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
		nl := strings.IndexByte(remaining, '\n')
		if s.oversizedLine {
			r := s.rawStream()
			if nl < 0 {
				r.processInto(remaining, &out)
				return out.String()
			}
			r.processInto(remaining[:nl+1], &out)
			out.WriteString(r.Flush())
			s.oversizedLine = false
			remaining = remaining[nl+1:]
			continue
		}
		if nl < 0 {
			if len(s.lineBuf)+len(remaining) > limit {
				r := s.flushOversizedPrefix(&out)
				r.processInto(remaining, &out)
				s.oversizedLine = true
				return out.String()
			}
			s.lineBuf = append(growSSEScratch(s.lineBuf, len(remaining)), remaining...)
			break
		}
		if len(s.lineBuf)+nl+1 > limit {
			r := s.flushOversizedPrefix(&out)
			r.processInto(remaining[:nl+1], &out)
			out.WriteString(r.Flush())
			remaining = remaining[nl+1:]
			continue
		}
		rawLine := remaining[:nl+1]
		if len(s.lineBuf) > 0 {
			s.lineBuf = append(growSSEScratch(s.lineBuf, nl+1), rawLine...)
			rawLine = string(s.lineBuf)
			s.lineBuf = resetSSEScratch(s.lineBuf)
		}
		s.processLine(rawLine, &out)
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
	if len(s.lineBuf) > 0 {
		line := string(s.lineBuf)
		s.lineBuf = resetSSEScratch(s.lineBuf)
		s.processLine(line, &out)
	}
	out.WriteString(s.flushRemainingFrames())
	s.flushPendingEventLines(&out)
	return out.String()
}

func (s *SSERehydrator) rawStream() *StreamRehydrator {
	r, ok := s.streams["raw"]
	if !ok {
		r = NewStreamRehydrator(s.vault, s.sessionID)
		s.streams["raw"] = r
	}
	return r
}

func (s *SSERehydrator) deleteStream(key string) {
	r, ok := s.streams[key]
	if !ok {
		return
	}
	s.rehydratedCount += r.RehydratedCount()
	delete(s.streams, key)
	s.streamsIdleExhausted = false
	if rest, ok := strings.CutPrefix(key, "anth:"); ok {
		if idxKey, deltaType, ok := strings.Cut(rest, ":"); ok && s.anthropicDeltaKind[idxKey] == deltaType {
			delete(s.anthropicDeltaKind, idxKey)
		}
	}
}

func (s *SSERehydrator) evictIdleStreams() {
	for k, r := range s.streams {
		if k != "raw" && !r.HasPending() {
			s.deleteStream(k)
		}
	}
	s.streamsIdleExhausted = len(s.streams) >= sseTrackedStreamsEvictThreshold
}

func (s *SSERehydrator) processStreamText(key, text string, jsonEscape, flushNow bool) (string, bool) {
	r, ok := s.streams[key]
	if !ok {
		if len(s.streams) >= defaultMaxSSETrackedStreams {
			if !s.streamsIdleExhausted {
				s.evictIdleStreams()
			}
			if len(s.streams) >= defaultMaxSSETrackedStreams {
				restored, count := s.rehydrateText(text, jsonEscape)
				s.rehydratedCount += count
				return restored, false
			}
		}
		if jsonEscape {
			r = newJSONStringStreamRehydrator(s.vault, s.sessionID)
		} else {
			r = NewStreamRehydrator(s.vault, s.sessionID)
		}
		s.streams[key] = r
	}
	wasPending := r.HasPending()
	out := r.Process(text)
	if flushNow {
		out += r.Flush()
		s.deleteStream(key)
	} else if wasPending && !r.HasPending() {
		s.streamsIdleExhausted = false
	}
	return out, true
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

func (s *SSERehydrator) writeRawWithPending(out *strings.Builder, rawLine string) {
	out.Grow(len(s.pendingEventLines) + len(rawLine))
	s.flushPendingEventLines(out)
	out.WriteString(rawLine)
}

func (s *SSERehydrator) processLine(rawLine string, out *strings.Builder) {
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
		if len(rawLine) > defaultMaxSSEPendingEventBytes {
			s.writeRawWithPending(out, rawLine)
			return
		}
		if len(s.pendingEventLines)+len(rawLine) > defaultMaxSSEPendingEventBytes {
			s.flushPendingEventLines(out)
		}
		s.pendingEventLines = append(growSSEScratch(s.pendingEventLines, len(rawLine)), rawLine...)
		return
	}
	if !strings.HasPrefix(line, "data:") {
		s.writeRawWithPending(out, rawLine)
		return
	}
	prefix := "data:"
	payload := strings.TrimPrefix(line, "data:")
	if strings.HasPrefix(payload, " ") {
		prefix = "data: "
		payload = payload[1:]
	}
	trimmed := strings.TrimSpace(payload)
	if trimmed == "" {
		s.writeRawWithPending(out, rawLine)
		return
	}
	if trimmed == "[DONE]" {
		flushed := s.flushRemainingFrames()
		out.Grow(len(flushed) + len(s.pendingEventLines) + len(prefix) + len("[DONE]") + len(ending))
		out.WriteString(flushed)
		s.flushPendingEventLines(out)
		out.WriteString(prefix)
		out.WriteString("[DONE]")
		out.WriteString(ending)
		return
	}

	var obj map[string]any
	if (trimmed[0] != '{' && trimmed != "null") || json.Unmarshal([]byte(trimmed), &obj) != nil {
		// Non-JSON data line: run plain stream rehydrator so nothing breaks.
		out.Grow(len(s.pendingEventLines) + len(prefix) + len(payload) + len(ending) + 64)
		s.flushPendingEventLines(out)
		out.WriteString(prefix)
		s.rawStream().processInto(payload, out)
		out.WriteString(ending)
		return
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
		s.writeRawWithPending(out, rawLine)
		return
	}
	out.Grow(len(preFrames) + len(s.pendingEventLines) + len(prefix) + len(encoded) + len(ending))
	out.WriteString(preFrames)
	s.flushPendingEventLines(out)
	out.WriteString(prefix)
	out.Write(encoded)
	out.WriteString(ending)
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

func (s *SSERehydrator) flushAndDeleteStream(key string) string {
	r, exists := s.streams[key]
	if !exists {
		return ""
	}
	tail := r.Flush()
	s.deleteStream(key)
	return tail
}

func (s *SSERehydrator) transformOpenAIChatFrame(obj map[string]any) {
	choices, ok := obj["choices"].([]any)
	if !ok {
		return
	}
	textFields := [4]string{"content", "reasoning_content", "reasoning", "refusal"}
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

		if delta, ok := ch["delta"].(map[string]any); ok {
			for _, field := range textFields {
				key := "chat:" + idxKey + ":" + field
				if text, ok := delta[field].(string); ok {
					delta[field], _ = s.processStreamText(key, text, false, finished)
				} else if finished {
					if tail := s.flushAndDeleteStream(key); tail != "" {
						delta[field] = tail
					}
				}
			}
			if fc, ok := delta["function_call"].(map[string]any); ok {
				if args, ok := fc["arguments"].(string); ok {
					fc["arguments"], _ = s.processStreamText("chat:"+idxKey+":fc", args, true, finished)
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
							fn["arguments"], _ = s.processStreamText("chat:"+idxKey+":tc:"+strconv.Itoa(tcIdx), args, true, finished)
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
			for _, field := range textFields {
				if tail := s.flushAndDeleteStream("chat:" + idxKey + ":" + field); tail != "" {
					flushedDelta[field] = tail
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
	if tail := s.flushAndDeleteStream("chat:" + idxKey + ":fc"); tail != "" {
		fc, ok := delta["function_call"].(map[string]any)
		if !ok {
			fc = map[string]any{}
			delta["function_call"] = fc
		}
		prev, _ := fc["arguments"].(string)
		fc["arguments"] = prev + tail
	}
	prefix := "chat:" + idxKey + ":tc:"
	var tcKeys []string
	for k := range s.streams {
		if strings.HasPrefix(k, prefix) {
			tcKeys = append(tcKeys, k)
		}
	}
	if len(tcKeys) == 0 {
		return
	}
	sort.Strings(tcKeys)
	existing, _ := delta["tool_calls"].([]any)
	for _, k := range tcKeys {
		tail := s.flushAndDeleteStream(k)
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
			existing = append(existing, map[string]any{"index": tcIdx, "function": map[string]any{"arguments": tail}})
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
			obj["delta"], _ = s.processStreamText("resp:"+eventType+":"+itemKey, delta, false, false)
		}
	case "response.function_call_arguments.delta":
		if delta, ok := obj["delta"].(string); ok {
			obj["delta"], _ = s.processStreamText("resp:"+eventType+":"+itemKey, delta, true, false)
		}
	case "response.output_text.done":
		return s.flushResponsesDone("response.output_text.delta", itemKey, "text", false, obj)
	case "response.refusal.done":
		return s.flushResponsesDone("response.refusal.delta", itemKey, "refusal", false, obj)
	case "response.reasoning_summary_text.done":
		return s.flushResponsesDone("response.reasoning_summary_text.delta", itemKey, "text", false, obj)
	case "response.function_call_arguments.done":
		return s.flushResponsesDone("response.function_call_arguments.delta", itemKey, "arguments", true, obj)
	case "response.completed":
		pre := s.flushRemainingFrames()
		if respObj, ok := obj["response"].(map[string]any); ok {
			s.rehydrateValueStateless(respObj)
		}
		return pre
	}
	return ""
}

func (s *SSERehydrator) flushResponsesDone(deltaEventType, itemKey, field string, jsonEscape bool, obj map[string]any) string {
	var pre strings.Builder
	if tail := s.flushAndDeleteStream("resp:" + deltaEventType + ":" + itemKey); tail != "" {
		frame := map[string]any{"type": deltaEventType, "delta": tail}
		if itemID, ok := obj["item_id"]; ok {
			frame["item_id"] = itemID
		}
		if outputIdx, ok := obj["output_index"]; ok {
			frame["output_index"] = outputIdx
		}
		writeSSEJSONEvent(&pre, deltaEventType, frame)
	}
	if text, ok := obj[field].(string); ok {
		obj[field], _ = s.rehydrateText(text, jsonEscape)
	}
	return pre.String()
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
		field := ""
		jsonEscape := false
		switch deltaType {
		case "text_delta":
			field = "text"
		case "input_json_delta":
			field, jsonEscape = "partial_json", true
		case "thinking_delta":
			field = "thinking"
		}
		if field != "" {
			if text, ok := delta[field].(string); ok {
				out, tracked := s.processStreamText("anth:"+idxKey+":"+deltaType, text, jsonEscape, false)
				delta[field] = out
				if tracked {
					s.anthropicDeltaKind[idxKey] = deltaType
				}
			}
		}
	case "content_block_stop":
		deltaType := s.anthropicDeltaKind[idxKey]
		delete(s.anthropicDeltaKind, idxKey)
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
	tail := s.flushAndDeleteStream("anth:" + idxKey + ":" + deltaType)
	if tail == "" {
		return ""
	}
	var out strings.Builder
	writeSSEJSONEvent(&out, "content_block_delta", anthropicDeltaFrame(idx, deltaType, tail))
	return out.String()
}

func anthropicDeltaFrame(idx int, deltaType, tail string) map[string]any {
	field := "text"
	if deltaType == "input_json_delta" {
		field = "partial_json"
	} else if deltaType == "thinking_delta" {
		field = "thinking"
	}
	return map[string]any{"type": "content_block_delta", "index": idx, "delta": map[string]any{"type": deltaType, field: tail}}
}

func writeSSEJSONEvent(out *strings.Builder, eventType string, frame any) {
	encoded, err := json.Marshal(frame)
	if err != nil {
		return
	}
	if eventType != "" {
		out.WriteString("event: ")
		out.WriteString(eventType)
		out.WriteByte('\n')
	}
	out.WriteString("data: ")
	out.Write(encoded)
	out.WriteString("\n\n")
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
		tail := ""
		if r.HasPending() {
			tail = r.Flush()
		}
		if key != "raw" {
			s.deleteStream(key)
		}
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
				delta = map[string]any{"tool_calls": []map[string]any{{"index": tcIdx, "function": map[string]any{"arguments": tail}}}}
			} else if len(parts) >= 3 && parts[2] == "fc" {
				delta = map[string]any{"function_call": map[string]any{"arguments": tail}}
			} else {
				field := "content"
				if len(parts) >= 3 && parts[2] != "" {
					field = parts[2]
				}
				delta = map[string]any{field: tail}
			}
			writeSSEJSONEvent(&out, "", map[string]any{"choices": []map[string]any{{"index": choiceIdx, "delta": delta}}})
		case strings.HasPrefix(key, "anth:"):
			parts := strings.Split(key, ":")
			idx, deltaType := 0, "text_delta"
			if len(parts) >= 2 {
				idx, _ = strconv.Atoi(parts[1])
			}
			if len(parts) >= 3 {
				deltaType = parts[2]
			}
			writeSSEJSONEvent(&out, "content_block_delta", anthropicDeltaFrame(idx, deltaType, tail))
		case strings.HasPrefix(key, "resp:"):
			parts := strings.Split(key, ":")
			eventType := "response.output_text.delta"
			if len(parts) >= 2 {
				eventType = parts[1]
			}
			writeSSEJSONEvent(&out, eventType, map[string]any{"type": eventType, "delta": tail})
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
				if restored, count := s.rehydrateText(str, k == "arguments" || k == "partial_json"); count > 0 {
					typed[k] = restored
					s.rehydratedCount += count
				}
			} else {
				s.rehydrateValueStateless(val)
			}
		}
	case []any:
		for i, item := range typed {
			if str, ok := item.(string); ok {
				if restored, count := s.rehydrateText(str, false); count > 0 {
					typed[i] = restored
					s.rehydratedCount += count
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
	state      rehydratingReadState
	onClose    func(rehydratedCount int)
}

// NewRehydratingSSEReader creates an io.ReadCloser that re-hydrates an SSE stream.
func NewRehydratingSSEReader(src io.ReadCloser, vault *Vault, sessionID string, protocol WireProtocol, onClose func(rehydratedCount int)) *RehydratingSSEReader {
	return &RehydratingSSEReader{src: src, rehydrator: NewSSERehydrator(vault, sessionID, protocol), onClose: onClose}
}

// Read implements io.Reader.
func (r *RehydratingSSEReader) Read(p []byte) (int, error) {
	return r.state.read(r.src, p, 2048, r.rehydrator.processChunkBytes, r.rehydrator.Flush)
}

// Close closes the underlying SSE body and invokes onClose once with total restored count.
func (r *RehydratingSSEReader) Close() error {
	return r.state.close(r.src, r.onClose, r.rehydrator.RehydratedCount())
}
