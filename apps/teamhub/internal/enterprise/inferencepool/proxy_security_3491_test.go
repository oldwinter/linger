package inferencepool

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// ctxCheckingQuotaStore wraps MemoryQuotaStore and fails CommitUsage or
// ReleaseReservation if invoked with an already-canceled context.
type ctxCheckingQuotaStore struct {
	*MemoryQuotaStore
	commitCtxCanceled  atomic.Int64
	releaseCtxCanceled atomic.Int64
	commitCalls        atomic.Int64
}

func (s *ctxCheckingQuotaStore) CommitUsage(ctx context.Context, res QuotaReservation, usage TokenUsage) error {
	s.commitCalls.Add(1)
	if ctx == nil || ctx.Err() != nil {
		s.commitCtxCanceled.Add(1)
		if ctx != nil {
			return ctx.Err()
		}
		return context.Canceled
	}
	return s.MemoryQuotaStore.CommitUsage(ctx, res, usage)
}

func (s *ctxCheckingQuotaStore) ReleaseReservation(ctx context.Context, res QuotaReservation) error {
	if ctx == nil || ctx.Err() != nil {
		s.releaseCtxCanceled.Add(1)
		if ctx != nil {
			return ctx.Err()
		}
		return context.Canceled
	}
	return s.MemoryQuotaStore.ReleaseReservation(ctx, res)
}

// streamAndDisconnectOnSubstring sends a real TCP streaming request to poolURL,
// reads SSE lines until matchSubstr appears, and immediately tears down the
// client TCP connection without waiting for trailing usage or [DONE].
func streamAndDisconnectOnSubstring(t *testing.T, poolURL, accountID, body, matchSubstr string) (int, string) {
	t.Helper()
	transport := &http.Transport{DisableKeepAlives: true}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport}

	reqCtx, cancel := context.WithCancel(context.Background())
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, poolURL+"/v1/chat/completions", strings.NewReader(body))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Linger-Account-ID", accountID)
	req.Header.Set("X-Linger-Role", "member")

	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("client.Do: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp.StatusCode, string(raw)
	}

	var collected strings.Builder
	reader := bufio.NewReader(resp.Body)
	for {
		line, readErr := reader.ReadString('\n')
		if line != "" {
			collected.WriteString(line)
			if matchSubstr != "" && strings.Contains(line, matchSubstr) {
				cancel()
				_ = resp.Body.Close()
				transport.CloseIdleConnections()
				return resp.StatusCode, collected.String()
			}
		}
		if readErr != nil {
			_ = resp.Body.Close()
			return resp.StatusCode, collected.String()
		}
	}
}

func waitDone(t *testing.T, ch <-chan struct{}, label string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for %s", label)
	}
}

