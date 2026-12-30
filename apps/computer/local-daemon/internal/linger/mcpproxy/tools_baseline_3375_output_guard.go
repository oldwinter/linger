package mcpproxy

import (
	"bufio"
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

func (p *proxy) handleGuardedToolsCallResponse(
	writer http.ResponseWriter,
	response *http.Response,
	responseMedia string,
	observed *catalogWriter,
) {
	if hasUnexpectedContentEncoding(response.Header) {
		decoded, ok := decodeBoundedCompressedBody(response.Header, response.Body, proxyToolOutputBufferCapBytes)
		if !ok {
			writer.WriteHeader(http.StatusBadGateway)
			return
		}
		var out []byte
		if responseMedia == "text/event-stream" || (responseMedia != "application/json" && looksLikeSSE(decoded)) {
			out, _ = p.guard.maskSSEBytes(p.descriptor.Name, decoded)
		} else {
			out, _ = p.guard.maskPayloadOrRaw(p.descriptor.Name, decoded)
		}
		copyHeaders(writer.Header(), response.Header)
		writer.Header().Del("Content-Encoding")
		writer.Header().Del("Content-Length")
		writer.WriteHeader(response.StatusCode)
		if _, err := writer.Write(out); err != nil && observed != nil {
			observed.interrupted = true
		}
		return
	}

	if responseMedia == "text/event-stream" {
		copyHeaders(writer.Header(), response.Header)
		writer.Header().Del("Content-Length")
		writer.WriteHeader(response.StatusCode)
		if err := http.NewResponseController(writer).Flush(); err != nil {
			if observed != nil {
				observed.interrupted = true
			}
			return
		}
		if interrupted := p.guard.streamGuardedSSE(p.descriptor.Name, writer, response.Body); interrupted && observed != nil {
			observed.interrupted = true
		}
		return
	}

	rawResp, readErr := io.ReadAll(io.LimitReader(response.Body, proxyToolOutputBufferCapBytes+1))
	if readErr != nil || len(rawResp) > proxyToolOutputBufferCapBytes {
		writer.WriteHeader(http.StatusBadGateway)
		return
	}

	var out []byte
	var changed bool
	if responseMedia != "application/json" && looksLikeSSE(rawResp) {
		out, changed = p.guard.maskSSEBytes(p.descriptor.Name, rawResp)
	} else {
		out, changed = p.guard.maskPayloadOrRaw(p.descriptor.Name, rawResp)
	}
	copyHeaders(writer.Header(), response.Header)
	if changed {
		writer.Header().Del("Content-Length")
	}
	writer.WriteHeader(response.StatusCode)
	if _, err := writer.Write(out); err != nil && observed != nil {
		observed.interrupted = true
	}
}

func decodeBoundedCompressedBody(headers http.Header, body io.Reader, capBytes int) ([]byte, bool) {
	encodings := parseContentEncodings(headers)
	if len(encodings) != 1 {
		return nil, false
	}
	switch encodings[0] {
	case "gzip", "x-gzip":
		gz, err := gzip.NewReader(body)
		if err != nil {
			return nil, false
		}
		defer gz.Close()
		out, err := io.ReadAll(io.LimitReader(gz, int64(capBytes)+1))
		if err != nil || len(out) > capBytes {
			return nil, false
		}
		return out, true
	case "deflate":
		// Read bounded compressed bytes first so raw deflate fallback can retry
		// if the upstream omitted the RFC 1950 zlib header.
		compressed, err := io.ReadAll(io.LimitReader(body, int64(capBytes)+1))
		if err != nil || len(compressed) > capBytes {
			return nil, false
		}
		zr, zErr := zlib.NewReader(bytes.NewReader(compressed))
		if zErr == nil {
			defer zr.Close()
			out, rErr := io.ReadAll(io.LimitReader(zr, int64(capBytes)+1))
			if rErr == nil && len(out) <= capBytes {
				return out, true
			}
		}
		fr := flate.NewReader(bytes.NewReader(compressed))
		defer fr.Close()
		out, rErr := io.ReadAll(io.LimitReader(fr, int64(capBytes)+1))
		if rErr != nil || len(out) > capBytes {
			return nil, false
		}
		return out, true
	default:
		return nil, false
	}
}

func parseContentEncodings(headers http.Header) []string {
	var out []string
	for _, headerVal := range headers.Values("Content-Encoding") {
		for _, token := range strings.Split(headerVal, ",") {
			cleaned := strings.ToLower(strings.TrimSpace(token))
			if cleaned != "" && cleaned != "identity" {
				out = append(out, cleaned)
			}
		}
	}
	return out
}

func (g *proxyOutputGuard) maskPayloadOrRaw(serverName string, body []byte) ([]byte, bool) {
	masked, changed := g.maskRPCResponse(serverName, body)
	if changed {
		return masked, true
	}
	if len(body) > g.currentLimit() && !isJSONRPCBinaryMediaResult(body) {
		return g.maskRawTextResponse(serverName, body)
	}
	return body, false
}

// isJSONRPCBinaryMediaResult reports whether body is a valid JSON-RPC 2.0
// response whose content items carry non-text binary media (image/audio) so
// benign image/audio tool outputs are preserved without raw-text truncation.
func isJSONRPCBinaryMediaResult(body []byte) bool {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return false
	}
	var env map[string]any
	if json.Unmarshal(trimmed, &env) != nil {
		return false
	}
	if version, _ := env["jsonrpc"].(string); version != "2.0" {
		return false
	}
	resultObj, ok := env["result"].(map[string]any)
	if !ok || resultObj == nil {
		return false
	}
	items, ok := resultObj["content"].([]any)
	if !ok || len(items) == 0 {
		return false
	}
	hasMedia := false
	for _, rawItem := range items {
		item, ok := rawItem.(map[string]any)
		if !ok {
			continue
		}
		kind, _ := item["type"].(string)
		if kind == "image" || kind == "audio" {
			hasMedia = true
		}
	}
	return hasMedia
}

