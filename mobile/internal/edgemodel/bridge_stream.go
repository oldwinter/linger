package edgemodel

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"time"
)

const (
	// MaxBridgeSSELineBytes caps a single SSE line from a local bridge at 256 KiB
	// so malformed or runaway lines cannot OOM 4-8 GiB mobile devices.
	MaxBridgeSSELineBytes = 256 * 1024
	// MaxBridgeSSETotalBytes bounds cumulative raw bytes consumed from a single
	// local SSE stream (8 MiB).
	MaxBridgeSSETotalBytes = 8 << 20
	// DefaultBridgeStreamIdleTimeout aborts hung loopback SSE streams when no
	// chunk arrives within this window.
	DefaultBridgeStreamIdleTimeout = 15 * time.Second
	sseScannerInitBufBytes         = 8 * 1024
)

var (
	// ErrBridgeSSELineTooLarge indicates an SSE line exceeded MaxBridgeSSELineBytes (256 KiB).
	ErrBridgeSSELineTooLarge = errors.New("edgemodel: bridge SSE line exceeds 256 KiB limit")
	// ErrBridgeSSEResponseTooLarge indicates cumulative SSE stream bytes exceeded MaxBridgeSSETotalBytes.
	ErrBridgeSSEResponseTooLarge = errors.New("edgemodel: bridge SSE response exceeds size limit")
	// ErrBridgeSSEIncomplete indicates the SSE stream closed or aborted before "data: [DONE]".
	ErrBridgeSSEIncomplete = errors.New("edgemodel: bridge SSE stream ended without [DONE]")
	// ErrBridgeStreamAborted indicates the bridge emitted an in-band SSE error frame.
	ErrBridgeStreamAborted = errors.New("edgemodel: bridge SSE stream error")
	// ErrBridgeStreamIdleTimeout indicates no SSE bytes arrived within the idle timeout window.
	ErrBridgeStreamIdleTimeout = errors.New("edgemodel: bridge SSE stream idle timeout")
	// ErrBridgeEmptyCompletion indicates a completion finished with zero non-whitespace text.
	ErrBridgeEmptyCompletion = errors.New("edgemodel: bridge returned empty completion")
)

// TextStreamEngine is an optional interface implemented by Engine backends
// (including LocalBridgeEngine and BuiltinEngine) that support incremental
// token streaming.
type TextStreamEngine interface {
	StreamText(ctx context.Context, req TextRequest, onDelta TextStreamCallback) (TextResponse, error)
}

// SetStreamIdleTimeout configures the per-read idle timeout for StreamText on
// LocalBridgeEngine. A non-positive duration disables the idle timer so only
// caller context cancellation governs stream lifetime.
func (e *LocalBridgeEngine) SetStreamIdleTimeout(d time.Duration) {
	if e == nil {
		return
	}
	e.mu.Lock()
	e.streamIdleTimeout = d
	e.mu.Unlock()
}

func (e *LocalBridgeEngine) currentStreamIdleTimeout() time.Duration {
	if e == nil {
		return 0
	}
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.streamIdleTimeout
}

