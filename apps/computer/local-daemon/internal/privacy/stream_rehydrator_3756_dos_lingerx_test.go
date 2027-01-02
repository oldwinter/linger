package privacy

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
)

type nonStickyErrReadCloser3756 struct {
	data  []byte
	err   error
	calls int
}

func (r *nonStickyErrReadCloser3756) Read(p []byte) (int, error) {
	r.calls++
	if r.calls == 1 {
		n := copy(p, r.data)
		return n, r.err
	}
	return 0, io.EOF
}

func (r *nonStickyErrReadCloser3756) Close() error { return nil }

func newStandardAirlockConfig3756(vault *Vault, sessionID string) AirlockConfig {
	return AirlockConfig{
		Detector:        NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:          NewPolicyEngine(makePolicyForMode(PolicyModeStandard)),
		Vault:           vault,
		Logger:          slog.New(slog.NewJSONHandler(io.Discard, nil)),
		SessionIDFunc:   func(*http.Request) string { return sessionID },
		MaxPayloadBytes: 2 * 1024 * 1024,
	}
}

func postSSEAndHash3756(t *testing.T, client *http.Client, targetURL string, reqBody []byte) (int64, [sha256.Size]byte) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, targetURL, bytes.NewReader(reqBody))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("do request: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("status=%d, want 200 (body=%q)", resp.StatusCode, string(body))
	}
	if ct := resp.Header.Get("Content-Type"); !strings.Contains(strings.ToLower(ct), "text/event-stream") {
		t.Fatalf("Content-Type=%q, want text/event-stream", ct)
	}
	h := sha256.New()
	n, err := io.Copy(h, resp.Body)
	if err != nil {
		t.Fatalf("drain response body: %v", err)
	}
	var sum [sha256.Size]byte
	h.Sum(sum[:0])
	return n, sum
}

