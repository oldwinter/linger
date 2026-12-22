package unifiedgateway

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func startTelemetryTestGateway(t *testing.T, upstreamHandler http.HandlerFunc) (*Service, string, string) {
	t.Helper()
	upstream := httptest.NewServer(upstreamHandler)
	t.Cleanup(upstream.Close)

	dir := t.TempDir()
	port := freeLoopbackPort(t)
	cat := &fakeCatalog{
		models: []ModelInfo{{
			ID:          "qwen3-14b",
			Name:        "Qwen3 14B",
			PiModel:     "localmodels-lib-qwen3/qwen3-14b",
			State:       "loaded",
			Installed:   true,
			BaseURL:     upstream.URL,
			ServedModel: "qwen3-14b",
		}},
	}
	svc, err := NewService(Options{
		StateDirectory: dir,
		Catalog:        cat,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { svc.Close(context.Background()) })

	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	if _, err := svc.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	apiKey, _ := svc.SecretAPIKey()
	return svc, strings.TrimSuffix(svc.Status(context.Background()).BaseURL, "/v1"), apiKey
}

func postGatewayJSON(t *testing.T, baseURL, apiKey, path string, body any) (*http.Response, []byte) {
	t.Helper()
	encoded, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal body: %v", err)
	}
	req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, baseURL+path, bytes.NewReader(encoded))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+apiKey)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do request %s: %v", path, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read response %s: %v", path, err)
	}
	return resp, raw
}