// StreamText calls POST /v1/chat/completions on the loopback bridge and streams
// incremental token deltas via onDelta. When req.DisableStream is true or the
// bridge responds with application/json, StreamText cleanly falls back to
// non-streaming JSON decoding while still delivering the result via onDelta.
func (e *LocalBridgeEngine) StreamText(ctx context.Context, req TextRequest, onDelta TextStreamCallback) (TextResponse, error) {
	if e == nil || e.baseURL == "" {
		return TextResponse{}, errors.New("edgemodel: bridge URL not configured")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return TextResponse{}, err
	}

	start := time.Now()
	wantStream := !req.DisableStream
	body, stopSeqs, err := buildBridgeChatPayload(req, wantStream)
	if err != nil {
		return TextResponse{}, err
	}

	token := e.currentBearerToken()
	reqCtx, cancelReq := context.WithCancel(ctx)
	defer cancelReq()

	httpReq, err := http.NewRequestWithContext(reqCtx, http.MethodPost, e.baseURL+"/v1/chat/completions", bytes.NewReader(body))
	if err != nil {
		return TextResponse{}, redactBridgeError(err, token)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	if wantStream {
		httpReq.Header.Set("Accept", "text/event-stream, application/json")
	} else {
		httpReq.Header.Set("Accept", "application/json")
	}
	e.applyHeaders(httpReq)

	client := e.streamClient
	if client == nil {
		client = e.httpClient
	}
	resp, err := client.Do(httpReq)
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return TextResponse{}, ctxErr
		}
		return TextResponse{}, redactBridgeError(err, token)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return TextResponse{}, readBridgeHTTPErrorBounded(cancelReq, "stream", resp.StatusCode, resp.Body, token)
	}

	bodyReader := newStreamIdleReader(resp.Body, e.currentStreamIdleTimeout(), cancelReq)

	ct := resp.Header.Get("Content-Type")
	if isJSONContentType(ct) {
		return e.decodeBridgeChatJSONBounded(ctx, bodyReader, bodyReader, token, stopSeqs, start, onDelta)
	}
	if isEventStreamContentType(ct) {
		return e.consumeBridgeSSE(ctx, cancelReq, bodyReader, token, stopSeqs, start, onDelta)
	}

	// Ambiguous or omitted Content-Type (e.g. text/plain from minimalist bridges):
	// peek the first non-whitespace byte when streaming was requested, or parse JSON
	// when DisableStream was requested.
	if !wantStream {
		return e.decodeBridgeChatJSONBounded(ctx, bodyReader, bodyReader, token, stopSeqs, start, onDelta)
	}
	br := bufio.NewReaderSize(bodyReader, sseScannerInitBufBytes)
	looksJSON, sniffedLineBytes, sniffedTotalBytes, peekErr := sniffLeadingJSONObject(br)
	if peekErr != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return TextResponse{}, ctxErr
		}
		if bodyReader.timedOut() || errors.Is(peekErr, ErrBridgeStreamIdleTimeout) {
			return TextResponse{}, ErrBridgeStreamIdleTimeout
		}
		if errors.Is(peekErr, ErrBridgeSSELineTooLarge) || errors.Is(peekErr, ErrBridgeSSEResponseTooLarge) {
			return TextResponse{}, peekErr
		}
		if errors.Is(peekErr, io.EOF) {
			return TextResponse{}, ErrBridgeSSEIncomplete
		}
		return TextResponse{}, redactBridgeError(peekErr, token)
	}
	if looksJSON {
		return e.decodeBridgeChatJSONBounded(ctx, bodyReader, br, token, stopSeqs, start, onDelta)
	}
	return e.consumeBridgeSSEReader(ctx, bodyReader, br, sniffedLineBytes, sniffedTotalBytes, token, stopSeqs, start, onDelta)
}

func parseMediaType(contentType string) string {
	base, _, _ := strings.Cut(contentType, ";")
	return strings.ToLower(strings.TrimSpace(base))
}

func isEventStreamContentType(contentType string) bool {
	return parseMediaType(contentType) == "text/event-stream"
}

func isJSONContentType(contentType string) bool {
	mt := parseMediaType(contentType)
	return mt == "application/json" || strings.HasSuffix(mt, "+json")
}

type streamIdleReader struct {
	r            io.Reader
	timeout      time.Duration
	cancel       context.CancelFunc
	idleTimedOut atomic.Bool
}

func newStreamIdleReader(r io.Reader, timeout time.Duration, cancel context.CancelFunc) *streamIdleReader {
	if existing, ok := r.(*streamIdleReader); ok {
		return existing
	}
	return &streamIdleReader{
		r:       r,
		timeout: timeout,
		cancel:  cancel,
	}
}

func (s *streamIdleReader) Read(p []byte) (int, error) {
	if s.timeout <= 0 || s.cancel == nil {
		return s.r.Read(p)
	}
	timer := time.AfterFunc(s.timeout, func() {
		s.idleTimedOut.Store(true)
		s.cancel()
	})
	n, err := s.r.Read(p)
	if !timer.Stop() && err == nil && n == 0 {
		err = ErrBridgeStreamIdleTimeout
	}
	if err != nil && s.idleTimedOut.Load() {
		return n, ErrBridgeStreamIdleTimeout
	}
	return n, err
}