func TestStreamFinishReasonEarlyDisconnectCapturesTrailingUsage3491(t *testing.T) {
	t.Parallel()

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)

		_, _ = io.WriteString(w, "data: {\"id\":\"cmpl-1\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"hello world\"}}]}\n\n")
		if flusher != nil {
			flusher.Flush()
		}
		_, _ = io.WriteString(w, "data: {\"id\":\"cmpl-1\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
		if flusher != nil {
			flusher.Flush()
		}

		// Simulate realistic upstream delay before emitting the trailing usage chunk.
		select {
		case <-time.After(25 * time.Millisecond):
		case <-r.Context().Done():
			return
		}
		_, _ = io.WriteString(w, "data: {\"id\":\"cmpl-1\",\"choices\":[],\"usage\":{\"prompt_tokens\":400,\"completion_tokens\":600,\"total_tokens\":1000}}\n\n")
		if flusher != nil {
			flusher.Flush()
		}
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
		if flusher != nil {
			flusher.Flush()
		}
	}))
	t.Cleanup(upstream.Close)

	quotaStore := &ctxCheckingQuotaStore{MemoryQuotaStore: NewMemoryQuotaStore(nil)}
	var (
		cbMu            sync.Mutex
		cbMetrics       []CompletionMetrics
		cbCtxCanceled   atomic.Int64
		handlerFinished = make(chan struct{}, 8)
	)
	pool := NewPool(Config{
		QuotaStore: quotaStore,
		QuotaPolicies: QuotaPolicies{
			OrgDefault: QuotaRule{
				DailyTokenLimit: Int64Ptr(100),
				MaxConcurrency:  IntPtr(4),
			},
		},
		UsageCallback: func(ctx context.Context, m CompletionMetrics) {
			if ctx == nil || ctx.Err() != nil {
				cbCtxCanceled.Add(1)
			}
			cbMu.Lock()
			cbMetrics = append(cbMetrics, m)
			cbMu.Unlock()
		},
	})
	if err := pool.RegisterNode(NodeConfig{
		ID:             "node-usage-grace",
		Kind:           NodeKindVLLM,
		BaseURL:        upstream.URL,
		MaxConcurrency: 4,
		Models:         []string{"qwen3-32b"},
		Enabled:        true,
	}); err != nil {
		t.Fatalf("RegisterNode: %v", err)
	}

	poolSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() { handlerFinished <- struct{}{} }()
		pool.Handler().ServeHTTP(w, r)
	}))
	t.Cleanup(poolSrv.Close)

	reqBody := `{"model":"qwen3-32b","stream":true,"messages":[{"role":"user","content":"say hi"}]}`
	status1, seen1 := streamAndDisconnectOnSubstring(t, poolSrv.URL, "acct-grace", reqBody, `"finish_reason":"stop"`)
	if status1 != http.StatusOK || !strings.Contains(seen1, `"finish_reason":"stop"`) {
		t.Fatalf("first streaming call failed: status=%d seen=%q", status1, seen1)
	}
	waitDone(t, handlerFinished, "first handler completion")

	// Authoritative trailing usage (1000 tokens) must be captured despite early TCP close.
	snap := quotaStore.GetUsage(context.Background(), "acct-grace")
	if snap.DailyTokens != 1000 || snap.DailyRequests != 1 {
		t.Fatalf("expected DailyTokens=1000 DailyRequests=1 after finish_reason disconnect, got %+v", snap)
	}
	if quotaStore.commitCtxCanceled.Load() != 0 || cbCtxCanceled.Load() != 0 {
		t.Fatalf("commit/callback received canceled ctx: commitCanceled=%d cbCanceled=%d",
			quotaStore.commitCtxCanceled.Load(), cbCtxCanceled.Load())
	}
	cbMu.Lock()
	if len(cbMetrics) != 1 || cbMetrics[0].Usage.TotalTokens != 1000 {
		cbMu.Unlock()
		t.Fatalf("unexpected UsageCallback metrics: %+v", cbMetrics)
	}
	cbMu.Unlock()

	nodeSnap, _ := pool.GetNode("node-usage-grace")
	if nodeSnap.ActiveSlots != 0 || nodeSnap.ConsecutiveFailures != 0 || nodeSnap.CircuitState != CircuitClosed {
		t.Fatalf("unexpected node state after client early disconnect: %+v", nodeSnap)
	}

	// Second request must now be rejected with 429 QUOTA_EXCEEDED (1000 >= DailyTokenLimit 100).
	status2, body2 := streamAndDisconnectOnSubstring(t, poolSrv.URL, "acct-grace", reqBody, "")
	waitDone(t, handlerFinished, "second handler completion")
	if status2 != http.StatusTooManyRequests || !strings.Contains(body2, ErrCodeQuotaExceeded) {
		t.Fatalf("second request after 1000/100 tokens: status=%d body=%s, want 429 QUOTA_EXCEEDED", status2, body2)
	}
}

