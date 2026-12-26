package unifiedgateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestResponsesContinuationMultiTurnAndToolCalls(t *testing.T) {
	var (
		reqMu        sync.Mutex
		seenPayloads []map[string]any
		turn         atomic.Int32
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var payload map[string]any
		_ = json.Unmarshal(raw, &payload)
		reqMu.Lock()
		seenPayloads = append(seenPayloads, payload)
		reqMu.Unlock()

		n := turn.Add(1)
		streamReq, _ := payload["stream"].(bool)
		if streamReq {
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprintf(w, "data: %s\n\n", `{"id":"chatcmpl-3","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"Pack sunglasses!"},"finish_reason":null}]}`)
			_, _ = fmt.Fprintf(w, "data: %s\n\n", `{"id":"chatcmpl-3","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":30,"completion_tokens":4,"total_tokens":34}}`)
			_, _ = fmt.Fprintf(w, "data: [DONE]\n\n")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch n {
		case 1:
			// Turn 1: model responds with a function tool call.
			_, _ = w.Write([]byte(`{"id":"chatcmpl-1","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"","tool_calls":[{"id":"call_weather_1","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Tokyo\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":8,"total_tokens":18}}`))
		case 2:
			// Turn 2: after function_call_output, model answers in text.
			_, _ = w.Write([]byte(`{"id":"chatcmpl-2","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"Tokyo is 22C and sunny."},"finish_reason":"stop"}],"usage":{"prompt_tokens":20,"completion_tokens":7,"total_tokens":27}}`))
		default:
			_, _ = w.Write([]byte(`{"id":"chatcmpl-4","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"Ephemeral reply."},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":3,"total_tokens":8}}`))
		}
	}))
	defer upstream.Close()

	cat := &fakeCatalog{
		models: []ModelInfo{
			{
				ID:             "qwen3.5-9b",
				Name:           "Qwen 3.5 9B",
				PiModel:        "local/qwen3.5-9b",
				State:          "loaded",
				Engine:         "omlx",
				BaseURL:        upstream.URL,
				ServedModel:    "qwen3.5-9b",
				MaxConcurrency: 4,
				Installed:      true,
			},
		},
	}

	var nowMu sync.Mutex
	curTime := time.Date(2026, 12, 27, 1, 0, 0, 0, time.UTC)
	nowFn := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return curTime
	}

	svc, err := NewService(Options{
		StateDirectory: t.TempDir(),
		Catalog:        cat,
		AirgapEnabled:  func() bool { return false },
		DiscoverLANIPs: func() []string { return nil },
		Now:            nowFn,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	port := freeLoopbackPort(t)
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	snap, err := svc.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	key, _ := svc.SecretAPIKey()

	postResponses := func(body map[string]any) (*http.Response, []byte) {
		raw, _ := json.Marshal(body)
		req, _ := http.NewRequest(http.MethodPost, snap.Endpoints.OpenAIResponses, bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer "+key)
		req.Header.Set("Content-Type", "application/json")
		resp, doErr := http.DefaultClient.Do(req)
		if doErr != nil {
			t.Fatalf("POST /v1/responses: %v", doErr)
		}
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp, b
	}

	// Turn 1: initial question with instructions -> tool call response stored.
	r1, b1 := postResponses(map[string]any{
		"model":        "qwen3.5-9b",
		"instructions": "You are a concise weather bot.",
		"input":        "Weather in Tokyo?",
		"tools": []map[string]any{{
			"type": "function",
			"name": "get_weather",
			"parameters": map[string]any{
				"type": "object",
			},
		}},
	})
	if r1.StatusCode != http.StatusOK {
		t.Fatalf("turn 1 status=%d body=%s", r1.StatusCode, b1)
	}
	var resp1 struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(b1, &resp1); err != nil || !strings.HasPrefix(resp1.ID, "resp_") {
		t.Fatalf("unexpected turn 1 response: %s", b1)
	}

	// Turn 2: pass previous_response_id + function_call_output -> must include system, user, assistant(tool_calls), tool.
	r2, b2 := postResponses(map[string]any{
		"model":                "qwen3.5-9b",
		"previous_response_id": resp1.ID,
		"input": []map[string]any{{
			"type":    "function_call_output",
			"call_id": "call_weather_1",
			"output":  `{"temp_c":22,"condition":"sunny"}`,
		}},
	})
	if r2.StatusCode != http.StatusOK {
		t.Fatalf("turn 2 status=%d body=%s", r2.StatusCode, b2)
	}
	var resp2 struct {
		ID                 string `json:"id"`
		PreviousResponseID string `json:"previous_response_id"`
		OutputText         string `json:"output_text"`
	}
	if err := json.Unmarshal(b2, &resp2); err != nil {
		t.Fatalf("decode turn 2: %v", err)
	}
	if resp2.PreviousResponseID != resp1.ID || resp2.OutputText != "Tokyo is 22C and sunny." {
		t.Fatalf("unexpected turn 2: %+v", resp2)
	}

	reqMu.Lock()
	msgs2, _ := seenPayloads[1]["messages"].([]any)
	reqMu.Unlock()
	if len(msgs2) != 4 {
		t.Fatalf("expected 4 stitched messages on turn 2 (system, user, assistant+tool_calls, tool), got %d: %#v", len(msgs2), msgs2)
	}
	if m2, _ := msgs2[2].(map[string]any); m2["role"] != "assistant" || m2["tool_calls"] == nil {
		t.Fatalf("expected assistant tool_calls at index 2, got %#v", msgs2[2])
	}
	if m3, _ := msgs2[3].(map[string]any); m3["role"] != "tool" || m3["tool_call_id"] != "call_weather_1" {
		t.Fatalf("expected tool message at index 3, got %#v", msgs2[3])
	}

	// Turn 3 (streaming): continue from resp2 with new instructions override.
	r3, b3 := postResponses(map[string]any{
		"model":                "qwen3.5-9b",
		"previous_response_id": resp2.ID,
		"instructions":         "Be extra playful.",
		"input":                "What should I pack?",
		"stream":               true,
	})
	if r3.StatusCode != http.StatusOK {
		t.Fatalf("turn 3 stream status=%d body=%s", r3.StatusCode, b3)
	}
	if !strings.Contains(string(b3), "Pack sunglasses!") || !strings.Contains(string(b3), "response.completed") {
		t.Fatalf("unexpected turn 3 SSE: %s", b3)
	}
	reqMu.Lock()
	msgs3, _ := seenPayloads[2]["messages"].([]any)
	reqMu.Unlock()
	if len(msgs3) != 6 {
		t.Fatalf("expected 6 stitched messages on turn 3, got %d: %#v", len(msgs3), msgs3)
	}
	if sysMsg, _ := msgs3[0].(map[string]any); sysMsg["role"] != "system" || sysMsg["content"] != "Be extra playful." {
		t.Fatalf("expected overridden system instruction at index 0, got %#v", msgs3[0])
	}

	// store: false MUST NOT persist into cache.
	rNoStore, bNoStore := postResponses(map[string]any{
		"model": "qwen3.5-9b",
		"input": "ephemeral",
		"store": false,
	})
	if rNoStore.StatusCode != http.StatusOK {
		t.Fatalf("store=false status=%d body=%s", rNoStore.StatusCode, bNoStore)
	}
	var respNoStore struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(bNoStore, &respNoStore)
	rLookupNoStore, bLookupNoStore := postResponses(map[string]any{
		"model":                "qwen3.5-9b",
		"previous_response_id": respNoStore.ID,
		"input":                "follow up",
	})
	if rLookupNoStore.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for store:false response id, got %d: %s", rLookupNoStore.StatusCode, bLookupNoStore)
	}

	// Advance clock past 15-minute TTL -> resp1 must expire and fail closed with 400.
	nowMu.Lock()
	curTime = curTime.Add(16 * time.Minute)
	nowMu.Unlock()
	rExpired, bExpired := postResponses(map[string]any{
		"model":                "qwen3.5-9b",
		"previous_response_id": resp1.ID,
		"input":                "too late",
	})
	if rExpired.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 after TTL expiry, got %d: %s", rExpired.StatusCode, bExpired)
	}
}

