package privacy

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
)

func buildSyntheticResponse(req *http.Request, status int, body []byte, headers map[string]string) *http.Response {
	hdr := make(http.Header, len(headers))
	for k, v := range headers {
		hdr.Set(k, v)
	}
	return &http.Response{
		StatusCode:    status,
		Status:        fmt.Sprintf("%d %s", status, http.StatusText(status)),
		Header:        hdr,
		Body:          io.NopCloser(bytes.NewReader(body)),
		ContentLength: int64(len(body)),
		Request:       req,
	}
}

type multiReadCloser struct {
	io.Reader
	closer io.Closer
}

func (m *multiReadCloser) Close() error {
	if m.closer != nil {
		return m.closer.Close()
	}
	return nil
}

type airlockResponseWriter struct {
	dst              http.ResponseWriter
	core             *airlockCore
	inspected        *inspectedRequest
	proto            WireProtocol
	header           http.Header
	status           int
	wroteHeader      bool
	isSSE            bool
	streamingRaw     bool
	needsRehydration bool
	captureTokens    bool
	writeFailed      bool
	sse              *SSERehydrator
	tokenObserver    *opaqueTokenSSEObserver
	jsonBuf          bytes.Buffer
	bytesReceived    int64
	flusher          http.Flusher
}

func (w *airlockResponseWriter) Header() http.Header {
	return w.header
}

func (w *airlockResponseWriter) maxBufferBytes() int64 {
	if w.core != nil && w.core.maxPayloadBytes > 0 {
		return w.core.maxPayloadBytes
	}
	return defaultMaxPayloadBytes
}

func (w *airlockResponseWriter) setAirlockHeaders(dst http.Header) {
	if w.inspected == nil {
		return
	}
	dst.Set(HeaderAirlockAction, string(w.inspected.action))
	dst.Set(HeaderSessionID, w.inspected.sessionID)
	dst.Set(HeaderAirlockMaskedCount, strconv.Itoa(w.inspected.maskedCount))
}

func (w *airlockResponseWriter) spillRawToDest() error {
	w.streamingRaw = true
	copyHeaders(w.dst.Header(), w.header)
	w.setAirlockHeaders(w.dst.Header())
	w.dst.WriteHeader(w.status)
	if f, ok := w.dst.(http.Flusher); ok {
		w.flusher = f
	}
	if w.jsonBuf.Len() > 0 {
		buffered := w.jsonBuf.Bytes()
		if _, err := w.dst.Write(buffered); err != nil {
			w.jsonBuf.Reset()
			return err
		}
		w.jsonBuf.Reset()
	}
	return nil
}

func (w *airlockResponseWriter) WriteHeader(code int) {
	if w.wroteHeader {
		return
	}
	w.wroteHeader = true
	w.status = code
	ct := strings.ToLower(w.header.Get("Content-Type"))
	if strings.Contains(ct, "text/event-stream") {
		w.isSSE = true
		if w.needsRehydration {
			w.sse = NewSSERehydrator(w.core.vault, w.inspected.sessionID, w.proto)
		}
		if w.captureTokens && code >= http.StatusOK && code < http.StatusMultipleChoices {
			w.tokenObserver = newOpaqueTokenSSEObserver(w.core.vault, w.inspected.sessionID, w.proto)
		}
		copyHeaders(w.dst.Header(), w.header)
		w.dst.Header().Del("Content-Length")
		w.setAirlockHeaders(w.dst.Header())
		w.dst.WriteHeader(code)
		if f, ok := w.dst.(http.Flusher); ok {
			w.flusher = f
		}
		return
	}
	if !strings.Contains(ct, "application/json") && !isJSONContentType(ct) {
		w.streamingRaw = true
		copyHeaders(w.dst.Header(), w.header)
		w.setAirlockHeaders(w.dst.Header())
		w.dst.WriteHeader(code)
		if f, ok := w.dst.(http.Flusher); ok {
			w.flusher = f
		}
	}
}

