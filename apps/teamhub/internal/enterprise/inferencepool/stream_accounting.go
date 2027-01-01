package inferencepool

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
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/inferencepool/quotamath"
)

const (
	defaultStreamUsageDrainTimeout   = 350 * time.Millisecond
	maxStreamUsageDrainBytes         = 64 << 10
	defaultPostResponseCommitTimeout = 5 * time.Second
)

var (
	// ErrSSELineTooLarge indicates an upstream SSE node emitted a single line
	// exceeding maxSSELineBytes without a newline delimiter.
	ErrSSELineTooLarge = errors.New("inferencepool: upstream SSE line exceeds size limit")

	sseReaderPool = sync.Pool{
		New: func() any {
			return bufio.NewReaderSize(nil, sseReaderBufferSize)
		},
	}
)

type clientWriteError struct {
	err error
}

func (e *clientWriteError) Error() string {
	if e == nil || e.err == nil {
		return "downstream SSE write failed"
	}
	return e.err.Error()
}

func (e *clientWriteError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.err
}

func isClientWriteError(err error) bool {
	var cwErr *clientWriteError
	return errors.As(err, &cwErr)
}

func detachedCommitContext(ctx context.Context) (context.Context, context.CancelFunc) {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithTimeout(context.WithoutCancel(ctx), defaultPostResponseCommitTimeout)
}

// upstreamStreamGuard decouples the upstream HTTP request context from the
// downstream client context so that:
//   - a mid-stream disconnect before finish_reason cancels upstream promptly
//     (preventing wasted GPU generation), and
//   - a disconnect after finish_reason grants a bounded grace window to
//     capture the trailing authoritative usage SSE chunk before canceling.
//
// Close always terminates the watcher goroutine synchronously before returning.
type upstreamStreamGuard struct {
	upCtx    context.Context
	cancelUp context.CancelFunc

	finishObserved atomic.Bool
	drainSignal    chan struct{}
	drainOnce      sync.Once

	stopCh   chan struct{}
	stopOnce sync.Once
	doneWG   sync.WaitGroup
}

func newUpstreamStreamGuard(clientCtx context.Context, graceTimeout time.Duration) *upstreamStreamGuard {
	if clientCtx == nil {
		clientCtx = context.Background()
	}
	if graceTimeout <= 0 {
		graceTimeout = defaultStreamUsageDrainTimeout
	}
	upCtx, cancelUp := context.WithCancel(context.WithoutCancel(clientCtx))
	g := &upstreamStreamGuard{
		upCtx:       upCtx,
		cancelUp:    cancelUp,
		drainSignal: make(chan struct{}),
		stopCh:      make(chan struct{}),
	}
	g.doneWG.Add(1)
	go func() {
		defer g.doneWG.Done()
		select {
		case <-g.stopCh:
			return
		case <-clientCtx.Done():
			if !g.finishObserved.Load() {
				cancelUp()
				return
			}
		case <-g.drainSignal:
		}

		timer := time.NewTimer(graceTimeout)
		defer timer.Stop()
		select {
		case <-g.stopCh:
			return
		case <-timer.C:
			cancelUp()
		}
	}()
	return g
}

func (g *upstreamStreamGuard) Context() context.Context {
	return g.upCtx
}

func (g *upstreamStreamGuard) MarkFinishReason() {
	g.finishObserved.Store(true)
}

func (g *upstreamStreamGuard) BeginUsageDrain() {
	g.drainOnce.Do(func() {
		close(g.drainSignal)
	})
}

func (g *upstreamStreamGuard) CancelUpstream() {
	g.cancelUp()
}

func (g *upstreamStreamGuard) Close() {
	if g == nil {
		return
	}
	g.cancelUp()
	g.stopOnce.Do(func() {
		close(g.stopCh)
	})
	g.doneWG.Wait()
}

type sseLineInfo struct {
	usage           TokenUsage
	hasUsage        bool
	hasFinishReason bool
	done            bool
	contentBytes    int64
	dataBytes       int64
}

type sseChunkJSON struct {
	Choices []sseChoiceJSON `json:"choices"`
	Usage   *TokenUsage     `json:"usage"`
}

type sseChoiceJSON struct {
	FinishReason *string       `json:"finish_reason"`
	Text         string        `json:"text"`
	Delta        *sseDeltaJSON `json:"delta"`
}

type sseDeltaJSON struct {
	Content          string               `json:"content"`
	ReasoningContent string               `json:"reasoning_content"`
	Reasoning        string               `json:"reasoning"`
	Refusal          string               `json:"refusal"`
	ToolCalls        []sseToolCallJSON    `json:"tool_calls"`
	FunctionCall     *sseFunctionCallJSON `json:"function_call"`
}

