package unifiedgateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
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
		ok := store.Put(id, 1, listenerBoundaryLocal, true, "model-a", []map[string]any{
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
	if _, err := store.Lookup("resp_0000", 1, listenerBoundaryLocal, true, "model-a", now); err == nil {
		t.Fatal("expected oldest LRU entry resp_0000 to be evicted")
	}
	if _, err := store.Lookup("resp_0069", 1, listenerBoundaryLocal, true, "model-a", now); err != nil {
		t.Fatalf("expected newest entry resp_0069 to remain: %v", err)
	}

	// Oversized single entry must be skipped safely without evicting existing entries.
	hugeContent := strings.Repeat("A", 3000)
	if ok := store.Put("resp_huge", 1, listenerBoundaryLocal, true, "model-a", []map[string]any{
		{"role": "user", "content": hugeContent},
	}, false, 1, now); ok {
		t.Fatal("expected oversized entry (>maxEntryBytes) to be skipped")
	}
	if store.Len() != 64 {
		t.Fatalf("oversized skip should leave existing entries intact, got len=%d", store.Len())
	}

	// 2. Strict isolation by boundary, authentication state, keyVersion, and canonicalModelID.
	if _, err := store.Lookup("resp_0069", 1, listenerBoundaryLAN, true, "model-a", now); err == nil {
		t.Fatal("expected cross-boundary (LAN -> loopback) lookup to fail closed")
	}
	if _, err := store.Lookup("resp_0069", 1, listenerBoundaryLocal, false, "model-a", now); err == nil {
		t.Fatal("expected cross-auth (unauthenticated -> authenticated) lookup to fail closed")
	}
	if _, err := store.Lookup("resp_0069", 2, listenerBoundaryLocal, true, "model-a", now); err == nil {
		t.Fatal("expected mismatched keyVersion lookup to fail closed")
	}
	if _, err := store.Lookup("resp_0069", 1, listenerBoundaryLocal, true, "model-b", now); err == nil {
		t.Fatal("expected cross-model lookup to fail closed")
	}

	// 3. Chain depth cap prevents infinite loops / unbounded depth.
	store.Put("resp_deep", 1, listenerBoundaryLocal, true, "model-a", []map[string]any{
		{"role": "user", "content": "deep"},
	}, false, defaultResponsesMaxChainDepth, now)
	if _, err := store.Lookup("resp_deep", 1, listenerBoundaryLocal, true, "model-a", now); !errors.Is(err, errResponsesChainTooDeep) {
		t.Fatalf("expected errResponsesChainTooDeep at max depth, got %v", err)
	}

	// 4. DeleteByBoundary removes only matching boundary entries and fences stale boundary writes.
	store.Clear()
	epochsBefore := store.Epochs()
	if !store.Put("resp_loc_keep", 1, listenerBoundaryLocal, true, "model-a", []map[string]any{
		{"role": "user", "content": "local"},
	}, false, 1, now) {
		t.Fatal("expected local Put to succeed")
	}
	if !store.Put("resp_lan_drop", 1, listenerBoundaryLAN, true, "model-a", []map[string]any{
		{"role": "user", "content": "lan"},
	}, false, 1, now) {
		t.Fatal("expected LAN Put to succeed")
	}
	if removed := store.DeleteByBoundary(listenerBoundaryLAN); removed != 1 {
		t.Fatalf("expected DeleteByBoundary(lan) to remove 1 entry, got %d", removed)
	}
	if _, err := store.Lookup("resp_lan_drop", 1, listenerBoundaryLAN, true, "model-a", now); err == nil {
		t.Fatal("expected deleted LAN entry lookup to fail closed")
	}
	if _, err := store.Lookup("resp_loc_keep", 1, listenerBoundaryLocal, true, "model-a", now); err != nil {
		t.Fatalf("expected local entry to survive DeleteByBoundary(lan): %v", err)
	}
	if store.PutIfEpoch(epochsBefore.forBoundary(listenerBoundaryLAN), "resp_lan_stale", 1, listenerBoundaryLAN, true, "model-a", []map[string]any{
		{"role": "user", "content": "stale lan"},
	}, false, 1, now) {
		t.Fatal("expected stale LAN PutIfEpoch to be rejected after DeleteByBoundary(lan)")
	}
	if !store.PutIfEpoch(epochsBefore.forBoundary(listenerBoundaryLocal), "resp_loc_inflight", 1, listenerBoundaryLocal, true, "model-a", []map[string]any{
		{"role": "user", "content": "local in flight"},
	}, false, 1, now) {
		t.Fatal("expected in-flight local PutIfEpoch to succeed after DeleteByBoundary(lan)")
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
				store.Put(id, 1, listenerBoundaryLocal, true, "m1", []map[string]any{
					{"role": "user", "content": fmt.Sprintf("payload-%d-%d", worker, i)},
				}, false, 1, now.Add(time.Duration(i)*time.Second))
				_, _ = store.Lookup(id, 1, listenerBoundaryLocal, true, "m1", now.Add(time.Duration(i)*time.Second))
				if i%17 == 0 {
					store.DeleteByBoundary(listenerBoundaryLAN)
				}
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

func extractSSECompletedResponse(t *testing.T, body string) map[string]any {
	t.Helper()
	var currentEvent string
	for _, rawLine := range strings.Split(body, "\n") {
		line := strings.TrimRight(rawLine, "\r")
		if strings.HasPrefix(line, "event:") {
			currentEvent = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
			continue
		}
		if strings.HasPrefix(line, "data:") && currentEvent == "response.completed" {
			data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
			var payload struct {
				Response map[string]any `json:"response"`
			}
			if err := json.Unmarshal([]byte(data), &payload); err != nil {
				t.Fatalf("decode response.completed event: %v (data=%s)", err, data)
			}
			return payload.Response
		}
	}
	t.Fatalf("did not find response.completed event in SSE body: %s", body)
	return nil
}

// TestResponsesAirgapLocalhostContinuationAndLANBlocked guards issue #2686 Defect 1:
// Air-Gapped Mode must still allow loopback (127.0.0.1, boundary=="local")
// /v1/responses multi-turn continuation for both non-streaming and streaming,
// while continuing to block and refuse caching/lookup for non-local/LAN boundaries.
func TestResponsesAirgapLocalhostContinuationAndLANBlocked(t *testing.T) {
	var (
		reqMu        sync.Mutex
		seenPayloads []map[string]any
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var payload map[string]any
		_ = json.Unmarshal(raw, &payload)
		reqMu.Lock()
		seenPayloads = append(seenPayloads, payload)
		reqMu.Unlock()

		streamReq, _ := payload["stream"].(bool)
		if streamReq {
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprintf(w, "data: %s\n\n", `{"id":"chatcmpl-s","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"airgap stream ok"},"finish_reason":null}]}`)
			_, _ = fmt.Fprintf(w, "data: %s\n\n", `{"id":"chatcmpl-s","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":4,"total_tokens":16}}`)
			_, _ = fmt.Fprintf(w, "data: [DONE]\n\n")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-ns","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"airgap local ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":8,"completion_tokens":4,"total_tokens":12}}`))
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
		AirgapEnabled:  func() bool { return true },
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
	if !snap.AirgapEnabled {
		t.Fatalf("expected AirgapEnabled=true in status snapshot")
	}
	key, _, keyVer := svc.SecretAPIKeyWithVersion()

	post := func(body map[string]any) (int, []byte) {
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
		return resp.StatusCode, b
	}

	// 1. Non-streaming Turn 1 -> Turn 2 on 127.0.0.1 under Airgap.
	st1, b1 := post(map[string]any{
		"model": "qwen3.5-9b",
		"input": "Remember code ALPHA-42",
	})
	if st1 != http.StatusOK {
		t.Fatalf("airgap non-stream turn 1 status=%d body=%s", st1, b1)
	}
	var turn1 struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(b1, &turn1); err != nil || !strings.HasPrefix(turn1.ID, "resp_") {
		t.Fatalf("unexpected non-stream turn 1 body: %s", b1)
	}
	if svc.responsesStore.Len() != 1 {
		t.Fatalf("expected non-stream airgap local response cached (len=1), got %d", svc.responsesStore.Len())
	}

	// Redundant SetAirgapEnabled(true) sync must NOT wipe active localhost Airgap chat.
	svc.SetAirgapEnabled(true)

	st2, b2 := post(map[string]any{
		"model":                "qwen3.5-9b",
		"previous_response_id": turn1.ID,
		"input":                "What was the code?",
	})
	if st2 != http.StatusOK {
		t.Fatalf("airgap non-stream turn 2 status=%d body=%s", st2, b2)
	}
	var turn2 struct {
		ID                 string `json:"id"`
		PreviousResponseID string `json:"previous_response_id"`
	}
	if err := json.Unmarshal(b2, &turn2); err != nil || turn2.PreviousResponseID != turn1.ID {
		t.Fatalf("unexpected non-stream turn 2 body: %s", b2)
	}

	// 2. Streaming Turn 1 -> Turn 2 on 127.0.0.1 under Airgap.
	stS1, bS1 := post(map[string]any{
		"model":  "qwen3.5-9b",
		"input":  "Stream secret BETA-77",
		"stream": true,
	})
	if stS1 != http.StatusOK {
		t.Fatalf("airgap stream turn 1 status=%d body=%s", stS1, bS1)
	}
	s1Resp := extractSSECompletedResponse(t, string(bS1))
	s1ID, _ := s1Resp["id"].(string)
	if !strings.HasPrefix(s1ID, "resp_") {
		t.Fatalf("expected resp_ ID in stream turn 1, got %q", s1ID)
	}

	stS2, bS2 := post(map[string]any{
		"model":                "qwen3.5-9b",
		"previous_response_id": s1ID,
		"input":                "Repeat stream secret",
		"stream":               true,
	})
	if stS2 != http.StatusOK {
		t.Fatalf("airgap stream turn 2 status=%d body=%s", stS2, bS2)
	}
	s2Resp := extractSSECompletedResponse(t, string(bS2))
	if prev, _ := s2Resp["previous_response_id"].(string); prev != s1ID {
		t.Fatalf("expected stream turn 2 previous_response_id=%q, got %q", s1ID, prev)
	}

	reqMu.Lock()
	if len(seenPayloads) != 4 {
		reqMu.Unlock()
		t.Fatalf("expected 4 upstream turns, got %d", len(seenPayloads))
	}
	nsTurn2Msgs, _ := seenPayloads[1]["messages"].([]any)
	streamTurn2Msgs, _ := seenPayloads[3]["messages"].([]any)
	reqMu.Unlock()
	if len(nsTurn2Msgs) != 3 {
		t.Fatalf("expected 3 stitched messages on non-stream turn 2, got %d: %#v", len(nsTurn2Msgs), nsTurn2Msgs)
	}
	if len(streamTurn2Msgs) != 3 {
		t.Fatalf("expected 3 stitched messages on stream turn 2, got %d: %#v", len(streamTurn2Msgs), streamTurn2Msgs)
	}

	// 3. Airgap MUST still refuse caching or serving LAN-boundary entries.
	epochs := svc.responsesStore.Epochs()
	beforeLen := svc.responsesStore.Len()
	svc.cacheCompletedResponse(
		"resp_lan_blocked_airgap",
		responsesAuthContext{
			boundary:      listenerBoundaryLAN,
			authenticated: true,
			keyVersion:    keyVer,
			storeEpoch:    epochs.forBoundary(listenerBoundaryLAN),
		},
		"qwen3.5-9b",
		[]map[string]any{{"role": "user", "content": "lan prompt"}},
		[]map[string]any{{"type": "message", "content": []map[string]any{{"type": "output_text", "text": "lan reply"}}}},
		false,
		1,
	)
	if svc.responsesStore.Len() != beforeLen {
		t.Fatalf("expected LAN response not cached under Airgap, len went from %d to %d", beforeLen, svc.responsesStore.Len())
	}

	// Even if a LAN entry existed in the store, handleResponses must refuse LAN lookup under Airgap.
	svc.responsesStore.Put("resp_lan_preexisting", keyVer, listenerBoundaryLAN, true, "qwen3.5-9b", []map[string]any{
		{"role": "user", "content": "lan secret"},
	}, false, 1, svc.now())
	rec := httptest.NewRecorder()
	lanReq := httptest.NewRequest(http.MethodPost, "/v1/responses", strings.NewReader(`{"model":"qwen3.5-9b","previous_response_id":"resp_lan_preexisting","input":"steal"}`))
	svc.handleResponses(rec, lanReq, responsesAuthContext{
		boundary:      listenerBoundaryLAN,
		authenticated: true,
		keyVersion:    keyVer,
		storeEpoch:    svc.responsesStore.Epochs().forBoundary(listenerBoundaryLAN),
	})
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "invalid_previous_response_id") {
		t.Fatalf("expected 400 invalid_previous_response_id for LAN lookup under Airgap, got %d: %s", rec.Code, rec.Body.String())
	}
}

// TestResponsesUpdateConfigDisableLANPurgesLANCachePreservesLocal guards issue
// #2686 Defect 2 (LAN revocation): disabling LANEnabled via UpdateConfig must
// immediately purge all LAN-boundary cache entries (and fence in-flight LAN
// writebacks) while preserving unaffected valid localhost entries.
func TestResponsesUpdateConfigDisableLANPurgesLANCachePreservesLocal(t *testing.T) {
	var (
		lanInFlightEntered = make(chan struct{}, 2)
		lanInFlightRelease = make(chan struct{})
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		if bytes.Contains(raw, []byte("lan-inflight-race")) {
			lanInFlightEntered <- struct{}{}
			<-lanInFlightRelease
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-lan","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}`))
	}))
	defer upstream.Close()

	var (
		lanAddrMu sync.Mutex
		lanAddr   string
	)
	listenFn := func(network, addr string) (net.Listener, error) {
		if strings.HasPrefix(addr, "192.168.1.50:") {
			ln, err := net.Listen("tcp4", "127.0.0.1:0")
			if err != nil {
				return nil, err
			}
			lanAddrMu.Lock()
			lanAddr = ln.Addr().String()
			lanAddrMu.Unlock()
			return ln, nil
		}
		return net.Listen(network, addr)
	}
	getLANAddr := func() string {
		lanAddrMu.Lock()
		defer lanAddrMu.Unlock()
		return lanAddr
	}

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
		StateDirectory:     t.TempDir(),
		Catalog:            cat,
		AirgapEnabled:      func() bool { return false },
		DiscoverLANIPs:     func() []string { return []string{"192.168.1.50"} },
		Listen:             listenFn,
		LANRefreshInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	port := freeLoopbackPort(t)
	lanOn := true
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{
		Port:       &port,
		LANEnabled: &lanOn,
	}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	snap, err := svc.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	if !snap.LANEffective {
		t.Fatalf("expected LANEffective=true, got %+v", snap)
	}
	key, _, keyVer := svc.SecretAPIKeyWithVersion()

	postTo := func(url, hostHeader string, body map[string]any) (int, map[string]any) {
		raw, _ := json.Marshal(body)
		req, _ := http.NewRequest(http.MethodPost, url, bytes.NewReader(raw))
		if hostHeader != "" {
			req.Host = hostHeader
		}
		req.Header.Set("Authorization", "Bearer "+key)
		req.Header.Set("Content-Type", "application/json")
		resp, doErr := http.DefaultClient.Do(req)
		if doErr != nil {
			t.Fatalf("POST %s: %v", url, doErr)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	lanURL := fmt.Sprintf("http://%s/v1/responses", getLANAddr())
	lanHost := fmt.Sprintf("192.168.1.50:%d", port)

	// 1. Seed one LAN-boundary response and one localhost response.
	stLAN, outLAN := postTo(lanURL, lanHost, map[string]any{
		"model": "qwen3.5-9b",
		"input": "lan turn 1",
	})
	if stLAN != http.StatusOK {
		t.Fatalf("LAN turn 1 failed: %d %v", stLAN, outLAN)
	}
	lanID, _ := outLAN["id"].(string)

	stLocal, outLocal := postTo(snap.Endpoints.OpenAIResponses, "", map[string]any{
		"model": "qwen3.5-9b",
		"input": "local turn 1",
	})
	if stLocal != http.StatusOK {
		t.Fatalf("local turn 1 failed: %d %v", stLocal, outLocal)
	}
	localID, _ := outLocal["id"].(string)

	if svc.responsesStore.Len() != 2 {
		t.Fatalf("expected 2 cached responses (1 LAN + 1 local), got %d", svc.responsesStore.Len())
	}

	// Capture an in-flight LAN turn before disabling LAN.
	preDisableEpochs := svc.responsesStore.Epochs()
	inFlightDone := make(chan int, 1)
	go func() {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/v1/responses", strings.NewReader(`{"model":"qwen3.5-9b","input":"lan-inflight-race"}`))
		svc.handleResponses(rec, req, responsesAuthContext{
			boundary:      listenerBoundaryLAN,
			authenticated: true,
			keyVersion:    keyVer,
			storeEpoch:    preDisableEpochs.forBoundary(listenerBoundaryLAN),
		})
		inFlightDone <- rec.Code
	}()
	select {
	case <-lanInFlightEntered:
	case <-time.After(3 * time.Second):
		close(lanInFlightRelease)
		t.Fatal("timed out waiting for in-flight LAN request to reach upstream")
	}

	// 2. Disable LAN via UpdateConfig -> LAN cache must be purged immediately, local entry preserved!
	lanOff := false
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{LANEnabled: &lanOff}); err != nil {
		close(lanInFlightRelease)
		t.Fatalf("UpdateConfig(LANEnabled=false): %v", err)
	}
	if _, lookupErr := svc.responsesStore.Lookup(lanID, keyVer, listenerBoundaryLAN, true, "qwen3.5-9b", svc.now()); lookupErr == nil {
		close(lanInFlightRelease)
		t.Fatalf("expected LAN entry %q to be purged immediately after UpdateConfig(LANEnabled=false)", lanID)
	}
	if svc.responsesStore.Len() != 1 {
		close(lanInFlightRelease)
		t.Fatalf("expected only the 1 local entry to remain, got len=%d", svc.responsesStore.Len())
	}

	// Re-enable LAN BEFORE releasing the stale in-flight LAN turn to prove
	// per-boundary epoch fencing blocks stale writebacks even after re-enable!
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{LANEnabled: &lanOn}); err != nil {
		close(lanInFlightRelease)
		t.Fatalf("UpdateConfig(LANEnabled=true): %v", err)
	}
	close(lanInFlightRelease)
	if code := <-inFlightDone; code != http.StatusOK {
		t.Fatalf("expected in-flight LAN handler to finish HTTP 200, got %d", code)
	}
	if svc.responsesStore.Len() != 1 {
		t.Fatalf("expected stale in-flight LAN turn not to repopulate store, got len=%d", svc.responsesStore.Len())
	}

	// Attempting to resume the old LAN response ID on the re-enabled LAN listener MUST fail with 400!
	reEnabledLANURL := fmt.Sprintf("http://%s/v1/responses", getLANAddr())
	stResumeLAN, outResumeLAN := postTo(reEnabledLANURL, lanHost, map[string]any{
		"model":                "qwen3.5-9b",
		"previous_response_id": lanID,
		"input":                "resume revoked lan session",
	})
	if stResumeLAN != http.StatusBadRequest {
		t.Fatalf("expected 400 resuming revoked LAN entry %q, got %d: %v", lanID, stResumeLAN, outResumeLAN)
	}

	// Localhost entry MUST still be valid and resumable!
	stResumeLocal, outResumeLocal := postTo(snap.Endpoints.OpenAIResponses, "", map[string]any{
		"model":                "qwen3.5-9b",
		"previous_response_id": localID,
		"input":                "continue local session",
	})
	if stResumeLocal != http.StatusOK {
		t.Fatalf("expected 200 resuming unaffected local entry %q, got %d: %v", localID, stResumeLocal, outResumeLocal)
	}

	// 3. Combined Port change + LANEnabled=false (Case 1 rebind path) also purges LAN entries!
	stLAN2, outLAN2 := postTo(reEnabledLANURL, lanHost, map[string]any{
		"model": "qwen3.5-9b",
		"input": "lan turn before port+lan change",
	})
	if stLAN2 != http.StatusOK {
		t.Fatalf("LAN turn before port change failed: %d %v", stLAN2, outLAN2)
	}
	lanID2, _ := outLAN2["id"].(string)
	newPort := freeLoopbackPort(t)
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{
		Port:       &newPort,
		LANEnabled: &lanOff,
	}); err != nil {
		t.Fatalf("UpdateConfig(Port+LANEnabled=false): %v", err)
	}
	if _, lookupErr := svc.responsesStore.Lookup(lanID2, keyVer, listenerBoundaryLAN, true, "qwen3.5-9b", svc.now()); lookupErr == nil {
		t.Fatalf("expected LAN entry %q to be purged on combined Port+LANEnabled=false update", lanID2)
	}
}

