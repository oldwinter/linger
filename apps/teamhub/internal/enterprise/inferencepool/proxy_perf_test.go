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
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type discardResponseWriter struct {
	hdr http.Header
}

func (d *discardResponseWriter) Header() http.Header {
	if d.hdr == nil {
		d.hdr = make(http.Header)
	}
	return d.hdr
}

func (d *discardResponseWriter) Write(p []byte) (int, error) {
	return len(p), nil
}

func (d *discardResponseWriter) WriteHeader(int) {}

func (d *discardResponseWriter) Flush() {}

func makeBenchChatPayload(sizeBytes int) []byte {
	blob := strings.Repeat("A", sizeBytes)
	payload := map[string]any{
		"model":  "qwen3-32b",
		"stream": true,
		"messages": []map[string]any{
			{"role": "system", "content": "You are a helpful enterprise assistant."},
			{
				"role": "user",
				"content": []map[string]any{
					{"type": "text", "text": "Analyze this attached document payload."},
					{"type": "image_url", "image_url": map[string]any{"url": "data:image/png;base64," + blob}},
				},
			},
		},
		"tools": []map[string]any{
			{
				"type": "function",
				"function": map[string]any{
					"name":        "search_docs",
					"description": "Search internal documentation.",
					"parameters": map[string]any{
						"type": "object",
						"properties": map[string]any{
							"query": map[string]any{"type": "string"},
						},
					},
				},
			},
		},
		"temperature": 0.2,
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		panic(err)
	}
	return raw
}

func BenchmarkRewriteStreamPayload(b *testing.B) {
	for _, tc := range []struct {
		name string
		size int
	}{
		{name: "1MiB", size: 1 << 20},
		{name: "4MiB", size: 4 << 20},
	} {
		raw := makeBenchChatPayload(tc.size)
		b.Run(tc.name, func(b *testing.B) {
			b.ReportAllocs()
			b.SetBytes(int64(len(raw)))
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				model, stream, out, err := prepareChatRequest(raw)
				if err != nil || !stream || model != "qwen3-32b" || len(out) == 0 {
					b.Fatalf("prepareChatRequest failed: model=%q stream=%v len=%d err=%v", model, stream, len(out), err)
				}
			}
		})
	}
}

func BenchmarkStreamSSEResponse(b *testing.B) {
	var sseBuf bytes.Buffer
	for i := 0; i < 200; i++ {
		fmt.Fprintf(&sseBuf, "data: {\"id\":\"cmpl-bench\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"token-%04d \"}}]}\n\n", i)
	}
	sseBuf.WriteString("data: {\"id\":\"cmpl-bench\",\"object\":\"chat.completion.chunk\",\"choices\":[],\"usage\":{\"prompt_tokens\":120,\"completion_tokens\":200,\"total_tokens\":320}}\n\n")
	sseBuf.WriteString("data: [DONE]\n\n")
	sseBytes := sseBuf.Bytes()

	pool := NewPool(Config{
		Clock: func() time.Time { return time.Unix(1700000000, 0) },
	})
	dispatchStart := time.Unix(1700000000, 0)

	b.ReportAllocs()
	b.SetBytes(int64(len(sseBytes)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		resp := &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
			Body:       io.NopCloser(bytes.NewReader(sseBytes)),
		}
		w := &discardResponseWriter{}
		usage, _, wrote, err := pool.streamSSEResponse(resp, w, "node-bench", dispatchStart)
		if err != nil || !wrote || usage.TotalTokens != 320 {
			b.Fatalf("streamSSEResponse failed: usage=%+v wrote=%v err=%v", usage, wrote, err)
		}
	}
}

type endlessNoNewlineReader struct {
	remaining int64
	readTotal atomic.Int64
}

func (r *endlessNoNewlineReader) Read(p []byte) (int, error) {
	if r.remaining <= 0 {
		return 0, io.EOF
	}
	n := len(p)
	if int64(n) > r.remaining {
		n = int(r.remaining)
	}
	for i := 0; i < n; i++ {
		p[i] = 'x'
	}
	r.remaining -= int64(n)
	r.readTotal.Add(int64(n))
	return n, nil
}