type sseToolCallJSON struct {
	Function *sseFunctionCallJSON `json:"function"`
}

type sseFunctionCallJSON struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

var (
	sseDataPrefix   = []byte("data:")
	sseDoneSentinel = []byte("[DONE]")
	sseKeyUsage     = []byte(`"usage"`)
	sseKeyFinish    = []byte(`"finish_reason"`)
	sseKeyDelta     = []byte(`"delta"`)
	sseKeyText      = []byte(`"text"`)
)

func inspectSSELine(line []byte) sseLineInfo {
	trimmed := bytes.TrimSpace(line)
	if !bytes.HasPrefix(trimmed, sseDataPrefix) {
		return sseLineInfo{}
	}
	data := bytes.TrimSpace(bytes.TrimPrefix(trimmed, sseDataPrefix))
	if len(data) == 0 {
		return sseLineInfo{}
	}
	if bytes.Equal(data, sseDoneSentinel) {
		return sseLineInfo{done: true}
	}

	info := sseLineInfo{dataBytes: int64(len(data))}
	if !bytes.Contains(data, sseKeyUsage) &&
		!bytes.Contains(data, sseKeyFinish) &&
		!bytes.Contains(data, sseKeyDelta) &&
		!bytes.Contains(data, sseKeyText) {
		return info
	}

	var parsed sseChunkJSON
	if err := json.Unmarshal(data, &parsed); err != nil {
		return info
	}

	if parsed.Usage != nil {
		u := TokenUsage{
			PromptTokens:     quotamath.ClampNonNegative(parsed.Usage.PromptTokens),
			CompletionTokens: quotamath.ClampNonNegative(parsed.Usage.CompletionTokens),
			TotalTokens:      quotamath.ClampNonNegative(parsed.Usage.TotalTokens),
		}
		if u.TotalTokens == 0 {
			u.TotalTokens = quotamath.EffectiveTokenTotal(u.PromptTokens, u.CompletionTokens, 0)
		}
		if u.EffectiveTotal() > 0 {
			info.usage = u
			info.hasUsage = true
		}
	}

	for _, ch := range parsed.Choices {
		if ch.FinishReason != nil && strings.TrimSpace(*ch.FinishReason) != "" {
			info.hasFinishReason = true
		}
		if n := int64(len(ch.Text)); n > 0 {
			info.contentBytes = quotamath.SaturatingAddNonNegative(info.contentBytes, n)
		}
		if ch.Delta == nil {
			continue
		}
		deltaBytes := int64(len(ch.Delta.Content)) +
			int64(len(ch.Delta.ReasoningContent)) +
			int64(len(ch.Delta.Reasoning)) +
			int64(len(ch.Delta.Refusal))
		for _, tc := range ch.Delta.ToolCalls {
			if tc.Function != nil {
				deltaBytes = quotamath.SaturatingAddNonNegative(deltaBytes, int64(len(tc.Function.Name)))
				deltaBytes = quotamath.SaturatingAddNonNegative(deltaBytes, int64(len(tc.Function.Arguments)))
			}
		}
		if ch.Delta.FunctionCall != nil {
			deltaBytes = quotamath.SaturatingAddNonNegative(deltaBytes, int64(len(ch.Delta.FunctionCall.Name)))
			deltaBytes = quotamath.SaturatingAddNonNegative(deltaBytes, int64(len(ch.Delta.FunctionCall.Arguments)))
		}
		if deltaBytes > 0 {
			info.contentBytes = quotamath.SaturatingAddNonNegative(info.contentBytes, deltaBytes)
		}
	}

	return info
}

func bytesToConservativeTokens(byteCount int64) int64 {
	if byteCount <= 0 {
		return 1
	}
	q := byteCount / 4
	if byteCount%4 != 0 {
		return quotamath.SaturatingAddNonNegative(q, 1)
	}
	if q < 1 {
		return 1
	}
	return q
}

func estimateFallbackStreamUsage(promptBytes, outputBytes int64) TokenUsage {
	promptTokens := bytesToConservativeTokens(promptBytes)
	completionTokens := bytesToConservativeTokens(outputBytes)
	return TokenUsage{
		PromptTokens:     promptTokens,
		CompletionTokens: completionTokens,
		TotalTokens:      quotamath.SaturatingAddNonNegative(promptTokens, completionTokens),
	}
}