func TestChatCompletionsTelemetryPassthroughNonStreamAndStream(t *testing.T) {
	_, baseURL, apiKey := startTelemetryTestGateway(t, func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		stream, _ := req["stream"].(bool)
		if !stream {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"id":"chatcmpl-1",
				"object":"chat.completion",
				"created":1700000000,
				"model":"qwen3-14b",
				"choices":[{"index":0,"message":{"role":"assistant","content":"hello"},"finish_reason":"stop"}],
				"usage":{
					"prompt_tokens":200,
					"completion_tokens":40,
					"total_tokens":240,
					"prompt_tokens_details":{"cached_tokens":160}
				},
				"timings":{
					"predicted_n":40,
					"predicted_ms":500.5,
					"predicted_per_second":79.92,
					"prompt_n":40,
					"prompt_ms":25.0,
					"prompt_per_second":1600.0,
					"cache_n":160,
					"secret_debug_prompt":"MUST_BE_STRIPPED",
					"predicted_negative":-1
				}
			}`))
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		chunks := []string{
			`data: {"id":"chatcmpl-s1","object":"chat.completion.chunk","created":1700000000,"model":"qwen3-14b","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":null}]}`,
			`data: {"id":"chatcmpl-s1","object":"chat.completion.chunk","created":1700000000,"model":"qwen3-14b","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`,
			`data: {"id":"chatcmpl-s1","object":"chat.completion.chunk","created":1700000000,"model":"qwen3-14b","choices":[],"usage":{"prompt_tokens":128,"completion_tokens":32,"total_tokens":160},"timings":{"predicted_n":32,"predicted_ms":400.0,"predicted_per_second":80.0,"prompt_n":16,"prompt_ms":12.5,"cache_n":112,"internal_path":"/Users/alice/secret"}}`,
			`data: [DONE]`,
		}
		for _, line := range chunks {
			_, _ = w.Write([]byte(line + "\n\n"))
			if flusher != nil {
				flusher.Flush()
			}
		}
	})

	// Non-stream check
	resp, raw := postGatewayJSON(t, baseURL, apiKey, "/v1/chat/completions", map[string]any{
		"model":    "qwen3-14b",
		"messages": []map[string]any{{"role": "user", "content": "hi"}},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("non-stream status=%d body=%s", resp.StatusCode, string(raw))
	}
	if strings.Contains(string(raw), "MUST_BE_STRIPPED") || strings.Contains(string(raw), "secret_debug_prompt") {
		t.Fatalf("unexpected untrusted timing field leaked: %s", string(raw))
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("decode non-stream: %v", err)
	}
	timings, ok := doc["timings"].(map[string]any)
	if !ok {
		t.Fatalf("expected timings map in non-stream response, got %#v", doc["timings"])
	}
	if timings["predicted_n"] != float64(40) || timings["cache_n"] != float64(160) || timings["predicted_per_second"] != 79.92 || timings["prompt_ms"] != 25.0 {
		t.Fatalf("unexpected sanitized timings: %#v", timings)
	}
	usage := doc["usage"].(map[string]any)
	details := usage["prompt_tokens_details"].(map[string]any)
	if details["cached_tokens"] != float64(160) {
		t.Fatalf("cached_tokens = %#v, want 160", details["cached_tokens"])
	}

	// Stream check (also verifies timings.cache_n backfills usage.prompt_tokens_details.cached_tokens)
	sResp, sRaw := postGatewayJSON(t, baseURL, apiKey, "/v1/chat/completions", map[string]any{
		"model":    "qwen3-14b",
		"stream":   true,
		"messages": []map[string]any{{"role": "user", "content": "hi"}},
	})
	if sResp.StatusCode != http.StatusOK {
		t.Fatalf("stream status=%d body=%s", sResp.StatusCode, string(sRaw))
	}
	sBody := string(sRaw)
	if strings.Contains(sBody, "internal_path") || strings.Contains(sBody, "/Users/alice") {
		t.Fatalf("untrusted timing string leaked in SSE stream: %s", sBody)
	}
	var foundTailTimings, foundTailCached bool
	for _, line := range strings.Split(sBody, "\n") {
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		payload := strings.TrimPrefix(line, "data: ")
		if payload == "[DONE]" {
			continue
		}
		var chunk map[string]any
		if err := json.Unmarshal([]byte(payload), &chunk); err != nil {
			t.Fatalf("invalid SSE JSON %q: %v", payload, err)
		}
		if tm, ok := chunk["timings"].(map[string]any); ok {
			if tm["predicted_n"] == float64(32) && tm["predicted_ms"] == 400.0 && tm["predicted_per_second"] == 80.0 && tm["prompt_n"] == float64(16) && tm["prompt_ms"] == 12.5 && tm["cache_n"] == float64(112) {
				foundTailTimings = true
			}
		}
		if u, ok := chunk["usage"].(map[string]any); ok {
			if pd, ok := u["prompt_tokens_details"].(map[string]any); ok && pd["cached_tokens"] == float64(112) {
				foundTailCached = true
			}
		}
	}
	if !foundTailTimings || !foundTailCached {
		t.Fatalf("stream missing timings=%v or cached_tokens=%v\nbody:\n%s", foundTailTimings, foundTailCached, sBody)
	}
}