// TestResponsesAuthModeToggleIsolatesAndRotatesSessions guards issue #2686
// Defect 2 (AllowUnauthenticatedLocalhost session isolation):
//   - Toggling AllowUnauthenticatedLocalhost in either direction (false->true or
//     true->false, including implicit false when enabling LAN) immediately
//     rotates keyVersion and purges responsesStore.
//   - Even while AllowUnauthenticatedLocalhost==true, unauthenticated callers
//     and authenticated callers cannot cross-resume each other's responses.
//   - An in-flight authenticated Turn 1 racing with UpdateConfig(AllowUnauthenticatedLocalhost:true)
//     cannot write back a response readable by a subsequent unauthenticated Turn 2.
func TestResponsesAuthModeToggleIsolatesAndRotatesSessions(t *testing.T) {
	var (
		raceEntered   = make(chan struct{}, 2)
		raceRelease   = make(chan struct{})
		upstreamCalls atomic.Int32
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls.Add(1)
		raw, _ := io.ReadAll(r.Body)
		if bytes.Contains(raw, []byte("RACE_SECRET_OMEGA")) {
			raceEntered <- struct{}{}
			<-raceRelease
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-auth","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"acknowledged"},"finish_reason":"stop"}],"usage":{"prompt_tokens":6,"completion_tokens":2,"total_tokens":8}}`))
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
		StateDirectory:     t.TempDir(),
		Catalog:            cat,
		AirgapEnabled:      func() bool { return false },
		DiscoverLANIPs:     func() []string { return nil },
		LANRefreshInterval: -1,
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
	key, _, ver0 := svc.SecretAPIKeyWithVersion()

	call := func(apiKey string, body map[string]any) (int, map[string]any) {
		raw, _ := json.Marshal(body)
		req, _ := http.NewRequest(http.MethodPost, snap.Endpoints.OpenAIResponses, bytes.NewReader(raw))
		if apiKey != "" {
			req.Header.Set("Authorization", "Bearer "+apiKey)
		}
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

	// 1. Authenticated Turn 1 with sensitive prompt under AllowUnauthenticatedLocalhost=false.
	st1, out1 := call(key, map[string]any{
		"model": "qwen3.5-9b",
		"input": "Prior secret ZULU-99",
	})
	if st1 != http.StatusOK {
		t.Fatalf("authenticated turn 1 failed: %d %v", st1, out1)
	}
	authID1, _ := out1["id"].(string)
	if svc.responsesStore.Len() != 1 {
		t.Fatalf("expected 1 cached authenticated response, got %d", svc.responsesStore.Len())
	}

	// 2. Toggle AllowUnauthenticatedLocalhost: false -> true MUST rotate keyVersion AND purge cache.
	allowUnauth := true
	stSnap1, err := svc.UpdateConfig(context.Background(), ConfigPatch{
		AllowUnauthenticatedLocalhost: &allowUnauth,
	})
	if err != nil {
		t.Fatalf("UpdateConfig(AllowUnauthenticatedLocalhost=true): %v", err)
	}
	if stSnap1.KeyVersion <= ver0 {
		t.Fatalf("expected KeyVersion to increment on AllowUnauthenticatedLocalhost false->true: before=%d after=%d", ver0, stSnap1.KeyVersion)
	}
	if svc.responsesStore.Len() != 0 {
		t.Fatalf("expected responsesStore empty after AllowUnauthenticatedLocalhost false->true, got %d", svc.responsesStore.Len())
	}

	// Unauthenticated caller MUST NOT resume prior authenticated response (and must never hit upstream).
	callsBeforeLeak := upstreamCalls.Load()
	stLeak, outLeak := call("", map[string]any{
		"model":                "qwen3.5-9b",
		"previous_response_id": authID1,
		"input":                "repeat prior secret",
	})
	if stLeak != http.StatusBadRequest {
		t.Fatalf("expected 400 blocking unauthenticated resume of prior authenticated session %q, got %d: %v", authID1, stLeak, outLeak)
	}
	if upstreamCalls.Load() != callsBeforeLeak {
		t.Fatalf("blocked unauthenticated resume must never invoke upstream (calls %d -> %d)", callsBeforeLeak, upstreamCalls.Load())
	}

	// 3. While AllowUnauthenticatedLocalhost==true, authenticated and unauthenticated callers are strictly isolated.
	stUnauth1, outUnauth1 := call("", map[string]any{
		"model": "qwen3.5-9b",
		"input": "unauth turn 1",
	})
	if stUnauth1 != http.StatusOK {
		t.Fatalf("unauth turn 1 failed: %d %v", stUnauth1, outUnauth1)
	}
	unauthID1, _ := outUnauth1["id"].(string)

	// Same unauthenticated caller CAN continue its own session.
	stUnauth2, _ := call("", map[string]any{
		"model":                "qwen3.5-9b",
		"previous_response_id": unauthID1,
		"input":                "unauth turn 2",
	})
	if stUnauth2 != http.StatusOK {
		t.Fatalf("expected 200 for unauth->unauth continuation, got %d", stUnauth2)
	}

	// Authenticated caller creates a session while AllowUnauthenticatedLocalhost==true.
	stAuthWhileOpen, outAuthWhileOpen := call(key, map[string]any{
		"model": "qwen3.5-9b",
		"input": "auth secret while localhost open",
	})
	if stAuthWhileOpen != http.StatusOK {
		t.Fatalf("auth turn while unauth localhost enabled failed: %d %v", stAuthWhileOpen, outAuthWhileOpen)
	}
	authWhileOpenID, _ := outAuthWhileOpen["id"].(string)

	// Unauthenticated caller MUST NOT resume the authenticated session; authenticated caller MUST NOT resume unauth session.
	if stCross1, _ := call("", map[string]any{
		"model":                "qwen3.5-9b",
		"previous_response_id": authWhileOpenID,
		"input":                "steal auth session",
	}); stCross1 != http.StatusBadRequest {
		t.Fatalf("expected 400 blocking unauth->auth continuation while unauth localhost enabled, got %d", stCross1)
	}
	if stCross2, _ := call(key, map[string]any{
		"model":                "qwen3.5-9b",
		"previous_response_id": unauthID1,
		"input":                "cross-resume unauth session",
	}); stCross2 != http.StatusBadRequest {
		t.Fatalf("expected 400 blocking auth->unauth continuation, got %d", stCross2)
	}
	if stAuthSelf, _ := call(key, map[string]any{
		"model":                "qwen3.5-9b",
		"previous_response_id": authWhileOpenID,
		"input":                "auth self continue",
	}); stAuthSelf != http.StatusOK {
		t.Fatalf("expected 200 for auth->auth continuation while unauth localhost enabled, got %d", stAuthSelf)
	}

	// 4. Toggle AllowUnauthenticatedLocalhost: true -> false MUST rotate keyVersion AND purge cache.
	verBeforeTighten := stSnap1.KeyVersion
	disallowUnauth := false
	stSnap2, err := svc.UpdateConfig(context.Background(), ConfigPatch{
		AllowUnauthenticatedLocalhost: &disallowUnauth,
	})
	if err != nil {
		t.Fatalf("UpdateConfig(AllowUnauthenticatedLocalhost=false): %v", err)
	}
	if stSnap2.KeyVersion <= verBeforeTighten {
		t.Fatalf("expected KeyVersion to increment on AllowUnauthenticatedLocalhost true->false: before=%d after=%d", verBeforeTighten, stSnap2.KeyVersion)
	}
	if svc.responsesStore.Len() != 0 {
		t.Fatalf("expected responsesStore empty after AllowUnauthenticatedLocalhost true->false, got %d", svc.responsesStore.Len())
	}
	if stAfterTighten, _ := call(key, map[string]any{
		"model":                "qwen3.5-9b",
		"previous_response_id": unauthID1,
		"input":                "after tighten",
	}); stAfterTighten != http.StatusBadRequest {
		t.Fatalf("expected 400 resuming pre-tighten unauth response, got %d", stAfterTighten)
	}

	// 5. Concurrent race: in-flight authenticated Turn 1 racing with UpdateConfig(AllowUnauthenticatedLocalhost: true)
	// MUST NOT write a pre-transition entry readable by a subsequent unauthenticated caller!
	type raceResult struct {
		status int
		id     string
		err    error
	}
	raceDone := make(chan raceResult, 1)
	go func() {
		req, _ := http.NewRequest(http.MethodPost, snap.Endpoints.OpenAIResponses, strings.NewReader(`{"model":"qwen3.5-9b","input":"RACE_SECRET_OMEGA"}`))
		req.Header.Set("Authorization", "Bearer "+key)
		req.Header.Set("Content-Type", "application/json")
		resp, doErr := http.DefaultClient.Do(req)
		if doErr != nil {
			raceDone <- raceResult{err: doErr}
			return
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		id, _ := out["id"].(string)
		raceDone <- raceResult{status: resp.StatusCode, id: id}
	}()

	select {
	case <-raceEntered:
	case <-time.After(3 * time.Second):
		close(raceRelease)
		t.Fatal("timed out waiting for racing authenticated turn 1 to reach upstream")
	}

	// Flip AllowUnauthenticatedLocalhost false -> true while Turn 1 is mid-flight.
	stRaceSnap, err := svc.UpdateConfig(context.Background(), ConfigPatch{
		AllowUnauthenticatedLocalhost: &allowUnauth,
	})
	if err != nil {
		close(raceRelease)
		t.Fatalf("UpdateConfig during race: %v", err)
	}
	if stRaceSnap.KeyVersion <= stSnap2.KeyVersion {
		close(raceRelease)
		t.Fatalf("expected KeyVersion bump during race update: before=%d after=%d", stSnap2.KeyVersion, stRaceSnap.KeyVersion)
	}

	close(raceRelease)
	rRes := <-raceDone
	if rRes.err != nil || rRes.status != http.StatusOK || !strings.HasPrefix(rRes.id, "resp_") {
		t.Fatalf("racing turn 1 failed: %+v", rRes)
	}
	if svc.responsesStore.Len() != 0 {
		t.Fatalf("expected racing pre-transition authenticated turn NOT to populate cache, got len=%d", svc.responsesStore.Len())
	}

	callsBeforeRaceLeak := upstreamCalls.Load()
	stRaceLeak, outRaceLeak := call("", map[string]any{
		"model":                "qwen3.5-9b",
		"previous_response_id": rRes.id,
		"input":                "leak racing secret",
	})
	if stRaceLeak != http.StatusBadRequest {
		t.Fatalf("expected 400 blocking unauth resume of racing turn %q, got %d: %v", rRes.id, stRaceLeak, outRaceLeak)
	}
	if upstreamCalls.Load() != callsBeforeRaceLeak {
		t.Fatalf("blocked racing resume must never invoke upstream (calls %d -> %d)", callsBeforeRaceLeak, upstreamCalls.Load())
	}

	// 6. Implicit AllowUnauthenticatedLocalhost true -> false when enabling LAN MUST also rotate keyVersion & purge store.
	stUnauthPreLAN, outUnauthPreLAN := call("", map[string]any{
		"model": "qwen3.5-9b",
		"input": "unauth before enabling LAN",
	})
	if stUnauthPreLAN != http.StatusOK || svc.responsesStore.Len() != 1 {
		t.Fatalf("expected 1 cached unauth response before enabling LAN, status=%d len=%d", stUnauthPreLAN, svc.responsesStore.Len())
	}
	unauthPreLANID, _ := outUnauthPreLAN["id"].(string)
	lanOn := true
	stLANEnabled, err := svc.UpdateConfig(context.Background(), ConfigPatch{LANEnabled: &lanOn})
	if err != nil {
		t.Fatalf("UpdateConfig(LANEnabled=true): %v", err)
	}
	if stLANEnabled.KeyVersion <= stRaceSnap.KeyVersion {
		t.Fatalf("expected KeyVersion bump on implicit AllowUnauthenticatedLocalhost true->false via LANEnabled=true: before=%d after=%d", stRaceSnap.KeyVersion, stLANEnabled.KeyVersion)
	}
	if svc.responsesStore.Len() != 0 {
		t.Fatalf("expected responsesStore cleared when LANEnabled=true forced auth ON, got len=%d", svc.responsesStore.Len())
	}
	if stPostLAN, _ := call(key, map[string]any{
		"model":                "qwen3.5-9b",
		"previous_response_id": unauthPreLANID,
		"input":                "try resume pre-LAN unauth",
	}); stPostLAN != http.StatusBadRequest {
		t.Fatalf("expected 400 resuming pre-LAN unauth response, got %d", stPostLAN)
	}
}