// Non-parallel so runtime.MemStats.TotalAlloc reflects only this test's allocations.
func TestSSERehydratorIssue3756EventBurstLiveTCPAmplification(t *testing.T) {
	const (
		sessionID        = "sess-3756-event-burst"
		maxLiveTCPAlloc  = 4 * 1024 * 1024 // < 4 MiB live TCP (down from ~1,259.79 MiB)
		maxDirectAlloc   = 2 * 1024 * 1024 // < 2 MiB direct
		warmupBody       = "data: [DONE]\n\n"
		requestPromptRaw = `{"model":"gpt-5","stream":true,"messages":[{"role":"user","content":"notify ops@northstar.example"}]}`
	)
	payload := strings.Repeat("event:\n", (256*1024)/7) + "data: [DONE]\n\n"
	wantHash := sha256.Sum256([]byte(payload))
	wantLen := int64(len(payload))
	reqBytes := []byte(requestPromptRaw)

	upstreamHandler := func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		if r.URL.Query().Get("warmup") == "1" {
			_, _ = io.WriteString(w, warmupBody)
			return
		}
		_, _ = io.WriteString(w, payload)
	}

	t.Run("AirlockRoundTripper_live_TCP", func(t *testing.T) {
		upstream := httptest.NewServer(http.HandlerFunc(upstreamHandler))
		defer upstream.Close()

		vault := NewVault(VaultConfig{})
		_ = vault.GetOrCreatePlaceholder(sessionID, CategoryEmail, "ops@northstar.example")
		tr := &http.Transport{}
		defer tr.CloseIdleConnections()
		client := &http.Client{
			Transport: NewAirlockRoundTripper(tr, newStandardAirlockConfig3756(vault, sessionID)),
		}

		// Warm up connection pool and HTTP/1.1 buffers before measuring.
		postSSEAndHash3756(t, client, upstream.URL+"/v1/chat/completions?warmup=1", reqBytes)

		runtime.GC()
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		start := time.Now()
		gotLen, gotHash := postSSEAndHash3756(t, client, upstream.URL+"/v1/chat/completions", reqBytes)
		elapsed := time.Since(start)
		runtime.ReadMemStats(&after)

		delta := after.TotalAlloc - before.TotalAlloc
		amp := float64(delta) / float64(len(payload))
		t.Logf("AirlockRoundTripper event: burst (%d B): TotalAlloc=%.2f MiB (%.1fx), NumGC=+%d, elapsed=%v",
			len(payload), float64(delta)/(1024*1024), amp, after.NumGC-before.NumGC, elapsed)

		if gotLen != wantLen || gotHash != wantHash {
			t.Fatalf("output integrity mismatch: len=%d want=%d hashMatch=%v", gotLen, wantLen, gotHash == wantHash)
		}
		if delta >= maxLiveTCPAlloc {
			t.Fatalf("AirlockRoundTripper event: burst heap amplification too high: %.2f MiB (%.1fx) >= %.2f MiB",
				float64(delta)/(1024*1024), amp, float64(maxLiveTCPAlloc)/(1024*1024))
		}
	})

	t.Run("AirlockHandler_ReverseProxy_live_TCP", func(t *testing.T) {
		upstream := httptest.NewServer(http.HandlerFunc(upstreamHandler))
		defer upstream.Close()
		targetURL, err := url.Parse(upstream.URL)
		if err != nil {
			t.Fatalf("parse upstream URL: %v", err)
		}

		vault := NewVault(VaultConfig{})
		_ = vault.GetOrCreatePlaceholder(sessionID, CategoryEmail, "ops@northstar.example")
		proxyTr := &http.Transport{}
		defer proxyTr.CloseIdleConnections()
		proxy := &httputil.ReverseProxy{
			Rewrite: func(pr *httputil.ProxyRequest) {
				pr.SetURL(targetURL)
			},
			Transport:     proxyTr,
			FlushInterval: -1,
		}
		frontend := httptest.NewServer(NewAirlockHandler(proxy, newStandardAirlockConfig3756(vault, sessionID)))
		defer frontend.Close()

		client := frontend.Client()
		postSSEAndHash3756(t, client, frontend.URL+"/v1/chat/completions?warmup=1", reqBytes)

		runtime.GC()
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		start := time.Now()
		gotLen, gotHash := postSSEAndHash3756(t, client, frontend.URL+"/v1/chat/completions", reqBytes)
		elapsed := time.Since(start)
		runtime.ReadMemStats(&after)

		delta := after.TotalAlloc - before.TotalAlloc
		amp := float64(delta) / float64(len(payload))
		t.Logf("AirlockHandler+ReverseProxy event: burst (%d B): TotalAlloc=%.2f MiB (%.1fx), NumGC=+%d, elapsed=%v",
			len(payload), float64(delta)/(1024*1024), amp, after.NumGC-before.NumGC, elapsed)

		if gotLen != wantLen || gotHash != wantHash {
			t.Fatalf("output integrity mismatch: len=%d want=%d hashMatch=%v", gotLen, wantLen, gotHash == wantHash)
		}
		if delta >= maxLiveTCPAlloc {
			t.Fatalf("AirlockHandler+ReverseProxy event: burst heap amplification too high: %.2f MiB (%.1fx) >= %.2f MiB",
				float64(delta)/(1024*1024), amp, float64(maxLiveTCPAlloc)/(1024*1024))
		}
	})

	t.Run("direct_SSERehydrator_ProcessChunk", func(t *testing.T) {
		vault := NewVault(VaultConfig{})
		_ = vault.GetOrCreatePlaceholder(sessionID, CategoryEmail, "ops@northstar.example")
		r := NewSSERehydrator(vault, sessionID, ProtocolOpenAIChat)

		runtime.GC()
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		start := time.Now()
		out := r.ProcessChunk(payload) + r.Flush()
		elapsed := time.Since(start)
		runtime.ReadMemStats(&after)

		delta := after.TotalAlloc - before.TotalAlloc
		amp := float64(delta) / float64(len(payload))
		t.Logf("Direct event: burst (%d B): TotalAlloc=%.2f MiB (%.1fx), NumGC=+%d, elapsed=%v",
			len(payload), float64(delta)/(1024*1024), amp, after.NumGC-before.NumGC, elapsed)

		if out != payload {
			t.Fatalf("direct event: burst output mismatch: got len=%d want len=%d", len(out), len(payload))
		}
		if cap(r.pendingEventLines) > maxRetainedSSEScratchCap {
			t.Fatalf("direct event: burst retained stale pendingEventLines cap=%d > %d", cap(r.pendingEventLines), maxRetainedSSEScratchCap)
		}
		if delta >= maxDirectAlloc {
			t.Fatalf("direct event: burst heap amplification too high: %.2f MiB (%.1fx) >= %.2f MiB",
				float64(delta)/(1024*1024), amp, float64(maxDirectAlloc)/(1024*1024))
		}
	})
}