func TestAnthropicAndResponsesCacheStatsMapping(t *testing.T) {
	_, baseURL, apiKey := startTelemetryTestGateway(t, func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		stream, _ := req["stream"].(bool)
		if !stream {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"id":"chatcmpl-c1",
				"object":"chat.completion",
				"created":1700000000,
				"model":"qwen3-14b",
				"choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],
				"usage":{
					"prompt_tokens":300,
					"completion_tokens":50,
					"total_tokens":350,
					"prompt_tokens_details":{"cached_tokens":240}
				},
				"timings":{"predicted_n":50,"predicted_ms":625.0,"cache_n":240}
			}`))
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		chunks := []string{
			`data: {"id":"chatcmpl-cs1","object":"chat.completion.chunk","created":1700000000,"model":"qwen3-14b","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}`,
			`data: {"id":"chatcmpl-cs1","object":"chat.completion.chunk","created":1700000000,"model":"qwen3-14b","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`,
			`data: {"id":"chatcmpl-cs1","object":"chat.completion.chunk","created":1700000000,"model":"qwen3-14b","choices":[],"usage":{"prompt_tokens":300,"completion_tokens":50,"total_tokens":350},"timings":{"cache_n":210}}`,
			`data: [DONE]`,
		}
		for _, line := range chunks {
			_, _ = w.Write([]byte(line + "\n\n"))
			if flusher != nil {
				flusher.Flush()
			}
		}
	})

	// 1. Anthropic non-stream
	resp, raw := postGatewayJSON(t, baseURL, apiKey, "/v1/messages", map[string]any{
		"model":      "qwen3-14b",
		"max_tokens": 128,
		"messages":   []map[string]any{{"role": "user", "content": "hi"}},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("anthropic non-stream status=%d body=%s", resp.StatusCode, string(raw))
	}
	var anthDoc map[string]any
	if err := json.Unmarshal(raw, &anthDoc); err != nil {
		t.Fatalf("decode anthropic non-stream: %v", err)
	}
	anthUsage := anthDoc["usage"].(map[string]any)
	if anthUsage["input_tokens"] != float64(60) {
		t.Fatalf("anthropic non-stream input_tokens = %#v, want 60 (300 - 240 uncached)", anthUsage["input_tokens"])
	}
	if anthUsage["cache_read_input_tokens"] != float64(240) {
		t.Fatalf("anthropic non-stream cache_read_input_tokens = %#v, want 240", anthUsage["cache_read_input_tokens"])
	}

	// 2. Anthropic stream (timings.cache_n fallback: 300 total - 210 cached = 90 uncached input_tokens)
	sResp, sRaw := postGatewayJSON(t, baseURL, apiKey, "/v1/messages", map[string]any{
		"model":      "qwen3-14b",
		"max_tokens": 128,
		"stream":     true,
		"messages":   []map[string]any{{"role": "user", "content": "hi"}},
	})
	if sResp.StatusCode != http.StatusOK {
		t.Fatalf("anthropic stream status=%d body=%s", sResp.StatusCode, string(sRaw))
	}
	if !strings.Contains(string(sRaw), `"cache_read_input_tokens":210`) || !strings.Contains(string(sRaw), `"input_tokens":90`) {
		t.Fatalf("anthropic stream expected input_tokens:90 and cache_read_input_tokens:210:\n%s", string(sRaw))
	}

	// 3. Responses non-stream
	rResp, rRaw := postGatewayJSON(t, baseURL, apiKey, "/v1/responses", map[string]any{
		"model": "qwen3-14b",
		"input": "hi",
	})
	if rResp.StatusCode != http.StatusOK {
		t.Fatalf("responses non-stream status=%d body=%s", rResp.StatusCode, string(rRaw))
	}
	var respDoc map[string]any
	if err := json.Unmarshal(rRaw, &respDoc); err != nil {
		t.Fatalf("decode responses non-stream: %v", err)
	}
	rUsage := respDoc["usage"].(map[string]any)
	inDetails := rUsage["input_tokens_details"].(map[string]any)
	if inDetails["cached_tokens"] != float64(240) {
		t.Fatalf("responses non-stream input_tokens_details.cached_tokens = %#v, want 240", inDetails["cached_tokens"])
	}

	// 4. Responses stream (timings.cache_n fallback)
	rsResp, rsRaw := postGatewayJSON(t, baseURL, apiKey, "/v1/responses", map[string]any{
		"model":  "qwen3-14b",
		"input":  "hi",
		"stream": true,
	})
	if rsResp.StatusCode != http.StatusOK {
		t.Fatalf("responses stream status=%d body=%s", rsResp.StatusCode, string(rsRaw))
	}
	if !strings.Contains(string(rsRaw), `"input_tokens_details":{"cached_tokens":210}`) {
		t.Fatalf("responses stream missing input_tokens_details.cached_tokens:210:\n%s", string(rsRaw))
	}
}