func TestReadBoundedSSELineLimitsAndMultiChunk(t *testing.T) {
	t.Parallel()

	// Multi-chunk line exceeding the 32 KiB bufio buffer but within limit succeeds.
	longLine := strings.Repeat("a", 96*1024) + "\n"
	br := bufio.NewReaderSize(strings.NewReader(longLine), 32*1024)
	got, err := readBoundedSSELine(br, 128*1024)
	if err != nil {
		t.Fatalf("readBoundedSSELine within limit: %v", err)
	}
	if string(got) != longLine {
		t.Fatalf("line mismatch: len=%d want %d", len(got), len(longLine))
	}

	// Oversized newline-free stream fails immediately at the cap without reading 100 MiB.
	src := &endlessNoNewlineReader{remaining: 100 << 20}
	brOver := bufio.NewReaderSize(src, 32*1024)
	_, err = readBoundedSSELine(brOver, 256*1024)
	if !errors.Is(err, ErrSSELineTooLarge) {
		t.Fatalf("expected ErrSSELineTooLarge, got %v", err)
	}
	if gotRead := src.readTotal.Load(); gotRead > 512*1024 {
		t.Fatalf("read too much from oversized stream: %d bytes (limit 256 KiB)", gotRead)
	}
}

func TestOversizedSSELinePreAndMidStreamHealthAccounting(t *testing.T) {
	t.Parallel()

	// 1. Pre-first-byte oversized line (> 4 MiB without newline) fails over cleanly and marks bad node failed.
	oversizedFirstSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		chunk := bytes.Repeat([]byte("A"), 64*1024)
		for written := 0; written < maxSSELineBytes+128*1024; written += len(chunk) {
			if _, err := w.Write(chunk); err != nil {
				return
			}
		}
	}))
	t.Cleanup(oversizedFirstSrv.Close)

	healthySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\n")
		_, _ = io.WriteString(w, "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":4,\"total_tokens\":7}}\n\n")
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
	}))
	t.Cleanup(healthySrv.Close)

	pool := NewPool(Config{
		CircuitFailureThreshold: 1,
		MaxFailoverAttempts:     2,
	})
	_ = pool.RegisterNode(NodeConfig{
		ID:             "a-oversized-first",
		Kind:           NodeKindVLLM,
		BaseURL:        oversizedFirstSrv.URL,
		MaxConcurrency: 2,
		Weight:         2.0,
		Models:         []string{"m-sse"},
		Enabled:        true,
	})
	_ = pool.RegisterNode(NodeConfig{
		ID:             "b-healthy-backup",
		Kind:           NodeKindVLLM,
		BaseURL:        healthySrv.URL,
		MaxConcurrency: 2,
		Weight:         1.0,
		Models:         []string{"m-sse"},
		Enabled:        true,
	})

	reqBody := []byte(`{"model":"m-sse","stream":true,"messages":[{"role":"user","content":"hi"}]}`)
	rec := httptest.NewRecorder()
	metrics, err := pool.ProxyChatCompletions(context.Background(), CallerContext{AccountID: "u1"}, reqBody, rec)
	if err != nil {
		t.Fatalf("expected clean failover after oversized first SSE line, got err=%v", err)
	}
	if metrics.NodeID != "b-healthy-backup" || metrics.FailoverAttempts != 1 {
		t.Fatalf("unexpected failover metrics: %+v", metrics)
	}
	badSnap, _ := pool.GetNode("a-oversized-first")
	if badSnap.CircuitState != CircuitOpen || badSnap.ActiveSlots != 0 {
		t.Fatalf("expected oversized node circuit open with 0 active slots, got %+v", badSnap)
	}

	// 2. Mid-stream oversized line (after first valid chunk written) records node failure (NOT success),
	// releases slotLease, and HandleChatCompletions does not append JSON error onto SSE body.
	midOversizedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n")
		if flusher != nil {
			flusher.Flush()
		}
		chunk := bytes.Repeat([]byte("B"), 64*1024)
		for written := 0; written < maxSSELineBytes+128*1024; written += len(chunk) {
			if _, err := w.Write(chunk); err != nil {
				return
			}
		}
	}))
	t.Cleanup(midOversizedSrv.Close)

	poolMid := NewPool(Config{
		CircuitFailureThreshold: 1,
		MaxFailoverAttempts:     1,
	})
	_ = poolMid.RegisterNode(NodeConfig{
		ID:             "mid-bad",
		Kind:           NodeKindVLLM,
		BaseURL:        midOversizedSrv.URL,
		MaxConcurrency: 1,
		Models:         []string{"m-mid"},
		Enabled:        true,
	})

	recMid := httptest.NewRecorder()
	_, err = poolMid.ProxyChatCompletions(context.Background(), CallerContext{AccountID: "u2"}, []byte(`{"model":"m-mid","stream":true}`), recMid)
	if !errors.Is(err, ErrSSELineTooLarge) {
		t.Fatalf("expected ErrSSELineTooLarge on mid-stream overflow, got %v", err)
	}
	midSnap, _ := poolMid.GetNode("mid-bad")
	if midSnap.CircuitState != CircuitOpen || midSnap.ConsecutiveFailures != 1 || midSnap.ActiveSlots != 0 {
		t.Fatalf("mid-stream upstream error must record failure and release slot, got %+v", midSnap)
	}

	// Verify HandleChatCompletions does not corrupt SSE body with JSON error when headers already sent.
	poolHTTP := NewPool(Config{CircuitFailureThreshold: 2, MaxFailoverAttempts: 1})
	_ = poolHTTP.RegisterNode(NodeConfig{
		ID:             "mid-bad-http",
		Kind:           NodeKindVLLM,
		BaseURL:        midOversizedSrv.URL,
		MaxConcurrency: 1,
		Models:         []string{"m-mid"},
		Enabled:        true,
	})
	httpReq := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"m-mid","stream":true}`))
	httpReq.Header.Set("X-Linger-Account-ID", "u3")
	httpRec := httptest.NewRecorder()
	poolHTTP.Handler().ServeHTTP(httpRec, httpReq)
	if httpRec.Code != http.StatusOK {
		t.Fatalf("expected committed HTTP 200 status, got %d", httpRec.Code)
	}
	if strings.Contains(httpRec.Body.String(), ErrCodeUpstreamFailed) {
		t.Fatalf("HandleChatCompletions appended JSON error onto committed SSE stream: %s", httpRec.Body.String())
	}
}

type stalledDeadlineWriter struct {
	mu            sync.Mutex
	hdr           http.Header
	status        int
	deadlines     []time.Time
	failOnWriteAt int
	writeCount    int
}

func (w *stalledDeadlineWriter) Header() http.Header {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.hdr == nil {
		w.hdr = make(http.Header)
	}
	return w.hdr
}

func (w *stalledDeadlineWriter) WriteHeader(code int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.status = code
}

func (w *stalledDeadlineWriter) SetWriteDeadline(deadline time.Time) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.deadlines = append(w.deadlines, deadline)
	return nil
}

func (w *stalledDeadlineWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	w.writeCount++
	n := w.writeCount
	failAt := w.failOnWriteAt
	w.mu.Unlock()
	if failAt > 0 && n >= failAt {
		return 0, os.ErrDeadlineExceeded
	}
	return len(p), nil
}

func (w *stalledDeadlineWriter) Flush() {}

func TestStreamSSEWriteDeadlineAndStalledClientReleasesSlot(t *testing.T) {
	t.Parallel()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)
		for i := 0; i < 5; i++ {
			_, _ = fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"content\":\"c%d\"}}]}\n\n", i)
			if flusher != nil {
				flusher.Flush()
			}
		}
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
	}))
	t.Cleanup(srv.Close)

	pool := NewPool(Config{
		CircuitFailureThreshold: 1,
		SSEWriteTimeout:         50 * time.Millisecond,
	})
	_ = pool.RegisterNode(NodeConfig{
		ID:             "healthy-node",
		Kind:           NodeKindOMLX,
		BaseURL:        srv.URL,
		MaxConcurrency: 1,
		Models:         []string{"m-stall"},
		Enabled:        true,
	})

	sw := &stalledDeadlineWriter{failOnWriteAt: 2}
	_, err := pool.ProxyChatCompletions(context.Background(), CallerContext{AccountID: "slow-client"}, []byte(`{"model":"m-stall","stream":true}`), sw)
	if !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("expected deadline exceeded error from stalled writer, got %v", err)
	}

	sw.mu.Lock()
	deadlines := append([]time.Time(nil), sw.deadlines...)
	sw.mu.Unlock()
	if len(deadlines) < 3 {
		t.Fatalf("expected SetWriteDeadline to be called before header/writes and cleared on exit, got %d calls", len(deadlines))
	}
	if deadlines[0].IsZero() || deadlines[1].IsZero() {
		t.Fatalf("expected non-zero write deadlines before writes, got %v", deadlines)
	}
	if !deadlines[len(deadlines)-1].IsZero() {
		t.Fatalf("expected zero deadline cleanup on exit, got %v", deadlines[len(deadlines)-1])
	}

	// Upstream node must NOT be penalized for a stalled downstream client, and its slot must be released.
	snap, _ := pool.GetNode("healthy-node")
	if snap.ActiveSlots != 0 {
		t.Fatalf("expected 0 active slots after stalled client disconnect, got %d", snap.ActiveSlots)
	}
	if snap.ConsecutiveFailures != 0 || snap.CircuitState != CircuitClosed {
		t.Fatalf("stalled downstream client must not trip upstream node circuit: %+v", snap)
	}
}

func TestPrepareChatRequestRawMessagePreservation(t *testing.T) {
	t.Parallel()

	// Non-streaming returns original slice untouched.
	nonStream := []byte(`{"model":"qwen3-32b","messages":[{"role":"user","content":"hi"}]}`)
	model, stream, out, err := prepareChatRequest(nonStream)
	if err != nil || stream || model != "qwen3-32b" || !bytes.Equal(out, nonStream) {
		t.Fatalf("non-stream unexpected: model=%q stream=%v err=%v", model, stream, err)
	}

	// Streaming already having stream_options.include_usage=true returns original slice zero-copy.
	alreadyIncluded := []byte(`{"model":"qwen3-32b","stream":true,"stream_options":{"include_usage":true,"custom":"keep"},"seed":9007199254740993}`)
	model, stream, out, err = prepareChatRequest(alreadyIncluded)
	if err != nil || !stream || model != "qwen3-32b" || !bytes.Equal(out, alreadyIncluded) {
		t.Fatalf("already-included unexpected: model=%q stream=%v out=%s err=%v", model, stream, out, err)
	}

	// Streaming without include_usage injects it while preserving nested raw JSON and 64-bit integer precision.
	needsInject := []byte(`{"model":"qwen3-32b","stream":true,"stream_options":{"custom":"keep"},"meta":{"big_id":9007199254740993}}`)
	model, stream, out, err = prepareChatRequest(needsInject)
	if err != nil || !stream || model != "qwen3-32b" {
		t.Fatalf("needs-inject failed: model=%q stream=%v err=%v", model, stream, err)
	}
	if !bytes.Contains(out, []byte(`"big_id":9007199254740993`)) {
		t.Fatalf("64-bit integer precision was altered: %s", out)
	}
	if !bytes.Contains(out, []byte(`"include_usage":true`)) || !bytes.Contains(out, []byte(`"custom":"keep"`)) {
		t.Fatalf("stream_options not merged properly: %s", out)
	}

	// Invalid null / missing model inputs fail with ErrInvalidRequest.
	for _, bad := range [][]byte{[]byte(`null`), []byte(`{}`), []byte(`{"model":123}`)} {
		if _, _, _, err := prepareChatRequest(bad); !errors.Is(err, ErrInvalidRequest) {
			t.Fatalf("prepareChatRequest(%s): err=%v, want ErrInvalidRequest", bad, err)
		}
	}
}

func TestMemoryQuotaStoreReadOnlyGetUsageAndRolloverPrune(t *testing.T) {
	t.Parallel()

	var clockMu sync.Mutex
	now := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	store := NewMemoryQuotaStore(func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	})

	// Read-only GetUsage must never insert entries into accounts map.
	for i := 0; i < 100; i++ {
		snap := store.GetUsage(context.Background(), fmt.Sprintf("ghost-%d", i))
		if snap.DailyRequests != 0 || snap.MonthlyRequests != 0 {
			t.Fatalf("unexpected non-zero usage for unknown account: %+v", snap)
		}
	}
	store.mu.Lock()
	afterReads := len(store.accounts)
	store.mu.Unlock()
	if afterReads != 0 {
		t.Fatalf("GetUsage mutated accounts map: len=%d, want 0", afterReads)
	}

	// Reserve for two accounts on Day 1: acct-active keeps usage, acct-released rolls back.
	q := EffectiveQuota{DailyRequestLimit: 10, MonthlyRequestLimit: 100}
	resActive, err := store.CheckAndReserve(context.Background(), "acct-active", q, 0)
	if err != nil {
		t.Fatalf("reserve acct-active: %v", err)
	}
	_ = store.CommitUsage(context.Background(), resActive, TokenUsage{TotalTokens: 42})

	resReleased, err := store.CheckAndReserve(context.Background(), "acct-released", q, 0)
	if err != nil {
		t.Fatalf("reserve acct-released: %v", err)
	}
	_ = store.ReleaseReservation(context.Background(), resReleased)

	// Advance to Day 2 (same month): acct-released (zero monthly counters) is pruned on write,
	// while acct-active keeps its monthly counters intact.
	clockMu.Lock()
	now = time.Date(2026, 12, 16, 1, 0, 0, 0, time.UTC)
	clockMu.Unlock()

	if _, err := store.CheckAndReserve(context.Background(), "acct-day2", q, 0); err != nil {
		t.Fatalf("reserve acct-day2: %v", err)
	}
	store.mu.Lock()
	_, releasedStillThere := store.accounts["acct-released"]
	_, activeStillThere := store.accounts["acct-active"]
	store.mu.Unlock()
	if releasedStillThere {
		t.Fatal("expected zero-monthly stale day entry acct-released to be pruned")
	}
	if !activeStillThere {
		t.Fatal("expected acct-active with same-month usage to remain")
	}
	activeSnap := store.GetUsage(context.Background(), "acct-active")
	if activeSnap.DailyRequests != 0 || activeSnap.MonthlyRequests != 1 || activeSnap.MonthlyTokens != 42 {
		t.Fatalf("unexpected rolled-over day snapshot for acct-active: %+v", activeSnap)
	}

	// Advance to next UTC month: all prior-month accounts are pruned on next write.
	clockMu.Lock()
	now = time.Date(2027, 1, 1, 0, 5, 0, 0, time.UTC)
	clockMu.Unlock()

	if _, err := store.CheckAndReserve(context.Background(), "acct-jan", q, 0); err != nil {
		t.Fatalf("reserve acct-jan: %v", err)
	}
	store.mu.Lock()
	finalLen := len(store.accounts)
	_, janPresent := store.accounts["acct-jan"]
	store.mu.Unlock()
	if finalLen != 1 || !janPresent {
		t.Fatalf("expected only acct-jan after month rollover prune, got len=%d", finalLen)
	}
}