func TestResponsesStoreIsolationBoundsAndLifecyclePurge(t *testing.T) {
	now := time.Date(2026, 12, 27, 2, 0, 0, 0, time.UTC)

	// 1. LRU eviction above 64 entries and oversized entry skip.
	store := newResponsesStore(responsesStoreOptions{
		maxEntries:    64,
		maxEntryBytes: 2048,
		maxTotalBytes: 16 << 20,
		ttl:           15 * time.Minute,
	})
	for i := 0; i < 70; i++ {
		id := fmt.Sprintf("resp_%04d", i)
		ok := store.Put(id, 1, listenerBoundaryLocal, "model-a", []map[string]any{
			{"role": "user", "content": fmt.Sprintf("msg-%d", i)},
		}, false, 1, now)
		if !ok {
			t.Fatalf("expected Put %s to succeed", id)
		}
	}
	if store.Len() != 64 {
		t.Fatalf("expected LRU capped at 64 entries, got %d", store.Len())
	}
	// Oldest 6 (0..5) must be evicted; newest (69) must remain.
	if _, err := store.Lookup("resp_0000", 1, listenerBoundaryLocal, "model-a", now); err == nil {
		t.Fatal("expected oldest LRU entry resp_0000 to be evicted")
	}
	if _, err := store.Lookup("resp_0069", 1, listenerBoundaryLocal, "model-a", now); err != nil {
		t.Fatalf("expected newest entry resp_0069 to remain: %v", err)
	}

	// Oversized single entry must be skipped safely without evicting existing entries.
	hugeContent := strings.Repeat("A", 3000)
	if ok := store.Put("resp_huge", 1, listenerBoundaryLocal, "model-a", []map[string]any{
		{"role": "user", "content": hugeContent},
	}, false, 1, now); ok {
		t.Fatal("expected oversized entry (>maxEntryBytes) to be skipped")
	}
	if store.Len() != 64 {
		t.Fatalf("oversized skip should leave existing entries intact, got len=%d", store.Len())
	}

	// 2. Strict isolation by boundary, keyVersion, and canonicalModelID.
	if _, err := store.Lookup("resp_0069", 1, listenerBoundaryLAN, "model-a", now); err == nil {
		t.Fatal("expected cross-boundary (LAN -> loopback) lookup to fail closed")
	}
	if _, err := store.Lookup("resp_0069", 2, listenerBoundaryLocal, "model-a", now); err == nil {
		t.Fatal("expected mismatched keyVersion lookup to fail closed")
	}
	if _, err := store.Lookup("resp_0069", 1, listenerBoundaryLocal, "model-b", now); err == nil {
		t.Fatal("expected cross-model lookup to fail closed")
	}

	// 3. Chain depth cap prevents infinite loops / unbounded depth.
	store.Put("resp_deep", 1, listenerBoundaryLocal, "model-a", []map[string]any{
		{"role": "user", "content": "deep"},
	}, false, defaultResponsesMaxChainDepth, now)
	if _, err := store.Lookup("resp_deep", 1, listenerBoundaryLocal, "model-a", now); !errors.Is(err, errResponsesChainTooDeep) {
		t.Fatalf("expected errResponsesChainTooDeep at max depth, got %v", err)
	}
}