func (s *streamIdleReader) timedOut() bool {
	return s != nil && s.idleTimedOut.Load()
}

func sniffLeadingJSONObject(br *bufio.Reader) (bool, int, int64, error) {
	var (
		lineBytes  int
		totalBytes int64
	)
	for {
		b, err := br.ReadByte()
		if err != nil {
			return false, lineBytes, totalBytes, err
		}
		switch b {
		case ' ', '\t':
			lineBytes++
			totalBytes++
			if lineBytes > MaxBridgeSSELineBytes {
				return false, lineBytes, totalBytes, ErrBridgeSSELineTooLarge
			}
			if totalBytes > MaxBridgeSSETotalBytes {
				return false, lineBytes, totalBytes, ErrBridgeSSEResponseTooLarge
			}
			continue
		case '\r':
			lineBytes++
			totalBytes++
			if lineBytes > MaxBridgeSSELineBytes+1 {
				return false, lineBytes, totalBytes, ErrBridgeSSELineTooLarge
			}
			if totalBytes > MaxBridgeSSETotalBytes {
				return false, lineBytes, totalBytes, ErrBridgeSSEResponseTooLarge
			}
			continue
		case '\n':
			lineBytes = 0
			totalBytes++
			if totalBytes > MaxBridgeSSETotalBytes {
				return false, lineBytes, totalBytes, ErrBridgeSSEResponseTooLarge
			}
			continue
		}
		if unreadErr := br.UnreadByte(); unreadErr != nil {
			return false, lineBytes, totalBytes, unreadErr
		}
		return b == '{', lineBytes, totalBytes, nil
	}
}

func (e *LocalBridgeEngine) decodeBridgeChatJSONBounded(
	ctx context.Context,
	idleReader *streamIdleReader,
	r io.Reader,
	token string,
	stopSeqs []string,
	start time.Time,
	onDelta TextStreamCallback,
) (TextResponse, error) {
	resp, err := e.decodeBridgeChatJSON(ctx, r, token, stopSeqs, start, onDelta)
	if err != nil && ctx.Err() == nil && (idleReader.timedOut() || errors.Is(err, ErrBridgeStreamIdleTimeout)) {
		return TextResponse{}, ErrBridgeStreamIdleTimeout
	}
	return resp, err
}

func (e *LocalBridgeEngine) decodeBridgeChatJSON(
	ctx context.Context,
	r io.Reader,
	token string,
	stopSeqs []string,
	start time.Time,
	onDelta TextStreamCallback,
) (TextResponse, error) {
	var out struct {
		Model   string `json:"model"`
		Choices []struct {
			FinishReason string `json:"finish_reason"`
			Message      struct {
				Content string `json:"content"`
			} `json:"message"`
			Delta struct {
				Content string `json:"content"`
			} `json:"delta"`
			Text string `json:"text"`
		} `json:"choices"`
	}
	if err := json.NewDecoder(io.LimitReader(r, 2<<20)).Decode(&out); err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return TextResponse{}, ctxErr
		}
		return TextResponse{}, redactBridgeError(err, token)
	}
	if len(out.Choices) == 0 {
		return TextResponse{}, ErrBridgeEmptyCompletion
	}
	rawText := out.Choices[0].Message.Content
	if rawText == "" {
		rawText = out.Choices[0].Delta.Content
	}
	if rawText == "" {
		rawText = out.Choices[0].Text
	}
	rawText = truncateAtEarliestStop(rawText, stopSeqs)
	trimmed := strings.TrimSpace(rawText)
	if trimmed == "" {
		return TextResponse{}, ErrBridgeEmptyCompletion
	}
	backend := e.Name()
	finishReason := out.Choices[0].FinishReason
	if finishReason == "" {
		finishReason = "stop"
	}
	if onDelta != nil {
		if err := ctx.Err(); err != nil {
			return TextResponse{}, err
		}
		if err := onDelta(TextStreamDelta{
			Delta:        trimmed,
			FinishReason: finishReason,
			Model:        out.Model,
			Backend:      backend,
			Done:         true,
		}); err != nil {
			return TextResponse{}, err
		}
	}
	return TextResponse{
		Text:      trimmed,
		Backend:   backend,
		Model:     out.Model,
		LatencyMs: time.Since(start).Milliseconds(),
	}, nil
}

