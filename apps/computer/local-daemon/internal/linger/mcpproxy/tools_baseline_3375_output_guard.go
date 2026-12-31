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
		if responseMedia == "text/event-stream" {
			decomp, ok := openStreamingDecompressor(response.Header, response.Body, proxyToolOutputBufferCapBytes)
			if !ok {
				writer.WriteHeader(http.StatusBadGateway)
				return
			}
			defer decomp.Close()
			copyHeaders(writer.Header(), response.Header)
			writer.Header().Del("Content-Encoding")
			writer.Header().Del("Content-Length")
			writer.WriteHeader(response.StatusCode)
			if err := http.NewResponseController(writer).Flush(); err != nil {
				if observed != nil {
					observed.interrupted = true
				}
				return
			}
			if interrupted := p.guard.streamGuardedSSE(p.descriptor.Name, writer, decomp); interrupted && observed != nil {
				observed.interrupted = true
			}
			return
		}
		decoded, ok := decodeBoundedCompressedBody(response.Header, response.Body, proxyToolOutputBufferCapBytes)
		if !ok {
			writer.WriteHeader(http.StatusBadGateway)
			return
		}
		var out []byte
		if responseMedia != "application/json" && looksLikeSSE(decoded) {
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
		boundUncompressedResponse(response, int64(proxyToolOutputBufferCapBytes))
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

var errCompressedStreamLimitExceeded = errors.New("compressed SSE stream exceeded output guard decompression cap")

type boundedUncompressedRoundTripper struct {
	base     http.RoundTripper
	maxBytes int64
}

func newBoundedUncompressedRoundTripper(base http.RoundTripper, maxBytes int64) http.RoundTripper {
	if base == nil {
		base = http.DefaultTransport
	}
	return &boundedUncompressedRoundTripper{
		base:     base,
		maxBytes: maxBytes,
	}
}

func (t *boundedUncompressedRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	base := t.base
	if base == nil {
		base = http.DefaultTransport
	}
	resp, err := base.RoundTrip(req)
	if err != nil {
		return nil, err
	}
	boundUncompressedResponse(resp, t.maxBytes)
	return resp, nil
}

func (t *boundedUncompressedRoundTripper) CloseIdleConnections() {
	base := t.base
	if base == nil {
		base = http.DefaultTransport
	}
	if closer, ok := base.(interface{ CloseIdleConnections() }); ok {
		closer.CloseIdleConnections()
	}
}

// boundUncompressedResponse caps transparent http.Transport gzip decompression
// once at the transport boundary so every proxy response path inherits the
// same memory and bandwidth ceiling without double-wrapping.
func boundUncompressedResponse(response *http.Response, capBytes int64) {
	if response == nil || response.Body == nil || !response.Uncompressed || capBytes <= 0 {
		return
	}
	if existing, already := response.Body.(*boundedDecompressReader); already {
		if existing.remaining > capBytes {
			existing.remaining = capBytes
		}
		return
	}
	response.Body = &boundedDecompressReader{
		rc:        response.Body,
		remaining: capBytes,
	}
}

func writeProxiedResponse(
	writer http.ResponseWriter,
	response *http.Response,
	responseMedia string,
	observed *catalogWriter,
) {
	if hasUnexpectedContentEncoding(response.Header) {
		if responseMedia == "text/event-stream" {
			decomp, ok := openStreamingDecompressor(response.Header, response.Body, proxyToolOutputBufferCapBytes)
			if !ok {
				writer.WriteHeader(http.StatusBadGateway)
				return
			}
			defer decomp.Close()
			copyHeaders(writer.Header(), response.Header)
			writer.Header().Del("Content-Encoding")
			writer.Header().Del("Content-Length")
			writer.WriteHeader(response.StatusCode)
			if err := http.NewResponseController(writer).Flush(); err != nil {
				if observed != nil {
					observed.interrupted = true
				}
				return
			}
			if _, err := io.Copy(sseResponseWriter{writer}, decomp); err != nil && observed != nil {
				observed.interrupted = true
			}
			return
		}
		decoded, ok := decodeBoundedCompressedBody(response.Header, response.Body, proxyToolOutputBufferCapBytes)
		if !ok {
			writer.WriteHeader(http.StatusBadGateway)
			return
		}
		copyHeaders(writer.Header(), response.Header)
		writer.Header().Del("Content-Encoding")
		writer.Header().Del("Content-Length")
		writer.WriteHeader(response.StatusCode)
		if len(decoded) > 0 {
			if _, err := writer.Write(decoded); err != nil && observed != nil {
				observed.interrupted = true
			}
		}
		return
	}

	if responseMedia == "text/event-stream" {
		copyHeaders(writer.Header(), response.Header)
		writer.WriteHeader(response.StatusCode)
		// A subscription may stay open after a small acknowledgement. Deliver
		// headers and each chunk without waiting for the HTTP buffer or EOF.
		if err := http.NewResponseController(writer).Flush(); err != nil {
			if observed != nil {
				observed.interrupted = true
			}
			return
		}
		if _, err := io.Copy(sseResponseWriter{writer}, response.Body); err != nil && observed != nil {
			observed.interrupted = true
		}
		return
	}

	if response.Uncompressed || response.StatusCode < http.StatusOK || response.StatusCode > 299 {
		rawResp, readErr := io.ReadAll(io.LimitReader(response.Body, proxyToolOutputBufferCapBytes+1))
		if readErr != nil || len(rawResp) > proxyToolOutputBufferCapBytes {
			writer.WriteHeader(http.StatusBadGateway)
			return
		}
		copyHeaders(writer.Header(), response.Header)
		writer.WriteHeader(response.StatusCode)
		if len(rawResp) > 0 {
			if _, err := writer.Write(rawResp); err != nil && observed != nil {
				observed.interrupted = true
			}
		}
		return
	}

	copyHeaders(writer.Header(), response.Header)
	writer.WriteHeader(response.StatusCode)
	if _, err := io.Copy(writer, response.Body); err != nil && observed != nil {
		observed.interrupted = true
	}
}

type boundedDecompressReader struct {
	rc        io.ReadCloser
	remaining int64
	exceeded  bool
}

func (b *boundedDecompressReader) Read(p []byte) (int, error) {
	if b.exceeded {
		return 0, errCompressedStreamLimitExceeded
	}
	if len(p) == 0 {
		return 0, nil
	}
	if b.remaining <= 0 {
		var probe [1]byte
		n, err := b.rc.Read(probe[:])
		if n > 0 {
			b.exceeded = true
			return 0, errCompressedStreamLimitExceeded
		}
		return 0, err
	}
	if int64(len(p)) > b.remaining {
		p = p[:b.remaining]
	}
	n, err := b.rc.Read(p)
	b.remaining -= int64(n)
	return n, err
}

func (b *boundedDecompressReader) Close() error {
	return b.rc.Close()
}

func isValidZlibHeader(hdr []byte) bool {
	if len(hdr) < 2 {
		return false
	}
	cmf, flg := hdr[0], hdr[1]
	if cmf&0x0f != 8 || cmf>>4 > 7 {
		return false
	}
	if flg&0x20 != 0 {
		return false
	}
	return (uint16(cmf)*256+uint16(flg))%31 == 0
}

func openStreamingDecompressor(headers http.Header, body io.Reader, capBytes int) (io.ReadCloser, bool) {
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
		return &boundedDecompressReader{rc: gz, remaining: int64(capBytes)}, true
	case "deflate":
		br := bufio.NewReader(body)
		hdr, err := br.Peek(2)
		if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
			return nil, false
		}
		if len(hdr) == 0 {
			return nil, false
		}
		if isValidZlibHeader(hdr) {
			zr, zErr := zlib.NewReader(br)
			if zErr != nil {
				return nil, false
			}
			return &boundedDecompressReader{rc: zr, remaining: int64(capBytes)}, true
		}
		return &boundedDecompressReader{rc: flate.NewReader(br), remaining: int64(capBytes)}, true
	default:
		return nil, false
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
	if len(body) > g.currentLimit() && !isValidJSONRPCResponse(body) {
		return g.maskRawTextResponse(serverName, body)
	}
	return body, false
}