func TestTelemetryPassthroughBackwardCompatWhenAbsent(t *testing.T) {
	_, baseURL, apiKey := startTelemetryTestGateway(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"id":"chatcmpl-legacy",
			"object":"chat.completion",
			"created":1700000000,
			"model":"qwen3-14b",
			"choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],
			"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}
		}`))
	})

	// Chat omits timings & prompt_tokens_details
	_, chatRaw := postGatewayJSON(t, baseURL, apiKey, "/v1/chat/completions", map[string]any{
		"model":    "qwen3-14b",
		"messages": []map[string]any{{"role": "user", "content": "hi"}},
	})
	var chatDoc map[string]any
	_ = json.Unmarshal(chatRaw, &chatDoc)
	if _, hasTimings := chatDoc["timings"]; hasTimings {
		t.Fatalf("legacy response should not fabricate timings: %s", string(chatRaw))
	}
	if u := chatDoc["usage"].(map[string]any); u["prompt_tokens_details"] != nil {
		t.Fatalf("legacy response should not fabricate prompt_tokens_details: %s", string(chatRaw))
	}

	// Anthropic omits cache_read_input_tokens
	_, anthRaw := postGatewayJSON(t, baseURL, apiKey, "/v1/messages", map[string]any{
		"model":      "qwen3-14b",
		"max_tokens": 32,
		"messages":   []map[string]any{{"role": "user", "content": "hi"}},
	})
	var anthDoc map[string]any
	_ = json.Unmarshal(anthRaw, &anthDoc)
	if u := anthDoc["usage"].(map[string]any); u["cache_read_input_tokens"] != nil {
		t.Fatalf("legacy anthropic should not fabricate cache_read_input_tokens: %s", string(anthRaw))
	}

	// Responses omits input_tokens_details
	_, respRaw := postGatewayJSON(t, baseURL, apiKey, "/v1/responses", map[string]any{
		"model": "qwen3-14b",
		"input": "hi",
	})
	var respDoc map[string]any
	_ = json.Unmarshal(respRaw, &respDoc)
	if u := respDoc["usage"].(map[string]any); u["input_tokens_details"] != nil {
		t.Fatalf("legacy responses should not fabricate input_tokens_details: %s", string(respRaw))
	}
}

func TestTelemetrySanitizerDropsAbnormalOptionalValuesWithoutBreakingSerialization(t *testing.T) {
	// Unit-level NaN / Inf / negative / huge / wrong-type checks.
	clean := sanitizeTimingsMap(map[string]any{
		"predicted_n":          42,
		"predicted_ms":         math.NaN(),
		"predicted_per_second": math.Inf(1),
		"prompt_n":             -10,
		"prompt_ms":            -1.5,
		"prompt_per_second":    1e12, // above maxTelemetryTokensPerSec
		"cache_n":              "not-a-number",
	})
	if len(clean) != 1 || clean["predicted_n"] != 42 {
		t.Fatalf("sanitizeTimingsMap = %#v, want only predicted_n=42", clean)
	}
	if _, err := json.Marshal(clean); err != nil {
		t.Fatalf("sanitized timings failed json.Marshal: %v", err)
	}

	// applyChatTelemetryPassthrough removes invalid negative cached_tokens cleanly.
	doc := map[string]any{
		"timings": map[string]any{
			"predicted_n":  16,
			"predicted_ms": math.Inf(-1),
		},
		"usage": map[string]any{
			"prompt_tokens": 100,
			"prompt_tokens_details": map[string]any{
				"cached_tokens": -25,
				"audio_tokens":  "bad",
			},
		},
	}
	applyChatTelemetryPassthrough(doc, nil)
	encoded, err := json.Marshal(doc)
	if err != nil {
		t.Fatalf("json.Marshal after sanitize failed: %v", err)
	}
	if strings.Contains(string(encoded), "-25") || strings.Contains(string(encoded), "prompt_tokens_details") {
		t.Fatalf("abnormal prompt_tokens_details leaked into output: %s", string(encoded))
	}

	// End-to-end HTTP check across Chat, Anthropic, and Responses with malformed optional telemetry.
	_, baseURL, apiKey := startTelemetryTestGateway(t, func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		stream, _ := req["stream"].(bool)
		if !stream {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"id":"chatcmpl-bad-tel",
				"object":"chat.completion",
				"created":1700000000,
				"model":"qwen3-14b",
				"choices":[{"index":0,"message":{"role":"assistant","content":"still works"},"finish_reason":"stop"}],
				"usage":{
					"prompt_tokens":300,
					"completion_tokens":10,
					"total_tokens":310,
					"prompt_tokens_details":{"cached_tokens":-50}
				},
				"timings":{
					"predicted_n":10,
					"predicted_ms":-4.2,
					"predicted_per_second":999999999999,
					"prompt_n":"oops",
					"cache_n":240
				}
			}`))
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		chunks := []string{
			`data: {"id":"chatcmpl-bad-s","object":"chat.completion.chunk","created":1700000000,"model":"qwen3-14b","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}`,
			`data: {"id":"chatcmpl-bad-s","object":"chat.completion.chunk","created":1700000000,"model":"qwen3-14b","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":300,"completion_tokens":10,"total_tokens":310,"prompt_tokens_details":"corrupt"},"timings":"not-an-object"}`,
			`data: [DONE]`,
		}
		for _, line := range chunks {
			_, _ = w.Write([]byte(line + "\n\n"))
			if flusher != nil {
				flusher.Flush()
			}
		}
	})

	// Chat non-stream drops negative cached_tokens & out-of-range timings while preserving valid predicted_n & cache_n backfill.
	chatResp, chatRaw := postGatewayJSON(t, baseURL, apiKey, "/v1/chat/completions", map[string]any{
		"model":    "qwen3-14b",
		"messages": []map[string]any{{"role": "user", "content": "hi"}},
	})
	if chatResp.StatusCode != http.StatusOK {
		t.Fatalf("chat status=%d body=%s", chatResp.StatusCode, string(chatRaw))
	}
	var chatDoc map[string]any
	if err := json.Unmarshal(chatRaw, &chatDoc); err != nil {
		t.Fatalf("chat invalid JSON: %v", err)
	}
	tm := chatDoc["timings"].(map[string]any)
	if tm["predicted_n"] != float64(10) || tm["cache_n"] != float64(240) {
		t.Fatalf("unexpected valid timings fields: %#v", tm)
	}
	if _, hasBad := tm["predicted_ms"]; hasBad {
		t.Fatalf("negative predicted_ms leaked: %#v", tm)
	}
	if _, hasHuge := tm["predicted_per_second"]; hasHuge {
		t.Fatalf("out-of-range predicted_per_second leaked: %#v", tm)
	}
	if _, hasStr := tm["prompt_n"]; hasStr {
		t.Fatalf("string prompt_n leaked: %#v", tm)
	}
	pd := chatDoc["usage"].(map[string]any)["prompt_tokens_details"].(map[string]any)
	if pd["cached_tokens"] != float64(240) {
		t.Fatalf("expected valid cache_n backfill after dropping negative cached_tokens, got %#v", pd)
	}

	// Anthropic non-stream survives malformed optional fields and computes 300 - 240 = 60.
	anthResp, anthRaw := postGatewayJSON(t, baseURL, apiKey, "/v1/messages", map[string]any{
		"model":      "qwen3-14b",
		"max_tokens": 32,
		"messages":   []map[string]any{{"role": "user", "content": "hi"}},
	})
	if anthResp.StatusCode != http.StatusOK {
		t.Fatalf("anthropic status=%d body=%s", anthResp.StatusCode, string(anthRaw))
	}
	var anthDoc map[string]any
	_ = json.Unmarshal(anthRaw, &anthDoc)
	au := anthDoc["usage"].(map[string]any)
	if au["input_tokens"] != float64(60) || au["cache_read_input_tokens"] != float64(240) {
		t.Fatalf("anthropic usage = %#v, want input_tokens=60 cache_read_input_tokens=240", au)
	}

	// Streaming Chat, Anthropic, and Responses survive non-object timings / prompt_tokens_details cleanly.
	for _, tc := range []struct {
		path string
		body map[string]any
	}{
		{"/v1/chat/completions", map[string]any{"model": "qwen3-14b", "stream": true, "messages": []map[string]any{{"role": "user", "content": "hi"}}}},
		{"/v1/messages", map[string]any{"model": "qwen3-14b", "max_tokens": 32, "stream": true, "messages": []map[string]any{{"role": "user", "content": "hi"}}}},
		{"/v1/responses", map[string]any{"model": "qwen3-14b", "stream": true, "input": "hi"}},
	} {
		sResp, sRaw := postGatewayJSON(t, baseURL, apiKey, tc.path, tc.body)
		if sResp.StatusCode != http.StatusOK {
			t.Fatalf("%s stream status=%d body=%s", tc.path, sResp.StatusCode, string(sRaw))
		}
		if strings.Contains(string(sRaw), `"not-an-object"`) || strings.Contains(string(sRaw), `"corrupt"`) {
			t.Fatalf("%s stream leaked malformed optional telemetry:\n%s", tc.path, string(sRaw))
		}
	}
}

