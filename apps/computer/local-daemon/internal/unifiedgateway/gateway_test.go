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
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeCatalog struct {
	mu           sync.Mutex
	models       []ModelInfo
	loadDelay    time.Duration
	loadErr      error
	loadCalls    atomic.Int32
	activeLeases atomic.Int32
	totalLeases  atomic.Int32
}

func (c *fakeCatalog) ListModels(_ context.Context) []ModelInfo {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]ModelInfo, len(c.models))
	copy(out, c.models)
	return out
}

func (c *fakeCatalog) ResolveModel(ctx context.Context, requestedID string) (ModelInfo, bool) {
	m, ok, amb := ResolveUniqueModel(c.ListModels(ctx), requestedID)
	if !ok || amb {
		return ModelInfo{}, false
	}
	return m, true
}

func (c *fakeCatalog) EnsureLoaded(ctx context.Context, modelID string) error {
	c.loadCalls.Add(1)
	if c.loadDelay > 0 {
		select {
		case <-time.After(c.loadDelay):
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.loadErr != nil {
		return c.loadErr
	}
	for i := range c.models {
		if c.models[i].ID == modelID {
			c.models[i].State = "loaded"
		}
	}
	return nil
}

func (c *fakeCatalog) AcquireLease(_ string) (func(), bool) {
	c.activeLeases.Add(1)
	c.totalLeases.Add(1)
	var once sync.Once
	return func() {
		once.Do(func() {
			c.activeLeases.Add(-1)
		})
	}, true
}

func freeLoopbackPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("allocate port: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port
}

// mockLANListen creates a deterministic Options.Listen implementation that
// binds real tcp4 listeners on 127.0.0.1:0 whenever the service requests to
// listen on mockLANIP, recording the actual dial address so tests can send
// genuine HTTP traffic over the isolated LAN listener on any host/CI runner.
func mockLANListen(mockLANIP string) (listen func(network, addr string) (net.Listener, error), getLANAddr func() string) {
	var mu sync.Mutex
	var lastLANAddr string
	listen = func(network, addr string) (net.Listener, error) {
		host, _, err := net.SplitHostPort(addr)
		if err == nil && host == mockLANIP {
			ln, lErr := net.Listen("tcp4", "127.0.0.1:0")
			if lErr != nil {
				return nil, lErr
			}
			mu.Lock()
			lastLANAddr = ln.Addr().String()
			mu.Unlock()
			return ln, nil
		}
		return net.Listen(network, addr)
	}
	getLANAddr = func() string {
		mu.Lock()
		defer mu.Unlock()
		return lastLANAddr
	}
	return listen, getLANAddr
}

func TestConfigSecretPermissionsAndRotation(t *testing.T) {
	dir := t.TempDir()
	svc, err := NewService(Options{StateDirectory: dir})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	key1, rotated1 := svc.SecretAPIKey()
	if !strings.HasPrefix(key1, KeyPrefix) || len(key1) < len(KeyPrefix)+40 {
		t.Fatalf("unexpected generated key format: %q", key1)
	}
	if rotated1 == "" {
		t.Fatalf("expected rotated_at timestamp")
	}
	if runtime.GOOS != "windows" {
		info, statErr := os.Stat(filepath.Join(dir, SecretFileName))
		if statErr != nil {
			t.Fatalf("stat secret file: %v", statErr)
		}
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Fatalf("expected 0600 permissions on secret file, got %o", perm)
		}
	}

	// Ensure config file never contains the raw key.
	port := freeLoopbackPort(t)
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	cfgBytes, err := os.ReadFile(filepath.Join(dir, ConfigFileName))
	if err != nil {
		t.Fatalf("read config file: %v", err)
	}
	if bytes.Contains(cfgBytes, []byte(key1)) {
		t.Fatalf("secret API key leaked into non-secret config file")
	}

	key2, _, err := svc.RotateAPIKey()
	if err != nil {
		t.Fatalf("RotateAPIKey: %v", err)
	}
	if key2 == key1 || !strings.HasPrefix(key2, KeyPrefix) {
		t.Fatalf("expected fresh key after rotation")
	}
}

func TestThinkSplitterChunkBoundaries(t *testing.T) {
	full := "<think>step one\nstep two</think>Final answer."
	for chunkSize := 1; chunkSize <= len(full); chunkSize++ {
		var sp thinkSplitter
		var rAll, cAll strings.Builder
		for i := 0; i < len(full); i += chunkSize {
			end := min(i+chunkSize, len(full))
			r, c := sp.Push(full[i:end])
			rAll.WriteString(r)
			cAll.WriteString(c)
		}
		rf, cf := sp.Flush()
		rAll.WriteString(rf)
		cAll.WriteString(cf)
		if rAll.String() != "step one\nstep two" {
			t.Fatalf("chunkSize=%d reasoning mismatch: got %q", chunkSize, rAll.String())
		}
		if cAll.String() != "Final answer." {
			t.Fatalf("chunkSize=%d content mismatch: got %q", chunkSize, cAll.String())
		}
	}
}

func TestSecurityAuthOriginHostAndLANFailClosed(t *testing.T) {
	dir := t.TempDir()
	port := freeLoopbackPort(t)
	cat := &fakeCatalog{
		models: []ModelInfo{{
			ID:             "test-llm",
			Name:           "Test LLM",
			PiModel:        "localmodels-lib-test/test-llm",
			State:          "loaded",
			Installed:      true,
			MaxConcurrency: 2,
		}},
	}
	listenFn, _ := mockLANListen("192.168.1.50")
	svc, err := NewService(Options{
		StateDirectory: dir,
		Catalog:        cat,
		AirgapEnabled:  func() bool { return false },
		DiscoverLANIPs: func() []string { return []string{"192.168.1.50"} },
		Listen:         listenFn,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	if _, err := svc.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	key, _ := svc.SecretAPIKey()
	baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)

	// 1. Missing API key -> 401.
	resp, err := http.Get(baseURL + "/v1/models")
	if err != nil {
		t.Fatalf("GET /v1/models: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without key, got %d", resp.StatusCode)
	}

	// 2. Origin header -> 403 CSRF guard.
	req, _ := http.NewRequest(http.MethodGet, baseURL+"/v1/models", nil)
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("Origin", "https://evil.example")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("origin request: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for Origin header, got %d", resp.StatusCode)
	}

	// 3. Invalid Host header (DNS rebinding) -> 403.
	req, _ = http.NewRequest(http.MethodGet, baseURL+"/v1/models", nil)
	req.Host = fmt.Sprintf("attacker.com:%d", port)
	req.Header.Set("Authorization", "Bearer "+key)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("host rebinding request: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for DNS rebinding Host, got %d", resp.StatusCode)
	}

	// 4. Valid Bearer AND valid x-api-key both succeed.
	for _, header := range [][2]string{
		{"Authorization", "Bearer " + key},
		{"x-api-key", key},
	} {
		req, _ = http.NewRequest(http.MethodGet, baseURL+"/v1/models", nil)
		req.Header.Set(header[0], header[1])
		resp, err = http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("auth header %s: %v", header[0], err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("expected 200 with %s, got %d", header[0], resp.StatusCode)
		}
	}

	// 5. Enabling AllowUnauthenticatedLocalhost works on loopback, but turning on LAN
	// forces auth back ON fail-closed.
	allowUnauth := true
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{AllowUnauthenticatedLocalhost: &allowUnauth}); err != nil {
		t.Fatalf("enable unauth localhost: %v", err)
	}
	resp, err = http.Get(baseURL + "/v1/models")
	if err != nil {
		t.Fatalf("unauth localhost: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 when unauth localhost enabled, got %d", resp.StatusCode)
	}

	lanOn := true
	snap, err := svc.UpdateConfig(context.Background(), ConfigPatch{LANEnabled: &lanOn})
	if err != nil {
		t.Fatalf("enable LAN: %v", err)
	}
	if !snap.AuthRequiredEffective || snap.AllowUnauthenticatedLocalhost {
		t.Fatalf("expected LAN to lock auth required ON, got %+v", snap)
	}
	resp, err = http.Get(baseURL + "/v1/models")
	if err != nil {
		t.Fatalf("unauth after LAN enabled: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 after LAN enabled, got %d", resp.StatusCode)
	}
}