func TestResponsesCachePurgedOnKeyRotationAirgapStopAndModelHide(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-ok","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":2,"total_tokens":6}}`))
	}))
	defer upstream.Close()

	cat := &fakeCatalog{
		models: []ModelInfo{{
			ID:             "qwen3.5-9b",
			Name:           "Qwen 3.5 9B",
			PiModel:        "local/qwen3.5-9b",
			State:          "loaded",
			Engine:         "omlx",
			BaseURL:        upstream.URL,
			ServedModel:    "qwen3.5-9b",
			MaxConcurrency: 4,
			Installed:      true,
		}},
	}
	svc, err := NewService(Options{
		StateDirectory: t.TempDir(),
		Catalog:        cat,
		AirgapEnabled:  func() bool { return false },
		DiscoverLANIPs: func() []string { return nil },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	port := freeLoopbackPort(t)
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	snap, err := svc.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}

	call := func(apiKey string, body map[string]any) (int, map[string]any) {
		raw, _ := json.Marshal(body)
		req, _ := http.NewRequest(http.MethodPost, snap.Endpoints.OpenAIResponses, bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "application/json")
		resp, doErr := http.DefaultClient.Do(req)
		if doErr != nil {
			t.Fatalf("POST /v1/responses: %v", doErr)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	key1, _ := svc.SecretAPIKey()
	st, out1 := call(key1, map[string]any{"model": "qwen3.5-9b", "input": "hello"})
	if st != http.StatusOK {
		t.Fatalf("initial call failed: %d %v", st, out1)
	}
	id1, _ := out1["id"].(string)
	if svc.responsesStore.Len() != 1 {
		t.Fatalf("expected 1 cached response, got %d", svc.responsesStore.Len())
	}

	// 1. Key rotation MUST immediately clear cache and reject previous_response_id under new key.
	key2, _, err := svc.RotateAPIKey()
	if err != nil {
		t.Fatalf("RotateAPIKey: %v", err)
	}
	if svc.responsesStore.Len() != 0 {
		t.Fatalf("expected responses cache empty after RotateAPIKey, got %d", svc.responsesStore.Len())
	}
	st, _ = call(key2, map[string]any{"model": "qwen3.5-9b", "previous_response_id": id1, "input": "after rotate"})
	if st != http.StatusBadRequest {
		t.Fatalf("expected 400 after key rotation, got %d", st)
	}

	// 2. Hiding model MUST fail closed even if previous_response_id exists.
	st, out2 := call(key2, map[string]any{"model": "qwen3.5-9b", "input": "fresh"})
	if st != http.StatusOK {
		t.Fatalf("fresh call failed: %d", st)
	}
	id2, _ := out2["id"].(string)
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{
		ModelExposure: map[string]bool{"qwen3.5-9b": false},
	}); err != nil {
		t.Fatalf("hide model: %v", err)
	}
	st, _ = call(key2, map[string]any{"model": "qwen3.5-9b", "previous_response_id": id2, "input": "hidden"})
	if st != http.StatusNotFound {
		t.Fatalf("expected 404 for hidden model, got %d", st)
	}
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{
		ModelExposure: map[string]bool{"qwen3.5-9b": true},
	}); err != nil {
		t.Fatalf("re-expose model: %v", err)
	}

	// 3. Airgap activation MUST immediately clear the responses cache.
	if svc.responsesStore.Len() == 0 {
		t.Fatal("expected cached response before airgap test")
	}
	svc.SetAirgapEnabled(true)
	if svc.responsesStore.Len() != 0 {
		t.Fatalf("expected responses cache cleared on SetAirgapEnabled(true), got %d", svc.responsesStore.Len())
	}
	svc.SetAirgapEnabled(false)

	// 4. Stop() MUST clear the responses cache.
	st, _ = call(key2, map[string]any{"model": "qwen3.5-9b", "input": "before stop"})
	if st != http.StatusOK || svc.responsesStore.Len() != 1 {
		t.Fatalf("expected 1 cached response before Stop, st=%d len=%d", st, svc.responsesStore.Len())
	}
	if _, err := svc.Stop(context.Background()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if svc.responsesStore.Len() != 0 {
		t.Fatalf("expected responses cache cleared on Stop, got %d", svc.responsesStore.Len())
	}
}

func TestResponsesStoreConcurrentRaceStress(t *testing.T) {
	store := newResponsesStore(responsesStoreOptions{
		maxEntries:    32,
		maxEntryBytes: 8192,
		maxTotalBytes: 64 * 1024,
		ttl:           15 * time.Minute,
	})
	now := time.Now()
	var wg sync.WaitGroup
	for g := 0; g < 12; g++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for i := 0; i < 80; i++ {
				id := fmt.Sprintf("resp_w%d_%d", worker, i%10)
				store.Put(id, 1, listenerBoundaryLocal, "m1", []map[string]any{
					{"role": "user", "content": fmt.Sprintf("payload-%d-%d", worker, i)},
				}, false, 1, now.Add(time.Duration(i)*time.Second))
				_, _ = store.Lookup(id, 1, listenerBoundaryLocal, "m1", now.Add(time.Duration(i)*time.Second))
				if i%19 == 0 {
					store.Clear()
				}
			}
		}(g)
	}
	wg.Wait()
	if store.TotalBytes() < 0 || store.Len() > 32 {
		t.Fatalf("corrupted bounds after concurrent stress: len=%d bytes=%d", store.Len(), store.TotalBytes())
	}
}