func (w *airlockResponseWriter) Write(p []byte) (int, error) {
	if !w.wroteHeader {
		if w.header.Get("Content-Type") == "" {
			w.header.Set("Content-Type", http.DetectContentType(p))
		}
		w.WriteHeader(http.StatusOK)
	}
	w.bytesReceived += int64(len(p))
	if w.isSSE {
		if w.tokenObserver != nil {
			w.tokenObserver.Write(p)
		}
		if w.sse != nil {
			out := w.sse.ProcessChunk(string(p))
			if out != "" {
				if _, err := io.WriteString(w.dst, out); err != nil {
					w.writeFailed = true
					return 0, err
				}
			}
			return len(p), nil
		}
		n, err := w.dst.Write(p)
		if err != nil {
			w.writeFailed = true
		}
		return n, err
	}
	if w.streamingRaw {
		return w.dst.Write(p)
	}
	if int64(w.jsonBuf.Len())+int64(len(p)) > w.maxBufferBytes() {
		if err := w.spillRawToDest(); err != nil {
			return 0, err
		}
		return w.dst.Write(p)
	}
	return w.jsonBuf.Write(p)
}

func (w *airlockResponseWriter) Flush() {
	if (w.isSSE || w.streamingRaw) && w.flusher != nil {
		w.flusher.Flush()
	}
}

func (w *airlockResponseWriter) finish() {
	if w.isSSE {
		if w.tokenObserver != nil {
			w.tokenObserver.Finish(!w.writeFailed)
		}
		rehydratedCount := 0
		if w.sse != nil {
			if tail := w.sse.Flush(); tail != "" {
				_, _ = io.WriteString(w.dst, tail)
			}
			rehydratedCount = w.sse.RehydratedCount()
		}
		if w.flusher != nil {
			w.flusher.Flush()
		}
		w.core.emitAudit(w.inspected, rehydratedCount, w.bytesReceived)
		return
	}
	if w.streamingRaw {
		if w.flusher != nil {
			w.flusher.Flush()
		}
		w.core.emitAudit(w.inspected, 0, w.bytesReceived)
		return
	}
	raw := w.jsonBuf.Bytes()
	rehydratedCount := 0
	ct := strings.ToLower(w.header.Get("Content-Type"))
	if strings.Contains(ct, "application/json") || isJSONContentType(ct) {
		if w.captureTokens && w.status >= http.StatusOK && w.status < http.StatusMultipleChoices {
			w.core.captureOpaqueTokensFromJSON(w.inspected.sessionID, w.proto, raw)
		}
		if w.needsRehydration {
			raw, rehydratedCount = w.core.rehydrateJSONBody(w.inspected.sessionID, w.proto, raw)
		}
	}
	copyHeaders(w.dst.Header(), w.header)
	w.setAirlockHeaders(w.dst.Header())
	w.dst.Header().Set("Content-Length", strconv.Itoa(len(raw)))
	w.dst.WriteHeader(w.status)
	_, _ = w.dst.Write(raw)
	w.core.emitAudit(w.inspected, rehydratedCount, w.bytesReceived)
}

func copyHeaders(dst, src http.Header) {
	for k, vals := range src {
		dst[k] = append([]string(nil), vals...)
	}
}

type textSlot struct {
	get              func() string
	set              func(string) // nil for decoded views that cannot update their parent
	jsonStringEscape bool
	structuredOnly   bool
	mask             *bytePresenceMask3668
}