func TestAirgapSuspendsLANAndPreservesLoopback(t *testing.T) {
	dir := t.TempDir()
	port := freeLoopbackPort(t)
	var airgapOn atomic.Bool

	// Upstream streams SSE chunks on demand so we can prove active loopback SSE
	// stays 100% uninterrupted while active LAN SSE is canceled immediately on Airgap!
	loopStreamReady := make(chan struct{}, 1)
	loopStreamRelease := make(chan struct{})
	lanStreamStarted := make(chan struct{}, 1)
	lanStreamCancelled := make(chan struct{}, 1)

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		isLANReq := bytes.Contains(raw, []byte("lan-probe"))
		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		_, _ = io.WriteString(w, `data: {"id":"c1","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"chunk-1"}}]}`+"\n\n")
		if flusher != nil {
			flusher.Flush()
		}
		if isLANReq {
			select {
			case lanStreamStarted <- struct{}{}:
			default:
			}
			<-r.Context().Done()
			select {
			case lanStreamCancelled <- struct{}{}:
			default:
			}
			return
		}
		select {
		case loopStreamReady <- struct{}{}:
		default:
		}
		select {
		case <-r.Context().Done():
			return
		case <-loopStreamRelease:
		}
		_, _ = io.WriteString(w, `data: {"id":"c1","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"content":"-chunk-2"},"finish_reason":"stop"}]}`+"\n\n")
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
		if flusher != nil {
			flusher.Flush()
		}
	}))
	defer upstream.Close()

	listenFn, getLANAddr := mockLANListen("192.168.1.50")
	svc, err := NewService(Options{
		StateDirectory: dir,
		Catalog: &fakeCatalog{
			models: []ModelInfo{{
				ID:             "m",
				Name:           "Model M",
				PiModel:        "localmodels-lib-m/m",
				State:          "loaded",
				BaseURL:        upstream.URL + "/v1",
				ServedModel:    "m",
				MaxConcurrency: 4,
				Installed:      true,
			}},
		},
		AirgapEnabled:  func() bool { return airgapOn.Load() },
		DiscoverLANIPs: func() []string { return []string{"192.168.1.50"} },
		Listen:         listenFn,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	lanOn := true
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port, LANEnabled: &lanOn}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	snap, err := svc.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	if !snap.LANEffective || snap.AirgapLANSuspended || !strings.Contains(snap.BindAddress, "192.168.1.50:") {
		t.Fatalf("expected active dual loopback + LAN bindings before airgap, got %+v", snap)
	}
	key, _ := svc.SecretAPIKey()
	lanDialAddr := getLANAddr()
	if lanDialAddr == "" {
		t.Fatalf("expected bound mock LAN listener address")
	}

	// Start an active loopback SSE stream and an active LAN SSE stream concurrently.
	loopBodyCh := make(chan string, 1)
	loopErrCh := make(chan error, 1)
	go func() {
		req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d/v1/chat/completions", port), strings.NewReader(`{"model":"m","stream":true,"messages":[{"role":"user","content":"loop-probe"}]}`))
		req.Header.Set("Authorization", "Bearer "+key)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			loopErrCh <- err
			return
		}
		defer resp.Body.Close()
		b, rErr := io.ReadAll(resp.Body)
		if rErr != nil {
			loopErrCh <- rErr
			return
		}
		loopBodyCh <- string(b)
	}()

	lanDoneCh := make(chan error, 1)
	go func() {
		req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://%s/v1/chat/completions", lanDialAddr), strings.NewReader(`{"model":"m","stream":true,"messages":[{"role":"user","content":"lan-probe"}]}`))
		req.Host = fmt.Sprintf("192.168.1.50:%d", port)
		req.Header.Set("Authorization", "Bearer "+key)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			lanDoneCh <- err
			return
		}
		_, rErr := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		lanDoneCh <- rErr
	}()

	select {
	case <-loopStreamReady:
	case <-time.After(2 * time.Second):
		t.Fatalf("loopback stream did not start")
	}
	select {
	case <-lanStreamStarted:
	case <-time.After(2 * time.Second):
		t.Fatalf("LAN stream did not start")
	}

	// Enable Airgap: LAN listener closes and cancels active LAN stream IMMEDIATELY,
	// while loopback listener + active loopback stream stay 100% untouched!
	airgapOn.Store(true)
	svc.SetAirgapEnabled(true)
	snap = svc.Status(context.Background())
	if snap.LANEffective || !snap.AirgapLANSuspended || !snap.LANEnabled || strings.Contains(snap.BindAddress, "192.168.1.50:") {
		t.Fatalf("expected airgap to suspend LAN while preserving loopback and preference, got %+v", snap)
	}

	select {
	case <-lanStreamCancelled:
	case <-time.After(2 * time.Second):
		t.Fatalf("expected active LAN stream context to cancel immediately upon entering Airgap")
	}
	<-lanDoneCh

	// Finish the active loopback stream — it must complete intact with BOTH chunks!
	close(loopStreamRelease)
	select {
	case err := <-loopErrCh:
		t.Fatalf("active loopback stream was disrupted by Airgap LAN suspension: %v", err)
	case body := <-loopBodyCh:
		if !strings.Contains(body, "chunk-1") || !strings.Contains(body, "-chunk-2") || !strings.Contains(body, "[DONE]") {
			t.Fatalf("expected uninterrupted loopback stream with both chunks, got:\n%s", body)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("loopback stream did not complete")
	}

	// New loopback requests still succeed under Airgap.
	req, _ := http.NewRequest(http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/v1/models", port), nil)
	req.Header.Set("Authorization", "Bearer "+key)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("loopback call under airgap: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on loopback under airgap, got %d", resp.StatusCode)
	}

	// Disable Airgap: LAN automatically restores!
	airgapOn.Store(false)
	svc.SetAirgapEnabled(false)
	snap = svc.Status(context.Background())
	if !snap.LANEffective || snap.AirgapLANSuspended || !strings.Contains(snap.BindAddress, "192.168.1.50:") {
		t.Fatalf("expected LAN to restore after disabling airgap, got %+v", snap)
	}
}