// Non-parallel so runtime.MemStats.TotalAlloc reflects only this test's allocations.
func TestSSERehydratorIssue3756ChunkedLongLineAmplification(t *testing.T) {
	const (
		sessionID        = "sess-3756-long-line"
		chunkSize        = 64
		lineBodyBytes    = 240 * 1024
		maxLiveTCPAlloc  = 4 * 1024 * 1024 // < 4 MiB live TCP (down from ~69-456 MiB)
		maxDirectAlloc   = 2 * 1024 * 1024 // < 2 MiB direct
		warmupBody       = "data: [DONE]\n\n"
		requestPromptRaw = `{"model":"gpt-5","stream":true,"messages":[{"role":"user","content":"notify ops@northstar.example"}]}`
	)
	vaultEmail := "ops@northstar.example"
	prefix := "data: "
	placeholder := "{{EMAIL_1}}"
	suffix := "\n\ndata: [DONE]\n\n"
	padLen := lineBodyBytes - len(prefix) - len(placeholder)
	wirePayload := prefix + strings.Repeat("a", padLen) + placeholder + suffix
	wantPayload := prefix + strings.Repeat("a", padLen) + vaultEmail + suffix
	wantHash := sha256.Sum256([]byte(wantPayload))
	wantLen := int64(len(wantPayload))
	reqBytes := []byte(requestPromptRaw)

	upstreamHandler := func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)
		if r.URL.Query().Get("warmup") == "1" {
			_, _ = io.WriteString(w, warmupBody)
			if flusher != nil {
				flusher.Flush()
			}
			return
		}
		for off := 0; off < len(wirePayload); off += chunkSize {
			end := min(off+chunkSize, len(wirePayload))
			_, _ = io.WriteString(w, wirePayload[off:end])
			if flusher != nil {
				flusher.Flush()
			}
		}
	}

	t.Run("AirlockRoundTripper_live_TCP_64B_chunks", func(t *testing.T) {
		upstream := httptest.NewServer(http.HandlerFunc(upstreamHandler))
		defer upstream.Close()

		vault := NewVault(VaultConfig{})
		_ = vault.GetOrCreatePlaceholder(sessionID, CategoryEmail, vaultEmail)
		tr := &http.Transport{}
		defer tr.CloseIdleConnections()
		client := &http.Client{
			Transport: NewAirlockRoundTripper(tr, newStandardAirlockConfig3756(vault, sessionID)),
		}

		postSSEAndHash3756(t, client, upstream.URL+"/v1/chat/completions?warmup=1", reqBytes)

		runtime.GC()
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		start := time.Now()
		gotLen, gotHash := postSSEAndHash3756(t, client, upstream.URL+"/v1/chat/completions", reqBytes)
		elapsed := time.Since(start)
		runtime.ReadMemStats(&after)

		delta := after.TotalAlloc - before.TotalAlloc
		amp := float64(delta) / float64(len(wirePayload))
		t.Logf("AirlockRoundTripper 64B-chunked 240KiB line: TotalAlloc=%.2f MiB (%.1fx), NumGC=+%d, elapsed=%v",
			float64(delta)/(1024*1024), amp, after.NumGC-before.NumGC, elapsed)

		if gotLen != wantLen || gotHash != wantHash {
			t.Fatalf("rehydrated output mismatch: len=%d want=%d hashMatch=%v", gotLen, wantLen, gotHash == wantHash)
		}
		if delta >= maxLiveTCPAlloc {
			t.Fatalf("AirlockRoundTripper 64B-chunked 240KiB line heap amplification too high: %.2f MiB (%.1fx) >= %.2f MiB",
				float64(delta)/(1024*1024), amp, float64(maxLiveTCPAlloc)/(1024*1024))
		}
	})

	t.Run("AirlockHandler_ReverseProxy_live_TCP_64B_chunks", func(t *testing.T) {
		upstream := httptest.NewServer(http.HandlerFunc(upstreamHandler))
		defer upstream.Close()
		targetURL, err := url.Parse(upstream.URL)
		if err != nil {
			t.Fatalf("parse upstream URL: %v", err)
		}

		vault := NewVault(VaultConfig{})
		_ = vault.GetOrCreatePlaceholder(sessionID, CategoryEmail, vaultEmail)
		proxyTr := &http.Transport{}
		defer proxyTr.CloseIdleConnections()
		proxy := &httputil.ReverseProxy{
			Rewrite: func(pr *httputil.ProxyRequest) {
				pr.SetURL(targetURL)
			},
			Transport:     proxyTr,
			FlushInterval: -1,
		}
		frontend := httptest.NewServer(NewAirlockHandler(proxy, newStandardAirlockConfig3756(vault, sessionID)))
		defer frontend.Close()

		client := frontend.Client()
		postSSEAndHash3756(t, client, frontend.URL+"/v1/chat/completions?warmup=1", reqBytes)

		runtime.GC()
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		start := time.Now()
		gotLen, gotHash := postSSEAndHash3756(t, client, frontend.URL+"/v1/chat/completions", reqBytes)
		elapsed := time.Since(start)
		runtime.ReadMemStats(&after)

		delta := after.TotalAlloc - before.TotalAlloc
		amp := float64(delta) / float64(len(wirePayload))
		t.Logf("AirlockHandler+ReverseProxy 64B-chunked 240KiB line: TotalAlloc=%.2f MiB (%.1fx), NumGC=+%d, elapsed=%v",
			float64(delta)/(1024*1024), amp, after.NumGC-before.NumGC, elapsed)

		if gotLen != wantLen || gotHash != wantHash {
			t.Fatalf("rehydrated output mismatch: len=%d want=%d hashMatch=%v", gotLen, wantLen, gotHash == wantHash)
		}
		if delta >= maxLiveTCPAlloc {
			t.Fatalf("AirlockHandler+ReverseProxy 64B-chunked 240KiB line heap amplification too high: %.2f MiB (%.1fx) >= %.2f MiB",
				float64(delta)/(1024*1024), amp, float64(maxLiveTCPAlloc)/(1024*1024))
		}
	})

	t.Run("direct_SSERehydrator_ProcessChunk_64B_chunks", func(t *testing.T) {
		vault := NewVault(VaultConfig{})
		_ = vault.GetOrCreatePlaceholder(sessionID, CategoryEmail, vaultEmail)
		r := NewSSERehydrator(vault, sessionID, ProtocolOpenAIChat)

		runtime.GC()
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		start := time.Now()
		var out strings.Builder
		out.Grow(len(wantPayload))
		for off := 0; off < len(wirePayload); off += chunkSize {
			end := min(off+chunkSize, len(wirePayload))
			out.WriteString(r.ProcessChunk(wirePayload[off:end]))
		}
		out.WriteString(r.Flush())
		elapsed := time.Since(start)
		runtime.ReadMemStats(&after)

		delta := after.TotalAlloc - before.TotalAlloc
		amp := float64(delta) / float64(len(wirePayload))
		t.Logf("Direct 64B-chunked 240KiB line: TotalAlloc=%.2f MiB (%.1fx), NumGC=+%d, elapsed=%v",
			float64(delta)/(1024*1024), amp, after.NumGC-before.NumGC, elapsed)

		if out.String() != wantPayload {
			t.Fatalf("direct 64B-chunked output mismatch: got len=%d want len=%d", out.Len(), len(wantPayload))
		}
		if cap(r.lineBuf) > maxRetainedSSEScratchCap {
			t.Fatalf("direct 64B-chunked retained stale lineBuf cap=%d > %d", cap(r.lineBuf), maxRetainedSSEScratchCap)
		}
		if delta >= maxDirectAlloc {
			t.Fatalf("direct 64B-chunked 240KiB line heap amplification too high: %.2f MiB (%.1fx) >= %.2f MiB",
				float64(delta)/(1024*1024), amp, float64(maxDirectAlloc)/(1024*1024))
		}
	})
}