func looksLikeSSE(body []byte) bool {
	text := strings.TrimPrefix(string(body), "\xef\xbb\xbf")
	text = strings.TrimLeft(text, " \t\r\n")
	for _, prefix := range []string{"data:", "event:", "id:", "retry:", ":"} {
		if strings.HasPrefix(text, prefix) {
			return true
		}
	}
	return false
}

func (g *proxyOutputGuard) maskSSEBytes(serverName string, body []byte) ([]byte, bool) {
	var buf bytes.Buffer
	changed, _ := g.writeGuardedSSE(serverName, &buf, nil, bytes.NewReader(body))
	return buf.Bytes(), changed
}

func (g *proxyOutputGuard) streamGuardedSSE(serverName string, dst http.ResponseWriter, src io.Reader) bool {
	ctrl := http.NewResponseController(dst)
	_, interrupted := g.writeGuardedSSE(serverName, dst, func() bool {
		return ctrl.Flush() == nil
	}, src)
	return interrupted
}

func (g *proxyOutputGuard) writeGuardedSSE(
	serverName string,
	dst io.Writer,
	flush func() bool,
	src io.Reader,
) (changedAny bool, interrupted bool) {
	reader := bufio.NewReaderSize(src, 32*1024)
	firstLine := true
	var metaLines []string
	var dataLines []string
	eventBytes := 0
	eventOverflow := false

	emitEvent := func(trailingBlank bool) bool {
		if len(metaLines) == 0 && len(dataLines) == 0 {
			eventBytes = 0
			eventOverflow = false
			return true
		}
		var frame bytes.Buffer
		for _, line := range metaLines {
			frame.WriteString(line)
			frame.WriteByte('\n')
		}
		if len(dataLines) > 0 {
			joined := strings.Join(dataLines, "\n")
			var masked []byte
			var changed bool
			if eventOverflow {
				masked, changed = g.maskRawTextResponse(serverName, []byte(joined))
			} else {
				masked, changed = g.maskPayloadOrRaw(serverName, []byte(joined))
			}
			if changed {
				changedAny = true
			}
			for _, outLine := range strings.Split(string(masked), "\n") {
				frame.WriteString("data: ")
				frame.WriteString(outLine)
				frame.WriteByte('\n')
			}
		}
		if trailingBlank {
			frame.WriteByte('\n')
		}
		metaLines = metaLines[:0]
		dataLines = dataLines[:0]
		eventBytes = 0
		eventOverflow = false
		if _, err := dst.Write(frame.Bytes()); err != nil {
			interrupted = true
			return false
		}
		if flush != nil && !flush() {
			interrupted = true
			return false
		}
		return true
	}

	for {
		line, eof, err := readSSELine(reader, proxyToolOutputBufferCapBytes-eventBytes)
		if firstLine {
			line = strings.TrimPrefix(line, "\xef\xbb\xbf")
			firstLine = false
		}
		if err != nil {
			if errors.Is(err, errSSELineOverflow) {
				eventOverflow = true
				if len(line) > 0 {
					appendSSELine(line, &metaLines, &dataLines, &eventBytes)
				}
				if !emitEvent(true) {
					return changedAny, interrupted
				}
				if drainErr := drainUntilSSEBoundary(reader); drainErr != nil {
					return changedAny, interrupted
				}
				continue
			}
			if len(line) > 0 {
				appendSSELine(line, &metaLines, &dataLines, &eventBytes)
			}
			_ = emitEvent(false)
			return changedAny, interrupted
		}
		if line == "" {
			if len(metaLines) > 0 || len(dataLines) > 0 {
				if !emitEvent(true) {
					return changedAny, interrupted
				}
			}
			if eof {
				return changedAny, interrupted
			}
			continue
		}
		appendSSELine(line, &metaLines, &dataLines, &eventBytes)
		if eof {
			_ = emitEvent(false)
			return changedAny, interrupted
		}
	}
}