// TestResponsesRejectsDuplicateAndNonCanonicalReservedKeys guards against P1-3:
// duplicate keys (exact or case-folding) and non-canonical reserved keys must
// fail closed with 400 and never bypass store:false to populate responsesStore.
func TestResponsesRejectsDuplicateAndNonCanonicalReservedKeys(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-1","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"should not run"},"finish_reason":"stop"}]}`))
	}))
	defer upstream.Close()

	cat := &fakeCatalog{
		models: []ModelInfo{{
			ID:             "qwen3.5-9b",
			Name:           "Qwen 3.5 9B",
			PiModel:        "local/qwen3.5-9b",
			State:          "loaded",
			Engine:         "omlx",
			BaseURL:        upstream.URL,
			ServedModel:    "qwen3.5-9b",
			MaxConcurrency: 4,
			Installed:      true,
		}},
	}
	svc, err := NewService(Options{
		StateDirectory: t.TempDir(),
		Catalog:        cat,
		AirgapEnabled:  func() bool { return false },
		DiscoverLANIPs: func() []string { return nil },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	port := freeLoopbackPort(t)
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	snap, err := svc.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	key, _ := svc.SecretAPIKey()

	cases := []struct {
		name string
		raw  string
	}{
		{
			name: "duplicate_exact_store_key",
			raw:  `{"model":"qwen3.5-9b","input":"hi","store":false,"store":true}`,
		},
		{
			name: "duplicate_case_folded_store_key",
			raw:  `{"model":"qwen3.5-9b","input":"hi","store":false,"Store":true}`,
		},
		{
			name: "non_canonical_Store_key",
			raw:  `{"model":"qwen3.5-9b","input":"hi","Store":false}`,
		},
		{
			name: "non_canonical_Previous_Response_Id",
			raw:  `{"model":"qwen3.5-9b","input":"hi","Previous_Response_Id":"resp_123"}`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req, _ := http.NewRequest(http.MethodPost, snap.Endpoints.OpenAIResponses, strings.NewReader(tc.raw))
			req.Header.Set("Authorization", "Bearer "+key)
			req.Header.Set("Content-Type", "application/json")
			resp, doErr := http.DefaultClient.Do(req)
			if doErr != nil {
				t.Fatalf("POST /v1/responses: %v", doErr)
			}
			body, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("%s: expected HTTP 400, got %d: %s", tc.name, resp.StatusCode, body)
			}
			if svc.responsesStore.Len() != 0 {
				t.Fatalf("%s: expected responsesStore.Len()==0, got %d", tc.name, svc.responsesStore.Len())
			}
		})
	}
}

// TestResponsesInFlightLoopbackBlockedFromRepopulatingAfterAirgapClear guards
// against P2-1: when Airgap clears the cache while a loopback request is in
// flight, the completing response must NOT write back into responsesStore even
// if Airgap is toggled back off before completion.
func TestResponsesInFlightLoopbackBlockedFromRepopulatingAfterAirgapClear(t *testing.T) {
	entered := make(chan struct{}, 2)
	release := make(chan struct{})

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		entered <- struct{}{}
		<-release
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-race","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"late reply"},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":2,"total_tokens":6}}`))
	}))
	defer upstream.Close()

	cat := &fakeCatalog{
		models: []ModelInfo{{
			ID:             "qwen3.5-9b",
			Name:           "Qwen 3.5 9B",
			PiModel:        "local/qwen3.5-9b",
			State:          "loaded",
			Engine:         "omlx",
			BaseURL:        upstream.URL,
			ServedModel:    "qwen3.5-9b",
			MaxConcurrency: 4,
			Installed:      true,
		}},
	}
	svc, err := NewService(Options{
		StateDirectory: t.TempDir(),
		Catalog:        cat,
		AirgapEnabled:  func() bool { return false },
		DiscoverLANIPs: func() []string { return nil },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	port := freeLoopbackPort(t)
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	snap, err := svc.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	key, _ := svc.SecretAPIKey()

	type callRes struct {
		status int
		err    error
	}
	done := make(chan callRes, 1)
	go func() {
		req, _ := http.NewRequest(http.MethodPost, snap.Endpoints.OpenAIResponses, strings.NewReader(`{"model":"qwen3.5-9b","input":"in flight"}`))
		req.Header.Set("Authorization", "Bearer "+key)
		req.Header.Set("Content-Type", "application/json")
		resp, doErr := http.DefaultClient.Do(req)
		if doErr != nil {
			done <- callRes{err: doErr}
			return
		}
		_, _ = io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		done <- callRes{status: resp.StatusCode}
	}()

	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		close(release)
		t.Fatal("timed out waiting for in-flight /v1/responses request to reach upstream")
	}

	// Activate Airgap while the loopback request is suspended -> Clear() bumps gen.
	svc.SetAirgapEnabled(true)
	// Also toggle Airgap off again before releasing to prove generation fence alone blocks stale writeback!
	svc.SetAirgapEnabled(false)
	close(release)

	res := <-done
	if res.err != nil {
		t.Fatalf("in-flight /v1/responses failed: %v", res.err)
	}
	if res.status != http.StatusOK {
		t.Fatalf("expected HTTP 200, got %d", res.status)
	}
	if svc.responsesStore.Len() != 0 {
		t.Fatalf("expected responsesStore.Len()==0 after mid-flight Airgap Clear, got %d", svc.responsesStore.Len())
	}
}