func TestPortInUseError(t *testing.T) {
	occupied, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen occupied port: %v", err)
	}
	defer occupied.Close()
	port := occupied.Addr().(*net.TCPAddr).Port

	svc, err := NewService(Options{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	_, startErr := svc.Start()
	if startErr == nil {
		t.Fatalf("expected port-in-use error")
	}
	if !strings.Contains(startErr.Error(), "already in use") || !isGatewayErrCode(startErr, ErrCodePortInUse) {
		t.Fatalf("expected %s, got %v", ErrCodePortInUse, startErr)
	}
}

func isGatewayErrCode(err error, code string) bool {
	var gErr *GatewayError
	if errors.As(err, &gErr) {
		return gErr.Code == code
	}
	return false
}

func TestProtocolsChatResponsesAndAnthropicEndToEnd(t *testing.T) {
	var lastUpstreamReq map[string]any
	var upstreamMu sync.Mutex
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var parsed map[string]any
		_ = json.Unmarshal(raw, &parsed)
		upstreamMu.Lock()
		lastUpstreamReq = parsed
		upstreamMu.Unlock()

		stream, _ := parsed["stream"].(bool)
		wantTools := len(asSlice(parsed["tools"])) > 0

		if !stream {
			w.Header().Set("Content-Type", "application/json")
			if wantTools {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"id":      "chatcmpl-1",
					"object":  "chat.completion",
					"created": 1700000000,
					"model":   "served-qwen",
					"choices": []map[string]any{{
						"index": 0,
						"message": map[string]any{
							"role":    "assistant",
							"content": "<think>checking weather</think>Calling tool now.",
							"tool_calls": []map[string]any{{
								"id":   "call_weather_1",
								"type": "function",
								"function": map[string]any{
									"name":      "get_weather",
									"arguments": `{"city":"Tokyo"}`,
								},
							}},
						},
						"finish_reason": "tool_calls",
					}},
					"usage": map[string]any{"prompt_tokens": 12, "completion_tokens": 18, "total_tokens": 30},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":      "chatcmpl-2",
				"object":  "chat.completion",
				"created": 1700000000,
				"model":   "served-qwen",
				"choices": []map[string]any{{
					"index": 0,
					"message": map[string]any{
						"role":    "assistant",
						"content": "<think>plan</think>Hello local world!",
					},
					"finish_reason": "stop",
				}},
				"usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 15, "total_tokens": 25},
			})
			return
		}

		// Streaming SSE with fragmented <think> tags AND tool call deltas.
		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		chunks := []map[string]any{
			{"id": "c1", "object": "chat.completion.chunk", "model": "served-qwen", "choices": []map[string]any{{"index": 0, "delta": map[string]any{"role": "assistant", "content": "<thi"}}}},
			{"id": "c1", "object": "chat.completion.chunk", "model": "served-qwen", "choices": []map[string]any{{"index": 0, "delta": map[string]any{"content": "nk>deep thought</th"}}}},
			{"id": "c1", "object": "chat.completion.chunk", "model": "served-qwen", "choices": []map[string]any{{"index": 0, "delta": map[string]any{"content": "ink>Answer!"}}}},
		}
		if wantTools {
			chunks = append(chunks,
				map[string]any{"id": "c1", "object": "chat.completion.chunk", "model": "served-qwen", "choices": []map[string]any{{"index": 0, "delta": map[string]any{"tool_calls": []map[string]any{{"index": 0, "id": "call_s1", "type": "function", "function": map[string]any{"name": "get_weather", "arguments": `{"city":`}}}}}}},
				map[string]any{"id": "c1", "object": "chat.completion.chunk", "model": "served-qwen", "choices": []map[string]any{{"index": 0, "delta": map[string]any{"tool_calls": []map[string]any{{"index": 0, "function": map[string]any{"arguments": `"Osaka"}`}}}}, "finish_reason": "tool_calls"}}},
			)
		} else {
			chunks = append(chunks, map[string]any{"id": "c1", "object": "chat.completion.chunk", "model": "served-qwen", "choices": []map[string]any{{"index": 0, "delta": map[string]any{}, "finish_reason": "stop"}}})
		}
		chunks = append(chunks, map[string]any{"id": "c1", "object": "chat.completion.chunk", "model": "served-qwen", "choices": []any{}, "usage": map[string]any{"prompt_tokens": 11, "completion_tokens": 9, "total_tokens": 20}})
		for _, ch := range chunks {
			b, _ := json.Marshal(ch)
			_, _ = fmt.Fprintf(w, "data: %s\n\n", b)
			if flusher != nil {
				flusher.Flush()
			}
		}
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
		if flusher != nil {
			flusher.Flush()
		}
	}))
	defer upstream.Close()

	var recordedEvents []string
	var recMu sync.Mutex
	cat := &fakeCatalog{
		models: []ModelInfo{
			{
				ID:              "qwen-local",
				Name:            "Qwen Local",
				PiModel:         "localmodels-lib-qwen/served-qwen",
				State:           "loaded",
				Engine:          "polystrata",
				BaseURL:         upstream.URL + "/v1",
				ServedModel:     "served-qwen",
				Vision:          true,
				Reasoning:       true,
				ThinkingControl: "qwen-chat-template",
				MaxConcurrency:  2,
				Installed:       true,
			},
			{
				ID:             "text-only",
				Name:           "Text Only",
				PiModel:        "localmodels-lib-text/text-only",
				State:          "loaded",
				BaseURL:        upstream.URL + "/v1",
				ServedModel:    "text-only",
				Vision:         false,
				MaxConcurrency: 1,
				Installed:      true,
			},
		},
	}

	port := freeLoopbackPort(t)
	svc, err := NewService(Options{
		StateDirectory: t.TempDir(),
		Catalog:        cat,
		RecordActivity: func(kind, target, boundary, state string, sent, received int64) {
			recMu.Lock()
			recordedEvents = append(recordedEvents, fmt.Sprintf("%s:%s:%s:%s", kind, target, boundary, state))
			recMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	if _, err := svc.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	key, _ := svc.SecretAPIKey()
	baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)

	postJSON := func(path, authHeader, authVal string, body map[string]any) *http.Response {
		b, _ := json.Marshal(body)
		req, _ := http.NewRequest(http.MethodPost, baseURL+path, bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(authHeader, authVal)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST %s: %v", path, err)
		}
		return resp
	}

	// 1. OpenAI Chat: developer->system + qwen thinking disable + base64 image accepted.
	resp := postJSON("/v1/chat/completions", "Authorization", "Bearer "+key, map[string]any{
		"model":            "qwen-local",
		"reasoning_effort": "none",
		"messages": []map[string]any{
			{"role": "developer", "content": "Be brief."},
			{"role": "user", "content": []map[string]any{
				{"type": "text", "text": "Describe"},
				{"type": "image_url", "image_url": map[string]any{"url": "data:image/png;base64,iVBORw0KGgo="}},
			}},
		},
	})
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(resp.Body)
		t.Fatalf("chat expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var chatOut map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&chatOut)
	_ = resp.Body.Close()
	if chatOut["model"] != "qwen-local" {
		t.Fatalf("expected exposed model id qwen-local, got %v", chatOut["model"])
	}
	upstreamMu.Lock()
	msgs := asSlice(lastUpstreamReq["messages"])
	firstRole := msgs[0].(map[string]any)["role"]
	kwargs, _ := lastUpstreamReq["chat_template_kwargs"].(map[string]any)
	upstreamMu.Unlock()
	if firstRole != "system" {
		t.Fatalf("expected developer normalized to system, got %v", firstRole)
	}
	if kwargs == nil || kwargs["enable_thinking"] != false {
		t.Fatalf("expected qwen-chat-template enable_thinking=false, got %v", kwargs)
	}

	// 2. Remote http(s) image URL rejected 400 (SSRF/Airgap protection).
	resp = postJSON("/v1/chat/completions", "Authorization", "Bearer "+key, map[string]any{
		"model": "qwen-local",
		"messages": []map[string]any{{
			"role": "user",
			"content": []map[string]any{{
				"type":      "image_url",
				"image_url": map[string]any{"url": "https://evil.example/secret.png"},
			}},
		}},
	})
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 rejecting remote image URL, got %d", resp.StatusCode)
	}

	// 3. Non-vision model rejects base64 image 400.
	resp = postJSON("/v1/chat/completions", "Authorization", "Bearer "+key, map[string]any{
		"model": "text-only",
		"messages": []map[string]any{{
			"role": "user",
			"content": []map[string]any{{
				"type":      "image_url",
				"image_url": map[string]any{"url": "data:image/png;base64,iVBORw0KGgo="},
			}},
		}},
	})
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for image on non-vision model, got %d", resp.StatusCode)
	}

	// 4. OpenAI Responses non-stream + previous_response_id 400 + SSE streaming with tool call.
	resp = postJSON("/v1/responses", "Authorization", "Bearer "+key, map[string]any{
		"model":                "qwen-local",
		"previous_response_id": "resp_prev",
		"input":                "hi",
	})
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for previous_response_id, got %d", resp.StatusCode)
	}

	resp = postJSON("/v1/responses", "Authorization", "Bearer "+key, map[string]any{
		"model":        "qwen-local",
		"instructions": "Use tools.",
		"stream":       true,
		"input":        "Weather in Osaka?",
		"tools":        []map[string]any{{"type": "function", "name": "get_weather", "parameters": map[string]any{"type": "object"}}},
	})
	sseBytes, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	sseText := string(sseBytes)
	for _, want := range []string{
		"event: response.created",
		"event: response.reasoning_summary_text.delta",
		"event: response.output_text.delta",
		"event: response.function_call_arguments.delta",
		"event: response.function_call_arguments.done",
		"event: response.completed",
	} {
		if !strings.Contains(sseText, want) {
			t.Fatalf("responses SSE missing %q in:\n%s", want, sseText)
		}
	}

	// 5. Anthropic Messages non-stream (with tool_use + tool_result + base64 image) + remote image 400 + SSE stream + count_tokens.
	resp = postJSON("/v1/messages", "x-api-key", key, map[string]any{
		"model":      "qwen-local",
		"max_tokens": 256,
		"messages": []map[string]any{{
			"role": "user",
			"content": []map[string]any{{
				"type":   "image",
				"source": map[string]any{"type": "url", "url": "https://evil.example/img.png"},
			}},
		}},
	})
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected Anthropic 400 rejecting remote URL image, got %d", resp.StatusCode)
	}

	resp = postJSON("/v1/messages", "x-api-key", key, map[string]any{
		"model":      "qwen-local",
		"max_tokens": 256,
		"system":     "You are helpful.",
		"thinking":   map[string]any{"type": "enabled", "budget_tokens": 4096},
		"tools":      []map[string]any{{"name": "get_weather", "input_schema": map[string]any{"type": "object"}}},
		"messages": []map[string]any{
			{"role": "user", "content": "Weather in Tokyo?"},
			{"role": "assistant", "content": []map[string]any{{"type": "tool_use", "id": "toolu_1", "name": "get_weather", "input": map[string]any{"city": "Tokyo"}}}},
			{"role": "user", "content": []map[string]any{{"type": "tool_result", "tool_use_id": "toolu_1", "content": "Sunny 22C"}}},
		},
	})
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(resp.Body)
		t.Fatalf("anthropic non-stream expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var anthOut map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&anthOut)
	_ = resp.Body.Close()
	if anthOut["type"] != "message" || anthOut["stop_reason"] != "tool_use" {
		t.Fatalf("unexpected anthropic message: %+v", anthOut)
	}

	// Anthropic streaming SSE full state machine check.
	resp = postJSON("/v1/messages", "x-api-key", key, map[string]any{
		"model":      "qwen-local",
		"max_tokens": 256,
		"stream":     true,
		"tools":      []map[string]any{{"name": "get_weather", "input_schema": map[string]any{"type": "object"}}},
		"messages":   []map[string]any{{"role": "user", "content": "Weather in Osaka?"}},
	})
	anthSSEBytes, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	anthSSE := string(anthSSEBytes)
	for _, want := range []string{
		"event: message_start",
		"event: content_block_start",
		`"thinking_delta"`,
		`"text_delta"`,
		`"input_json_delta"`,
		"event: content_block_stop",
		"event: message_delta",
		`"tool_use"`,
		"event: message_stop",
	} {
		if !strings.Contains(anthSSE, want) {
			t.Fatalf("anthropic SSE missing %q in:\n%s", want, anthSSE)
		}
	}

	// Anthropic count_tokens endpoint.
	resp = postJSON("/v1/messages/count_tokens", "x-api-key", key, map[string]any{
		"model":    "qwen-local",
		"system":   "Count me",
		"messages": []map[string]any{{"role": "user", "content": "Hello world \u4f60\u597d\u4e16\u754c"}},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("count_tokens expected 200, got %d", resp.StatusCode)
	}
	var countOut map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&countOut)
	_ = resp.Body.Close()
	if tok, ok := jsonNumberInt(countOut["input_tokens"]); !ok || tok <= 0 {
		t.Fatalf("expected positive input_tokens, got %+v", countOut)
	}

	// Verify leases were released cleanly and network activity was recorded.
	if active := cat.activeLeases.Load(); active != 0 {
		t.Fatalf("leaked active leases: %d", active)
	}
	recMu.Lock()
	eventCount := len(recordedEvents)
	recMu.Unlock()
	if eventCount == 0 {
		t.Fatalf("expected networkactivity events to be recorded")
	}
}