func (e *LocalBridgeEngine) consumeBridgeSSE(
	ctx context.Context,
	cancelReq context.CancelFunc,
	body io.Reader,
	token string,
	stopSeqs []string,
	start time.Time,
	onDelta TextStreamCallback,
) (TextResponse, error) {
	idleReader := newStreamIdleReader(body, e.currentStreamIdleTimeout(), cancelReq)
	br := bufio.NewReaderSize(idleReader, sseScannerInitBufBytes)
	return e.consumeBridgeSSEReader(ctx, idleReader, br, 0, 0, token, stopSeqs, start, onDelta)
}

func (e *LocalBridgeEngine) consumeBridgeSSEReader(
	ctx context.Context,
	idleReader *streamIdleReader,
	br *bufio.Reader,
	initialLineBytes int,
	initialBytes int64,
	token string,
	stopSeqs []string,
	start time.Time,
	onDelta TextStreamCallback,
) (TextResponse, error) {
	backend := e.Name()

	var (
		acc          strings.Builder
		filter       = newStreamStopFilter(stopSeqs)
		modelName    string
		finishReason string
		eventType    string
		dataLines    []string
		lineCarry    = initialLineBytes
		totalBytes   = initialBytes
		sawDone      bool
	)

	emitChunk := func(text string, done bool, finish string) error {
		if text != "" {
			acc.WriteString(text)
		}
		if onDelta == nil || (text == "" && !done) {
			return nil
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := onDelta(TextStreamDelta{
			Delta:        text,
			FinishReason: finish,
			Model:        modelName,
			Backend:      backend,
			Done:         done,
		}); err != nil {
			return err
		}
		return ctx.Err()
	}

	processPayload := func(rawPayload string, evType string) error {
		trimmed := strings.TrimSpace(rawPayload)
		if trimmed == "" {
			return nil
		}
		if trimmed == "[DONE]" {
			sawDone = true
			return nil
		}
		var chunk sseCompletionChunk
		if err := json.Unmarshal([]byte(trimmed), &chunk); err != nil {
			return fmt.Errorf("%w: invalid SSE JSON payload: %w", ErrBridgeSSEIncomplete, redactBridgeError(err, token))
		}
		if errMsg, hasErr := extractSSEChunkError(chunk.Error, evType, trimmed, token); hasErr {
			return fmt.Errorf("%w: %s", ErrBridgeStreamAborted, errMsg)
		}
		if chunk.Model != "" {
			modelName = chunk.Model
		}
		for _, ch := range chunk.Choices {
			if ch.FinishReason != "" {
				finishReason = ch.FinishReason
			}
			piece := ch.Delta.Content
			if piece == "" && ch.Message.Content != "" {
				piece = ch.Message.Content
			}
			if piece == "" && ch.Text != "" {
				piece = ch.Text
			}
			if piece != "" {
				safePiece, _ := filter.push(piece)
				if safePiece != "" {
					if err := emitChunk(safePiece, false, ""); err != nil {
						return err
					}
				}
			}
		}
		return nil
	}

	flushEvent := func() error {
		if len(dataLines) == 0 {
			eventType = ""
			return nil
		}
		ev := eventType
		lines := dataLines
		eventType = ""
		dataLines = dataLines[:0]

		if len(lines) == 1 {
			return processPayload(lines[0], ev)
		}
		joined := strings.Join(lines, "\n")
		if strings.TrimSpace(joined) == "[DONE]" || json.Valid([]byte(strings.TrimSpace(joined))) {
			return processPayload(joined, ev)
		}
		// Support bridges that emit multiple independent "data: {...}" lines
		// without blank separator lines between events.
		for _, single := range lines {
			if err := processPayload(single, ev); err != nil {
				return err
			}
			if sawDone {
				return nil
			}
		}
		return nil
	}

	for !sawDone {
		if err := ctx.Err(); err != nil {
			return TextResponse{}, err
		}
		lineBytes, eof, readErr := readBoundedSSELine(br, MaxBridgeSSELineBytes)
		if readErr != nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return TextResponse{}, ctxErr
			}
			if idleReader.timedOut() || errors.Is(readErr, ErrBridgeStreamIdleTimeout) {
				return TextResponse{}, ErrBridgeStreamIdleTimeout
			}
			if errors.Is(readErr, ErrBridgeSSELineTooLarge) {
				return TextResponse{}, ErrBridgeSSELineTooLarge
			}
			return TextResponse{}, fmt.Errorf("%w: %w", ErrBridgeSSEIncomplete, redactBridgeError(readErr, token))
		}

		if lineCarry > 0 {
			if lineCarry+len(lineBytes) > MaxBridgeSSELineBytes {
				return TextResponse{}, ErrBridgeSSELineTooLarge
			}
			lineCarry = 0
		}
		totalBytes += int64(len(lineBytes)) + 1
		if totalBytes > MaxBridgeSSETotalBytes {
			return TextResponse{}, ErrBridgeSSEResponseTooLarge
		}

		line := string(lineBytes)
		switch {
		case line == "":
			if err := flushEvent(); err != nil {
				return TextResponse{}, err
			}
		case strings.HasPrefix(line, ":"):
			// SSE comment / keep-alive heartbeat.
		default:
			field, val, hasColon := strings.Cut(line, ":")
			if hasColon && strings.HasPrefix(val, " ") {
				val = val[1:]
			}
			switch field {
			case "event":
				eventType = strings.TrimSpace(val)
			case "data":
				if strings.TrimSpace(val) == "[DONE]" {
					if err := flushEvent(); err != nil {
						return TextResponse{}, err
					}
					sawDone = true
				} else {
					dataLines = append(dataLines, val)
				}
			case "id", "retry":
				// Standard SSE metadata fields; ignored.
			default:
				// Any raw non-SSE garbage line before [DONE] must fail on flush/EOF
				// rather than being silently ignored if the stream drops.
				if !hasColon {
					dataLines = append(dataLines, line)
				}
			}
		}

		if eof {
			if !sawDone {
				if err := flushEvent(); err != nil {
					return TextResponse{}, err
				}
			}
			break
		}
	}

	if err := ctx.Err(); err != nil {
		return TextResponse{}, err
	}
	if !sawDone {
		return TextResponse{}, ErrBridgeSSEIncomplete
	}

	if tail := filter.flush(); tail != "" {
		if err := emitChunk(tail, false, ""); err != nil {
			return TextResponse{}, err
		}
	}
	finalText := strings.TrimSpace(acc.String())
	if finalText == "" {
		return TextResponse{}, ErrBridgeEmptyCompletion
	}
	if finishReason == "" {
		finishReason = "stop"
	}
	if err := emitChunk("", true, finishReason); err != nil {
		return TextResponse{}, err
	}
	return TextResponse{
		Text:      finalText,
		Backend:   backend,
		Model:     modelName,
		LatencyMs: time.Since(start).Milliseconds(),
	}, nil
}