func TestSSERehydratorIssue3756ChunkSplitVaultRehydrationParity(t *testing.T) {
	t.Parallel()

	vault := NewVault(VaultConfig{})
	pCompany := vault.GetOrCreatePlaceholder("s-parity", CategoryCompany, `Northstar "Alpha" Labs`)
	pEmail := vault.GetOrCreatePlaceholder("s-parity", CategoryEmail, "lead@northstar.example")
	pSecret := vault.GetOrCreatePlaceholder("s-parity", CategorySecret, "tok\\slash\nline2")
	if pCompany != "{{COMPANY_1}}" || pEmail != "{{EMAIL_1}}" || pSecret != "{{SECRET_1}}" {
		t.Fatalf("unexpected placeholders: %s %s %s", pCompany, pEmail, pSecret)
	}

	feedChunks := func(r *SSERehydrator, wire string, step int) string {
		var out strings.Builder
		for off := 0; off < len(wire); off += step {
			end := min(off+step, len(wire))
			out.WriteString(r.ProcessChunk(wire[off:end]))
		}
		out.WriteString(r.Flush())
		return out.String()
	}

	for _, step := range []int{1, 64} {
		t.Run(fmt.Sprintf("anthropic_event_data_step_%d", step), func(t *testing.T) {
			t.Parallel()
			wire := strings.Join([]string{
				`event: content_block_delta`,
				`data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi {{COMP"}}`,
				``,
				`event: content_block_delta`,
				`data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ANY_1}} ({{EM"}}`,
				``,
				`event: content_block_delta`,
				`data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"AIL_1}}) tail {"}}`,
				``,
				`event: content_block_stop`,
				`data: {"type":"content_block_stop","index":0}`,
				``,
				`event: message_stop`,
				`data: {"type":"message_stop"}`,
				``,
			}, "\r\n")

			r := NewSSERehydrator(vault, "s-parity", ProtocolAnthropicMessages)
			out := feedChunks(r, wire, step)

			var text strings.Builder
			sawStop := false
			for _, block := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n\n") {
				block = strings.TrimSpace(block)
				if block == "" {
					continue
				}
				var evName, dataPayload string
				for _, line := range strings.Split(block, "\n") {
					if strings.HasPrefix(line, "event:") {
						evName = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
					} else if strings.HasPrefix(line, "data:") {
						dataPayload = strings.TrimSpace(strings.TrimPrefix(line, "data:"))
					}
				}
				var frame struct {
					Type  string `json:"type"`
					Delta struct {
						Text string `json:"text"`
					} `json:"delta"`
				}
				if err := json.Unmarshal([]byte(dataPayload), &frame); err != nil {
					t.Fatalf("step=%d invalid anthropic frame %q: %v", step, dataPayload, err)
				}
				if evName != frame.Type {
					t.Fatalf("step=%d event/data mismatch: event=%q data.type=%q", step, evName, frame.Type)
				}
				if frame.Type == "content_block_delta" {
					text.WriteString(frame.Delta.Text)
				}
				if frame.Type == "content_block_stop" {
					sawStop = true
				}
			}
			want := `Hi Northstar "Alpha" Labs (lead@northstar.example) tail {`
			if text.String() != want || !sawStop || r.RehydratedCount() != 2 {
				t.Fatalf("step=%d got=%q sawStop=%v count=%d, want %q/true/2",
					step, text.String(), sawStop, r.RehydratedCount(), want)
			}
		})

		t.Run(fmt.Sprintf("openai_chat_multi_event_step_%d", step), func(t *testing.T) {
			t.Parallel()
			wire := strings.Join([]string{
				`data: {"choices":[{"index":0,"delta":{"content":"Org={{COMP"}}]}`,
				``,
				`data: {"choices":[{"index":0,"delta":{"content":"ANY_1}}","tool_calls":[{"index":0,"function":{"arguments":"{\"k\":\"{{SEC"}}]}}]}`,
				``,
				`data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"RET_1}}\"}"}}]}}]}`,
				``,
				`data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}`,
				``,
				`data: [DONE]`,
				``,
			}, "\n")

			r := NewSSERehydrator(vault, "s-parity", ProtocolOpenAIChat)
			out := feedChunks(r, wire, step)

			var content, args strings.Builder
			sawDone := false
			for _, line := range strings.Split(out, "\n") {
				if !strings.HasPrefix(line, "data: ") {
					continue
				}
				payload := strings.TrimPrefix(line, "data: ")
				if payload == "[DONE]" {
					sawDone = true
					continue
				}
				var frame struct {
					Choices []struct {
						Delta struct {
							Content   string `json:"content"`
							ToolCalls []struct {
								Function struct {
									Arguments string `json:"arguments"`
								} `json:"function"`
							} `json:"tool_calls"`
						} `json:"delta"`
					} `json:"choices"`
				}
				if err := json.Unmarshal([]byte(payload), &frame); err != nil {
					t.Fatalf("step=%d invalid openai frame %q: %v", step, payload, err)
				}
				for _, ch := range frame.Choices {
					content.WriteString(ch.Delta.Content)
					for _, tc := range ch.Delta.ToolCalls {
						args.WriteString(tc.Function.Arguments)
					}
				}
			}
			var decodedArgs map[string]string
			if err := json.Unmarshal([]byte(args.String()), &decodedArgs); err != nil {
				t.Fatalf("step=%d invalid rehydrated tool args JSON %q: %v", step, args.String(), err)
			}
			if !sawDone || content.String() != `Org=Northstar "Alpha" Labs` || decodedArgs["k"] != "tok\\slash\nline2" || r.RehydratedCount() != 2 {
				t.Fatalf("step=%d sawDone=%v content=%q args=%q count=%d",
					step, sawDone, content.String(), args.String(), r.RehydratedCount())
			}
		})

		t.Run(fmt.Sprintf("openai_responses_step_%d", step), func(t *testing.T) {
			t.Parallel()
			wire := strings.Join([]string{
				`event: response.output_text.delta`,
				`data: {"type":"response.output_text.delta","item_id":"msg_1","delta":"Contact {{EM"}`,
				``,
				`event: response.output_text.delta`,
				`data: {"type":"response.output_text.delta","item_id":"msg_1","delta":"AIL_1}} now {"}`,
				``,
				`event: response.output_text.done`,
				`data: {"type":"response.output_text.done","item_id":"msg_1","text":"Contact {{EMAIL_1}} now {"}`,
				``,
				`event: response.completed`,
				`data: {"type":"response.completed","response":{"output":[{"type":"message","text":"{{COMPANY_1}}"}]}}`,
				``,
			}, "\n")
			r := NewSSERehydrator(vault, "s-parity", ProtocolOpenAIResponses)
			out := feedChunks(r, wire, step)
			var deltas strings.Builder
			var doneText, completedText string
			for _, line := range strings.Split(out, "\n") {
				if !strings.HasPrefix(line, "data: ") {
					continue
				}
				var frame struct {
					Type     string `json:"type"`
					Delta    string `json:"delta"`
					Text     string `json:"text"`
					Response struct {
						Output []struct {
							Text string `json:"text"`
						} `json:"output"`
					} `json:"response"`
				}
				if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &frame); err != nil {
					t.Fatalf("step=%d invalid responses frame: %v", step, err)
				}
				switch frame.Type {
				case "response.output_text.delta":
					deltas.WriteString(frame.Delta)
				case "response.output_text.done":
					doneText = frame.Text
				case "response.completed":
					completedText = frame.Response.Output[0].Text
				}
			}
			want := "Contact lead@northstar.example now {"
			if deltas.String() != want || doneText != want || completedText != `Northstar "Alpha" Labs` {
				t.Fatalf("step=%d deltas=%q done=%q completed=%q", step, deltas.String(), doneText, completedText)
			}
		})
	}

	t.Run("oversized_event_and_line_bounds_preserve_bytes_and_rehydration", func(t *testing.T) {
		t.Parallel()
		r := NewSSERehydrator(vault, "s-parity", ProtocolOpenAIChat)
		// Single > 64 KiB event: line must flush immediately without exceeding defaultMaxSSEPendingEventBytes.
		heldSmall := "event: small\n"
		bigEvent := "event: " + strings.Repeat("x", defaultMaxSSEPendingEventBytes+128) + "\n"
		outEv := r.ProcessChunk(heldSmall)
		outEv += r.ProcessChunk(bigEvent)
		if len(r.pendingEventLines) > defaultMaxSSEPendingEventBytes {
			t.Fatalf("pendingEventLines=%d exceeds cap %d", len(r.pendingEventLines), defaultMaxSSEPendingEventBytes)
		}
		if outEv != heldSmall+bigEvent {
			t.Fatalf("single oversized event: line mismatch: got len=%d want len=%d", len(outEv), len(heldSmall+bigEvent))
		}

		// > 256 KiB line split across 64 B chunks with embedded placeholder recovers cleanly for subsequent frames.
		oversized := "data: " + strings.Repeat("z", defaultMaxSSELineBytes+1024) + "{{EMAIL_1}}\n" +
			`data: {"choices":[{"index":0,"delta":{"content":"after {{COMPANY_1}}"}}]}` + "\n\n"
		full := feedChunks(r, oversized, 64)
		if !strings.Contains(full, "lead@northstar.example") {
			t.Fatalf("oversized 64B-chunked line lost embedded placeholder rehydration")
		}
		if !strings.Contains(full, `after Northstar \"Alpha\" Labs`) {
			t.Fatalf("normal SSE JSON frame did not recover after oversized 64B-chunked line")
		}
	})
}