func TestStreamFinishReasonDisconnectOmittedStalledAndFloodedUsageFallback3491(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name    string
		handler func(w http.ResponseWriter, r *http.Request)
	}{
		{
			name: "upstream_omits_usage_and_sends_done",
			handler: func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "text/event-stream")
				w.WriteHeader(http.StatusOK)
				flusher, _ := w.(http.Flusher)
				payload := strings.Repeat("token ", 90)
				_, _ = fmt.Fprintf(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":%q}}]}\n\n", payload)
				_, _ = io.WriteString(w, "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
				if flusher != nil {
					flusher.Flush()
				}
				_, _ = io.WriteString(w, "data: [DONE]\n\n")
				if flusher != nil {
					flusher.Flush()
				}
			},
		},
		{
			name: "upstream_stalls_without_usage_until_grace_timeout",
			handler: func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "text/event-stream")
				w.WriteHeader(http.StatusOK)
				flusher, _ := w.(http.Flusher)
				payload := strings.Repeat("stall ", 90)
				_, _ = fmt.Fprintf(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":%q}}]}\n\n", payload)
				_, _ = io.WriteString(w, "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
				if flusher != nil {
					flusher.Flush()
				}
				<-r.Context().Done()
			},
		},
		{
			name: "upstream_floods_over_64kib_after_finish_reason_without_usage",
			handler: func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "text/event-stream")
				w.WriteHeader(http.StatusOK)
				flusher, _ := w.(http.Flusher)
				payload := strings.Repeat("flood ", 90)
				_, _ = fmt.Fprintf(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":%q}}]}\n\n", payload)
				_, _ = io.WriteString(w, "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
				if flusher != nil {
					flusher.Flush()
				}
				padLine := ": " + strings.Repeat("x", 4096) + "\n"
				for i := 0; i < 64; i++ {
					if r.Context().Err() != nil {
						return
					}
					if _, err := io.WriteString(w, padLine); err != nil {
						return
					}
					if flusher != nil {
						flusher.Flush()
					}
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			upstream := httptest.NewServer(http.HandlerFunc(tc.handler))
			t.Cleanup(upstream.Close)

			quotaStore := &ctxCheckingQuotaStore{MemoryQuotaStore: NewMemoryQuotaStore(nil)}
			handlerFinished := make(chan struct{}, 8)
			pool := NewPool(Config{
				QuotaStore: quotaStore,
				QuotaPolicies: QuotaPolicies{
					OrgDefault: QuotaRule{
						DailyTokenLimit: Int64Ptr(100),
						MaxConcurrency:  IntPtr(4),
					},
				},
			})
			if err := pool.RegisterNode(NodeConfig{
				ID:             "node-fallback",
				Kind:           NodeKindVLLM,
				BaseURL:        upstream.URL,
				MaxConcurrency: 4,
				Models:         []string{"qwen3-32b"},
				Enabled:        true,
			}); err != nil {
				t.Fatalf("RegisterNode: %v", err)
			}

			poolSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				defer func() { handlerFinished <- struct{}{} }()
				pool.Handler().ServeHTTP(w, r)
			}))
			t.Cleanup(poolSrv.Close)

			start := time.Now()
			reqBody := `{"model":"qwen3-32b","stream":true,"messages":[{"role":"user","content":"generate output"}]}`
			status1, _ := streamAndDisconnectOnSubstring(t, poolSrv.URL, "acct-fallback", reqBody, `"finish_reason":"stop"`)
			if status1 != http.StatusOK {
				t.Fatalf("first call status=%d, want 200", status1)
			}
			waitDone(t, handlerFinished, "fallback handler completion")
			if elapsed := time.Since(start); elapsed > 2*time.Second {
				t.Fatalf("bounded drain took too long: %v", elapsed)
			}

			snap := quotaStore.GetUsage(context.Background(), "acct-fallback")
			if snap.DailyTokens < 100 || snap.DailyRequests != 1 {
				t.Fatalf("expected conservative fallback DailyTokens>=100 and DailyRequests=1, got %+v", snap)
			}
			if quotaStore.commitCtxCanceled.Load() != 0 {
				t.Fatalf("CommitUsage observed canceled ctx %d times", quotaStore.commitCtxCanceled.Load())
			}

			nodeSnap, _ := pool.GetNode("node-fallback")
			if nodeSnap.ActiveSlots != 0 || nodeSnap.ConsecutiveFailures != 0 || nodeSnap.CircuitState != CircuitClosed {
				t.Fatalf("unexpected node state after bounded fallback: %+v", nodeSnap)
			}

			// Subsequent call must be blocked with 429 QUOTA_EXCEEDED.
			status2, body2 := streamAndDisconnectOnSubstring(t, poolSrv.URL, "acct-fallback", reqBody, "")
			waitDone(t, handlerFinished, "second fallback handler completion")
			if status2 != http.StatusTooManyRequests || !strings.Contains(body2, ErrCodeQuotaExceeded) {
				t.Fatalf("second request after fallback quota exhaustion: status=%d body=%s, want 429 QUOTA_EXCEEDED", status2, body2)
			}
		})
	}
}