func TestUnifiedGatewaySurvivesOverflowingJSON1e400InNonStreamAndSSE(t *testing.T) {
	t.Parallel()

	_, baseURL, apiKey := startTelemetryTestGateway(t, func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		isStream, _ := req["stream"].(bool)
		if isStream {
			w.Header().Set("Content-Type", "text/event-stream")
			flusher, _ := w.(http.Flusher)
			chunks := []string{
				`data: {"id":"chatcmpl-overflow-s","object":"chat.completion.chunk","created":1730000000,"model":"qwen3-14b","choices":[{"index":0,"delta":{"role":"assistant","content":"still ok"},"finish_reason":null}]}`,
				`data: {"id":"chatcmpl-overflow-s","object":"chat.completion.chunk","created":1730000000,"model":"qwen3-14b","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":200,"completion_tokens":22,"total_tokens":222,"prompt_tokens_details":{"cached_tokens":1e400,"audio_tokens":1e400}},"timings":{"predicted_n":22,"predicted_ms":1e400,"predicted_per_second":1e400,"cache_n":96}}`,
				`data: [DONE]`,
			}
			for _, line := range chunks {
				_, _ = w.Write([]byte(line + "\n\n"))
				if flusher != nil {
					flusher.Flush()
				}
			}
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"id":"chatcmpl-1e400",
			"object":"chat.completion",
			"created":1730000000,
			"model":"qwen3-14b",
			"choices":[{"index":0,"message":{"role":"assistant","content":"still ok"},"finish_reason":"stop"}],
			"usage":{"prompt_tokens":200,"completion_tokens":22,"total_tokens":222,"prompt_tokens_details":{"cached_tokens":1e400,"audio_tokens":1e400}},
			"timings":{"predicted_n":22,"predicted_ms":1e400,"predicted_per_second":1e400,"cache_n":96}
		}`))
	})

	// 1. OpenAI Chat Completions non-stream survives 1e400, drops overflowing fields, preserves valid siblings.
	chatResp, chatRaw := postGatewayJSON(t, baseURL, apiKey, "/v1/chat/completions", map[string]any{
		"model":    "qwen3-14b",
		"messages": []map[string]any{{"role": "user", "content": "hi"}},
	})
	if chatResp.StatusCode != http.StatusOK {
		t.Fatalf("chat non-stream status=%d body=%s", chatResp.StatusCode, string(chatRaw))
	}
	var chatOut map[string]any
	if err := json.Unmarshal(chatRaw, &chatOut); err != nil {
		t.Fatalf("unmarshal chat non-stream: %v", err)
	}
	tm, _ := chatOut["timings"].(map[string]any)
	if tm["predicted_n"] != float64(22) || tm["cache_n"] != float64(96) {
		t.Fatalf("expected valid timings siblings preserved, got %+v", tm)
	}
	if _, bad := tm["predicted_ms"]; bad {
		t.Fatalf("1e400 predicted_ms leaked: %+v", tm)
	}
	if _, bad := tm["predicted_per_second"]; bad {
		t.Fatalf("1e400 predicted_per_second leaked: %+v", tm)
	}
	usageMap, _ := chatOut["usage"].(map[string]any)
	pd, _ := usageMap["prompt_tokens_details"].(map[string]any)
	if pd["cached_tokens"] != float64(96) {
		t.Fatalf("expected valid cache_n=96 backfill after dropping 1e400 cached_tokens, got %+v", pd)
	}
	if _, bad := pd["audio_tokens"]; bad {
		t.Fatalf("1e400 audio_tokens leaked: %+v", pd)
	}

	// 2. OpenAI Chat Completions SSE stream survives 1e400.
	streamResp, streamRaw := postGatewayJSON(t, baseURL, apiKey, "/v1/chat/completions", map[string]any{
		"model":    "qwen3-14b",
		"stream":   true,
		"messages": []map[string]any{{"role": "user", "content": "hi"}},
	})
	if streamResp.StatusCode != http.StatusOK {
		t.Fatalf("chat stream status=%d body=%s", streamResp.StatusCode, string(streamRaw))
	}
	if !strings.Contains(string(streamRaw), "still ok") || !strings.Contains(string(streamRaw), "[DONE]") {
		t.Fatalf("chat stream missing text or [DONE]: %s", string(streamRaw))
	}
	if strings.Contains(string(streamRaw), "1e400") || strings.Contains(string(streamRaw), "predicted_ms") {
		t.Fatalf("chat stream leaked overflowing field: %s", string(streamRaw))
	}

	// 3. Anthropic Messages non-stream + stream survive 1e400 and report 200-96 = 104 uncached + 96 cached.
	anthResp, anthRaw := postGatewayJSON(t, baseURL, apiKey, "/v1/messages", map[string]any{
		"model":      "qwen3-14b",
		"max_tokens": 64,
		"messages":   []map[string]any{{"role": "user", "content": "hi"}},
	})
	if anthResp.StatusCode != http.StatusOK {
		t.Fatalf("anthropic non-stream status=%d body=%s", anthResp.StatusCode, string(anthRaw))
	}
	var anthOut map[string]any
	if err := json.Unmarshal(anthRaw, &anthOut); err != nil {
		t.Fatalf("unmarshal anthropic non-stream: %v", err)
	}
	au, _ := anthOut["usage"].(map[string]any)
	if au["input_tokens"] != float64(104) || au["cache_read_input_tokens"] != float64(96) {
		t.Fatalf("anthropic non-stream usage = %+v, want input_tokens=104 cache_read_input_tokens=96", au)
	}

	anthStreamResp, anthStreamRaw := postGatewayJSON(t, baseURL, apiKey, "/v1/messages", map[string]any{
		"model":      "qwen3-14b",
		"max_tokens": 64,
		"stream":     true,
		"messages":   []map[string]any{{"role": "user", "content": "hi"}},
	})
	if anthStreamResp.StatusCode != http.StatusOK || !strings.Contains(string(anthStreamRaw), "still ok") {
		t.Fatalf("anthropic stream status=%d body=%s", anthStreamResp.StatusCode, string(anthStreamRaw))
	}
	if !strings.Contains(string(anthStreamRaw), `"input_tokens":104`) || !strings.Contains(string(anthStreamRaw), `"cache_read_input_tokens":96`) {
		t.Fatalf("anthropic stream usage mismatch: %s", string(anthStreamRaw))
	}

	// 4. OpenAI Responses non-stream + stream survive 1e400.
	respResp, respRaw := postGatewayJSON(t, baseURL, apiKey, "/v1/responses", map[string]any{
		"model": "qwen3-14b",
		"input": "hi",
	})
	if respResp.StatusCode != http.StatusOK || !strings.Contains(string(respRaw), "still ok") {
		t.Fatalf("responses non-stream status=%d body=%s", respResp.StatusCode, string(respRaw))
	}
	respStreamResp, respStreamRaw := postGatewayJSON(t, baseURL, apiKey, "/v1/responses", map[string]any{
		"model":  "qwen3-14b",
		"input":  "hi",
		"stream": true,
	})
	if respStreamResp.StatusCode != http.StatusOK || !strings.Contains(string(respStreamRaw), "still ok") {
		t.Fatalf("responses stream status=%d body=%s", respStreamResp.StatusCode, string(respStreamRaw))
	}
}