func finalizeStreamUsage(usage TokenUsage, promptBytes, contentBytes, sseDataBytes int64) TokenUsage {
	if usage.EffectiveTotal() > 0 {
		return usage
	}
	outputBytes := contentBytes
	if outputBytes <= 0 {
		outputBytes = sseDataBytes
	}
	return estimateFallbackStreamUsage(promptBytes, outputBytes)
}

func parseSSEUsageLine(line []byte) (TokenUsage, bool) {
	info := inspectSSELine(line)
	return info.usage, info.hasUsage
}

func readBoundedSSELine(reader *bufio.Reader, maxBytes int) ([]byte, error) {
	if maxBytes <= 0 {
		maxBytes = maxSSELineBytes
	}
	frag, err := reader.ReadSlice('\n')
	if !errors.Is(err, bufio.ErrBufferFull) {
		if len(frag) > maxBytes {
			return nil, fmt.Errorf("%w (%d bytes)", ErrSSELineTooLarge, maxBytes)
		}
		return frag, err
	}
	if len(frag) > maxBytes {
		return nil, fmt.Errorf("%w (%d bytes)", ErrSSELineTooLarge, maxBytes)
	}
	buf := make([]byte, 0, min(len(frag)*2, maxBytes))
	buf = append(buf, frag...)
	for {
		frag, err = reader.ReadSlice('\n')
		if len(buf)+len(frag) > maxBytes {
			return nil, fmt.Errorf("%w (%d bytes)", ErrSSELineTooLarge, maxBytes)
		}
		buf = append(buf, frag...)
		if !errors.Is(err, bufio.ErrBufferFull) {
			return buf, err
		}
	}
}

func (p *Pool) streamSSEResponse(resp *http.Response, w http.ResponseWriter, nodeID string, dispatchStart time.Time) (TokenUsage, time.Duration, bool, error) {
	return p.streamSSEResponseWithAccounting(context.Background(), nil, resp, w, nodeID, dispatchStart, 0)
}