// collectResponseSlots extracts mutable text references inside non-streaming JSON
// responses from OpenAI Chat, OpenAI Responses, and Anthropic Messages endpoints.
func collectResponseSlots(doc map[string]any, proto WireProtocol) []textSlot {
	var slots []textSlot
	addMapKey := func(m map[string]any, key string, jsonEscape bool) {
		if _, ok := m[key].(string); ok {
			slots = append(slots, textSlot{
				get:              func() string { return m[key].(string) },
				set:              func(v string) { m[key] = v },
				jsonStringEscape: jsonEscape,
			})
		}
	}

	if metaVal, hasMeta := doc["metadata"]; hasMeta {
		if _, ok := metaVal.(string); ok {
			addMapKey(doc, "metadata", false)
		} else {
			collectAllStrings(metaVal, &slots)
		}
	}

	switch proto {
	case ProtocolOpenAIChat:
		if choices, ok := doc["choices"].([]any); ok {
			for _, chAny := range choices {
				ch, ok := chAny.(map[string]any)
				if !ok {
					continue
				}
				if msg, ok := ch["message"].(map[string]any); ok {
					addMapKey(msg, "content", false)
					addMapKey(msg, "reasoning_content", false)
					addMapKey(msg, "reasoning", false)
					addMapKey(msg, "refusal", false)
					if fc, ok := msg["function_call"].(map[string]any); ok {
						addMapKey(fc, "arguments", true)
					}
					if tcs, ok := msg["tool_calls"].([]any); ok {
						for _, tcAny := range tcs {
							if tc, ok := tcAny.(map[string]any); ok {
								if fn, ok := tc["function"].(map[string]any); ok {
									addMapKey(fn, "arguments", true)
								}
							}
						}
					}
				}
			}
		}
	case ProtocolOpenAIResponses:
		addMapKey(doc, "output_text", false)
		if outputs, ok := doc["output"].([]any); ok {
			for _, itemAny := range outputs {
				item, ok := itemAny.(map[string]any)
				if !ok {
					continue
				}
				addMapKey(item, "arguments", true)
				addMapKey(item, "text", false)
				addMapKey(item, "refusal", false)
				if content, ok := item["content"].([]any); ok {
					for _, partAny := range content {
						if part, ok := partAny.(map[string]any); ok {
							addMapKey(part, "text", false)
							addMapKey(part, "refusal", false)
						}
					}
				}
				if summary, ok := item["summary"].([]any); ok {
					for _, partAny := range summary {
						if part, ok := partAny.(map[string]any); ok {
							addMapKey(part, "text", false)
						}
					}
				}
			}
		}
	case ProtocolAnthropicMessages:
		if content, ok := doc["content"].([]any); ok {
			for _, blockAny := range content {
				block, ok := blockAny.(map[string]any)
				if !ok {
					continue
				}
				addMapKey(block, "text", false)
				addMapKey(block, "thinking", false)
				if inputObj, ok := block["input"].(map[string]any); ok {
					collectAllStrings(inputObj, &slots)
				}
			}
		}
	}
	return slots
}

func collectAllStrings(v any, slots *[]textSlot) {
	switch typed := v.(type) {
	case map[string]any:
		keys := make([]string, 0, len(typed))
		for k := range typed {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, origKey := range keys {
			currentKey := origKey
			val := typed[origKey]
			if _, ok := val.(string); ok {
				*slots = append(*slots, textSlot{
					get: func() string {
						s, _ := typed[currentKey].(string)
						return s
					},
					set: func(nv string) {
						typed[currentKey] = nv
					},
				})
			} else {
				collectAllStrings(val, slots)
			}
			*slots = append(*slots, textSlot{
				get: func() string { return currentKey },
				set: func(nv string) {
					if nv == currentKey {
						return
					}
					entryVal := typed[currentKey]
					delete(typed, currentKey)
					targetKey := nv
					if _, exists := typed[targetKey]; exists {
						for suffix := 2; ; suffix++ {
							candidate := fmt.Sprintf("%s_%d", nv, suffix)
							if _, taken := typed[candidate]; !taken {
								targetKey = candidate
								break
							}
						}
					}
					typed[targetKey] = entryVal
					currentKey = targetKey
				},
			})
		}
	case []any:
		for i, item := range typed {
			idx := i
			if _, ok := item.(string); ok {
				*slots = append(*slots, textSlot{
					get: func() string { return typed[idx].(string) },
					set: func(nv string) { typed[idx] = nv },
				})
			} else {
				collectAllStrings(item, slots)
			}
		}
	}
}