func TestSSERehydratorIssue3756StickyReadErrors(t *testing.T) {
	t.Parallel()

	errBoom := errors.New("upstream TCP reset 3756")
	vault := NewVault(VaultConfig{})
	_ = vault.GetOrCreatePlaceholder("s-err", CategoryEmail, "ops@northstar.example")

	t.Run("RehydratingReader_preserves_bytes_and_surfaces_non_EOF_error", func(t *testing.T) {
		t.Parallel()
		for _, bufSize := range []int{4, 128} {
			src := &nonStickyErrReadCloser3756{
				data: []byte("Notify {{EMAIL_1}} now"),
				err:  errBoom,
			}
			reader := NewRehydratingReader(src, vault, "s-err", nil)
			var got bytes.Buffer
			buf := make([]byte, bufSize)
			var terminalErr error
			for range 64 {
				n, err := reader.Read(buf)
				if n > 0 {
					got.Write(buf[:n])
				}
				if err != nil {
					terminalErr = err
					break
				}
			}
			if got.String() != "Notify ops@northstar.example now" {
				t.Fatalf("bufSize=%d: got=%q, want %q", bufSize, got.String(), "Notify ops@northstar.example now")
			}
			if !errors.Is(terminalErr, errBoom) {
				t.Fatalf("bufSize=%d: terminalErr=%v, want %v (src.calls=%d)", bufSize, terminalErr, errBoom, src.calls)
			}
			// Subsequent Read must remain sticky without calling src again.
			if _, err := reader.Read(buf); !errors.Is(err, errBoom) {
				t.Fatalf("bufSize=%d: repeat Read err=%v, want %v", bufSize, err, errBoom)
			}
			if src.calls != 1 {
				t.Fatalf("bufSize=%d: src.calls=%d, want 1", bufSize, src.calls)
			}
		}
	})

	t.Run("RehydratingSSEReader_preserves_bytes_and_surfaces_non_EOF_error", func(t *testing.T) {
		t.Parallel()
		sseLine := `data: {"choices":[{"index":0,"delta":{"content":"Hi {{EMAIL_1}}"}}]}` + "\n\n"
		for _, bufSize := range []int{8, 256} {
			src := &nonStickyErrReadCloser3756{
				data: []byte(sseLine),
				err:  errBoom,
			}
			reader := NewRehydratingSSEReader(src, vault, "s-err", ProtocolOpenAIChat, nil)
			var got bytes.Buffer
			buf := make([]byte, bufSize)
			var terminalErr error
			for range 64 {
				n, err := reader.Read(buf)
				if n > 0 {
					got.Write(buf[:n])
				}
				if err != nil {
					terminalErr = err
					break
				}
			}
			if !strings.Contains(got.String(), "Hi ops@northstar.example") {
				t.Fatalf("bufSize=%d: got=%q, missing rehydrated text", bufSize, got.String())
			}
			if !errors.Is(terminalErr, errBoom) {
				t.Fatalf("bufSize=%d: terminalErr=%v, want %v (src.calls=%d)", bufSize, terminalErr, errBoom, src.calls)
			}
			if _, err := reader.Read(buf); !errors.Is(err, errBoom) {
				t.Fatalf("bufSize=%d: repeat Read err=%v, want %v", bufSize, err, errBoom)
			}
			if src.calls != 1 {
				t.Fatalf("bufSize=%d: src.calls=%d, want 1", bufSize, src.calls)
			}
		}

		// Non-EOF error with only a buffered partial line (empty output) must return errBoom immediately.
		srcPartial := &nonStickyErrReadCloser3756{
			data: []byte(`data: {"choices":[{"index":0,"delta":{"content":"unterminated`),
			err:  errBoom,
		}
		readerPartial := NewRehydratingSSEReader(srcPartial, vault, "s-err", ProtocolOpenAIChat, nil)
		buf := make([]byte, 64)
		n, err := readerPartial.Read(buf)
		if n != 0 || !errors.Is(err, errBoom) {
			t.Fatalf("partial-line abort: got (%d, %v), want (0, %v)", n, err, errBoom)
		}
		if n2, err2 := readerPartial.Read(buf); n2 != 0 || !errors.Is(err2, errBoom) {
			t.Fatalf("partial-line repeat abort: got (%d, %v), want (0, %v)", n2, err2, errBoom)
		}
	})
}