func TestStreamMidStreamDisconnectBeforeFinishReasonCancelsUpstreamPromptlyAndBillsFallback3491(t *testing.T) {
	t.Parallel()

	upstreamCanceled := make(chan time.Time, 1)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)

		chunkText := strings.Repeat("midstream ", 60)
		_, _ = fmt.Fprintf(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":%q},\"finish_reason\":null}]}\n\n", chunkText)
		if flusher != nil {
			flusher.Flush()
		}

		// Wait for prompt cancellation from proxy (must NOT wait for 350ms grace window or 5s timeout).
		select {
		case <-r.Context().Done():
			select {
			case upstreamCanceled <- time.Now():
			default:
			}
		case <-time.After(5 * time.Second):
		}
	}))
	t.Cleanup(upstream.Close)

	quotaStore := &ctxCheckingQuotaStore{MemoryQuotaStore: NewMemoryQuotaStore(nil)}
	handlerFinished := make(chan struct{}, 8)
	pool := NewPool(Config{
		QuotaStore: quotaStore,
		QuotaPolicies: QuotaPolicies{
			OrgDefault: QuotaRule{
				DailyTokenLimit: Int64Ptr(100),
				MaxConcurrency:  IntPtr(4),
			},
		},
	})
	if err := pool.RegisterNode(NodeConfig{
		ID:             "node-midstream",
		Kind:           NodeKindVLLM,
		BaseURL:        upstream.URL,
		MaxConcurrency: 4,
		Models:         []string{"qwen3-32b"},
		Enabled:        true,
	}); err != nil {
		t.Fatalf("RegisterNode: %v", err)
	}

	poolSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() { handlerFinished <- struct{}{} }()
		pool.Handler().ServeHTTP(w, r)
	}))
	t.Cleanup(poolSrv.Close)

	reqBody := `{"model":"qwen3-32b","stream":true,"messages":[{"role":"user","content":"long output"}]}`
	status1, _ := streamAndDisconnectOnSubstring(t, poolSrv.URL, "acct-mid", reqBody, `"midstream`)
	disconnectAt := time.Now()
	if status1 != http.StatusOK {
		t.Fatalf("first mid-stream request status=%d, want 200", status1)
	}

	select {
	case canceledAt := <-upstreamCanceled:
		// Must cancel promptly (without waiting for the 350ms post-finish_reason grace window).
		if delay := canceledAt.Sub(disconnectAt); delay > 200*time.Millisecond {
			t.Fatalf("upstream was not canceled promptly on mid-stream disconnect: delay=%v", delay)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("upstream context was never canceled after mid-stream client disconnect")
	}
	waitDone(t, handlerFinished, "mid-stream handler completion")

	snap := quotaStore.GetUsage(context.Background(), "acct-mid")
	if snap.DailyTokens < 100 || snap.DailyRequests != 1 {
		t.Fatalf("expected fallback tokens >= 100 on mid-stream disconnect, got %+v", snap)
	}
	if quotaStore.commitCtxCanceled.Load() != 0 {
		t.Fatalf("CommitUsage observed canceled ctx %d times", quotaStore.commitCtxCanceled.Load())
	}

	nodeSnap, _ := pool.GetNode("node-midstream")
	if nodeSnap.ActiveSlots != 0 || nodeSnap.ConsecutiveFailures != 0 || nodeSnap.CircuitState != CircuitClosed {
		t.Fatalf("unexpected node state after mid-stream disconnect: %+v", nodeSnap)
	}

	// Next request must be blocked by DailyTokenLimit=100.
	status2, body2 := streamAndDisconnectOnSubstring(t, poolSrv.URL, "acct-mid", reqBody, "")
	waitDone(t, handlerFinished, "second mid-stream handler completion")
	if status2 != http.StatusTooManyRequests || !strings.Contains(body2, ErrCodeQuotaExceeded) {
		t.Fatalf("second request after mid-stream fallback exhaustion: status=%d body=%s, want 429 QUOTA_EXCEEDED", status2, body2)
	}
}