type sseCompletionChunk struct {
	Model   string          `json:"model"`
	Error   json.RawMessage `json:"error,omitempty"`
	Choices []struct {
		FinishReason string `json:"finish_reason"`
		Delta        struct {
			Content string `json:"content"`
		} `json:"delta"`
		Message struct {
			Content string `json:"content"`
		} `json:"message"`
		Text string `json:"text"`
	} `json:"choices"`
}

func extractSSEChunkError(rawErr json.RawMessage, eventType, fullJSON, token string) (string, bool) {
	trimmedErr := bytes.TrimSpace(rawErr)
	isErrEvent := strings.EqualFold(eventType, "error")
	if !isErrEvent && (len(trimmedErr) == 0 || bytes.Equal(trimmedErr, []byte("null"))) {
		return "", false
	}
	code, msg := parseBridgeErrorPayload([]byte(fullJSON), token)
	switch {
	case code != "" && msg != "":
		return code + ": " + msg, true
	case msg != "":
		return msg, true
	case code != "":
		return code, true
	default:
		return sanitizeBridgeText(string(trimmedErr), token, 200), true
	}
}

func readBoundedSSELine(br *bufio.Reader, maxLineBytes int) ([]byte, bool, error) {
	var buf []byte
	for {
		frag, err := br.ReadSlice('\n')
		if err == nil {
			if len(buf) == 0 {
				trimmed := trimSSELineEnding(frag)
				if len(trimmed) > maxLineBytes {
					return nil, false, ErrBridgeSSELineTooLarge
				}
				return append([]byte(nil), trimmed...), false, nil
			}
			buf = append(buf, frag...)
			buf = trimSSELineEnding(buf)
			if len(buf) > maxLineBytes {
				return nil, false, ErrBridgeSSELineTooLarge
			}
			return buf, false, nil
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			// Allow +1 byte while buffering in case '\r' landed at the buffer
			// boundary immediately before '\n'.
			if len(buf)+len(frag) > maxLineBytes+1 {
				return nil, false, ErrBridgeSSELineTooLarge
			}
			buf = append(buf, frag...)
			continue
		}
		if errors.Is(err, io.EOF) {
			if len(buf) == 0 && len(frag) == 0 {
				return nil, true, nil
			}
			buf = append(buf, frag...)
			buf = trimSSELineEnding(buf)
			if len(buf) > maxLineBytes {
				return nil, false, ErrBridgeSSELineTooLarge
			}
			return buf, true, nil
		}
		return nil, false, err
	}
}