var errSSELineOverflow = errors.New("SSE event exceeds output guard buffer cap")

func appendSSELine(line string, metaLines, dataLines *[]string, eventBytes *int) {
	*eventBytes += len(line) + 1
	if strings.HasPrefix(line, ":") {
		*metaLines = append(*metaLines, line)
		return
	}
	field, value, hasColon := strings.Cut(line, ":")
	if hasColon && strings.HasPrefix(value, " ") {
		value = value[1:]
	}
	if field == "data" {
		*dataLines = append(*dataLines, value)
		return
	}
	*metaLines = append(*metaLines, line)
}

func readSSELine(reader *bufio.Reader, remainingBudget int) (string, bool, error) {
	if remainingBudget < 0 {
		remainingBudget = 0
	}
	var buf bytes.Buffer
	for {
		b, err := reader.ReadByte()
		if err != nil {
			if errors.Is(err, io.EOF) {
				return buf.String(), true, nil
			}
			return buf.String(), true, err
		}
		if b == '\n' {
			return buf.String(), false, nil
		}
		if b == '\r' {
			next, peekErr := reader.Peek(1)
			if peekErr == nil && len(next) == 1 && next[0] == '\n' {
				_, _ = reader.ReadByte()
			}
			return buf.String(), false, nil
		}
		if buf.Len() >= remainingBudget {
			return buf.String(), false, errSSELineOverflow
		}
		buf.WriteByte(b)
	}
}

func drainUntilSSEBoundary(reader *bufio.Reader) error {
	emptyLine := false
	for {
		b, err := reader.ReadByte()
		if err != nil {
			return err
		}
		if b == '\r' {
			next, peekErr := reader.Peek(1)
			if peekErr == nil && len(next) == 1 && next[0] == '\n' {
				_, _ = reader.ReadByte()
			}
			b = '\n'
		}
		if b == '\n' {
			if emptyLine {
				return nil
			}
			emptyLine = true
			continue
		}
		emptyLine = false
	}
}