func TestStreamBenignNormalWithAuthoritativeUsageUnchanged3491(t *testing.T) {
	t.Parallel()

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"short answer\"}}]}\n\n")
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
		_, _ = io.WriteString(w, "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":11,\"completion_tokens\":22,\"total_tokens\":33}}\n\n")
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
		if flusher != nil {
			flusher.Flush()
		}
	}))
	t.Cleanup(upstream.Close)

	quotaStore := &ctxCheckingQuotaStore{MemoryQuotaStore: NewMemoryQuotaStore(nil)}
	var gotMetrics CompletionMetrics
	pool := NewPool(Config{
		QuotaStore: quotaStore,
		UsageCallback: func(_ context.Context, m CompletionMetrics) {
			gotMetrics = m
		},
	})
	if err := pool.RegisterNode(NodeConfig{
		ID:             "node-benign",
		Kind:           NodeKindVLLM,
		BaseURL:        upstream.URL,
		MaxConcurrency: 4,
		Models:         []string{"qwen3-32b"},
		Enabled:        true,
	}); err != nil {
		t.Fatalf("RegisterNode: %v", err)
	}

	rec := httptest.NewRecorder()
	metrics, err := pool.ProxyChatCompletions(
		context.Background(),
		CallerContext{AccountID: "acct-benign", Role: "member"},
		[]byte(`{"model":"qwen3-32b","stream":true,"messages":[{"role":"user","content":"`+strings.Repeat("a", 2000)+`"}]}`),
		rec,
	)
	if err != nil {
		t.Fatalf("ProxyChatCompletions benign stream failed: %v", err)
	}
	if metrics.Usage.PromptTokens != 11 || metrics.Usage.CompletionTokens != 22 || metrics.Usage.TotalTokens != 33 {
		t.Fatalf("expected exact upstream usage 11/22/33, got %+v", metrics.Usage)
	}
	if gotMetrics.Usage != metrics.Usage {
		t.Fatalf("callback usage=%+v != returned usage=%+v", gotMetrics.Usage, metrics.Usage)
	}
	snap := quotaStore.GetUsage(context.Background(), "acct-benign")
	if snap.DailyTokens != 33 || snap.DailyRequests != 1 {
		t.Fatalf("unexpected quota store usage: %+v", snap)
	}
}