func trimSSELineEnding(b []byte) []byte {
	if len(b) > 0 && b[len(b)-1] == '\n' {
		b = b[:len(b)-1]
	}
	if len(b) > 0 && b[len(b)-1] == '\r' {
		b = b[:len(b)-1]
	}
	return b
}

func truncateAtEarliestStop(s string, stops []string) string {
	if s == "" || len(stops) == 0 {
		return s
	}
	best := -1
	for _, stop := range stops {
		if stop == "" {
			continue
		}
		if idx := strings.Index(s, stop); idx >= 0 && (best < 0 || idx < best) {
			best = idx
		}
	}
	if best >= 0 {
		return s[:best]
	}
	return s
}

type streamStopFilter struct {
	stops   []string
	maxLen  int
	pending string
	stopped bool
}

func newStreamStopFilter(stops []string) *streamStopFilter {
	cleaned := make([]string, 0, len(stops))
	maxLen := 0
	for _, s := range stops {
		if s == "" {
			continue
		}
		cleaned = append(cleaned, s)
		if len(s) > maxLen {
			maxLen = len(s)
		}
	}
	return &streamStopFilter{
		stops:  cleaned,
		maxLen: maxLen,
	}
}

func (f *streamStopFilter) push(chunk string) (string, bool) {
	if f.stopped || chunk == "" {
		return "", f.stopped
	}
	if len(f.stops) == 0 {
		return chunk, false
	}
	buf := f.pending + chunk
	bestIdx := -1
	for _, stop := range f.stops {
		if idx := strings.Index(buf, stop); idx >= 0 && (bestIdx < 0 || idx < bestIdx) {
			bestIdx = idx
		}
	}
	if bestIdx >= 0 {
		f.stopped = true
		f.pending = ""
		return buf[:bestIdx], true
	}

	maxCheck := f.maxLen - 1
	if maxCheck > len(buf) {
		maxCheck = len(buf)
	}
	holdLen := 0
	for k := maxCheck; k >= 1; k-- {
		suffix := buf[len(buf)-k:]
		matched := false
		for _, stop := range f.stops {
			if len(stop) > k && strings.HasPrefix(stop, suffix) {
				matched = true
				break
			}
		}
		if matched {
			holdLen = k
			break
		}
	}
	if holdLen == 0 {
		f.pending = ""
		return buf, false
	}
	emit := buf[:len(buf)-holdLen]
	f.pending = buf[len(buf)-holdLen:]
	return emit, false
}

func (f *streamStopFilter) flush() string {
	if f.stopped || f.pending == "" {
		return ""
	}
	out := f.pending
	f.pending = ""
	return out
}