type fakeLibraryManager struct {
	mu          sync.Mutex
	downloadIDs []string
	cancelIDs   []string
	removeIDs   []string
	catalogSnap CatalogSnapshot
}

func (f *fakeLibraryManager) CatalogSnapshot(_ context.Context, _ bool) CatalogSnapshot {
	return f.catalogSnap
}

func (f *fakeLibraryManager) DownloadModel(_ context.Context, id string) error {
	f.mu.Lock()
	f.downloadIDs = append(f.downloadIDs, id)
	f.mu.Unlock()
	return nil
}

func (f *fakeLibraryManager) CancelModelDownload(_ context.Context, id string) error {
	f.mu.Lock()
	f.cancelIDs = append(f.cancelIDs, id)
	f.mu.Unlock()
	return nil
}

func (f *fakeLibraryManager) RemoveModel(_ context.Context, id string) error {
	f.mu.Lock()
	f.removeIDs = append(f.removeIDs, id)
	f.mu.Unlock()
	return nil
}

// TestCatalogAirgapFlagValidationAndActiveRemoveBusy guards P1-1 (airgap_blocked),
// P1-2 (Service-level active slot busy check), and P1-4 (strict ValidModelID).
func TestCatalogAirgapFlagValidationAndActiveRemoveBusy(t *testing.T) {
	mgr := &fakeLibraryManager{
		catalogSnap: CatalogSnapshot{
			Available: true,
			Models: []CatalogModelEntry{{
				ID:        "qwen3.5-9b:4bit",
				Name:      "Qwen 3.5 9B",
				Fit:       "unified",
				State:     "absent",
				Installed: false,
			}},
		},
	}
	svc, err := NewService(Options{
		StateDirectory: t.TempDir(),
		LibraryManager: mgr,
		AirgapEnabled:  func() bool { return false },
		DiscoverLANIPs: func() []string { return nil },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	// P1-1: CatalogSnapshot carries live airgap_blocked flag.
	if snap := svc.Catalog(context.Background(), false); snap.AirgapBlocked {
		t.Fatal("expected airgap_blocked=false when airgap is disabled")
	}
	svc.SetAirgapEnabled(true)
	if snap := svc.Catalog(context.Background(), false); !snap.AirgapBlocked {
		t.Fatal("expected airgap_blocked=true when airgap is active")
	}
	svc.SetAirgapEnabled(false)

	// P1-4: reject flag-like and path-traversal model IDs before touching LibraryManager.
	badIDs := []string{"", "--help", "-v", "../etc/passwd", "a/b", "qwen 3.5", ".hidden"}
	for _, bad := range badIDs {
		for _, fn := range []struct {
			op string
			do func(string) error
		}{
			{"download", func(id string) error { return svc.DownloadModel(context.Background(), id) }},
			{"cancel", func(id string) error { return svc.CancelModelDownload(context.Background(), id) }},
			{"remove", func(id string) error { return svc.RemoveModel(context.Background(), id) }},
		} {
			callErr := fn.do(bad)
			var gErr *GatewayError
			if !errors.As(callErr, &gErr) || gErr.Status != http.StatusBadRequest || gErr.Code != "INVALID_MODEL_ID" {
				t.Fatalf("%s(%q): want 400 INVALID_MODEL_ID, got %v", fn.op, bad, callErr)
			}
		}
	}
	if len(mgr.downloadIDs) != 0 || len(mgr.cancelIDs) != 0 || len(mgr.removeIDs) != 0 {
		t.Fatalf("invalid model IDs must never reach LibraryManager: %+v %+v %+v", mgr.downloadIDs, mgr.cancelIDs, mgr.removeIDs)
	}

	// P1-2: Service.RemoveModel refuses when gateway limiter holds an active slot.
	releaseSlot, acqErr := svc.limiter.Acquire(context.Background(), "qwen3.5-9b:4bit", 1)
	if acqErr != nil {
		t.Fatalf("limiter.Acquire: %v", acqErr)
	}
	remErr := svc.RemoveModel(context.Background(), "qwen3.5-9b:4bit")
	releaseSlot()
	var gErr *GatewayError
	if !errors.As(remErr, &gErr) || gErr.Status != http.StatusConflict || gErr.Code != "MODEL_BUSY" {
		t.Fatalf("RemoveModel during active gateway slot: want 409 MODEL_BUSY, got %v", remErr)
	}
	if len(mgr.removeIDs) != 0 {
		t.Fatalf("RemoveModel must not delegate while active slot held: %+v", mgr.removeIDs)
	}
}