func TestColdLoadConcurrencyAndCancelPropagation(t *testing.T) {
	upstreamCancelled := make(chan struct{}, 1)
	releaseUpstream := make(chan struct{})
	upstreamStarted := make(chan struct{}, 2)

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		upstreamStarted <- struct{}{}
		select {
		case <-r.Context().Done():
			select {
			case upstreamCancelled <- struct{}{}:
			default:
			}
			return
		case <-releaseUpstream:
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":      "c-ok",
				"object":  "chat.completion",
				"model":   "idle-model",
				"choices": []map[string]any{{"index": 0, "message": map[string]any{"role": "assistant", "content": "ok"}, "finish_reason": "stop"}},
			})
		}
	}))
	defer upstream.Close()

	cat := &fakeCatalog{
		loadDelay: 40 * time.Millisecond,
		models: []ModelInfo{{
			ID:             "idle-model",
			Name:           "Idle Model",
			PiModel:        "localmodels-lib-idle/idle-model",
			State:          "idle",
			BaseURL:        upstream.URL + "/v1",
			ServedModel:    "idle-model",
			MaxConcurrency: 1,
			Installed:      true,
		}},
	}
	port := freeLoopbackPort(t)
	svc, err := NewService(Options{
		StateDirectory: t.TempDir(),
		Catalog:        cat,
		MaxWaiters:     1,
		QueueTimeout:   150 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	if _, err := svc.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	key, _ := svc.SecretAPIKey()
	reqBody := []byte(`{"model":"idle-model","messages":[{"role":"user","content":"hi"}]}`)

	// Start request 1 (triggers cold load and occupies concurrency slot 1/1).
	ctx1, cancel1 := context.WithCancel(context.Background())
	done1 := make(chan error, 1)
	go func() {
		req, _ := http.NewRequestWithContext(ctx1, http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d/v1/chat/completions", port), bytes.NewReader(reqBody))
		req.Header.Set("Authorization", "Bearer "+key)
		resp, err := http.DefaultClient.Do(req)
		if resp != nil {
			_ = resp.Body.Close()
		}
		done1 <- err
	}()
	select {
	case <-upstreamStarted:
	case <-time.After(2 * time.Second):
		t.Fatalf("request 1 did not reach upstream after cold load")
	}
	if cat.loadCalls.Load() != 1 {
		t.Fatalf("expected 1 cold load call, got %d", cat.loadCalls.Load())
	}

	// Start request 2 (waits in queue of size 1) and request 3 (immediately rejected 429).
	done2 := make(chan int, 1)
	go func() {
		req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d/v1/chat/completions", port), bytes.NewReader(reqBody))
		req.Header.Set("Authorization", "Bearer "+key)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			done2 <- 0
			return
		}
		_ = resp.Body.Close()
		done2 <- resp.StatusCode
	}()
	time.Sleep(30 * time.Millisecond)

	req3, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d/v1/chat/completions", port), bytes.NewReader(reqBody))
	req3.Header.Set("Authorization", "Bearer "+key)
	resp3, err := http.DefaultClient.Do(req3)
	if err != nil {
		t.Fatalf("request 3: %v", err)
	}
	_ = resp3.Body.Close()
	if resp3.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("expected 429 when concurrency wait queue full, got %d", resp3.StatusCode)
	}

	// Cancel client 1 BEFORE releasing upstream -> must prove client cancel
	// propagates immediately to upstream, THEN release upstream for request 2!
	cancel1()
	<-done1
	select {
	case <-upstreamCancelled:
	case <-time.After(2 * time.Second):
		t.Fatalf("expected client cancellation to immediately cancel upstream request")
	}
	close(releaseUpstream)
	if code2 := <-done2; code2 != http.StatusOK {
		t.Fatalf("expected queued request 2 to succeed after request 1 released slot, got %d", code2)
	}
	if active := cat.activeLeases.Load(); active != 0 {
		t.Fatalf("expected 0 active leases after requests complete, got %d", active)
	}
}