func TestStreamAccountingHelpersAndGuardZeroGoroutineLeaks3491(t *testing.T) {
	t.Parallel()

	t.Run("inspectSSELine_distinguishes_finish_reason_and_counts_content", func(t *testing.T) {
		t.Parallel()

		// Literal finish_reason inside content string and null finish_reason must NOT trigger hasFinishReason.
		lineNull := []byte(`data: {"choices":[{"index":0,"delta":{"content":"mention \"finish_reason\":\"stop\"","reasoning_content":"think"},"finish_reason":null}]}`)
		info := inspectSSELine(lineNull)
		if info.hasFinishReason {
			t.Fatalf("expected hasFinishReason=false for null finish_reason, got %+v", info)
		}
		if info.contentBytes == 0 || info.dataBytes == 0 {
			t.Fatalf("expected non-zero contentBytes and dataBytes, got %+v", info)
		}

		// Tool call arguments and function call bytes are counted.
		lineTool := []byte(`data: {"choices":[{"index":0,"delta":{"tool_calls":[{"function":{"name":"search","arguments":"{\"q\":\"hello\"}"}}]}}]}`)
		infoTool := inspectSSELine(lineTool)
		if infoTool.contentBytes != int64(len("search")+len(`{"q":"hello"}`)) {
			t.Fatalf("unexpected tool_calls contentBytes=%d", infoTool.contentBytes)
		}

		// Actual finish_reason triggers hasFinishReason.
		lineFinish := []byte(`data: {"choices":[{"index":0,"delta":{},"finish_reason":"length"}]}`)
		if !inspectSSELine(lineFinish).hasFinishReason {
			t.Fatal("expected hasFinishReason=true for finish_reason:\"length\"")
		}

		// Negative usage values clamp safely to 0 (ignored as non-positive usage).
		lineNeg := []byte(`data: {"choices":[],"usage":{"prompt_tokens":-5,"completion_tokens":-3,"total_tokens":-8}}`)
		if inspectSSELine(lineNeg).hasUsage {
			t.Fatal("expected negative usage chunk to be ignored")
		}

		// [DONE] sets done=true.
		if !inspectSSELine([]byte("data: [DONE]\n")).done {
			t.Fatal("expected done=true for [DONE]")
		}
	})

	t.Run("fallback_usage_overflow_safe", func(t *testing.T) {
		t.Parallel()

		uZero := estimateFallbackStreamUsage(0, 0)
		if uZero.PromptTokens != 1 || uZero.CompletionTokens != 1 || uZero.TotalTokens != 2 {
			t.Fatalf("unexpected zero-byte fallback: %+v", uZero)
		}
		uMax := estimateFallbackStreamUsage(math.MaxInt64, math.MaxInt64)
		if uMax.PromptTokens <= 0 || uMax.CompletionTokens <= 0 || uMax.TotalTokens <= 0 {
			t.Fatalf("fallback overflowed on MaxInt64: %+v", uMax)
		}
		if uMax.TotalTokens < uMax.PromptTokens || uMax.TotalTokens < uMax.CompletionTokens {
			t.Fatalf("fallback total wrapped below parts: %+v", uMax)
		}
	})

	t.Run("detached_commit_context_survives_canceled_parent", func(t *testing.T) {
		t.Parallel()
		parent, cancel := context.WithCancel(context.Background())
		cancel()
		commitCtx, cancelCommit := detachedCommitContext(parent)
		defer cancelCommit()
		if commitCtx.Err() != nil {
			t.Fatalf("detachedCommitContext inherited parent cancel: %v", commitCtx.Err())
		}
		if _, hasDeadline := commitCtx.Deadline(); !hasDeadline {
			t.Fatal("detachedCommitContext must carry a bounded timeout")
		}
	})

	t.Run("proxy_passes_live_ctx_to_commit_and_callback_when_request_ctx_canceled", func(t *testing.T) {
		t.Parallel()
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"cmpl-nonstream","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":20,"total_tokens":30}}`)
		}))
		t.Cleanup(upstream.Close)

		quotaStore := &ctxCheckingQuotaStore{MemoryQuotaStore: NewMemoryQuotaStore(nil)}
		reqCtx, cancelReq := context.WithCancel(context.Background())
		defer cancelReq()

		var cbCanceled atomic.Int64
		pool := NewPool(Config{
			QuotaStore: quotaStore,
			UsageCallback: func(ctx context.Context, _ CompletionMetrics) {
				if ctx == nil || ctx.Err() != nil {
					cbCanceled.Add(1)
				}
			},
		})
		if err := pool.RegisterNode(NodeConfig{
			ID:             "node-nonstream",
			Kind:           NodeKindVLLM,
			BaseURL:        upstream.URL,
			MaxConcurrency: 2,
			Models:         []string{"m1"},
			Enabled:        true,
		}); err != nil {
			t.Fatalf("RegisterNode: %v", err)
		}

		// Cancel request context inside ResponseWriter.Write (simulating client TCP teardown right after body delivery).
		w := &cancelOnWriteRecorder{ResponseRecorder: httptest.NewRecorder(), cancel: cancelReq}
		_, err := pool.ProxyChatCompletions(reqCtx, CallerContext{AccountID: "acct-ns"}, []byte(`{"model":"m1","messages":[]}`), w)
		if err != nil {
			t.Fatalf("ProxyChatCompletions non-stream failed: %v", err)
		}
		if quotaStore.commitCtxCanceled.Load() != 0 || cbCanceled.Load() != 0 {
			t.Fatalf("expected 0 canceled ctx errors, got commit=%d cb=%d", quotaStore.commitCtxCanceled.Load(), cbCanceled.Load())
		}
	})
}

type cancelOnWriteRecorder struct {
	*httptest.ResponseRecorder
	cancel context.CancelFunc
	once   sync.Once
}

func (r *cancelOnWriteRecorder) Write(p []byte) (int, error) {
	n, err := r.ResponseRecorder.Write(p)
	r.once.Do(func() {
		if r.cancel != nil {
			r.cancel()
		}
	})
	return n, err
}

func TestFinalizeStreamUsagePreservesExactAndEstimatesMissing3491(t *testing.T) {
	t.Parallel()

	exact := TokenUsage{PromptTokens: 7, CompletionTokens: 9, TotalTokens: 16}
	if got := finalizeStreamUsage(exact, 4000, 8000, 9000); got != exact {
		t.Fatalf("finalizeStreamUsage altered exact usage: got %+v want %+v", got, exact)
	}

	fallback := finalizeStreamUsage(TokenUsage{}, 400, 800, 1200)
	if fallback.PromptTokens != 100 || fallback.CompletionTokens != 200 || fallback.TotalTokens != 300 {
		t.Fatalf("unexpected content-based fallback: %+v", fallback)
	}

	fallbackData := finalizeStreamUsage(TokenUsage{}, 40, 0, 120)
	if fallbackData.PromptTokens != 10 || fallbackData.CompletionTokens != 30 || fallbackData.TotalTokens != 40 {
		t.Fatalf("unexpected sse-data-based fallback: %+v", fallbackData)
	}
}

func TestUpstreamStreamGuardZeroGoroutineLeaks3491(t *testing.T) {
	// Intentionally non-parallel so no sibling httptest servers add background
	// goroutines while we verify deterministic watcher goroutine teardown.
	before := runtime.NumGoroutine()
	for i := 0; i < 40; i++ {
		ctx, cancel := context.WithCancel(context.Background())
		g := newUpstreamStreamGuard(ctx, 200*time.Millisecond)
		switch i % 4 {
		case 0:
			// Normal completion before cancel.
			g.Close()
		case 1:
			// Mid-stream cancel before finish_reason.
			cancel()
			<-g.Context().Done()
			g.Close()
		case 2:
			// Cancel after finish_reason, then close promptly.
			g.MarkFinishReason()
			cancel()
			g.Close()
		case 3:
			// BeginUsageDrain then close promptly.
			g.MarkFinishReason()
			g.BeginUsageDrain()
			g.Close()
		}
		cancel()
	}
	runtime.Gosched()

	stackBuf := make([]byte, 1<<20)
	n := runtime.Stack(stackBuf, true)
	if strings.Contains(string(stackBuf[:n]), "newUpstreamStreamGuard") {
		t.Fatalf("leaked upstreamStreamGuard watcher goroutine detected in stack dump")
	}
	after := runtime.NumGoroutine()
	if after > before+4 {
		t.Fatalf("unexpected goroutine growth: before=%d after=%d", before, after)
	}
}