func (p *Pool) streamSSEResponseWithAccounting(clientCtx context.Context, guard *upstreamStreamGuard, resp *http.Response, w http.ResponseWriter, nodeID string, dispatchStart time.Time, promptBytes int64) (TokenUsage, time.Duration, bool, error) {
	reader := sseReaderPool.Get().(*bufio.Reader)
	reader.Reset(resp.Body)
	defer func() {
		reader.Reset(nil)
		sseReaderPool.Put(reader)
	}()

	// Read the first SSE line/chunk before committing response headers so an
	// upstream crash or oversized line before the first byte can still trigger clean failover.
	firstChunk, firstErr := readBoundedSSELine(reader, maxSSELineBytes)
	if len(firstChunk) == 0 && firstErr != nil {
		return TokenUsage{}, 0, false, firstErr
	}

	ttft := p.now().Sub(dispatchStart)
	ct := resp.Header.Get("Content-Type")
	if ct == "" {
		ct = "text/event-stream"
	}

	rc := http.NewResponseController(w)
	writeTimeout := p.cfg.SSEWriteTimeout
	if writeTimeout <= 0 {
		writeTimeout = defaultSSEWriteTimeout
	}
	deadlineSupported := true
	setWriteDeadline := func() error {
		if !deadlineSupported {
			return nil
		}
		if err := rc.SetWriteDeadline(time.Now().Add(writeTimeout)); err != nil {
			if errors.Is(err, http.ErrNotSupported) {
				deadlineSupported = false
				return nil
			}
			return &clientWriteError{err: err}
		}
		return nil
	}

	w.Header().Set("Content-Type", ct)
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.Header().Set("X-Linger-Pool-Node", nodeID)
	if err := setWriteDeadline(); err != nil {
		return TokenUsage{}, ttft, false, err
	}
	w.WriteHeader(resp.StatusCode)
	defer func() {
		if deadlineSupported {
			_ = rc.SetWriteDeadline(time.Time{})
		}
	}()

	flusher, canFlush := w.(http.Flusher)
	var (
		usage                TokenUsage
		streamedContentBytes int64
		streamedSSEDataBytes int64
		finishObserved       bool
		clientDisconnected   bool
		clientErr            error
		drainedBytes         int64
	)

	observeChunk := func(chunk []byte, countOutput bool) bool {
		info := inspectSSELine(chunk)
		if info.hasUsage {
			usage = info.usage
		}
		if info.hasFinishReason {
			finishObserved = true
			if guard != nil {
				guard.MarkFinishReason()
			}
		}
		if countOutput {
			if info.contentBytes > 0 {
				streamedContentBytes = quotamath.SaturatingAddNonNegative(streamedContentBytes, info.contentBytes)
			}
			if info.dataBytes > 0 {
				streamedSSEDataBytes = quotamath.SaturatingAddNonNegative(streamedSSEDataBytes, info.dataBytes)
			}
		}
		return info.done
	}

	writeChunk := func(chunk []byte) error {
		if len(chunk) == 0 {
			return nil
		}
		if clientCtx.Err() != nil {
			return clientCtx.Err()
		}
		if err := setWriteDeadline(); err != nil {
			return err
		}
		if _, err := w.Write(chunk); err != nil {
			return &clientWriteError{err: err}
		}
		if canFlush {
			flusher.Flush()
		}
		return nil
	}

	handleChunk := func(chunk []byte) (bool, error) {
		if len(chunk) == 0 {
			return false, nil
		}
		if clientDisconnected {
			drainedBytes += int64(len(chunk))
			sawDone := observeChunk(chunk, false)
			if usage.EffectiveTotal() > 0 || sawDone || drainedBytes >= maxStreamUsageDrainBytes {
				if guard != nil {
					guard.CancelUpstream()
				}
				return true, clientErr
			}
			return false, nil
		}

		wasFinishObserved := finishObserved
		sawDone := observeChunk(chunk, true)
		if writeErr := writeChunk(chunk); writeErr != nil {
			if finishObserved && usage.EffectiveTotal() == 0 && !sawDone {
				clientDisconnected = true
				clientErr = writeErr
				if wasFinishObserved {
					drainedBytes += int64(len(chunk))
					if drainedBytes >= maxStreamUsageDrainBytes {
						if guard != nil {
							guard.CancelUpstream()
						}
						return true, clientErr
					}
				}
				if guard != nil {
					guard.BeginUsageDrain()
				}
				return false, nil
			}
			if guard != nil {
				guard.CancelUpstream()
			}
			return true, writeErr
		}
		return false, nil
	}

	if stop, err := handleChunk(firstChunk); stop {
		return finalizeStreamUsage(usage, promptBytes, streamedContentBytes, streamedSSEDataBytes), ttft, true, err
	}
	if firstErr != nil {
		if clientDisconnected {
			return finalizeStreamUsage(usage, promptBytes, streamedContentBytes, streamedSSEDataBytes), ttft, true, clientErr
		}
		if errors.Is(firstErr, io.EOF) {
			return finalizeStreamUsage(usage, promptBytes, streamedContentBytes, streamedSSEDataBytes), ttft, true, nil
		}
		return finalizeStreamUsage(usage, promptBytes, streamedContentBytes, streamedSSEDataBytes), ttft, true, firstErr
	}

	for {
		if !clientDisconnected && clientCtx.Err() != nil {
			if !finishObserved || usage.EffectiveTotal() > 0 {
				if guard != nil {
					guard.CancelUpstream()
				}
				return finalizeStreamUsage(usage, promptBytes, streamedContentBytes, streamedSSEDataBytes), ttft, true, clientCtx.Err()
			}
			clientDisconnected = true
			clientErr = clientCtx.Err()
			if guard != nil {
				guard.BeginUsageDrain()
			}
		}

		lineLimit := maxSSELineBytes
		if clientDisconnected {
			remaining := maxStreamUsageDrainBytes - drainedBytes
			if remaining <= 0 {
				if guard != nil {
					guard.CancelUpstream()
				}
				return finalizeStreamUsage(usage, promptBytes, streamedContentBytes, streamedSSEDataBytes), ttft, true, clientErr
			}
			lineLimit = min(maxSSELineBytes, int(remaining))
		}

		chunk, err := readBoundedSSELine(reader, lineLimit)
		if len(chunk) > 0 {
			if stop, stopErr := handleChunk(chunk); stop {
				return finalizeStreamUsage(usage, promptBytes, streamedContentBytes, streamedSSEDataBytes), ttft, true, stopErr
			}
		}
		if err != nil {
			if clientDisconnected {
				return finalizeStreamUsage(usage, promptBytes, streamedContentBytes, streamedSSEDataBytes), ttft, true, clientErr
			}
			if errors.Is(err, io.EOF) {
				return finalizeStreamUsage(usage, promptBytes, streamedContentBytes, streamedSSEDataBytes), ttft, true, nil
			}
			return finalizeStreamUsage(usage, promptBytes, streamedContentBytes, streamedSSEDataBytes), ttft, true, err
		}
	}
}