func TestSSERehydratorIssue3756BoundedStreamMapCardinality(t *testing.T) {
	t.Parallel()

	const (
		totalFrames = 20000
		maxAllowed  = 256 + 1 // defaultMaxSSETrackedStreams + "raw"
	)
	vault := NewVault(VaultConfig{})
	_ = vault.GetOrCreatePlaceholder("s-card", CategoryEmail, "ops@northstar.example")
	_ = vault.GetOrCreatePlaceholder("s-card", CategoryCompany, "Northstar Labs")

	t.Run("anthropic_adversarial_unclosed_busy_and_idle_indices", func(t *testing.T) {
		t.Parallel()
		for _, mode := range []string{"idle", "all_pending", "signature_delta"} {
			r := NewSSERehydrator(vault, "s-card", ProtocolAnthropicMessages)
			// Establish a split placeholder on block 0 so we verify primary tracked blocks remain intact.
			_ = r.ProcessChunk(`event: content_block_delta` + "\n" +
				`data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"{{COMP"}}` + "\n\n")

			rehydratedExpected := 1
			for i := 1; i <= totalFrames; i++ {
				var line string
				switch mode {
				case "idle":
					text := "ok"
					if i%1000 == 0 {
						text = "{{EMAIL_1}}"
						rehydratedExpected++
					}
					line = `data: {"type":"content_block_delta","index":` + strconv.Itoa(i) + `,"delta":{"type":"text_delta","text":"` + text + `"}}` + "\n\n"
				case "all_pending":
					text := "a{"
					if i%1000 == 0 {
						text = "{{EMAIL_1}}{"
						rehydratedExpected++
					}
					line = `data: {"type":"content_block_delta","index":` + strconv.Itoa(i) + `,"delta":{"type":"text_delta","text":"` + text + `"}}` + "\n\n"
				case "signature_delta":
					line = `data: {"type":"content_block_delta","index":` + strconv.Itoa(i) + `,"delta":{"type":"signature_delta","signature":"sig"}}` + "\n\n"
				}
				out := r.ProcessChunk(line)
				if i%1000 == 0 && mode != "signature_delta" && !strings.Contains(out, "ops@northstar.example") {
					t.Fatalf("mode=%s i=%d: overflow frame failed to rehydrate complete placeholder: %q", mode, i, out)
				}
				if len(r.streams) > maxAllowed {
					t.Fatalf("mode=%s i=%d: streams map grew to %d > %d", mode, i, len(r.streams), maxAllowed)
				}
				if len(r.anthropicDeltaKind) > maxAllowed {
					t.Fatalf("mode=%s i=%d: anthropicDeltaKind map grew to %d > %d", mode, i, len(r.anthropicDeltaKind), maxAllowed)
				}
			}

			tail := r.ProcessChunk(`event: content_block_delta`+"\n"+
				`data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ANY_1}}"}}`+"\n\n"+
				`event: content_block_stop`+"\n"+
				`data: {"type":"content_block_stop","index":0}`+"\n\n") + r.Flush()
			if !strings.Contains(tail, "Northstar Labs") {
				t.Fatalf("mode=%s: primary block 0 split placeholder was lost: %q", mode, tail)
			}
			if r.RehydratedCount() != rehydratedExpected {
				t.Fatalf("mode=%s: RehydratedCount=%d, want %d", mode, r.RehydratedCount(), rehydratedExpected)
			}
		}
	})

	t.Run("openai_chat_and_responses_adversarial_unclosed_keys", func(t *testing.T) {
		t.Parallel()

		rChat := NewSSERehydrator(vault, "s-card", ProtocolOpenAIChat)
		for i := range totalFrames {
			line := `data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":` + strconv.Itoa(i) + `,"function":{"arguments":"{\"x\":\"{"}}]}}]}` + "\n\n"
			_ = rChat.ProcessChunk(line)
			if len(rChat.streams) > maxAllowed {
				t.Fatalf("openai chat i=%d: streams map grew to %d > %d", i, len(rChat.streams), maxAllowed)
			}
		}
		_ = rChat.Flush()

		rResp := NewSSERehydrator(vault, "s-card", ProtocolOpenAIResponses)
		for i := range totalFrames {
			line := `data: {"type":"response.output_text.delta","item_id":"item_` + strconv.Itoa(i) + `","delta":"a{"}` + "\n\n"
			_ = rResp.ProcessChunk(line)
			if len(rResp.streams) > maxAllowed {
				t.Fatalf("openai responses i=%d: streams map grew to %d > %d", i, len(rResp.streams), maxAllowed)
			}
		}
		_ = rResp.Flush()
	})

	t.Run("sequential_closed_blocks_reclaim_entries_and_preserve_counts", func(t *testing.T) {
		t.Parallel()
		const blocks = 500
		rAnth := NewSSERehydrator(vault, "s-card", ProtocolAnthropicMessages)
		for i := range blocks {
			idx := strconv.Itoa(i)
			wire := `event: content_block_delta` + "\n" +
				`data: {"type":"content_block_delta","index":` + idx + `,"delta":{"type":"text_delta","text":"{{EM"}}` + "\n\n" +
				`event: content_block_delta` + "\n" +
				`data: {"type":"content_block_delta","index":` + idx + `,"delta":{"type":"text_delta","text":"AIL_1}}"}}` + "\n\n" +
				`event: content_block_stop` + "\n" +
				`data: {"type":"content_block_stop","index":` + idx + `}` + "\n\n"
			out := rAnth.ProcessChunk(wire)
			if !strings.Contains(out, "ops@northstar.example") {
				t.Fatalf("anthropic block %d failed to rehydrate: %q", i, out)
			}
			if len(rAnth.streams) > 4 || len(rAnth.anthropicDeltaKind) > 4 {
				t.Fatalf("anthropic block %d leaked closed stream state: streams=%d deltaKind=%d",
					i, len(rAnth.streams), len(rAnth.anthropicDeltaKind))
			}
		}
		if rAnth.RehydratedCount() != blocks {
			t.Fatalf("anthropic closed blocks RehydratedCount=%d, want %d", rAnth.RehydratedCount(), blocks)
		}

		rResp := NewSSERehydrator(vault, "s-card", ProtocolOpenAIResponses)
		for i := range blocks {
			id := "msg_" + strconv.Itoa(i)
			wire := `event: response.output_text.delta` + "\n" +
				`data: {"type":"response.output_text.delta","item_id":"` + id + `","delta":"{{COMP"}` + "\n\n" +
				`event: response.output_text.delta` + "\n" +
				`data: {"type":"response.output_text.delta","item_id":"` + id + `","delta":"ANY_1}}"}` + "\n\n" +
				`event: response.output_text.done` + "\n" +
				`data: {"type":"response.output_text.done","item_id":"` + id + `","text":"{{COMPANY_1}}"}` + "\n\n"
			out := rResp.ProcessChunk(wire)
			if !strings.Contains(out, "Northstar Labs") {
				t.Fatalf("responses item %d failed to rehydrate: %q", i, out)
			}
			if len(rResp.streams) > 4 {
				t.Fatalf("responses item %d leaked closed stream state: streams=%d", i, len(rResp.streams))
			}
		}
		if rResp.RehydratedCount() != blocks {
			t.Fatalf("responses closed items RehydratedCount=%d, want %d", rResp.RehydratedCount(), blocks)
		}
	})
}