// isValidJSONRPCResponse reports whether body is a valid JSON-RPC 2.0 response
// object or non-empty response batch so valid JSON-RPC responses (within the
// text limit or carrying non-text binary media) are never corrupted by raw-text
// truncation.
func isValidJSONRPCResponse(body []byte) bool {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || (trimmed[0] != '{' && trimmed[0] != '[') {
		return false
	}
	isEnvelope := func(obj map[string]any) bool {
		if obj == nil {
			return false
		}
		if version, _ := obj["jsonrpc"].(string); version != "2.0" {
			return false
		}
		_, hasResult := obj["result"]
		_, hasError := obj["error"]
		return hasResult || hasError
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	if trimmed[0] == '[' {
		var batch []any
		if err := dec.Decode(&batch); err != nil || len(batch) == 0 {
			return false
		}
		var trailing any
		if !errors.Is(dec.Decode(&trailing), io.EOF) {
			return false
		}
		for _, rawItem := range batch {
			obj, ok := rawItem.(map[string]any)
			if !ok || !isEnvelope(obj) {
				return false
			}
		}
		return true
	}
	var env map[string]any
	if err := dec.Decode(&env); err != nil {
		return false
	}
	var trailing any
	if !errors.Is(dec.Decode(&trailing), io.EOF) {
		return false
	}
	return isEnvelope(env)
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
	skipLeadingLF := false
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
		line, eof, err := readSSELine(reader, proxyToolOutputBufferCapBytes-eventBytes, &skipLeadingLF)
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
				if drainErr := drainUntilSSEBoundary(reader, &skipLeadingLF); drainErr != nil {
					if errors.Is(drainErr, errCompressedStreamLimitExceeded) {
						interrupted = true
					}
					return changedAny, interrupted
				}
				continue
			}
			if errors.Is(err, errCompressedStreamLimitExceeded) {
				interrupted = true
				return changedAny, interrupted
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

func readSSELine(reader *bufio.Reader, remainingBudget int, skipLeadingLF *bool) (string, bool, error) {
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
		if *skipLeadingLF {
			*skipLeadingLF = false
			if b == '\n' {
				continue
			}
		}
		if b == '\n' {
			return buf.String(), false, nil
		}
		if b == '\r' {
			*skipLeadingLF = true
			return buf.String(), false, nil
		}
		if buf.Len() >= remainingBudget {
			return buf.String(), false, errSSELineOverflow
		}
		buf.WriteByte(b)
	}
}

func drainUntilSSEBoundary(reader *bufio.Reader, skipLeadingLF *bool) error {
	emptyLine := false
	for {
		b, err := reader.ReadByte()
		if err != nil {
			return err
		}
		if *skipLeadingLF {
			*skipLeadingLF = false
			if b == '\n' {
				continue
			}
		}
		if b == '\r' {
			*skipLeadingLF = true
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