func TestControlHTTPHandlerLifecycle(t *testing.T) {
	port := freeLoopbackPort(t)
	listenFn, _ := mockLANListen("192.168.1.50")
	svc, err := NewService(Options{
		StateDirectory: t.TempDir(),
		DiscoverLANIPs: func() []string { return []string{"192.168.1.50"} },
		Listen:         listenFn,
		Catalog: &fakeCatalog{
			models: []ModelInfo{{
				ID:             "m1",
				Name:           "Model One",
				State:          "idle",
				Installed:      true,
				MaxConcurrency: 1,
			}},
		},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	ctrl := httptest.NewServer(svc.ControlHTTPHandler())
	defer ctrl.Close()

	// Update port & toggle model exposure.
	body := fmt.Sprintf(`{"port":%d,"model_exposure":{"m1":false}}`, port)
	req, _ := http.NewRequest(http.MethodPut, ctrl.URL+"/v1/unified-gateway/config", strings.NewReader(body))
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT config failed: err=%v status=%v", err, resp)
	}
	_ = resp.Body.Close()

	// Start via control endpoint.
	resp, err = http.Post(ctrl.URL+"/v1/unified-gateway/start", "application/json", nil)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("POST start failed: err=%v status=%v", err, resp)
	}
	_ = resp.Body.Close()

	// Check models endpoint reflects exposed=false.
	resp, err = http.Get(ctrl.URL + "/v1/unified-gateway/models")
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("GET models failed: %v", err)
	}
	var modelsEnv struct {
		OK   bool `json:"ok"`
		Data struct {
			Models []ModelEntry `json:"models"`
		} `json:"data"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&modelsEnv)
	_ = resp.Body.Close()
	if !modelsEnv.OK || len(modelsEnv.Data.Models) != 1 || modelsEnv.Data.Models[0].Exposed {
		t.Fatalf("unexpected models response: %+v", modelsEnv)
	}

	// Enable LAN, then verify airgap-sync suspends LAN and reports airgap_lan_suspended=true.
	reqLan, _ := http.NewRequest(http.MethodPut, ctrl.URL+"/v1/unified-gateway/config", strings.NewReader(`{"lan_enabled":true}`))
	respLan, err := http.DefaultClient.Do(reqLan)
	if err != nil || respLan.StatusCode != http.StatusOK {
		t.Fatalf("PUT lan_enabled=true failed: err=%v status=%v", err, respLan)
	}
	_ = respLan.Body.Close()

	for _, enabled := range []bool{true, false} {
		req, _ := http.NewRequest(http.MethodPost, ctrl.URL+"/v1/unified-gateway/airgap-sync", strings.NewReader(fmt.Sprintf(`{"enabled":%v}`, enabled)))
		resp, err := http.DefaultClient.Do(req)
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("POST airgap-sync enabled=%v failed: err=%v status=%v", enabled, err, resp)
		}
		var env struct {
			OK   bool           `json:"ok"`
			Data StatusSnapshot `json:"data"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&env)
		_ = resp.Body.Close()
		if !env.OK || env.Data.AirgapEnabled != enabled || env.Data.AirgapLANSuspended != enabled || env.Data.LANEffective == enabled {
			t.Fatalf("unexpected airgap-sync(%v) status: %+v", enabled, env.Data)
		}
	}

	// Secret & rotate-key & metrics & stop.
	for _, ep := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/v1/unified-gateway/status"},
		{http.MethodGet, "/v1/unified-gateway/secret"},
		{http.MethodPost, "/v1/unified-gateway/rotate-key"},
		{http.MethodGet, "/v1/unified-gateway/metrics"},
		{http.MethodPost, "/v1/unified-gateway/stop"},
	} {
		req, _ := http.NewRequest(ep.method, ctrl.URL+ep.path, nil)
		resp, err := http.DefaultClient.Do(req)
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("%s %s failed: err=%v status=%v", ep.method, ep.path, err, resp)
		}
		_ = resp.Body.Close()
	}
}

func asSlice(v any) []any {
	if s, ok := v.([]any); ok {
		return s
	}
	return nil
}
